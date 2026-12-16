// chrome.debugger for the session's tabs: attach, commands, and the console, network and dialog
// state that tools read later. Only owned tabs are ever attached.

import { hostnameOf, isRestrictedUrl, sleep, ToolError } from './util';

// Chrome refuses chrome.debugger on a page that holds a frame from another extension, and drops an
// existing attachment when one appears. Password managers do this: 1Password adds its fill menu
// frame when an input gets focus, so the agent loses the tab right after clicking a field.
const OTHER_EXTENSION_FRAME = /Cannot access a chrome-extension:\/\/ URL of different extension/i;

/**
 * Runs in the agent's tab (all frames, isolated world, so chrome.dom can open closed shadow roots):
 * removes frames that load another extension's pages. Returns how many it removed. Only ever run
 * on tabs the session owns.
 */
function removeOtherExtensionFrames(ownId: string): number {
  const own = `chrome-extension://${ownId}/`;
  const shadowOf = (el: Element): ShadowRoot | null => {
    try {
      return ((globalThis as any).chrome?.dom?.openOrClosedShadowRoot?.(el) as ShadowRoot | undefined) ?? el.shadowRoot;
    } catch {
      return el.shadowRoot; // openOrClosedShadowRoot throws for some elements
    }
  };
  let removed = 0;
  const visit = (root: Document | ShadowRoot) => {
    for (const el of Array.from(root.querySelectorAll('*'))) {
      const shadow = shadowOf(el);
      if (shadow)
        visit(shadow);
      if (!(el instanceof HTMLIFrameElement || el instanceof HTMLFrameElement || el instanceof HTMLEmbedElement || el instanceof HTMLObjectElement))
        continue;
      const src = el.getAttribute('src') || el.getAttribute('data') || '';
      let url = '';
      try { url = new URL(src, location.href).href; } catch {}
      if (!url.startsWith('chrome-extension://') || url.startsWith(own))
        continue;
      // A frame inside a shadow root belongs to the extension's host element: remove that whole.
      const host = (el.getRootNode() as ShadowRoot).host;
      (host && host.isConnected ? host : el).remove();
      removed++;
    }
  };
  visit(document);
  return removed;
}

async function stripOtherExtensionFrames(tabId: number): Promise<number> {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: removeOtherExtensionFrames,
    args: [chrome.runtime.id],
  }).catch(() => []);
  return results.reduce((sum, r) => sum + (typeof r.result === 'number' ? r.result : 0), 0);
}

export interface ConsoleEntry {
  level: string;      // log, info, warn, error, debug, exception, browser
  text: string;
  source?: string;    // url:line
  time: number;
}

export interface NetworkEntry {
  id: string;
  url: string;
  method: string;
  type: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  size?: number;
  failed?: string;
  fromCache?: boolean;
  start: number;
  end?: number;
}

export interface DialogInfo { type: string; message: string; defaultPrompt?: string; url?: string }

const MAX_CONSOLE = 1000;
const MAX_NETWORK = 1000;

/** Main-world script: window.open with window features becomes a plain new tab (noopener kept). */
const POPUPS_AS_TABS = `(() => {
  if (window.__aicPopupsAsTabs) return;
  Object.defineProperty(window, '__aicPopupsAsTabs', { value: true });
  const open = window.open;
  window.open = function (url, target, features) {
    if (typeof features === 'string' && features.trim()) {
      const keep = features.split(',').map(s => s.trim()).filter(s => /^(noopener|noreferrer)$/i.test(s));
      return keep.length ? open.call(this, url, target, keep.join(',')) : open.call(this, url, target);
    }
    return open.apply(this, arguments);
  };
})();`;

type EventListener = (method: string, params: any) => void;

export class TabDebugger {
  readonly tabId: number;
  attached = false;
  private attaching?: Promise<void>;
  console: ConsoleEntry[] = [];
  network = new Map<string, NetworkEntry>();
  dialog?: DialogInfo;
  private host = '';
  private listeners = new Set<EventListener>();
  disposed = false;

  constructor(tabId: number) {
    this.tabId = tabId;
  }

  async ensureAttached(): Promise<void> {
    if (this.attached)
      return;
    if (this.disposed)
      throw new ToolError('This tab is no longer in the session.');
    if (!this.attaching) {
      this.attaching = this.attach().finally(() => { this.attaching = undefined; });
    }
    await this.attaching;
  }

