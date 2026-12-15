// US keyboard layout for CDP Input.dispatchKeyEvent. Accepts DOM key names ("Enter", "ArrowDown")
// and xdotool names ("Return", "Page_Down") so agents trained on either work.

export interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
  shiftKey?: string;
  location?: number;
}

const defs: Record<string, KeyDef> = {};

function add(names: string[], def: KeyDef): void {
  for (const name of names)
    defs[name.toLowerCase()] = def;
}

// Letters
for (let i = 0; i < 26; i++) {
  const lower = String.fromCharCode(97 + i);
  const upper = lower.toUpperCase();
  add([lower], { key: lower, code: `Key${upper}`, keyCode: 65 + i, text: lower, shiftKey: upper });
}

// Digits and their shifted symbols
const digitShift = ')!@#$%^&*(';
for (let d = 0; d <= 9; d++)
  add([String(d)], { key: String(d), code: `Digit${d}`, keyCode: 48 + d, text: String(d), shiftKey: digitShift[d] });

// Punctuation: [char, code, keyCode, shifted]
const punct: Array<[string, string, number, string, string[]]> = [
  [' ', 'Space', 32, ' ', ['space']],
  ['-', 'Minus', 189, '_', ['minus']],
  ['=', 'Equal', 187, '+', ['equal']],
  ['[', 'BracketLeft', 219, '{', ['bracketleft']],
  [']', 'BracketRight', 221, '}', ['bracketright']],
  ['\\', 'Backslash', 220, '|', ['backslash']],
  [';', 'Semicolon', 186, ':', ['semicolon']],
  ['\'', 'Quote', 222, '"', ['apostrophe', 'quote']],
  ['`', 'Backquote', 192, '~', ['grave', 'backquote']],
  [',', 'Comma', 188, '<', ['comma']],
  ['.', 'Period', 190, '>', ['period']],
  ['/', 'Slash', 191, '?', ['slash']],
];
for (const [ch, code, keyCode, shifted, names] of punct) {
  add([ch, ...names], { key: ch, code, keyCode, text: ch, shiftKey: shifted });
  defs[`shifted:${shifted}`] = { key: shifted, code, keyCode, text: shifted };
}
// Shifted digits
for (let d = 0; d <= 9; d++)
  defs[`shifted:${digitShift[d]}`] = { key: digitShift[d], code: `Digit${d}`, keyCode: 48 + d, text: digitShift[d] };

add(['Enter', 'Return', 'KP_Enter'], { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' });
add(['Tab'], { key: 'Tab', code: 'Tab', keyCode: 9 });
add(['Backspace', 'BackSpace'], { key: 'Backspace', code: 'Backspace', keyCode: 8 });
add(['Delete', 'Del'], { key: 'Delete', code: 'Delete', keyCode: 46 });
add(['Escape', 'Esc'], { key: 'Escape', code: 'Escape', keyCode: 27 });
add(['ArrowUp', 'Up'], { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 });
add(['ArrowDown', 'Down'], { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 });
add(['ArrowLeft', 'Left'], { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 });
add(['ArrowRight', 'Right'], { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 });
add(['Home'], { key: 'Home', code: 'Home', keyCode: 36 });
add(['End'], { key: 'End', code: 'End', keyCode: 35 });
add(['PageUp', 'Page_Up', 'Prior'], { key: 'PageUp', code: 'PageUp', keyCode: 33 });
add(['PageDown', 'Page_Down', 'Next'], { key: 'PageDown', code: 'PageDown', keyCode: 34 });
add(['Insert'], { key: 'Insert', code: 'Insert', keyCode: 45 });
add(['CapsLock', 'Caps_Lock'], { key: 'CapsLock', code: 'CapsLock', keyCode: 20 });
add(['ContextMenu', 'Menu'], { key: 'ContextMenu', code: 'ContextMenu', keyCode: 93 });
add(['NumLock', 'Num_Lock'], { key: 'NumLock', code: 'NumLock', keyCode: 144 });
add(['ScrollLock', 'Scroll_Lock'], { key: 'ScrollLock', code: 'ScrollLock', keyCode: 145 });
add(['Pause'], { key: 'Pause', code: 'Pause', keyCode: 19 });
add(['PrintScreen', 'Print'], { key: 'PrintScreen', code: 'PrintScreen', keyCode: 44 });
for (let f = 1; f <= 12; f++)
  add([`F${f}`], { key: `F${f}`, code: `F${f}`, keyCode: 111 + f });

// Modifiers
add(['Shift', 'Shift_L', 'ShiftLeft'], { key: 'Shift', code: 'ShiftLeft', keyCode: 16, location: 1 });
add(['Control', 'Ctrl', 'Control_L', 'ControlLeft'], { key: 'Control', code: 'ControlLeft', keyCode: 17, location: 1 });
add(['Alt', 'Alt_L', 'AltLeft', 'Option'], { key: 'Alt', code: 'AltLeft', keyCode: 18, location: 1 });
add(['Meta', 'Meta_L', 'MetaLeft', 'Super', 'Super_L', 'Win', 'Windows', 'Command_Real'], { key: 'Meta', code: 'MetaLeft', keyCode: 91, location: 1 });

export const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };

/** Maps a modifier name to the DOM modifier key. "cmd" means ctrl except on macOS. */
export function modifierKey(name: string, isMac: boolean): string | undefined {
  switch (name.toLowerCase()) {
    case 'shift': return 'Shift';
    case 'ctrl': case 'control': return 'Control';
    case 'alt': case 'option': case 'opt': return 'Alt';
    case 'cmd': case 'command': return isMac ? 'Meta' : 'Control';
    case 'meta': case 'super': case 'win': case 'windows': return 'Meta';
    default: return undefined;
  }
}

export function lookupKey(name: string): KeyDef | undefined {
  return defs[name.toLowerCase()] ?? (name.length === 1 ? defs[`shifted:${name}`] : undefined);
}

/** The key to press for one typed character, and whether shift is needed. */
export function keyForChar(ch: string): { def: KeyDef; shift: boolean } | undefined {
  if (ch === '\n' || ch === '\r')
    return { def: defs.enter, shift: false };
  if (ch === '\t')
    return { def: defs.tab, shift: false };
  const direct = defs[ch];
  if (direct && direct.text === ch)
    return { def: direct, shift: false };
  if (/^[A-Z]$/.test(ch))
    return { def: { ...defs[ch.toLowerCase()], key: ch, text: ch }, shift: true };
  const shifted = defs[`shifted:${ch}`];
  if (shifted)
    return { def: shifted, shift: true };
  return undefined;
}

export const EDITING_COMMANDS: Record<string, string> = {
  'Control+a': 'selectAll', 'Control+c': 'copy', 'Control+x': 'cut', 'Control+v': 'paste',
  'Control+z': 'undo', 'Control+Shift+z': 'redo', 'Control+y': 'redo',
  'Meta+a': 'selectAll', 'Meta+c': 'copy', 'Meta+x': 'cut', 'Meta+v': 'paste', 'Meta+z': 'undo', 'Meta+Shift+z': 'redo',
};
