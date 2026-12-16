// Test harness: starts a throwaway headless Chromium with the built extension and a native host
// installed into its own user data dir, plus a local web server for fixtures. Nothing touches the
// user's real browser profile.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const aic = path.join(root, 'dist', 'aic.mjs');
const extensionDir = path.join(root, 'dist', 'extension');
const fixtures = path.join(root, 'test', 'fixtures');
const NATIVE_HOST_NAME = 'com.tyrelld1.agent_in_chrome';
const EXTENSION_ID = 'ejmmjbaancakjolpcpiffglaeldpmead';

export function chromiumPath() {
  for (const p of [process.env.AIC_TEST_CHROMIUM, '/usr/lib/chromium/chromium', '/usr/bin/chromium', '/usr/bin/google-chrome'].filter(Boolean)) {
    if (fs.existsSync(p))
      return p;
  }
  throw new Error('Chromium not found; set AIC_TEST_CHROMIUM');
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 15000, interval = 100, message = 'condition' } = {}) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last)
        return last;
    } catch (e) {
      last = e;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${message}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** Static server for test/fixtures plus a few dynamic routes. */
export async function startServer() {
  const log = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    log.push({ method: req.method, path: url.pathname });
    if (url.pathname === '/api/echo') {
      let body = '';
      req.on('data', c => body += c);
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
        res.end(JSON.stringify({ method: req.method, query: Object.fromEntries(url.searchParams), body }));
      });
      return;
    }
    if (url.pathname === '/api/fail') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end('nope');
      return;
    }
    if (url.pathname === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end('<title>Slow</title><h1>Slow page</h1>');
      }, Number(url.searchParams.get('ms') ?? 1500));
      return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(302, { location: url.searchParams.get('to') ?? '/' });
      res.end();
      return;
    }
    if (url.pathname === '/upload' && req.method === 'POST') {
      let size = 0;
      req.on('data', c => size += c.length);
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.end(`<title>Uploaded</title><p id="size">${size}</p>`);
      });
      return;
    }
    let file = path.join(fixtures, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
    if (!file.startsWith(fixtures) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404, { 'content-type': 'text/html' });
      res.end('<title>Not found</title>404');
      return;
    }
    const type = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png', '.css': 'text/css', '.json': 'application/json' }[path.extname(file)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type + (type.startsWith('text') ? '; charset=utf-8' : '') });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return {
    port,
    log,
    /** Same server, two origins: 127.0.0.1 and localhost. */
    url: (p = '/') => `http://127.0.0.1:${port}${p}`,
    otherOrigin: (p = '/') => `http://localhost:${port}${p}`,
    close: () => new Promise(r => { server.closeAllConnections?.(); server.close(r); }),
  };
}