  private async attach(): Promise<void> {
    const tab = await chrome.tabs.get(this.tabId).catch(() => undefined);
    if (!tab)
      throw new ToolError(`Tab ${this.tabId} is closed.`);
    const url = tab.pendingUrl || tab.url;
    if (isRestrictedUrl(url))
      throw new ToolError(`Tab ${this.tabId} shows ${url}, which browser extensions may not control. Navigate it to a normal web page first.`, 'restricted');
    for (let attempt = 0; ; attempt++) {
      try {
        await chrome.debugger.attach({ tabId: this.tabId }, '1.3');
        break;
      } catch (error: any) {
        const message = String(error?.message ?? error);
        if (OTHER_EXTENSION_FRAME.test(message)) {
          if (attempt < 3) {
            await stripOtherExtensionFrames(this.tabId);
            await sleep(100 * (attempt + 1));
            continue;
          }
          throw new ToolError(`Cannot control tab ${this.tabId}: another extension (often a password manager's fill menu) keeps a frame in this page. Navigate the tab again, or turn off that extension's in-page menu for this site.`, 'blocked_by_other_extension');
        }
        if (!/already attached/i.test(message))
          throw new ToolError(`Cannot control tab ${this.tabId}: ${message}`);
        // Either this extension attached before its service worker restarted (then commands work),
        // or DevTools or another extension holds the tab.
        const ours = await chrome.debugger.sendCommand({ tabId: this.tabId }, 'Runtime.evaluate', { expression: '1' }).then(() => true, () => false);
        if (!ours)
          throw new ToolError(`Cannot control tab ${this.tabId}: DevTools or another extension is debugging it. Close DevTools on that tab and try again.`);
        break;
      }
    }
    if (this.disposed) {
      await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
      throw new ToolError('This tab is no longer in the session.');
    }
    this.attached = true;
    this.host = hostnameOf(url);
    await Promise.all([
      this.send('Page.enable'),
      this.send('Runtime.enable'),
      this.send('Network.enable', { maxPostDataSize: 0 }),
      this.send('Log.enable'),
      // Agent tabs are often background tabs. Without focus emulation Chrome drops mouse presses
      // there, and pages see document.hasFocus() === false.
      this.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
      // Popup windows opened from background tabs may never be mapped by some window managers
      // (Hyprland), and input to them is dropped. Open them as tabs in the agent's group instead;
      // the opener link stays, so sign-in popups still work.
      this.send('Page.addScriptToEvaluateOnNewDocument', { source: POPUPS_AS_TABS, runImmediately: true }),
    ]).catch(() => {});
    await this.send('Runtime.evaluate', { expression: POPUPS_AS_TABS }).catch(() => {});
  }

  async send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T> {
    await this.ensureAttached();
    const target: chrome.debugger.DebuggerSession = sessionId ? { tabId: this.tabId, sessionId } : { tabId: this.tabId };
    for (let attempt = 0; ; attempt++) {
      try {
        return await chrome.debugger.sendCommand(target, method, params) as T;
      } catch (error: any) {
        const message = String(error?.message ?? error);
        // Another extension's frame in the page makes Chrome refuse commands (the command did not
        // run). Remove that frame from the agent's tab and send the command again.
        if (OTHER_EXTENSION_FRAME.test(message)) {
          if (attempt < 3) {
            await stripOtherExtensionFrames(this.tabId);
            await sleep(100 * (attempt + 1));
            continue;
          }
          throw new ToolError(`Cannot control tab ${this.tabId}: another extension (often a password manager's fill menu) keeps a frame in this page. Navigate the tab again, or turn off that extension's in-page menu for this site.`, 'blocked_by_other_extension');
        }
        // Chrome dropped the attachment before this command went out: attach again and send it
        // once more. It never reached the page.
        if (message.includes('not attached') && !sessionId && !this.disposed && attempt === 0) {
          this.attached = false;
          await this.ensureAttached();
          continue;
        }
        // Chrome dropped the attachment while the page handled an input event. The event did reach
        // the page (often it caused the drop: focusing a field made a password manager add its
        // frame), so count it as sent. The next command attaches again, so a click still finishes
        // with its release instead of being pressed twice.
        if (message.includes('Detached while handling command') && method.startsWith('Input.')) {
          this.attached = false;
          return {} as T;
        }
        if (message.includes('not attached') || message.includes('Detached')) {
          this.attached = false;
          throw new ToolError(`Lost control of tab ${this.tabId} (${message}). Try again.`);
        }
        throw error;
      }
    }
  }

