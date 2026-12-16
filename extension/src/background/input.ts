// Real mouse and keyboard input through CDP (Input.dispatch*). Coordinates are top-level viewport
// CSS pixels. A JavaScript dialog blocks the page, so input calls race against dialogs opening.

import { debuggerFor, type TabDebugger } from './cdp';
import { EDITING_COMMANDS, keyForChar, lookupKey, MODIFIER_BITS, modifierKey, type KeyDef } from './keys';
import { sleep, ToolError } from './util';

const isMac = navigator.userAgent.includes('Mac OS X');
const mouse = new Map<number, { x: number; y: number }>();

export function lastMouse(tabId: number): { x: number; y: number } | undefined {
  return mouse.get(tabId);
}

/** Runs a CDP input command, but returns early if a JavaScript dialog opens meanwhile. */
async function guarded<T>(d: TabDebugger, run: () => Promise<T>): Promise<T | undefined> {
  if (d.dialog)
    throw dialogError(d);
  let off: () => void = () => {};
  const dialog = new Promise<'dialog'>(resolve => {
    off = d.onEvent(method => {
      if (method === 'Page.javascriptDialogOpening')
        resolve('dialog');
    });
  });
  try {
    const value = await Promise.race([run(), dialog]);
    return value === 'dialog' ? undefined : value as T;
  } finally {
    off();
  }
}

export function dialogError(d: TabDebugger): ToolError {
  const info = d.dialog!;
  return new ToolError(`A JavaScript ${info.type} dialog is open in this tab: "${info.message}". It blocks the page. Answer it with handle_dialog (accept true or false) first.`, 'dialog_open');
}

export function parseModifiers(spec: unknown): number {
  if (!spec)
    return 0;
  let bits = 0;
  for (const part of String(spec).split(/[+\s,]+/).filter(Boolean)) {
    const key = modifierKey(part, isMac);
    if (!key)
      throw new ToolError(`Unknown modifier "${part}". Use ctrl, shift, alt or cmd/meta.`, 'bad_args');
    bits |= MODIFIER_BITS[key];
  }
  return bits;
}

export async function moveMouse(tabId: number, x: number, y: number, steps = 1): Promise<void> {
  const d = debuggerFor(tabId);
  const from = mouse.get(tabId) ?? { x, y };
  for (let i = 1; i <= steps; i++) {
    const px = from.x + ((x - from.x) * i) / steps;
    const py = from.y + ((y - from.y) * i) / steps;
    await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'none' }));
  }
  mouse.set(tabId, { x, y });
}

export async function click(tabId: number, x: number, y: number, options: { button?: 'left' | 'right' | 'middle'; clickCount?: number; modifiers?: number } = {}): Promise<{ dialog?: boolean }> {
  const d = debuggerFor(tabId);
  const button = options.button ?? 'left';
  const count = options.clickCount ?? 1;
  const modifiers = options.modifiers ?? 0;
  await moveMouse(tabId, x, y);
  for (let i = 1; i <= count; i++) {
    const down = await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: i, modifiers, buttons: button === 'left' ? 1 : button === 'right' ? 2 : 4 }));
    if (d.dialog)
      return { dialog: true };
    void down;
    await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: i, modifiers, buttons: 0 }));
    if (d.dialog)
      return { dialog: true };
  }
  return {};
}

export async function drag(tabId: number, from: { x: number; y: number }, to: { x: number; y: number }): Promise<void> {
  const d = debuggerFor(tabId);
  await moveMouse(tabId, from.x, from.y);
  await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1, buttons: 1 }));
  const steps = 12;
  for (let i = 1; i <= steps; i++) {
    const x = from.x + ((to.x - from.x) * i) / steps;
    const y = from.y + ((to.y - from.y) * i) / steps;
    await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 }));
    await sleep(16);
  }
  await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', clickCount: 1, buttons: 0 }));
  mouse.set(tabId, to);
}

export async function wheel(tabId: number, x: number, y: number, deltaX: number, deltaY: number): Promise<void> {
  const d = debuggerFor(tabId);
  await moveMouse(tabId, x, y);
  await guarded(d, () => d.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX, deltaY, button: 'none' }));
}

