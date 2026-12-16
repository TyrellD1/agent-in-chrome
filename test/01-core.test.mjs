import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, images, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, b;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'core' });
  a = await connect(browser, { name: 'alpha' });
  b = await connect(browser, { name: 'beta' });
});

after(async () => {
  a?.close();
  b?.close();
  await browser?.close();
  await server?.close();
});

async function groups() {
  return (await a.debug('groups')).structured;
}

describe('tabs and sessions', () => {
  test('tabs_context_mcp creates the first tab in a named, colored group', async () => {
    const r = await a.call('tabs_context_mcp', { createIfEmpty: true });
    assert.match(textOf(r), /Session "alpha"/);
    const tabs = r.structured.tabs;
    assert.ok(Array.isArray(tabs) && tabs.length === 1, JSON.stringify(r.structured));
    const g = (await groups()).find(g => g.title === 'alpha');
    assert.ok(g, 'group "alpha" exists');
    assert.deepEqual(g.tabs, [tabs[0].tabId]);
  });

  test('without createIfEmpty, an empty session says how to start', async () => {
    const r = await b.call('tabs_context_mcp', {});
    assert.match(textOf(r), /no tabs|tabs_create_mcp|createIfEmpty/i);
  });

  test('tabs_create_mcp opens a tab with a URL in the same group', async () => {
    const r = await a.call('tabs_create_mcp', { url: server.url('/index.html') });
    assert.match(textOf(r), /Fixture home/);
    const g = (await groups()).find(g => g.title === 'alpha');
    assert.equal(g.tabs.length, 2);
  });

  test('sessions are isolated: one cannot use the other\'s tabs', async () => {
    const ctx = await a.call('tabs_context_mcp', {});
    const tabId = (ctx.structured.tabs)[0].tabId;
    await b.call('tabs_create_mcp', { url: server.url('/form.html') });
    const r = await b.raw('navigate', { url: server.url('/'), tabId });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /another agent session|not in this session|belongs/i);
    const bctx = await b.call('tabs_context_mcp', {});
    assert.ok(!(bctx.structured.tabs).some(t => t.tabId === tabId));
    const bg = (await groups()).find(g => g.title === 'beta');
    assert.ok(bg && bg.color !== (await groups()).find(g => g.title === 'alpha').color, 'different colors');
  });

  test('tabs the user opens are not visible to agents', async () => {
    const { structured } = await a.debug('open-user-tab', { url: server.url('/article.html') });
    const r = await a.raw('get_page_text', { tabId: structured.tabId });
    assert.equal(r.isError, true);
  });

  test('a user tab dragged into the agent group joins that session; dragging it out releases it', async () => {
    const { structured } = await a.debug('open-user-tab', { url: server.url('/index.html') });
    const userTab = structured.tabId;
    const g = (await groups()).find(g => g.title === 'alpha');
    await a.debug('group-tab', { tabId: userTab, groupId: g.id });
    await waitFor(async () => {
      const ctx = await a.call('tabs_context_mcp', {});
      return (ctx.structured.tabs).some(t => t.tabId === userTab);
    }, { message: 'dragged tab to join the session' });
    await a.debug('ungroup-tab', { tabId: userTab });
    await waitFor(async () => {
      const ctx = await a.call('tabs_context_mcp', {});
      return !(ctx.structured.tabs).some(t => t.tabId === userTab);
    }, { message: 'ungrouped tab to leave the session' });
  });

  test('ungrouping the only tab of a session gives it back to the user', async () => {
    const solo = await connect(browser, { name: 'solo' });
    try {
      const created = await solo.call('tabs_create_mcp', { url: server.url('/index.html') });
      const tabId = created.structured.tabId;
      await solo.debug('ungroup-tab', { tabId });
      await waitFor(async () => !(await solo.call('tabs_context_mcp', {})).structured.tabs.some(t => t.tabId === tabId), { message: 'the last tab left the session' });
      const r = await solo.raw('computer', { action: 'screenshot', tabId });
      assert.equal(r.isError, true);
    } finally {
      solo.close();
    }
  });

  test('tabs_close_mcp closes only session tabs', async () => {
    const created = await a.call('tabs_create_mcp', { url: 'about:blank' });
    const tabId = created.structured?.tabId;
    assert.ok(tabId, JSON.stringify(created.structured));
    await a.call('tabs_close_mcp', { tabId });
    const ctx = await a.call('tabs_context_mcp', {});
    assert.ok(!(ctx.structured.tabs).some(t => t.tabId === tabId));
  });
});

describe('navigate', () => {
  test('goes to a URL, normalizes bare hosts, and goes back and forward', async () => {
    let r = await a.call('navigate', { url: server.url('/index.html') });
    assert.match(textOf(r), /Fixture home/);
    r = await a.call('navigate', { url: `127.0.0.1:${server.port}/form.html` });
    assert.match(textOf(r), /Form page/);
    r = await a.call('navigate', { url: 'back' });
    assert.match(textOf(r), /Fixture home/);
    r = await a.call('navigate', { url: 'forward' });
    assert.match(textOf(r), /Form page/);
  });

  test('follows redirects and reports the final URL', async () => {
    const r = await a.call('navigate', { url: server.url('/redirect?to=/article.html') });
    assert.match(textOf(r), /article\.html/);
  });

  test('refuses browser-internal pages', async () => {
    const r = await a.raw('navigate', { url: 'chrome://settings' });
    assert.equal(r.isError, true);
  });
});

