import type { Content, ToolResult } from '../../../src/shared/protocol';

/** An error whose message is meant for the agent, so it says what to do next. */
export class ToolError extends Error {
  constructor(message: string, readonly code = 'tool_error') {
    super(message);
  }
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new ToolError(message, 'timeout')), ms); }),
  ]);
}

export function text(t: string, structured?: unknown): ToolResult {
  return { content: [{ type: 'text', text: t }], structured };
}

export function result(content: Content[], structured?: unknown): ToolResult {
  return { content, structured };
}

export function errorResult(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk)
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  return btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++)
    bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export async function blobToBase64(blob: Blob): Promise<string> {
  return bytesToBase64(new Uint8Array(await blob.arrayBuffer()));
}

export function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

/** Cut text at a line boundary and say how much was left out. */
export function capLines(output: string, maxChars: number, hint: string): string {
  if (output.length <= maxChars)
    return output;
  let cut = output.lastIndexOf('\n', maxChars);
  if (cut < maxChars * 0.5)
    cut = maxChars;
  return `${output.slice(0, cut)}\n\n[Output truncated at ${cut} of ${output.length} characters. ${hint}]`;
}

export function hostnameOf(url: string | undefined): string {
  try {
    // "www.example.com." is the same site as "www.example.com"; drop the trailing dot so site
    // rules and blocked categories still match.
    return new URL(url ?? '').hostname.replace(/\.+$/, '');
  } catch {
    return '';
  }
}

const RESTRICTED_PREFIXES = ['chrome://', 'chrome-extension://', 'devtools://', 'edge://', 'brave://', 'chrome-untrusted://', 'view-source:', 'chrome-search://', 'about:devtools'];

/** Pages that extensions may not script or debug. */
export function isRestrictedUrl(url: string | undefined): boolean {
  if (!url)
    return false;
  const lower = url.trim().toLowerCase();
  if (RESTRICTED_PREFIXES.some(p => lower.startsWith(p)))
    return true;
  // about:blank and about:srcdoc are ordinary empty pages; other about: pages are browser pages.
  if (lower.startsWith('about:') && !/^about:(blank|srcdoc)\b/.test(lower))
    return true;
  const host = hostnameOf(url);
  return host === 'chromewebstore.google.com' || (host === 'chrome.google.com' && url.includes('/webstore'));
}

export function newId(prefix: string): string {
  return `${prefix}${Math.random().toString(36).slice(2, 10)}`;
}
