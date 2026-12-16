// The "agent is working" indicator: a glow around the page, a moving cursor and a Stop pill.
// Injected only into the session's own tabs, and only while the agent is active.

import { sessions, type Session } from './sessions';
import { getSettings } from './settings';

const IDLE_AFTER_MS = 6000;
const idleTimers = new Map<number, ReturnType<typeof setTimeout>>();

const COLORS: Record<string, string> = {
  grey: '#9aa0a6', blue: '#4c8bf5', red: '#ea4335', yellow: '#f9ab00', green: '#34a853',
  pink: '#f06292', purple: '#a142f4', cyan: '#24c1e0', orange: '#fa903e',
};

async function send(tabId: number, message: Record<string, unknown>): Promise<boolean> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'aic-indicator', ...message }, { frameId: 0 });
    return true;
  } catch {
    return false;
  }
}

async function ensure(tabId: number): Promise<boolean> {
  if (await send(tabId, { op: 'ping' }))
    return true;
  try {
    await chrome.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: ['content/indicator.js'], injectImmediately: true });
    return true;
  } catch {
    return false;
  }
}

export async function showWorking(session: Session, tabId: number, label?: string): Promise<void> {
  if (!(await getSettings()).indicator)
    return;
  if (sessions.ownerOf(tabId) !== session || !(await ensure(tabId)))
    return;
  await send(tabId, {
    op: 'show',
    state: session.stopped ? 'stopped' : 'working',
    name: session.title,
    color: COLORS[session.color] ?? COLORS.purple,
    sessionId: session.id,
    label,
  });
  clearTimeout(idleTimers.get(tabId));
  idleTimers.set(tabId, setTimeout(() => void send(tabId, { op: 'idle' }), IDLE_AFTER_MS));
}

export async function moveCursor(tabId: number, x: number, y: number, kind: 'move' | 'click' = 'move'): Promise<void> {
  if (!(await getSettings()).indicator)
    return;
  void send(tabId, { op: 'cursor', x, y, kind });
}

export async function setStopped(session: Session): Promise<void> {
  for (const tabId of session.tabs) {
    if (session.stopped)
      await send(tabId, { op: 'show', state: 'stopped', name: session.title, color: COLORS[session.color], sessionId: session.id });
    else
      await send(tabId, { op: 'idle' });
  }
}

export function removeFrom(tabId: number): void {
  clearTimeout(idleTimers.get(tabId));
  idleTimers.delete(tabId);
  void send(tabId, { op: 'remove' });
}

/** Re-shows the indicator after the page navigates, if the agent is still active there. */
export function onNavigated(session: Session, tabId: number): void {
  if (Date.now() - session.lastActivity < IDLE_AFTER_MS)
    void showWorking(session, tabId);
}
