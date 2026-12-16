import { debuggerFor } from '../cdp';
import { checkSite } from '../policy';
import { sessions } from '../sessions';
import { hostnameOf, isRestrictedUrl, sleep, text, ToolError } from '../util';
import { normalizeUrl, tabLine, useTab, waitForLoad, type ToolFn } from './common';

async function sessionTabs(ctx: Parameters<ToolFn>[0]): Promise<chrome.tabs.Tab[]> {
  const tabs = await Promise.all([...ctx.session.tabs].map(id => chrome.tabs.get(id).catch(() => undefined)));
  return tabs.filter((t): t is chrome.tabs.Tab => !!t).sort((a, b) => a.windowId - b.windowId || a.index - b.index);
}

export const tabsContext: ToolFn = async (ctx, args) => {
  let tabs = await sessionTabs(ctx);
  let created = false;
  if (!tabs.length && args.createIfEmpty) {
    await sessions.createTab(ctx.session, {});
    tabs = await sessionTabs(ctx);
    created = true;
  }
  const s = ctx.session;
  const head = `Session "${s.title}" (tab group "${s.title}", ${s.color})${s.stopped ? ` — STOPPED: ${s.stopped}` : ''}.`;
  if (!tabs.length) {
    return text(`${head}\nNo tabs yet. Call tabs_context_mcp with createIfEmpty: true, or tabs_create_mcp.`, { session: s.title, tabs: [] });
  }
  const lines = tabs.map(t => tabLine(t, s.currentTabId));
  return text(`${head}${created ? ' Created a new tab.' : ''}\n${tabs.length} tab(s):\n${lines.join('\n')}`, {
    session: s.title,
    color: s.color,
    currentTabId: s.currentTabId,
    tabs: tabs.map(t => ({ tabId: t.id, title: t.title, url: t.url, active: t.active })),
  });
};

export const tabsCreate: ToolFn = async (ctx, args) => {
  let url: string | undefined;
  if (typeof args.url === 'string' && args.url) {
    url = normalizeUrl(args.url);
    checkScheme(url);
    await checkSite(ctx.session, url);
  }
  const tab = await sessions.createTab(ctx.session, { url, background: !!args.background });
  ctx.effect = { tabId: tab.id };
  if (url)
    await waitForLoad(tab.id!, 20_000);
  const fresh = await chrome.tabs.get(tab.id!).catch(() => tab);
  return text(`Created tab ${tab.id} in group "${ctx.session.title}"${url ? `: "${fresh.title}" ${fresh.url}` : ''}. It is now the current tab.`, { tabId: tab.id, url: fresh.url, title: fresh.title });
};

export const tabsClose: ToolFn = async (ctx, args) => {
  if (args.tabId === undefined)
    throw new ToolError('tabId is required.', 'bad_args');
  const tabId = await sessions.resolveTab(ctx.session, args.tabId);
  await sessions.release(tabId, { keepInGroup: true });
  await chrome.tabs.remove(tabId).catch(() => {});
  const left = ctx.session.tabs.size;
  return text(`Closed tab ${tabId}. ${left ? `${left} tab(s) left in the group; current tab is ${ctx.session.currentTabId}.` : 'The group has no tabs left.'}`);
};

function checkScheme(url: string): void {
  if (/^javascript:/i.test(url))
    throw new ToolError('javascript: URLs are not allowed. Use javascript_tool to run code.', 'bad_args');
  if (isRestrictedUrl(url))
    throw new ToolError(`Agents may not open browser pages like ${url}.`, 'restricted');
  // Local files can hold anything (keys, documents); agents may not open them.
  if (/^\s*file:/i.test(url))
    throw new ToolError('Agents may not open local files (file:// URLs). Use file_upload to give a page a file.', 'restricted');
}

export const navigate: ToolFn = async (ctx, args) => {
  if (typeof args.url !== 'string' || !args.url)
    throw new ToolError('url is required.', 'bad_args');
  let tabId: number;
  try {
    tabId = await useTab(ctx, args, { allowRestricted: true, allowDialog: true });
  } catch (error: any) {
    if (error?.code !== 'no_tab' || args.tabId !== undefined)
      throw error;
    // Like Claude in Chrome: navigate without a tab gets the session a tab first.
    const tab = await sessions.createTab(ctx.session, {});
    tabId = tab.id!;
    ctx.effect = { tabId };
  }
  const d = debuggerFor(tabId);
  if (d.dialog && d.dialog.type !== 'beforeunload')
    throw new ToolError(`A JavaScript ${d.dialog.type} dialog is open: "${d.dialog.message}". Answer it with handle_dialog first.`, 'dialog_open');
  const before = await chrome.tabs.get(tabId);

  if (args.url === 'back' || args.url === 'forward') {
    const history = await d.send('Page.getNavigationHistory').catch(() => undefined);
    if (history) {
      const target = history.entries[history.currentIndex + (args.url === 'back' ? -1 : 1)];
      if (!target)
        throw new ToolError(`There is no page to go ${args.url} to.`, 'no_history');
      await checkSite(ctx.session, target.url);
      await d.send('Page.navigateToHistoryEntry', { entryId: target.id });
    } else if (args.url === 'back') {
      await chrome.tabs.goBack(tabId);
    } else {
      await chrome.tabs.goForward(tabId);
    }
    await waitForLoad(tabId, 20_000);
    return await describeArrival(tabId, before.url);
  }

  const url = normalizeUrl(args.url);
  checkScheme(url);
  await checkSite(ctx.session, url);

  let beforeUnload = false;
  const off = d.onEvent((method, params) => {
    if (method === 'Page.javascriptDialogOpening' && params.type === 'beforeunload')
      beforeUnload = true;
  });
  try {
    if (isRestrictedUrl(before.url)) {
      await chrome.tabs.update(tabId, { url });
    } else {
      const navigation = d.send('Page.navigate', { url, transitionType: 'typed' });
      const winner = await Promise.race([navigation, (async () => {
        for (let i = 0; i < 40 && !beforeUnload; i++)
          await sleep(50);
        return beforeUnload ? 'beforeunload' : undefined;
      })()]);
      if (winner === 'beforeunload' || beforeUnload) {
        if (!args.force) {
          await d.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
          throw new ToolError('The page asks "Leave site? Changes you made may not be saved." Navigation was cancelled. If losing the unsaved input is fine, call navigate again with force: true.', 'beforeunload');
        }
        await d.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => {});
      }
      const result = await navigation.catch(() => undefined);
      if (result?.errorText && result.errorText !== 'net::ERR_ABORTED')
        throw new ToolError(`Could not load ${url}: ${result.errorText}.`, 'load_failed');
    }
  } finally {
    off();
  }
  const state = await waitForLoad(tabId, 30_000);
  return await describeArrival(tabId, before.url, state === 'timeout');
};