/** A throwaway headless Chromium with the extension and the native host. */
export async function startBrowser({ name = 'test', headless = process.env.AIC_TEST_HEADED !== '1', env = {}, extraExtensions = [], extraArgs = [] } = {}) {
  const base = fs.mkdtempSync(path.join(process.env.AIC_TEST_TMP || os.tmpdir(), `aic-${name}-`));
  const udd = path.join(base, 'udd');
  const sockDir = path.join(base, 'sock');
  const binDir = path.join(base, 'bin');
  const stateDir = path.join(base, 'state');
  fs.mkdirSync(path.join(udd, 'NativeMessagingHosts'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  const hostEnv = { AIC_SOCKET_DIR: sockDir, AIC_TEST_MODE: '1', XDG_STATE_HOME: stateDir, XDG_CONFIG_HOME: path.join(base, 'config'), ...env };
  const wrapper = path.join(binDir, 'native-host');
  const exports = Object.entries(hostEnv).map(([k, v]) => `export ${k}='${String(v).replace(/'/g, `'\\''`)}'`).join('\n');
  fs.writeFileSync(wrapper, `#!/bin/sh\n${exports}\nexec '${process.execPath}' '${aic}' native-host "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(udd, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`), JSON.stringify({
    name: NATIVE_HOST_NAME, description: 'test', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  }));
  const args = [
    `--user-data-dir=${udd}`,
    `--load-extension=${[extensionDir, ...extraExtensions].join(',')}`,
    `--disable-extensions-except=${[extensionDir, ...extraExtensions].join(',')}`,
    '--no-first-run', '--no-default-browser-check', '--disable-sync', '--disable-background-networking',
    '--disable-component-update', '--disable-features=Translate,MediaRouter,OptimizationHints', '--password-store=basic',
    '--use-mock-keychain', '--window-size=1280,900', '--disable-gpu',
    ...extraArgs,
  ];
  if (headless)
    args.push('--headless=new', '--screen-info={2560x1440}');
  else
    args.push('--class=aic-test');
  args.push('about:blank');
  const logFile = path.join(base, 'chromium.log');
  const out = fs.openSync(logFile, 'a');
  let proc;
  let exited = false;
  if (!headless && process.env.AIC_TEST_HYPRLAND === '1') {
    // Headed, on a hidden Hyprland special workspace, so the test window does not take the screen.
    for (const [k, v] of Object.entries(hostEnv))
      fs.appendFileSync(logFile, `env ${k}=${v}\n`);
    const launcher = path.join(base, 'bin', 'chromium-launch');
    const envExports = Object.entries(hostEnv).map(([k, v]) => `export ${k}='${String(v).replace(/'/g, `'\\''`)}'`).join('\n');
    fs.writeFileSync(launcher, `#!/bin/sh\n${envExports}\nexec '${chromiumPath()}' ${args.map(a => `'${a}'`).join(' ')} >> '${logFile}' 2>&1\n`, { mode: 0o755 });
    spawn('hyprctl', ['dispatch', `hl.dsp.exec_cmd(${JSON.stringify(launcher)}, { workspace = "special:aictest silent" })`], { stdio: 'ignore' });
    const pid = await waitFor(() => {
      const r = spawnSync('pgrep', ['-f', '-o', '--', `--user-data-dir=${udd}`], { encoding: 'utf8' });
      return Number(r.stdout.trim()) || undefined;
    }, { timeout: 15000, message: 'the headed Chromium to start' });
    proc = { pid, external: true };
    const poll = setInterval(() => { try { process.kill(pid, 0); } catch { exited = true; clearInterval(poll); } }, 300);
    poll.unref();
  } else {
    proc = spawn(chromiumPath(), args, { stdio: ['ignore', out, out], detached: true, env: { ...process.env, ...hostEnv } });
    proc.on('exit', () => { exited = true; });
  }
  const browser = {
    base, udd, sockDir, proc, env: hostEnv, logFile,
    async socket() {
      return await waitFor(() => {
        if (exited)
          throw new Error(`Chromium exited; see ${logFile}`);
        if (!fs.existsSync(sockDir))
          return undefined;
        const info = fs.readdirSync(sockDir).filter(f => f.endsWith('.json')).map(f => JSON.parse(fs.readFileSync(path.join(sockDir, f), 'utf8')));
        return info.find(i => i.browser)?.socket;
      }, { timeout: 30000, message: 'the extension to connect to the native host' });
    },
    async close() {
      if (!exited) {
        const target = proc.external ? proc.pid : -proc.pid;
        try { process.kill(target, 'SIGTERM'); } catch {}
        await waitFor(() => exited, { timeout: 5000 }).catch(() => { try { process.kill(target, 'SIGKILL'); } catch {} });
      }
      if (!process.env.AIC_KEEP_TMP)
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    },
  };
  try {
    await browser.socket();
  } catch (e) {
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-3000) : '';
    await browser.close();
    throw new Error(`${e.message}\n${log}`);
  }
  return browser;
}

let counter = 0;

