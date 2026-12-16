// Sessions and tab ownership. Each agent session owns a set of tabs and one Chrome tab group.
// One rule (borrowed from Microsoft's Playwright extension design): a tab has zero or one owner,
// and only this module changes owners. Group membership follows ownership and the other way round:
// dragging a tab into a session's group gives it to that session; dragging it out releases it.

import { SESSION_COLORS } from '../../../src/shared/protocol';
import type { GroupColor, SessionSpec } from '../../../src/shared/protocol';
import { debuggerFor, disposeDebugger, existingDebugger, setOwnershipCheck } from './cdp';
import { getSettings } from './settings';
import { isRestrictedUrl, sleep, ToolError, withTimeout } from './util';

export const DONE_PREFIX = '✓ ';
const STORAGE_KEY = 'sessions';
const STOP_KEY = 'aic-stop-latch';
// Session storage is cleared when the extension reloads (an update, or `aic reload`); this copy in
// local storage brings sessions back afterwards. restore() keeps only groups that still exist.
const BACKUP_KEY = 'sessions-backup';

export interface Shot {
  id: string;
  data: string;       // base64
  mimeType: string;
  width: number;
  height: number;
  tabId: number;
  time: number;
}

export interface GifFrame {
  data: string;       // base64 jpeg
  width: number;
  height: number;
  /** Image pixels per CSS pixel. */
  scale: number;
  action?: { kind: string; label?: string; x?: number; y?: number; x2?: number; y2?: number };
  time: number;
}

export class Session {
  readonly id: string;
  name: string;
  title: string;
  color: GroupColor;
  spec: SessionSpec;
  groupId?: number;
  windowId?: number;
  tabs = new Set<number>();
  currentTabId?: number;
  clients = new Set<number>();
  agent?: string;
  stopped?: string;
  /** Bumped when the agent cancels its running call; long actions check it between steps. */
  cancelGen = 0;
  lastActivity = Date.now();
  createdAt = Date.now();
  queue: Promise<unknown> = Promise.resolve();
  shots: Shot[] = [];
  gif = { recording: false, frames: [] as GifFrame[] };
  approvedSites = new Set<string>();
  /** Last screenshot frame per tab: coordinates in tool calls refer to it. */
  frames = new Map<number, { width: number; height: number; cssWidth: number; cssHeight: number }>();

  constructor(spec: SessionSpec, title: string, color: GroupColor) {
    this.id = spec.id;
    this.name = spec.name;
    this.spec = spec;
    this.title = title;
    this.color = color;
  }

  /** Runs tool calls of one session one at a time, so their input events do not mix. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    // A call that hangs (agents give up after 180 s) must not block every later call.
    this.queue = withTimeout(next, 200_000, 'stuck').catch(() => {});
    return next;
  }
}

type Listener = () => void;

class SessionManager {
  sessions = new Map<string, Session>();
  private owners = new Map<number, Session>();
  private listeners = new Set<Listener>();
  private groupQueue: Promise<unknown> = Promise.resolve();
  /** Tabs being moved by us, so the group change events they cause are ignored. */
  private moving = new Set<number>();

  onChange(listener: Listener): void {
    this.listeners.add(listener);
  }

  changed(): void {
    for (const l of this.listeners)
      l();
    void this.persist();
  }

  ownerOf(tabId: number): Session | undefined {
    return this.owners.get(tabId);
  }

  all(): Session[] {
    return [...this.sessions.values()];
  }

  // ── session lifecycle ──

  async open(spec: SessionSpec, cid: number | undefined, agent?: string): Promise<Session> {
    let session = this.sessions.get(spec.id);
    if (!session) {
      const title = this.uniqueTitle(spec.name);
      const color = spec.color && spec.color !== 'grey' && SESSION_COLORS.includes(spec.color) ? spec.color : this.freeColor();
      session = new Session(spec, title, color);
      session.stopped = this.stopReasonFor(session);
      this.sessions.set(spec.id, session);
      if (spec.resume)
        await this.resumeGroup(session);
    } else {
      session.spec = { ...session.spec, ...spec };
    }
    if (agent)
      session.agent = agent;
    if (cid !== undefined)
      session.clients.add(cid);
    session.lastActivity = Date.now();
    this.changed();
    return session;
  }

