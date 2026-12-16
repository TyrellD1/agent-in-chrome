import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { connect, refOf, startBrowser, startServer, textOf, waitFor } from './harness.mjs';

let server, browser, a;

before(async () => {
  server = await startServer();
  browser = await startBrowser({ name: 'input' });
  a = await connect(browser, { name: 'input' });
  await a.call('tabs_context_mcp', { createIfEmpty: true });
});

after(async () => {
  a?.close();
  await browser?.close();
  await server?.close();
});

const js = async expr => textOf(await a.call('javascript_tool', { action: 'javascript_exec', text: expr }));
const frameSize = async () => {
  const r = await a.call('computer', { action: 'screenshot' });
  const m = /(\d+)x(\d+)/.exec(textOf(r));
  return [Number(m[1]), Number(m[2])];
};

describe('mouse', () => {
  test('left_click at a coordinate lands on the right CSS pixel', async () => {
    await a.call('navigate', { url: server.url('/mouse.html') });
    const [w] = await frameSize();
    const vw = Number(await js('innerWidth'));
    const k = w / vw;
    await a.call('computer', { action: 'left_click', coordinate: [Math.round(150 * k), Math.round(150 * k)] });
    const log = await js('document.getElementById("log").textContent');
    const m = /click@(\d+),(\d+)/.exec(log);
    assert.ok(m, log);
    assert.ok(Math.abs(Number(m[1]) - 50) <= 2 && Math.abs(Number(m[2]) - 50) <= 2, log);
  });

  test('double, triple and right click, with modifiers', async () => {
    await a.call('navigate', { url: server.url('/mouse.html') });
    const snap = await a.text('read_page', { filter: 'all' });
    assert.ok(snap.length > 0);
    const [w] = await frameSize();
    const k = w / Number(await js('innerWidth'));
    const at = [Math.round(200 * k), Math.round(200 * k)];
    await a.call('computer', { action: 'double_click', coordinate: at });
    await a.call('computer', { action: 'triple_click', coordinate: at });
    await a.call('computer', { action: 'right_click', coordinate: at });
    await a.call('computer', { action: 'left_click', coordinate: at, modifiers: 'shift' });
    const log = await js('document.getElementById("log").textContent');
    assert.match(log, /dblclick/);
    assert.match(log, /:d3/);
    assert.match(log, /contextmenu@\d+,\d+:b2/);
    assert.match(log, /click@\d+,\d+:shift/);
  });

  test('hover triggers mouseenter', async () => {
    const [w] = await frameSize();
    const k = w / Number(await js('innerWidth'));
    await a.call('computer', { action: 'hover', coordinate: [Math.round(150 * k), Math.round(470 * k)] });
    assert.equal(await js('document.getElementById("hover").textContent'), 'hovered');
  });

  test('left_click_drag moves an element', async () => {
    const [w] = await frameSize();
    const k = w / Number(await js('innerWidth'));
    await a.call('computer', { action: 'left_click_drag', start_coordinate: [Math.round(630 * k), Math.round(130 * k)], coordinate: [Math.round(830 * k), Math.round(330 * k)] });
    const log = await js('document.getElementById("log").textContent');
    const m = /dropped@(\d+),(\d+)/.exec(log);
    assert.ok(m, log);
    assert.ok(Math.abs(Number(m[1]) - 800) <= 4 && Math.abs(Number(m[2]) - 300) <= 4, log);
  });

  test('click by ref', async () => {
    await a.call('navigate', { url: server.url('/index.html') });
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /button "Say hello"/);
    const r = await a.call('computer', { action: 'left_click', ref });
    assert.match(textOf(r), /Say hello/);
    assert.equal(await js('document.getElementById("out").textContent'), 'clicked 1');
  });

  test('clicking a link reports the navigation', async () => {
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /link "Form page"/);
    const r = await a.call('computer', { action: 'left_click', ref });
    assert.match(textOf(r), /form\.html|Form page/);
  });
});

