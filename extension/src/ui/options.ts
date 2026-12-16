// The settings page: sessions, safety, workflows, scheduled tasks, activity and setup.
// Settings save as soon as they change (toggles and choices at once, text fields when you leave them),
// and each save says so in a toast, with Undo for safety changes.

import { CATEGORIES, normalizeSitePattern, matchesDomain, siteRuleFor } from '../background/blocklist';
import { categorySiteBlocked, normalizeSettings, type SiteAction, type Settings } from '../background/settings';
import type { IconName } from './icons';
import { $, copyText, h, hostOf, hydrateIcons, icon, plural, send, TAB_GROUP_COLORS, themeControl, toast } from './kit';

let settings: Settings = normalizeSettings(undefined);

const CATEGORY_ICONS: Record<string, IconName> = { financial: 'landmark', gambling: 'dices', adult: 'eyeOff', piracy: 'skull' };
const ACTION_LABELS: Record<SiteAction, string> = { block: 'Block', ask: 'Ask me', allow: 'Allow' };

// ── saving ──

async function loadSettings(): Promise<void> {
  const { settings: stored } = await chrome.storage.local.get('settings') as { settings?: Record<string, unknown> };
  settings = normalizeSettings(stored);
}

type Patch = Partial<Settings> | ((current: Settings) => Partial<Settings>);
let saveQueue: Promise<unknown> = Promise.resolve();

/**
 * Saves a change. Saves run one after another, and a change given as a function is computed from the
 * settings as they are when its turn comes, so two quick clicks never undo each other.
 * With undo, the toast offers to put the previous values back.
 */
function save(change: Patch, message = 'Saved', opts: { undo?: boolean } = {}): Promise<boolean> {
  const next = saveQueue.then(() => saveNow(typeof change === 'function' ? change(settings) : change, message, opts));
  saveQueue = next.catch(() => {});
  return next;
}

async function saveNow(patch: Partial<Settings>, message: string, opts: { undo?: boolean }): Promise<boolean> {
  const before = settings;
  const reply = await send({ type: 'aic-settings-save', settings: patch }).catch(error => ({ error: String(error?.message ?? error) }));
  if (!reply?.settings) {
    toast(`Not saved: ${reply?.error ?? 'the extension did not answer'}`, { error: true });
    renderSettings();
    return false;
  }
  settings = reply.settings;
  renderSettings();
  const inverse = Object.fromEntries(Object.keys(patch).map(k => [k, before[k as keyof Settings]])) as Partial<Settings>;
  toast(message, opts.undo ? { action: ['Undo', () => void save(inverse, 'Change undone')] } : {});
  return true;
}

// Another page (or the "Always allow" answer in a browser question) can change settings too.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings)
    return;
  const next = normalizeSettings(changes.settings.newValue as Record<string, unknown> | undefined);
  if (JSON.stringify(next) === JSON.stringify(settings))
    return;
  settings = next;
  renderSettings();
});

/** Runs a redraw and puts keyboard focus back on the same control (marked with data-focus) if it was replaced. */
function keepFocus(draw: () => void): void {
  const focusKey = (document.activeElement as HTMLElement | null)?.dataset?.focus;
  draw();
  if (focusKey && (document.activeElement as HTMLElement | null)?.dataset?.focus !== focusKey)
    document.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focusKey)}"]`)?.focus();
}

/** Re-renders everything that shows settings. */
function renderSettings(): void {
  keepFocus(() => {
    renderSafety();
    renderSetup();
  });
}

function setRadio(name: string, value: string): void {
  document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`).forEach(i => { i.checked = i.value === value; });
}

function onRadio(name: string, fn: (value: string) => void): void {
  document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`).forEach(i => i.addEventListener('change', () => { if (i.checked) fn(i.value); }));
}

function setValue(id: string, value: string | number): void {
  const input = $<HTMLInputElement>(id);
  if (document.activeElement !== input)
    input.value = String(value);
}

/** A number field that saves when you leave it or press Enter, kept within its min and max. */
function numberSetting(id: string, read: () => number, write: (n: number, current: Settings) => Partial<Settings>, what: string): void {
  const input = $<HTMLInputElement>(id);
  input.addEventListener('change', () => {
    const min = Number(input.min), max = Number(input.max);
    const raw = Number(input.value);
    if (!input.value.trim() || !Number.isFinite(raw)) {
      input.value = String(read());
      toast(`${what} must be a number. Kept ${read().toLocaleString()}.`, { error: true });
      return;
    }
    const n = Math.round(Math.min(max, Math.max(min, raw)));
    input.value = String(n);
    if (n === read())
      return;
    void save(current => write(n, current), n !== raw ? `${what} set to ${n.toLocaleString()}, the ${n === max ? 'most' : 'least'} allowed` : `${what} saved`);
  });
  input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); });
}

// ── navigation ──

const VIEWS = ['status', 'safety', 'workflows', 'tasks', 'activity', 'setup'];

