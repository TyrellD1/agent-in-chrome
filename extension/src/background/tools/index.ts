import type { Content, ToolResult } from '../../../../src/shared/protocol';
import { record, summarize } from '../activity';
import { captureFrame } from '../gif';
import { showWorking } from '../indicator';
import type { Session } from '../sessions';
import { errorResult, ToolError } from '../util';
import type { Ctx, ToolFn } from './common';
import { computer, fileUpload, formInput, uploadImage } from './computer';
import { javascriptTool, readConsole, readNetwork } from './devtools';
import { gifCreator } from './gif';
import { find, getPageText, readPage } from './read';
import { handleDialog, navigate, resizeWindow, sessionEnd, sessionInfo, tabsClose, tabsContext, tabsCreate } from './tabs';
import { makeWorkflowRun, workflowGet, workflowsList } from './workflows';
import { checkContinue } from './common';
import { debugTool } from './debug';

const browserBatch: ToolFn = async (ctx, args) => {
  const actions = args.actions;
  if (!Array.isArray(actions) || !actions.length)
    throw new ToolError('browser_batch needs a non-empty "actions" array of {name, input}.', 'bad_args');
  const content: Content[] = [];
  for (let i = 0; i < actions.length; i++) {
    const item = actions[i] ?? {};
    const name = String(item.name ?? '');
    if (name === 'browser_batch')
      throw new ToolError('browser_batch cannot be nested.', 'bad_args');
    checkContinue(ctx);
    const r = await runTool(ctx.session, name, item.input ?? {}, { inBatch: true, cancelGen: ctx.cancelGen });
    content.push({ type: 'text', text: `[${i + 1}/${actions.length}] ${name}${item.input?.action ? ` ${item.input.action}` : ''}:` });
    content.push(...r.content);
    if (r.isError) {
      content.push({ type: 'text', text: `Batch stopped at step ${i + 1} of ${actions.length} because of the error above.` });
      return { content, isError: true };
    }
  }
  return { content };
};

const TOOLS: Record<string, ToolFn> = {
  tabs_context_mcp: tabsContext,
  tabs_create_mcp: tabsCreate,
  tabs_close_mcp: tabsClose,
  navigate,
  read_page: readPage,
  find,
  get_page_text: getPageText,
  computer,
  form_input: formInput,
  javascript_tool: javascriptTool,
  read_console_messages: readConsole,
  read_network_requests: readNetwork,
  gif_creator: gifCreator,
  upload_image: uploadImage,
  file_upload: fileUpload,
  resize_window: resizeWindow,
  handle_dialog: handleDialog,
  browser_batch: browserBatch,
  workflows_list: workflowsList,
  workflow_get: workflowGet,
  workflow_run: makeWorkflowRun((ctx, name, args) => { checkContinue(ctx); return runTool(ctx.session, name, args, { inBatch: true, cancelGen: ctx.cancelGen }); }),
  _session_info: sessionInfo,
  _session_end: sessionEnd,
  _debug: debugTool,
};

/** Tools that work while a session is stopped. */
const ALWAYS_ALLOWED = new Set(['tabs_context_mcp', '_session_info', '_session_end', '_debug', 'read_console_messages', 'read_network_requests', 'workflows_list', 'workflow_get']);
/** Tools whose effect is worth a GIF frame. */
const VISUAL = new Set(['computer', 'navigate', 'form_input', 'tabs_create_mcp', 'file_upload', 'upload_image', 'handle_dialog']);

export function hasTool(name: string): boolean {
  return name in TOOLS;
}

async function runTool(session: Session, name: string, args: Record<string, any>, options: { inBatch?: boolean; cancelGen?: number } = {}): Promise<ToolResult> {
  const fn = TOOLS[name];
  if (!fn)
    return errorResult(new ToolError(`Unknown tool "${name}".`));
  const gifWindDown = name === 'gif_creator' && (args?.action === 'stop_recording' || args?.action === 'clear');
  if (session.stopped && !ALWAYS_ALLOWED.has(name) && !gifWindDown)
    return errorResult(new ToolError(`The user stopped this agent session in the browser (${session.stopped}). Do not continue with browser actions; ask your user what to do. They can resume it from the Agent in Chrome toolbar button.`, 'stopped'));
  const ctx: Ctx = { session, inBatch: options.inBatch, cancelGen: options.cancelGen ?? session.cancelGen };
  const started = Date.now();
  session.lastActivity = started;
  let r: ToolResult;
  try {
    r = await fn(ctx, args ?? {});
  } catch (error) {
    r = errorResult(error);
  }
  const tabId = ctx.effect?.tabId;
  if (name !== 'browser_batch' && name !== 'workflow_run' && !name.startsWith('_')) {
    record({ time: started, session: session.title, color: session.color, tool: name, summary: summarize(name, args ?? {}), ok: !r.isError, ms: Date.now() - started, tabId });
  }
  if (tabId !== undefined && !r.isError && name !== 'tabs_close_mcp') {
    if (name !== 'read_console_messages' && name !== 'read_network_requests')
      void showWorking(session, tabId);
    const zoomOrWait = name === 'computer' && (args.action === 'zoom' || args.action === 'wait');
    if (session.gif.recording && VISUAL.has(name) && !zoomOrWait) {
      const e = ctx.effect!;
      await captureFrame(session, tabId, { kind: e.kind ?? name, label: summarize(name, args ?? {}), x: e.x, y: e.y, x2: e.x2, y2: e.y2 }).catch(() => {});
    }
  }
  return r;
}

/** Entry point for calls from agents: one call at a time per session. */
export function callTool(session: Session, name: string, args: Record<string, any>): Promise<ToolResult> {
  return session.run(() => runTool(session, name, args));
}
