import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'safety' });
  a = await connect(browser, { name: 'agent' });
  // A second session plays the user: it answers browser questions while the agent's call waits.
  admin = await connect(browser, { name: 'admin' });
  await a.call('tabs_context_mcp', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  admin?.close();
  await browser?.close();
  await server?.close();
});

const js = async expr => textOf(await a.call('javascript_tool', { action: 'javascript_exec', text: expr }));
const currentUrl = async () => {
  const ctx = await a.call('tabs_context_mcp', {});
  return ctx.structured.tabs.find(t => t.tabId === ctx.structured.currentTabId).url;
};

describe('blocked sites', () => {
  test('navigate refuses a blocked category site without loading it', async () => {
    const r = await a.raw('navigate', { url: 'https://www.paypal.com/signin' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /blocked for agents/);
    assert.match(textOf(r), /Banking/);
  });

  test('a page that sends the agent tab to a blocked site lands on the blocked page', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    await a.raw('javascript_tool', { action: 'javascript_exec', text: 'location.href = "https://www.bet365.com/"; 1' });
    const url = await waitFor(async () => { const u = await currentUrl(); return u.includes('blocked.html') && u; }, { message: 'redirect to blocked page' });
    assert.match(url, /category=gambling/);
    assert.match(url, /bet365/);
  });

  test('a popup from an agent tab that opens a blocked site is caught too', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    await a.raw('javascript_tool', { action: 'javascript_exec', text: 'window.open("https://www.pokerstars.com/", "_blank"); 1' });
    const tab = await waitFor(async () => {
      const ctx = await a.call('tabs_context_mcp', {});
      return ctx.structured.tabs.find(t => /blocked\.html/.test(t.url) && /pokerstars/.test(t.url));
    }, { message: 'popup redirected to the blocked page' });
    assert.ok(tab);
    await a.call('tabs_close_mcp', { tabId: tab.tabId });
  });

  test('a page script cannot press the Resume button on a stopped agent', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    await a.call('computer', { action: 'screenshot' });
    // The page schedules every kind of fake click it can on the indicator, then the user stops the agent.
    await a.call('javascript_tool', { action: 'javascript_exec', text: `setTimeout(() => {
      const host = document.querySelector('[data-aic-indicator]');
      host?.click();
      host?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      const el = document.elementFromPoint(innerWidth / 2, innerHeight - 30);
      el?.click();
      el?.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
      host?.shadowRoot?.querySelector('button')?.click();
    }, 700); 1` });
    await a.debug('stop');
    await sleep(1500);
    const r = await a.raw('computer', { action: 'screenshot' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /stopped/);
    await a.debug('resume');
  });

  test('user tabs are not affected by the agent block rules', async () => {
    const { structured } = await a.debug('open-user-tab', { url: 'about:blank' });
    assert.ok(structured.tabId);
    // The rule is scoped to agent tab ids; we only check the rule set is not global.
    const tabs = (await a.debug('tabs')).structured.tabs;
    assert.ok(tabs.some(t => t.id === structured.tabId && !t.owner));
  });

  test('site rules: block a host, then allow it again', async () => {
    await a.debug('settings', { settings: { siteRules: [{ pattern: 'localhost', action: 'block' }] } });
    const r = await a.raw('navigate', { url: server.otherOrigin('/index.html') });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /site rules/);
    await a.call('navigate', { url: server.url('/index.html') });
    await a.raw('javascript_tool', { action: 'javascript_exec', text: `location.href = ${JSON.stringify(server.otherOrigin('/form.html'))}; 1` });
    await waitFor(async () => (await currentUrl()).includes('blocked.html'), { message: 'custom block redirect' });
    await a.debug('settings', { settings: { siteRules: [] } });
    const ok = await a.call('navigate', { url: server.otherOrigin('/index.html') });
    assert.match(textOf(ok), /Fixture home/);
  });

  test('"ask" policy: the user is asked once per session per site', async () => {
    await a.debug('settings', { settings: { sitePolicy: 'ask' } });
    try {
      const pending = a.raw('navigate', { url: server.url('/form.html') });
      await sleep(500);
      await admin.debug('answer', { answer: 'deny' });
      const denied = await pending;
      assert.equal(denied.isError, true);
      assert.match(textOf(denied), /did not allow/);

      const again = a.raw('navigate', { url: server.url('/form.html') });
      await sleep(500);
      await admin.debug('answer', { answer: 'once' });
      assert.match(textOf(await again), /Form page/);
      // Approved for this session: no second question.
      const third = await a.call('navigate', { url: server.url('/index.html') });
      assert.match(textOf(third), /Fixture home/);
    } finally {
      await a.debug('settings', { settings: { sitePolicy: 'allow' } });
    }
  });
});