describe('keyboard', () => {
  test('type text into the focused field, including non-ASCII', async () => {
    await a.call('navigate', { url: server.url('/keys.html') });
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /textbox "Type here"/);
    await a.call('computer', { action: 'left_click', ref });
    await a.call('computer', { action: 'type', text: 'Hello, wörld ✓' });
    assert.equal(await js('document.getElementById("t").value'), 'Hello, wörld ✓');
  });

  test('key chords and repeat', async () => {
    await a.call('computer', { action: 'key', text: 'ctrl+a' });
    await a.call('computer', { action: 'key', text: 'BackSpace' });
    assert.equal(await js('document.getElementById("t").value'), '');
    await a.call('computer', { action: 'type', text: 'abc' });
    await a.call('computer', { action: 'key', text: 'Left', repeat: 2 });
    await a.call('computer', { action: 'type', text: 'X' });
    assert.equal(await js('document.getElementById("t").value'), 'aXbc');
    await a.call('computer', { action: 'key', text: 'shift+Tab' });
    const log = await js('document.getElementById("log").textContent');
    assert.match(log, /C-a/);
    assert.match(log, /S-Tab/);
  });

  test('several keys separated by spaces', async () => {
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /textbox "Multi line"/);
    await a.call('computer', { action: 'left_click', ref });
    await a.call('computer', { action: 'type', text: 'one' });
    await a.call('computer', { action: 'key', text: 'Return' });
    await a.call('computer', { action: 'type', text: 'two' });
    assert.equal(await js('document.getElementById("ta").value'), 'one\ntwo');
  });
});

describe('scrolling', () => {
  test('scroll down by wheel at a coordinate', async () => {
    await a.call('navigate', { url: server.url('/scroll.html') });
    await a.call('computer', { action: 'scroll', coordinate: [400, 300], scroll_direction: 'down', scroll_amount: 5 });
    const y = Number(await waitFor(async () => { const v = Number(await js('scrollY')); return v > 0 && v; }));
    assert.ok(y >= 300, `scrollY ${y}`);
  });

  test('scroll_to brings a far element into view and it can be clicked', async () => {
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /button "Far button"/);
    await a.call('computer', { action: 'scroll_to', ref });
    const inView = await js('(() => { const r = document.getElementById("far").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; })()');
    assert.equal(inView, 'true');
    await a.call('computer', { action: 'left_click', ref });
    assert.equal(await js('document.getElementById("far").textContent'), 'Far clicked');
  });

  test('a click by ref scrolls the element into view first', async () => {
    await a.call('navigate', { url: server.url('/scroll.html') });
    const ref = refOf(await a.text('read_page', { filter: 'interactive' }), /button "Far button"/);
    await a.call('computer', { action: 'left_click', ref });
    assert.equal(await js('document.getElementById("far").textContent'), 'Far clicked');
  });

  test('wait pauses', async () => {
    const t = Date.now();
    await a.call('computer', { action: 'wait', duration: 1 });
    assert.ok(Date.now() - t >= 900);
  });
});

