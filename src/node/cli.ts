// The `aic` command line. Each browser command is one tool call in a persistent named session
// (default "cli", or $AIC_SESSION), so tabs and refs carry over between commands.

import fs from 'node:fs';
import path from 'node:path';
import type { ToolResult } from '../shared/protocol.js';
import { TOOLS } from '../shared/tools.js';
import { AgentBridge, timestamp } from './agent.js';
import { describeBrowser, discoverHosts, hostInfo, reloadExtension } from './client.js';
import { outputDir, VERSION } from './paths.js';
import { runDoctor, runInstall } from './install.js';

interface Parsed { positional: string[]; flags: Record<string, string | boolean> }

const SHORT: Record<string, string> = { i: 'interactive', s: 'session', t: 'tab', j: 'json', o: 'out', b: 'browser', h: 'help' };
const BOOLEAN_FLAGS = new Set(['interactive', 'json', 'help', 'right', 'double', 'triple', 'errors', 'clear', 'create', 'force', 'download', 'background', 'resume', 'raw', 'all', 'confirm', 'close-tabs', 'no-image', 'png']);

export function parseArgs(argv: string[]): Parsed {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--') || (arg.startsWith('-') && arg.length === 2 && !/^-\d/.test(arg))) {
      let key = arg.startsWith('--') ? arg.slice(2) : SHORT[arg.slice(1)] ?? arg.slice(1);
      let value: string | boolean | undefined;
      const eq = key.indexOf('=');
      if (eq >= 0) {
        value = key.slice(eq + 1);
        key = key.slice(0, eq);
      } else if (BOOLEAN_FLAGS.has(key)) {
        value = true;
      } else if (i + 1 < argv.length) {
        value = argv[++i];
      } else {
        value = true;
      }
      flags[key] = value;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const HELP = `aic ${VERSION} — Agent in Chrome: drive your real browser from any agent.

Usage: aic <command> [arguments] [--session NAME] [--tab ID] [--json]

Setup
  doctor                      Check the install and the connection
  reload                      Reload the extension in every connected browser (after installing a new build)
  install [--browser chromium|chrome|brave] [--extension-dir DIR]
                              Write the native messaging host for this user
  browsers                    List connected browsers
  mcp [--session NAME] [--resume] [--browser ID] [--placement window|tab]
                              Run the MCP server on stdio
  native-host                 (Started by the browser, not by you)

Tabs and pages
  tabs [--create]             List this session's tabs (create one if none)
  new [URL] [--background]    Open a tab in the session's group
  close TAB                   Close a tab
  go URL | back | forward     Navigate the current tab ("open" and "navigate" work too)
  read [-i] [--depth N] [--ref REF] [--max N]
                              Page outline with refs (-i: interactive elements only)
  find QUERY                  Find elements by description
  text [--max N]              Readable page text

Acting
  click REF|X Y [--right|--double|--triple] [--mods ctrl+shift]
  hover REF|X Y
  drag X1 Y1 X2 Y2
  type TEXT                   Type into the focused element
  key KEYS [--repeat N]       e.g. aic key Enter, aic key ctrl+a Backspace
  scroll [down|up|left|right] [TICKS] [--at X,Y] [--ref REF]
  scroll-to REF
  fill REF VALUE              Set a form field (text, select, checkbox true/false)
  upload REF FILE...          Put files into a file input
  upload-image IMAGE_ID REF   Upload a screenshot by id
  wait SECONDS
  dialog accept|dismiss [TEXT]
  resize WIDTH HEIGHT

Looking and debugging
  shot [--out FILE] [--scale S]        Screenshot (prints the file path)
  zoom X0 Y0 X1 Y1 [--out FILE]        Detailed capture of a region
  js CODE | -                          Run JavaScript in the page (- reads stdin)
  console [--pattern RE] [--errors] [--limit N] [--clear]
  network [--pattern TEXT] [--limit N] [--clear]
  gif start|stop|clear|export [FILE]   Record the session as a GIF

More
  batch JSON|-                Run [{"name":..., "input":...}, ...] in one call
  workflows                   Recorded workflows; workflow ID shows one; run-workflow ID [--param k=v]
  session [info|end]          Show or end this CLI session (end turns its group grey)
  call TOOL [JSON]            Call any tool with JSON arguments
  tools [NAME]                List tools or show one tool's parameters

Environment: AIC_SESSION (session name), AIC_BROWSER (deviceId), AIC_SOCKET_DIR.`;

export async function runCli(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv);
  const command = positional.shift();
  if (!command || flags.help && !command || command === 'help' || command === '--help') {
    console.log(HELP);
    return 0;
  }
  if (command === 'version' || command === '--version') {
    console.log(VERSION);
    return 0;
  }
  if (command === 'install')
    return runInstall(flags);
  if (command === 'doctor' || command === 'status')
    return runDoctor();
  if (command === 'tools')
    return showTools(positional[0]);
  if (command === 'reload') {
    const hosts = discoverHosts();
    if (!hosts.length) {
      console.log('No browsers connected.');
      return 1;
    }
    for (const host of hosts) {
      await reloadExtension(host);
      console.log(`Reloaded Agent in Chrome in ${describeBrowser(host)}.`);
    }
    return 0;
  }
  if (command === 'browsers') {
    const hosts = discoverHosts();
    if (!hosts.length) {
      console.log('No browsers connected.');
      return 1;
    }
    for (const host of hosts) {
      const info = await hostInfo(host).catch(() => host);
      console.log(`${describeBrowser(info)}${info.browser ? `, ${info.browser.sessions.length} session(s)` : ''}`);
    }
    return 0;
  }

  const sessionName = String(flags.session ?? process.env.AIC_SESSION ?? 'cli');
  const bridge = new AgentBridge(
    { name: 'aic-cli', kind: 'cli', version: VERSION, pid: process.pid },
    { id: `cli:${sessionName}`, name: sessionName, persistent: true, resume: true, placement: flags.placement as 'window' | 'tab' | undefined },
    typeof flags.browser === 'string' ? flags.browser : undefined,
  );

  const tab = flags.tab !== undefined ? Number(flags.tab) : undefined;
  const withTab = (args: Record<string, unknown>) => (tab !== undefined ? { ...args, tabId: tab } : args);
  const num = (v: unknown) => (v === undefined || v === true ? undefined : Number(v));

  let tool: string;
  let args: Record<string, unknown> = {};
  const p = positional;
  const pointArgs = (from: string[]): Record<string, unknown> => {
    if (from.length >= 2 && isNumber(from[0]) && isNumber(from[1]))
      return { coordinate: [Number(from[0]), Number(from[1])] };
    if (from.length >= 1)
      return { ref: from[0] };
    throw new UsageError('Give a ref (ref_12) or coordinates (X Y).');
  };

  switch (command) {
    case 'tabs': tool = 'tabs_context_mcp'; args = { createIfEmpty: !!flags.create }; break;
    case 'new': tool = 'tabs_create_mcp'; args = { url: p[0], background: !!flags.background }; break;
    case 'close': tool = 'tabs_close_mcp'; args = { tabId: Number(p[0] ?? tab) }; break;
    case 'go': case 'open': case 'navigate': tool = 'navigate'; args = withTab({ url: required(p[0], 'URL'), force: !!flags.force }); break;
    case 'back': case 'forward': tool = 'navigate'; args = withTab({ url: command }); break;
    case 'read': case 'snapshot':
      tool = 'read_page';
      args = withTab({ filter: flags.interactive ? 'interactive' : 'all', depth: num(flags.depth), ref_id: flags.ref, max_chars: num(flags.max) });
      break;
    case 'find': tool = 'find'; args = withTab({ query: required(p.join(' '), 'QUERY') }); break;
    case 'text': tool = 'get_page_text'; args = withTab({ max_chars: num(flags.max) }); break;
    case 'click': {
      const action = flags.right ? 'right_click' : flags.double ? 'double_click' : flags.triple ? 'triple_click' : 'left_click';
      tool = 'computer'; args = withTab({ action, ...pointArgs(p), modifiers: flags.mods, confirm: flags.confirm || undefined });
      break;
    }
    case 'hover': tool = 'computer'; args = withTab({ action: 'hover', ...pointArgs(p) }); break;
    case 'drag':
      if (p.length < 4 || !p.slice(0, 4).every(isNumber))
        throw new UsageError('drag X1 Y1 X2 Y2');
      tool = 'computer'; args = withTab({ action: 'left_click_drag', start_coordinate: [Number(p[0]), Number(p[1])], coordinate: [Number(p[2]), Number(p[3])] });
      break;
    case 'type': tool = 'computer'; args = withTab({ action: 'type', text: required(p.join(' '), 'TEXT') }); break;
    case 'key': case 'press': tool = 'computer'; args = withTab({ action: 'key', text: required(p.join(' '), 'KEYS'), repeat: num(flags.repeat), confirm: flags.confirm || undefined }); break;
    case 'scroll': {
      const direction = p[0] && !isNumber(p[0]) ? p[0] : 'down';
      const amount = p.find(isNumber);
      const at = typeof flags.at === 'string' ? flags.at.split(/[ ,]/).map(Number) : undefined;
      tool = 'computer'; args = withTab({ action: 'scroll', scroll_direction: direction, scroll_amount: amount ? Number(amount) : undefined, coordinate: at, ref: flags.ref });
      break;
    }
    case 'scroll-to': tool = 'computer'; args = withTab({ action: 'scroll_to', ref: required(p[0], 'REF') }); break;
    case 'wait': tool = 'computer'; args = withTab({ action: 'wait', duration: Number(p[0] ?? 1) }); break;
    case 'shot': case 'screenshot': tool = 'computer'; args = withTab({ action: 'screenshot', scale: num(flags.scale) }); break;
    case 'zoom':
      if (p.length < 4 || !p.slice(0, 4).every(isNumber))
        throw new UsageError('zoom X0 Y0 X1 Y1');
      tool = 'computer'; args = withTab({ action: 'zoom', region: p.slice(0, 4).map(Number), scale: num(flags.scale) });
      break;
    case 'fill': tool = 'form_input'; args = withTab({ ref: required(p[0], 'REF'), value: coerce(required(p.slice(1).join(' '), 'VALUE')), confirm: flags.confirm || undefined }); break;
    case 'upload': tool = 'file_upload'; args = withTab({ ref: required(p[0], 'REF'), paths: p.slice(1).map(f => path.resolve(f)) }); break;
    case 'upload-image': tool = 'upload_image'; args = withTab({ imageId: required(p[0], 'IMAGE_ID'), ref: p[1], filename: flags.filename }); break;
    case 'resize': tool = 'resize_window'; args = withTab({ width: Number(p[0]), height: Number(p[1]) }); break;
    case 'dialog': tool = 'handle_dialog'; args = withTab({ accept: p[0] !== 'dismiss' && p[0] !== 'cancel', promptText: p.slice(1).join(' ') || undefined }); break;
    case 'js': case 'eval': {
      const code = p[0] === '-' ? fs.readFileSync(0, 'utf8') : p.join(' ');
      tool = 'javascript_tool'; args = withTab({ action: 'javascript_exec', text: required(code, 'CODE') });
      break;
    }
    case 'console': tool = 'read_console_messages'; args = withTab({ pattern: flags.pattern, onlyErrors: !!flags.errors, limit: num(flags.limit), clear: !!flags.clear }); break;
    case 'network': tool = 'read_network_requests'; args = withTab({ urlPattern: flags.pattern, limit: num(flags.limit), clear: !!flags.clear }); break;
    case 'gif': {
      const sub = p[0] ?? 'export';
      const action = ({ start: 'start_recording', stop: 'stop_recording', export: 'export', clear: 'clear' } as Record<string, string>)[sub];
      if (!action)
        throw new UsageError('gif start|stop|export [FILE]|clear');
      tool = 'gif_creator'; args = withTab({ action, filename: p[1] ? path.resolve(p[1]) : undefined, download: !!flags.download });
      break;
    }
    case 'batch': {
      const json = p[0] === '-' || !p[0] ? fs.readFileSync(0, 'utf8') : p.join(' ');
      const parsed = JSON.parse(json);
      tool = 'browser_batch'; args = { actions: Array.isArray(parsed) ? parsed : parsed.actions };
      break;
    }
    case 'workflows': tool = 'workflows_list'; break;
    case 'workflow': tool = 'workflow_get'; args = { id: required(p[0], 'ID') }; break;
    case 'run-workflow': {
      const params: Record<string, string> = {};
      for (const [k, v] of Object.entries(flags)) {
        if (k === 'param' && typeof v === 'string') {
          const eq = v.indexOf('=');
          params[v.slice(0, eq)] = v.slice(eq + 1);
        }
      }
      tool = 'workflow_run'; args = withTab({ id: required(p[0], 'ID'), params });
      break;
    }
    case 'session': tool = p[0] === 'end' ? '_session_end' : '_session_info'; args = { closeTabs: !!flags['close-tabs'] }; break;
    case 'call': tool = required(p[0], 'TOOL'); args = withTab(p[1] ? JSON.parse(p.slice(1).join(' ')) : {}); break;
    default:
      console.error(`Unknown command "${command}". Run aic help.`);
      return 2;
  }

  const result = await bridge.call(tool, stripUndefined(args));
  bridge.session.disconnect();
  printResult(result, flags, command);
  return result.isError ? 1 : 0;
}