function show(view: string): void {
  if (!VIEWS.includes(view))
    view = 'status';
  document.querySelectorAll<HTMLAnchorElement>('#nav a').forEach(a => {
    if (a.dataset.view === view)
      a.setAttribute('aria-current', 'page');
    else
      a.removeAttribute('aria-current');
  });
  document.querySelectorAll<HTMLElement>('.view').forEach(s => { s.hidden = s.id !== `view-${view}`; });
  if (location.hash.slice(1) !== view)
    history.replaceState(null, '', `#${view}`);
  document.querySelector(`#nav a[data-view="${view}"]`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  if (view === 'status')
    void renderStatus();
  if (view === 'workflows')
    void renderWorkflows();
  if (view === 'tasks')
    void renderTasks();
  if (view === 'activity')
    void renderActivity();
}

window.addEventListener('hashchange', () => show(location.hash.slice(1)));
document.querySelectorAll<HTMLAnchorElement>('#nav a').forEach(a => a.addEventListener('click', event => {
  event.preventDefault();
  show(a.dataset.view!);
}));

// ── connection and sessions ──

let lastStatusKey = '';

async function renderStatus(): Promise<void> {
  const status = await send({ type: 'aic-status' }).catch(() => undefined);
  if (!status)
    return;
  const conn = $('conn');
  conn.className = `conn ${status.connected ? 'ok' : 'bad'}`;
  conn.title = status.connected ? `Connected to the native host (pid ${status.host?.pid ?? '?'})` : `Not connected: ${status.lastError || 'the native host is not running'}. Run aic doctor.`;
  conn.lastElementChild!.textContent = status.connected ? 'Connected' : 'Not connected';
  $('device').textContent = `${status.browser.deviceId} · ${status.browser.platform} · extension ${status.browser.extensionVersion}`;
  $('copy-device').dataset.id = status.browser.deviceId;
  $('version').textContent = `Version ${status.browser.extensionVersion}`;
  if (!$('browserName').getAttribute('placeholder') || document.activeElement !== $('browserName'))
    $('browserName').setAttribute('placeholder', status.browser.name || 'Chromium');

  const sessions: any[] = status.sessions;
  // Polling redraws only when something changed, so keyboard focus on a session's buttons stays put.
  const key = JSON.stringify([status.connected, sessions]);
  if (key === lastStatusKey)
    return;
  lastStatusKey = key;
  const navCount = $('nav-sessions');
  navCount.textContent = sessions.length ? String(sessions.length) : '';
  navCount.classList.toggle('live', sessions.some(s => s.clients && !s.stopped));
  $('sessions-count').textContent = sessions.length ? plural(sessions.length, 'session') : '';
  $<HTMLButtonElement>('resume-all').hidden = !sessions.some(s => s.stopped);

  const box = $('sessions');
  box.textContent = '';
  if (!sessions.length) {
    box.append(h('div', { class: 'panel' }, h('div', { class: 'empty' },
      h('div', { class: 'empty-icon' }, icon('bot', 'lg')),
      h('div', { class: 'empty-title' }, status.connected ? 'No agents are working right now' : 'Agents cannot connect yet'),
      h('p', {}, status.connected
        ? 'A session shows up here as soon as an agent connects. Each one gets its own tab group in this browser.'
        : 'The native host is not running, so agents cannot reach this browser. Run aic doctor in a terminal to see why.'),
      h('button', { class: 'btn', type: 'button', onclick: () => show('setup') }, icon('plug', 'sm'), 'Connect an agent'))));
    return;
  }
  for (const s of sessions) {
    const state = s.stopped ? h('span', { class: 'pill red' }, h('span', { class: 'pdot' }), 'Stopped')
      : s.clients ? h('span', { class: 'pill green' }, h('span', { class: 'pdot' }), 'Connected')
      : h('span', { class: 'pill' }, h('span', { class: 'pdot' }), 'Not connected');
    const meta = [s.agent, s.persistent ? 'CLI session' : null, plural(s.tabs.length, 'tab'), s.stopped && typeof s.stopped === 'string' ? s.stopped : null].filter(Boolean).join(' · ');
    const dot = h('span', { class: 'group-dot', title: `Tab group color: ${s.color}` });
    dot.style.background = TAB_GROUP_COLORS[s.color] ?? '#9aa0a6';
    const stop = h('button', { class: s.stopped ? 'btn sm' : 'btn sm danger', type: 'button', onclick: async () => {
      await send({ type: s.stopped ? 'aic-resume' : 'aic-stop', sessionId: s.id });
      toast(s.stopped ? `${s.title} resumed` : `${s.title} stopped`);
      lastStatusKey = '';
      void renderStatus();
    } }, icon(s.stopped ? 'play' : 'circleStop', 'xs'), s.stopped ? 'Resume' : 'Stop');
    const end = h('button', { class: 'btn sm ghost', type: 'button', title: 'End the session. Its tab group turns grey, or its tabs close if you chose that in Setup.', onclick: async () => {
      await send({ type: 'aic-end-session', sessionId: s.id });
      toast(`${s.title} ended`);
      void renderStatus();
    } }, 'End session');
    box.append(h('article', { class: 'panel session' },
      h('div', { class: 'session-head' }, dot,
        h('div', { class: 'grow', style: 'min-width: 160px' }, h('div', { class: 'row' }, h('span', { class: 'session-title truncate' }, s.title), state), h('div', { class: 'session-meta truncate' }, meta)),
        h('div', { class: 'row' }, end, stop)),
      s.tabs.length ? h('div', { class: 'session-tabs' }, ...s.tabs.map((t: any) => h('div', { class: 'tab-row', title: t.url },
        icon('globe', 'xs'), h('span', { class: 'tab-title truncate' }, t.title || 'Untitled'), h('span', { class: 'tab-host truncate' }, hostOf(t.url))))) : null));
  }
}

$('stop-all').addEventListener('click', async () => {
  await send({ type: 'aic-stop' });
  toast('Every agent is stopped, and new sessions are held until you resume');
  void renderStatus();
});
$('resume-all').addEventListener('click', async () => {
  await send({ type: 'aic-resume' });
  toast('Agents resumed');
  void renderStatus();
});

// ── safety ──

const openCategories = new Set<string>();
let siteQuery = '';

function renderSafety(): void {
  setRadio('sitePolicy', settings.sitePolicy);
  setRadio('riskyActions', settings.riskyActions);
  $<HTMLInputElement>('allowJavascript').checked = settings.allowJavascript;
  $<HTMLInputElement>('indicator').checked = settings.indicator;
  setValue('confirmTimeout', settings.confirmTimeout);
  renderCategories();
  renderRules();
}

onRadio('sitePolicy', v => void save({ sitePolicy: v as Settings['sitePolicy'] }, v === 'ask' ? 'Agents will ask before opening a new site' : 'Agents may open any site that is not blocked', { undo: true }));
onRadio('riskyActions', v => void save({ riskyActions: v as Settings['riskyActions'] }, {
  'agent-confirm': 'Risky actions wait for the agent to confirm',
  'browser-confirm': 'You will be asked in the browser before risky actions',
  off: 'Risky actions are no longer checked',
}[v] ?? 'Saved', { undo: true }));
$<HTMLInputElement>('allowJavascript').addEventListener('change', e => void save({ allowJavascript: (e.target as HTMLInputElement).checked }, (e.target as HTMLInputElement).checked ? 'Agents may run JavaScript' : 'JavaScript is off for agents', { undo: true }));
$<HTMLInputElement>('indicator').addEventListener('change', e => void save({ indicator: (e.target as HTMLInputElement).checked }, (e.target as HTMLInputElement).checked ? 'The indicator shows while agents work' : 'The indicator is hidden', { undo: true }));
numberSetting('confirmTimeout', () => settings.confirmTimeout, n => ({ confirmTimeout: n }), 'Time to answer');

/** What decides a category site: a site rule, or the category with its unblocked sites. */
function siteState(categoryId: string, domain: string): { blocked: boolean; rule?: { pattern: string; action: SiteAction } } {
  const rule = siteRuleFor(`https://${domain}/`, domain, settings.siteRules);
  if (rule)
    return { blocked: rule.action === 'block', rule };
  return { blocked: categorySiteBlocked(settings, categoryId, domain) };
}

function highlight(text: string, q: string): Node {
  const i = q ? text.toLowerCase().indexOf(q) : -1;
  if (i < 0)
    return document.createTextNode(text);
  const span = h('span', {}, text.slice(0, i), h('mark', {}, text.slice(i, i + q.length)), text.slice(i + q.length));
  return span;
}

function renderCategories(): void {
  const box = $('categories');
  const q = siteQuery.trim().toLowerCase();
  box.textContent = '';
  let total = 0, blocked = 0, shown = 0, matched = 0;
  for (const [id, cat] of Object.entries(CATEGORIES)) {
    const states = new Map(cat.domains.map(d => [d, siteState(id, d)]));
    const blockedCount = [...states.values()].filter(s => s.blocked).length;
    total += cat.domains.length;
    blocked += blockedCount;
    const labelHit = q && cat.label.toLowerCase().includes(q);
    const visible = (d: string) => !q || labelHit || d.includes(q);
    const hits = cat.domains.filter(visible);
    if (q && !hits.length)
      continue;
    shown++;
    matched += hits.length;
    const on = !!settings.blockedCategories[id];
    const open = q ? true : openCategories.has(id);
    const exceptions = settings.unblockedSites[id] ?? [];
    const bodyId = `cat-body-${id}`;

    const countText = blockedCount === cat.domains.length ? `All ${cat.domains.length} blocked` : blockedCount === 0 ? 'Not blocked' : `${blockedCount} of ${cat.domains.length} blocked`;
    const pill = h('span', { class: `pill ${blockedCount === cat.domains.length ? 'red' : blockedCount ? 'amber' : ''}` }, countText);
    const catchAll = h('input', {
      type: 'checkbox', role: 'switch', class: 'switch', checked: on, 'data-focus': `cat:${id}`,
      'aria-label': `Block every site in ${cat.label}`, title: on ? `Unblock every site in ${cat.label}` : `Block every site in ${cat.label}`,
      onchange: (e: Event) => void setCategory(id, (e.target as HTMLInputElement).checked),
    });
    const toggle = h('button', {
      class: 'cat-toggle', type: 'button', 'aria-expanded': String(open), 'aria-controls': bodyId, 'data-focus': `open:${id}`,
      onclick: () => {
        if (openCategories.has(id))
          openCategories.delete(id);
        else
          openCategories.add(id);
        keepFocus(renderCategories);
      },
    },
    icon('chevronRight', 'sm chev'),
    h('span', { class: 'cat-icon' }, icon(CATEGORY_ICONS[id] ?? 'ban', 'sm')),
    h('span', { class: 'grow' },
      h('span', { class: 'cat-title' }, highlight(cat.label, labelHit ? q : '')),
      h('span', { class: 'cat-desc' }, cat.description),
      h('span', { class: 'cat-count-sm' }, countText)));

    const item = h('div', { class: `cat${open ? ' open' : ''}${on ? ' on' : ''}` },
      h('div', { class: 'cat-head' }, toggle, h('div', { class: 'cat-side' }, pill, catchAll)));
    if (open) {
      const body = h('div', { class: 'cat-body', id: bodyId, role: 'region', 'aria-label': `${cat.label} sites` });
      const tools = h('div', { class: 'cat-tools small muted' });
      if (on && exceptions.length) {
        tools.append(h('span', {}, `${plural(exceptions.length, 'site')} unblocked. `),
          h('button', { class: 'link-btn', type: 'button', 'data-focus': `blockall:${id}`, onclick: () => void setCategory(id, true) }, `Block all ${cat.domains.length} again`));
      } else if (on) {
        tools.append(h('span', {}, 'Every site is blocked. Turn one off to let agents open it.'));
      } else {
        tools.append(h('span', {}, 'This category is off, so agents can open these sites. Turn a site on to block just that one.'));
      }
      if (q && !labelHit)
        tools.append(h('span', { class: 'spacer faint' }, `${hits.length} of ${cat.domains.length} match`));
      body.append(tools);
      for (const group of cat.groups) {
        const domains = group.domains.filter(visible);
        if (!domains.length)
          continue;
        const grid = h('div', { class: 'sites' });
        for (const d of domains) {
          const state = states.get(d)!;
          const input = h('input', {
            type: 'checkbox', role: 'switch', class: 'switch sm', checked: state.blocked, disabled: !!state.rule, 'data-focus': `site:${id}:${d}`,
            'aria-label': `Block ${d}`, onchange: (e: Event) => void setSite(id, d, (e.target as HTMLInputElement).checked),
          });
          const row = h('label', {
            class: `site${state.blocked ? '' : ' off'}${state.rule ? ' ruled' : ''}`,
            title: state.rule ? `Your site rule "${ACTION_LABELS[state.rule.action].toLowerCase()} ${state.rule.pattern}" decides this site. Change it under Site rules.` : state.blocked ? `${d} is blocked for agents` : `Agents can open ${d}`,
          }, h('span', { class: 'site-name' }, highlight(d, labelHit ? '' : q)),
          state.rule ? h('span', { class: `pill ${state.rule.action === 'block' ? 'red' : 'blue'}` }, `Rule: ${ACTION_LABELS[state.rule.action].toLowerCase()}`) : null,
          input);
          grid.append(row);
        }
        body.append(h('div', { class: 'site-group' }, group.label ? h('div', { class: 'eyebrow' }, group.label) : null, grid));
      }
      item.append(body);
    }
    box.append(item);
  }
  const summary = $('cat-summary');
  if (q && !shown) {
    const pattern = normalizeSitePattern(siteQuery);
    box.append(h('div', { class: 'panel cats-empty' },
      h('div', {}, `No blocked site matches “${siteQuery.trim()}”.`),
      pattern && !pattern.includes('://') ? h('button', { class: 'btn', type: 'button', onclick: () => void addRules([pattern], 'block', { fromSearch: true }) }, icon('ban', 'sm'), `Block ${pattern} with a site rule`) : null));
    summary.textContent = '';
  } else if (q) {
    summary.textContent = `${plural(matched, 'site')} in ${plural(shown, 'category', 'categories')} match “${siteQuery.trim()}”.`;
  } else {
    summary.textContent = `${blocked.toLocaleString()} of ${plural(total, 'site')} blocked${blocked < total ? `, ${(total - blocked).toLocaleString()} unblocked` : ''}.`;
  }
}

async function setCategory(id: string, on: boolean): Promise<void> {
  const cat = CATEGORIES[id];
  await save(current => {
    const unblockedSites = { ...current.unblockedSites };
    delete unblockedSites[id];
    return { blockedCategories: { ...current.blockedCategories, [id]: on }, unblockedSites };
  },
    on ? `All ${cat.domains.length} ${cat.label.toLowerCase()} sites are blocked` : `${cat.label} is unblocked`, { undo: true });
}

async function setSite(id: string, domain: string, block: boolean): Promise<void> {
  await save(current => siteChange(current, id, domain, block), block ? `${domain} is blocked` : `Agents can open ${domain}`, { undo: true });
}

/** The change that blocks or unblocks one site of a category. */
function siteChange(current: Settings, id: string, domain: string, block: boolean): Partial<Settings> {
  const cat = CATEGORIES[id];
  let on = !!current.blockedCategories[id];
  let exceptions = new Set(current.unblockedSites[id] ?? []);
  if (block && !on) {
    // The category was off: turn it on with only this site blocked.
    on = true;
    exceptions = new Set(cat.domains.filter(d => d !== domain));
  } else if (block) {
    exceptions.delete(domain);
  } else {
    exceptions.add(domain);
  }
  if (exceptions.size >= cat.domains.length) {
    on = false;
    exceptions.clear();
  }
  const unblockedSites = { ...current.unblockedSites, [id]: [...exceptions] };
  if (!exceptions.size)
    delete unblockedSites[id];
  return { blockedCategories: { ...current.blockedCategories, [id]: on }, unblockedSites };
}

const search = $<HTMLInputElement>('site-search');
search.addEventListener('input', () => {
  siteQuery = search.value;
  $('site-search-clear').hidden = !siteQuery;
  $('search-kbd').hidden = !!siteQuery;
  renderCategories();
});
search.addEventListener('keydown', e => {
  if (e.key === 'Escape' && search.value) {
    e.preventDefault();
    clearSearch();
  }
});
$('site-search-clear').addEventListener('click', () => { clearSearch(); search.focus(); });
function clearSearch(): void {
  search.value = '';
  search.dispatchEvent(new Event('input'));
}
document.addEventListener('keydown', e => {
  const t = e.target as HTMLElement;
  if (e.key === '/' && !$('view-safety').hidden && !t.closest('input, textarea, select, [contenteditable]')) {
    e.preventDefault();
    search.focus();
    search.select();
  }
});

// Site rules.

function renderRules(): void {
  const box = $('rules');
  box.textContent = '';
  if (!settings.siteRules.length) {
    box.append(h('div', { class: 'rules-empty' }, 'No rules yet. Add a site above to always block it, always ask about it, or always allow it.'));
    return;
  }
  for (const rule of settings.siteRules) {
    const inCategory = rule.pattern.includes('://') ? undefined : Object.entries(CATEGORIES).find(([, c]) => c.domains.some(d => matchesDomain(rule.pattern, d)));
    const select = h('select', {
      class: 'select sm', 'aria-label': `Rule for ${rule.pattern}`, 'data-focus': `rule:${rule.pattern}`,
      onchange: (e: Event) => {
        const action = (e.target as HTMLSelectElement).value as SiteAction;
        void save(c => ({ siteRules: c.siteRules.map(r => r.pattern === rule.pattern ? { ...r, action } : r) }), `${rule.pattern}: ${ACTION_LABELS[action].toLowerCase()}`, { undo: true });
      },
    }, ...(['block', 'ask', 'allow'] as SiteAction[]).map(a => h('option', { value: a }, ACTION_LABELS[a])));
    select.value = rule.action;
    box.append(h('div', { class: 'rule', 'data-pattern': rule.pattern },
      icon(rule.action === 'block' ? 'ban' : rule.action === 'ask' ? 'info' : 'check', 'sm'),
      h('span', { class: 'rule-pattern truncate grow', title: rule.pattern }, rule.pattern),
      inCategory ? h('span', { class: 'pill outline', title: `This site is also in the ${inCategory[1].label} list. Your rule decides it.` }, `In ${inCategory[1].label.split(/[ ,]/)[0]}`) : null,
      select,
      h('button', {
        class: 'btn ghost sm icon-only', type: 'button', 'aria-label': `Remove the rule for ${rule.pattern}`, title: 'Remove rule',
        onclick: () => void save(c => ({ siteRules: c.siteRules.filter(r => r.pattern !== rule.pattern) }), `Rule for ${rule.pattern} removed`, { undo: true }),
      }, icon('x', 'sm'))));
  }
}

async function addRules(patterns: string[], action: SiteAction, opts: { fromSearch?: boolean } = {}): Promise<void> {
  const ok = await save(c => ({ siteRules: [...c.siteRules.filter(r => !patterns.includes(r.pattern)), ...patterns.map(pattern => ({ pattern, action }))] }), patterns.length === 1 ? `${ACTION_LABELS[action]} rule added for ${patterns[0]}` : `${patterns.length} ${ACTION_LABELS[action].toLowerCase()} rules added`, { undo: true });
  if (!ok)
    return;
  if (opts.fromSearch)
    clearSearch();
  const row = document.querySelector<HTMLElement>(`.rule[data-pattern="${CSS.escape(patterns[patterns.length - 1])}"]`);
  if (row) {
    row.classList.add('flash');
    row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

$('rule-form').addEventListener('submit', event => {
  event.preventDefault();
  const input = $<HTMLInputElement>('rule-site');
  const error = $('rule-error');
  const parts = input.value.split(/[\s,]+/).filter(Boolean);
  if (!parts.length) {
    input.focus();
    return;
  }
  const bad = parts.filter(p => !normalizeSitePattern(p));
  if (bad.length) {
    error.textContent = `${bad.map(b => `“${b}”`).join(', ')} ${bad.length === 1 ? "isn't a site" : "aren't sites"}. Use a domain like example.com, or a URL that starts with https://.`;
    error.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    input.focus();
    return;
  }
  error.hidden = true;
  input.removeAttribute('aria-invalid');
  void addRules([...new Set(parts.map(p => normalizeSitePattern(p)!))], $<HTMLSelectElement>('rule-action').value as SiteAction).then(() => { input.value = ''; });
});
$('rule-site').addEventListener('input', () => {
  $('rule-error').hidden = true;
  $('rule-site').removeAttribute('aria-invalid');
});

// ── setup ──

const CONNECT: Array<[string, string]> = [
  ['Claude Code', 'claude mcp add --scope user agent-in-chrome -- aic mcp'],
  ['pi', 'pi mcp add agent-in-chrome -- aic mcp'],
  ['Codex', 'codex mcp add agent-in-chrome -- aic mcp'],
  ['Shell', 'aic tabs --create && aic go example.com && aic read -i'],
];

function renderConnect(): void {
  const box = $('connect');
  box.textContent = '';
  for (const [name, command] of CONNECT) {
    box.append(h('div', { class: 'connect-row' },
      h('span', { class: 'strong' }, name),
      h('div', { class: 'code-line' }, h('span', {}, command),
        h('button', { class: 'btn ghost sm icon-only', type: 'button', 'aria-label': `Copy the ${name} command`, title: 'Copy', onclick: () => void copyText(command, `${name} command copied`) }, icon('copy', 'sm')))));
  }
}

function renderSetup(): void {
  setValue('browserName', settings.browserName);
  setRadio('placement', settings.placement);
  $<HTMLInputElement>('focusNewWindows').checked = settings.focusNewWindows;
  $<HTMLInputElement>('closeTabsOnSessionEnd').checked = settings.closeTabsOnSessionEnd;
  setValue('maxLongEdge', settings.screenshot.maxLongEdge);
  setValue('maxPixels', settings.screenshot.maxPixels);
  document.querySelectorAll<HTMLButtonElement>('#format button').forEach(b => b.setAttribute('aria-checked', String(b.dataset.value === settings.screenshot.format)));
}

$<HTMLInputElement>('browserName').addEventListener('change', e => {
  const name = (e.target as HTMLInputElement).value.trim();
  if (name !== settings.browserName)
    void save({ browserName: name }, name ? `Agents will see this browser as “${name}”` : 'Browser name cleared');
});
$<HTMLInputElement>('browserName').addEventListener('keydown', e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); });
$('copy-device').addEventListener('click', () => void copyText($('copy-device').dataset.id ?? '', 'Device id copied'));
onRadio('placement', v => void save({ placement: v as Settings['placement'] }, v === 'tab' ? 'Agent tabs open in the window you used last' : 'Each session opens its own window', { undo: true }));
$<HTMLInputElement>('focusNewWindows').addEventListener('change', e => void save({ focusNewWindows: (e.target as HTMLInputElement).checked }, 'Saved', { undo: true }));
$<HTMLInputElement>('closeTabsOnSessionEnd').addEventListener('change', e => void save({ closeTabsOnSessionEnd: (e.target as HTMLInputElement).checked }, 'Saved', { undo: true }));
numberSetting('maxLongEdge', () => settings.screenshot.maxLongEdge, (n, c) => ({ screenshot: { ...c.screenshot, maxLongEdge: n } }), 'Longest side');
numberSetting('maxPixels', () => settings.screenshot.maxPixels, (n, c) => ({ screenshot: { ...c.screenshot, maxPixels: n } }), 'Most pixels');
document.querySelectorAll<HTMLButtonElement>('#format button').forEach(b => b.addEventListener('click', () => {
  const format = b.dataset.value as 'jpeg' | 'png';
  if (format !== settings.screenshot.format)
    void save(c => ({ screenshot: { ...c.screenshot, format } }), `Screenshots are ${format.toUpperCase()}`);
}));
$('format').addEventListener('keydown', event => {
  const e = event as KeyboardEvent;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const format = settings.screenshot.format === 'jpeg' ? 'png' : 'jpeg';
    void save(c => ({ screenshot: { ...c.screenshot, format } }), `Screenshots are ${format.toUpperCase()}`).then(() => document.querySelector<HTMLButtonElement>(`#format button[data-value="${format}"]`)?.focus());
  }
});

