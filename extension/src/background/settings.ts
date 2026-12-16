// User settings, kept in chrome.storage.local and edited on the options page.

import { CATEGORIES, normalizeSitePattern } from './blocklist';

export type SitePolicy = 'allow' | 'ask';
export type RiskyMode = 'off' | 'agent-confirm' | 'browser-confirm';
export type SiteAction = 'allow' | 'ask' | 'block';

export interface SiteRule { pattern: string; action: SiteAction }

/** The stored format. Version 1 had no number, a separate customBlocked list and no per-site unblocks. */
export const SETTINGS_VERSION = 2;

export interface Settings {
  version: number;
  browserName: string;
  /** Where a session's first tab goes. */
  placement: 'window' | 'tab';
  /** Focus new agent windows. Off by default so agents do not steal focus. */
  focusNewWindows: boolean;
  screenshot: { maxLongEdge: number; maxPixels: number; format: 'jpeg' | 'png'; quality: number };
  indicator: boolean;
  /** Default for sites without a rule: act freely, or ask in the browser the first time per session. */
  sitePolicy: SitePolicy;
  /** Your own rules. They come first; when several match, the most specific wins. */
  siteRules: SiteRule[];
  /** The catch-all switch of each category: on blocks every site in it, except the ones in unblockedSites. */
  blockedCategories: Record<string, boolean>;
  /** Sites taken out of a blocked category, by category id. Each one is a domain from that category's list. */
  unblockedSites: Record<string, string[]>;
  riskyActions: RiskyMode;
  allowJavascript: boolean;
  closeTabsOnSessionEnd: boolean;
  /** Seconds to wait for a browser confirmation before refusing. */
  confirmTimeout: number;
}

export const DEFAULT_SETTINGS: Settings = {
  version: SETTINGS_VERSION,
  browserName: '',
  placement: 'tab',
  focusNewWindows: false,
  screenshot: { maxLongEdge: 1568, maxPixels: 1_150_000, format: 'jpeg', quality: 80 },
  indicator: true,
  sitePolicy: 'allow',
  siteRules: [],
  blockedCategories: { financial: true, gambling: true, adult: true, piracy: true },
  unblockedSites: {},
  riskyActions: 'agent-confirm',
  allowJavascript: true,
  closeTabsOnSessionEnd: false,
  confirmTimeout: 120,
};

let cached: Settings | undefined;

export async function getSettings(): Promise<Settings> {
  return cached ?? await migrateStoredSettings();
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = normalizeSettings({ ...(await getSettings()), ...patch });
  cached = next;
  await chrome.storage.local.set({ settings: next });
  return next;
}

/** Reads the stored settings, and writes them back in the current format if they were saved by an older version. */
export async function migrateStoredSettings(): Promise<Settings> {
  const { settings: stored } = await chrome.storage.local.get('settings') as { settings?: Record<string, unknown> };
  const next = normalizeSettings(stored);
  cached = next;
  if (stored && stored.version !== SETTINGS_VERSION)
    await chrome.storage.local.set({ settings: next });
  return next;
}

/**
 * Fills in defaults and brings settings from any earlier version up to date. Used on every read, so
 * settings saved by an older version always load:
 * - version 1 kept blocked sites in a separate customBlocked list; they become "block" site rules;
 * - site rules are cleaned up (lower case, no "*." or "https://"), and one rule per site is kept (the last);
 * - unblocked sites that are not in their category's list are dropped.
 */
export function normalizeSettings(stored: Record<string, unknown> | Partial<Settings> | undefined): Settings {
  const raw = (stored ?? {}) as Record<string, any>;
  const { customBlocked, ...rest } = raw;
  const blockedCategories: Record<string, boolean> = { ...DEFAULT_SETTINGS.blockedCategories };
  for (const [id, on] of Object.entries(raw.blockedCategories ?? {})) {
    if (id in CATEGORIES)
      blockedCategories[id] = !!on;
  }
  const unblockedSites: Record<string, string[]> = {};
  for (const [id, sites] of Object.entries(raw.unblockedSites ?? {})) {
    const known = CATEGORIES[id]?.domains;
    if (!known || !Array.isArray(sites))
      continue;
    const list = [...new Set(sites.map(s => String(s).trim().toLowerCase()))].filter(s => known.includes(s));
    if (list.length)
      unblockedSites[id] = list;
  }
  const rules = new Map<string, SiteRule>();
  const addRule = (pattern: unknown, action: unknown): void => {
    const p = typeof pattern === 'string' ? normalizeSitePattern(pattern) : null;
    const a = String(action).toLowerCase();
    if (!p || (a !== 'allow' && a !== 'ask' && a !== 'block'))
      return;
    rules.delete(p);
    rules.set(p, { pattern: p, action: a });
  };
  for (const pattern of Array.isArray(customBlocked) ? customBlocked : [])
    addRule(pattern, 'block');
  for (const rule of Array.isArray(raw.siteRules) ? raw.siteRules : [])
    addRule(rule?.pattern, rule?.action);
  return {
    ...DEFAULT_SETTINGS,
    ...rest,
    version: SETTINGS_VERSION,
    screenshot: { ...DEFAULT_SETTINGS.screenshot, ...raw.screenshot },
    blockedCategories,
    unblockedSites,
    siteRules: [...rules.values()],
  };
}

/** Whether a category site is blocked right now (before site rules are applied). */
export function categorySiteBlocked(settings: Settings, categoryId: string, domain: string): boolean {
  return !!settings.blockedCategories[categoryId] && !(settings.unblockedSites[categoryId] ?? []).includes(domain);
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings)
    cached = normalizeSettings(changes.settings.newValue as Record<string, unknown> | undefined);
});

/** A random id for this browser profile, so agents can tell browsers apart. */
export async function getDeviceId(): Promise<string> {
  const { deviceId } = await chrome.storage.local.get('deviceId');
  if (typeof deviceId === 'string')
    return deviceId;
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ deviceId: id });
  return id;
}