async function keyEvent(d: TabDebugger, type: 'keyDown' | 'keyUp' | 'rawKeyDown' | 'char', def: KeyDef, modifiers: number, text?: string, commands?: string[]): Promise<void> {
  await guarded(d, () => d.send('Input.dispatchKeyEvent', {
    type,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    modifiers,
    text,
    unmodifiedText: text,
    location: def.location ?? 0,
    autoRepeat: false,
    isKeypad: false,
    commands,
  }));
}

/** Presses one chord such as "ctrl+shift+a", "Enter" or "Page_Down". */
export async function pressChord(tabId: number, chord: string): Promise<void> {
  const d = debuggerFor(tabId);
  const parts = chord.split('+');
  // "ctrl++" means ctrl and the plus key.
  if (chord.endsWith('++')) {
    parts.splice(parts.length - 2, 2, '+');
  }
  const keyName = parts.pop()!;
  const mods: string[] = [];
  for (const part of parts) {
    const m = modifierKey(part, isMac);
    if (!m)
      throw new ToolError(`Unknown modifier "${part}" in "${chord}".`, 'bad_args');
    mods.push(m);
  }
  let def = lookupKey(keyName);
  let needsShift = false;
  if (!def) {
    const ch = keyName.length === 1 ? keyForChar(keyName) : undefined;
    if (!ch)
      throw new ToolError(`Unknown key "${keyName}". Use names like Enter, Tab, Escape, Backspace, ArrowDown, PageDown, Home, F5, or a single character.`, 'bad_args');
    def = ch.def;
    needsShift = ch.shift;
  }
  const modKey = (m: string) => lookupKey(m)!;
  if ((mods.includes('Control') || mods.includes('Meta')) && ['=', '-', '0', '+'].includes(def.key) && mods.length === 1)
    throw new ToolError('Page zoom shortcuts are not supported. Use the computer zoom action to look closer at a region.', 'bad_args');
  if (needsShift && !mods.includes('Shift'))
    mods.push('Shift');
  let bits = 0;
  for (const m of mods) {
    bits |= MODIFIER_BITS[m];
    await keyEvent(d, 'rawKeyDown', modKey(m), bits);
  }
  const plain = !mods.some(m => m === 'Control' || m === 'Meta' || m === 'Alt');
  const shiftText = mods.includes('Shift') && def.shiftKey ? def.shiftKey : undefined;
  const text = plain ? (shiftText ?? def.text) : undefined;
  const combo = [...mods.filter(m => m !== 'Shift'), ...(mods.includes('Shift') ? ['Shift'] : []), def.key.length === 1 ? def.key.toLowerCase() : def.key].join('+');
  const commands = EDITING_COMMANDS[combo] ? [EDITING_COMMANDS[combo]] : undefined;
  const keyDef = shiftText ? { ...def, key: shiftText } : def;
  await keyEvent(d, text ? 'keyDown' : 'rawKeyDown', keyDef, bits, text, commands);
  await keyEvent(d, 'keyUp', keyDef, bits);
  for (const m of [...mods].reverse()) {
    bits &= ~MODIFIER_BITS[m];
    await keyEvent(d, 'keyUp', modKey(m), bits);
  }
}

/** Types text into the focused element, one key per character where the keyboard has it. */
export async function typeText(tabId: number, text: string, beforeEach?: () => void): Promise<void> {
  const d = debuggerFor(tabId);
  for (const ch of Array.from(text)) {
    beforeEach?.();
    if (d.dialog)
      throw dialogError(d);
    const key = keyForChar(ch);
    if (!key) {
      await guarded(d, () => d.send('Input.insertText', { text: ch }));
      continue;
    }
    if (key.shift)
      await keyEvent(d, 'rawKeyDown', lookupKey('Shift')!, MODIFIER_BITS.Shift);
    const bits = key.shift ? MODIFIER_BITS.Shift : 0;
    const t = key.def.key === 'Enter' ? '\r' : key.def.key === 'Tab' ? undefined : key.def.text ?? ch;
    await keyEvent(d, t ? 'keyDown' : 'rawKeyDown', key.def, bits, t);
    await keyEvent(d, 'keyUp', key.def, bits);
    if (key.shift)
      await keyEvent(d, 'keyUp', lookupKey('Shift')!, 0);
  }
}