  async clientClosed(cid: number): Promise<void> {
    for (const session of this.sessions.values()) {
      if (!session.clients.delete(cid))
        continue;
      if (!session.clients.size && !session.spec.persistent) {
        // Give a restarting MCP server a moment to come back with the same session id.
        setTimeout(() => {
          if (!session.clients.size && this.sessions.get(session.id) === session)
            void this.end(session);
        }, 3000);
      }
      this.changed();
    }
  }

  /** Ends a session: its tabs stay open and become free, and its group turns grey with a check mark. */
  async end(session: Session, options: { closeTabs?: boolean } = {}): Promise<void> {
    if (this.sessions.get(session.id) !== session)
      return;
    this.sessions.delete(session.id);
    const settings = await getSettings();
    const closeTabs = options.closeTabs ?? session.spec.closeTabsOnEnd ?? settings.closeTabsOnSessionEnd;
    const tabIds = [...session.tabs];
    for (const tabId of tabIds)
      await this.release(tabId, { keepInGroup: true });
    if (closeTabs) {
      await Promise.all(tabIds.map(id => chrome.tabs.remove(id).catch(() => {})));
    } else if (session.groupId !== undefined) {
      const groupId = session.groupId;
      await this.groupChange(() => chrome.tabGroups.update(groupId, { color: 'grey', title: DONE_PREFIX + session.title })).catch(() => {});
    }
    this.changed();
  }

  private async resumeGroup(session: Session): Promise<void> {
    const groups = await chrome.tabGroups.query({});
    const owned = new Set(this.all().map(s => s.groupId).filter(id => id !== undefined));
    // Only groups this extension marked as finished ("✓ name"), never a group the user made.
    const matches = groups.filter(g => !owned.has(g.id) && g.title === DONE_PREFIX + session.name);
    if (matches.length !== 1)
      return;
    const group = matches[0];
    session.groupId = group.id;
    session.windowId = group.windowId;
    session.title = this.uniqueTitle(session.name, session);
    await this.groupChange(() => chrome.tabGroups.update(group.id, { color: session.color, title: session.title })).catch(() => {});
    const tabs = await chrome.tabs.query({ groupId: group.id });
    for (const tab of tabs) {
      if (tab.id !== undefined && !this.owners.has(tab.id))
        this.claim(tab.id, session, { group: false });
    }
    session.currentTabId = tabs.find(t => t.active)?.id ?? tabs[0]?.id;
  }

  private uniqueTitle(name: string, self?: Session): string {
    const taken = new Set(this.all().filter(s => s !== self).map(s => s.title));
    if (!taken.has(name))
      return name;
    for (let i = 2; ; i++) {
      if (!taken.has(`${name} ${i}`))
        return `${name} ${i}`;
    }
  }

  private freeColor(): GroupColor {
    const used = new Set(this.all().map(s => s.color));
    return SESSION_COLORS.find(c => !used.has(c)) ?? SESSION_COLORS[this.sessions.size % SESSION_COLORS.length];
  }

  // ── ownership ──

