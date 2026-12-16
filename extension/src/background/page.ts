// Calls into the page agent (content/page-agent.ts), which runs in the extension's isolated world
// in each frame of an owned tab. It is injected on demand, only into the session's own tabs.

import { tabIsOwned } from './cdp';
import { sleep, ToolError, withTimeout } from './util';

const AGENT_FILE = 'content/page-agent.js';

export interface ParsedRef { frameId: number; ref: string }

/** Accepts ref_12, ref_f3_12, and the forms other tools use (e12, @e12, 12). */
export function parseRef(input: unknown): ParsedRef {
  const raw = String(input ?? '').trim().replace(/^@/, '').replace(/^\[|\]$/g, '');
  let m = /^ref_f(\d+)_(\d+)$/.exec(raw);
  if (m)
    return { frameId: Number(m[1]), ref: raw };
  m = /^(?:ref_?|e)?(\d+)$/.exec(raw);
  if (m)
    return { frameId: 0, ref: `ref_${m[1]}` };
  throw new ToolError(`"${raw}" is not a ref. Refs look like ref_12; get them from read_page or find.`, 'bad_ref');
}

export async function ensureAgent(tabId: number, frameIds?: number[]): Promise<void> {
  if (!tabIsOwned(tabId))
    throw new ToolError(`Tab ${tabId} is no longer in this session.`, 'not_owned');
  try {
    await withTimeout(chrome.scripting.executeScript({
      target: frameIds ? { tabId, frameIds } : { tabId, allFrames: true },
      files: [AGENT_FILE],
      injectImmediately: true,
    }), 20_000, 'The page did not respond within 20 seconds (it may be frozen or busy).');
  } catch (error: any) {
    if (error instanceof ToolError)
      throw error;
    const message = String(error?.message ?? error);
    if (message.includes('Cannot access') || message.includes('cannot be scripted'))
      throw new ToolError(`This page cannot be read by extensions (${message}). Navigate to a normal web page.`, 'restricted');
    if (message.includes('No tab with id'))
      throw new ToolError('The tab was closed.', 'closed');
    // Some frames (sandboxed, about:blank without a document yet) refuse injection; the rest still work.
    if (!frameIds && !message.includes('Frame with ID'))
      throw new ToolError(`Cannot read the page: ${message}`);
  }
}

/** Calls a page agent method in one frame. Injects the agent first if the frame does not have it. */
const refCounters = new Map<number, number>();

export function forgetTab(tabId: number): void {
  refCounters.delete(tabId);
}

export async function callFrame<T = any>(tabId: number, frameId: number, method: string, ...args: unknown[]): Promise<T> {
  if (!tabIsOwned(tabId))
    throw new ToolError(`Tab ${tabId} is no longer in this session (the user may have taken it back). Call tabs_context_mcp.`, 'not_owned');
  for (let attempt = 0; attempt < 2; attempt++) {
    let results: chrome.scripting.InjectionResult<any>[];
    try {
      // A page stuck in a loop never answers; give up so the session's later calls can run.
      results = await withTimeout(chrome.scripting.executeScript({
        target: { tabId, frameIds: [frameId] },
        func: agentCall,
        args: [method, args, frameId === 0 ? refCounters.get(tabId) ?? 0 : 0, frameId],
        injectImmediately: true,
      }), 30_000, 'The page did not respond within 30 seconds (it may be frozen or busy).');
    } catch (error: any) {
      if (error instanceof ToolError)
        throw error;
      const message = String(error?.message ?? error);
      if (message.includes('No frame with id') || message.includes('Frame with ID'))
        throw new ToolError('That frame is gone (the page changed). Read the page again to get fresh refs.', 'stale_ref');
      if (message.includes('Cannot access') || message.includes('cannot be scripted'))
        throw new ToolError(`This page cannot be read by extensions (${message}). Navigate to a normal web page.`, 'restricted');
      throw new ToolError(`Cannot reach the page: ${message}`);
    }
    const wrapped = results[0]?.result;
    if (wrapped && wrapped.__missing) {
      await ensureAgent(tabId, [frameId]);
      continue;
    }
    if (frameId === 0 && typeof wrapped?.__c === 'number')
      refCounters.set(tabId, Math.max(refCounters.get(tabId) ?? 0, wrapped.__c));
    const value = wrapped?.__v;
    if (value && value.__error)
      throw new ToolError(value.__error, value.code ?? 'page_error');
    return value as T;
  }
  throw new ToolError('The page agent did not load in this frame.');
}

