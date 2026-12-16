// Safety rules: blocked site categories, per-site rules, the first-visit question for "ask" sites,
// and a hold on actions that look like buying, sending, posting or deleting.

import { CATEGORIES, matchesDomain, ruleSpecificity, siteRuleFor } from './blocklist';
import type { Session } from './sessions';
import { sessions } from './sessions';
import { categorySiteBlocked, getSettings, saveSettings } from './settings';
import { hostnameOf, newId, ToolError } from './util';
import { noteQuestion } from './tools/debug';

export interface Block { category: string; label: string; domain: string }

/**
 * Whether agents may open a URL, in this order:
 * 1. your site rules (the most specific matching rule wins; allow and ask let the site through);
 * 2. blocked categories, minus the sites you unblocked in them;
 * 3. otherwise the site is not blocked (checkSite then applies the default: allow or ask).
 */
export async function blockedBy(url: string): Promise<Block | null> {
  const host = hostnameOf(url);
  if (!host || !/^https?:/i.test(url.trim()))
    return null;
  const settings = await getSettings();
  const rule = siteRuleFor(url, host, settings.siteRules);
  if (rule)
    return rule.action === 'block' ? { category: 'rule', label: 'blocked by your site rules', domain: rule.pattern } : null;
  for (const [id, category] of Object.entries(CATEGORIES)) {
    const domain = category.domains.find(d => matchesDomain(host, d) && categorySiteBlocked(settings, id, d));
    if (domain)
      return { category: id, label: category.label, domain };
  }
  return null;
}

/** Checks a URL before an agent opens it. Throws when the site is blocked or the user says no. */
export async function checkSite(session: Session, url: string): Promise<void> {
  const block = await blockedBy(url);
  if (block) {
    throw new ToolError(`${hostnameOf(url)} is blocked for agents (${block.label}). The user can change this in the Agent in Chrome settings; do not try to reach it another way.`, 'blocked_site');
  }
  const host = hostnameOf(url);
  if (!host || !/^https?:/i.test(url.trim()))
    return;
  const settings = await getSettings();
  const action = siteRuleFor(url, host, settings.siteRules)?.action ?? settings.sitePolicy;
  if (action !== 'ask' || session.approvedSites.has(host))
    return;
  const answer = await askUser({
    kind: 'site',
    title: `Let ${session.title} use ${host}?`,
    detail: `The agent session "${session.title}" wants to open ${url}. It will be able to read and act on this site in its own tabs.`,
    buttons: [['once', 'Allow for this session'], ['always', 'Always allow'], ['deny', 'Deny']],
  });
  if (answer === 'always') {
    await saveSettings({ siteRules: [...settings.siteRules.filter(r => r.pattern !== host), { pattern: host, action: 'allow' }] });
    session.approvedSites.add(host);
  } else if (answer === 'once') {
    session.approvedSites.add(host);
  } else {
    throw new ToolError(`The user did not allow this session to use ${host}.`, 'site_denied');
  }
}

// ── risky actions ──

const RISKY: Array<{ kind: string; verb: string; re: RegExp }> = [
  { kind: 'purchase', verb: 'buy something or start a payment', re: /\b(buy( it)? now|buy|purchase|place (your |my )?order|complete (your )?(purchase|order|checkout)|confirm (and )?pay|pay now|pay|proceed to (checkout|payment)|start (my |your )?(free )?trial|subscribe( now)?|donate|book now|reserve now|confirm (booking|purchase|order))\b|\bpagar\b|\bcomprar\b|realizar pedido|tramitar pedido|finalizar compra/i },
  { kind: 'money', verb: 'move money', re: /\b(transfer|withdraw|send money|wire|cash out|make (a )?payment)\b|\btransferir\b|\benviar dinero\b/i },
  { kind: 'send', verb: 'send or publish something', re: /\b(send( message| email| reply| invite)?|post( reply| comment| now)?|publish|tweet|reply all|submit (application|review|order|payment)|share now)\b|\benviar\b|\bpublicar\b/i },
  { kind: 'delete', verb: 'delete something', re: /\b(delete|permanently|erase|destroy|empty (the )?trash|close (my |your )?account|deactivate|cancel (my |your )?(subscription|membership|account|order)|unsubscribe)\b|\beliminar\b|\bborrar\b|darse de baja/i },
];

export function classifyRisk(text: string): { kind: string; verb: string; matched: string } | null {
  for (const r of RISKY) {
    const m = r.re.exec(text);
    if (m)
      return { kind: r.kind, verb: r.verb, matched: m[0] };
  }
  return null;
}

/**
 * Holds an action whose target looks risky. In "agent-confirm" mode the agent must repeat the call with
 * confirm: true (after asking its user). In "browser-confirm" mode the user answers in the browser.
 */