function printResult(result: ToolResult, flags: Record<string, string | boolean>, command: string): void {
  if (flags.json) {
    const out = result.structured ?? result.content.map(c => (c.type === 'image' ? { type: 'image', mimeType: c.mimeType, bytes: Math.round(c.data.length * 0.75) } : c));
    console.log(JSON.stringify(out, null, 2));
  }
  let imageIndex = 0;
  for (const item of result.content) {
    if (item.type === 'text') {
      if (!flags.json)
        (result.isError ? console.error : console.log)(item.text);
    } else if (item.type === 'image') {
      const ext = item.mimeType === 'image/png' ? 'png' : 'jpg';
      let target = typeof flags.out === 'string' ? path.resolve(flags.out) : path.join(outputDir(), `${command}-${timestamp()}.${ext}`);
      if (imageIndex > 0)
        target = target.replace(/(\.\w+)?$/, `-${imageIndex}$1`);
      imageIndex++;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, Buffer.from(item.data, 'base64'));
      console.log(`Image: ${target}`);
    }
  }
}

function showTools(name?: string): number {
  if (name) {
    const tool = TOOLS.find(t => t.name === name);
    if (!tool) {
      console.error(`No tool named ${name}.`);
      return 1;
    }
    console.log(`${tool.name}\n\n${tool.description}\n\nParameters:\n${JSON.stringify(tool.inputSchema, null, 2)}`);
    return 0;
  }
  for (const tool of TOOLS)
    console.log(`${tool.name.padEnd(26)} ${tool.description.split('\n')[0].slice(0, 100)}`);
  return 0;
}

class UsageError extends Error {}

function required(value: string | undefined, what: string): string {
  if (value === undefined || value === '')
    throw new UsageError(`Missing ${what}.`);
  return value;
}

function isNumber(value: string): boolean {
  return value !== '' && !Number.isNaN(Number(value));
}

function coerce(value: string): string | boolean | number {
  if (value === 'true')
    return true;
  if (value === 'false')
    return false;
  return value;
}

function stripUndefined(args: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined && v !== ''));
}

export { UsageError };
