// Teach mode recorder. Injected into the one tab the user is recording. Turns clicks, typing,
// choices and Enter presses into steps that describe their target by role and name.

(() => {
  const g = globalThis as any;
  if (g.__aicRecorder)
    return;
  g.__aicRecorder = true;
  let active = false;

  const pill = document.createElement('div');
  pill.setAttribute('data-aic-indicator', '');
  pill.style.cssText = 'all: initial; position: fixed; right: 16px; top: 16px; z-index: 2147483647;';
  const root = pill.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>
    .p { display: flex; gap: 10px; align-items: center; padding: 8px 8px 8px 14px; border-radius: 999px; background: rgba(24,24,27,.92); color: #fff; font: 500 13px/1.2 system-ui, sans-serif; box-shadow: 0 6px 24px rgba(0,0,0,.3); }
    .d { width: 9px; height: 9px; border-radius: 50%; background: #ef4444; animation: b 1s infinite; } @keyframes b { 50% { opacity: .3 } }
    button { all: unset; cursor: pointer; padding: 4px 10px; border-radius: 999px; background: rgba(255,255,255,.15); font: 600 12px system-ui, sans-serif; }
  </style><div class="p"><span class="d"></span><span class="t">Recording</span><button>Stop</button></div>`;
  const label = root.querySelector('.t') as HTMLElement;
  root.querySelector('button')!.addEventListener('click', e => {
    e.stopPropagation();
    chrome.runtime.sendMessage({ type: 'aic-record-stop-request' }).catch(() => {});
  });

  function roleOf(el: Element): string {
    const r = el.getAttribute('role');
    if (r)
      return r;
    const tag = el.tagName;
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'SELECT') return 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'INPUT') {
      const t = (el as HTMLInputElement).type;
      if (['button', 'submit', 'reset', 'image'].includes(t)) return 'button';
      if (t === 'checkbox') return 'checkbox';
      if (t === 'radio') return 'radio';
      if (t === 'search') return 'searchbox';
      return 'textbox';
    }
    if ((el as HTMLElement).isContentEditable) return 'textbox';
    return '';
  }

  function nameOf(el: Element): string {
    const aria = el.getAttribute('aria-label');
    if (aria) return aria.trim().slice(0, 100);
    const input = el as HTMLInputElement;
    if (input.labels?.length) return Array.from(input.labels).map(l => l.innerText).join(' ').trim().slice(0, 100);
    if (el.tagName === 'INPUT' && ['button', 'submit'].includes(input.type)) return input.value;
    if (input.placeholder) return input.placeholder;
    const text = (el as HTMLElement).innerText?.trim();
    if (text) return text.replace(/\s+/g, ' ').slice(0, 100);
    return el.getAttribute('title') ?? el.getAttribute('alt') ?? '';
  }

  function selectorOf(el: Element): string {
    if (el.id && !/\d{3,}/.test(el.id)) return `#${CSS.escape(el.id)}`;
    const testid = el.getAttribute('data-testid');
    if (testid) return `[data-testid="${CSS.escape(testid)}"]`;
    const name = el.getAttribute('name');
    if (name) return `${el.tagName.toLowerCase()}[name="${CSS.escape(name)}"]`;
    const parts: string[] = [];
    let node: Element | null = el;
    for (let i = 0; node && node !== document.body && i < 5; i++) {
      let part = node.tagName.toLowerCase();
      const parent: Element | null = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter(c => c.tagName === node!.tagName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  }

  function target(el: Element) {
    return {
      role: roleOf(el), name: nameOf(el), selector: selectorOf(el), id: el.id || undefined,
      testid: el.getAttribute('data-testid') ?? undefined, fieldName: el.getAttribute('name') ?? undefined, tag: el.tagName.toLowerCase(),
    };
  }

  function send(step: Record<string, unknown>): void {
    if (!active)
      return;
    chrome.runtime.sendMessage({ type: 'aic-record', step: { ...step, pageUrl: location.href, time: Date.now() } }).catch(() => {});
  }

  const clickable = 'a[href],button,input,select,textarea,summary,label,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[onclick],[tabindex]';

  document.addEventListener('click', event => {
    if (!event.isTrusted)
      return;
    const raw = event.composedPath()[0] as Element;
    if (!(raw instanceof Element) || pill.contains(raw))
      return;
    const el = raw.closest(clickable) ?? raw;
    if (el.tagName === 'INPUT' && ['text', 'search', 'email', 'password', 'number', 'tel', 'url'].includes((el as HTMLInputElement).type))
      return;
    if (el.tagName === 'SELECT' || el.tagName === 'TEXTAREA')
      return;
    // A click on a label also clicks its control; record the control's click only.
    if (el.tagName === 'LABEL' && (el as HTMLLabelElement).control)
      return;
    if (el.tagName === 'INPUT' && ['checkbox', 'radio'].includes((el as HTMLInputElement).type)) {
      send({ kind: 'check', target: target(el), value: (el as HTMLInputElement).checked });
      return;
    }
    send({ kind: 'click', target: target(el) });
  }, true);

  const recordedValues = new WeakMap<Element, string>();
  /** Passwords, card numbers, security codes and one-time codes are never stored in a recording. */
  function isSecret(input: HTMLInputElement): boolean {
    if (input.type === 'password')
      return true;
    const auto = (input.getAttribute('autocomplete') ?? '').toLowerCase();
    if (/cc-|one-time-code|current-password|new-password/.test(auto))
      return true;
    const hint = `${input.name} ${input.id} ${input.getAttribute('aria-label') ?? ''} ${input.placeholder}`.toLowerCase();
    if (/card|cvc|cvv|csc|security code|iban|ssn|social security|otp|one.time|verification code|2fa|passcode|pin\b/.test(hint))
      return true;
    // A long run of digits looks like a card or account number.
    return /^[\d\s-]{12,}$/.test(input.value) && input.value.replace(/\D/g, '').length >= 12;
  }
  function recordField(el: Element): void {
    if (el.tagName === 'SELECT') {
      const s = el as HTMLSelectElement;
      send({ kind: 'select', target: target(el), value: s.selectedOptions[0]?.text ?? s.value, field: el.getAttribute('name') ?? undefined });
    } else if (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !['checkbox', 'radio', 'file', 'button', 'submit'].includes((el as HTMLInputElement).type))) {
      const input = el as HTMLInputElement;
      // Enter records the field first; the change event that follows on blur would repeat it.
      if (recordedValues.get(el) === input.value)
        return;
      recordedValues.set(el, input.value);
      send({ kind: 'fill', target: target(el), value: isSecret(input) ? '' : input.value, field: el.getAttribute('name') ?? el.id ?? undefined });
    }
  }

  document.addEventListener('change', event => {
    if (!event.isTrusted)
      return;
    const el = event.composedPath()[0] as Element;
    if (el instanceof Element)
      recordField(el);
  }, true);

  document.addEventListener('keydown', event => {
    if (!event.isTrusted)
      return;
    if (event.key !== 'Enter' && event.key !== 'Escape')
      return;
    const el = event.composedPath()[0] as Element;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
      recordField(el);
    send({ kind: 'key', key: event.key, target: el instanceof Element ? target(el) : undefined });
  }, true);

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== 'aic-recorder')
      return false;
    if (message.op === 'start') {
      active = true;
      label.textContent = `Recording${message.steps ? ` · ${message.steps} steps` : ''}`;
      if (!pill.isConnected)
        document.documentElement.appendChild(pill);
    } else if (message.op === 'count') {
      label.textContent = `Recording · ${message.steps} steps`;
    } else if (message.op === 'stop') {
      active = false;
      pill.remove();
    }
    sendResponse(true);
    return false;
  });
})();