describe('risky actions', () => {
  test('agent-confirm: a "Buy now" click is held until the agent repeats it with confirm', async () => {
    await a.call('navigate', { url: server.url('/risky.html') });
    const snap = await a.text('read_page', { filter: 'interactive' });
    const buy = refOf(snap, /button "Buy now"/);
    const held = await a.raw('computer', { action: 'left_click', ref: buy });
    assert.equal(held.isError, true);
    assert.match(textOf(held), /Held for confirmation/);
    assert.equal(await js('document.getElementById("st").textContent'), '');
    await a.call('computer', { action: 'left_click', ref: buy, confirm: true });
    assert.equal(await js('document.getElementById("st").textContent'), 'ORDERED');
  });

  test('harmless buttons are not held', async () => {
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /button "Add to cart"/) });
    assert.equal(await js('document.getElementById("st").textContent'), 'in cart');
  });

  test('a click by coordinate on a risky button is held too', async () => {
    const rect = JSON.parse(await js('JSON.stringify(document.getElementById("del").getBoundingClientRect())'));
    const shot = await a.call('computer', { action: 'screenshot' });
    const k = Number(/(\d+)x\d+/.exec(textOf(shot))[1]) / Number(await js('innerWidth'));
    const r = await a.raw('computer', { action: 'left_click', coordinate: [Math.round((rect.left + rect.width / 2) * k), Math.round((rect.top + rect.height / 2) * k)] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /delete/i);
  });

  test('Enter in a payment form is held', async () => {
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /textbox "Card number"/) });
    const r = await a.raw('computer', { action: 'key', text: 'Return' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Held for confirmation/);
    assert.notEqual(await js('document.getElementById("st").textContent'), 'PAID');
  });

  test('browser-confirm: the user answers in the browser', async () => {
    await a.debug('settings', { settings: { riskyActions: 'browser-confirm' } });
    try {
      const snap = await a.text('read_page', { filter: 'interactive' });
      const del = refOf(snap, /button "Delete account"/);
      const denied = a.raw('computer', { action: 'left_click', ref: del });
      await sleep(400);
      await admin.debug('answer', { answer: 'deny' });
      assert.match(textOf(await denied), /did not allow/);
      const allowed = a.raw('computer', { action: 'left_click', ref: del });
      await sleep(400);
      await admin.debug('answer', { answer: 'allow' });
      assert.equal((await allowed).isError, undefined);
      assert.equal(await js('document.getElementById("st").textContent'), 'DELETED');
    } finally {
      await a.debug('settings', { settings: { riskyActions: 'agent-confirm' } });
    }
  });

  test('off: nothing is held', async () => {
    await a.debug('settings', { settings: { riskyActions: 'off' } });
    try {
      await a.call('navigate', { url: server.url('/risky.html') });
      const snap = await a.text('read_page', { filter: 'interactive' });
      await a.call('computer', { action: 'left_click', ref: refOf(snap, /button "Buy now"/) });
      assert.equal(await js('document.getElementById("st").textContent'), 'ORDERED');
    } finally {
      await a.debug('settings', { settings: { riskyActions: 'agent-confirm' } });
    }
  });
});

describe('stop button and indicator', () => {
  test('the indicator is on the page while the agent works and is not part of read_page', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    await a.call('computer', { action: 'screenshot' });
    const present = await waitFor(async () => (await js('!!document.querySelector("[data-aic-indicator]")')) === 'true', { message: 'indicator element' });
    assert.ok(present);
    const snap = await a.text('read_page', {});
    assert.doesNotMatch(snap, /is working|Stop/);
    const text = await a.text('get_page_text', {});
    assert.doesNotMatch(text, /is working/);
  });

  test('a stopped session cannot act until resumed', async () => {
    await a.debug('stop');
    const r = await a.raw('computer', { action: 'screenshot' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /stopped/);
    const ctx = await a.call('tabs_context_mcp', {});
    assert.match(textOf(ctx), /STOPPED/);
    // Other sessions keep working.
    const other = await admin.call('tabs_context_mcp', { createIfEmpty: true });
    assert.ok(other);
    await a.debug('resume');
    await a.call('computer', { action: 'screenshot' });
  });
});
