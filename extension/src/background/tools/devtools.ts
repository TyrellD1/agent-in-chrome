import { debuggerFor, existingDebugger, formatRemoteObject } from '../cdp';
import { getSettings } from '../settings';
import { capLines, text, ToolError } from '../util';
import { useTab, type ToolFn } from './common';

const SERIALIZE = `function () {
  const seen = new WeakSet();
  const MAX_KEYS = 100, MAX_ITEMS = 100, MAX_DEPTH = 5;
  const node = (n) => {
    if (n.nodeType === Node.TEXT_NODE) return '#text ' + JSON.stringify((n.textContent || '').slice(0, 200));
    if (n.nodeType === Node.DOCUMENT_NODE) return '#document ' + (n.URL || '');
    if (n.nodeType !== Node.ELEMENT_NODE) return n.nodeName;
    const html = n.outerHTML || '';
    return html.length > 400 ? html.slice(0, 400) + '…' : html;
  };
  const conv = (v, depth) => {
    if (v === undefined) return '[undefined]';
    if (v === null || typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'bigint') return v.toString() + 'n';
    if (typeof v === 'symbol') return v.toString();
    if (typeof v === 'function') return '[Function ' + (v.name || 'anonymous') + ']';
    if (typeof Node !== 'undefined' && v instanceof Node) return node(v);
    if (v instanceof Error) return v.name + ': ' + v.message;
    if (v instanceof Date) return v.toISOString();
    if (v instanceof RegExp) return v.toString();
    if (v === window) return '[Window ' + location.href + ']';
    if (seen.has(v)) return '[Circular]';
    if (depth > MAX_DEPTH) return Array.isArray(v) ? '[Array(' + v.length + ')]' : '[Object]';
    seen.add(v);
    if (v instanceof Map) return { '[Map]': Array.from(v.entries()).slice(0, MAX_ITEMS).map(([k, x]) => [conv(k, depth + 1), conv(x, depth + 1)]) };
    if (v instanceof Set) return { '[Set]': Array.from(v).slice(0, MAX_ITEMS).map(x => conv(x, depth + 1)) };
    if (Array.isArray(v) || (typeof NodeList !== 'undefined' && (v instanceof NodeList || v instanceof HTMLCollection)) || ArrayBuffer.isView(v)) {
      const arr = Array.from(v).slice(0, MAX_ITEMS).map(x => conv(x, depth + 1));
      if (v.length > MAX_ITEMS) arr.push('… ' + (v.length - MAX_ITEMS) + ' more');
      return arr;
    }
    const out = {};
    const keys = Object.keys(v);
    for (const k of keys.slice(0, MAX_KEYS)) {
      try { out[k] = conv(v[k], depth + 1); } catch (e) { out[k] = '[Error reading]'; }
    }
    if (keys.length > MAX_KEYS) out['…'] = (keys.length - MAX_KEYS) + ' more keys';
    return out;
  };
  const value = conv(this, 0);
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}`;

