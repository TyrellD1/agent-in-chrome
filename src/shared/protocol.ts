// Messages between agents (MCP server / CLI), the native host and the extension.
//
//   agent ──(unix socket, newline-delimited JSON)── native host ──(native messaging)── extension
//
// The host is a relay. It tags each socket client with a client id (cid) and wraps its messages
// in an envelope for the extension. The extension answers through the same envelope.

export const PROTOCOL_VERSION = 1;
export const NATIVE_HOST_NAME = 'com.tyrelld1.agent_in_chrome';
export const EXTENSION_ID = 'ejmmjbaancakjolpcpiffglaeldpmead';

/** Chrome refuses native messages from the host bigger than 1 MB. Bigger ones are sent in chunks. */
export const HOST_TO_EXTENSION_MAX = 1024 * 1024;
export const CHUNK_SIZE = 256 * 1024;

export type GroupColor = 'grey' | 'blue' | 'red' | 'yellow' | 'green' | 'pink' | 'purple' | 'cyan' | 'orange';
export const SESSION_COLORS: GroupColor[] = ['purple', 'blue', 'green', 'orange', 'cyan', 'pink', 'yellow', 'red'];

export interface ClientInfo {
  name: string;           // e.g. "aic-mcp" or "aic-cli"
  kind: 'mcp' | 'cli' | 'test' | 'other';
  version: string;
  pid?: number;
  agent?: string;         // e.g. "claude-code", "pi", "codex" (from MCP clientInfo)
}

export interface SessionSpec {
  /** Stable key. MCP servers use a fresh id per process; the CLI uses "cli:<name>" so state survives between commands. */
  id: string;
  /** Short label, used as the tab group title. */
  name: string;
  color?: GroupColor;
  /** Adopt a free grey group whose title is this name (a group left by an earlier session). */
  resume?: boolean;
  /** Keep the session (and its group colored) when the last client disconnects. The CLI sets this. */
  persistent?: boolean;
  /** Where the first tab goes: a new window (default) or the last focused window. */
  placement?: 'window' | 'tab';
  /** Close the session's tabs when it ends. */
  closeTabsOnEnd?: boolean;
}

export interface BrowserInfo {
  deviceId: string;
  name: string;
  platform: string;
  userAgent: string;
  extensionVersion: string;
  protocolVersion: number;
  profile?: string;
  sessions: Array<{ id: string; name: string; tabs: number; connected: boolean }>;
}

export interface HostInfo {
  pid: number;
  socket: string;
  startedAt: number;
  hostVersion: string;
  /** Set by the test harness through the host's environment; enables the _debug tool. */
  testMode?: boolean;
  browser?: BrowserInfo;
}

// ── socket messages (agent <-> host) ──

export type ClientToHost =
  | { type: 'hello'; id: number; client: ClientInfo; session: SessionSpec }
  | { type: 'call'; id: number; tool: string; args: Record<string, unknown> }
  | { type: 'info'; id: number }
  /** Reload the extension (after installing a new build). The host answers with info. */
  | { type: 'reload'; id: number }
  /** The agent gave up on its running call (MCP notifications/cancelled, or ESC in Claude Code). No reply. */
  | { type: 'cancel'; id: number }
  | { type: 'pair'; id: number; client: ClientInfo; session: SessionSpec; timeoutMs: number };

export type HostToClient =
  | { type: 'result'; id: number; result: ToolResult }
  | { type: 'error'; id: number; error: string; code?: string }
  | { type: 'hello'; id: number; browser: BrowserInfo; session: { id: string; name: string; color?: string } }
  | { type: 'info'; id: number; info: HostInfo }
  | { type: 'event'; event: string; data?: unknown };

export interface TextContent { type: 'text'; text: string }
export interface ImageContent { type: 'image'; data: string; mimeType: string }
/** A file for the agent side to write to disk (screenshots with save_to_disk, GIF exports). */
export interface FileContent { type: 'file'; data: string; mimeType: string; filename: string }
export type Content = TextContent | ImageContent | FileContent;

export interface ToolResult {
  content: Content[];
  isError?: boolean;
  /** Machine-readable form for the CLI's --json. */
  structured?: unknown;
}

// ── native messaging envelope (host <-> extension) ──

export type HostToExtension =
  | { t: 'host'; info: HostInfo }
  | { t: 'open'; cid: number; msg: ClientToHost }
  | { t: 'msg'; cid: number; msg: ClientToHost }
  | { t: 'close'; cid: number }
  | { t: 'chunk'; id: string; i: number; n: number; d: string }
  | { t: 'spawned'; taskId: string; ok: boolean; detail: string }
  | { t: 'reload' };

export type ExtensionToHost =
  | { t: 'msg'; cid: number; msg: HostToClient }
  | { t: 'info'; browser: BrowserInfo }
  | { t: 'spawn'; taskId: string; agent: string; prompt: string; session: string }
  | { t: 'log'; level: string; text: string };
