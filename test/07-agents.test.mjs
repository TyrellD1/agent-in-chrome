// The agent-facing interfaces: the MCP server, the CLI, batches, workflows and several browsers.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, root, runCli, sleep, startBrowser, startMcp, startServer, textOf, waitFor } from './harness.mjs';

let server, browser;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'agents' });
});

after(async () => {
  await browser?.close();
  await server?.close();
});

describe('MCP server', () => {
  let mcp;
  before(() => { mcp = startMcp(browser); });
  after(async () => { await mcp?.close(); });

  test('initialize negotiates the protocol version and gives instructions', async () => {
    const r = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0' } });
    assert.equal(r.result.protocolVersion, '2025-06-18');
    assert.equal(r.result.serverInfo.name, 'agent-in-chrome');
    assert.match(r.result.instructions, /tab group/i);
    mcp.notify('notifications/initialized');
    const old = await mcp.request('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0' } });
    assert.match(old.result.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  });

  test('tools/list has every Claude in Chrome tool with schemas', async () => {
    const r = await mcp.request('tools/list', {});
    const names = r.result.tools.map(t => t.name);
    for (const name of ['tabs_context_mcp', 'tabs_create_mcp', 'tabs_close_mcp', 'navigate', 'read_page', 'find', 'get_page_text', 'computer', 'form_input', 'javascript_tool', 'read_console_messages', 'read_network_requests', 'gif_creator', 'upload_image', 'file_upload', 'resize_window', 'list_connected_browsers', 'select_browser', 'switch_browser', 'browser_batch'])
      assert.ok(names.includes(name), `missing ${name}`);
    for (const tool of r.result.tools) {
      assert.equal(tool.inputSchema.type, 'object', tool.name);
      assert.ok(tool.description.length > 20, tool.name);
    }
    assert.ok(!names.includes('_debug'));
  });

  test('tools/call works end to end, and the group is named after the client', async () => {
    const r = await mcp.request('tools/call', { name: 'tabs_context_mcp', arguments: { createIfEmpty: true } });
    assert.equal(r.result.isError, false);
    assert.match(r.result.content[0].text, /Session "claude"/);
    const nav = await mcp.request('tools/call', { name: 'navigate', arguments: { url: server.url('/index.html') } });
    assert.match(nav.result.content[0].text, /Fixture home/);
    const shot = await mcp.request('tools/call', { name: 'computer', arguments: { action: 'screenshot' } });
    const img = shot.result.content.find(c => c.type === 'image');
    assert.ok(img && img.data.length > 1000 && /image\//.test(img.mimeType));
  });

  test('unknown tools and methods return JSON-RPC errors', async () => {
    const r = await mcp.request('tools/call', { name: 'nope', arguments: {} });
    assert.ok(r.error);
    const m = await mcp.request('does/not/exist', {});
    assert.equal(m.error.code, -32601);
    const ping = await mcp.request('ping', {});
    assert.deepEqual(ping.result, {});
  });

  test('browser_batch runs several actions in one call and stops at the first error', async () => {
    const r = await mcp.request('tools/call', { name: 'browser_batch', arguments: { actions: [
      { name: 'navigate', input: { url: server.url('/form.html') } },
      { name: 'find', input: { query: 'email field' } },
      { name: 'computer', input: { action: 'screenshot' } },
    ] } });
    assert.equal(r.result.isError, false);
    const text = r.result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
    assert.match(text, /\[1\/3\] navigate/);
    assert.match(text, /textbox "Email"/);
    assert.ok(r.result.content.some(c => c.type === 'image'));
    const bad = await mcp.request('tools/call', { name: 'browser_batch', arguments: { actions: [
      { name: 'navigate', input: { url: 'chrome://settings' } },
      { name: 'computer', input: { action: 'screenshot' } },
    ] } });
    assert.equal(bad.result.isError, true);
    assert.ok(!bad.result.content.some(c => c.type === 'image'));
  });

  test('list_connected_browsers shows this browser', async () => {
    const r = await mcp.request('tools/call', { name: 'list_connected_browsers', arguments: {} });
    assert.match(r.result.content[0].text, /1 connected browser/);
    assert.match(r.result.content[0].text, /in use/);
  });

  test('when the MCP server exits, its group turns grey', async () => {
    await mcp.close();
    const c = await connect(browser, { name: 'observer' });
    await waitFor(async () => (await c.debug('groups')).structured.some(g => g.title === '✓ claude' && g.color === 'grey'), { message: 'grey claude group' });
    c.close();
  });
});

