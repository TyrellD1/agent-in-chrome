// Service worker entry. Wires the native bridge, sessions, tools, safety rules and UI messages.

import { PROTOCOL_VERSION } from '../../../src/shared/protocol';
import type { BrowserInfo, ClientToHost, HostToClient, HostToExtension } from '../../../src/shared/protocol';
import { recent } from './activity';
import { bridge } from './bridge';
import { detachLeftoverDebuggers, setUserCanceledHandler } from './cdp';
import { onNavigated, setStopped } from './indicator';
import { forgetTab } from './page';
import { answerQuestion, blockedBy, pendingQuestion, startQuestion, updateBlockRules } from './policy';
import { deleteTask, listTasks, onAlarm, onSpawned, runTask, syncAlarms, upsertTask } from './scheduler';
import { sessions, type Session } from './sessions';
import { getDeviceId, getSettings, migrateStoredSettings, saveSettings } from './settings';
import { callTool, hasTool } from './tools/index';
import { errorMessage } from './util';
import { addRecordedStep, deleteWorkflow, listWorkflows, recordingState, saveWorkflow, startRecording, stopRecording } from './workflows';

const clientSessions = new Map<number, Session>();
const pendingPairs = new Map<number, string>();

function reply(cid: number, msg: HostToClient): void {
  bridge.send({ t: 'msg', cid, msg });
}

async function browserInfo(): Promise<BrowserInfo> {
  const settings = await getSettings();
  const ua = navigator.userAgent;
  const brand = (navigator as any).userAgentData?.brands?.find((b: any) => !/Not.A.Brand|Chromium/i.test(b.brand))?.brand ?? (ua.includes('Edg/') ? 'Edge' : 'Chromium');
  const platform = (navigator as any).userAgentData?.platform || (ua.includes('Linux') ? 'Linux' : ua.includes('Mac') ? 'macOS' : ua.includes('Windows') ? 'Windows' : 'unknown');
  return {
    deviceId: await getDeviceId(),
    name: settings.browserName || `${brand} on ${platform}`,
    platform,
    userAgent: ua,
    extensionVersion: chrome.runtime.getManifest().version,
    protocolVersion: PROTOCOL_VERSION,
    // MCP session ids are not published: knowing one would let another program join that session.
    sessions: sessions.all().map(s => ({ id: s.spec.persistent ? s.id : '', name: s.title, tabs: s.tabs.size, connected: s.clients.size > 0 })),
  };
}

let infoTimer: ReturnType<typeof setTimeout> | undefined;
function publishInfo(): void {
  clearTimeout(infoTimer);
  infoTimer = setTimeout(async () => bridge.send({ t: 'info', browser: await browserInfo() }), 200);
}

async function onOpen(cid: number, msg: ClientToHost): Promise<void> {
  if (msg.type !== 'hello' && msg.type !== 'pair')
    return;
  try {
    if (msg.type === 'pair') {
      const agent = msg.client.agent ?? msg.client.name;
      const question = startQuestion({
        kind: 'pair',
        title: `Connect ${msg.session.name} to this browser?`,
        detail: `An agent (${agent}) asked which browser to use. Choose Connect to let it use this browser, in its own tab group.`,
        buttons: [['connect', 'Connect'], ['deny', 'Not this browser']],
      });
      pendingPairs.set(cid, question.id);
      const answer = await question.answer.catch(() => 'deny');
      pendingPairs.delete(cid);
      if (answer !== 'connect') {
        reply(cid, { type: 'error', id: msg.id, error: 'The user did not pick this browser.' });
        return;
      }
      reply(cid, { type: 'hello', id: msg.id, browser: await browserInfo(), session: { id: msg.session.id, name: msg.session.name } });
      return;
    }
    const session = await sessions.open(msg.session, cid, msg.client.agent);
    clientSessions.set(cid, session);
    reply(cid, { type: 'hello', id: msg.id, browser: await browserInfo(), session: { id: session.id, name: session.title, color: session.color } });
  } catch (error) {
    reply(cid, { type: 'error', id: msg.id, error: errorMessage(error) });
  }
}

