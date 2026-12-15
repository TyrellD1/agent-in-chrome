// A short log of what agents did, shown on the options page and in the side panel.

export interface ActivityEntry {
  time: number;
  session: string;
  color: string;
  tool: string;
  summary: string;
  ok: boolean;
  ms: number;
  tabId?: number;
}

const MAX = 300;
let entries: ActivityEntry[] = [];
let loaded = false;
let saveTimer: ReturnType<typeof setTimeout> | undefined;

async function load(): Promise<void> {
  if (loaded)
    return;
  loaded = true;
  const { activity } = await chrome.storage.session.get('activity');
  if (Array.isArray(activity))
    entries = [...activity, ...entries].slice(-MAX);
}

export function record(entry: ActivityEntry): void {
  void load().then(() => {
    entries.push(entry);
    if (entries.length > MAX)
      entries = entries.slice(-MAX);
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void chrome.storage.session.set({ activity: entries }), 300);
    chrome.runtime.sendMessage({ type: 'aic-activity-entry', entry }).catch(() => {});
  });
}

export async function recent(): Promise<ActivityEntry[]> {
  await load();
  return entries;
}

/** A one-line summary of a tool call for the log and GIF labels. */
export function summarize(tool: string, args: Record<string, any>): string {
  if (typeof args.action_summary === 'string' && args.action_summary)
    return args.action_summary;
  switch (tool) {
    case 'navigate': return `Go to ${args.url}`;
    case 'computer': {
      const target = args.ref ?? (Array.isArray(args.coordinate) ? `(${args.coordinate.join(', ')})` : '');
      switch (args.action) {
        case 'type': return `Type "${String(args.text ?? '').slice(0, 40)}"`;
        case 'key': return `Press ${args.text}`;
        case 'scroll': return `Scroll ${args.scroll_direction ?? 'down'}`;
        case 'screenshot': return 'Screenshot';
        case 'wait': return `Wait ${args.duration}s`;
        default: return `${String(args.action).replace(/_/g, ' ')} ${target}`.trim();
      }
    }
    case 'form_input': return `Set ${args.ref} to ${JSON.stringify(args.value)?.slice(0, 40)}`;
    case 'find': return `Find "${args.query}"`;
    case 'read_page': return `Read page${args.filter === 'interactive' ? ' (interactive)' : ''}`;
    case 'javascript_tool': return 'Run JavaScript';
    case 'tabs_create_mcp': return `New tab${args.url ? ` ${args.url}` : ''}`;
    case 'tabs_close_mcp': return `Close tab ${args.tabId}`;
    default: return tool.replace(/_mcp$/, '').replace(/_/g, ' ');
  }
}
