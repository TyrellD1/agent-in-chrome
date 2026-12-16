// What the MCP server and the CLI share: the browser tools that run on the agent side
// (browser selection, reading local files for uploads, writing images and GIFs to disk).

import fs from 'node:fs';
import path from 'node:path';
import type { ClientInfo, Content, SessionSpec, ToolResult } from '../shared/protocol.js';
import { BridgeError, BrowserSession, Connection, describeBrowser, discoverHosts, errorResult, hostInfo } from './client.js';
import { downloadsDir, expandHome, outputDir } from './paths.js';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.md': 'text/markdown', '.zip': 'application/zip', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.doc': 'application/msword', '.xml': 'application/xml',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export class AgentBridge {
  readonly session: BrowserSession;

  constructor(client: ClientInfo, spec: SessionSpec, selector?: string) {
    this.session = new BrowserSession(client, spec, selector ?? process.env.AIC_BROWSER);
  }

  cancel(): void {
    this.session.cancel();
  }

  async call(tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    try {
      switch (tool) {
        case 'list_connected_browsers': return await this.listBrowsers();
        case 'select_browser': return await this.selectBrowser(String(args.deviceId ?? ''));
        case 'switch_browser': return await this.switchBrowser();
        case 'file_upload': return await this.finish(tool, args, await this.session.call(tool, withFiles(args)));
        case 'browser_batch': return await this.finish(tool, args, await this.session.call(tool, prepareBatch(args)));
        default: return await this.finish(tool, args, await this.session.call(tool, args));
      }
    } catch (error) {
      return errorResult(error);
    }
  }

  private async listBrowsers(): Promise<ToolResult> {
    const hosts = discoverHosts();
    const rows = [];
    for (const host of hosts) {
      let info = host;
      try { info = await hostInfo(host); } catch {}
      if (!info.browser)
        continue;
      const b = info.browser;
      rows.push({
        deviceId: b.deviceId,
        name: b.name,
        platform: b.platform,
        profile: b.profile,
        extensionVersion: b.extensionVersion,
        isLocal: true,
        onThisComputer: true,
        inUse: this.session.browser?.deviceId === b.deviceId,
        sessions: b.sessions.length,
      });
    }
    if (!rows.length)
      return { content: [{ type: 'text', text: 'No browsers are connected. Start Chromium with the Agent in Chrome extension (see `aic doctor`).' }], structured: [] };
    const text = rows.map(r => `- ${r.name} (deviceId ${r.deviceId})${r.inUse ? ' [in use]' : ''}: ${r.platform}, extension ${r.extensionVersion}, ${r.sessions} session(s)`).join('\n');
    return { content: [{ type: 'text', text: `${rows.length} connected browser(s):\n${text}` }], structured: rows };
  }

  private async selectBrowser(deviceId: string): Promise<ToolResult> {
    const hosts = discoverHosts().filter(h => h.browser);
    const match = hosts.find(h => h.browser!.deviceId === deviceId || h.browser!.name === deviceId);
    if (!match)
      throw new BridgeError(`No connected browser has deviceId "${deviceId}". Call list_connected_browsers.`);
    this.session.select(match.browser!.deviceId);
    return { content: [{ type: 'text', text: `Selected ${describeBrowser(match)}.` }] };
  }

  private async switchBrowser(): Promise<ToolResult> {
    const hosts = discoverHosts().filter(h => h.browser);
    if (!hosts.length)
      throw new BridgeError('No browsers are connected.');
    const timeoutMs = 120_000;
    const connections: Connection[] = [];
    try {
      const winner = await new Promise<string>((resolve, reject) => {
        let left = hosts.length;
        for (const host of hosts) {
          Connection.open(host.socket).then(connection => {
            connections.push(connection);
            return connection.request({ type: 'pair', client: this.session.client, session: this.session.spec, timeoutMs }, timeoutMs + 5000);
          }).then(reply => {
            if (reply.type === 'hello')
              resolve(reply.browser.deviceId);
            else if (--left === 0)
              reject(new BridgeError('No browser accepted the connection request.'));
          }, () => {
            if (--left === 0)
              reject(new BridgeError('No browser accepted the connection request.'));
          });
        }
      });
      this.session.select(winner);
      const host = hosts.find(h => h.browser!.deviceId === winner)!;
      return { content: [{ type: 'text', text: `The user picked ${describeBrowser(host)}. It is selected for this session.` }] };
    } finally {
      for (const connection of connections)
        connection.close();
    }
  }

  /** Writes files and saved screenshots to disk, and turns them into text the agent can use. */
  private async finish(tool: string, args: Record<string, unknown>, result: ToolResult): Promise<ToolResult> {
    const content: Content[] = [];
    const saveImages = args.save_to_disk === true;
    for (const item of result.content) {
      if (item.type === 'file') {
        const target = resolveOutputPath(item.filename, typeof args.filename === 'string' ? args.filename : undefined);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.from(item.data, 'base64'));
        content.push({ type: 'text', text: `Saved ${item.mimeType === 'image/gif' ? 'GIF' : 'file'} to ${target} (${formatBytes(fs.statSync(target).size)}).` });
        continue;
      }
      content.push(item);
      if (item.type === 'image' && saveImages) {
        const ext = item.mimeType === 'image/png' ? 'png' : 'jpg';
        const target = path.join(outputDir(), `${tool === 'computer' ? String(args.action ?? 'image') : tool}-${timestamp()}.${ext}`);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, Buffer.from(item.data, 'base64'));
        content.push({ type: 'text', text: `Saved image to ${target}` });
      }
    }
    return { ...result, content };
  }
}

