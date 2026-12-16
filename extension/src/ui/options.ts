import { CATEGORIES } from '../background/blocklist';
import { DEFAULT_SETTINGS, type Settings } from '../background/settings';

const COLORS: Record<string, string> = {
  grey: '#9aa0a6', blue: '#4c8bf5', red: '#ea4335', yellow: '#f9ab00', green: '#34a853',
  pink: '#f06292', purple: '#a142f4', cyan: '#24c1e0', orange: '#fa903e',
};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const send = (message: Record<string, unknown>): Promise<any> => chrome.runtime.sendMessage(message);

function h(tag: string, attrs: Record<string, string> = {}, ...children: Array<Node | string>): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs))
    e.setAttribute(k, v);
  e.append(...children);
  return e;
}

async function loadSettings(): Promise<Settings> {
  const { settings } = await chrome.storage.local.get('settings') as { settings?: Partial<Settings> };
  return {
    ...DEFAULT_SETTINGS, ...settings,
    screenshot: { ...DEFAULT_SETTINGS.screenshot, ...settings?.screenshot },
    blockedCategories: { ...DEFAULT_SETTINGS.blockedCategories, ...settings?.blockedCategories },
  };
}

function radio(name: string, value: string): void {
  const input = document.querySelector(`input[name=${name}][value="${value}"]`) as HTMLInputElement | null;
  if (input)
    input.checked = true;
}

function radioValue(name: string): string {
  return (document.querySelector(`input[name=${name}]:checked`) as HTMLInputElement | null)?.value ?? '';
}

// ── navigation ──

document.querySelectorAll<HTMLButtonElement>('#nav button').forEach(button => {
  button.addEventListener('click', () => show(button.dataset.view!));
});