export async function checkRisk(session: Session, target: { text: string; role: string; unreadable?: boolean }, what: string, confirmed: boolean): Promise<void> {
  const settings = await getSettings();
  if (settings.riskyActions === 'off')
    return;
  // When the target cannot be read (a frame that refuses scripts), hold rather than guess.
  const risk = classifyRisk(target.text) ?? (target.unreadable ? { kind: 'unknown', verb: 'do something that could not be checked', matched: 'the target could not be read' } : null);
  if (!risk)
    return;
  const label = (target.text || 'unknown element').slice(0, 80);
  if (settings.riskyActions === 'agent-confirm') {
    if (confirmed)
      return;
    throw new ToolError(`Held for confirmation: ${what} on ${target.role || 'element'} "${label}" looks like it would ${risk.verb} ("${risk.matched}"). Ask your user first. If they agree, repeat the same call with confirm: true.`, 'needs_confirmation');
  }
  const answer = await askUser({
    kind: 'action',
    title: `Allow ${session.title} to ${risk.verb}?`,
    detail: `The agent wants to ${what} "${label}" on ${await currentHost(session)}.`,
    buttons: [['allow', 'Allow'], ['deny', 'Deny']],
  });
  if (answer !== 'allow')
    throw new ToolError(`The user did not allow this action ("${label}").`, 'action_denied');
}

async function currentHost(session: Session): Promise<string> {
  if (session.currentTabId === undefined)
    return 'this page';
  const tab = await chrome.tabs.get(session.currentTabId).catch(() => undefined);
  return hostnameOf(tab?.url) || 'this page';
}

// ── asking the user in the browser ──

interface Question { kind: string; title: string; detail: string; buttons: Array<[string, string]> }
const pending = new Map<string, { question: Question; resolve: (answer: string) => void; windowId?: number }>();

export function pendingQuestion(id: string): Question | undefined {
  return pending.get(id)?.question;
}

export function answerQuestion(id: string, answer: string): void {
  const p = pending.get(id);
  if (!p)
    return;
  pending.delete(id);
  p.resolve(answer);
  if (p.windowId !== undefined)
    void chrome.windows.remove(p.windowId).catch(() => {});
}

/** Opens a small extension window with the question. Pages and agents cannot reach it. */
export function askUser(question: Question): Promise<string> {
  return startQuestion(question).answer;
}

/** Like askUser, but also returns the question id so the caller can withdraw it. */
export function startQuestion(question: Question): { id: string; answer: Promise<string> } {
  const id = newId('q_');
  const answer = new Promise<string>(resolve => pending.set(id, { question, resolve }));
  noteQuestion(id);
  return { id, answer: showQuestion(id, answer) };
}

async function showQuestion(id: string, answer: Promise<string>): Promise<string> {
  const settings = await getSettings();
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL(`ui/confirm.html?id=${id}`),
    type: 'popup',
    width: 460,
    height: 300,
    focused: true,
  }).catch(() => undefined);
  const entry = pending.get(id);
  if (entry)
    entry.windowId = win?.id;
  const timer = setTimeout(() => answerQuestion(id, 'timeout'), settings.confirmTimeout * 1000);
  const result = await answer;
  clearTimeout(timer);
  if (result === 'timeout')
    throw new ToolError(`Nobody answered the confirmation in the browser within ${settings.confirmTimeout} seconds.`, 'confirm_timeout');
  return result;
}

chrome.windows.onRemoved.addListener(windowId => {
  for (const [id, p] of pending) {
    if (p.windowId === windowId)
      answerQuestion(id, 'closed');
  }
});

// ── network-level blocking for agent tabs ──
// declarativeNetRequest session rules with a tabIds condition, so links, redirects and form posts
// in agent tabs are stopped too, not only the navigate tool. The user's own tabs are not affected.
// The priorities mirror blockedBy: category sites at priority 1, your rules above them, with more
// specific rules higher, so an allow rule for mail.example.com beats a block rule for example.com.

const RULE_BASE = 1000;
const CATEGORY_PRIORITY = 1;
const TRAILING_DOT_PRIORITY = 10_000;
const rulePriority = (pattern: string) => 10 + ruleSpecificity(pattern);

// Updates run one after another: two at once would each try to add the same rule ids.
let rulesQueue: Promise<void> = Promise.resolve();

export function updateBlockRules(tabIds: number[]): Promise<void> {
  const next = rulesQueue.then(() => writeBlockRules(tabIds));
  rulesQueue = next.catch(() => {});
  return next;
}

type DnrRule = chrome.declarativeNetRequest.Rule;
const { RuleActionType, ResourceType } = chrome.declarativeNetRequest;