  claim(tabId: number, session: Session, options: { group?: boolean } = {}): void {
    const previous = this.owners.get(tabId);
    if (previous === session)
      return;
    // A transfer: the old owner's debugger detaches first, so the new owner gets none of its state.
    const detached = previous ? this.forget(tabId) : Promise.resolve();
    this.owners.set(tabId, session);
    session.tabs.add(tabId);
    if (session.currentTabId === undefined)
      session.currentTabId = tabId;
    // Attach early, so console and network logs start now. New popup tabs can refuse the first attach
    // while they are still being set up, so retry a few times. Restricted pages attach after they navigate.
    void detached.then(async () => {
      for (const delay of [0, 150, 400, 1000, 2500]) {
        await sleep(delay);
        if (this.owners.get(tabId) !== session)
          return;
        try {
          await debuggerFor(tabId).ensureAttached();
          return;
        } catch (error: any) {
          if (error?.code === 'restricted')
            return;
        }
      }
    });
    if (options.group !== false)
      void this.moveIntoGroup(tabId, session);
    void this.updateBlockRules();
    this.changed();
  }

  /** Drops the owner of a tab right away; the returned promise ends when its debugger is detached. */
  private forget(tabId: number): Promise<void> {
    const session = this.owners.get(tabId);
    if (!session)
      return Promise.resolve();
    this.owners.delete(tabId);
    session.tabs.delete(tabId);
    session.frames.delete(tabId);
    if (session.currentTabId === tabId)
      session.currentTabId = [...session.tabs].pop();
    removeIndicator(tabId);
    return disposeDebugger(tabId);
  }

  async release(tabId: number, options: { keepInGroup?: boolean } = {}): Promise<void> {
    const session = this.owners.get(tabId);
    if (!session)
      return;
    await this.forget(tabId);
    if (!options.keepInGroup && session.groupId !== undefined) {
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (tab && tab.groupId === session.groupId) {
        this.moving.add(tabId);
        await this.groupChange(() => chrome.tabs.ungroup(tabId)).catch(() => {});
        this.moving.delete(tabId);
      }
    }
    void this.updateBlockRules();
    this.changed();
  }

  /** The tab a tool should use: the given one if this session owns it, else the current tab. */
  async resolveTab(session: Session, tabId: unknown): Promise<number> {
    if (tabId !== undefined && tabId !== null && tabId !== '') {
      const id = Number(tabId);
      if (!Number.isInteger(id))
        throw new ToolError(`tabId must be a number, got ${JSON.stringify(tabId)}.`);
      if (this.owners.get(id) !== session) {
        const exists = await chrome.tabs.get(id).then(() => true, () => false);
        throw new ToolError(exists
          ? `Tab ${id} is not in this session's tab group, so it cannot be used. Call tabs_context_mcp to list your tabs, or tabs_create_mcp to open one.`
          : `Tab ${id} does not exist (it may have been closed). Call tabs_context_mcp to list your tabs.`, 'not_owned');
      }
      session.currentTabId = id;
      return id;
    }
    if (session.currentTabId !== undefined && this.owners.get(session.currentTabId) === session)
      return session.currentTabId;
    throw new ToolError('This session has no tabs yet. Call tabs_context_mcp with createIfEmpty: true, or tabs_create_mcp.', 'no_tab');
  }

  // ── creating tabs ──

  async createTab(session: Session, options: { url?: string; background?: boolean } = {}): Promise<chrome.tabs.Tab> {
    const settings = await getSettings();
    const url = options.url || 'about:blank';
    let windowId = await this.sessionWindow(session);
    let tab: chrome.tabs.Tab;
    if (windowId === undefined) {
      const placement = session.spec.placement ?? settings.placement;
      if (placement === 'window') {
        const win = await chrome.windows.create({ url, focused: settings.focusNewWindows, type: 'normal' });
        if (!win?.tabs?.length)
          throw new ToolError('Chrome did not open a window for the new tab.');
        tab = win.tabs[0];
        windowId = win.id;
      } else {
        // Placement "tab": the agent works in the user's window, like Claude in Chrome. The new tab
        // must be shown once: Chrome never renders a tab that was opened in the background, so it
        // could not be captured.
        // Use the window the user was in last; open a new one only when no browser window is open.
        const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
        if (last?.id !== undefined) {
          tab = await chrome.tabs.create({ url, windowId: last.id, active: !options.background });
        } else {
          const win = await chrome.windows.create({ url, focused: settings.focusNewWindows, type: 'normal' });
          if (!win?.tabs?.length)
            throw new ToolError('Chrome did not open a window for the new tab.');
          tab = win.tabs[0];
        }
      }
    } else {
      tab = await chrome.tabs.create({ url, windowId, active: !options.background });
    }
    session.windowId = tab.windowId;
    this.claim(tab.id!, session, { group: false });
    await this.moveIntoGroup(tab.id!, session);
    session.currentTabId = tab.id!;
    return (await chrome.tabs.get(tab.id!).catch(() => tab));
  }

