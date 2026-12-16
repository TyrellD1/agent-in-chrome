import type { Content } from '../../../../src/shared/protocol';
import { debuggerFor } from '../cdp';
import { moveCursor, showWorking } from '../indicator';
import { click, drag, moveMouse, parseModifiers, pressChord, typeText, wheel } from '../input';
import { callFrame, childFrames, ensureAgent, parseRef, resolveRefPoint } from '../page';
import { checkRisk } from '../policy';
import { capture, currentFrame, frameFor, fromCss, rememberShot, resizeImage, screenshot, toCss, viewport, type Frame } from '../screenshots';
import { getSettings } from '../settings';
import { result, sleep, text, ToolError } from '../util';
import { bringToFrontIfOwnWindow, checkContinue, settleAfterAction, useTab, type Ctx, type ToolFn } from './common';

interface Point { x: number; y: number; desc?: string; covered?: string; frame: Frame; shown: [number, number] }

async function targetPoint(ctx: Ctx, tabId: number, args: Record<string, any>, key: 'coordinate' | 'start_coordinate' = 'coordinate'): Promise<Point> {
  const frame = await currentFrame(ctx.session, tabId);
  if (key === 'coordinate' && args.ref) {
    const p = await resolveRefPoint(tabId, args.ref);
    if (!p.inViewport)
      throw new ToolError(`${args.ref} (${p.desc}) could not be scrolled into view.`, 'not_visible');
    return { x: p.x, y: p.y, desc: `${p.desc} [${parseRef(args.ref).ref}]`, covered: p.covered, frame, shown: fromCss(frame, p.x, p.y) };
  }
  if (args[key] === undefined) {
    throw new ToolError(key === 'coordinate'
      ? `${args.action} needs a coordinate [x, y] from a screenshot, or a ref from read_page / find.`
      : 'left_click_drag needs start_coordinate [x, y].', 'bad_args');
  }
  const css = toCss(frame, args[key], key);
  return { ...css, frame, shown: [Math.round(args[key][0]), Math.round(args[key][1])] };
}

async function describeAt(tabId: number, x: number, y: number): Promise<string> {
  try {
    return await callFrame<string>(tabId, 0, 'hit', x, y);
  } catch {
    return '';
  }
}

type RiskTarget = { text: string; role: string; unreadable?: boolean };
type FrameHop = { text: string; role: string; frame?: { token: string; x?: number; y?: number } };

/** Follows a point or the focus down through iframes to the element that will get the input. */
async function followFrames(tabId: number, method: 'target' | 'enterTarget', point?: { x: number; y: number }): Promise<RiskTarget> {
  let frameId = 0;
  let r = await callFrame<FrameHop>(tabId, 0, method, ...(method === 'target' ? [null, point!.x, point!.y] : []));
  const outer: string[] = [];
  for (let depth = 0; r.frame && depth < 4; depth++) {
    outer.push(r.text);
    const child = (await childFrames(tabId, frameId)).get(r.frame.token);
    if (child === undefined)
      return { text: outer.join(' ').trim(), role: 'iframe', unreadable: true };
    frameId = child;
    r = await callFrame<FrameHop>(tabId, frameId, method, ...(method === 'target' ? [null, r.frame.x, r.frame.y] : []));
  }
  // The iframe's own title ("Secure payment input frame") counts too.
  return { text: [...outer, r.text].join(' ').trim(), role: r.role };
}

async function riskTarget(tabId: number, args: Record<string, any>, point?: { x: number; y: number; covered?: string }): Promise<RiskTarget> {
  try {
    if (args.ref) {
      const { frameId, ref } = parseRef(args.ref);
      const own = await callFrame<RiskTarget>(tabId, frameId, 'target', ref);
      // Something else covers the element and will take the click; check that too.
      if (point?.covered) {
        const top = await followFrames(tabId, 'target', point);
        return { text: `${own.text} ${top.text}`.trim(), role: top.role || own.role, unreadable: top.unreadable };
      }
      return own;
    }
    if (point)
      return await followFrames(tabId, 'target', point);
  } catch (error: any) {
    if (error?.code === 'not_owned' || error?.code === 'restricted')
      throw error;
    return { text: '', role: '', unreadable: true };
  }
  return { text: '', role: '' };
}