describe('form_input', () => {
  test('sets text, number, textarea, select, checkbox, radio, range, date, contenteditable and aria checkbox', async () => {
    await a.call('navigate', { url: server.url('/form.html') });
    const snap = await a.text('read_page', {});
    const set = (pattern, value) => a.call('form_input', { ref: refOf(snap, pattern), value });
    await set(/textbox "Full name"/, 'Ada Lovelace');
    await set(/textbox "Email"/, 'ada@example.com');
    await set(/spinbutton "Age"/, 36);
    await set(/textbox "Bio"/, 'Line one\nLine two');
    await set(/combobox "Country"/, 'France');
    await set(/checkbox "I agree to the terms"/, true);
    await set(/radio "Pro"/, true);
    await set(/slider "Volume"/, 7);
    await set(/"Date"/, '2026-12-15');
    await set(/textbox "Notes"/, 'Some notes');
    await set(/checkbox "Subscribe"/, true);
    const submit = refOf(snap, /button "Create account"/);
    await a.call('computer', { action: 'left_click', ref: submit });
    const result = JSON.parse(await js('document.getElementById("result").textContent'));
    assert.deepEqual(result, {
      name: 'Ada Lovelace', email: 'ada@example.com', age: '36', bio: 'Line one\nLine two', country: 'fr', terms: 'on', plan: 'pro', vol: '7', date: '2026-12-15', notes: 'Some notes', subscribe: 'true',
    });
    const events = await js('events.join(" ")');
    assert.match(events, /input:name/);
    assert.match(events, /change:country/);
  });

  test('select accepts the option value too, and reports bad options', async () => {
    const snap = await a.text('read_page', {});
    await a.call('form_input', { ref: refOf(snap, /combobox "Country"/), value: 'es' });
    assert.equal(await js('document.getElementById("country").value'), 'es');
    const r = await a.raw('form_input', { ref: refOf(snap, /combobox "Country"/), value: 'Atlantis' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /Spain|France|option/);
  });
});

describe('shadow DOM and frames', () => {
  test('read_page and clicks reach open and closed shadow roots', async () => {
    await a.call('navigate', { url: server.url('/shadow.html') });
    const snap = await a.text('read_page', { filter: 'interactive' });
    const open = refOf(snap, /button "Open shadow button"/);
    const closed = refOf(snap, /button "Closed shadow button"/);
    await a.call('computer', { action: 'left_click', ref: open });
    assert.equal(await js('log.textContent'), 'open clicked');
    await a.call('computer', { action: 'left_click', ref: closed });
    assert.equal(await js('log.textContent'), 'closed clicked');
    await a.call('form_input', { ref: refOf(snap, /textbox "Open shadow input"/), value: 'deep' });
    assert.equal(await js('document.querySelector("open-card").shadowRoot.querySelector("input").value'), 'deep');
  });

  test('read_page includes same- and cross-origin iframes, and their refs work', async () => {
    await a.call('navigate', { url: server.url('/frames.html') });
    const snap = await waitFor(async () => {
      const s = await a.text('read_page', {});
      return /Inner cross/.test(s) && /Inner same/.test(s) && s;
    }, { message: 'both frames in the snapshot' });
    const lines = snap.split('\n');
    const sameIdx = lines.findIndex(l => /Inner same/.test(l));
    const crossIdx = lines.findIndex(l => /Inner cross/.test(l));
    const sameBtn = refOf(lines.slice(sameIdx).join('\n'), /button "Press me"/);
    const crossBtn = refOf(lines.slice(crossIdx).join('\n'), /button "Press me"/);
    assert.match(crossBtn, /^ref_f\d+_\d+$/);
    await a.call('computer', { action: 'left_click', ref: sameBtn });
    await a.call('computer', { action: 'left_click', ref: crossBtn });
    const r = await a.text('read_page', {});
    assert.match(r, /Pressed same/);
    assert.match(r, /Pressed cross/);
    const field = refOf(r.split('\n').slice(r.split('\n').findIndex(l => /Inner cross/.test(l))).join('\n'), /textbox "Inner field"/);
    await a.call('form_input', { ref: field, value: 'in cross frame' });
    const f = await a.text('find', { query: 'inner field' });
    assert.match(f, /Inner field/);
  });

  test('clicking by coordinate inside a cross-origin frame works', async () => {
    await a.call('navigate', { url: server.url('/frames.html') });
    await waitFor(async () => /Inner cross/.test(await a.text('read_page', {})));
    const rect = JSON.parse(await js('JSON.stringify(document.getElementById("cross").getBoundingClientRect())'));
    const [w] = await frameSize();
    const k = w / Number(await js('innerWidth'));
    // The button is near the top-left of the inner page: 10px margin, h2, then 20px.
    const snap = await a.text('read_page', {});
    assert.ok(snap);
    const r = await a.call('computer', { action: 'screenshot' });
    assert.ok(r);
    const x = Math.round((rect.left + 40) * k);
    const ys = [70, 80, 90, 100, 110].map(y => Math.round((rect.top + y) * k));
    for (const y of ys) {
      await a.call('computer', { action: 'left_click', coordinate: [x, y] });
      if (/Pressed cross/.test(await a.text('read_page', {})))
        return;
    }
    assert.fail('no click landed on the cross-origin button');
  });
});