  private async sessionWindow(session: Session): Promise<number | undefined> {
    // The user may have moved the group to another window, so ask Chrome where the tabs are now.
    for (const tabId of [session.currentTabId, ...session.tabs]) {
      if (tabId === undefined)
        continue;
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (tab) {
        const win = await chrome.windows.get(tab.windowId).catch(() => undefined);
        if (win?.type === 'normal')
          return tab.windowId;
      }
    }
    if (session.windowId !== undefined) {
      const win = await chrome.windows.get(session.windowId).catch(() => undefined);
      if (win?.type === 'normal')
        return win.id;
    }
    return undefined;
  }

  // ── tab groups ──

  private groupChange<T>(change: () => Promise<T>): Promise<T> {
    const next = this.groupQueue.then(() => retryOnDrag(change));
    this.groupQueue = next.catch(() => {});
    return next;
  }

  private async moveIntoGroup(tabId: number, session: Session): Promise<void> {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab || this.owners.get(tabId) !== session)
      return;
    const win = await chrome.windows.get(tab.windowId).catch(() => undefined);
    if (win?.type !== 'normal')
      return; // Chrome does not group tabs of popup windows; they stay owned anyway.
    if (session.groupId !== undefined && tab.groupId === session.groupId)
      return;
    this.moving.add(tabId);
    try {
      await this.groupChange(async () => {
        let groupId = session.groupId;
        if (groupId !== undefined) {
          const group = await chrome.tabGroups.get(groupId).catch(() => undefined);
          if (!group)
            groupId = session.groupId = undefined;
          else if (group.windowId !== tab.windowId) {
            // Keep the session's tabs together: a new tab in another window gets moved next to its group.
            await chrome.tabGroups.move(groupId, { windowId: tab.windowId, index: -1 }).catch(() => {});
          }
        }
        if (groupId === undefined) {
          session.groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
          await chrome.tabGroups.update(session.groupId, { title: session.title, color: session.color, collapsed: false });
        } else {
          await chrome.tabs.group({ tabIds: [tabId], groupId });
        }
      });
    } catch {
      // The tab may be closing, or in a window that cannot have groups.
    } finally {
      this.moving.delete(tabId);
    }
    this.changed();
  }

  sessionOfGroup(groupId: number | undefined): Session | undefined {
    if (groupId === undefined || groupId < 0)
      return undefined;
    return this.all().find(s => s.groupId === groupId);
  }

  // ── Chrome events ──

  installListeners(): void {
    setOwnershipCheck(tabId => this.owners.has(tabId));
    chrome.tabs.onCreated.addListener(tab => {
      // Popups and links opened in a new tab belong to the opener's session.
      const owner = tab.openerTabId !== undefined ? this.owners.get(tab.openerTabId) : undefined;
      if (owner && tab.id !== undefined && !this.owners.has(tab.id)) {
        this.claim(tab.id, owner);
        return;
      }
      // A tab Chrome opens inside a session's group (e.g. ctrl+click) also belongs to it.
      const groupOwner = this.sessionOfGroup(tab.groupId);
      if (groupOwner && tab.id !== undefined && !this.owners.has(tab.id))
        this.claim(tab.id, groupOwner, { group: false });
    });

    chrome.tabs.onRemoved.addListener(tabId => {
      void this.release(tabId, { keepInGroup: true });
    });

    chrome.tabs.onUpdated.addListener((tabId, change) => {
      if (change.groupId !== undefined && !this.moving.has(tabId))
        void this.onTabChangedGroup(tabId);
      if (change.url && this.owners.has(tabId) && !isRestrictedUrl(change.url))
        void existingDebugger(tabId)?.ensureAttached().catch(() => {});
    });

    chrome.tabs.onReplaced.addListener((added, removed) => {
      const owner = this.owners.get(removed);
      if (owner) {
        void this.release(removed, { keepInGroup: true });
        this.claim(added, owner);
      }
    });

    chrome.tabGroups.onRemoved.addListener(group => {
      void this.groupChange(async () => {
        const session = this.sessionOfGroup(group.id);
        // Chrome removes and recreates a group that moves to another window, with the same id.
        if (session && !(await chrome.tabGroups.get(group.id).catch(() => undefined))) {
          session.groupId = undefined;
          this.changed();
        }
      });
    });
  }

  private async onTabChangedGroup(tabId: number): Promise<void> {
    await this.groupQueue;
    await sleep(50);
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab)
      return;
    const groupOwner = this.sessionOfGroup(tab.groupId);
    const owner = this.owners.get(tabId);
    if (groupOwner === owner)
      return;
    if (groupOwner) {
      this.claim(tabId, groupOwner, { group: false });
    } else if (owner && (owner.groupId === undefined || tab.groupId !== owner.groupId)) {
      // The user dragged the tab out of the agent's group, or ungrouped it. When it was the group's
      // last tab, Chrome has already removed the group, so decide from the tab, not the session.
      const win = await chrome.windows.get(tab.windowId).catch(() => undefined);
      if (win?.type === 'normal')
        await this.release(tabId, { keepInGroup: true });
    }
  }

  // ── stop / resume ──

  // Stop is remembered by session id and name, so an agent cannot clear it by reconnecting, by
  // ending and resuming its session, or by waiting for a service worker restart. "Stop all" also
  // stops sessions that start later, and scheduled tasks, until the user resumes.
  private stopLatch: { all?: string; keys: Record<string, string> } = { keys: {} };

  get globalStop(): string | undefined {
    return this.stopLatch.all;
  }

  private stopKeys(s: Session): string[] {
    return [`id:${s.id}`, `name:${s.name}`];
  }

  stopReasonFor(s: Session): string | undefined {
    return this.stopLatch.all ?? this.stopKeys(s).map(k => this.stopLatch.keys[k]).find(Boolean);
  }

  stopSession(s: Session, reason: string): void {
    s.stopped = reason;
    for (const k of this.stopKeys(s))
      this.stopLatch.keys[k] = reason;
    this.changed();
  }

  resumeSession(s: Session): void {
    for (const k of this.stopKeys(s))
      delete this.stopLatch.keys[k];
    s.stopped = this.stopLatch.all;
    this.changed();
  }

  stopAll(reason: string): void {
    this.stopLatch.all = reason;
    for (const s of this.sessions.values())
      this.stopSession(s, reason);
    this.changed();
  }

  resumeAll(): void {
    this.stopLatch = { keys: {} };
    for (const s of this.sessions.values())
      s.stopped = undefined;
    this.changed();
  }

  // ── persistence across service worker restarts ──

  private persistTimer?: ReturnType<typeof setTimeout>;

  private async persist(): Promise<void> {
    clearTimeout(this.persistTimer);
    this.persistTimer = setTimeout(() => void this.writeNow(), 100);
  }

  private async writeNow(): Promise<void> {
    clearTimeout(this.persistTimer);
    const data = this.all().map(s => ({
      spec: s.spec, title: s.title, color: s.color, groupId: s.groupId, windowId: s.windowId,
      tabs: [...s.tabs], currentTabId: s.currentTabId, agent: s.agent,
    }));
    await Promise.all([
      chrome.storage.session.set({ [STORAGE_KEY]: data, [STOP_KEY]: this.stopLatch }),
      chrome.storage.local.set({ [BACKUP_KEY]: { [STORAGE_KEY]: data, [STOP_KEY]: this.stopLatch } }),
    ]);
  }

  /** Tests only: drop what an extension reload drops (memory and session storage), then restore. */
  async simulateReload(): Promise<void> {
    await this.writeNow();
    this.sessions.clear();
    this.owners.clear();
    await chrome.storage.session.remove([STORAGE_KEY, STOP_KEY]);
    await this.restore();
  }

  async restore(): Promise<void> {
    let { [STORAGE_KEY]: data, [STOP_KEY]: latch } = await chrome.storage.session.get([STORAGE_KEY, STOP_KEY]);
    // Nothing in session storage: the extension was reloaded (or the browser restarted). Use the
    // local copy, so live sessions keep their groups and a Stop still holds.
    let fromBackup = false;
    if (!Array.isArray(data)) {
      const { [BACKUP_KEY]: backup } = await chrome.storage.local.get(BACKUP_KEY) as { [BACKUP_KEY]?: Record<string, unknown> };
      if (backup && typeof backup === 'object') {
        data = backup[STORAGE_KEY];
        latch = latch ?? backup[STOP_KEY];
        fromBackup = true;
      }
    }
    if (latch && typeof latch === 'object' && (latch as any).keys)
      this.stopLatch = latch as { all?: string; keys: Record<string, string> };
    if (!Array.isArray(data))
      return;
    for (const item of data) {
      if (fromBackup) {
        // After a browser restart the old group ids are gone (or reused by other groups), so only a
        // group that still exists with the same title is the session's.
        const group = item.groupId !== undefined ? await chrome.tabGroups.get(item.groupId).catch(() => undefined) : undefined;
        if (!group || group.title !== item.title)
          continue;
      }
      const session = new Session(item.spec, item.title, item.color);
      session.stopped = this.stopReasonFor(session);
      session.groupId = item.groupId;
      session.windowId = item.windowId;
      session.agent = item.agent;
      this.sessions.set(session.id, session);
      const group = item.groupId !== undefined ? await chrome.tabGroups.get(item.groupId).catch(() => undefined) : undefined;
      session.groupId = group?.id;
      for (const tabId of item.tabs as number[]) {
        const tab = await chrome.tabs.get(tabId).catch(() => undefined);
        // Skip tabs the user took out of the group while the service worker was down.
        if (!tab || (item.groupId !== undefined && tab.groupId !== item.groupId))
          continue;
        this.owners.set(tabId, session);
        session.tabs.add(tabId);
        debuggerFor(tabId);
      }
      session.currentTabId = session.tabs.has(item.currentTabId) ? item.currentTabId : [...session.tabs][0];
      // Clients reconnect on their next call. Sessions nobody comes back for end after a while.
      if (!session.spec.persistent) {
        setTimeout(() => {
          if (!session.clients.size && this.sessions.get(session.id) === session)
            void this.end(session);
        }, 60_000);
      }
    }
    this.changed();
  }

  // ── blocked sites for agent tabs (declarativeNetRequest, filled in by policy.ts) ──

  blockRulesUpdater?: (tabIds: number[]) => Promise<void>;

  private async updateBlockRules(): Promise<void> {
    await this.blockRulesUpdater?.([...this.owners.keys()]);
  }
}

async function retryOnDrag<T>(action: () => Promise<T>): Promise<T> {
  for (const delay of [100, 200, 400, 800]) {
    try {
      return await action();
    } catch (error: any) {
      if (!String(error?.message ?? '').includes('dragging'))
        throw error;
      await sleep(delay);
    }
  }
  return await action();
}

function removeIndicator(tabId: number): void {
  chrome.tabs.sendMessage(tabId, { type: 'aic-indicator', op: 'remove' }, { frameId: 0 }).catch(() => {});
}

export const sessions = new SessionManager();
