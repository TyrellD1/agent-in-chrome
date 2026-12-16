// The settings page, driven like a user would (clicks and keys over the DevTools protocol), checked
// end to end: what the page saves is what the agent is then allowed or refused.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

const EXT = 'chrome-extension://ejmmjbaancakjolpcpiffglaeldpmead';
const MAPPED = ['betfair.com', 'williamhill.com'];
let server, browser, a, cdp, page;

/** A small DevTools protocol client over the browser's WebSocket. */
async function devtools(udd) {
  const port = await waitFor(() => { try { return fs.readFileSync(path.join(udd, 'DevToolsActivePort'), 'utf8').split('\n')[0]; } catch { return undefined; } }, { message: 'the DevTools port' });
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.addEventListener('open', resolve, { once: true }); ws.addEventListener('error', reject, { once: true }); });
  let seq = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener('message', event => {
    const m = JSON.parse(event.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error)
        p.reject(new Error(m.error.message));
      else
        p.resolve(m.result);
    } else if (m.method) {
      listeners.forEach(fn => fn(m));
    }
  });
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
  return { send, on: fn => listeners.push(fn), close: () => ws.close() };
}

/** Opens one of the extension's pages in its own window and returns helpers to drive it. */
async function openPage(url) {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true });
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  const errors = [];
  cdp.on(m => {
    if (m.sessionId === sessionId && m.method === 'Runtime.exceptionThrown')
      errors.push(m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  });
  await cdp.send('Runtime.enable', {}, sessionId);
  await cdp.send('Page.enable', {}, sessionId);
  const evaluate = async expression => {
    const r = await cdp.send('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails)
      throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  const p = {
    errors,
    evaluate,
    async go(u) {
      await cdp.send('Page.navigate', { url: u }, sessionId);
      await waitFor(() => evaluate(`return document.readyState === 'complete' && !!document.body`), { message: 'the page to load' });
      await sleep(300);
    },
    click: selector => evaluate(`const e = document.querySelector(${JSON.stringify(selector)}); if (!e) throw new Error('no element ' + ${JSON.stringify(selector)}); e.click(); return true;`),
    text: selector => evaluate(`return document.querySelector(${JSON.stringify(selector)})?.textContent ?? null`),
    count: selector => evaluate(`return document.querySelectorAll(${JSON.stringify(selector)}).length`),
    async type(selector, value) {
      await evaluate(`const e = document.querySelector(${JSON.stringify(selector)}); e.focus(); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event('input', { bubbles: true })); return true;`);
    },
    async key(key, code = key, text = key === 'Enter' ? '\r' : undefined) {
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, text, windowsVirtualKeyCode: { Enter: 13, Escape: 27, '/': 191, Tab: 9 }[key] ?? 0 }, sessionId);
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: { Enter: 13, Escape: 27, '/': 191, Tab: 9 }[key] ?? 0 }, sessionId);
    },
    close: () => cdp.send('Target.closeTarget', { targetId }),
  };
  await p.go(url);
  return p;
}

const settingsNow = async () => (await a.debug('settings-get')).structured;
const site = (host, p = '/index.html') => `http://${host}:${server.port}${p}`;
const toast = () => page.text('#toast .toast-text');

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'settings-ui', extraArgs: ['--remote-debugging-port=0', `--host-resolver-rules=${MAPPED.map(d => `MAP ${d} 127.0.0.1, MAP *.${d} 127.0.0.1`).join(', ')}`] });
  a = await connect(browser, { name: 'agent' });
  await a.call('tabs_context_mcp', { createIfEmpty: true });
  cdp = await devtools(browser.udd);
  page = await openPage(`${EXT}/ui/options.html#safety`);
  await waitFor(() => page.count('.cat').then(n => n === 4), { message: 'the categories to render' });
});

after(async () => {
  await page?.close().catch(() => {});
  cdp?.close();
  a?.close();
  await browser?.close();
  await server?.close();
});

