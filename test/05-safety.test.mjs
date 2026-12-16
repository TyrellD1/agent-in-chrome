import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startMcp, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a, admin;
const MAPPED = ['betfair.com', 'williamhill.com', 'ladbrokes.com'];

before(async () => {
  server = await startServer();
  // A few sites from the gambling list resolve to the fixture server, so per-site unblocks can be checked
  // with real page loads. Every other blocked site is stopped before any lookup.
  browser = await startBrowser({ name: 'safety', extraArgs: [`--host-resolver-rules=${MAPPED.map(d => `MAP ${d} 127.0.0.1, MAP *.${d} 127.0.0.1`).join(', ')}`] });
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
const site = (host, p = '/index.html') => `http://${host}:${server.port}${p}`;
const resetSafety = () => a.debug('settings', { settings: { siteRules: [], blockedCategories: { financial: true, gambling: true, adult: true, piracy: true }, unblockedSites: {} } });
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

  test('a host name with a trailing dot is still blocked', async () => {
    const r = await a.raw('navigate', { url: 'https://www.paypal.com./signin' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /blocked for agents/);
    const upper = await a.raw('navigate', { url: 'HTTPS://WWW.PAYPAL.COM/' });
    assert.equal(upper.isError, true);
    assert.match(textOf(upper), /blocked for agents/);
  });

  test('local files and browser pages cannot be opened', async () => {
    for (const url of ['file:///etc/passwd', 'about:settings', 'CHROME://settings']) {
      const r = await a.raw('navigate', { url });
      assert.equal(r.isError, true, url);
      assert.match(textOf(r), /may not open/, url);
    }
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
      // A link (here, a script) takes the tab to a new site: the next tool asks before reading it.
      await a.call('javascript_tool', { action: 'javascript_exec', text: `location.href = ${JSON.stringify(server.url('/article.html').replace('127.0.0.1', 'localhost'))}; 1` });
      await waitFor(async () => (await currentUrl()).includes('localhost'), { message: 'tab on the new host' });
      const read = a.raw('get_page_text', {});
      await sleep(500);
      await admin.debug('answer', { answer: 'deny' });
      const refused = await read;
      assert.equal(refused.isError, true);
      assert.match(textOf(refused), /did not allow/);
    } finally {
      await a.debug('settings', { settings: { sitePolicy: 'allow' } });
    }
  });
});