async function describeArrival(tabId: number, beforeUrl: string | undefined, slow = false): Promise<ReturnType<ToolFn> extends Promise<infer R> ? R : never> {
  const tab = await chrome.tabs.get(tabId);
  const url = tab.url || tab.pendingUrl || '';
  if (url.startsWith(chrome.runtime.getURL('ui/blocked.html')))
    throw new ToolError('That site is blocked for agents (a redirect led to a blocked site). Do not try to reach it another way.', 'blocked_site');
  const notes: string[] = [];
  if (slow)
    notes.push('The page is still loading.');
  const d = debuggerFor(tabId);
  if (d.dialog)
    notes.push(`A JavaScript ${d.dialog.type} dialog is open: "${d.dialog.message}". Answer it with handle_dialog.`);
  return text(`Tab ${tabId} is at ${url}${tab.title ? ` — "${tab.title}"` : ''}.${beforeUrl && hostnameOf(beforeUrl) !== hostnameOf(url) ? '' : ''}${notes.length ? ' ' + notes.join(' ') : ''}`, { tabId, url, title: tab.title });
}

export const resizeWindow: ToolFn = async (ctx, args) => {
  const width = Math.round(Number(args.width));
  const height = Math.round(Number(args.height));
  if (!(width >= 200 && height >= 150 && width <= 10000 && height <= 10000))
    throw new ToolError('width and height must be numbers between 200x150 and 10000x10000.', 'bad_args');
  const tabId = await useTab(ctx, args, { allowRestricted: true, allowDialog: true });
  const tab = await chrome.tabs.get(tabId);
  const shared = (await chrome.tabs.query({ windowId: tab.windowId })).some(t => t.id !== undefined && sessions.ownerOf(t.id) !== ctx.session);
  await chrome.windows.update(tab.windowId, { state: 'normal' }).catch(() => {});
  let win: chrome.windows.Window;
  try {
    win = await chrome.windows.update(tab.windowId, { width, height });
  } catch (error: any) {
    const message = String(error?.message ?? error);
    if (/bounds|screen/i.test(message))
      throw new ToolError(`A ${width}x${height} window does not fit on this screen. Try a smaller size.`, 'bad_args');
    throw error;
  }
  return text(`Resized the window of tab ${tabId} to ${win.width}x${win.height}.${win.width !== width || win.height !== height ? ' (The window manager adjusted the size.)' : ''}${shared ? ' Note: this window also has the user\'s own tabs.' : ''}`, { width: win.width, height: win.height });
};

export const handleDialog: ToolFn = async (ctx, args) => {
  const tabId = await useTab(ctx, args, { allowDialog: true, allowRestricted: true });
  const d = debuggerFor(tabId);
  if (!d.dialog)
    return text('No JavaScript dialog is open in this tab.');
  const info = d.dialog;
  await d.send('Page.handleJavaScriptDialog', { accept: !!args.accept, promptText: typeof args.promptText === 'string' ? args.promptText : undefined });
  d.dialog = undefined;
  await sleep(100);
  return text(`${args.accept ? 'Accepted' : 'Dismissed'} the ${info.type} dialog "${info.message}".`);
};

export const sessionInfo: ToolFn = async (ctx) => {
  const s = ctx.session;
  const tabs = await sessionTabs(ctx);
  return text([
    `Session "${s.title}" (id ${s.id}), color ${s.color}${s.stopped ? `, stopped: ${s.stopped}` : ''}.`,
    `Clients connected: ${s.clients.size}. Persistent: ${!!s.spec.persistent}.`,
    tabs.length ? tabs.map(t => tabLine(t, s.currentTabId)).join('\n') : 'No tabs.',
  ].join('\n'), { id: s.id, title: s.title, color: s.color, tabs: tabs.map(t => t.id) });
};

export const sessionEnd: ToolFn = async (ctx, args) => {
  await sessions.end(ctx.session, { closeTabs: !!args.closeTabs });
  return text(`Ended session "${ctx.session.title}". ${args.closeTabs ? 'Its tabs were closed.' : 'Its tabs stay open in a grey group.'}`);
};
