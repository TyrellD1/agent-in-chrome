const COLORS: Record<string, string> = {
  grey: '#9aa0a6', blue: '#4c8bf5', red: '#ea4335', yellow: '#f9ab00', green: '#34a853',
  pink: '#f06292', purple: '#a142f4', cyan: '#24c1e0', orange: '#fa903e',
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function send(message: Record<string, unknown>): Promise<any> {
  return await chrome.runtime.sendMessage(message);
}

function el(tag: string, attrs: Record<string, string> = {}, text = ''): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs))
    e.setAttribute(k, v);
  if (text)
    e.textContent = text;
  return e;
}

async function refresh(): Promise<void> {
  const status = await send({ type: 'aic-status' });
  const conn = $('conn');
  conn.textContent = status.connected ? '● connected' : '● not connected';
  conn.className = `small ${status.connected ? 'status-ok' : 'status-bad'}`;
  conn.title = status.connected ? `Native host pid ${status.host?.pid}` : (status.lastError || 'The native host is not running. Run `aic doctor`.');
  const box = $('sessions');
  box.textContent = '';
  if (!status.sessions.length)
    box.append(el('p', { class: 'muted' }, 'No agent sessions right now.'));
  for (const s of status.sessions) {
    const card = el('div', { class: 'card' });
    const head = el('div', { class: 'sess' });
    const dot = el('span', { class: 'dot' });
    dot.style.background = COLORS[s.color] ?? '#999';
    head.append(dot, el('strong', {}, s.title), el('span', { class: 'muted small' }, `${s.tabs.length} tab(s)${s.stopped ? ' · stopped' : s.clients ? ' · connected' : ''}`));
    card.append(head);
    box.append(card);
  }
  const { tasks } = await send({ type: 'aic-tasks' });
  const shortcuts = (tasks as any[]).filter(t => t.schedule.type === 'manual');
  $('shortcuts-box').hidden = !shortcuts.length;
  const list = $('shortcuts');
  list.textContent = '';
  for (const t of shortcuts) {
    const run = el('button', {}, 'Run');
    run.addEventListener('click', async () => {
      run.textContent = 'Starting…';
      await send({ type: 'aic-task-run', id: t.id });
      setTimeout(() => void refresh(), 1000);
    });
    const row = el('div', { class: 'card sess' });
    row.style.justifyContent = 'space-between';
    const label = el('div');
    label.append(el('strong', {}, t.name), el('div', { class: 'muted small' }, `${t.agent}${t.lastResult ? ' · ' + String(t.lastResult).slice(0, 60) : ''}`));
    row.append(label, run);
    list.append(row);
  }
  const record = $('record') as HTMLButtonElement;
  record.textContent = status.recording ? `Stop (${status.recording.steps} steps)` : 'Record';
}

$('stop').addEventListener('click', async () => {
  await send({ type: 'aic-stop' });
  await refresh();
});
$('resume').addEventListener('click', async () => {
  await send({ type: 'aic-resume' });
  await refresh();
});
$('record').addEventListener('click', async () => {
  const status = await send({ type: 'aic-status' });
  if (status.recording) {
    await send({ type: 'aic-record-stop' });
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== undefined)
      await send({ type: 'aic-record-start', tabId: tab.id, name: ($('wfname') as HTMLInputElement).value.trim() });
    window.close();
  }
  await refresh();
});
$('settings').addEventListener('click', event => {
  event.preventDefault();
  void chrome.runtime.openOptionsPage();
});

void refresh();