  onEvent(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Waits for a CDP event that matches, or rejects after timeout. */
  waitFor(method: string, predicate: (params: any) => boolean = () => true, timeoutMs = 10_000): Promise<any> {
    return new Promise((resolve, reject) => {
      const off = this.onEvent((m, params) => {
        if (m === method && predicate(params)) {
          off();
          clearTimeout(timer);
          resolve(params);
        }
      });
      const timer = setTimeout(() => {
        off();
        reject(new ToolError(`Timed out waiting for ${method}`, 'timeout'));
      }, timeoutMs);
    });
  }

  handleEvent(method: string, params: any): void {
    switch (method) {
      case 'Runtime.consoleAPICalled':
        this.pushConsole({
          level: normalizeLevel(params.type),
          text: (params.args ?? []).map(formatRemoteObject).join(' '),
          source: stackSource(params.stackTrace),
          time: Date.now(),
        });
        break;
      case 'Runtime.exceptionThrown': {
        const d = params.exceptionDetails ?? {};
        const description = d.exception?.description ?? d.text ?? 'Uncaught exception';
        this.pushConsole({ level: 'exception', text: description, source: d.url ? `${d.url}:${(d.lineNumber ?? 0) + 1}` : stackSource(d.stackTrace), time: Date.now() });
        break;
      }
      case 'Log.entryAdded': {
        const e = params.entry ?? {};
        this.pushConsole({ level: e.level === 'error' ? 'error' : e.level === 'warning' ? 'warn' : 'browser', text: `[${e.source}] ${e.text}`, source: e.url ? `${e.url}${e.lineNumber !== undefined ? ':' + (e.lineNumber + 1) : ''}` : undefined, time: Date.now() });
        break;
      }
      case 'Network.requestWillBeSent': {
        const existing = this.network.get(params.requestId);
        if (existing && params.redirectResponse) {
          existing.status = params.redirectResponse.status;
          existing.statusText = params.redirectResponse.statusText;
          existing.end = Date.now();
          this.network.delete(params.requestId);
          this.network.set(`${params.requestId}:${existing.start}`, existing);
        }
        this.network.set(params.requestId, {
          id: params.requestId,
          url: String(params.request?.url ?? '').slice(0, 2000),
          method: params.request?.method ?? 'GET',
          type: params.type ?? 'Other',
          start: Date.now(),
        });
        if (this.network.size > MAX_NETWORK)
          this.network.delete(this.network.keys().next().value!);
        break;
      }
      case 'Network.responseReceived': {
        const entry = this.network.get(params.requestId);
        if (entry) {
          entry.status = params.response?.status;
          entry.statusText = params.response?.statusText;
          entry.mimeType = params.response?.mimeType;
          entry.fromCache = params.response?.fromDiskCache || params.response?.fromServiceWorker || undefined;
          if (params.type)
            entry.type = params.type;
        }
        break;
      }
      case 'Network.loadingFinished': {
        const entry = this.network.get(params.requestId);
        if (entry) {
          entry.size = params.encodedDataLength;
          entry.end = Date.now();
        }
        break;
      }
      case 'Network.loadingFailed': {
        const entry = this.network.get(params.requestId);
        if (entry) {
          entry.failed = params.canceled ? 'canceled' : (params.blockedReason ? `blocked: ${params.blockedReason}` : params.errorText);
          entry.end = Date.now();
        }
        break;
      }
      case 'Page.frameNavigated':
        if (!params.frame?.parentId) {
          const host = hostnameOf(params.frame?.url);
          if (host !== this.host) {
            // Logs are kept per site, like Claude in Chrome.
            this.console = [];
            const current = [...this.network.values()].filter(e => e.type === 'Document' && hostnameOf(e.url) === host).slice(-1);
            this.network = new Map(current.map(e => [e.id, e]));
            this.host = host;
          }
        }
        break;
      case 'Page.javascriptDialogOpening':
        this.dialog = { type: params.type, message: params.message, defaultPrompt: params.defaultPrompt, url: params.url };
        break;
      case 'Page.javascriptDialogClosed':
        this.dialog = undefined;
        break;
    }
    for (const listener of this.listeners)
      listener(method, params);
  }

  private pushConsole(entry: ConsoleEntry): void {
    // A page can log huge strings; keep each entry small so the service worker cannot run out of memory.
    if (entry.text.length > 4000)
      entry.text = `${entry.text.slice(0, 4000)}… (${entry.text.length} characters)`;
    if (entry.source && entry.source.length > 500)
      entry.source = entry.source.slice(0, 500);
    this.console.push(entry);
    if (this.console.length > MAX_CONSOLE)
      this.console.splice(0, this.console.length - MAX_CONSOLE);
  }

  handleDetach(): void {
    this.attached = false;
    this.dialog = undefined;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.attached) {
      this.attached = false;
      await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
    }
    this.listeners.clear();
  }
}