// ── workflows ──

async function renderWorkflows(): Promise<void> {
  const { workflows } = await send({ type: 'aic-workflows' });
  $('nav-workflows').textContent = workflows.length ? String(workflows.length) : '';
  $('workflows-count').textContent = workflows.length ? plural(workflows.length, 'workflow') : '';
  const box = $('workflows');
  box.textContent = '';
  if (!workflows.length) {
    box.append(h('div', { class: 'panel' }, h('div', { class: 'empty' },
      h('div', { class: 'empty-icon' }, icon('workflow', 'lg')),
      h('div', { class: 'empty-title' }, 'No workflows yet'),
      h('p', {}, 'Press Record in the toolbar popup, do the task once, then stop. Agents can replay it with new values. Or save a prompt for agents to follow.'),
      h('button', { class: 'btn', type: 'button', onclick: newPrompt }, icon('plus', 'sm'), 'New saved prompt'))));
    return;
  }
  for (const w of workflows) {
    const name = h('input', { class: 'input wf-name grow', type: 'text', value: w.name, 'aria-label': 'Workflow name' });
    const description = h('input', { class: 'input', type: 'text', value: w.description ?? '', placeholder: 'Short description, so agents know when to use it', 'aria-label': 'Description' });
    const prompt = h('textarea', { class: 'textarea', rows: 2, placeholder: 'Instructions for the agent (optional; with no steps, this makes it a saved prompt)', 'aria-label': 'Instructions' });
    prompt.value = w.prompt ?? '';
    const saveBtn = h('button', { class: 'btn primary sm', type: 'button', disabled: true }, 'Save changes');
    const dirty = () => { saveBtn.disabled = name.value.trim() === w.name && description.value.trim() === (w.description ?? '') && prompt.value.trim() === (w.prompt ?? ''); };
    [name, description, prompt].forEach(e => e.addEventListener('input', dirty));
    saveBtn.addEventListener('click', async () => {
      await send({ type: 'aic-workflow-save', workflow: { ...w, name: name.value.trim() || w.name, description: description.value.trim(), prompt: prompt.value.trim() || undefined, updatedAt: Date.now() } });
      toast(`${name.value.trim() || w.name} saved`);
      void renderWorkflows();
    });
    const foot = h('div', { class: 'card-foot' });
    const del = h('button', { class: 'btn ghost danger sm', type: 'button', onclick: () => confirmDelete(foot, del, `Delete “${w.name}”?`, async () => {
      await send({ type: 'aic-workflow-delete', id: w.id });
      toast(`${w.name} deleted`);
      void renderWorkflows();
    }) }, icon('trash2', 'xs'), 'Delete');
    foot.append(del, h('span', { class: 'spacer' }), saveBtn);
    const steps = w.steps.length
      ? h('details', {}, h('summary', {}, icon('chevronRight', 'xs'), plural(w.steps.length, 'recorded step')), h('ol', { class: 'steps' }, ...w.steps.map((s: any) => h('li', {}, stepText(s)))))
      : h('p', { class: 'small faint', style: 'margin-top: 8px' }, 'Saved prompt: no recorded steps.');
    box.append(h('article', { class: 'panel wf' },
      h('div', { class: 'wf-head' }, name, h('code', { title: 'Id agents use with workflow_get and workflow_run' }, w.id)),
      h('div', { class: 'wf-fields' }, description, prompt),
      steps, foot));
  }
}

