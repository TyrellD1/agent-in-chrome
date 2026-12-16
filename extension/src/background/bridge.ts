// The native messaging port to the host. Chrome starts the host program when we connect.
// While the port is open, the service worker stays alive.

import { NATIVE_HOST_NAME } from '../../../src/shared/protocol';
import type { ExtensionToHost, HostInfo, HostToExtension } from '../../../src/shared/protocol';

type Handler = (message: HostToExtension) => void;

class Bridge {
  private port?: chrome.runtime.Port;
  private handler?: Handler;
  private chunks = new Map<string, string[]>();
  private retryDelay = 1000;
  private retryTimer?: ReturnType<typeof setTimeout>;
  connected = false;
  lastError = '';
  host?: HostInfo;
  private statusListeners = new Set<() => void>();

  onMessage(handler: Handler): void {
    this.handler = handler;
  }

  onStatus(listener: () => void): void {
    this.statusListeners.add(listener);
  }

  private notify(): void {
    for (const l of this.statusListeners)
      l();
  }

  connect(): void {
    if (this.port)
      return;
    clearTimeout(this.retryTimer);
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
    } catch (error: any) {
      this.lastError = String(error?.message ?? error);
      this.scheduleRetry();
      return;
    }
    this.port = port;
    port.onMessage.addListener((message: HostToExtension) => {
      if (!this.connected) {
        this.connected = true;
        this.retryDelay = 1000;
        this.lastError = '';
        this.notify();
      }
      if (message.t === 'chunk') {
        const parts = this.chunks.get(message.id) ?? [];
        parts[message.i] = message.d;
        this.chunks.set(message.id, parts);
        if (parts.filter(p => p !== undefined).length === message.n) {
          this.chunks.delete(message.id);
          this.dispatch(JSON.parse(parts.join('')));
        }
        return;
      }
      this.dispatch(message);
    });
    port.onDisconnect.addListener(() => {
      this.lastError = chrome.runtime.lastError?.message ?? 'disconnected';
      this.port = undefined;
      this.connected = false;
      this.host = undefined;
      this.chunks.clear();
      this.notify();
      this.handler?.({ t: 'close', cid: -1 });
      this.scheduleRetry();
    });
  }

  private dispatch(message: HostToExtension): void {
    if (message.t === 'reload') {
      // `aic reload` after a new build was installed: load it without a trip to chrome://extensions.
      chrome.runtime.reload();
      return;
    }
    if (message.t === 'host')
      this.host = message.info;
    this.handler?.(message);
  }

  private scheduleRetry(): void {
    clearTimeout(this.retryTimer);
    // A missing host fails at once; back off so we do not spin. The alarm in main.ts also retries.
    this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
    this.retryDelay = Math.min(this.retryDelay * 2, 60_000);
  }

  send(message: ExtensionToHost): void {
    if (!this.port)
      return;
    try {
      this.port.postMessage(message);
    } catch (error) {
      console.warn('Agent in Chrome: failed to send to host', error);
    }
  }
}

export const bridge = new Bridge();
