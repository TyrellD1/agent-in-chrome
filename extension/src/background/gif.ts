// GIF recording: frames are captured after each action while recording, then drawn with overlays
// (click markers, drag arrows, labels, progress bar, watermark) and encoded with gifenc.

import { applyPalette, GIFEncoder, quantize } from 'gifenc';
import { capture, viewport } from './screenshots';
import type { GifFrame, Session } from './sessions';
import { base64ToBytes, bytesToBase64 } from './util';

const FRAME_MAX_WIDTH = 960;
const MAX_FRAMES = 200;

export interface ExportOptions {
  showClickIndicators?: boolean;
  showDragPaths?: boolean;
  showActionLabels?: boolean;
  showProgressBar?: boolean;
  showWatermark?: boolean;
  quality?: number;
}

/** Adds a frame of the tab now. Action points are in CSS pixels. */
export async function captureFrame(session: Session, tabId: number, action?: GifFrame['action']): Promise<void> {
  if (!session.gif.recording)
    return;
  const vp = await viewport(tabId);
  const scale = Math.min(1, FRAME_MAX_WIDTH / vp.width);
  const width = Math.round(vp.width * scale);
  const height = Math.round(vp.height * scale);
  const image = await capture(tabId, { width, height, format: 'jpeg', quality: 85 });
  session.gif.frames.push({ data: image.data, width, height, scale, action, time: Date.now() });
  if (session.gif.frames.length > MAX_FRAMES)
    session.gif.frames.splice(1, 1);
}

export async function encodeGif(frames: GifFrame[], options: ExportOptions = {}): Promise<Uint8Array> {
  if (!frames.length)
    throw new Error('No frames recorded.');
  const o = {
    showClickIndicators: options.showClickIndicators !== false,
    showDragPaths: options.showDragPaths !== false,
    showActionLabels: options.showActionLabels !== false,
    showProgressBar: options.showProgressBar !== false,
    showWatermark: options.showWatermark !== false,
    quality: Math.min(30, Math.max(1, options.quality ?? 10)),
  };
  const width = frames[0].width;
  const height = frames[0].height;
  const colors = o.quality <= 5 ? 256 : o.quality <= 15 ? 192 : 128;
  const encoder = GIFEncoder();
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;

  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    const bitmap = await createImageBitmap(new Blob([base64ToBytes(frame.data) as BlobPart], { type: 'image/jpeg' }));
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(bitmap, 0, 0, width, height);
    bitmap.close();
    const k = (width / frame.width) * frame.scale;
    const a = frame.action;
    if (a && o.showDragPaths && a.kind === 'drag' && a.x !== undefined && a.x2 !== undefined)
      drawArrow(ctx, a.x * k, a.y! * k, a.x2 * k, a.y2! * k);
    if (a && o.showClickIndicators && a.x !== undefined && a.kind !== 'drag' && a.kind !== 'scroll')
      drawClick(ctx, a.x * k, a.y! * k);
    if (a?.label && o.showActionLabels)
      drawLabel(ctx, a.label, width);
    if (o.showProgressBar) {
      ctx.fillStyle = '#d97706';
      ctx.fillRect(0, height - 4, Math.round(((i + 1) / frames.length) * width), 4);
    }
    if (o.showWatermark) {
      ctx.font = '600 11px sans-serif';
      ctx.fillStyle = 'rgba(0,0,0,0.45)';
      const text = 'Agent in Chrome';
      ctx.fillText(text, width - ctx.measureText(text).width - 8, height - 10);
    }
    const { data } = ctx.getImageData(0, 0, width, height);
    const palette = quantize(data, colors, { format: 'rgb565' });
    const index = applyPalette(data, palette, 'rgb565');
    const next = frames[i + 1];
    const delay = next ? Math.min(2500, Math.max(600, next.time - frame.time)) : 2500;
    encoder.writeFrame(index, width, height, { palette, delay, repeat: 0 });
  }
  encoder.finish();
  return encoder.bytes();
}

function drawClick(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number): void {
  ctx.beginPath();
  ctx.arc(x, y, 16, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(249, 115, 22, 0.25)';
  ctx.fill();
  ctx.lineWidth = 3;
  ctx.strokeStyle = 'rgba(234, 88, 12, 0.95)';
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(x, y, 3, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(234, 88, 12, 1)';
  ctx.fill();
}

function drawArrow(ctx: OffscreenCanvasRenderingContext2D, x1: number, y1: number, x2: number, y2: number): void {
  ctx.strokeStyle = 'rgba(220, 38, 38, 0.95)';
  ctx.fillStyle = 'rgba(220, 38, 38, 0.95)';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  const angle = Math.atan2(y2 - y1, x2 - x1);
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - 14 * Math.cos(angle - 0.4), y2 - 14 * Math.sin(angle - 0.4));
  ctx.lineTo(x2 - 14 * Math.cos(angle + 0.4), y2 - 14 * Math.sin(angle + 0.4));
  ctx.closePath();
  ctx.fill();
}

function drawLabel(ctx: OffscreenCanvasRenderingContext2D, label: string, width: number): void {
  ctx.font = '600 14px sans-serif';
  let text = label;
  while (ctx.measureText(text).width > width - 40 && text.length > 4)
    text = text.slice(0, -2);
  if (text !== label)
    text = text.slice(0, -1) + '…';
  const w = ctx.measureText(text).width + 20;
  ctx.fillStyle = 'rgba(0, 0, 0, 0.78)';
  roundRect(ctx, 10, 10, w, 28, 6);
  ctx.fill();
  ctx.fillStyle = '#fff';
  ctx.fillText(text, 20, 29);
}

function roundRect(ctx: OffscreenCanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

export function gifToBase64(bytes: Uint8Array): string {
  return bytesToBase64(bytes);
}