/** Swaps a Delete button for "Sure? Cancel / Delete". */
function confirmDelete(container: HTMLElement, button: HTMLElement, question: string, run: () => Promise<void>): void {
  const box = h('span', { class: 'confirm-inline' }, question);
  const cancel = h('button', { class: 'btn sm', type: 'button', onclick: () => { box.replaceWith(button); button.focus(); } }, 'Cancel');
  const yes = h('button', { class: 'btn sm danger-solid', type: 'button', onclick: () => void run() }, 'Delete');
  box.append(cancel, yes);
  button.replaceWith(box);
  cancel.focus();
  box.addEventListener('keydown', e => { if (e.key === 'Escape') cancel.click(); });
  void container;
}

function stepText(s: any): string {
  const t = s.target ? `${s.target.role || s.target.tag} “${s.target.name}”` : '';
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

async function newPrompt(): Promise<void> {
  await send({ type: 'aic-workflow-save', workflow: { id: `wf_${Math.random().toString(36).slice(2, 10)}`, name: 'New saved prompt', description: '', prompt: 'Describe what the agent should do.', steps: [], createdAt: Date.now(), updatedAt: Date.now() } });
  await renderWorkflows();
  toast('Saved prompt added. Give it a name and instructions.');
  document.querySelector<HTMLInputElement>('.wf-name')?.focus();
}
$('new-prompt').addEventListener('click', () => void newPrompt());

// ── scheduled tasks ──

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function syncTaskInputs(): void {
  const type = $<HTMLSelectElement>('t-type').value;
  $('t-day').hidden = type !== 'weekly';
  $('t-time-wrap').hidden = type !== 'daily' && type !== 'weekly';
  $('t-minutes-wrap').hidden = type !== 'interval';
  $('t-at').hidden = type !== 'once';
}
$('t-type').addEventListener('change', syncTaskInputs);
syncTaskInputs();

$('task-form').addEventListener('submit', async event => {
  event.preventDefault();
  const type = $<HTMLSelectElement>('t-type').value;
  const name = $<HTMLInputElement>('t-name').value.trim();
  const agent = $<HTMLInputElement>('t-agent').value.trim();
  const prompt = $<HTMLTextAreaElement>('t-prompt').value.trim();
  const at = $<HTMLInputElement>('t-at').value;
  const missing = [!name && 'a name', !agent && 'an agent', !prompt && 'a prompt', type === 'once' && !at && 'a date and time'].filter(Boolean) as string[];
  const error = $('t-error');
  if (missing.length) {
    error.textContent = `Add ${missing.join(', ').replace(/, ([^,]*)$/, ' and $1')}.`;
    ({ name: $('t-name'), agent: $('t-agent'), prompt: $('t-prompt') } as Record<string, HTMLElement>)[!name ? 'name' : !agent ? 'agent' : 'prompt']?.focus();
    return;
  }
  error.textContent = '';
  const time = $<HTMLInputElement>('t-time').value || '09:00';
  const schedule = type === 'daily' ? { type, time }
    : type === 'weekly' ? { type, time, day: Number($<HTMLSelectElement>('t-day').value) }
    : type === 'interval' ? { type, minutes: Math.max(1, Number($<HTMLInputElement>('t-minutes').value) || 60) }
    : type === 'manual' ? { type }
    : { type, at: new Date(at).toISOString() };
  await send({ type: 'aic-task-save', task: { name, agent, prompt, schedule } });
  $<HTMLInputElement>('t-name').value = '';
  $<HTMLTextAreaElement>('t-prompt').value = '';
  toast(type === 'manual' ? `${name} added. Start it from the toolbar button.` : `${name} scheduled`);
  void renderTasks();
});

function scheduleText(s: any): string {
  switch (s.type) {
    case 'daily': return `Every day at ${s.time}`;
    case 'weekly': return `Every ${DAYS[s.day]} at ${s.time}`;
    case 'interval': return `Every ${plural(s.minutes, 'minute')}`;
    case 'manual': return 'Shortcut: runs when you start it';
    default: return `Once, ${new Date(s.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
  }
}

async function renderTasks(): Promise<void> {
  const { tasks } = await send({ type: 'aic-tasks' });
  $('nav-tasks').textContent = tasks.length ? String(tasks.length) : '';
  $('tasks-count').textContent = tasks.length ? plural(tasks.length, 'task') : '';
  const box = $('tasks');
  box.textContent = '';
  if (!tasks.length) {
    box.append(h('div', { class: 'panel' }, h('div', { class: 'empty' },
      h('div', { class: 'empty-icon' }, icon('calendarClock', 'lg')),
      h('div', { class: 'empty-title' }, 'No tasks yet'),
      h('p', {}, 'Add one above: a daily check, a weekly report, or a shortcut you start from the toolbar button.'))));
    return;
  }
  for (const t of tasks) {
    const run = h('button', { class: 'btn sm', type: 'button', onclick: async () => {
      run.setAttribute('disabled', '');
      await send({ type: 'aic-task-run', id: t.id });
      toast(`${t.name} started`);
      setTimeout(() => void renderTasks(), 800);
    } }, icon('play', 'xs'), 'Run now');
    const pause = h('button', { class: 'btn sm ghost', type: 'button', onclick: async () => {
      await send({ type: 'aic-task-save', task: { ...t, enabled: !t.enabled } });
      toast(t.enabled ? `${t.name} paused` : `${t.name} resumed`);
      void renderTasks();
    } }, icon(t.enabled ? 'pause' : 'play', 'xs'), t.enabled ? 'Pause' : 'Resume');
    const foot = h('div', { class: 'card-foot' });
    const del = h('button', { class: 'btn ghost danger sm', type: 'button', onclick: () => confirmDelete(foot, del, `Delete “${t.name}”?`, async () => {
      await send({ type: 'aic-task-delete', id: t.id });
      toast(`${t.name} deleted`);
      void renderTasks();
    }) }, icon('trash2', 'xs'), 'Delete');
    foot.append(del, h('span', { class: 'spacer' }), ...(t.schedule.type === 'manual' ? [] : [pause]), run);
    const status = !t.enabled ? h('span', { class: 'pill' }, 'Paused')
      : t.schedule.type === 'manual' ? h('span', { class: 'pill blue' }, 'Shortcut')
      : h('span', { class: 'pill green' }, h('span', { class: 'pdot' }), 'Scheduled');
    const next = t.enabled && t.nextRun ? `Next ${new Date(t.nextRun).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })}` : '';
    box.append(h('article', { class: `panel task${t.enabled ? '' : ' paused'}` },
      h('div', { class: 'task-head' }, h('span', { class: 'task-name' }, t.name), status),
      h('div', { class: 'task-meta' }, [t.agent, scheduleText(t.schedule), next].filter(Boolean).join(' · ')),
      h('p', { class: 'task-prompt' }, t.prompt),
      t.lastRun ? h('div', { class: 'task-meta' }, `Last run ${new Date(t.lastRun).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}${t.lastResult ? `: ${t.lastResult}` : ''}`) : null,
      foot));
  }
}

// ── activity ──

let activity: any[] = [];

async function renderActivity(): Promise<void> {
  const { entries } = await send({ type: 'aic-activity' });
  activity = entries;
  drawActivity();
}

function drawActivity(): void {
  const failedOnly = $<HTMLInputElement>('failed-only').checked;
  const list = [...activity].reverse().filter(e => !failedOnly || !e.ok);
  $('activity-count').textContent = activity.length ? plural(activity.length, 'call') : '';
  const box = $('activity');
  box.textContent = '';
  if (!list.length) {
    box.append(h('div', { class: 'empty' },
      h('div', { class: 'empty-icon' }, icon('activity', 'lg')),
      h('div', { class: 'empty-title' }, failedOnly && activity.length ? 'No failed calls' : 'Nothing yet'),
      h('p', {}, failedOnly && activity.length ? 'Every recent tool call worked.' : 'Each tool call an agent makes shows up here as it happens.')));
    return;
  }
  for (const e of list)
    box.append(activityRow(e));
}

function activityRow(e: any, isNew = false): HTMLElement {
  const dot = h('span', { class: 'dot' });
  dot.style.background = TAB_GROUP_COLORS[e.color] ?? '#9aa0a6';
  return h('div', { class: `log-row${e.ok ? '' : ' failed'}${isNew ? ' new' : ''}` },
    h('span', { class: 'log-time' }, new Date(e.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })),
    h('span', { class: 'log-session' }, dot, h('span', { class: 'truncate' }, e.session)),
    h('span', { class: 'log-summary truncate', title: e.summary }, e.summary),
    e.ok ? h('span', { class: 'log-ms' }, `${e.ms} ms`) : h('span', { class: 'pill red' }, 'Failed'));
}

$('failed-only').addEventListener('change', drawActivity);

chrome.runtime.onMessage.addListener(message => {
  if (message?.type !== 'aic-activity-entry' || !message.entry)
    return;
  activity.push(message.entry);
  if ($('view-activity').hidden)
    return;
  if ($<HTMLInputElement>('failed-only').checked && message.entry.ok)
    return;
  const box = $('activity');
  if (box.querySelector('.empty'))
    drawActivity();
  else
    box.prepend(activityRow(message.entry, true));
  $('activity-count').textContent = plural(activity.length, 'call');
});

// ── start ──

hydrateIcons();
$('theme-mini').append(themeControl());
$('theme-full').append(themeControl({ labels: true }));
renderConnect();
void loadSettings().then(renderSettings);
show(location.hash.slice(1) || 'status');
void renderStatus();
void send({ type: 'aic-workflows' }).then(r => { $('nav-workflows').textContent = r?.workflows?.length ? String(r.workflows.length) : ''; });
void send({ type: 'aic-tasks' }).then(r => { $('nav-tasks').textContent = r?.tasks?.length ? String(r.tasks.length) : ''; });
setInterval(() => void renderStatus(), 3000);