function normalizeLevel(type: string): string {
  switch (type) {
    case 'warning': return 'warn';
    case 'assert': return 'error';
    case 'trace': case 'dir': case 'dirxml': case 'table': case 'count': case 'timeEnd': return 'log';
    default: return type;
  }
}

function stackSource(stack: any): string | undefined {
  const frame = stack?.callFrames?.[0];
  return frame?.url ? `${frame.url}:${frame.lineNumber + 1}` : undefined;
}

export function formatRemoteObject(o: any): string {
  if (!o)
    return '';
  if (o.type === 'string')
    return o.value;
  if (o.unserializableValue)
    return o.unserializableValue;
  if (o.type === 'undefined')
    return 'undefined';
  if (o.value !== undefined && o.type !== 'object')
    return String(o.value);
  if (o.subtype === 'null')
    return 'null';
  if (o.preview?.properties && o.subtype !== 'error') {
    const p = o.preview;
    const props = p.properties.map((x: any) => (p.subtype === 'array' ? x.value : `${x.name}: ${x.type === 'string' ? JSON.stringify(x.value) : x.value}`));
    const inner = props.join(', ') + (p.overflow ? ', …' : '');
    return p.subtype === 'array' ? `[${inner}]` : `${o.className && o.className !== 'Object' ? o.className + ' ' : ''}{${inner}}`;
  }
  return o.description ?? o.className ?? o.type;
}

// ── registry of debuggers for owned tabs ──

const debuggers = new Map<number, TabDebugger>();
let onUserCanceled: (() => void) | undefined;
let isOwned: (tabId: number) => boolean = () => false;

/** The session manager says which tabs belong to some agent session. Only those get a debugger. */
export function setOwnershipCheck(check: (tabId: number) => boolean): void {
  isOwned = check;
}

export function tabIsOwned(tabId: number): boolean {
  return isOwned(tabId);
}

export function debuggerFor(tabId: number): TabDebugger {
  let d = debuggers.get(tabId);
  if (!d || d.disposed) {
    // A tool call still running after the user took the tab back must not attach to it again.
    if (!isOwned(tabId))
      throw new ToolError(`Tab ${tabId} is no longer in this session (the user may have taken it back). Call tabs_context_mcp.`, 'not_owned');
    d = new TabDebugger(tabId);
    debuggers.set(tabId, d);
  }
  return d;
}

export function existingDebugger(tabId: number): TabDebugger | undefined {
  return debuggers.get(tabId);
}

export async function disposeDebugger(tabId: number): Promise<void> {
  const d = debuggers.get(tabId);
  debuggers.delete(tabId);
  await d?.dispose();
}

export function setUserCanceledHandler(handler: () => void): void {
  onUserCanceled = handler;
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId === undefined)
    return;
  debuggers.get(source.tabId)?.handleEvent(method, params);
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (source.tabId === undefined)
    return;
  debuggers.get(source.tabId)?.handleDetach();
  // The user clicked Cancel on Chrome's "is debugging this browser" bar: stop all agents.
  if (reason === 'canceled_by_user')
    onUserCanceled?.();
});

/** A new service worker cleans up debuggers the previous one left attached. */
export async function detachLeftoverDebuggers(): Promise<void> {
  const targets = await chrome.debugger.getTargets();
  await Promise.all(targets.map(async t => {
    if (t.tabId !== undefined && t.attached && !debuggers.has(t.tabId))
      await chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
  }));
}