async function onCall(cid: number, msg: ClientToHost): Promise<void> {
  if (msg.type === 'cancel') {
    // Not queued: the running call checks this between steps.
    const s = clientSessions.get(cid);
    if (s)
      s.cancelGen++;
    return;
  }
  if (msg.type !== 'call')
    return;
  const session = clientSessions.get(cid);
  if (!session || !sessions.sessions.has(session.id)) {
    reply(cid, { type: 'error', id: msg.id, error: 'This session ended. Reconnect to start a new one.', code: 'no_session' });
    return;
  }
  if (!hasTool(msg.tool)) {
    reply(cid, { type: 'error', id: msg.id, error: `Unknown tool "${msg.tool}".` });
    return;
  }
  const result = await callTool(session, msg.tool, msg.args ?? {});
  reply(cid, { type: 'result', id: msg.id, result });
}

bridge.onMessage((message: HostToExtension) => {
  switch (message.t) {
    case 'host':
      publishInfo();
      break;
    case 'open':
      void onOpen(message.cid, message.msg);
      break;
    case 'msg':
      void onCall(message.cid, message.msg);
      break;
    case 'close':
      if (message.cid === -1) {
        for (const cid of [...clientSessions.keys()])
          void sessions.clientClosed(cid);
        clientSessions.clear();
      } else {
        clientSessions.delete(message.cid);
        void sessions.clientClosed(message.cid);
        // The agent picked another browser or went away: withdraw its question.
        const question = pendingPairs.get(message.cid);
        if (question) {
          pendingPairs.delete(message.cid);
          answerQuestion(question, 'deny');
        }
      }
      break;
    case 'spawned':
      void onSpawned(message.taskId, message.ok, message.detail);
      break;
  }
});

sessions.onChange(publishInfo);
bridge.onStatus(publishInfo);

setUserCanceledHandler(() => {
  sessions.stopAll('the user clicked Cancel on Chrome\'s debugging bar');
  for (const s of sessions.all())
    void setStopped(s);
});

// ── UI and content script messages ──

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string' || !message.type.startsWith('aic-'))
    return false;
  // Only our own pages may change settings or answer questions; content scripts may only stop agents and record steps.
  const fromExtensionPage = sender.url?.startsWith(chrome.runtime.getURL('')) && !sender.tab?.url?.startsWith('http');
  const handle = async (): Promise<unknown> => {
    switch (message.type) {
      case 'aic-stop': {
        if (message.sessionId) {
          const s = sessions.sessions.get(message.sessionId);
          if (s) {
            sessions.stopSession(s, 'the user pressed Stop');
            await setStopped(s);
          }
        } else {
          sessions.stopAll('the user pressed Stop all');
          for (const s of sessions.all())
            await setStopped(s);
        }
        return { ok: true };
      }
      case 'aic-resume': {
        if (!fromExtensionPage && !sender.tab)
          return { ok: false };
        if (message.sessionId) {
          const s = sessions.sessions.get(message.sessionId);
          if (s) {
            sessions.resumeSession(s);
            await setStopped(s);
          }
        } else {
          sessions.resumeAll();
          for (const s of sessions.all())
            await setStopped(s);
        }
        return { ok: true };
      }
      case 'aic-record':
        if (sender.tab?.id !== undefined)
          addRecordedStep(sender.tab.id, message.step);
        return { ok: true };
      case 'aic-record-stop-request': {
        const w = await stopRecording();
        return { ok: true, workflow: w };
      }
    }
    if (!fromExtensionPage)
      return { ok: false, error: 'not allowed' };
    switch (message.type) {
      case 'aic-status':
        return {
          connected: bridge.connected,
          lastError: bridge.lastError,
          host: bridge.host,
          browser: await browserInfo(),
          recording: recordingState(),
          sessions: await Promise.all(sessions.all().map(async s => ({
            id: s.id, title: s.title, color: s.color, stopped: s.stopped, clients: s.clients.size, agent: s.agent, persistent: !!s.spec.persistent,
            tabs: (await Promise.all([...s.tabs].map(id => chrome.tabs.get(id).catch(() => undefined)))).filter(Boolean).map(t => ({ id: t!.id, title: t!.title, url: t!.url })),
          }))),
        };
      case 'aic-end-session': {
        const s = sessions.sessions.get(message.sessionId);
        if (s)
          await sessions.end(s, { closeTabs: !!message.closeTabs });
        return { ok: true };
      }
      case 'aic-confirm-get':
        return { question: pendingQuestion(message.id) };
      case 'aic-confirm-answer':
        answerQuestion(message.id, message.answer);
        return { ok: true };
      case 'aic-activity':
        return { entries: await recent() };
      case 'aic-record-start':
        await startRecording(message.tabId, message.name);
        return { ok: true };
      case 'aic-record-stop':
        return { ok: true, workflow: await stopRecording() };
      case 'aic-workflows':
        return { workflows: await listWorkflows() };
      case 'aic-workflow-save':
        await saveWorkflow(message.workflow);
        return { ok: true };
      case 'aic-workflow-delete':
        await deleteWorkflow(message.id);
        return { ok: true };
      case 'aic-tasks':
        return { tasks: await listTasks() };
      case 'aic-task-save':
        return { task: await upsertTask(message.task) };
      case 'aic-task-delete':
        await deleteTask(message.id);
        return { ok: true };
      case 'aic-task-run':
        await runTask(message.id);
        return { ok: true };
      case 'aic-settings-save':
        return { settings: await saveSettings(message.settings) };
      case 'aic-reconnect':
        bridge.connect();
        return { ok: true };
    }
    return { ok: false, error: 'unknown message' };
  };
  handle().then(sendResponse, error => sendResponse({ ok: false, error: errorMessage(error) }));
  return true;
});

