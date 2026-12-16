import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, sleep, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'devtools' });
  a = await connect(browser, { name: 'dev' });
  await a.call('tabs_context_mcp', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  await browser?.close();
  await server?.close();
});

const js = async expr => textOf(await a.call('javascript_tool', { action: 'javascript_exec', text: expr }));

describe('javascript_tool', () => {
  test('returns values, awaits promises and serializes objects', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    assert.equal(await js('1 + 2'), '3');
    assert.equal(await js('document.title'), 'Fixture home');
    assert.equal(await js('await new Promise(r => setTimeout(() => r("later"), 100))'), 'later');
    const obj = await js('({ a: 1, list: [1, 2], nested: { b: "x" } })');
    assert.deepEqual(JSON.parse(obj), { a: 1, list: [1, 2], nested: { b: 'x' } });
    assert.match(await js('document.querySelectorAll("a")'), /NodeList|a/);
  });

  test('declarations persist between calls (REPL mode)', async () => {
    await js('const remembered = 41');
    assert.equal(await js('remembered + 1'), '42');
  });

  test('reports thrown errors with their message', async () => {
    const r = await a.raw('javascript_tool', { action: 'javascript_exec', text: 'throw new Error("kaput")' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /kaput/);
  });

  test('can be turned off in settings', async () => {
    await a.debug('settings', { settings: { allowJavascript: false } });
    const r = await a.raw('javascript_tool', { action: 'javascript_exec', text: '1' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /turned off|disabled|not allowed/i);
    await a.debug('settings', { settings: { allowJavascript: true } });
  });
});

describe('console and network', () => {
  test('read_console_messages shows logs, errors and exceptions from the current page', async () => {
    await a.call('navigate', { url: server.url('/console.html') });
    await sleep(300);
    const all = await a.text('read_console_messages', {});
    assert.match(all, /page loaded 42/);
    assert.match(all, /an error message/);
    const errors = await a.text('read_console_messages', { onlyErrors: true });
    assert.match(errors, /an error message/);
    assert.doesNotMatch(errors, /page loaded/);
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /button "Throw"/);
    await a.call('computer', { action: 'left_click', ref });
    await sleep(200);
    assert.match(await a.text('read_console_messages', { onlyErrors: true }), /boom from click/);
  });

  test('pattern filters and clear empties the buffer', async () => {
    const r = await a.text('read_console_messages', { pattern: 'info' });
    assert.match(r, /info line/);
    assert.doesNotMatch(r, /page loaded/);
    await a.call('read_console_messages', { clear: true });
    const after = await a.text('read_console_messages', {});
    assert.doesNotMatch(after, /page loaded/);
  });

  test('read_network_requests lists fetches with method and status', async () => {
    await a.call('navigate', { url: server.url('/console.html') });
    await sleep(300);
    const r = await a.text('read_network_requests', {});
    assert.match(r, /api\/echo\?x=1/);
    assert.match(r, /200/);
    assert.match(r, /api\/fail/);
    assert.match(r, /500/);
    const filtered = await a.text('read_network_requests', { urlPattern: 'fail' });
    assert.doesNotMatch(filtered, /echo/);
  });

  test('logs reset when the page goes to another site', async () => {
    await a.call('navigate', { url: server.otherOrigin('/index.html') });
    const r = await a.text('read_console_messages', {});
    assert.doesNotMatch(r, /page loaded 42/);
  });
});

describe('dialogs', () => {
  test('an alert opened by a click is reported, and handle_dialog dismisses it', async () => {
    await a.call('navigate', { url: server.url('/dialogs.html') });
    const snap = await a.text('read_page', { filter: 'interactive' });
    const r = await a.raw('computer', { action: 'left_click', ref: refOf(snap, /button "Show alert"/) });
    assert.match(textOf(r), /alert/i);
    assert.match(textOf(r), /Hello alert/);
    await a.call('handle_dialog', { accept: true });
    assert.equal(await js('document.getElementById("r").textContent'), 'after alert');
  });

  test('confirm can be dismissed and prompt answered', async () => {
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.raw('computer', { action: 'left_click', ref: refOf(snap, /button "Show confirm"/) });
    await a.call('handle_dialog', { accept: false });
    assert.equal(await js('document.getElementById("r").textContent'), 'confirm=false');
    await a.raw('computer', { action: 'left_click', ref: refOf(snap, /button "Show prompt"/) });
    await a.call('handle_dialog', { accept: true, promptText: 'Grace' });
    assert.equal(await js('document.getElementById("r").textContent'), 'prompt=Grace');
  });

  test('other tools say a dialog is open instead of hanging', async () => {
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.raw('computer', { action: 'left_click', ref: refOf(snap, /button "Show alert"/) });
    const r = await a.raw('read_page', {});
    assert.equal(r.isError, true);
    assert.match(textOf(r), /dialog/i);
    await a.call('handle_dialog', { accept: true });
  });

  test('javascript_tool that opens a dialog returns instead of hanging', async () => {
    const r = await a.raw('javascript_tool', { action: 'javascript_exec', text: 'alert("from js")' });
    assert.match(textOf(r), /dialog|alert/i);
    await a.call('handle_dialog', { accept: true });
  });

  test('beforeunload: navigate says so, and force leaves the page', async () => {
    const snap = await a.text('read_page', { filter: 'interactive' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /button "Arm beforeunload"/) });
    const r = await a.raw('navigate', { url: server.url('/index.html') });
    assert.match(textOf(r), /leave|unsaved|beforeunload|force/i);
    const forced = await a.call('navigate', { url: server.url('/index.html'), force: true });
    assert.match(textOf(forced), /Fixture home/);
  });
});

describe('window size', () => {
  test('resize_window changes the agent window', async () => {
    const r = await a.call('resize_window', { width: 1000, height: 700 });
    assert.match(textOf(r), /1000x700|Resized/);
    const w = Number(await js('outerWidth'));
    assert.ok(Math.abs(w - 1000) <= 20, `outerWidth ${w}`);
    await waitFor(async () => true);
  });
});
