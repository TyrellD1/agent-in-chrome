// Screenshots and the coordinate frame. A screenshot is the viewport scaled down to fit the image
// limits (by default what vision models take without resizing again). Coordinates the agent gives
// are in that screenshot's pixels and are mapped back to CSS pixels here.

import { debuggerFor } from './cdp';
import type { Session, Shot } from './sessions';
import { getSettings } from './settings';
import { base64ToBytes, blobToBase64, newId, ToolError, withTimeout } from './util';

export interface Viewport { width: number; height: number; scrollX: number; scrollY: number; dpr: number }

export async function viewport(tabId: number): Promise<Viewport> {
  const d = debuggerFor(tabId);
  const metrics = await d.send('Page.getLayoutMetrics');
  const vv = metrics.cssVisualViewport ?? metrics.visualViewport;
  const lv = metrics.cssLayoutViewport ?? metrics.layoutViewport;
  const dpr = metrics.visualViewport && metrics.cssVisualViewport ? metrics.visualViewport.clientWidth / metrics.cssVisualViewport.clientWidth : 1;
  return {
    width: Math.round(vv.clientWidth),
    height: Math.round(vv.clientHeight),
    scrollX: lv?.pageX ?? 0,
    scrollY: lv?.pageY ?? 0,
    dpr: Number.isFinite(dpr) && dpr > 0 ? dpr : 1,
  };
}

export interface Frame { width: number; height: number; cssWidth: number; cssHeight: number }

export async function frameFor(cssWidth: number, cssHeight: number): Promise<Frame> {
  const { maxLongEdge, maxPixels } = (await getSettings()).screenshot;
  let scale = Math.min(1, maxLongEdge / Math.max(cssWidth, cssHeight));
  if (cssWidth * cssHeight * scale * scale > maxPixels)
    scale = Math.sqrt(maxPixels / (cssWidth * cssHeight));
  return { width: Math.max(1, Math.floor(cssWidth * scale)), height: Math.max(1, Math.floor(cssHeight * scale)), cssWidth, cssHeight };
}

/** The frame coordinates refer to: the session's last screenshot of this tab, or the current viewport. */
export async function currentFrame(session: Session, tabId: number): Promise<Frame> {
  const vp = await viewport(tabId);
  const last = session.frames.get(tabId);
  if (last && last.cssWidth === vp.width && last.cssHeight === vp.height)
    return last;
  return frameFor(vp.width, vp.height);
}

export function toCss(frame: Frame, point: unknown, what = 'coordinate'): { x: number; y: number } {
  if (!Array.isArray(point) || point.length !== 2 || !point.every(n => typeof n === 'number' && Number.isFinite(n)))
    throw new ToolError(`${what} must be [x, y] with two numbers.`, 'bad_args');
  const [x, y] = point as number[];
  if (x < 0 || y < 0 || x > frame.width || y > frame.height)
    throw new ToolError(`${what} [${x}, ${y}] is outside the screenshot (${frame.width}x${frame.height}). Take a new screenshot and use its coordinates.`, 'bad_args');
  return { x: (x * frame.cssWidth) / frame.width, y: (y * frame.cssHeight) / frame.height };
}

export function fromCss(frame: Frame, x: number, y: number): [number, number] {
  return [Math.round((x * frame.width) / frame.cssWidth), Math.round((y * frame.height) / frame.cssHeight)];
}

async function hideIndicator(tabId: number, hidden: boolean): Promise<void> {
  // The page answers after its next frame, which never comes in a hidden tab; do not wait long.
  await withTimeout(chrome.tabs.sendMessage(tabId, { type: 'aic-indicator', op: hidden ? 'hide-for-capture' : 'restore' }, { frameId: 0 }), 600, 'indicator').catch(() => {});
}

interface CaptureOptions {
  /** CSS-pixel clip of the viewport to capture (for zoom). */
  clip?: { x: number; y: number; width: number; height: number; scale?: number };
  /** Output size in pixels. */
  width: number;
  height: number;
  format?: 'jpeg' | 'png';
  quality?: number;
}

export async function capture(tabId: number, options: CaptureOptions): Promise<{ data: string; mimeType: string; width: number; height: number }> {
  const settings = await getSettings();
  const format = options.format ?? settings.screenshot.format;
  const quality = options.quality ?? settings.screenshot.quality;
  const d = debuggerFor(tabId);
  await hideIndicator(tabId, true);
  let raw: { data: string };
  try {
    const params: Record<string, unknown> = { format: 'png', fromSurface: true, captureBeyondViewport: false };
    if (options.clip) {
      const vp = await viewport(tabId);
      params.clip = { x: options.clip.x + vp.scrollX, y: options.clip.y + vp.scrollY, width: options.clip.width, height: options.clip.height, scale: options.clip.scale ?? 1 };
    }
    raw = await captureWithTimeout(d, params);
  } finally {
    await hideIndicator(tabId, false);
  }
  const blob = new Blob([base64ToBytes(raw.data) as BlobPart], { type: 'image/png' });
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = new OffscreenCanvas(options.width, options.height);
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, options.width, options.height);
    const mimeType = format === 'png' ? 'image/png' : 'image/jpeg';
    const out = await canvas.convertToBlob({ type: mimeType, quality: quality / 100 });
    return { data: await blobToBase64(out), mimeType, width: options.width, height: options.height };
  } finally {
    bitmap.close();
  }
}

async function captureWithTimeout(d: ReturnType<typeof debuggerFor>, params: Record<string, unknown>): Promise<{ data: string }> {
  // A tab in a hidden window may never produce a frame; don't hang forever.
  return await Promise.race([
    d.send('Page.captureScreenshot', params),
    new Promise<never>((_, reject) => setTimeout(() => reject(new ToolError('The screenshot timed out. The tab may be hidden or its window minimized; try again, or use read_page.', 'timeout')), 15_000)),
  ]);
}

/** Takes a viewport screenshot in the session's coordinate frame and remembers it for upload_image. */
export async function screenshot(session: Session, tabId: number, scale = 1): Promise<{ shot: Shot; frame: Frame; image: { data: string; mimeType: string; width: number; height: number } }> {
  const vp = await viewport(tabId);
  const frame = await frameFor(vp.width, vp.height);
  const full = await capture(tabId, { width: frame.width, height: frame.height });
  session.frames.set(tabId, frame);
  const shot = rememberShot(session, tabId, full);
  let image = full;
  if (scale < 1) {
    const w = Math.max(1, Math.round(frame.width * scale));
    const h = Math.max(1, Math.round(frame.height * scale));
    image = await resizeImage(full, w, h);
  }
  return { shot, frame, image };
}

export function rememberShot(session: Session, tabId: number, image: { data: string; mimeType: string; width: number; height: number }): Shot {
  const shot: Shot = { id: newId('img_'), data: image.data, mimeType: image.mimeType, width: image.width, height: image.height, tabId, time: Date.now() };
  session.shots.push(shot);
  if (session.shots.length > 30)
    session.shots.splice(0, session.shots.length - 30);
  return shot;
}

export async function resizeImage(image: { data: string; mimeType: string }, width: number, height: number, mimeType = image.mimeType, quality = 0.8): Promise<{ data: string; mimeType: string; width: number; height: number }> {
  const bitmap = await createImageBitmap(new Blob([base64ToBytes(image.data) as BlobPart], { type: image.mimeType }));
  try {
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext('2d')!;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, width, height);
    const out = await canvas.convertToBlob({ type: mimeType, quality });
    return { data: await blobToBase64(out), mimeType, width, height };
  } finally {
    bitmap.close();
  }
}