const blockedPage = (category: string) => `${chrome.runtime.getURL('ui/blocked.html')}?category=${category}#\\0`;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const domainOf = (pattern: string) => pattern.replace(/^\*\./, '').replace(/\/.*$/, '');

/** Builds the session rules for the given agent tabs. Exported for tests of the rule shapes only. */
export async function buildBlockRules(tabIds: number[]): Promise<DnrRule[]> {
  const settings = await getSettings();
  const rules: DnrRule[] = [];
  if (!tabIds.length)
    return rules;
  // Main frames go to the blocked page; frames embedded in a page simply do not load.
  const block = (priority: number, category: string, condition: Omit<chrome.declarativeNetRequest.RuleCondition, 'tabIds' | 'resourceTypes'>, regexFilter = '^.+$') => {
    rules.push({
      id: 0, priority,
      action: { type: RuleActionType.REDIRECT, redirect: { regexSubstitution: blockedPage(category) } },
      condition: { ...condition, regexFilter, tabIds, resourceTypes: [ResourceType.MAIN_FRAME] },
    });
    rules.push({
      id: 0, priority,
      action: { type: RuleActionType.BLOCK },
      condition: { ...condition, ...(condition.requestDomains ? {} : { regexFilter }), tabIds, resourceTypes: [ResourceType.SUB_FRAME] },
    });
  };
  const allow = (priority: number, condition: Omit<chrome.declarativeNetRequest.RuleCondition, 'tabIds' | 'resourceTypes'>) => {
    rules.push({ id: 0, priority, action: { type: RuleActionType.ALLOW }, condition: { ...condition, tabIds, resourceTypes: [ResourceType.MAIN_FRAME, ResourceType.SUB_FRAME] } });
  };

  // 1. Blocked categories, minus the sites unblocked in them.
  for (const [id, category] of Object.entries(CATEGORIES)) {
    const domains = category.domains.filter(d => categorySiteBlocked(settings, id, d));
    if (domains.length)
      block(CATEGORY_PRIORITY, id, { requestDomains: domains });
  }

  // 2. Your rules, grouped by priority. allow and ask both let the page load (ask is asked by the next tool call).
  const byPriority = new Map<string, { priority: number; action: 'block' | 'allow'; domains: string[] }>();
  for (const rule of settings.siteRules) {
    const action = rule.action === 'block' ? 'block' : 'allow';
    const priority = rulePriority(rule.pattern);
    if (rule.pattern.includes('://')) {
      // A URL prefix. Skip ones RE2 or the filter syntax could misread; blockedBy still checks them.
      const prefix = rule.pattern.replace(/\*$/, '');
      if (!/^[\x21-\x7e]+$/.test(prefix))
        continue;
      const regex = `^${escapeRegex(prefix)}.*$`;
      if (action === 'block')
        block(priority, 'rule', {}, regex);
      else
        allow(priority, { regexFilter: regex });
      continue;
    }
    const key = `${action}:${priority}`;
    const group = byPriority.get(key) ?? { priority, action, domains: [] };
    group.domains.push(domainOf(rule.pattern));
    byPriority.set(key, group);
  }
  for (const group of byPriority.values()) {
    if (group.action === 'block')
      block(group.priority, 'rule', { requestDomains: group.domains });
    else
      allow(group.priority, { requestDomains: group.domains });
  }

  // 3. A host name ending in a dot ("bank.com.") is the same site but slips past domain lists.
  // Real sites never need it, so agent tabs may not load such addresses at all, whatever the rules say.
  block(TRAILING_DOT_PRIORITY, 'address', {}, '^https?://[^/?#]*\\.(:[0-9]+)?([/?#].*)?$');

  rules.forEach((rule, i) => { rule.id = RULE_BASE + i; });
  return rules;
}

async function writeBlockRules(tabIds: number[]): Promise<void> {
  const addRules = await buildBlockRules(tabIds);
  const existing = await chrome.declarativeNetRequest.getSessionRules().catch(() => [] as DnrRule[]);
  const removeRuleIds = existing.map(r => r.id).filter(id => id >= RULE_BASE);
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
  } catch (error) {
    // Chrome rejects the whole update if one rule is bad. Never let a bad site rule turn blocking off:
    // keep the categories and the trailing-dot rule, which are always valid.
    console.warn('Agent in Chrome: cannot update block rules, using categories only', error);
    const safe = addRules.filter(r => r.priority === CATEGORY_PRIORITY || r.priority === TRAILING_DOT_PRIORITY);
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules: safe }).catch(e => {
      console.warn('Agent in Chrome: cannot update block rules', e);
    });
  }
}

sessions.blockRulesUpdater = updateBlockRules;