describe('CLI', () => {
  const cli = (...args) => runCli(browser, args);

  test('tabs, go, read, click, text and js', async () => {
    let r = await cli('tabs', '--create');
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Session "cli"/);
    r = await cli('go', server.url('/index.html'));
    assert.match(r.stdout, /Fixture home/);
    r = await cli('read', '-i');
    const ref = refOf(r.stdout, /button "Say hello"/);
    r = await cli('click', ref);
    assert.equal(r.code, 0, r.stderr);
    r = await cli('js', 'document.getElementById("out").textContent');
    assert.equal(r.stdout.trim(), 'clicked 1');
    r = await cli('text');
    assert.match(r.stdout, /Welcome to the test fixtures/);
  });

  test('the CLI session persists across commands', async () => {
    const r = await cli('js', 'location.pathname');
    assert.equal(r.stdout.trim(), '/index.html');
    const groups = await cli('call', '_debug', '{"op":"groups"}', '--json');
    assert.equal(JSON.parse(groups.stdout).filter(g => g.title === 'cli').length, 1);
  });

  test('a CLI session keeps its tab when the extension reloads', async () => {
    await cli('go', server.url('/index.html'));
    // A reload clears the extension's memory and session storage. (A real chrome.runtime.reload()
    // does not bring a command-line extension back in headless Chromium, so the test drops the same
    // state and runs the same restore.)
    const r = await cli('call', '_debug', '{"op":"simulate-reload"}');
    assert.equal(r.code, 0, r.stderr);
    assert.equal((await cli('js', 'location.pathname')).stdout.trim(), '/index.html');
    const groups = await cli('call', '_debug', '{"op":"groups"}', '--json');
    assert.equal(JSON.parse(groups.stdout).filter(g => g.title === 'cli').length, 1);
  });

  test('--session gives a separate group', async () => {
    const r = await cli('tabs', '--create', '--session', 'other');
    assert.match(r.stdout, /Session "other"/);
    const mine = await cli('tabs');
    assert.doesNotMatch(mine.stdout, /other/);
  });

  test('shot writes an image file and prints its path', async () => {
    const out = path.join(browser.base, 'cli-shot.png');
    const r = await cli('shot', '--out', out);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(out) && fs.statSync(out).size > 1000);
    assert.match(r.stdout, /cli-shot\.png/);
  });

  test('fill, key and type', async () => {
    await cli('go', server.url('/form.html'));
    const snap = (await cli('read')).stdout;
    let r = await cli('fill', refOf(snap, /textbox "Full name"/), 'Cli User');
    assert.equal(r.code, 0, r.stderr);
    r = await cli('fill', refOf(snap, /checkbox "I agree/), 'true');
    assert.equal(r.code, 0, r.stderr);
    r = await cli('click', refOf(snap, /textbox "Email"/));
    r = await cli('type', 'cli@example.com');
    r = await cli('js', 'document.getElementById("name").value + "|" + document.getElementById("terms").checked + "|" + document.getElementById("email").value');
    assert.equal(r.stdout.trim(), 'Cli User|true|cli@example.com');
  });

  test('errors exit non-zero with the message on stderr', async () => {
    const r = await cli('click', 'ref_99999');
    assert.notEqual(r.code, 0);
    assert.match(r.stderr + r.stdout, /ref/);
    const u = await cli('nonsense-command');
    assert.notEqual(u.code, 0);
  });

  test('batch from stdin', async () => {
    const r = await runCli(browser, ['batch', '-'], { input: JSON.stringify([{ name: 'navigate', input: { url: server.url('/article.html') } }, { name: 'get_page_text', input: { max_chars: 500 } }]) });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /The long article/);
  });

  test('session end turns the CLI group grey', async () => {
    const r = await cli('session', 'end');
    assert.equal(r.code, 0, r.stderr);
    const c = await connect(browser, { name: 'observer2' });
    assert.ok((await c.debug('groups')).structured.some(g => g.title === '✓ cli'));
    c.close();
  });

  test('tools and help work without a browser', async () => {
    const r = await runCli({ sockDir: path.join(browser.base, 'none') }, ['tools']);
    assert.match(r.stdout, /read_page/);
    const h = await runCli({ sockDir: path.join(browser.base, 'none') }, ['help']);
    assert.match(h.stdout, /Usage: aic/);
    const n = await runCli({ sockDir: path.join(browser.base, 'none') }, ['tabs']);
    assert.notEqual(n.code, 0);
    assert.match(n.stderr + n.stdout, /No browser/);
  });
});