/** A direct socket client speaking the host protocol (what `aic mcp` uses inside). */
export async function connect(browser, { name = 'test', id, persistent = false, resume = false, placement, color, closeTabsOnEnd } = {}) {
  const socketPath = await browser.socket();
  const sock = net.createConnection(socketPath);
  await new Promise((resolve, reject) => { sock.once('connect', resolve); sock.once('error', reject); });
  const pending = new Map();
  const events = [];
  let seq = 0;
  const rl = readline.createInterface({ input: sock });
  rl.on('line', line => {
    const msg = JSON.parse(line);
    if (msg.type === 'event') {
      events.push(msg);
      return;
    }
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      p(msg);
    }
  });
  const request = (msg, timeout = 60000) => new Promise((resolve, reject) => {
    const reqId = ++seq;
    const timer = setTimeout(() => { pending.delete(reqId); reject(new Error(`timeout: ${JSON.stringify(msg).slice(0, 200)}`)); }, timeout);
    pending.set(reqId, m => { clearTimeout(timer); resolve(m); });
    sock.write(JSON.stringify({ ...msg, id: reqId }) + '\n');
  });
  // Headed runs keep agent tabs in the test window, so no new window opens on the user's workspace.
  if (!placement && process.env.AIC_TEST_HEADED === '1')
    placement = 'tab';
  const spec = { id: id ?? `test:${name}:${process.pid}-${++counter}`, name, persistent, resume, placement, color, closeTabsOnEnd };
  const hello = await request({ type: 'hello', client: { name: 'test', kind: 'test', version: '0', pid: process.pid, agent: 'test' }, session: spec });
  if (hello.type !== 'hello')
    throw new Error(`hello failed: ${JSON.stringify(hello)}`);
  const client = {
    spec, hello, events,
    async raw(tool, args = {}, timeout) {
      const reply = await request({ type: 'call', tool, args }, timeout);
      if (reply.type === 'error')
        return { content: [{ type: 'text', text: reply.error }], isError: true };
      return reply.result;
    },
    /** Calls a tool and throws if it failed. */
    async call(tool, args = {}, timeout) {
      const r = await client.raw(tool, args, timeout);
      if (r.isError)
        throw new Error(`${tool} failed: ${textOf(r)}`);
      return r;
    },
    async text(tool, args, timeout) {
      return textOf(await client.call(tool, args, timeout));
    },
    debug(op, args = {}) {
      return client.call('_debug', { op, ...args });
    },
    close() {
      rl.close();
      sock.destroy();
    },
  };
  return client;
}

export function textOf(result) {
  return result.content.filter(c => c.type === 'text').map(c => c.text).join('\n');
}

export function images(result) {
  return result.content.filter(c => c.type === 'image');
}

/** Finds the ref of the first snapshot line matching a regex. */
export function refOf(snapshot, pattern) {
  for (const line of snapshot.split('\n')) {
    if (pattern.test(line)) {
      const m = /\[(ref_[\w]+)\]/.exec(line);
      if (m)
        return m[1];
    }
  }
  throw new Error(`No line matching ${pattern} in:\n${snapshot.slice(0, 3000)}`);
}

/** Runs the `aic` CLI with the browser's socket dir. */
export function runCli(browser, args, { input, env = {} } = {}) {
  return new Promise(resolve => {
    const proc = spawn(process.execPath, [aic, ...args], { env: { ...process.env, AIC_SOCKET_DIR: browser.sockDir, AIC_TEST_MODE: '1', ...env } });
    let stdout = '', stderr = '';
    proc.stdout.on('data', d => stdout += d);
    proc.stderr.on('data', d => stderr += d);
    if (input)
      proc.stdin.end(input);
    else
      proc.stdin.end();
    proc.on('exit', code => resolve({ code, stdout, stderr }));
  });
}

/** Spawns `aic mcp` and speaks MCP JSON-RPC over stdio. */
export function startMcp(browser, args = [], env = {}) {
  const proc = spawn(process.execPath, [aic, 'mcp', ...args], { env: { ...process.env, AIC_SOCKET_DIR: browser.sockDir, AIC_TEST_MODE: '1', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: proc.stdout });
  const pending = new Map();
  let seq = 0;
  let stderr = '';
  proc.stderr.on('data', d => stderr += d);
  rl.on('line', line => {
    const msg = JSON.parse(line);
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  });
  return {
    proc,
    get stderr() { return stderr; },
    request(method, params, timeout = 60000) {
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => reject(new Error(`MCP timeout ${method}`)), timeout);
        pending.set(id, m => { clearTimeout(timer); resolve(m); });
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    },
    notify(method, params) {
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    },
    /** Id of the most recent request. */
    get lastId() { return seq; },
    close() {
      proc.stdin.end();
      return new Promise(r => { if (proc.exitCode !== null) r(); else proc.on('exit', r); });
    },
  };
}
