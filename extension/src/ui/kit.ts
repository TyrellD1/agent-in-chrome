// Small helpers shared by the extension's pages: elements, icons, the theme choice and the saving toast.

import { ICONS, type IconName } from './icons';

export const TAB_GROUP_COLORS: Record<string, string> = {
  grey: '#9aa0a6', blue: '#4c8bf5', red: '#ea4335', yellow: '#f9ab00', green: '#34a853',
  pink: '#f06292', purple: '#a142f4', cyan: '#24c1e0', orange: '#fa903e',
};

export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
export const send = (message: Record<string, unknown>): Promise<any> => chrome.runtime.sendMessage(message);

type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;

/** Makes an element. Attributes starting with "on" are event listeners; false and null attributes are left out. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v === null || v === undefined)
      continue;
    if (k.startsWith('on') && typeof v === 'function')
      e.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'value' && 'value' in e)
      (e as HTMLInputElement).value = String(v);
    else if (k === 'checked' && 'checked' in e)
      (e as HTMLInputElement).checked = !!v;
    else
      e.setAttribute(k, v === true ? '' : String(v));
  }
  for (const c of children) {
    if (c !== null && c !== undefined && c !== false)
      e.append(c);
  }
  return e;
}

/** A Lucide icon as inline SVG. */
export function icon(name: IconName, cls = ''): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', `icon ${cls}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICONS[name];
  return svg;
}

/** Replaces each <i data-icon="name" class="..."> in the page with its SVG. */
export function hydrateIcons(root: ParentNode = document): void {
  root.querySelectorAll<HTMLElement>('i[data-icon]').forEach(i => {
    const name = i.dataset.icon as IconName;
    if (name in ICONS)
      i.replaceWith(icon(name, i.className));
  });
}

// ── theme ──

export type ThemeChoice = 'system' | 'light' | 'dark';
const THEME_KEY = 'aic-theme';

export function themeChoice(): ThemeChoice {
  const v = localStorage.getItem(THEME_KEY);
  return v === 'light' || v === 'dark' ? v : 'system';
}

export function applyTheme(choice: ThemeChoice = themeChoice()): void {
  if (choice === 'system')
    delete document.documentElement.dataset.theme;
  else
    document.documentElement.dataset.theme = choice;
}

export function setThemeChoice(choice: ThemeChoice): void {
  if (choice === 'system')
    localStorage.removeItem(THEME_KEY);
  else
    localStorage.setItem(THEME_KEY, choice);
  applyTheme(choice);
}

/** A System / Light / Dark segmented control, kept in step across open pages. */
export function themeControl(opts: { labels?: boolean } = {}): HTMLElement {
  const choices: Array<[ThemeChoice, IconName, string]> = [['system', 'monitor', 'System'], ['light', 'sun', 'Light'], ['dark', 'moon', 'Dark']];
  const box = h('div', { class: `segmented${opts.labels ? '' : ' icons'}`, role: 'radiogroup', 'aria-label': 'Theme' });
  const sync = () => box.querySelectorAll('button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.theme === themeChoice())));
  for (const [value, ic, label] of choices) {
    const b = h('button', { type: 'button', role: 'radio', 'data-theme': value, title: `${label} theme`, 'aria-label': `${label} theme`,
      onclick: () => { setThemeChoice(value); sync(); } }, icon(ic, 'sm'), opts.labels ? label : null);
    box.append(b);
  }
  // Arrow keys move between the three, like native radios.
  box.addEventListener('keydown', event => {
    const e = event as KeyboardEvent;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')
      return;
    e.preventDefault();
    const i = choices.findIndex(c => c[0] === themeChoice());
    const next = choices[(i + (e.key === 'ArrowRight' ? 1 : choices.length - 1)) % choices.length][0];
    setThemeChoice(next);
    sync();
    box.querySelector<HTMLButtonElement>(`button[data-theme="${next}"]`)?.focus();
  });
  window.addEventListener('storage', event => { if (event.key === THEME_KEY) { applyTheme(); sync(); } });
  sync();
  return box;
}

window.addEventListener('storage', event => { if (event.key === THEME_KEY) applyTheme(); });

// ── toast ──

let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** Shows a short message at the bottom of the page, with an optional action such as Undo. */
export function toast(message: string, opts: { action?: [string, () => void]; error?: boolean; ms?: number } = {}): void {
  let el = document.getElementById('toast');
  if (!el) {
    el = h('div', { id: 'toast', class: 'toast hide', role: 'status', 'aria-live': 'polite' });
    document.body.append(el);
  }
  el.className = `toast${opts.error ? ' error' : ''}`;
  el.textContent = '';
  el.append(icon(opts.error ? 'triangleAlert' : 'check', 'sm'), h('span', { class: 'toast-text' }, message));
  if (opts.action) {
    const [label, fn] = opts.action;
    el.append(h('button', { type: 'button', onclick: () => { hideToast(); fn(); } }, label));
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, opts.ms ?? (opts.action ? 6000 : 2200));
}

function hideToast(): void {
  document.getElementById('toast')?.classList.add('hide');
}

/** Copies text and says so. */
export async function copyText(text: string, what = 'Copied'): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(what);
  } catch {
    toast('Could not copy. Select the text and copy it by hand.', { error: true });
  }
}

export function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').hostname || url || '';
  } catch {
    return url ?? '';
  }
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}