describe('category catch-all and per-site unblocks', () => {
  after(resetSafety);

  test('the catch-all: a category turned off lets all its sites open, turned on blocks them all', async () => {
    await a.debug('settings', { settings: { blockedCategories: { gambling: false } } });
    assert.match(textOf(await a.call('navigate', { url: site('www.betfair.com') })), /Fixture home/);
    assert.match(textOf(await a.call('navigate', { url: site('sports.williamhill.com') })), /Fixture home/);
    // Other categories stay on.
    assert.match(textOf(await a.raw('navigate', { url: 'https://www.paypal.com/' })), /blocked for agents/);
    await a.debug('settings', { settings: { blockedCategories: { gambling: true } } });
    for (const host of ['www.betfair.com', 'sports.williamhill.com', 'ladbrokes.com']) {
      const r = await a.raw('navigate', { url: site(host) });
      assert.equal(r.isError, true, host);
      assert.match(textOf(r), /blocked for agents \(Gambling\)/, host);
    }
  });

  test('one site unblocked in a blocked category opens; the rest of the category stays blocked', async () => {
    await a.debug('settings', { settings: { blockedCategories: { gambling: true }, unblockedSites: { gambling: ['betfair.com'] } } });
    assert.match(textOf(await a.call('navigate', { url: site('www.betfair.com') })), /Fixture home/);
    const r = await a.raw('navigate', { url: site('www.williamhill.com') });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Gambling/);
  });

  test('network rules follow per-site unblocks: links and redirects reach the unblocked site, not the others', async () => {
    await a.debug('settings', { settings: { blockedCategories: { gambling: true }, unblockedSites: { gambling: ['betfair.com'] } } });
    // A link (a script setting location) to the unblocked site loads it.
    await a.call('navigate', { url: server.url('/index.html') });
    await a.call('javascript_tool', { action: 'javascript_exec', text: `location.href = ${JSON.stringify(site('www.betfair.com', '/form.html'))}; 1` });
    await waitFor(async () => (await currentUrl()).startsWith(site('www.betfair.com', '/form.html')), { message: 'the unblocked site to load' });
    assert.match(await js('document.title'), /Form page/);
    // A server redirect to a still-blocked site in the same category lands on the blocked page.
    await a.call('javascript_tool', { action: 'javascript_exec', text: `location.href = ${JSON.stringify(server.url('/redirect?to=' + encodeURIComponent(site('www.williamhill.com'))))}; 1` });
    const url = await waitFor(async () => { const u = await currentUrl(); return u.includes('blocked.html') && u; }, { message: 'redirect to the blocked page' });
    assert.match(url, /category=gambling/);
    assert.match(url, /williamhill/);
    // A server redirect to the unblocked site goes through.
    await a.call('navigate', { url: server.url('/redirect?to=' + encodeURIComponent(site('www.betfair.com'))) });
    assert.ok((await currentUrl()).startsWith(site('www.betfair.com')));
    const rules = (await a.debug('block-rules')).structured.rules;
    const gambling = rules.find(r => r.action.type === 'redirect' && r.action.redirect.regexSubstitution.includes('category=gambling'));
    assert.ok(gambling.condition.requestDomains.includes('williamhill.com'));
    assert.ok(!gambling.condition.requestDomains.includes('betfair.com'));
  });

  test('blocking a site again after unblocking it takes effect for links too', async () => {
    await a.debug('settings', { settings: { unblockedSites: { gambling: ['betfair.com'] } } });
    await a.call('navigate', { url: site('www.betfair.com') });
    await a.debug('settings', { settings: { unblockedSites: {} } });
    await a.call('navigate', { url: server.url('/index.html') });
    await a.raw('javascript_tool', { action: 'javascript_exec', text: `location.href = ${JSON.stringify(site('www.betfair.com'))}; 1` });
    await waitFor(async () => (await currentUrl()).includes('blocked.html'), { message: 'blocked again' });
  });

  test('site rules come first, and the most specific rule wins whatever the order', async () => {
    for (const siteRules of [
      [{ pattern: 'betfair.com', action: 'block' }, { pattern: 'www.betfair.com', action: 'allow' }],
      [{ pattern: 'www.betfair.com', action: 'allow' }, { pattern: 'betfair.com', action: 'block' }],
    ]) {
      await a.debug('settings', { settings: { siteRules, unblockedSites: {} } });
      // The category blocks betfair.com, but the allow rule for www wins over it and over the block rule.
      assert.match(textOf(await a.call('navigate', { url: site('www.betfair.com') })), /Fixture home/);
      const r = await a.raw('navigate', { url: site('sports.betfair.com') });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /site rules/);
      // Through the network rules too.
      await a.call('navigate', { url: server.url('/index.html') });
      await a.call('javascript_tool', { action: 'javascript_exec', text: `location.href = ${JSON.stringify(site('www.betfair.com', '/article.html'))}; 1` });
      await waitFor(async () => (await currentUrl()).startsWith(site('www.betfair.com', '/article.html')), { message: 'allowed by the more specific rule' });
      await a.call('navigate', { url: server.url('/index.html') });
      await a.raw('javascript_tool', { action: 'javascript_exec', text: `location.href = ${JSON.stringify(site('sports.betfair.com'))}; 1` });
      const url = await waitFor(async () => { const u = await currentUrl(); return u.includes('blocked.html') && u; }, { message: 'blocked by the rule' });
      assert.match(url, /category=rule/);
    }
    await a.debug('settings', { settings: { siteRules: [] } });
  });

  test('settings saved by the earlier version load and are migrated', async () => {
    // Version 1: no version number, blocked sites in customBlocked, only some categories stored, messy rules.
    const stored = (await a.debug('settings-raw', { raw: {
      browserName: 'Old profile',
      blockedCategories: { gambling: false },
      customBlocked: ['localhost'],
      siteRules: [{ pattern: 'HTTPS://WWW.Example.COM/', action: 'allow' }, { pattern: 'ladbrokes.com', action: 'ask' }, { pattern: 'not a site', action: 'block' }],
    } })).structured;
    try {
      assert.equal(stored.version, 2);
      assert.equal(stored.customBlocked, undefined);
      assert.equal(stored.browserName, 'Old profile');
      assert.deepEqual(stored.blockedCategories, { financial: true, gambling: false, adult: true, piracy: true });
      assert.deepEqual(stored.unblockedSites, {});
      assert.deepEqual(stored.siteRules, [
        { pattern: 'localhost', action: 'block' },
        { pattern: 'www.example.com', action: 'allow' },
        { pattern: 'ladbrokes.com', action: 'ask' },
      ]);
      // The migrated settings are what the agent gets.
      const blocked = await a.raw('navigate', { url: server.otherOrigin('/index.html') });
      assert.equal(blocked.isError, true);
      assert.match(textOf(blocked), /site rules/);
      assert.match(textOf(await a.call('navigate', { url: site('www.williamhill.com') })), /Fixture home/);
      assert.match(textOf(await a.raw('navigate', { url: 'https://www.paypal.com/' })), /blocked for agents/);
      // Unblocked sites that are not in the category's list are dropped.
      await a.debug('settings', { settings: { unblockedSites: { gambling: ['betfair.com', 'example.org'], nope: ['x.com'] } } });
      assert.deepEqual((await a.debug('settings-get')).structured.unblockedSites, { gambling: ['betfair.com'] });
    } finally {
      await a.debug('settings', { settings: { browserName: '' } });
      await resetSafety();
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

  test('a line break typed into a payment form is held like Enter', async () => {
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /textbox "Card number"/) });
    const r = await a.raw('computer', { action: 'type', text: '4242\n' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Held for confirmation/);
    assert.notEqual(await js('document.getElementById("st").textContent'), 'PAID');
  });

  test('Enter in a search box is not held', async () => {
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /textbox "Search"/) });
    await a.call('computer', { action: 'key', text: 'Enter' });
    assert.equal(await js('document.getElementById("st").textContent'), 'searched');
  });

  test('ctrl+Enter in a chat box is held', async () => {
    await a.call('navigate', { url: server.url('/risky-frame.html') });
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /textbox "Message #general"/) });
    const r = await a.raw('computer', { action: 'key', text: 'ctrl+Enter' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Held for confirmation/);
    assert.equal(await js('document.getElementById("st").textContent'), '');
  });

  test('Tab then Enter is checked against the element Tab moves to', async () => {
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /textbox "Note"/) });
    // shift+Tab goes back to the chat box, so the Enter after it is checked there.
    const r = await a.raw('computer', { action: 'key', text: 'shift+Tab ctrl+Enter' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Held for confirmation/);
  });

  test('a click by coordinate on a risky button inside an iframe is held', async () => {
    const rect = JSON.parse(await js('JSON.stringify(document.getElementById("pay").getBoundingClientRect())'));
    const shot = await a.call('computer', { action: 'screenshot' });
    const k = Number(/(\d+)x\d+/.exec(textOf(shot))[1]) / Number(await js('innerWidth'));
    const r = await a.raw('computer', { action: 'left_click', coordinate: [Math.round((rect.left + 150) * k), Math.round((rect.top + 40) * k)] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Held for confirmation/);
    assert.match(textOf(r), /purchase/i);
    assert.equal(await js('document.getElementById("st").textContent'), '');
    await a.call('navigate', { url: server.url('/risky.html') });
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

  test('Stop survives the agent reconnecting with the same session', async () => {
    const b = await connect(browser, { name: 'latch' });
    await b.call('tabs_context_mcp', { createIfEmpty: true });
    await b.debug('stop');
    b.close();
    // The session ends 3 s after its last client leaves; come back after that.
    await sleep(3800);
    const again = await connect(browser, { name: 'latch', id: b.spec.id });
    try {
      const r = await again.raw('computer', { action: 'screenshot' });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /stopped/);
      await again.debug('resume');
      const ok = await again.raw('tabs_context_mcp', { createIfEmpty: true });
      assert.equal(ok.isError ?? false, false);
    } finally {
      again.close();
    }
  });

  test('Stop all also stops sessions that start later, until resumed', async () => {
    await a.debug('stop-all');
    const late = await connect(browser, { name: 'late' });
    try {
      const r = await late.raw('tabs_create_mcp', { url: server.url('/index.html') });
      assert.equal(r.isError, true);
      assert.match(textOf(r), /stopped/);
    } finally {
      await a.debug('resume-all');
      late.close();
    }
    await a.call('computer', { action: 'screenshot' });
  });

  test('a stopped session cannot export a GIF onto the page', async () => {
    await a.debug('stop');
    const r = await a.raw('gif_creator', { action: 'export', coordinate: [10, 10] });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /stopped/);
    const clear = await a.raw('gif_creator', { action: 'clear' });
    assert.equal(clear.isError ?? false, false);
    await a.debug('resume');
  });

  test('ESC in the agent (MCP cancel) ends a running call early', async () => {
    const mcp = startMcp(browser, ['--session', 'cancel']);
    try {
      await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cancel-test', version: '0' } });
      await mcp.request('tools/call', { name: 'tabs_context_mcp', arguments: { createIfEmpty: true } });
      const started = Date.now();
      const pending = mcp.request('tools/call', { name: 'computer', arguments: { action: 'wait', duration: 20 } });
      const id = mcp.lastId;
      await sleep(800);
      mcp.notify('notifications/cancelled', { requestId: id, reason: 'user pressed ESC' });
      const reply = await pending;
      assert.ok(Date.now() - started < 8000, 'ended well before the 20 s wait');
      assert.equal(reply.result.isError, true);
      assert.match(reply.result.content[0].text, /cancelled/);
    } finally {
      await mcp.close();
    }
  });
});