describe('workflows', () => {
  let a;
  before(async () => {
    a = await connect(browser, { name: 'teach' });
    await a.call('tabs_context_mcp', { createIfEmpty: true });
  });
  after(() => a?.close());

  test('recording a run of actions saves a workflow that agents can list, read and replay', async () => {
    await a.call('navigate', { url: server.url('/form.html') });
    const tabId = (await a.call('tabs_context_mcp', {})).structured.currentTabId;
    await a.debug('record-start', { tabId, name: 'Sign up flow' });
    await sleep(300);
    const snap = await a.text('read_page', {});
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /textbox "Full name"/) });
    await a.call('computer', { action: 'type', text: 'Recorded Name' });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /checkbox "I agree/) });
    await a.call('computer', { action: 'left_click', ref: refOf(snap, /button "Create account"/) });
    await sleep(300);
    const stopped = await a.debug('record-stop');
    const wf = stopped.structured;
    assert.ok(wf && wf.steps.length >= 3, JSON.stringify(wf));
    assert.equal(wf.name, 'Sign up flow');

    const list = await a.text('workflows_list', {});
    assert.match(list, /Sign up flow/);
    const got = await a.text('workflow_get', { id: wf.id });
    assert.match(got, /Full name/);
    assert.match(got, /Create account/);

    await a.call('navigate', { url: server.url('/index.html') });
    const run = await a.call('workflow_run', { id: wf.id, params: { name: 'Replayed Name' } });
    assert.match(textOf(run), /step/i);
    const result = textOf(await a.call('javascript_tool', { action: 'javascript_exec', text: 'document.getElementById("result").textContent' }));
    const data = JSON.parse(result);
    assert.equal(data.name, 'Replayed Name');
    assert.equal(data.terms, 'on');
  });
});

describe('several browsers', () => {
  /** A fake second browser: speaks native messaging to a real `aic native-host` process. */
  function fakeBrowser() {
    const proc = spawn(process.execPath, [path.join(root, 'dist', 'aic.mjs'), 'native-host'], { env: { ...process.env, AIC_SOCKET_DIR: browser.sockDir, XDG_STATE_HOME: path.join(browser.base, 'fake-state') }, stdio: ['pipe', 'pipe', 'inherit'] });
    const deviceId = 'fake-device-0001';
    const info = { deviceId, name: 'Fake Browser', platform: 'Test', userAgent: 'fake', extensionVersion: '0.0.0', protocolVersion: 1, sessions: [] };
    const send = msg => {
      const body = Buffer.from(JSON.stringify(msg));
      const head = Buffer.alloc(4);
      head.writeUInt32LE(body.length);
      proc.stdin.write(Buffer.concat([head, body]));
    };
    let buf = Buffer.alloc(0);
    proc.stdout.on('data', d => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4 && buf.length >= 4 + buf.readUInt32LE(0)) {
        const msg = JSON.parse(buf.subarray(4, 4 + buf.readUInt32LE(0)).toString());
        buf = buf.subarray(4 + buf.readUInt32LE(0));
        if (msg.t === 'host')
          send({ t: 'info', browser: info });
        if (msg.t === 'open')
          send({ t: 'msg', cid: msg.cid, msg: { type: 'hello', id: msg.msg.id, browser: info, session: { id: msg.msg.session.id, name: msg.msg.session.name } } });
        if (msg.t === 'msg' && msg.msg.type === 'call')
          send({ t: 'msg', cid: msg.cid, msg: { type: 'result', id: msg.msg.id, result: { content: [{ type: 'text', text: `fake browser ran ${msg.msg.tool}` }] } } });
      }
    });
    return { proc, deviceId, close: () => { proc.stdin.end(); return new Promise(r => proc.on('exit', r)); } };
  }

  test('list, select and switch between browsers', async () => {
    const fake = fakeBrowser();
    const mcp = startMcp(browser, ['--session', 'multi']);
    try {
      await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'pi', version: '1' } });
      const call = async (name, args = {}) => (await mcp.request('tools/call', { name, arguments: args })).result;
      const list = await waitFor(async () => { const r = await call('list_connected_browsers'); return /2 connected/.test(r.content[0].text) && r; }, { message: 'two browsers listed' });
      assert.match(list.content[0].text, /Fake Browser/);
      const none = await call('tabs_context_mcp');
      assert.equal(none.isError, true);
      assert.match(none.content[0].text, /none is selected|select_browser/);
      await call('select_browser', { deviceId: fake.deviceId });
      assert.match((await call('tabs_context_mcp')).content[0].text, /fake browser ran tabs_context_mcp/);
      const real = JSON.parse(fs.readFileSync(path.join(browser.sockDir, fs.readdirSync(browser.sockDir).find(f => f.endsWith('.json') && !f.startsWith(String(fake.proc.pid)))), 'utf8')).browser.deviceId;
      await call('select_browser', { deviceId: real });
      assert.match((await call('tabs_context_mcp', { createIfEmpty: true })).content[0].text, /Session "multi"/);
      // switch_browser asks every browser; the fake one says yes at once.
      const sw = await call('switch_browser');
      assert.match(sw.content[0].text, /Fake Browser/);
      assert.match((await call('read_page')).content[0].text, /fake browser ran read_page/);
      // The real browser's Connect prompt is withdrawn once another browser won.
      const observer = await connect(browser, { name: 'observer3' });
      await waitFor(async () => !(await observer.debug('windows')).structured.some(w => w.type === 'popup'), { message: 'the Connect prompt to close' });
      observer.close();
    } finally {
      await mcp.close();
      await fake.close();
    }
  });
});