export const javascriptTool: ToolFn = async (ctx, args) => {
  if (!(await getSettings()).allowJavascript)
    throw new ToolError('Running JavaScript is turned off in the Agent in Chrome settings.', 'disabled');
  const code = String(args.text ?? '');
  if (!code.trim())
    throw new ToolError('javascript_tool needs code in "text".', 'bad_args');
  const tabId = await useTab(ctx, args);
  const d = debuggerFor(tabId);
  let off: () => void = () => {};
  const dialog = new Promise<'dialog'>(resolve => {
    off = d.onEvent(m => {
      if (m === 'Page.javascriptDialogOpening')
        resolve('dialog');
    });
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>(resolve => { timer = setTimeout(() => resolve('timeout'), 30_000); });
  let r: any;
  try {
    const evaluation = d.send('Runtime.evaluate', {
      expression: code,
      replMode: true,
      awaitPromise: true,
      returnByValue: false,
      generatePreview: true,
      userGesture: true,
      includeCommandLineAPI: true,
    });
    r = await Promise.race([evaluation, dialog, timeout]);
  } finally {
    off();
    clearTimeout(timer);
  }
  if (r === 'dialog')
    return text(`The code opened a JavaScript ${d.dialog?.type} dialog: "${d.dialog?.message}". It blocks the page until answered with handle_dialog.`);
  if (r === 'timeout') {
    await d.send('Runtime.terminateExecution').catch(() => {});
    throw new ToolError('The code ran for more than 30 seconds and was stopped.', 'timeout');
  }
  if (r.exceptionDetails) {
    const e = r.exceptionDetails;
    const description = e.exception?.description ?? e.exception?.value ?? e.text;
    return { content: [{ type: 'text', text: `Error: ${description}` }], isError: true };
  }
  const value = r.result;
  let output: string;
  if (value.type === 'undefined') {
    output = 'undefined';
  } else if (value.objectId) {
    try {
      const s = await d.send('Runtime.callFunctionOn', { objectId: value.objectId, functionDeclaration: SERIALIZE, returnByValue: true });
      output = typeof s.result?.value === 'string' ? s.result.value : JSON.stringify(s.result?.value);
    } catch {
      output = formatRemoteObject(value);
    } finally {
      void d.send('Runtime.releaseObject', { objectId: value.objectId }).catch(() => {});
    }
  } else if (value.type === 'string') {
    output = value.value;
  } else {
    output = formatRemoteObject(value);
  }
  return text(capLines(output, 50_000, 'Return less data, for example with .slice() or by picking fields.'));
};

export const readConsole: ToolFn = async (ctx, args) => {
  const tabId = await useTab(ctx, args, { allowDialog: true, allowRestricted: true });
  const d = existingDebugger(tabId) ?? debuggerFor(tabId);
  await d.ensureAttached().catch(() => {});
  let re: RegExp | undefined;
  if (args.pattern) {
    try {
      re = new RegExp(String(args.pattern), 'i');
    } catch (error: any) {
      throw new ToolError(`pattern is not a valid regular expression: ${error.message}`, 'bad_args');
    }
  }
  let entries = d.console.filter(e => (!args.onlyErrors || e.level === 'error' || e.level === 'exception') && (!re || re.test(e.text) || re.test(e.level)));
  const limit = Math.max(1, Number(args.limit ?? 100));
  entries = entries.slice(-limit);
  if (args.clear) {
    const drop = new Set(entries);
    d.console = d.console.filter(e => !drop.has(e));
  }
  if (!entries.length)
    return text(`No console messages${args.pattern ? ` matching /${args.pattern}/` : ''}${args.onlyErrors ? ' (errors only)' : ''} in tab ${tabId} since it joined the session or last changed site.`, { messages: [] });
  const lines = entries.map(e => `${new Date(e.time).toISOString().slice(11, 23)} [${e.level}] ${e.text.length > 2000 ? e.text.slice(0, 2000) + '…' : e.text}${e.source ? `  (${e.source})` : ''}`);
  return text(capLines(`${entries.length} console message(s) from tab ${tabId}, oldest first:\n${lines.join('\n')}`, 50_000, 'Use pattern or limit to read fewer.'), { messages: entries });
};

const SECRET_PARAM = /^(.*token.*|.*secret.*|.*passw.*|pwd|key|api[-_]?key|apikey|access[-_]?key|auth.*|sig|signature|session.*|sid|code|credential.*|jwt|bearer|x-amz-.*|client_secret|refresh_token)$/i;

export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (u.username || u.password) {
      u.username = 'REDACTED';
      u.password = '';
    }
    for (const key of Array.from(u.searchParams.keys())) {
      if (SECRET_PARAM.test(key))
        u.searchParams.set(key, 'REDACTED');
    }
    if (u.hash.includes('access_token') || u.hash.includes('id_token'))
      u.hash = '#REDACTED';
    return u.toString();
  } catch {
    return raw.length > 300 ? raw.slice(0, 300) + '…' : raw;
  }
}

export const readNetwork: ToolFn = async (ctx, args) => {
  const tabId = await useTab(ctx, args, { allowDialog: true, allowRestricted: true });
  const d = existingDebugger(tabId) ?? debuggerFor(tabId);
  await d.ensureAttached().catch(() => {});
  const pattern = args.urlPattern ? String(args.urlPattern) : '';
  let entries = [...d.network.values()].map(e => ({ ...e, url: redactUrl(e.url) })).filter(e => !pattern || e.url.includes(pattern));
  const limit = Math.max(1, Number(args.limit ?? 100));
  entries = entries.slice(-limit);
  if (args.clear) {
    const ids = new Set(entries.map(e => e.id));
    for (const [key, value] of d.network) {
      if (ids.has(value.id))
        d.network.delete(key);
    }
  }
  if (!entries.length)
    return text(`No network requests${pattern ? ` with "${pattern}" in the URL` : ''} in tab ${tabId} since it joined the session or last changed site.`, { requests: [] });
  const lines = entries.map(e => {
    const status = e.failed ? `FAILED (${e.failed})` : e.status !== undefined ? String(e.status) : '(pending)';
    const size = e.size !== undefined ? `, ${formatSize(e.size)}` : '';
    const time = e.end ? `, ${e.end - e.start} ms` : '';
    const url = e.url.length > 500 ? e.url.slice(0, 500) + '…' : e.url;
    return `${e.method} ${status} ${e.type.toLowerCase()} ${url}${e.mimeType ? ` [${e.mimeType}]` : ''}${size}${time}${e.fromCache ? ', cached' : ''}`;
  });
  return text(capLines(`${entries.length} request(s) from tab ${tabId}, oldest first:\n${lines.join('\n')}`, 50_000, 'Use urlPattern or limit to read fewer.'), { requests: entries });
};

function formatSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}
