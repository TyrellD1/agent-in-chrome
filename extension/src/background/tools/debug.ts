// Test-only hooks. Works only when the native host was started with AIC_TEST_MODE=1 (the test
// harness sets this in the browser's environment), so an agent cannot use it to skip safety rules.

import { bridge } from '../bridge';
import { setStopped } from '../indicator';
import { answerQuestion, askUser } from '../policy';
import { sessions } from '../sessions';
import { getSettings, migrateStoredSettings, saveSettings } from '../settings';
import { text, ToolError } from '../util';
import { startRecording, stopRecording } from '../workflows';
import { listTasks, runTask, upsertTask } from '../scheduler';
import type { ToolFn } from './common';

let lastQuestion: string | undefined;
export function noteQuestion(id: string): void {
  lastQuestion = id;
}

export const debugTool: ToolFn = async (ctx, args) => {
  if (!bridge.host?.testMode)
    throw new ToolError('Unknown tool "_debug".');
  switch (args.op) {
    case 'simulate-reload':
      await sessions.simulateReload();
      return text('restored');
    case 'groups': {
      const groups = await chrome.tabGroups.query({});
      const out = await Promise.all(groups.map(async g => ({ id: g.id, title: g.title, color: g.color, windowId: g.windowId, tabs: (await chrome.tabs.query({ groupId: g.id })).map(t => t.id) })));
      return text(JSON.stringify(out), out);
    }
    case 'tabs': {
      const tabs = await chrome.tabs.query({});
      const out = tabs.map(t => ({ id: t.id, url: t.url, groupId: t.groupId, windowId: t.windowId, active: t.active, owner: t.id !== undefined ? sessions.ownerOf(t.id)?.title : undefined }));
      const windows = (await chrome.windows.getAll()).map(w => ({ id: w.id, type: w.type, width: w.width, height: w.height }));
      return text(JSON.stringify({ tabs: out, windows }), { tabs: out, windows });
    }
    case 'stop':
      sessions.stopSession(ctx.session, 'the user pressed Stop');
      await setStopped(ctx.session);
      return text('stopped');
    case 'stop-all':
      sessions.stopAll('the user pressed Stop all');
      return text('stopped all');
    case 'resume-all':
      sessions.resumeAll();
      return text('resumed all');
    case 'resume':
      sessions.resumeSession(ctx.session);
      await setStopped(ctx.session);
      return text('resumed');
    case 'settings':
      await saveSettings(args.settings ?? {});
      return text('ok');
    case 'settings-get': {
      const settings = await getSettings();
      return text(JSON.stringify(settings), settings);
    }
    case 'settings-raw': {
      // Stores settings exactly as given (as an older version would have saved them), then loads them.
      await chrome.storage.local.set({ settings: args.raw });
      await migrateStoredSettings();
      const { settings: stored } = await chrome.storage.local.get('settings');
      return text(JSON.stringify(stored), stored);
    }
    case 'block-rules': {
      const rules = await chrome.declarativeNetRequest.getSessionRules();
      return text(JSON.stringify(rules), { rules });
    }
    case 'answer':
      if (!lastQuestion)
        throw new ToolError('No question pending');
      answerQuestion(lastQuestion, String(args.answer));
      return text('answered');
    case 'record-start':
      await startRecording(Number(args.tabId), args.name);
      return text('recording');
    case 'record-stop': {
      const w = await stopRecording();
      return text(JSON.stringify(w ?? null), w);
    }
    case 'open-user-tab': {
      const tab = await chrome.tabs.create({ url: args.url ?? 'about:blank', active: false });
      return text(String(tab.id), { tabId: tab.id });
    }
    case 'group-tab': {
      await chrome.tabs.group({ tabIds: [Number(args.tabId)], groupId: Number(args.groupId) });
      return text('grouped');
    }
    case 'ungroup-tab':
      await chrome.tabs.ungroup(Number(args.tabId));
      return text('ungrouped');
    case 'task-save': {
      const task = await upsertTask(args.task);
      return text(JSON.stringify(task), task);
    }
    case 'task-run':
      await runTask(String(args.id));
      return text('started');
    case 'tasks': {
      const tasks = await listTasks();
      const alarms = await chrome.alarms.getAll();
      return text(JSON.stringify(tasks), { tasks, alarms });
    }
    case 'capture-visible': {
      // Unlike the agent's screenshots, this includes the indicator overlay. For visual checks.
      const tab = await chrome.tabs.get(Number(args.tabId));
      await chrome.tabs.update(tab.id!, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      await new Promise(r => setTimeout(r, Number(args.delay ?? 400)));
      const data = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'png' });
      return { content: [{ type: 'image', data: data.split(',')[1], mimeType: 'image/png' }] };
    }
    case 'ask': {
      void askUser({ kind: 'action', title: String(args.title ?? 'Allow agent to buy something?'), detail: String(args.detail ?? 'The agent wants to click "Buy now" on shop.example.'), buttons: [['allow', 'Allow'], ['deny', 'Deny']] }).catch(() => {});
      return text('asked');
    }
    case 'windows': {
      const wins = await chrome.windows.getAll({ populate: true });
      return text(JSON.stringify(wins.map(w => ({ id: w.id, type: w.type, tabs: w.tabs?.map(t => ({ id: t.id, url: t.url })) }))), wins.map(w => ({ id: w.id, type: w.type, tabs: w.tabs?.map(t => ({ id: t.id, url: t.url })) })));
    }
    case 'frame-ids': {
      const [r] = await chrome.scripting.executeScript({
        target: { tabId: Number(args.tabId) },
        func: () => Array.from(document.querySelectorAll('iframe')).map(f => {
          try {
            return `${typeof (chrome.runtime as any).getFrameId}:${(chrome.runtime as any).getFrameId(f)}`;
          } catch (e) {
            return `err ${e}`;
          }
        }),
      });
      const nav = await chrome.webNavigation.getAllFrames({ tabId: Number(args.tabId) });
      return text(JSON.stringify({ ids: r.result, nav: nav?.map(f => [f.frameId, f.parentFrameId, f.url]) }));
    }
    default:
      throw new ToolError(`unknown op ${args.op}`);
  }
};
