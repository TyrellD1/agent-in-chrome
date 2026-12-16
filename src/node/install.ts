// `aic install` writes the native messaging host for this user. `aic doctor` checks everything.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXTENSION_ID, NATIVE_HOST_NAME } from '../shared/protocol.js';
import { describeBrowser, discoverHosts, hostInfo } from './client.js';
import { socketDir, VERSION } from './paths.js';

const BROWSER_DIRS: Record<string, string> = {
  chromium: '.config/chromium',
  chrome: '.config/google-chrome',
  'chrome-beta': '.config/google-chrome-beta',
  brave: '.config/BraveSoftware/Brave-Browser',
  edge: '.config/microsoft-edge',
  vivaldi: '.config/vivaldi',
};

function scriptPath(): string {
  return fileURLToPath(import.meta.url);
}

function dataDir(): string {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'agent-in-chrome');
}

export function nativeHostDir(flags: Record<string, string | boolean>): string {
  if (typeof flags['user-data-dir'] === 'string')
    return path.join(path.resolve(flags['user-data-dir']), 'NativeMessagingHosts');
  const browser = typeof flags.browser === 'string' ? flags.browser : 'chromium';
  const rel = BROWSER_DIRS[browser];
  if (!rel)
    throw new Error(`Unknown browser "${browser}". Use one of: ${Object.keys(BROWSER_DIRS).join(', ')}, or --user-data-dir DIR.`);
  return path.join(os.homedir(), rel, 'NativeMessagingHosts');
}

/**
 * A node binary that survives version manager upgrades: the browser starts the host long after
 * install, and a path like ~/.local/share/mise/installs/node/26.1.0/bin/node may be gone by then.
 */
export function stableNode(): string {
  const candidates = [process.env.AIC_NODE, '/usr/bin/node', '/usr/local/bin/node', '/opt/homebrew/bin/node'];
  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate))
      continue;
    const r = spawnSync(candidate, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8' });
    if (r.status === 0 && Number(r.stdout.trim()) >= 20)
      return candidate;
  }
  const shim = path.join(os.homedir(), '.local', 'share', 'mise', 'shims', 'node');
  if (process.execPath.includes('/mise/installs/') && fs.existsSync(shim))
    return shim;
  return process.execPath;
}

/** Writes the host wrapper script and the native messaging manifest. Returns the manifest path. */
export function installNativeHost(options: { hostDir: string; wrapperDir?: string; node?: string; script?: string; env?: Record<string, string> }): string {
  const wrapperDir = options.wrapperDir ?? dataDir();
  fs.mkdirSync(wrapperDir, { recursive: true });
  const wrapper = path.join(wrapperDir, 'native-host');
  const node = options.node ?? stableNode();
  const script = options.script ?? scriptPath();
  const envLines = Object.entries(options.env ?? {}).map(([k, v]) => `export ${k}=${shellQuote(v)}`).join('\n');
  fs.writeFileSync(wrapper, `#!/bin/sh
# Agent in Chrome native messaging host. Chromium starts this; written by \`aic install\`.
${envLines}
exec ${shellQuote(node)} ${shellQuote(script)} native-host "$@"
`, { mode: 0o755 });
  fs.mkdirSync(options.hostDir, { recursive: true });
  const manifestPath = path.join(options.hostDir, `${NATIVE_HOST_NAME}.json`);
  fs.writeFileSync(manifestPath, JSON.stringify({
    name: NATIVE_HOST_NAME,
    description: 'Agent in Chrome native host',
    path: wrapper,
    type: 'stdio',
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`],
  }, null, 2) + '\n');
  return manifestPath;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export async function runInstall(flags: Record<string, string | boolean>): Promise<number> {
  const hostDir = nativeHostDir(flags);
  const manifest = installNativeHost({ hostDir, wrapperDir: typeof flags['wrapper-dir'] === 'string' ? flags['wrapper-dir'] : undefined });
  const extensionDir = typeof flags['extension-dir'] === 'string' ? flags['extension-dir'] : path.resolve(path.dirname(scriptPath()), 'extension');
  console.log(`Native host manifest: ${manifest}`);
  console.log(`Extension id: ${EXTENSION_ID}`);
  console.log(`Load the extension from: ${extensionDir}`);
  console.log('  Chromium: add --load-extension=<that folder> to the browser flags, or use chrome://extensions > Load unpacked.');
  console.log('Then restart the browser and run `aic doctor`.');
  return 0;
}

export async function runDoctor(): Promise<number> {
  let ok = true;
  const line = (good: boolean, text: string) => {
    if (!good)
      ok = false;
    console.log(`${good ? 'ok  ' : 'FAIL'} ${text}`);
  };
  console.log(`aic ${VERSION} (${scriptPath()})`);
  console.log(`node ${process.version} (${process.execPath})`);

  const extensionDir = path.resolve(path.dirname(scriptPath()), 'extension');
  line(fs.existsSync(path.join(extensionDir, 'manifest.json')), `built extension at ${extensionDir}`);

  let anyHost = false;
  for (const [browser, rel] of Object.entries(BROWSER_DIRS)) {
    const manifest = path.join(os.homedir(), rel, 'NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`);
    if (!fs.existsSync(manifest))
      continue;
    anyHost = true;
    try {
      const data = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const wrapperOk = fs.existsSync(data.path) && (fs.statSync(data.path).mode & 0o111) !== 0;
      line(wrapperOk, `${browser}: native host manifest ${manifest} -> ${data.path}`);
      if (wrapperOk) {
        const exec = /^exec '([^']+)' '([^']+)'/m.exec(fs.readFileSync(data.path, 'utf8'));
        if (exec)
          line(fs.existsSync(exec[1]) && fs.existsSync(exec[2]), `${browser}: host runs ${exec[1]} ${exec[2]}`);
      }
      line((data.allowed_origins ?? []).includes(`chrome-extension://${EXTENSION_ID}/`), `${browser}: manifest allows extension ${EXTENSION_ID}`);
    } catch (error) {
      line(false, `${browser}: cannot read ${manifest}: ${error}`);
    }
  }
  if (!anyHost)
    line(false, 'no native host manifest found for any browser (run `aic install`)');

  console.log(`sockets: ${socketDir()}`);
  const hosts = discoverHosts();
  line(hosts.length > 0, `${hosts.length} browser(s) connected`);
  for (const host of hosts) {
    const info = await hostInfo(host).catch(() => host);
    console.log(`     - ${describeBrowser(info)}${info.browser ? `; sessions: ${info.browser.sessions.map(s => `${s.name} (${s.tabs} tabs${s.connected ? ', connected' : ''})`).join(', ') || 'none'}` : ''}`);
  }
  console.log(`
Add to agents:
  Claude Code: claude mcp add agent-in-chrome -- aic mcp
  pi:          pi mcp add agent-in-chrome -- aic mcp
  Codex:       codex mcp add agent-in-chrome -- aic mcp`);
  return ok ? 0 : 1;
}
