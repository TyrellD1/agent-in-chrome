// The toolbar popup: sessions with Stop, shortcuts to run, and recording a workflow.

import { $, h, hydrateIcons, icon, plural, send, TAB_GROUP_COLORS, themeControl, toast } from './kit';

async function refresh(): Promise<void> {
  const status = await send({ type: 'aic-status' });
  const conn = $('conn');
  conn.className = `conn spacer ${status.connected ? 'ok' : 'bad'}`;
  conn.lastElementChild!.textContent = status.connected ? 'Connected' : 'Not connected';
  conn.title = status.connected ? `Native host pid ${status.host?.pid}` : (status.lastError || 'The native host is not running. Run aic doctor.');

  const sessions: any[] = status.sessions;
  $('session-count').textContent = sessions.length ? String(sessions.length) : '';
  $('resume').hidden = !sessions.some(s => s.stopped);
  const box = $('sessions');
  box.textContent = '';
  if (!sessions.length)
    box.append(h('p', { class: 'none' }, status.connected ? 'No agents are working right now.' : 'Agents cannot connect: the native host is not running. Run aic doctor in a terminal.'));
  for (const s of sessions) {
    const dot = h('span', { class: 'group-dot' });
    dot.style.background = TAB_GROUP_COLORS[s.color] ?? '#9aa0a6';
    const state = s.stopped ? 'Stopped' : s.clients ? 'Connected' : 'Not connected';
    const toggle = h('button', {
      class: `btn sm icon-only ${s.stopped ? '' : 'ghost danger'}`, type: 'button',
      'aria-label': s.stopped ? `Resume ${s.title}` : `Stop ${s.title}`, title: s.stopped ? 'Resume' : 'Stop',
      onclick: async () => { await send({ type: s.stopped ? 'aic-resume' : 'aic-stop', sessionId: s.id }); await refresh(); },
    }, icon(s.stopped ? 'play' : 'circleStop', 'sm'));
    box.append(h('div', { class: 'sess' }, dot,
      h('div', { class: 'grow' }, h('div', { class: 'sess-title truncate' }, s.title), h('div', { class: 'sess-meta' }, `${state} · ${plural(s.tabs.length, 'tab')}`)),
      s.stopped ? h('span', { class: 'pill red' }, 'Stopped') : null, toggle));
  }

  const { tasks } = await send({ type: 'aic-tasks' });
  const shortcuts = (tasks as any[]).filter(t => t.schedule.type === 'manual');
  $('shortcuts-box').hidden = !shortcuts.length;
  const list = $('shortcuts');
  list.textContent = '';
  for (const t of shortcuts) {
    const run = h('button', { class: 'btn sm', type: 'button', onclick: async () => {
      run.textContent = 'Starting…';
      run.setAttribute('disabled', '');
      await send({ type: 'aic-task-run', id: t.id });
      setTimeout(() => void refresh(), 1000);
    } }, icon('play', 'xs'), 'Run');
    list.append(h('div', { class: 'shortcut' },
      h('div', { class: 'grow' }, h('div', { class: 'strong truncate' }, t.name), h('div', { class: 'sess-meta truncate' }, `${t.agent}${t.lastResult ? ` · ${String(t.lastResult).slice(0, 60)}` : ''}`)),
      run));
  }
  const recording = status.recording;
  $('record-label').textContent = recording ? `Stop · ${plural(recording.steps, 'step')}` : 'Record';
  $('record').classList.toggle('recording', !!recording);
  $('wfname').hidden = !!recording;
}

$('stop').addEventListener('click', async () => {
  await send({ type: 'aic-stop' });
  toast('Every agent is stopped');
  await refresh();
});
$('resume').addEventListener('click', async () => {
  await send({ type: 'aic-resume' });
  await refresh();
});
$('record-form').addEventListener('submit', async event => {
  event.preventDefault();
  const status = await send({ type: 'aic-status' });
  if (status.recording) {
    await send({ type: 'aic-record-stop' });
  } else {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id !== undefined)
      await send({ type: 'aic-record-start', tabId: tab.id, name: $<HTMLInputElement>('wfname').value.trim() });
    window.close();
  }
  await refresh();
});
$('settings').addEventListener('click', () => void chrome.runtime.openOptionsPage());

hydrateIcons();
$('theme').append(themeControl());
void refresh();