// Runs in the page's isolated world. Must be self-contained.
function agentCall(method: string, args: unknown[], minCounter: number, frameId: number): unknown {
  const agent = (globalThis as any).__aic;
  if (!agent)
    return { __missing: true };
  agent.bump(minCounter);
  agent.frame?.(frameId);
  const wrap = (v: unknown) => ({ __v: v, __c: agent.counter });
  try {
    const value = agent.call(method, args);
    if (value && typeof value.then === 'function')
      return value.then(wrap, (e: any) => wrap({ __error: String(e?.message ?? e), code: e?.code }));
    return wrap(value);
  } catch (e: any) {
    return wrap({ __error: String(e?.message ?? e), code: e?.code });
  }
}

export interface FrameInfo { frameId: number; parentFrameId: number; url: string }

export async function frames(tabId: number): Promise<FrameInfo[]> {
  const all = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  return (all ?? []).map(f => ({ frameId: f.frameId, parentFrameId: f.parentFrameId, url: f.url }));
}

/**
 * Maps the tokens a parent frame posted into its <iframe> elements to the child frames' ids.
 * Children without the page agent get it injected; the parent then posts its tokens again.
 */
export async function childFrames(tabId: number, parentId: number): Promise<Map<string, number>> {
  const kids = (await frames(tabId)).filter(f => f.parentFrameId === parentId).slice(0, 40);
  const map = new Map<string, number>();
  for (let attempt = 0; attempt < 4 && kids.length; attempt++) {
    const found = new Set(map.values());
    const missing = kids.filter(k => !found.has(k.frameId));
    if (!missing.length)
      break;
    await Promise.all(missing.map(async k => {
      const token = await callFrame<string | null>(tabId, k.frameId, 'myToken').catch(() => null);
      if (token)
        map.set(token, k.frameId);
    }));
    if (map.size >= kids.length)
      break;
    await callFrame(tabId, parentId, 'postTokens').catch(() => {});
    await sleep(30 * (attempt + 1));
  }
  return map;
}

/** Offset of a frame's viewport inside the top-level viewport, in CSS pixels. */
export async function frameOffset(tabId: number, frameId: number): Promise<{ x: number; y: number }> {
  if (frameId === 0)
    return { x: 0, y: 0 };
  const all = await frames(tabId);
  let x = 0;
  let y = 0;
  let current = all.find(f => f.frameId === frameId);
  let guard = 0;
  while (current && current.frameId !== 0 && guard++ < 20) {
    const parentId = current.parentFrameId;
    const map = await childFrames(tabId, parentId);
    const token = [...map].find(([, id]) => id === current!.frameId)?.[0];
    const rects = await callFrame<Array<{ token: string; x: number; y: number }>>(tabId, parentId, 'frameRects');
    const rect = token ? rects.find(r => r.token === token) : undefined;
    if (!rect)
      throw new ToolError('Cannot locate the frame on the page (it may be hidden).');
    x += rect.x;
    y += rect.y;
    current = all.find(f => f.frameId === parentId);
  }
  return { x, y };
}

export interface ResolvedPoint {
  x: number;            // top-level viewport CSS px
  y: number;
  desc: string;
  covered?: string;
  inViewport: boolean;
}

/** Finds where to click for a ref: scrolls it into view and returns its center in top-level CSS pixels. */
export async function resolveRefPoint(tabId: number, refInput: unknown, scroll = true): Promise<ResolvedPoint> {
  const { frameId, ref } = parseRef(refInput);
  const r = await callFrame<{ x: number; y: number; desc: string; covered?: string; inViewport: boolean }>(tabId, frameId, 'resolve', ref, { scroll });
  const offset = await frameOffset(tabId, frameId);
  return { ...r, x: r.x + offset.x, y: r.y + offset.y };
}