describe('blocked categories on the settings page', () => {
  test('every category has a catch-all switch, and opens to list all its sites', async () => {
    assert.match(await page.text('#cat-summary'), /184 of 184 sites blocked/);
    assert.equal(await page.count('.cat-head input[role=switch]:checked'), 4);
    assert.equal(await page.count('#cat-body-gambling'), 0);
    await page.click('.cat-toggle[aria-controls="cat-body-gambling"]');
    assert.equal(await page.evaluate(`return document.querySelector('.cat-toggle[aria-controls="cat-body-gambling"]').getAttribute('aria-expanded')`), 'true');
    assert.equal(await page.count('#cat-body-gambling .site input[role=switch]'), 32);
    assert.equal(await page.count('#cat-body-gambling .site input:checked'), 32);
    // The financial list is grouped by region and kind.
    await page.click('.cat-toggle[aria-controls="cat-body-financial"]');
    assert.equal(await page.count('#cat-body-financial .site'), 106);
    const groups = await page.evaluate(`return [...document.querySelectorAll('#cat-body-financial .eyebrow')].map(e => e.textContent)`);
    assert.deepEqual(groups, ['Spain and EU', 'UK', 'US', 'Payments', 'Brokers', 'Crypto']);
    await page.click('.cat-toggle[aria-controls="cat-body-financial"]');
    assert.equal(await page.count('#cat-body-financial'), 0);
  });

  test('unblocking one site lets the agent open it and nothing else in the category; Undo blocks it again', async () => {
    await page.click('input[aria-label="Block betfair.com"]');
    await waitFor(async () => (await settingsNow()).unblockedSites.gambling?.includes('betfair.com'), { message: 'the unblock to be saved' });
    assert.match(await toast(), /Agents can open betfair\.com/);
    assert.match(await page.text('.cat:has(#cat-body-gambling) .cat-side .pill'), /31 of 32 blocked/);
    assert.equal(await page.evaluate(`return document.querySelector('input[aria-label="Block betfair.com"]').checked`), false);
    assert.match(textOf(await a.call('navigate', { url: site('www.betfair.com') })), /Fixture home/);
    const r = await a.raw('navigate', { url: site('www.williamhill.com') });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Gambling/);
    // Undo, from the toast.
    await page.click('#toast button');
    await waitFor(async () => !(await settingsNow()).unblockedSites.gambling, { message: 'the undo to be saved' });
    assert.match(textOf(await a.raw('navigate', { url: site('www.betfair.com') })), /blocked for agents/);
  });

  test('the catch-all switch unblocks the whole category, and turned back on blocks every site again', async () => {
    await page.click('input[aria-label="Block betfair.com"]');
    await waitFor(async () => (await settingsNow()).unblockedSites.gambling?.length === 1, { message: 'one site unblocked' });
    await page.click('.cat:has(#cat-body-gambling) .cat-side input[role=switch]');
    await waitFor(async () => (await settingsNow()).blockedCategories.gambling === false, { message: 'the category to be turned off' });
    assert.equal((await settingsNow()).unblockedSites.gambling, undefined);
    assert.match(await page.text('.cat:has(#cat-body-gambling) .cat-side .pill'), /Not blocked/);
    assert.match(textOf(await a.call('navigate', { url: site('www.williamhill.com') })), /Fixture home/);
    await page.click('.cat:has(#cat-body-gambling) .cat-side input[role=switch]');
    await waitFor(async () => (await settingsNow()).blockedCategories.gambling === true, { message: 'the category to be turned on' });
    assert.match(await page.text('.cat:has(#cat-body-gambling) .cat-side .pill'), /All 32 blocked/);
    for (const host of ['www.williamhill.com', 'www.betfair.com'])
      assert.match(textOf(await a.raw('navigate', { url: site(host) })), /blocked for agents/, host);
  });

  test('turning one site on in a category that is off blocks just that site', async () => {
    await page.click('.cat:has(#cat-body-gambling) .cat-side input[role=switch]');
    await waitFor(async () => (await settingsNow()).blockedCategories.gambling === false, { message: 'the category to be off' });
    await page.click('input[aria-label="Block williamhill.com"]');
    await waitFor(async () => (await settingsNow()).blockedCategories.gambling === true, { message: 'the category to be on' });
    const s = await settingsNow();
    assert.equal(s.unblockedSites.gambling.length, 31);
    assert.ok(!s.unblockedSites.gambling.includes('williamhill.com'));
    assert.match(await page.text('.cat:has(#cat-body-gambling) .cat-side .pill'), /1 of 32 blocked/);
    assert.match(textOf(await a.raw('navigate', { url: site('www.williamhill.com') })), /blocked for agents/);
    assert.match(textOf(await a.call('navigate', { url: site('www.betfair.com') })), /Fixture home/);
    await page.click('.cat:has(#cat-body-gambling) .cat-tools .link-btn');
    await waitFor(async () => !(await settingsNow()).unblockedSites.gambling, { message: '"Block all again"' });
  });

  test('quick clicks in a row all count: none of them undoes another', async () => {
    await page.evaluate(`for (const d of ['bet365.com', 'betway.com', 'unibet.com']) document.querySelector('input[aria-label="Block ' + d + '"]').click(); return true;`);
    await waitFor(async () => (await settingsNow()).unblockedSites.gambling?.length === 3, { message: 'three sites unblocked' });
    await sleep(300);
    assert.deepEqual([...(await settingsNow()).unblockedSites.gambling].sort(), ['bet365.com', 'betway.com', 'unibet.com']);
    assert.match(await page.text('.cat:has(#cat-body-gambling) .cat-side .pill'), /29 of 32 blocked/);
    await page.click('.cat:has(#cat-body-gambling) .cat-tools .link-btn');
    await waitFor(async () => !(await settingsNow()).unblockedSites.gambling, { message: '"Block all again"' });
  });

  test('search filters every list, highlights matches, and offers a rule for a site that is on none', async () => {
    await page.type('#site-search', 'williamhill');
    assert.equal(await page.count('.cat'), 1);
    assert.deepEqual(await page.evaluate(`return [...document.querySelectorAll('.site-name')].map(e => e.textContent)`), ['williamhill.com', 'williamhill.es']);
    assert.equal(await page.count('.site-name mark'), 2);
    assert.match(await page.text('#cat-summary'), /2 sites in 1 category match/);
    await page.type('#site-search', 'example.net');
    assert.equal(await page.count('.cat'), 0);
    assert.match(await page.text('.cats-empty'), /No blocked site matches/);
    await page.click('.cats-empty button');
    await waitFor(async () => (await settingsNow()).siteRules.some(r => r.pattern === 'example.net' && r.action === 'block'), { message: 'the rule from search' });
    try {
      await waitFor(() => page.evaluate(`return document.getElementById('site-search').value === '' && document.querySelectorAll('.cat').length === 4`), { message: 'the search to clear' });
      await waitFor(() => page.count('.rule[data-pattern="example.net"].flash').then(n => n === 1), { message: 'the new rule to be pointed out' });
    } finally {
      await a.debug('settings', { settings: { siteRules: [] } });
    }
  });

  test('keyboard: / focuses the search, Escape clears it, Enter opens a category', async () => {
    await page.evaluate(`document.activeElement?.blur(); return true;`);
    await page.key('/', 'Slash', '/');
    assert.equal(await page.evaluate(`return document.activeElement?.id`), 'site-search');
    await page.type('#site-search', 'bet');
    await page.key('Escape');
    assert.equal(await page.evaluate(`return document.getElementById('site-search').value`), '');
    await page.evaluate(`document.querySelector('.cat-toggle[aria-controls="cat-body-piracy"]').focus(); return true;`);
    await page.key('Enter');
    await waitFor(() => page.count('#cat-body-piracy .site').then(n => n === 25), { message: 'piracy to open' });
    // Focus stays on the toggle after the list redraws.
    assert.equal(await page.evaluate(`return document.activeElement?.getAttribute('aria-controls')`), 'cat-body-piracy');
  });
});

