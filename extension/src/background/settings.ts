// User settings, kept in chrome.storage.local and edited on the options page.

export type SitePolicy = 'allow' | 'ask';
export type RiskyMode = 'off' | 'agent-confirm' | 'browser-confirm';
export type SiteAction = 'allow' | 'ask' | 'block';

export interface SiteRule { pattern: string; action: SiteAction }

export interface Settings {
  browserName: string;
  /** Where a session's first tab goes. */
  placement: 'window' | 'tab';
  /** Focus new agent windows. Off by default so agents do not steal focus. */
  focusNewWindows: boolean;
  screenshot: { maxLongEdge: number; maxPixels: number; format: 'jpeg' | 'png'; quality: number };
  indicator: boolean;
  /** Default for sites without a rule: act freely, or ask in the browser the first time per session. */
  sitePolicy: SitePolicy;
  siteRules: SiteRule[];
  blockedCategories: Record<string, boolean>;
  customBlocked: string[];
  riskyActions: RiskyMode;
  allowJavascript: boolean;
  closeTabsOnSessionEnd: boolean;
  /** Seconds to wait for a browser confirmation before refusing. */
  confirmTimeout: number;
}

export const DEFAULT_SETTINGS: Settings = {
  browserName: '',
  placement: 'window',
  focusNewWindows: false,
  screenshot: { maxLongEdge: 1568, maxPixels: 1_150_000, format: 'jpeg', quality: 80 },
  indicator: true,
  sitePolicy: 'allow',
  siteRules: [],
  blockedCategories: { financial: true, gambling: true, adult: true, piracy: true },
  customBlocked: [],
  riskyActions: 'agent-confirm',
  allowJavascript: true,
  closeTabsOnSessionEnd: false,
  confirmTimeout: 120,
};

let cached: Settings | undefined;

export async function getSettings(): Promise<Settings> {
  if (cached)
    return cached;
  const { settings } = await chrome.storage.local.get('settings');
  cached = merge(settings as Partial<Settings> | undefined);
  return cached;
}

export async function saveSettings(patch: Partial<Settings>): Promise<Settings> {
  const next = merge({ ...(await getSettings()), ...patch });
  cached = next;
  await chrome.storage.local.set({ settings: next });
  return next;
}

function merge(stored: Partial<Settings> | undefined): Settings {
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    screenshot: { ...DEFAULT_SETTINGS.screenshot, ...stored?.screenshot },
    blockedCategories: { ...DEFAULT_SETTINGS.blockedCategories, ...stored?.blockedCategories },
  };
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings)
    cached = merge(changes.settings.newValue as unknown as Partial<Settings> | undefined);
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
