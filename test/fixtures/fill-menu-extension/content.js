// Like a password manager's inline menu: on focus, add a host element whose closed shadow root
// holds a frame of this extension's own page.
document.addEventListener('focusin', event => {
  if (!(event.target instanceof HTMLInputElement) || document.querySelector('fill-menu-host'))
    return;
  const host = document.createElement('fill-menu-host');
  const shadow = host.attachShadow({ mode: 'closed' });
  const frame = document.createElement('iframe');
  frame.src = chrome.runtime.getURL('menu.html');
  frame.style.cssText = 'position:fixed;right:0;bottom:0;width:200px;height:80px;border:0';
  shadow.append(frame);
  document.documentElement.append(host);
}, true);