/**
 * Files from the browser go to the downloads folder (~/Downloads/agent-in-chrome by default), under a
 * plain file name. A requested name keeps only its last part, so a page or agent cannot write
 * anywhere else, and an existing file is never overwritten.
 */
function resolveOutputPath(suggested: string, requested?: string): string {
  const base = path.basename(String(requested || suggested)).replace(/[\x00-\x1f]/g, '').replace(/^\.+/, '') || path.basename(suggested) || 'download';
  const dir = downloadsDir();
  let target = path.join(dir, base);
  const ext = path.extname(base);
  for (let i = 2; fs.existsSync(target); i++)
    target = path.join(dir, `${base.slice(0, base.length - ext.length)}-${i}${ext}`);
  return target;
}

/** file_upload: read the files here, where the paths make sense, and send their bytes. */
function withFiles(args: Record<string, unknown>): Record<string, unknown> {
  const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
  if (!paths.length)
    throw new BridgeError('file_upload needs at least one path in "paths".');
  let total = 0;
  const files = paths.map(p => {
    const full = path.resolve(expandHome(p));
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      throw new BridgeError(`File not found: ${full}`);
    }
    if (!stat.isFile())
      throw new BridgeError(`Not a file: ${full}`);
    total += stat.size;
    if (total > MAX_UPLOAD_BYTES)
      throw new BridgeError(`The files add up to more than ${formatBytes(MAX_UPLOAD_BYTES)}. Upload fewer or smaller files.`);
    return {
      name: path.basename(full),
      path: full,
      mimeType: MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream',
      data: fs.readFileSync(full).toString('base64'),
      lastModified: stat.mtimeMs,
    };
  });
  return { ...args, files };
}

function prepareBatch(args: Record<string, unknown>): Record<string, unknown> {
  const actions = Array.isArray(args.actions) ? args.actions : [];
  return {
    ...args,
    actions: actions.map((action: any) => {
      if (action?.name === 'file_upload' && action.input)
        return { ...action, input: withFiles(action.input) };
      return action;
    }),
  };
}

export function formatBytes(n: number): string {
  if (n < 1024)
    return `${n} B`;
  if (n < 1024 * 1024)
    return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function timestamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
}