describe('reading', () => {
  test('read_page lists elements with refs; interactive filter drops text', async () => {
    await a.call('navigate', { url: server.url('/form.html') });
    const all = await a.text('read_page', {});
    assert.match(all, /heading "Sign up"/);
    assert.match(all, /textbox "Full name" \[ref_\d+\]/);
    assert.match(all, /combobox "Country"/);
    assert.match(all, /checkbox "I agree to the terms"/);
    assert.match(all, /button "Create account"/);
    const interactive = await a.text('read_page', { filter: 'interactive' });
    assert.doesNotMatch(interactive, /heading "Sign up"/);
    assert.match(interactive, /button "Create account"/);
    assert.match(interactive, /disabled/);
  });

  test('read_page depth and ref_id focus the tree', async () => {
    const all = await a.text('read_page', {});
    const fieldset = refOf(all, /group "Plan"/);
    const sub = await a.text('read_page', { ref_id: fieldset });
    assert.match(sub, /radio "Free"/);
    assert.doesNotMatch(sub, /Full name/);
    const shallow = await a.text('read_page', { depth: 1 });
    assert.ok(shallow.length < all.length);
  });

  test('read_page caps output and says so', async () => {
    await a.call('navigate', { url: server.url('/article.html') });
    const r = await a.text('read_page', { max_chars: 2000 });
    assert.ok(r.length < 3000, `length ${r.length}`);
    assert.match(r, /truncated|cut|more/i);
  });

  test('get_page_text prefers the article and drops the menu', async () => {
    const t = await a.text('get_page_text', {});
    assert.match(t, /The long article/);
    assert.match(t, /END OF ARTICLE MARKER/);
    assert.doesNotMatch(t, /Site menu noise/);
  });

  test('find returns matching refs ranked', async () => {
    await a.call('navigate', { url: server.url('/form.html') });
    const t = await a.text('find', { query: 'submit button' });
    assert.match(t.split('\n')[1] ?? t, /Create account/);
    const t2 = await a.text('find', { query: 'email field' });
    assert.match(t2, /textbox "Email"/);
  });

  test('stale refs from a previous page are rejected', async () => {
    const before = await a.text('read_page', { filter: 'interactive' });
    const ref = refOf(before, /button "Create account"/);
    await a.call('navigate', { url: server.url('/index.html') });
    const r = await a.raw('computer', { action: 'left_click', ref });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /ref|read_page|find/i);
  });
});

describe('screenshots', () => {
  test('screenshot returns an image no larger than the limits, with its frame size', async () => {
    await a.call('navigate', { url: server.url('/colors.html') });
    const r = await a.call('computer', { action: 'screenshot' });
    const [img] = images(r);
    assert.ok(img, 'has an image');
    assert.match(img.mimeType, /image\/(jpeg|png)/);
    const m = /(\d+)x(\d+)/.exec(textOf(r));
    assert.ok(m);
    const [w, h] = [Number(m[1]), Number(m[2])];
    assert.ok(Math.max(w, h) <= 1568 && w * h <= 1_150_000, `${w}x${h}`);
  });

  test('screenshots of wide windows stay within the pixel budget', async () => {
    await a.call('resize_window', { width: 1800, height: 1100 });
    for (let i = 0; i < 2; i++) {
      const r = await a.call('computer', { action: 'screenshot' });
      const [w, h] = /(\d+)x(\d+)/.exec(textOf(r)).slice(1).map(Number);
      assert.ok(Math.max(w, h) <= 1568 && w * h <= 1_150_000, `${w}x${h}`);
    }
    await a.call('resize_window', { width: 1280, height: 900 });
  });

  test('zoom returns a close-up of a region', async () => {
    const r = await a.call('computer', { action: 'zoom', region: [0, 200, 100, 250] });
    const [img] = images(r);
    assert.ok(img);
    assert.match(textOf(r), /zoom|region/i);
  });

  test('screenshot of a background tab works', async () => {
    const ctx = await a.call('tabs_context_mcp', {});
    const tabs = ctx.structured.tabs;
    const other = tabs.find(t => t.tabId !== ctx.structured.currentTabId) ?? tabs[0];
    const r = await a.call('computer', { action: 'screenshot', tabId: other.tabId });
    assert.ok(images(r).length === 1);
  });
});

describe('ending sessions', () => {
  test('when a session ends, its group turns grey with a check mark and tabs stay', async () => {
    const c = await connect(browser, { name: 'gamma' });
    await c.call('tabs_context_mcp', { createIfEmpty: true });
    c.close();
    const g = await waitFor(async () => (await groups()).find(g => g.title?.includes('gamma') && g.color === 'grey'), { timeout: 15000, message: 'grey group' });
    assert.match(g.title, /✓/);
    assert.equal(g.tabs.length, 1);
  });

  test('a resumed session adopts its grey group', async () => {
    const c = await connect(browser, { name: 'gamma', resume: true });
    const r = await c.call('tabs_context_mcp', {});
    assert.equal((r.structured.tabs).length, 1);
    const g = (await groups()).find(g => g.title === 'gamma');
    assert.ok(g && g.color !== 'grey');
    c.close();
  });

  test('two calls in a row from one session run in order', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    const results = await Promise.all([
      a.call('computer', { action: 'left_click', ref: refOf(await a.text('read_page', { filter: 'interactive' }), /Say hello/) }),
      a.call('javascript_tool', { action: 'javascript_exec', text: 'document.getElementById("out").textContent' }),
    ]);
    assert.match(textOf(results[1]), /clicked 1/);
    await sleep(10);
  });
});