export const computer: ToolFn = async (ctx, args) => {
  checkContinue(ctx);
  const action = String(args.action ?? '');
  switch (action) {
    case 'screenshot': return await doScreenshot(ctx, args);
    case 'zoom': return await doZoom(ctx, args);
    case 'left_click': case 'right_click': case 'double_click': case 'triple_click': return await doClick(ctx, args, action);
    case 'hover': return await doHover(ctx, args);
    case 'left_click_drag': return await doDrag(ctx, args);
    case 'type': return await doType(ctx, args);
    case 'key': return await doKey(ctx, args);
    case 'scroll': return await doScroll(ctx, args);
    case 'scroll_to': return await doScrollTo(ctx, args);
    case 'wait': {
      const seconds = Math.min(30, Math.max(0, Number(args.duration ?? 1)));
      const end = Date.now() + seconds * 1000;
      while (Date.now() < end) {
        checkContinue(ctx);
        await sleep(Math.min(100, end - Date.now()));
      }
      return text(`Waited ${seconds} second(s).`);
    }
    default:
      throw new ToolError(`Unknown computer action "${action}". Use one of: screenshot, left_click, right_click, double_click, triple_click, hover, left_click_drag, type, key, scroll, scroll_to, zoom, wait.`, 'bad_args');
  }
};

async function doScreenshot(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  await bringToFrontIfOwnWindow(ctx.session, tabId);
  const scale = args.scale !== undefined ? Math.min(1, Math.max(0.1, Number(args.scale))) : 1;
  const { shot, frame, image } = await screenshot(ctx.session, tabId, scale);
  const note = scale < 1 ? ` The image is shown at ${image.width}x${image.height}; give coordinates in the full ${frame.width}x${frame.height} frame.` : '';
  const content: Content[] = [
    { type: 'image', data: image.data, mimeType: image.mimeType },
    { type: 'text', text: `Screenshot of tab ${tabId} (${frame.width}x${frame.height}, imageId ${shot.id}). Coordinates for clicks use this ${frame.width}x${frame.height} frame.${note}` },
  ];
  return result(content, { tabId, imageId: shot.id, width: frame.width, height: frame.height });
}

async function doZoom(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  await bringToFrontIfOwnWindow(ctx.session, tabId);
  const region = args.region;
  if (!Array.isArray(region) || region.length !== 4 || !region.every((n: unknown) => typeof n === 'number'))
    throw new ToolError('zoom needs region [x0, y0, x1, y1] in screenshot pixels.', 'bad_args');
  const frame = await currentFrame(ctx.session, tabId);
  const a = toCss(frame, [Math.min(region[0], region[2]), Math.min(region[1], region[3])], 'region');
  const b = toCss(frame, [Math.max(region[0], region[2]), Math.max(region[1], region[3])], 'region');
  const cw = b.x - a.x;
  const ch = b.y - a.y;
  if (cw < 2 || ch < 2)
    throw new ToolError('The zoom region is too small.', 'bad_args');
  const settings = await getSettings();
  const vp = await viewport(tabId);
  // Render at up to 4x so small text gets real detail, then fit the image limits.
  const target = await frameFor(cw * 4, ch * 4);
  const clipScale = Math.min(4, Math.max(0.25, target.width / (cw * vp.dpr)));
  const out = await capture(tabId, { clip: { x: a.x, y: a.y, width: cw, height: ch, scale: clipScale }, width: target.width, height: target.height, format: settings.screenshot.format });
  const scale = args.scale !== undefined ? Math.min(1, Math.max(0.1, Number(args.scale))) : 1;
  const image = scale < 1 ? await resizeImage(out, Math.max(1, Math.round(out.width * scale)), Math.max(1, Math.round(out.height * scale))) : out;
  const shot = rememberShot(ctx.session, tabId, out);
  return result([
    { type: 'image', data: image.data, mimeType: image.mimeType },
    { type: 'text', text: `Zoomed into [${region.join(', ')}] of tab ${tabId}, shown at ${image.width}x${image.height} (imageId ${shot.id}). Coordinates for clicks still use the ${frame.width}x${frame.height} screenshot frame.` },
  ], { imageId: shot.id });
}

