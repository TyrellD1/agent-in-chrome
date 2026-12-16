# Architecture

```
┌────────────┐  MCP stdio   ┌──────────┐  unix socket  ┌────────────────┐  native messaging  ┌──────────────────────────┐
│ Claude Code│─────────────▶│ aic mcp  │──────────────▶│ aic native-host│───────────────────▶│ extension service worker │
│ pi, Codex… │              └──────────┘   NDJSON      │ (one per       │  4-byte length +   │  sessions, tools, safety │
└────────────┘                               ▲          │  browser)      │  JSON, ≤1 MB       └────────────┬─────────────┘
┌────────────┐                               │          └────────────────┘                                 │ chrome.debugger (CDP),
│ shell/agent│──── aic <command> ────────────┘                                                              │ tabs, tabGroups, scripting,
└────────────┘                                                                                               ▼ declarativeNetRequest
                                                                                                         agent tabs
```

All browser logic lives in the extension, like Claude in Chrome. The Node side only moves messages, reads and writes files, and starts agents for scheduled tasks.

## Pieces

| Piece | Code | Job |
|---|---|---|
| MCP server | `src/node/mcp.ts` | JSON-RPC over stdio (protocol versions 2024-11-05 to 2025-11-25). One process is one session. |
| Agent bridge | `src/node/agent.ts`, `client.ts` | Finds browsers, connects, reconnects with the same session id, handles the browser-picking tools, reads files for `file_upload`, writes GIFs and saved screenshots to disk. |
| CLI | `src/node/cli.ts` | One command per tool, in a persistent named session. |
| Native host | `src/node/host.ts` | Started by Chromium through `connectNative`. Listens on `$XDG_RUNTIME_DIR/agent-in-chrome/<pid>.sock` (directory 0700, socket 0600), writes `<pid>.json` with the browser's info, and routes messages by connection id. Splits messages over 1 MB into chunks, because Chromium drops larger host messages. |
| Service worker | `extension/src/background/` | Sessions, tool implementations, CDP, safety rules, scheduler. |
| Page agent | `extension/src/content/page-agent.ts` | Injected on demand into agent tabs only, in the extension's isolated world, in every frame. Builds outlines, finds elements, sets form values, resolves refs to points. |
| Indicator | `extension/src/content/indicator.ts` | Glow, cursor and Stop pill in a closed shadow root. |
| Recorder | `extension/src/content/recorder.ts` | Teach mode: turns user events into workflow steps. |
| UI | `extension/src/ui/` | Toolbar popup, settings page, confirmation window, blocked page. |

## Sessions and tab ownership

The design follows Microsoft's Playwright extension: one owner per tab, a tab group per owner, and ownership changed in one place (`SessionManager` in `sessions.ts`).

- A session is identified by the id the client sends in `hello`: `mcp:<name>:<random>` for an MCP process, `cli:<name>` for a CLI session.
- Its tab group has the session's title and a color not used by another live session.
- A tab is owned by at most one session. Tools resolve `tabId` against the session's own tabs only, and say so when a tab belongs to someone else.
- New tabs opened by an owned tab (links, `window.open`) are claimed by the opener's session. A tab the user drags into an agent's group joins that session; a tab dragged out is released.
- When the last client of a non-persistent session disconnects, the session ends after 3 seconds (so a restarting MCP server can come back). Its group turns grey with a "✓ " prefix and the tabs stay. A new session with `resume` adopts a free grey group with its name.
- State is kept in `chrome.storage.session`, so it survives a service worker restart.
- The first tab of a session opens in a new unfocused window by default, so the agent never takes over the window you are using.

## Input

- Clicks, drags, scrolls and keys go through CDP `Input.dispatchMouseEvent` and `Input.dispatchKeyEvent`, so pages see trusted events.
- Every attached tab gets `Emulation.setFocusEmulationEnabled`. Without it Chromium drops mouse presses in tabs that are not in front, which agent tabs usually are.
- Every attached tab also gets a small script at document start (`Page.addScriptToEvaluateOnNewDocument`) that removes window features from `window.open` calls. A chat widget or sign-in page then opens as a normal tab in the agent's group instead of a popup window. Popup windows opened from background tabs are not mapped on Hyprland/Wayland, and input to them is dropped. The page keeps `window.opener`.
- `chrome.debugger.attach` is retried with backoff for newly claimed tabs, which are often not ready on the first try.
- Input is raced against `Page.javascriptDialogOpening`, so a click that opens an alert returns at once and says so, instead of hanging.

## Screenshots and coordinates

Screenshots are the CSS viewport scaled to fit 1568 px on the long side and 1.15 megapixels, the same budget as Claude in Chrome. The frame size is in the result text, and coordinates the agent sends are in that frame, mapped back to CSS pixels. `zoom` captures a region at up to 4x device scale. The indicator is hidden while capturing.

## Refs

`read_page` and `find` label elements `ref_N` in the top frame and `ref_f<frameId>_N` in subframes. A per-tab counter only goes up, so a ref from a previous page never names an element on the new one. Refs map to elements through weak references.

Content scripts cannot map an `<iframe>` element to its extension frame id (`chrome.runtime.getFrameId` is not available to them in Chromium 159). Instead, the parent frame posts a random token into each iframe's window, the background asks each child frame which token it received, and matches them up. Frame offsets for clicks come from the parent's iframe rectangles.

## Safety rules

- **Blocked categories and site rules** (`policy.ts`, `blocklist.ts`): checked before `navigate`, and enforced for links and redirects by `declarativeNetRequest` session rules limited to agent tab ids, which redirect to `ui/blocked.html`. User tabs are never matched.
- **"Ask" sites and browser confirmations** open `ui/confirm.html` as an extension popup window. Only the user can answer it: pages cannot script extension pages, and agents cannot open them because restricted URLs are refused.
- **Risky actions** are classified by the target's accessible name, value, title and id. Enter is checked against what it would trigger: a form's submit button, or a Send button near a chat box.
- **Stop** sets a flag on the session. Every tool except a few read-only ones fails until it is cleared. Cancel on Chrome's debugging bar (`canceled_by_user` on detach) stops every session.
- A blocked site can also be reached by a brand-new tab (a popup) before the network rules include its id. A navigation listener catches that case and sends the tab to the blocked page.
- The Stop/Resume pill and the recorder ignore untrusted (script-made) events, so a page cannot resume a stopped agent or put fake steps into a recording.
- Limits by design: `javascript_tool` runs with the page's own powers, so it can click anything without the risky-action check (it can be turned off). The socket is protected by file permissions (0700 directory, 0600 socket), so any process running as the same user can drive the browser, like any local automation tool.
- The `_debug` tool used by the tests only works when the native host was started with `AIC_TEST_MODE=1` in the browser's environment, which only the test harness sets.

## Scheduled tasks

Tasks live in `chrome.storage.local`, with one `chrome.alarms` alarm each. When an alarm fires, the extension sends `{t: 'spawn'}` to the native host, which starts the agent named in `~/.config/agent-in-chrome/agents.json`. Agents not in that file cannot be started. The agent gets `AIC_SESSION=task <name>`, so its tabs land in their own group. Shortcuts are tasks without a schedule.
