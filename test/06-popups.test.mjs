// Popups and background tabs. These cover the problems found with the Playwright extension on
// Hyprland: input dropped in background tabs, and window.open popups with window features.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'popups' });
  a = await connect(browser, { name: 'pop' });
  await a.call('tabs_context_mcp', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  await browser?.close();
  await server?.close();
});

const js = async (expr, tabId) => textOf(await a.call('javascript_tool', { action: 'javascript_exec', text: expr, tabId }));
async function sessionTabs() {
  return (await a.call('tabs_context_mcp', {})).structured.tabs;
}
async function windows() {
  return (await a.debug('tabs')).structured;
}

describe('popups', () => {
  test('window.open with window features opens as a normal tab in the agent group, and input works there', async () => {
    await a.call('navigate', { url: server.url('/popup.html') });
    const opener = (await a.call('tabs_context_mcp', {})).structured.currentTabId;
    const before = (await sessionTabs()).length;
    const snap = await a.text('read_page', { filter: 'interactive' });
    const r = await a.call('computer', { action: 'left_click', ref: refOf(snap, /button "Open chat popup"/) });
    const tabs = await waitFor(async () => { const t = await sessionTabs(); return t.length > before && t; }, { message: 'popup claimed by the session' });
    const popup = tabs.find(t => t.url.includes('k=feat'));
    assert.ok(popup, JSON.stringify(tabs));
    assert.match(textOf(r), /new tab|opened|popup/i);
    const { tabs: all, windows: wins } = await windows();
    const popupWin = wins.find(w => w.id === all.find(t => t.id === popup.tabId).windowId);
    assert.equal(popupWin.type, 'normal', 'the popup is a normal window/tab, not a popup window');
    // The popup keeps its opener, so sites that talk back to the opener still work.
    assert.equal(await js('document.getElementById("opener").textContent', popup.tabId), 'has opener: true');
    const psnap = await a.text('read_page', { tabId: popup.tabId, filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(psnap, /button "Reply to opener"/), tabId: popup.tabId });
    assert.equal(await js('document.getElementById("reply").textContent', popup.tabId), 'Replied');
    await waitFor(async () => (await js('document.getElementById("msg").textContent', opener)) === 'got hello from popup', { message: 'opener got the message' });
  });

  test('target=_blank links and plain window.open join the group too', async () => {
    const opener = (await sessionTabs()).find(t => t.url.includes('popup.html')).tabId;
    const snap = await a.text('read_page', { tabId: opener, filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /link "Open link in new tab"/), tabId: opener });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /button "Open plain tab"/), tabId: opener });
    const tabs = await waitFor(async () => { const t = await sessionTabs(); return t.some(x => x.url.includes('k=link')) && t.some(x => x.url.includes('k=plain')) && t; }, { message: 'both new tabs in the session' });
    const groups = (await a.debug('groups')).structured;
    const g = groups.find(g => g.title === 'pop');
    for (const t of tabs)
      assert.ok(g.tabs.includes(t.tabId), `tab ${t.tabId} is in the group`);
  });
});

describe('background tabs', () => {
  test('mouse input works in a session tab that is not the active tab', async () => {
    const t1 = await a.call('tabs_create_mcp', { url: server.url('/mouse.html') });
    await a.call('tabs_create_mcp', { url: server.url('/index.html') });
    const bg = t1.structured.tabId;
    const { tabs } = await windows();
    assert.equal(tabs.find(t => t.id === bg).active, false, 'first tab is in the background');
    const shot = await a.call('computer', { action: 'screenshot', tabId: bg });
    const k = Number(/(\d+)x\d+/.exec(textOf(shot))[1]) / Number(await js('innerWidth', bg));
    await a.call('computer', { action: 'left_click', coordinate: [Math.round(150 * k), Math.round(150 * k)], tabId: bg });
    await a.call('computer', { action: 'left_click_drag', start_coordinate: [Math.round(630 * k), Math.round(130 * k)], coordinate: [Math.round(700 * k), Math.round(200 * k)], tabId: bg });
    const log = await js('document.getElementById("log").textContent', bg);
    assert.match(log, /click@/);
    assert.match(log, /dropped@/);
  });

  test('typing works in a background tab', async () => {
    const t = await a.call('tabs_create_mcp', { url: server.url('/keys.html') });
    await a.call('tabs_create_mcp', { url: server.url('/index.html') });
    const snap = await a.text('read_page', { tabId: t.structured.tabId, filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /textbox "Type here"/), tabId: t.structured.tabId });
    await a.call('computer', { action: 'type', text: 'bg typing', tabId: t.structured.tabId });
    assert.equal(await js('document.getElementById("t").value', t.structured.tabId), 'bg typing');
  });
});