async function doClick(ctx: Ctx, args: Record<string, any>, action: string) {
  const tabId = await useTab(ctx, args);
  await bringToFrontIfOwnWindow(ctx.session, tabId);
  const point = await targetPoint(ctx, tabId, args);
  const target = await riskTarget(tabId, args, point);
  await checkRisk(ctx.session, target, action.replace('_', ' '), args.confirm === true);
  const before = (await chrome.tabs.get(tabId)).url;
  const what = point.desc ?? (await describeAt(tabId, point.x, point.y)) ?? '';
  void showWorking(ctx.session, tabId);
  void moveCursor(tabId, point.x, point.y, 'click');
  const button = action === 'right_click' ? 'right' : 'left';
  const clickCount = action === 'double_click' ? 2 : action === 'triple_click' ? 3 : 1;
  const r = await click(tabId, point.x, point.y, { button, clickCount, modifiers: parseModifiers(args.modifiers) });
  ctx.effect = { tabId, x: point.x, y: point.y, kind: 'click' };
  const notes: string[] = [];
  if (point.covered)
    notes.push(`Note: ${point.covered} was on top of the element, so it may have received the click instead.`);
  const d = debuggerFor(tabId);
  if (r.dialog || d.dialog)
    notes.push(`A JavaScript ${d.dialog?.type ?? ''} dialog opened: "${d.dialog?.message ?? ''}". Answer it with handle_dialog.`);
  else
    notes.push((await settleAfterAction(tabId, before)).trim());
  const verb = { left_click: 'Clicked', right_click: 'Right-clicked', double_click: 'Double-clicked', triple_click: 'Triple-clicked' }[action];
  return text(`${verb} ${what ? what + ' ' : ''}at (${point.shown[0]}, ${point.shown[1]}).${notes.filter(Boolean).length ? ' ' + notes.filter(Boolean).join(' ') : ''}`);
}

async function doHover(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  await bringToFrontIfOwnWindow(ctx.session, tabId);
  const point = await targetPoint(ctx, tabId, args);
  void moveCursor(tabId, point.x, point.y);
  await moveMouse(tabId, point.x, point.y, 3);
  ctx.effect = { tabId, x: point.x, y: point.y, kind: 'hover' };
  await sleep(300);
  const what = point.desc ?? (await describeAt(tabId, point.x, point.y));
  return text(`Moved the mouse over ${what || 'the page'} at (${point.shown[0]}, ${point.shown[1]}).`);
}

async function doDrag(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  await bringToFrontIfOwnWindow(ctx.session, tabId);
  const from = await targetPoint(ctx, tabId, args, 'start_coordinate');
  const to = await targetPoint(ctx, tabId, args, 'coordinate');
  void moveCursor(tabId, from.x, from.y);
  await drag(tabId, from, to);
  void moveCursor(tabId, to.x, to.y);
  ctx.effect = { tabId, x: from.x, y: from.y, x2: to.x, y2: to.y, kind: 'drag' };
  return text(`Dragged from (${from.shown[0]}, ${from.shown[1]}) to (${to.shown[0]}, ${to.shown[1]}).`);
}

async function focusedInfo(tabId: number): Promise<{ focused: string; url: string }> {
  try {
    const info = await callFrame<{ focused: string; url: string }>(tabId, 0, 'info');
    return info;
  } catch {
    return { focused: '', url: '' };
  }
}