describe('site rules on the settings page', () => {
  test('bad input is refused with a message, and nothing is saved', async () => {
    await page.type('#rule-site', 'not a site!');
    await page.evaluate(`document.getElementById('rule-form').requestSubmit(); return true;`);
    assert.equal(await page.evaluate(`return document.getElementById('rule-error').hidden`), false);
    assert.match(await page.text('#rule-error'), /isn't a site/);
    assert.deepEqual((await settingsNow()).siteRules, []);
  });

  test('add several at once, change one, remove them; the most specific rule decides for the agent', async () => {
    await page.type('#rule-site', 'Example.ORG https://www.betfair.com/');
    await page.evaluate(`document.getElementById('rule-action').value = 'allow'; document.getElementById('rule-form').requestSubmit(); return true;`);
    await waitFor(async () => (await settingsNow()).siteRules.length === 2, { message: 'two rules' });
    assert.deepEqual((await settingsNow()).siteRules, [{ pattern: 'example.org', action: 'allow' }, { pattern: 'www.betfair.com', action: 'allow' }]);
    assert.equal(await page.count('.rule'), 2);
    assert.equal(await page.evaluate(`return document.getElementById('rule-site').value`), '');
    // www.betfair.com is allowed by the rule although its category is blocked; other betfair hosts are not.
    assert.match(textOf(await a.call('navigate', { url: site('www.betfair.com') })), /Fixture home/);
    assert.match(textOf(await a.raw('navigate', { url: site('sports.betfair.com') })), /blocked for agents \(Gambling\)/);
    await page.evaluate(`const s = document.querySelector('select[aria-label="Rule for www.betfair.com"]'); s.value = 'block'; s.dispatchEvent(new Event('change')); return true;`);
    await waitFor(async () => (await settingsNow()).siteRules.find(r => r.pattern === 'www.betfair.com')?.action === 'block', { message: 'the rule to change' });
    assert.match(textOf(await a.raw('navigate', { url: site('www.betfair.com') })), /site rules/);
    await page.click('button[aria-label="Remove the rule for www.betfair.com"]');
    await page.click('button[aria-label="Remove the rule for example.org"]');
    await waitFor(async () => !(await settingsNow()).siteRules.length, { message: 'rules removed' });
    assert.match(await page.text('.rules-empty'), /No rules yet/);
  });

  test('a rule on a category site shows in that category’s list', async () => {
    await a.debug('settings', { settings: { siteRules: [{ pattern: 'betfair.com', action: 'allow' }] } });
    await page.evaluate(`document.getElementById('site-search').value = 'betfair.com'; document.getElementById('site-search').dispatchEvent(new Event('input')); return true;`);
    await waitFor(() => page.text('.site').then(t => /Rule: allow/.test(t ?? '')), { message: 'the rule pill' });
    assert.equal(await page.evaluate(`return document.querySelector('input[aria-label="Block betfair.com"]').disabled`), true);
    await page.evaluate(`document.getElementById('site-search').value = ''; document.getElementById('site-search').dispatchEvent(new Event('input')); return true;`);
    await a.debug('settings', { settings: { siteRules: [] } });
  });
});

describe('the rest of the settings', () => {
  test('choices and switches save at once and say so', async () => {
    await page.click('input[name=riskyActions][value=browser-confirm]');
    await waitFor(async () => (await settingsNow()).riskyActions === 'browser-confirm', { message: 'risky actions saved' });
    assert.match(await toast(), /asked in the browser/);
    await page.click('#toast button');
    await waitFor(async () => (await settingsNow()).riskyActions === 'agent-confirm', { message: 'undo' });
    await page.click('#allowJavascript');
    await waitFor(async () => (await settingsNow()).allowJavascript === false, { message: 'javascript off' });
    await page.click('#allowJavascript');
    await waitFor(async () => (await settingsNow()).allowJavascript === true, { message: 'javascript on' });
  });

  test('numbers are kept within their limits', async () => {
    await page.evaluate(`const e = document.getElementById('confirmTimeout'); e.value = '5000'; e.dispatchEvent(new Event('change')); return true;`);
    await waitFor(async () => (await settingsNow()).confirmTimeout === 900, { message: 'clamped timeout' });
    assert.match(await toast(), /900, the most allowed/);
    await a.debug('settings', { settings: { confirmTimeout: 120 } });
  });

  test('Agent tabs: the default reads as the window used last', async () => {
    await page.click('#nav a[data-view=setup]');
    assert.equal(await page.evaluate(`return document.querySelector('input[name=placement]:checked')?.value`), 'tab');
    assert.match(await page.evaluate(`return document.querySelector('input[name=placement]:checked').closest('label').textContent`), /window I used last.*Default.*only when no browser window is open/s);
    await page.click('input[name=placement][value=window]');
    await waitFor(async () => (await settingsNow()).placement === 'window', { message: 'placement saved' });
    await page.click('input[name=placement][value=tab]');
    await waitFor(async () => (await settingsNow()).placement === 'tab', { message: 'placement back' });
  });

  test('theme: follows the system until Light or Dark is picked, on every page', async () => {
    assert.equal(await page.evaluate(`return document.documentElement.dataset.theme ?? null`), null);
    await page.click('#theme-full button[data-theme=dark]');
    assert.equal(await page.evaluate(`return document.documentElement.dataset.theme`), 'dark');
    const popup = await openPage(`${EXT}/ui/popup.html`);
    assert.equal(await popup.evaluate(`return document.documentElement.dataset.theme`), 'dark');
    assert.equal(await popup.evaluate(`return getComputedStyle(document.body).backgroundColor`), 'rgb(20, 20, 22)');
    await page.click('#theme-full button[data-theme=light]');
    await waitFor(() => popup.evaluate(`return document.documentElement.dataset.theme`).then(t => t === 'light'), { message: 'the popup to follow' });
    await page.click('#theme-full button[data-theme=system]');
    assert.equal(await page.evaluate(`return document.documentElement.dataset.theme ?? null`), null);
    assert.deepEqual(popup.errors, []);
    await popup.close();
  });

  test('settings saved by the earlier version show up correctly on the page', async () => {
    await a.debug('settings-raw', { raw: { blockedCategories: { gambling: false }, customBlocked: ['localhost'], siteRules: [{ pattern: 'ask.example.com', action: 'ask' }] } });
    await page.go(`${EXT}/ui/options.html#safety`);
    await waitFor(() => page.count('.rule').then(n => n === 2), { message: 'the migrated rules' });
    assert.deepEqual(await page.evaluate(`return [...document.querySelectorAll('.rule')].map(r => [r.dataset.pattern, r.querySelector('select').value])`), [['localhost', 'block'], ['ask.example.com', 'ask']]);
    assert.equal(await page.evaluate(`return document.querySelector('.cat:has(.cat-toggle[aria-controls="cat-body-gambling"]) .cat-side input').checked`), false);
    assert.match(await page.text('#cat-summary'), /152 of 184 sites blocked/);
    await a.debug('settings', { settings: { siteRules: [], blockedCategories: { gambling: true } } });
  });

  test('every view renders without errors, and the blocked page has nothing an agent could press', async () => {
    for (const view of ['status', 'safety', 'workflows', 'tasks', 'activity', 'setup']) {
      await page.click(`#nav a[data-view=${view}]`);
      await sleep(150);
      assert.equal(await page.evaluate(`return document.getElementById('view-${view}').hidden`), false, view);
    }
    await page.click('#nav a[data-view=status]');
    await waitFor(() => page.text('#sessions').then(t => /agent/.test(t ?? '')), { message: 'the agent session card' });
    assert.deepEqual(page.errors, []);
    const blocked = await openPage(`${EXT}/ui/blocked.html?category=gambling#https://www.bet365.com/`);
    assert.equal(await blocked.text('#host'), 'www.bet365.com');
    assert.match(await blocked.text('#why'), /gambling list/);
    assert.equal(await blocked.count('button, a[href]'), 0);
    assert.deepEqual(blocked.errors, []);
    await blocked.close();
  });
});