// ── keyboard shortcuts ──

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === 'stop-agents') {
    sessions.stopAll('the user pressed the stop shortcut');
    for (const s of sessions.all())
      await setStopped(s);
  } else if (command === 'toggle-recording') {
    if (recordingState())
      await stopRecording();
    else if (tab?.id !== undefined)
      await startRecording(tab.id);
  }
});

// ── lifecycle ──

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'reconnect') {
    if (!bridge.connected)
      bridge.connect();
    return;
  }
  void onAlarm(alarm.name);
});

chrome.webNavigation.onCompleted.addListener(details => {
  if (details.frameId !== 0)
    return;
  const owner = sessions.ownerOf(details.tabId);
  if (owner)
    onNavigated(owner, details.tabId);
});

chrome.tabs.onRemoved.addListener(tabId => forgetTab(tabId));

// Backstop for the network block rules: a brand-new agent tab (a popup, say) can start loading
// before the rules include its tab id. Catch blocked sites at navigation time too.
async function enforceBlock(tabId: number, url: string): Promise<void> {
  let owner = sessions.ownerOf(tabId);
  if (!owner) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    owner = tab?.openerTabId !== undefined ? sessions.ownerOf(tab.openerTabId) : undefined;
  }
  if (!owner)
    return;
  const block = await blockedBy(url);
  if (!block)
    return;
  const page = chrome.runtime.getURL(`ui/blocked.html?category=${encodeURIComponent(block.category)}`);
  await chrome.tabs.update(tabId, { url: `${page}#${url}` }).catch(() => {});
}
chrome.webNavigation.onBeforeNavigate.addListener(d => {
  if (d.frameId === 0)
    void enforceBlock(d.tabId, d.url);
});
chrome.webNavigation.onCommitted.addListener(d => {
  if (d.frameId === 0 && !d.url.startsWith(chrome.runtime.getURL('')))
    void enforceBlock(d.tabId, d.url);
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    void updateBlockRules([...sessions.all().flatMap(s => [...s.tabs])]);
    publishInfo();
  }
});

// Settings saved by an older version are brought up to date as soon as the new version is installed.
chrome.runtime.onInstalled.addListener(() => void migrateStoredSettings());

async function start(): Promise<void> {
  sessions.installListeners();
  await sessions.restore().catch(() => {});
  await detachLeftoverDebuggers().catch(() => {});
  await chrome.alarms.create('reconnect', { periodInMinutes: 1 });
  bridge.connect();
  // Give the native host a moment, so a missed task can start.
  setTimeout(() => void syncAlarms({ catchUp: true }).catch(() => {}), 3000);
}

void start();
