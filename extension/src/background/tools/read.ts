import { callFrame, childFrames, ensureAgent, frames, parseRef } from '../page';
import { capLines, text, ToolError } from '../util';
import { useTab, type ToolFn } from './common';

interface Item { depth: number; line?: string; frame?: string }

/** Builds the outline of a frame and splices in its child frames' outlines. */
async function outline(tabId: number, frameId: number, opts: Record<string, unknown>, budget: { frames: number }): Promise<{ lines: string[]; header?: string; truncated?: boolean }> {
  const snap = await callFrame<{ items: Item[]; header: string; truncated?: boolean }>(tabId, frameId, 'snapshot', opts);
  const lines: string[] = [];
  let truncated = snap.truncated;
  const interactive = opts.filter === 'interactive';
  const kids = snap.items.some(i => i.frame !== undefined) ? await childFrames(tabId, frameId) : new Map<string, number>();
  for (const item of snap.items) {
    if (item.line !== undefined) {
      lines.push(`${'  '.repeat(interactive ? 0 : item.depth)}${item.line}`);
      continue;
    }
    if (item.frame === undefined)
      continue;
    const childId = kids.get(item.frame);
    if (childId === undefined || budget.frames-- <= 0)
      continue;
    try {
      const child = await outline(tabId, childId, { ...opts, refId: undefined, baseDepth: interactive ? 0 : item.depth }, budget);
      lines.push(...child.lines);
      truncated ||= child.truncated;
    } catch (error: any) {
      lines.push(`${'  '.repeat(interactive ? 0 : item.depth)}(frame content not readable: ${String(error?.message ?? error).slice(0, 80)})`);
    }
  }
  return { lines, header: snap.header, truncated };
}

export const readPage: ToolFn = async (ctx, args) => {
  const tabId = await useTab(ctx, args);
  await ensureAgent(tabId);
  const tab = await chrome.tabs.get(tabId);
  const filter = args.filter === 'interactive' ? 'interactive' : 'all';
  const depth = args.depth !== undefined ? Math.max(1, Math.min(100, Number(args.depth))) : 15;
  const maxChars = args.max_chars !== undefined ? Math.max(1000, Number(args.max_chars)) : 50_000;
  let frameId = 0;
  let refId: string | undefined;
  if (args.ref_id) {
    const parsed = parseRef(args.ref_id);
    frameId = parsed.frameId;
    refId = parsed.ref;
  }
  const result = await outline(tabId, frameId, { filter, depth, refId }, { frames: 30 });
  const header = [`URL: ${tab.url}`, `Title: ${tab.title ?? ''}`, result.header].filter(Boolean).join('\n');
  if (!result.lines.length) {
    return text(`${header}\n\n${filter === 'interactive' ? 'No interactive elements found.' : 'The page has no readable content yet.'}`);
  }
  let body = result.lines.join('\n');
  if (result.truncated)
    body += '\n[The page is very large; the outline stopped early. Use ref_id or depth to read a part of it.]';
  return text(capLines(`${header}\n\n${body}`, maxChars, 'Pass a larger max_chars, or use ref_id / depth / filter "interactive" to read less.'));
};

export const find: ToolFn = async (ctx, args) => {
  const query = String(args.query ?? '').trim();
  if (!query)
    throw new ToolError('query is required.', 'bad_args');
  const tabId = await useTab(ctx, args);
  await ensureAgent(tabId);
  const all = await frames(tabId);
  const results: Array<{ line: string; score: number; frameId: number }> = [];
  let total = 0;
  for (const f of all.slice(0, 30)) {
    try {
      const r = await callFrame<{ matches: Array<{ line: string; score: number }>; total: number }>(tabId, f.frameId, 'find', query, { limit: 20 });
      total += r.total;
      results.push(...r.matches.map(m => ({ ...m, frameId: f.frameId })));
    } catch {}
  }
  results.sort((a, b) => b.score - a.score);
  const top = results.slice(0, 20);
  if (!top.length)
    return text(`No elements match "${query}". Try other words from the page, or read_page with filter "interactive".`, { matches: [] });
  const more = total > 20 ? `\n${total} elements matched; showing the best 20. Use a more specific query to narrow it down.` : '';
  return text(`Found ${Math.min(total, 20)} match(es) for "${query}", best first:\n${top.map(m => m.line).join('\n')}${more}`, { matches: top });
};

export const getPageText: ToolFn = async (ctx, args) => {
  const tabId = await useTab(ctx, args);
  await ensureAgent(tabId, [0]);
  const maxChars = args.max_chars !== undefined ? Math.max(500, Number(args.max_chars)) : 50_000;
  const tab = await chrome.tabs.get(tabId);
  const r = await callFrame<{ text: string; source: string }>(tabId, 0, 'pageText', { maxChars: maxChars + 1 });
  const header = `Title: ${tab.title ?? ''}\nURL: ${tab.url}\nSource: ${r.source === 'body' ? 'whole page' : `<${r.source}> element`}\n\n`;
  if (!r.text.trim())
    return text(`${header}(No text found. The content may be in a frame, a canvas or images; try read_page or a screenshot.)`);
  return text(capLines(header + r.text, maxChars + header.length, 'Pass a larger max_chars to read more.'));
};
