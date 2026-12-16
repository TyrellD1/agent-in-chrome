// Finds running browsers and talks to their native hosts over Unix sockets.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { BrowserInfo, ClientInfo, ClientToHost, HostInfo, HostToClient, SessionSpec, ToolResult } from '../shared/protocol.js';
import { socketDir } from './paths.js';
import { isAlive } from './host.js';

export class BridgeError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

/** Every browser with a running host, read from the info files next to the sockets. */
export function discoverHosts(): HostInfo[] {
  const dir = socketDir();
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const hosts: HostInfo[] = [];
  for (const name of names) {
    const match = /^(\d+)\.json$/.exec(name);
    if (!match || !isAlive(Number(match[1])))
      continue;
    try {
      const info = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')) as HostInfo;
      if (fs.existsSync(info.socket))
        hosts.push(info);
    } catch {}
  }
  return hosts.sort((a, b) => a.startedAt - b.startedAt);
}

export function describeBrowser(host: HostInfo): string {
  const b = host.browser;
  if (!b)
    return `pid ${host.pid} (extension has not said hello yet)`;
  return `${b.name} — deviceId ${b.deviceId}${b.profile ? `, profile ${b.profile}` : ''}, extension ${b.extensionVersion}`;
}

/** Picks the browser to use: a deviceId or name if given, otherwise the only one running. */
export function pickHost(selector?: string): HostInfo {
  const hosts = discoverHosts().filter(h => h.browser);
  if (!hosts.length) {
    throw new BridgeError(
      'No browser with the Agent in Chrome extension is connected. Start Chromium with the extension loaded '
      + '(run `aic doctor` to check the install).', 'no_browser');
  }
  if (selector) {
    const match = hosts.find(h => h.browser!.deviceId === selector || h.browser!.name === selector || String(h.pid) === selector);
    if (!match)
      throw new BridgeError(`No connected browser matches "${selector}". Connected: ${hosts.map(describeBrowser).join('; ')}`, 'no_match');
    return match;
  }
  if (hosts.length > 1) {
    throw new BridgeError(
      `${hosts.length} browsers are connected and none is selected. Call list_connected_browsers and then select_browser `
      + `(or set AIC_BROWSER). Connected: ${hosts.map(describeBrowser).join('; ')}`, 'many_browsers');
  }
  return hosts[0];
}

type Pending = { resolve: (m: HostToClient) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout };

/** One socket connection to one host. */
export class Connection extends EventEmitter {
  private socket: net.Socket;
  private buffer = '';
  private pending = new Map<number, Pending>();
  private nextId = 1;
  closed = false;

  private constructor(socket: net.Socket) {
    super();
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', data => this.onData(data as unknown as string));
    socket.on('close', () => this.onClose());
    socket.on('error', () => this.onClose());
  }

  static open(socketPath: string): Promise<Connection> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(socketPath);
      socket.once('connect', () => resolve(new Connection(socket)));
      socket.once('error', error => reject(new BridgeError(`Cannot connect to ${socketPath}: ${error.message}`, 'connect_failed')));
    });
  }

  private onData(data: string): void {
    this.buffer += data;
    let newline: number;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (!line.trim())
        continue;
      const message = JSON.parse(line) as HostToClient;
      if (message.type === 'event') {
        this.emit('event', message);
        continue;
      }
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        pending.resolve(message);
      }
    }
  }

  private onClose(): void {
    if (this.closed)
      return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeError('The browser connection closed (was the browser or extension restarted?).', 'disconnected'));
    }
    this.pending.clear();
    this.emit('close');
  }

  request(message: DistributiveOmit<ClientToHost, 'id'>, timeoutMs = 120_000): Promise<HostToClient> {
    if (this.closed)
      return Promise.reject(new BridgeError('The browser connection is closed.', 'disconnected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError(`The browser did not answer within ${Math.round(timeoutMs / 1000)}s.`, 'timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.socket.write(JSON.stringify({ ...message, id }) + '\n');
    });
  }

  /** Sends a message that gets no reply. */
  notify(message: DistributiveOmit<ClientToHost, 'id'>): void {
    if (!this.closed)
      this.socket.write(JSON.stringify({ ...message, id: this.nextId++ }) + '\n');
  }

  close(): void {
    this.socket.end();
    this.socket.destroy();
  }
}

type DistributiveOmit<T, K extends keyof any> = T extends any ? Omit<T, K> : never;

export async function hostInfo(host: HostInfo): Promise<HostInfo> {
  const connection = await Connection.open(host.socket);
  try {
    const reply = await connection.request({ type: 'info' }, 5000);
    if (reply.type !== 'info')
      throw new BridgeError('Unexpected reply to info');
    return reply.info;
  } finally {
    connection.close();
  }
}

/** Asks the browser's extension to reload itself, for example after installing a new build. */
export async function reloadExtension(host: HostInfo): Promise<void> {
  const connection = await Connection.open(host.socket);
  try {
    const reply = await connection.request({ type: 'reload' }, 5000);
    if (reply.type !== 'info')
      throw new BridgeError('Unexpected reply to reload');
  } finally {
    connection.close();
  }
}

/**
 * A session with one browser. Opens the socket on first use and reopens it after a disconnect,
 * sending the same session spec so the extension gives back the same tabs.
 */
export class BrowserSession {
  private connection?: Connection;
  private connecting?: Promise<Connection>;
  browser?: BrowserInfo;
  host?: HostInfo;
  selector?: string;

  constructor(readonly client: ClientInfo, public spec: SessionSpec, selector?: string) {
    this.selector = selector;
  }

  select(selector: string | undefined): void {
    this.selector = selector;
    this.disconnect();
  }

  /** Asks the browser to stop the call that is running now. */
  cancel(): void {
    this.connection?.notify({ type: 'cancel' });
  }

  disconnect(): void {
    this.connection?.close();
    this.connection = undefined;
    this.connecting = undefined;
  }

  private async connect(): Promise<Connection> {
    if (this.connection && !this.connection.closed)
      return this.connection;
    if (!this.connecting) {
      this.connecting = (async () => {
        const host = pickHost(this.selector);
        const connection = await Connection.open(host.socket);
        const reply = await connection.request({ type: 'hello', client: this.client, session: this.spec }, 15_000);
        if (reply.type === 'error')
          throw new BridgeError(reply.error, reply.code);
        if (reply.type !== 'hello')
          throw new BridgeError('Unexpected reply to hello');
        this.browser = reply.browser;
        this.host = host;
        this.connection = connection;
        connection.on('close', () => {
          if (this.connection === connection)
            this.connection = undefined;
        });
        return connection;
      })().finally(() => { this.connecting = undefined; });
    }
    return this.connecting;
  }

  async call(tool: string, args: Record<string, unknown>, timeoutMs = 180_000): Promise<ToolResult> {
    let connection: Connection;
    try {
      connection = await this.connect();
    } catch (error) {
      return errorResult(error);
    }
    try {
      const reply = await connection.request({ type: 'call', tool, args }, timeoutMs);
      if (reply.type === 'result')
        return reply.result;
      if (reply.type === 'error')
        return errorResult(new BridgeError(reply.error, reply.code));
      return errorResult(new Error('Unexpected reply'));
    } catch (error) {
      return errorResult(error);
    }
  }
}

export function errorResult(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}