async function doType(ctx: Ctx, args: Record<string, any>) {
  if (typeof args.text !== 'string')
    throw new ToolError('type needs text.', 'bad_args');
  const tabId = await useTab(ctx, args);
  await bringToFrontIfOwnWindow(ctx.session, tabId);
  void showWorking(ctx.session, tabId);
  await ensureAgent(tabId, [0]).catch(() => {});
  const before = await focusedInfo(tabId);
  // A line break in the text presses Enter, which can send or submit.
  if (/[\r\n]/.test(args.text))
    await checkRisk(ctx.session, await focusedTarget(tabId), 'type a line break (Enter) into', args.confirm === true);
  await typeText(tabId, args.text, () => checkContinue(ctx));
  ctx.effect = { tabId, kind: 'type' };
  const where = before.focused ? ` into ${before.focused}` : '';
  const warn = before.focused ? '' : ' Nothing seemed to have focus (unless it is inside a frame); click the field first if the text did not appear.';
  return text(`Typed ${args.text.length} character(s)${where}.${warn}`);
}

async function doKey(ctx: Ctx, args: Record<string, any>) {
  const keys = String(args.text ?? '').trim();
  if (!keys)
    throw new ToolError('key needs text, such as "Enter" or "ctrl+a".', 'bad_args');
  const tabId = await useTab(ctx, args);
  await bringToFrontIfOwnWindow(ctx.session, tabId);
  const chords = keys.split(/\s+/);
  const repeat = Math.min(100, Math.max(1, Math.round(Number(args.repeat ?? 1))));
  const before = (await chrome.tabs.get(tabId)).url;
  void showWorking(ctx.session, tabId);
  const checked = new Set<string>();
  for (let i = 0; i < repeat; i++) {
    for (const chord of chords) {
      checkContinue(ctx);
      // Enter or Space with any modifier (ctrl+Enter sends in many apps). Check what has focus right
      // before the press, since an earlier key such as Tab may have moved it.
      if (/(^|\+)(enter|return|kp_enter|space|numpadenter)$/i.test(chord)) {
        const target = await focusedTarget(tabId);
        const key = `${target.text}|${target.unreadable ? 1 : 0}`;
        if (!checked.has(key)) {
          await checkRisk(ctx.session, target, `press ${chord} on`, args.confirm === true);
          checked.add(key);
        }
      }
      await pressChord(tabId, chord);
    }
  }
  ctx.effect = { tabId, kind: 'key' };
  const d = debuggerFor(tabId);
  const after = d.dialog ? ` A JavaScript ${d.dialog.type} dialog opened: "${d.dialog.message}". Answer it with handle_dialog.` : await settleAfterAction(tabId, before);
  return text(`Pressed ${keys}${repeat > 1 ? ` ${repeat} times` : ''}.${after}`);
}

async function focusedTarget(tabId: number): Promise<RiskTarget> {
  try {
    return await followFrames(tabId, 'enterTarget');
  } catch (error: any) {
    if (error?.code === 'not_owned')
      throw error;
    return { text: '', role: '', unreadable: error?.code !== 'restricted' };
  }
}

async function doScroll(ctx: Ctx, args: Record<string, any>) {
  const tabId = await useTab(ctx, args);
  await bringToFrontIfOwnWindow(ctx.session, tabId);
  const frame = await currentFrame(ctx.session, tabId);
  let x = frame.cssWidth / 2;
  let y = frame.cssHeight / 2;
  if (args.ref) {
    const p = await resolveRefPoint(tabId, args.ref, false);
    x = p.x;
    y = p.y;
  } else if (args.coordinate !== undefined) {
    ({ x, y } = toCss(frame, args.coordinate));
  }
  const direction = String(args.scroll_direction ?? 'down');
  const amount = Math.min(20, Math.max(1, Number(args.scroll_amount ?? 3)));
  const delta = amount * 100;
  const [dx, dy] = direction === 'up' ? [0, -delta] : direction === 'down' ? [0, delta] : direction === 'left' ? [-delta, 0] : direction === 'right' ? [delta, 0] : [NaN, NaN];
  if (Number.isNaN(dx))
    throw new ToolError('scroll_direction must be up, down, left or right.', 'bad_args');
  await ensureAgent(tabId, [0]).catch(() => {});
  const before = await callFrame<{ scrollX: number; scrollY: number }>(tabId, 0, 'info').catch(() => undefined);
  void moveCursor(tabId, x, y);
  await wheel(tabId, x, y, dx, dy);
  await sleep(350);
  ctx.effect = { tabId, x, y, kind: 'scroll' };
  const after = await callFrame<{ scrollX: number; scrollY: number; scrollHeight: number; height: number }>(tabId, 0, 'info').catch(() => undefined);
  let where = '';
  if (after) {
    const moved = before && (before.scrollX !== after.scrollX || before.scrollY !== after.scrollY);
    where = moved
      ? ` The page is now scrolled to ${after.scrollX},${after.scrollY} (page height ${after.scrollHeight}, viewport ${after.height}).`
      : ' The page itself did not move; an inner scrollable area under that point may have scrolled, or the page is at its end.';
  }
  return text(`Scrolled ${direction} by ${amount} tick(s) at (${fromCss(frame, x, y).join(', ')}).${where}`);
}

