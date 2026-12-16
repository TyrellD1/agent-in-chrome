// The small window that asks the user before an agent opens a site or does something risky.
// Deny is focused first and Escape denies, so a stray Enter never allows anything.

import { h, hydrateIcons, icon } from './kit';

const id = new URLSearchParams(location.search).get('id') ?? '';

async function answer(value: string): Promise<void> {
  await chrome.runtime.sendMessage({ type: 'aic-confirm-answer', id, answer: value });
  window.close();
}

async function load(): Promise<void> {
  hydrateIcons();
  const { question } = await chrome.runtime.sendMessage({ type: 'aic-confirm-get', id });
  const title = document.getElementById('title')!;
  const detail = document.getElementById('detail')!;
  const buttons = document.getElementById('buttons')!;
  if (!question) {
    title.textContent = 'This question was already answered.';
    setTimeout(() => window.close(), 1500);
    return;
  }
  document.title = question.title;
  title.textContent = question.title;
  detail.textContent = question.detail;
  if (question.kind === 'action') {
    const box = document.getElementById('ask-icon')!;
    box.classList.add('action');
    box.replaceChildren(icon('triangleAlert', 'lg'));
  }
  const all = question.buttons as Array<[string, string]>;
  const deny = all.find(([value]) => value === 'deny');
  const others = all.filter(([value]) => value !== 'deny');
  let denyButton: HTMLButtonElement | undefined;
  if (deny) {
    denyButton = h('button', { class: 'btn', type: 'button', onclick: () => void answer('deny') }, deny[1]);
    buttons.append(denyButton);
  }
  buttons.append(h('span', { class: 'spacer' }));
  // The first choice the extension offers is the main one; it goes last, on the right.
  others.reverse().forEach(([value, label], i) => {
    buttons.append(h('button', { class: `btn${i === others.length - 1 ? ' primary' : ''}`, type: 'button', onclick: () => void answer(value) }, label));
  });
  denyButton?.focus();
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && deny)
      void answer('deny');
  });
}

void load();
