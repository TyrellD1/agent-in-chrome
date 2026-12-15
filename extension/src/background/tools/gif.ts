import { captureFrame, encodeGif, gifToBase64 } from '../gif';
import { callFrame } from '../page';
import { currentFrame, toCss } from '../screenshots';
import { sessions } from '../sessions';
import { result, text, ToolError } from '../util';
import type { ToolFn } from './common';

export const gifCreator: ToolFn = async (ctx, args) => {
  const gif = ctx.session.gif;
  switch (args.action) {
    case 'start_recording': {
      gif.recording = true;
      gif.frames = [];
      const tabId = await sessions.resolveTab(ctx.session, args.tabId).catch(() => undefined);
      if (tabId !== undefined)
        await captureFrame(ctx.session, tabId, { kind: 'start', label: 'Start' }).catch(() => {});
      return text(`Recording started for session "${ctx.session.title}"${tabId !== undefined ? ' (first frame captured)' : ''}. Each action adds a frame. Take a screenshot just before stop_recording to capture the final state.`);
    }
    case 'stop_recording': {
      gif.recording = false;
      return text(`Recording stopped with ${gif.frames.length} frame(s). Use action "export" to save the GIF, or "clear" to discard it.`);
    }
    case 'clear': {
      const n = gif.frames.length;
      gif.frames = [];
      gif.recording = false;
      return text(`Discarded ${n} frame(s).`);
    }
    case 'export': {
      if (!gif.frames.length)
        throw new ToolError('There are no frames. Start a recording with start_recording, do some actions, then export.', 'no_frames');
      const bytes = await encodeGif(gif.frames, args.options ?? {});
      const data = gifToBase64(bytes);
      const filename = sanitizeName(typeof args.filename === 'string' && args.filename ? args.filename : `recording-${Date.now()}.gif`);
      if (Array.isArray(args.coordinate)) {
        const tabId = await sessions.resolveTab(ctx.session, args.tabId);
        const frame = await currentFrame(ctx.session, tabId);
        const p = toCss(frame, args.coordinate);
        const message = await callFrame<string>(tabId, 0, 'dropAt', p.x, p.y, [{ name: filename.split('/').pop()!, mimeType: 'image/gif', data }]);
        return text(`Exported ${gif.frames.length} frames (${Math.round(bytes.length / 1024)} KB). ${message}`);
      }
      if (args.download === true) {
        const id = await chrome.downloads.download({ url: `data:image/gif;base64,${data}`, filename: filename.split('/').pop(), saveAs: false });
        return text(`Exported ${gif.frames.length} frames (${Math.round(bytes.length / 1024)} KB) and started the browser download (id ${id}) as ${filename.split('/').pop()}.`);
      }
      return result([
        { type: 'file', data, mimeType: 'image/gif', filename },
        { type: 'text', text: `Exported ${gif.frames.length} frames.` },
      ]);
    }
    default:
      throw new ToolError('action must be start_recording, stop_recording, export or clear.', 'bad_args');
  }
};

function sanitizeName(name: string): string {
  const n = name.endsWith('.gif') ? name : `${name}.gif`;
  return n;
}
