// The native messaging host. Chromium starts it when the extension calls connectNative().
// It relays messages between local agents (over a Unix socket) and the extension (over stdin/stdout).

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { CHUNK_SIZE, HOST_TO_EXTENSION_MAX } from '../shared/protocol.js';
import type { BrowserInfo, ClientToHost, ExtensionToHost, HostInfo, HostToClient, HostToExtension } from '../shared/protocol.js';
import { VERSION, configDir, ensurePrivateDir, expandHome, socketDir, stateDir } from './paths.js';

export async function runNativeHost(): Promise<void> {
  const dir = socketDir();
  ensurePrivateDir(dir);
  cleanStaleSockets(dir);

  const logFile = path.join(stateDir(), 'host.log');
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  rotate(logFile);
  const log = (text: string) => {
    try { fs.appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${text}\n`); } catch {}
  };

  const socketPath = path.join(dir, `${process.pid}.sock`);
  const infoPath = path.join(dir, `${process.pid}.json`);
  const info: HostInfo = { pid: process.pid, socket: socketPath, startedAt: Date.now(), hostVersion: VERSION, testMode: process.env.AIC_TEST_MODE === '1' };
  log(`started; origin=${process.argv.find(a => a.startsWith('chrome-extension://')) ?? '?'} socket=${socketPath}`);

  // ── native messaging (stdin/stdout) ──

  const sendToExtension = (message: HostToExtension) => {
    const json = JSON.stringify(message);
    if (Buffer.byteLength(json) < HOST_TO_EXTENSION_MAX - 1024) {
      writeFrame(json);
      return;
    }
    // Chrome drops messages over 1 MB from a host, so big ones go in pieces.
    const id = randomUUID();
    const n = Math.ceil(json.length / CHUNK_SIZE);
    for (let i = 0; i < n; i++)
      writeFrame(JSON.stringify({ t: 'chunk', id, i, n, d: json.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) }));
  };

  const writeFrame = (json: string) => {
    const body = Buffer.from(json, 'utf8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    process.stdout.write(Buffer.concat([header, body]));
  };

  const clients = new Map<number, net.Socket>();
  let nextCid = 1;

  const sendToClient = (cid: number, message: HostToClient) => {
    const socket = clients.get(cid);
    if (socket && !socket.destroyed)
      socket.write(JSON.stringify(message) + '\n');
  };

  const writeInfo = () => {
    const tmp = infoPath + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
    fs.renameSync(tmp, infoPath);
  };

  const onExtensionMessage = (message: ExtensionToHost) => {
    switch (message.t) {
      case 'msg':
        sendToClient(message.cid, message.msg);
        break;
      case 'info':
        info.browser = message.browser as BrowserInfo;
        writeInfo();
        break;
      case 'spawn':
        spawnAgent(message, log).then(
          detail => sendToExtension({ t: 'spawned', taskId: message.taskId, ok: true, detail }),
          error => sendToExtension({ t: 'spawned', taskId: message.taskId, ok: false, detail: String(error?.message ?? error) }));
        break;
      case 'log':
        log(`[ext ${message.level}] ${message.text}`);
        break;
    }
  };

  let input = Buffer.alloc(0);
  process.stdin.on('data', (chunk: Buffer) => {
    input = Buffer.concat([input, chunk]);
    while (input.length >= 4) {
      const length = input.readUInt32LE(0);
      if (input.length < 4 + length)
        break;
      const body = input.subarray(4, 4 + length).toString('utf8');
      input = input.subarray(4 + length);
      try {
        onExtensionMessage(JSON.parse(body));
      } catch (error) {
        log(`bad message from extension: ${error}`);
      }
    }
  });

  const shutdown = (why: string) => {
    log(`exit: ${why}`);
    for (const socket of clients.values())
      socket.destroy();
    try { fs.unlinkSync(socketPath); } catch {}
    try { fs.unlinkSync(infoPath); } catch {}
    process.exit(0);
  };
  process.stdin.on('end', () => shutdown('browser closed the port'));
  process.stdin.on('error', () => shutdown('stdin error'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.stdout.on('error', () => shutdown('stdout error'));

  // ── local socket for agents ──

  try { fs.unlinkSync(socketPath); } catch {}
  const server = net.createServer(socket => {
    const cid = nextCid++;
    clients.set(cid, socket);
    let opened = false;
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', data => {
      buffer += data;
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim())
          continue;
        let message: ClientToHost;
        try {
          message = JSON.parse(line);
        } catch {
          socket.destroy();
          return;
        }
        if (message.type === 'info') {
          sendToClient(cid, { type: 'info', id: message.id, info });
        } else if (message.type === 'reload') {
          sendToClient(cid, { type: 'info', id: message.id, info });
          sendToExtension({ t: 'reload' });
        } else if (message.type === 'hello' || message.type === 'pair') {
          opened = true;
          sendToExtension({ t: 'open', cid, msg: message });
        } else if (!opened) {
          sendToClient(cid, { type: 'error', id: (message as { id: number }).id, error: 'Send hello first.' });
        } else {
          sendToExtension({ t: 'msg', cid, msg: message });
        }
      }
    });
    const closed = () => {
      if (!clients.has(cid))
        return;
      clients.delete(cid);
      if (opened)
        sendToExtension({ t: 'close', cid });
    };
    socket.on('close', closed);
    socket.on('error', closed);
  });
  server.listen(socketPath, () => {
    fs.chmodSync(socketPath, 0o600);
    writeInfo();
    sendToExtension({ t: 'host', info });
  });
  server.on('error', error => shutdown(`socket error: ${error}`));
}

function cleanStaleSockets(dir: string): void {
  for (const name of fs.readdirSync(dir)) {
    const match = /^(\d+)\.(sock|json)$/.exec(name);
    if (!match)
      continue;
    const pid = Number(match[1]);
    if (!isAlive(pid)) {
      try { fs.unlinkSync(path.join(dir, name)); } catch {}
    }
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

function rotate(file: string): void {
  try {
    if (fs.statSync(file).size > 1024 * 1024)
      fs.renameSync(file, file + '.1');
  } catch {}
}

// ── scheduled tasks: start an agent with a prompt ──
// Only agents named in ~/.config/agent-in-chrome/agents.json can be started, with the command
// written there. The extension only picks an agent by name and gives the prompt.

interface AgentConfig { command: string[]; cwd?: string; env?: Record<string, string> }

async function spawnAgent(message: Extract<ExtensionToHost, { t: 'spawn' }>, log: (s: string) => void): Promise<string> {
  const configPath = path.join(configDir(), 'agents.json');
  let agents: Record<string, AgentConfig>;
  try {
    agents = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch {
    throw new Error(`No agents configured. Add ${configPath} (see docs/SCHEDULED-TASKS.md).`);
  }
  const agent = agents[message.agent];
  if (!agent || !Array.isArray(agent.command) || !agent.command.length)
    throw new Error(`Agent "${message.agent}" is not in ${configPath}.`);
  const argv = agent.command.map(part => part.replaceAll('{prompt}', message.prompt).replaceAll('{session}', message.session));
  if (!agent.command.some(part => part.includes('{prompt}')))
    argv.push(message.prompt);
  const logDir = path.join(stateDir(), 'tasks');
  fs.mkdirSync(logDir, { recursive: true });
  const outPath = path.join(logDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${message.taskId}.log`);
  const out = fs.openSync(outPath, 'a');
  const child = spawn(argv[0], argv.slice(1), {
    cwd: agent.cwd ? expandHome(agent.cwd) : process.env.HOME,
    env: { ...process.env, ...agent.env, AIC_SESSION: message.session },
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
  log(`spawned agent ${message.agent} for task ${message.taskId}: pid ${child.pid}, log ${outPath}`);
  return `Started ${message.agent} (pid ${child.pid}). Log: ${outPath}`;
}
