import type { ToolResult } from '../../../../src/shared/protocol';
import { debuggerFor } from '../cdp';
import { dialogError } from '../input';
import type { Session } from '../sessions';
import { sessions } from '../sessions';
import { blockedBy, checkSite } from '../policy';
import { hostnameOf, isRestrictedUrl, sleep, ToolError } from '../util';

export interface Ctx {
  session: Session;
  /** Set while running inside browser_batch. */
  inBatch?: boolean;
  /** Filled by tools for GIF frames and the indicator. */
  effect?: { tabId?: number; x?: number; y?: number; x2?: number; y2?: number; kind?: string };
  /** session.cancelGen when the call started. */
  cancelGen?: number;
}

/** Throws when the user pressed Stop, or the agent cancelled this call, so long actions end early. */
export function checkContinue(ctx: Ctx): void {
  if (ctx.session.stopped)
    throw new ToolError(`The user stopped this agent session in the browser (${ctx.session.stopped}). The action was cut short.`, 'stopped');
  if (ctx.cancelGen !== undefined && ctx.session.cancelGen !== ctx.cancelGen)
    throw new ToolError('The call was cancelled.', 'cancelled');
}

export type ToolFn = (ctx: Ctx, args: Record<string, any>) => Promise<ToolResult>;

/** Resolves the tab for a call and checks that it can be used right now. */
export async function useTab(ctx: Ctx, args: Record<string, any>, options: { allowDialog?: boolean; allowRestricted?: boolean } = {}): Promise<number> {
  const tabId = await sessions.resolveTab(ctx.session, args.tabId);
  ctx.effect = { ...ctx.effect, tabId };
  if (!options.allowRestricted) {
    const tab = await chrome.tabs.get(tabId);
    if (isRestrictedUrl(tab.url))
      throw new ToolError(`Tab ${tabId} shows ${tab.url}, which browser extensions may not control. Navigate it to a normal web page first.`, 'restricted');
    // A blocked site that reached the tab some other way (a link, a redirect, the user dragged the
    // tab in) stays off limits, and with the "ask" policy a new site reached by a link is asked about
    // before the agent can read or act on it.
    const block = await blockedBy(tab.url ?? '');
    if (block)
      throw new ToolError(`Tab ${tabId} shows ${hostnameOf(tab.url)}, which is blocked for agents (${block.label}). Navigate it elsewhere or close it.`, 'blocked_site');
    await checkSite(ctx.session, tab.url ?? '');
  }
  const d = debuggerFor(tabId);
  if (!options.allowDialog && d.dialog)
    throw dialogError(d);
  return tabId;
}

/**
 * Makes the tab the visible one in its window when that window holds only this session's tabs,
 * so screenshots and input behave like a foreground tab. Never switches the user's own windows.
 */
export async function bringToFrontIfOwnWindow(session: Session, tabId: number): Promise<void> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab || tab.active)
    return;
  const windowTabs = await chrome.tabs.query({ windowId: tab.windowId });
  if (windowTabs.every(t => t.id !== undefined && sessions.ownerOf(t.id) === session))
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
}

export async function waitForLoad(tabId: number, timeoutMs = 15_000): Promise<'complete' | 'timeout'> {
  const deadline = Date.now() + timeoutMs;
  // Give a navigation that the action may have started a moment to begin.
  await sleep(50);
  while (Date.now() < deadline) {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab)
      return 'complete';
    if (tab.status === 'complete')
      return 'complete';
    if (debuggerFor(tabId).dialog)
      return 'complete';
    await sleep(100);
  }
  return 'timeout';
}

/** After an action: if it started a navigation, wait for it (briefly) so the next read sees the new page. */
export async function settleAfterAction(tabId: number, beforeUrl: string | undefined): Promise<string> {
  await sleep(80);
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab)
    return ' The tab closed.';
  if (tab.status === 'loading' || (tab.pendingUrl && tab.pendingUrl !== beforeUrl)) {
    const state = await waitForLoad(tabId, 10_000);
    const after = await chrome.tabs.get(tabId).catch(() => undefined);
    if (after && after.url !== beforeUrl)
      return ` The page navigated to ${after.url}${state === 'timeout' ? ' (still loading)' : ''}.`;
  } else if (tab.url !== beforeUrl) {
    return ` The URL changed to ${tab.url}.`;
  }
  return '';
}

export function tabLine(tab: chrome.tabs.Tab, current?: number): string {
  const flags = [tab.id === current ? 'current' : '', tab.active ? 'active' : '', tab.status === 'loading' ? 'loading' : ''].filter(Boolean);
  return `- tabId ${tab.id}: "${tab.title || '(no title)'}" ${tab.url || tab.pendingUrl || 'about:blank'}${flags.length ? ` (${flags.join(', ')})` : ''}`;
}

export function normalizeUrl(input: string): string {
  const url = input.trim();
  if (!url)
    throw new ToolError('url is empty.', 'bad_args');
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^(about|data|javascript|file|mailto|blob|view-source|chrome|chrome-extension):/i.test(url))
    return url;
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/.test(url))
    return `http://${url}`;
  return `https://${url}`;
}