function show(view: string): void {
  document.querySelectorAll<HTMLButtonElement>('#nav button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  document.querySelectorAll<HTMLElement>('section[id^=view-]').forEach(s => { s.hidden = s.id !== `view-${view}`; });
  location.hash = view;
  if (view === 'workflows')
    void renderWorkflows();
  if (view === 'tasks')
    void renderTasks();
  if (view === 'activity')
    void renderActivity();
}

// ── sessions ──

async function renderStatus(): Promise<void> {
  const status = await send({ type: 'aic-status' });
  const conn = $('conn');
  conn.textContent = status.connected ? `● connected (host pid ${status.host?.pid ?? '?'})` : `● not connected: ${status.lastError || 'native host not running'}`;
  conn.className = `small ${status.connected ? 'status-ok' : 'status-bad'}`;
  $('device').textContent = `deviceId ${status.browser.deviceId} · ${status.browser.platform} · extension ${status.browser.extensionVersion}`;
  const box = $('sessions');
  box.textContent = '';
  if (!status.sessions.length)
    box.append(h('p', { class: 'muted' }, 'No agent sessions right now. Sessions appear when an agent connects.'));
  for (const s of status.sessions) {
    const dot = h('span', { class: 'dot' });
    dot.style.background = COLORS[s.color] ?? '#999';
    const stopBtn = h('button', {}, s.stopped ? 'Resume' : 'Stop');
    stopBtn.addEventListener('click', async () => {
      await send({ type: s.stopped ? 'aic-resume' : 'aic-stop', sessionId: s.id });
      void renderStatus();
    });
    const endBtn = h('button', {}, 'End session');
    endBtn.addEventListener('click', async () => {
      await send({ type: 'aic-end-session', sessionId: s.id });
      void renderStatus();
    });
    const tabs = h('ul', { class: 'tabs' }, ...s.tabs.map((t: any) => h('li', {}, `${t.title || '(no title)'} — ${t.url}`)));
    box.append(h('div', { class: 'card' },
      h('div', { class: 'row spread' },
        h('div', { class: 'row' }, dot, h('strong', {}, s.title), h('span', { class: 'muted small' }, `${s.agent ? s.agent + ' · ' : ''}${s.clients ? 'connected' : 'not connected'}${s.persistent ? ' · CLI session' : ''}${s.stopped ? ` · stopped (${s.stopped})` : ''}`)),
        h('div', { class: 'row' }, stopBtn, endBtn)),
      tabs));
  }
}

$('stop-all').addEventListener('click', async () => { await send({ type: 'aic-stop' }); void renderStatus(); });
$('resume-all').addEventListener('click', async () => { await send({ type: 'aic-resume' }); void renderStatus(); });

// ── safety ──

async function renderSafety(): Promise<void> {
  const s = await loadSettings();
  radio('sitePolicy', s.sitePolicy);
  radio('riskyActions', s.riskyActions);
  ($('allowJavascript') as HTMLInputElement).checked = s.allowJavascript;
  ($('indicator') as HTMLInputElement).checked = s.indicator;
  ($('confirmTimeout') as HTMLInputElement).value = String(s.confirmTimeout);
  ($('rules') as HTMLTextAreaElement).value = [...s.siteRules.map(r => `${r.action} ${r.pattern}`), ...s.customBlocked.map(p => `block ${p}`)].join('\n');
  const box = $('categories');
  box.textContent = '';
  for (const [id, c] of Object.entries(CATEGORIES)) {
    const input = h('input', { type: 'checkbox', 'data-category': id }) as HTMLInputElement;
    input.checked = !!s.blockedCategories[id];
    box.append(h('label', {}, input, h('span', {}, h('strong', {}, c.label), ' ', h('span', { class: 'muted small' }, `${c.description} (${c.domains.length} sites)`))));
  }
}

$('save-safety').addEventListener('click', async () => {
  const blockedCategories: Record<string, boolean> = {};
  document.querySelectorAll<HTMLInputElement>('input[data-category]').forEach(i => { blockedCategories[i.dataset.category!] = i.checked; });
  const siteRules: Settings['siteRules'] = [];
  const bad: string[] = [];
  for (const raw of ($('rules') as HTMLTextAreaElement).value.split('\n')) {
    const line = raw.trim();
    if (!line)
      continue;
    const m = /^(allow|ask|block)\s+(\S+)$/i.exec(line);
    if (!m) {
      bad.push(line);
      continue;
    }
    siteRules.push({ action: m[1].toLowerCase() as 'allow' | 'ask' | 'block', pattern: m[2] });
  }
  if (bad.length) {
    $('safety-saved').textContent = `Not saved. These lines are not rules: ${bad.join(', ')}`;
    return;
  }
  await send({
    type: 'aic-settings-save',
    settings: {
      sitePolicy: radioValue('sitePolicy') as Settings['sitePolicy'],
      riskyActions: radioValue('riskyActions') as Settings['riskyActions'],
      allowJavascript: ($('allowJavascript') as HTMLInputElement).checked,
      indicator: ($('indicator') as HTMLInputElement).checked,
      confirmTimeout: Number(($('confirmTimeout') as HTMLInputElement).value) || 120,
      blockedCategories,
      siteRules,
      customBlocked: [],
    },
  });
  $('safety-saved').textContent = 'Saved.';
  setTimeout(() => { $('safety-saved').textContent = ''; }, 2000);
});

// ── setup ──

async function renderSetup(): Promise<void> {
  const s = await loadSettings();
  ($('browserName') as HTMLInputElement).value = s.browserName;
  radio('placement', s.placement);
  ($('focusNewWindows') as HTMLInputElement).checked = s.focusNewWindows;
  ($('closeTabsOnSessionEnd') as HTMLInputElement).checked = s.closeTabsOnSessionEnd;
  ($('maxLongEdge') as HTMLInputElement).value = String(s.screenshot.maxLongEdge);
  ($('maxPixels') as HTMLInputElement).value = String(s.screenshot.maxPixels);
  ($('format') as HTMLSelectElement).value = s.screenshot.format;
}

$('save-setup').addEventListener('click', async () => {
  const s = await loadSettings();
  await send({
    type: 'aic-settings-save',
    settings: {
      browserName: ($('browserName') as HTMLInputElement).value.trim(),
      placement: radioValue('placement') as Settings['placement'],
      focusNewWindows: ($('focusNewWindows') as HTMLInputElement).checked,
      closeTabsOnSessionEnd: ($('closeTabsOnSessionEnd') as HTMLInputElement).checked,
      screenshot: {
        ...s.screenshot,
        maxLongEdge: Number(($('maxLongEdge') as HTMLInputElement).value) || 1568,
        maxPixels: Number(($('maxPixels') as HTMLInputElement).value) || 1_150_000,
        format: ($('format') as HTMLSelectElement).value as 'jpeg' | 'png',
      },
    },
  });
  $('setup-saved').textContent = 'Saved.';
  setTimeout(() => { $('setup-saved').textContent = ''; }, 2000);
});

// ── workflows ──

async function renderWorkflows(): Promise<void> {
  const { workflows } = await send({ type: 'aic-workflows' });
  const box = $('workflows');
  box.textContent = '';
  if (!workflows.length)
    box.append(h('p', { class: 'muted' }, 'No workflows yet.'));
  for (const w of workflows) {
    const name = h('input', { type: 'text', value: w.name, style: 'flex: 1' }) as HTMLInputElement;
    const description = h('input', { type: 'text', value: w.description ?? '', placeholder: 'Short description for agents', style: 'flex: 1' }) as HTMLInputElement;
    const prompt = h('textarea', { placeholder: 'Optional instructions for the agent (makes this a saved prompt / shortcut)' }) as HTMLTextAreaElement;
    prompt.value = w.prompt ?? '';
    const save = h('button', { class: 'primary' }, 'Save');
    save.addEventListener('click', async () => {
      await send({ type: 'aic-workflow-save', workflow: { ...w, name: name.value.trim() || w.name, description: description.value.trim(), prompt: prompt.value.trim() || undefined } });
      void renderWorkflows();
    });
    const del = h('button', { class: 'danger' }, 'Delete');
    del.addEventListener('click', async () => {
      await send({ type: 'aic-workflow-delete', id: w.id });
      void renderWorkflows();
    });
    const steps = h('ol', { class: 'small muted' }, ...w.steps.map((s: any) => h('li', {}, stepText(s))));
    box.append(h('div', { class: 'card' },
      h('div', { class: 'row' }, name, h('code', {}, w.id)),
      h('div', { class: 'row', style: 'margin-top: 6px' }, description),
      prompt, steps,
      h('div', { class: 'row' }, save, del)));
  }
}

function stepText(s: any): string {
  const t = s.target ? `${s.target.role || s.target.tag} "${s.target.name}"` : '';
  switch (s.kind) {
    case 'navigate': return `Go to ${s.url}`;
    case 'click': return `Click ${t}`;
    case 'fill': return `Type ${JSON.stringify(s.value)} into ${t}`;
    case 'select': return `Choose ${JSON.stringify(s.value)} in ${t}`;
    case 'check': return `${s.value ? 'Check' : 'Uncheck'} ${t}`;
    case 'key': return `Press ${s.key}`;
    default: return s.kind;
  }
}

$('new-prompt').addEventListener('click', async () => {
  await send({ type: 'aic-workflow-save', workflow: { id: `wf_${Math.random().toString(36).slice(2, 10)}`, name: 'New saved prompt', description: '', prompt: 'Describe what the agent should do.', steps: [], createdAt: Date.now(), updatedAt: Date.now() } });
  void renderWorkflows();
});

// ── tasks ──

function syncTaskInputs(): void {
  const type = ($('t-type') as HTMLSelectElement).value;
  $('t-day').hidden = type !== 'weekly';
  $('t-time').hidden = type !== 'daily' && type !== 'weekly';
  $('t-minutes').hidden = type !== 'interval';
  $('t-at').hidden = type !== 'once';
}
$('t-type').addEventListener('change', syncTaskInputs);
syncTaskInputs();

$('t-save').addEventListener('click', async () => {
  const type = ($('t-type') as HTMLSelectElement).value;
  const time = ($('t-time') as HTMLInputElement).value || '09:00';
  const schedule = type === 'daily' ? { type, time }
    : type === 'weekly' ? { type, time, day: Number(($('t-day') as HTMLSelectElement).value) }
    : type === 'interval' ? { type, minutes: Number(($('t-minutes') as HTMLInputElement).value) || 60 }
    : type === 'manual' ? { type }
    : { type, at: new Date(($('t-at') as HTMLInputElement).value).toISOString() };
  const name = ($('t-name') as HTMLInputElement).value.trim();
  const agent = ($('t-agent') as HTMLInputElement).value.trim();
  const prompt = ($('t-prompt') as HTMLTextAreaElement).value.trim();
  if (!name || !agent || !prompt)
    return;
  await send({ type: 'aic-task-save', task: { name, agent, prompt, schedule } });
  ($('t-name') as HTMLInputElement).value = '';
  ($('t-prompt') as HTMLTextAreaElement).value = '';
  void renderTasks();
});

async function renderTasks(): Promise<void> {
  const { tasks } = await send({ type: 'aic-tasks' });
  const box = $('tasks');
  box.textContent = '';
  for (const t of tasks) {
    const run = h('button', {}, 'Run now');
    run.addEventListener('click', async () => { await send({ type: 'aic-task-run', id: t.id }); setTimeout(() => void renderTasks(), 800); });
    const toggle = h('button', {}, t.enabled ? 'Pause' : 'Enable');
    toggle.addEventListener('click', async () => { await send({ type: 'aic-task-save', task: { ...t, enabled: !t.enabled } }); void renderTasks(); });
    const del = h('button', { class: 'danger' }, 'Delete');
    del.addEventListener('click', async () => { await send({ type: 'aic-task-delete', id: t.id }); void renderTasks(); });
    const when = t.schedule.type === 'daily' ? `every day at ${t.schedule.time}` : t.schedule.type === 'weekly' ? `every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][t.schedule.day]} at ${t.schedule.time}` : t.schedule.type === 'interval' ? `every ${t.schedule.minutes} min` : t.schedule.type === 'manual' ? 'shortcut (runs when you start it)' : `once at ${new Date(t.schedule.at).toLocaleString()}`;
    box.append(h('div', { class: 'card' },
      h('div', { class: 'row spread' }, h('strong', {}, t.name), h('div', { class: 'row' }, run, toggle, del)),
      h('p', { class: 'small muted' }, `${t.agent} · ${when}${t.enabled && t.nextRun ? ` · next ${new Date(t.nextRun).toLocaleString()}` : t.enabled ? '' : ' · paused'}`),
      h('p', { class: 'small' }, t.prompt),
      t.lastRun ? h('p', { class: 'small muted' }, `Last run ${new Date(t.lastRun).toLocaleString()}: ${t.lastResult ?? ''}`) : ''));
  }
}

// ── activity ──

async function renderActivity(): Promise<void> {
  const { entries } = await send({ type: 'aic-activity' });
  const box = $('activity');
  box.textContent = '';
  if (!entries.length)
    box.append(h('div', { class: 'muted' }, 'Nothing yet.'));
  for (const e of [...entries].reverse())
    box.append(activityLine(e));
}

function activityLine(e: any): HTMLElement {
  const dot = h('span', { class: 'dot', style: `background: ${COLORS[e.color] ?? '#999'}; width: 8px; height: 8px; margin-right: 6px` });
  return h('div', { class: e.ok ? '' : 'err' }, dot, `${new Date(e.time).toLocaleTimeString()} ${e.session}: ${e.summary} (${e.ms} ms)${e.ok ? '' : ' — failed'}`);
}

chrome.runtime.onMessage.addListener(message => {
  if (message?.type === 'aic-activity-entry' && message.entry && !$('view-activity').hidden)
    $('activity').prepend(activityLine(message.entry));
});

// ── start ──

void renderStatus();
void renderSafety();
void renderSetup();
setInterval(() => { if (!$('view-status').hidden) void renderStatus(); }, 3000);
show(location.hash.slice(1) || 'status');
