// Safety rules: blocked site categories, per-site rules, the first-visit question for "ask" sites,
// and a hold on actions that look like buying, sending, posting or deleting.

import { CATEGORIES, matchesDomain, matchesPattern } from './blocklist';
import type { Session } from './sessions';
import { sessions } from './sessions';
import { getSettings, saveSettings } from './settings';
import { hostnameOf, newId, ToolError } from './util';
import { noteQuestion } from './tools/debug';

export interface Block { category: string; label: string; domain: string }

export async function blockedBy(url: string): Promise<Block | null> {
  const host = hostnameOf(url);
  if (!host || !/^https?:/i.test(url.trim()))
    return null;
  const settings = await getSettings();
  const rule = settings.siteRules.find(r => matchesPattern(url, host, r.pattern));
  if (rule?.action === 'allow' || rule?.action === 'ask')
    return null;
  if (rule?.action === 'block')
    return { category: 'rule', label: 'blocked by your site rules', domain: rule.pattern };
  for (const pattern of settings.customBlocked) {
    if (matchesPattern(url, host, pattern))
      return { category: 'custom', label: 'on your blocked list', domain: pattern };
  }
  for (const [id, category] of Object.entries(CATEGORIES)) {
    if (!settings.blockedCategories[id])
      continue;
    const domain = category.domains.find(d => matchesDomain(host, d));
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
  const rule = settings.siteRules.find(r => matchesPattern(url, host, r.pattern));
  const action = rule?.action ?? settings.sitePolicy;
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

const RULE_BASE = 1000;

// Updates run one after another: two at once would each try to add the same rule ids.
let rulesQueue: Promise<void> = Promise.resolve();

export function updateBlockRules(tabIds: number[]): Promise<void> {
  const next = rulesQueue.then(() => writeBlockRules(tabIds));
  rulesQueue = next.catch(() => {});
  return next;
}

async function writeBlockRules(tabIds: number[]): Promise<void> {
  const settings = await getSettings();
  const removeRuleIds = Array.from({ length: 100 }, (_, i) => RULE_BASE + i);
  const addRules: chrome.declarativeNetRequest.Rule[] = [];
  if (tabIds.length) {
    const allowed = settings.siteRules.filter(r => r.action !== 'block' && !r.pattern.includes('://')).map(r => r.pattern.replace(/^\*\./, ''));
    const groups: Array<[string, string[]]> = Object.entries(CATEGORIES)
      .filter(([id]) => settings.blockedCategories[id])
      .map(([id, c]) => [id, c.domains.filter(d => !allowed.some(a => matchesDomain(d, a) || matchesDomain(a, d)))]);
    const custom = [...settings.customBlocked, ...settings.siteRules.filter(r => r.action === 'block').map(r => r.pattern)]
      .filter(p => !p.includes('://')).map(p => p.replace(/^\*\./, '').replace(/\/.*$/, '')).filter(Boolean);
    if (custom.length)
      groups.push(['custom', custom]);
    let id = RULE_BASE;
    for (const [category, domains] of groups) {
      if (!domains.length)
        continue;
      addRules.push({
        id: id++,
        priority: 1,
        action: {
          type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
          redirect: { regexSubstitution: `${chrome.runtime.getURL('ui/blocked.html')}?category=${category}#\\0` },
        },
        condition: {
          regexFilter: '^.+$',
          requestDomains: domains,
          tabIds,
          resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME],
        },
      });
      // Blocked sites embedded in a page (an iframe) do not load either.
      addRules.push({
        id: id++,
        priority: 1,
        action: { type: chrome.declarativeNetRequest.RuleActionType.BLOCK },
        condition: { requestDomains: domains, tabIds, resourceTypes: [chrome.declarativeNetRequest.ResourceType.SUB_FRAME] },
      });
    }
    // A host name ending in a dot ("bank.com.") is the same site but slips past domain lists.
    // Real sites never need it, so agent tabs may not load such addresses at all.
    addRules.push({
      id: id++,
      priority: 2,
      action: {
        type: chrome.declarativeNetRequest.RuleActionType.REDIRECT,
        redirect: { regexSubstitution: `${chrome.runtime.getURL('ui/blocked.html')}?category=rule#\\0` },
      },
      condition: {
        regexFilter: '^https?://[^/?#]*\\.(:[0-9]+)?([/?#].*)?$',
        tabIds,
        resourceTypes: [chrome.declarativeNetRequest.ResourceType.MAIN_FRAME],
      },
    });
    addRules.push({
      id: id++,
      priority: 2,
      action: { type: chrome.declarativeNetRequest.RuleActionType.BLOCK },
      condition: { regexFilter: '^https?://[^/?#]*\\.(:[0-9]+)?([/?#].*)?$', tabIds, resourceTypes: [chrome.declarativeNetRequest.ResourceType.SUB_FRAME] },
    });
  }
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules }).catch(error => {
    console.warn('Agent in Chrome: cannot update block rules', error);
  });
}

sessions.blockRulesUpdater = updateBlockRules;
