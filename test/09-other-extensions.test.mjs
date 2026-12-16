import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, startBrowser, startServer, textOf } from './harness.mjs';

// Chrome refuses chrome.debugger on a page that holds another extension's frame, and drops the
// attachment when one appears. Password managers add such a frame when an input gets focus.
const fillMenu = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fill-menu-extension');

let server, browser, a;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'otherext', extraExtensions: [fillMenu] });
  a = await connect(browser, { name: 'otherext' });
  await a.call('tabs_context_mcp', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  await browser?.close();
  await server?.close();
});

const js = async expr => textOf(await a.call('javascript_tool', { action: 'javascript_exec', text: expr }));

describe('other extensions', () => {
  test('a password-manager style frame does not cost the agent the tab', async () => {
    await a.call('navigate', { url: server.url('/form.html') });
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /textbox "Full name"/);
    await a.call('computer', { action: 'left_click', ref });
    // The click focused the field, the stand-in added its frame, and Chrome dropped the debugger.
    await a.call('computer', { action: 'type', text: 'Ada Lovelace' });
    assert.equal(await js('document.getElementById("name").value'), 'Ada Lovelace');
    const shot = await a.call('computer', { action: 'screenshot' });
    assert.match(textOf(shot), /\d+x\d+/);
  });

  test('it keeps working when the frame comes back on the next field', async () => {
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /textbox "Email"/);
    await a.call('computer', { action: 'left_click', ref });
    await a.call('computer', { action: 'type', text: 'ada@example.com' });
    assert.equal(await js('document.getElementById("email").value'), 'ada@example.com');
  });
});
