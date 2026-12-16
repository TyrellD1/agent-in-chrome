// The "agent is working" overlay: a soft glow around the page, a cursor that moves to where the
// agent acts, and a pill with a Stop button. Lives in a closed shadow root and ignores the mouse
// except for the pill.

(() => {
  const g = globalThis as any;
  if (g.__aicIndicator)
    return;
  g.__aicIndicator = true;

  const host = document.createElement('div');
  host.setAttribute('data-aic-indicator', '');
  host.style.cssText = 'all: initial; position: fixed; inset: 0; pointer-events: none; z-index: 2147483647; display: none;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      .glow { position: fixed; inset: 0; pointer-events: none; border-radius: 0; box-shadow: inset 0 0 0 2px var(--c), inset 0 0 28px 4px color-mix(in srgb, var(--c) 55%, transparent); opacity: 0; transition: opacity .35s ease; animation: pulse 2.4s ease-in-out infinite; }
      .on .glow { opacity: 1; }
      .stopped .glow { animation: none; box-shadow: inset 0 0 0 2px #9aa0a6; }
      @keyframes pulse { 50% { box-shadow: inset 0 0 0 2px var(--c), inset 0 0 40px 8px color-mix(in srgb, var(--c) 35%, transparent); } }
      .pill { position: fixed; left: 50%; bottom: 14px; transform: translate(-50%, 20px); display: flex; align-items: center; gap: 10px; padding: 7px 8px 7px 14px; border-radius: 999px; background: rgba(24, 24, 27, .92); color: #fafafa; font: 500 13px/1.2 system-ui, -apple-system, "Segoe UI", sans-serif; box-shadow: 0 6px 24px rgba(0,0,0,.28); opacity: 0; transition: opacity .3s ease, transform .3s ease; pointer-events: auto; white-space: nowrap; }
      .on .pill, .stopped .pill { opacity: 1; transform: translate(-50%, 0); }
      .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--c); box-shadow: 0 0 0 3px color-mix(in srgb, var(--c) 30%, transparent); animation: blink 1.2s ease-in-out infinite; }
      .stopped .dot { animation: none; background: #9aa0a6; box-shadow: none; }
      @keyframes blink { 50% { opacity: .35; } }
      button { all: unset; cursor: pointer; padding: 4px 10px; border-radius: 999px; background: rgba(255,255,255,.12); color: #fff; font: 600 12px/1.2 system-ui, sans-serif; }
      button:hover { background: rgba(255,255,255,.22); }
      .cursor { position: fixed; left: 0; top: 0; width: 22px; height: 22px; pointer-events: none; transform: translate(-100px, -100px); transition: transform .28s cubic-bezier(.3,.7,.2,1), opacity .3s; opacity: 0; filter: drop-shadow(0 1px 2px rgba(0,0,0,.4)); }
      .on .cursor.seen { opacity: 1; }
      .ripple { position: fixed; width: 28px; height: 28px; margin: -14px 0 0 -14px; border-radius: 50%; border: 2px solid var(--c); pointer-events: none; animation: ripple .5s ease-out forwards; }
      @keyframes ripple { from { transform: scale(.4); opacity: 1; } to { transform: scale(1.6); opacity: 0; } }
      @media (prefers-reduced-motion: reduce) { .glow, .dot { animation: none; } .cursor { transition: none; } }
    </style>
    <div class="wrap">
      <div class="glow"></div>
      <svg class="cursor" viewBox="0 0 24 24"><path d="M4 2.5l15 8.6-6.6 1.5 3.8 7.2-2.6 1.4-3.8-7.2L5 18.6z" fill="var(--c)" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>
      <div class="pill"><span class="dot"></span><span class="label"></span><button class="action"></button></div>
    </div>`;
  const wrap = root.querySelector('.wrap') as HTMLElement;
  const label = root.querySelector('.label') as HTMLElement;
  const button = root.querySelector('.action') as HTMLButtonElement;
  const cursor = root.querySelector('.cursor') as SVGElement;
  let sessionId = '';
  let state = 'idle';
  let hiddenForCapture = false;

  const attach = () => {
    if (!host.isConnected)
      (document.documentElement ?? document.body)?.appendChild(host);
  };

  button.addEventListener('click', event => {
    event.stopPropagation();
    // Only a real click by the user; a page script must not be able to resume a stopped agent.
    if (!event.isTrusted)
      return;
    if (state === 'stopped')
      chrome.runtime.sendMessage({ type: 'aic-resume', sessionId }).catch(() => {});
    else
      chrome.runtime.sendMessage({ type: 'aic-stop', sessionId }).catch(() => {});
  });

  function render(next: string, name?: string, color?: string): void {
    state = next;
    if (color)
      wrap.style.setProperty('--c', color);
    wrap.classList.toggle('on', next === 'working');
    wrap.classList.toggle('stopped', next === 'stopped');
    if (name !== undefined) {
      label.textContent = next === 'stopped' ? `${name} is stopped` : `${name} is working`;
    }
    button.textContent = next === 'stopped' ? 'Resume' : 'Stop';
    host.style.display = next === 'idle' || hiddenForCapture ? 'none' : 'block';
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== 'aic-indicator')
      return false;
    switch (message.op) {
      case 'ping':
        break;
      case 'show':
        attach();
        sessionId = message.sessionId ?? sessionId;
        render(message.state ?? 'working', message.name, message.color);
        break;
      case 'idle':
        render('idle');
        break;
      case 'cursor': {
        attach();
        cursor.classList.add('seen');
        cursor.style.transform = `translate(${message.x - 4}px, ${message.y - 2}px)`;
        if (message.kind === 'click') {
          const ripple = document.createElement('div');
          ripple.className = 'ripple';
          ripple.style.left = `${message.x}px`;
          ripple.style.top = `${message.y}px`;
          wrap.appendChild(ripple);
          setTimeout(() => ripple.remove(), 600);
        }
        break;
      }
      case 'hide-for-capture':
        hiddenForCapture = true;
        host.style.display = 'none';
        // Wait for a frame so the screenshot does not include the overlay.
        requestAnimationFrame(() => setTimeout(() => sendResponse(true), 0));
        return true;
      case 'restore':
        hiddenForCapture = false;
        host.style.display = state === 'idle' ? 'none' : 'block';
        break;
      case 'remove':
        host.remove();
        g.__aicIndicator = false;
        break;
    }
    sendResponse(true);
    return false;
  });
})();