async function doScrollTo(ctx: Ctx, args: Record<string, any>) {
  if (!args.ref)
    throw new ToolError('scroll_to needs a ref.', 'bad_args');
  const tabId = await useTab(ctx, args);
  const { frameId, ref } = parseRef(args.ref);
  const message = await callFrame<string>(tabId, frameId, 'scrollTo', ref);
  return text(message);
}

// ── forms and files ──

export const formInput: ToolFn = async (ctx, args) => {
  if (args.ref === undefined || args.value === undefined)
    throw new ToolError('form_input needs ref and value.', 'bad_args');
  const tabId = await useTab(ctx, args);
  const { frameId, ref } = parseRef(args.ref);
  void showWorking(ctx.session, tabId);
  const message = await callFrame<string>(tabId, frameId, 'formInput', ref, args.value);
  ctx.effect = { tabId, kind: 'input' };
  return text(message);
};

export const fileUpload: ToolFn = async (ctx, args) => {
  const files = args.files;
  if (!Array.isArray(files) || !files.length)
    throw new ToolError('No files were received. file_upload reads the paths on the agent side; call it through the aic MCP server or CLI.', 'bad_args');
  if (!args.ref)
    throw new ToolError('file_upload needs the ref of a file input.', 'bad_args');
  const tabId = await useTab(ctx, args);
  const { frameId, ref } = parseRef(args.ref);
  const message = await callFrame<string>(tabId, frameId, 'setFiles', ref, files.map((f: any) => ({ name: f.name, mimeType: f.mimeType, data: f.data, lastModified: f.lastModified })));
  ctx.effect = { tabId, kind: 'upload' };
  return text(message);
};

export const uploadImage: ToolFn = async (ctx, args) => {
  const shot = ctx.session.shots.find(s => s.id === args.imageId);
  if (!shot)
    throw new ToolError(`No screenshot with imageId "${args.imageId}". Take a screenshot (computer screenshot or zoom) and use the imageId it prints.`, 'bad_args');
  const tabId = await useTab(ctx, args);
  const ext = shot.mimeType === 'image/png' ? 'png' : 'jpg';
  let filename = typeof args.filename === 'string' && args.filename ? args.filename : `image.${ext}`;
  if (!/\.(png|jpe?g)$/i.test(filename))
    filename += `.${ext}`;
  const file = { name: filename, mimeType: shot.mimeType, data: shot.data };
  let message: string;
  if (args.ref) {
    const { frameId, ref } = parseRef(args.ref);
    message = await callFrame<string>(tabId, frameId, 'setFiles', ref, [file]);
  } else if (args.coordinate) {
    const frame = await currentFrame(ctx.session, tabId);
    const p = toCss(frame, args.coordinate);
    message = await callFrame<string>(tabId, 0, 'dropAt', p.x, p.y, [file]);
    ctx.effect = { tabId, x: p.x, y: p.y, kind: 'click' };
  } else {
    throw new ToolError('upload_image needs a ref or a coordinate.', 'bad_args');
  }
  return text(message);
};
