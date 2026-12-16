import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { images, refOf, startBrowser, startMcp, startServer, textOf } from './harness.mjs';

let server, browser, mcp, outDir;
let seq = 0;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'files' });
  outDir = path.join(browser.base, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  mcp = startMcp(browser, ['--session', 'files'], { AIC_DOWNLOADS_DIR: outDir, AIC_OUTPUT_DIR: outDir });
  const init = await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test-client', version: '1' } });
  assert.ok(init.result);
  mcp.notify('notifications/initialized');
  await call('tabs_context_mcp', { createIfEmpty: true });
});

after(async () => {
  await mcp?.close();
  await browser?.close();
  await server?.close();
});

async function raw(name, args = {}) {
  const r = await mcp.request('tools/call', { name, arguments: args });
  if (r.error)
    throw new Error(r.error.message);
  return r.result;
}
async function call(name, args = {}) {
  const r = await raw(name, args);
  if (r.isError)
    throw new Error(`${name}: ${textOf(r)}`);
  return r;
}
const js = async expr => textOf(await call('javascript_tool', { action: 'javascript_exec', text: expr }));

describe('file_upload', () => {
  test('sets files on a file input from local paths', async () => {
    const a = path.join(outDir, `a${++seq}.txt`);
    const b = path.join(outDir, `b${seq}.json`);
    fs.writeFileSync(a, 'hello world');
    fs.writeFileSync(b, '{"x":1}');
    await call('navigate', { url: server.url('/upload.html') });
    const snap = textOf(await call('read_page', { filter: 'interactive' }));
    const ref = refOf(snap, /Attachment/);
    const r = await call('file_upload', { paths: [a, b], ref });
    assert.match(textOf(r), /Attached .*a\d+\.txt, b\d+\.json/);
    assert.equal(await js('document.getElementById("files").textContent'), `${path.basename(a)}:11:text/plain,${path.basename(b)}:7:application/json`);
  });

  test('reports missing files clearly', async () => {
    const snap = textOf(await call('read_page', { filter: 'interactive' }));
    const r = await raw('file_upload', { paths: [path.join(outDir, 'nope.txt')], ref: refOf(snap, /Attachment/) });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /nope\.txt/);
  });
});

describe('screenshots and upload_image', () => {
  test('a screenshot can be uploaded into a file input and dropped on a drop zone', async () => {
    await call('navigate', { url: server.url('/upload.html') });
    const shot = await call('computer', { action: 'screenshot' });
    const id = /imageId (img_\w+)/.exec(textOf(shot))?.[1];
    assert.ok(id, textOf(shot));
    const snap = textOf(await call('read_page', { filter: 'interactive' }));
    await call('upload_image', { imageId: id, ref: refOf(snap, /Attachment/), filename: 'shot.png' });
    assert.match(await js('document.getElementById("files").textContent'), /^shot\.png:\d+:image\/(png|jpeg)$/);
    const rect = JSON.parse(await js('JSON.stringify(document.getElementById("drop").getBoundingClientRect())'));
    const m = /(\d+)x(\d+)/.exec(textOf(shot));
    const k = Number(m[1]) / Number(await js('innerWidth'));
    await call('upload_image', { imageId: id, coordinate: [Math.round((rect.left + 50) * k), Math.round((rect.top + 50) * k)], filename: 'dropped.png' });
    assert.match(await js('document.getElementById("dropped").textContent'), /^dropped\.png:\d+:image\//);
  });

  test('save_to_disk writes the screenshot to a file', async () => {
    const r = await call('computer', { action: 'screenshot', save_to_disk: true });
    const file = /(\/\S+\.(?:png|jpe?g))/.exec(textOf(r))?.[1];
    assert.ok(file && fs.existsSync(file), textOf(r));
    assert.equal(images(r).length, 1);
  });
});

describe('gif_creator', () => {
  test('records actions and exports an animated GIF to disk', async () => {
    await call('navigate', { url: server.url('/index.html') });
    await call('gif_creator', { action: 'start_recording' });
    const snap = textOf(await call('read_page', { filter: 'interactive' }));
    await call('computer', { action: 'left_click', ref: refOf(snap, /Say hello/) });
    await call('computer', { action: 'scroll', coordinate: [300, 300], scroll_direction: 'down', scroll_amount: 2 });
    await call('navigate', { url: server.url('/form.html') });
    const stop = await call('gif_creator', { action: 'stop_recording' });
    assert.match(textOf(stop), /frame/);
    const exp = await call('gif_creator', { action: 'export', filename: 'test-run.gif' });
    const file = /(\/\S+\.gif)/.exec(textOf(exp))?.[1];
    assert.ok(file && fs.existsSync(file), textOf(exp));
    const buf = fs.readFileSync(file);
    assert.equal(buf.subarray(0, 6).toString(), 'GIF89a');
    assert.ok(buf.length > 2000);
    const dl = await call('gif_creator', { action: 'export', download: true, filename: 'browser-download.gif' });
    assert.match(textOf(dl), /download/i);
    await call('gif_creator', { action: 'clear' });
    const empty = await raw('gif_creator', { action: 'export' });
    assert.equal(empty.isError, true);
  });
});
