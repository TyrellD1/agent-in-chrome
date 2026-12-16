import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const VERSION = '0.1.0';

/** Folder with one socket and one info file per running browser. Only this user can open it. */
export function socketDir(): string {
  if (process.env.AIC_SOCKET_DIR)
    return process.env.AIC_SOCKET_DIR;
  const runtime = process.env.XDG_RUNTIME_DIR;
  if (runtime && fs.existsSync(runtime))
    return path.join(runtime, 'agent-in-chrome');
  return path.join(os.tmpdir(), `agent-in-chrome-${os.userInfo().uid}`);
}

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.statSync(dir);
  if (st.uid !== os.userInfo().uid)
    throw new Error(`${dir} belongs to another user`);
  if ((st.mode & 0o077) !== 0)
    fs.chmodSync(dir, 0o700);
}

export function stateDir(): string {
  if (process.env.AIC_STATE_DIR)
    return process.env.AIC_STATE_DIR;
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  return path.join(base, 'agent-in-chrome');
}

export function configDir(): string {
  if (process.env.AIC_CONFIG_DIR)
    return process.env.AIC_CONFIG_DIR;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(base, 'agent-in-chrome');
}

/** Where screenshots saved with save_to_disk go. */
export function outputDir(): string {
  if (process.env.AIC_OUTPUT_DIR)
    return process.env.AIC_OUTPUT_DIR;
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'agent-in-chrome', 'files');
}

export function downloadsDir(): string {
  if (process.env.AIC_DOWNLOADS_DIR)
    return process.env.AIC_DOWNLOADS_DIR;
  const dl = path.join(os.homedir(), 'Downloads');
  return fs.existsSync(dl) ? dl : outputDir();
}

export function expandHome(p: string): string {
  return p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}
