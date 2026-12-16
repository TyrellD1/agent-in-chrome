# Feature parity with Claude in Chrome

Status as of version 0.1 (2026-12-16). "Tested" means an automated test in `test/` covers it against real headless Chromium 159, unless the note says otherwise.

✅ same or better · 🟡 works, with real limits · ❌ not built · ➕ extra

## Tools

| Claude in Chrome tool | Status | Notes |
|---|---|---|
| `tabs_context_mcp` | ✅ | Same parameters (`createIfEmpty`). Lists only this session's tabs. Tested. |
| `tabs_create_mcp` | ✅ | Also takes optional `url` and `background`. Tested. |
| `tabs_close_mcp` | ✅ | Only closes this session's tabs. Tested. |
| `navigate` | ✅ | URL, bare host, `back`, `forward`. Follows redirects and reports the final URL. Pages that ask "Leave site?" are reported; `force: true` leaves anyway. Tested. |
| `read_page` | ✅ | Outline with `ref_N` ids; `filter` (interactive/all), `depth`, `ref_id`, `max_chars` (default 50,000). Includes same-origin and cross-origin iframes (refs look like `ref_f5_3`) and open and closed shadow roots. Refs from an old page are rejected, never reused. Tested. |
| `find` | 🟡 | Ranks elements by role words, names, labels and text inside the page. No model is involved, so "submit button" or "email field" work, but vague requests ("the thing to change my plan") work less well than in Claude in Chrome. Agents can fall back on `read_page`. Tested. |
| `get_page_text` | ✅ | Prefers the article or main content and skips menus and footers. Tested. |
| `computer` | ✅ | All 13 actions: `screenshot`, `zoom`, `left_click`, `right_click`, `double_click`, `triple_click`, `hover`, `left_click_drag`, `type`, `key`, `scroll`, `scroll_to` and `wait`, by coordinate or `ref`, with `modifiers`. Screenshots are scaled to fit 1568 px and 1.15 MP, and coordinates map back to CSS pixels. Zoom captures at up to 4x. Works in background tabs and inside cross-origin frames. Tested. |
| `form_input` | ✅ | Text, number, textarea, select (by label or value; lists the options when no option matches), checkbox, radio, range, date, contenteditable and ARIA checkboxes. Fires input and change events. Tested. |
| `javascript_tool` | ✅ | REPL mode, so declarations persist between calls. Awaits promises and serializes objects. Returns instead of hanging if the code opens a dialog. Can be turned off in settings. Tested. |
| `read_console_messages` | ✅ | Logs, warnings, errors and uncaught exceptions; `pattern`, `onlyErrors`, `limit`, `clear`. Reset when the tab goes to another site. Tested. |
| `read_network_requests` | ✅ | Method, URL, status, type and size; `urlPattern`, `limit`, `clear`. No request or response bodies. Tested. |
| `gif_creator` | ✅ | Start, stop, export and clear. Overlays show clicks, drags, action labels and progress. Export writes the GIF to the downloads folder on the agent's side (a plain file name, never an outside path or an existing file), starts a browser download, or drops it on a page coordinate. Tested. |
| `upload_image` | ✅ | Uploads a screenshot by its `imageId` into a file input (`ref`) or drops it at a `coordinate`. Tested. |
| `file_upload` | ✅ | Reads the files on the agent's machine (up to 10 MB in total) and sets them on a file input. Tested. |
| `resize_window` | ✅ | Resizes the agent's window, and warns when that window also holds your tabs. Tested. |
| `list_connected_browsers` | 🟡 | Lists every local Chromium profile running the extension. No remote or cloud browsers. Tested with a real browser plus a simulated second one. |
| `select_browser` | ✅ | By `deviceId` or name. Tested. |
| `switch_browser` | ✅ | Shows a Connect prompt in every connected browser; the first to accept wins. The others' prompts close. Tested. |
| `browser_batch` | ✅ | Runs `[{name, input}]` in order in one call and stops at the first error. Tested. |
| ➕ `handle_dialog` | ➕ | Accept or dismiss alert, confirm, prompt and "Leave site?" dialogs. Other tools say when a dialog is blocking. Tested. |
| ➕ `workflows_list`, `workflow_get`, `workflow_run` | ➕ | Read and replay workflows the user recorded. Tested. |

## Browser features

| Claude in Chrome feature | Status | Notes |
|---|---|---|
| Tab group per session | ✅ | Named after the agent (claude, pi, codex, or `--session`), one color per live session. When the session ends the group turns grey with a ✓ and the tabs stay; `--resume` takes it back. Dragging a tab into or out of a group hands it over or takes it back. Tested. |
| Working indicator (glow, cursor, Stop) | ✅ | Glow around the page, a cursor that moves to each action with a click ripple, and a pill with Stop/Resume. Hidden from screenshots and from `read_page`. Checked by screenshot; presence tested. |
| Stop control | ✅ | Page pill, toolbar popup, settings page, Alt+Shift+K, and Cancel on Chrome's debugging bar. Stop is remembered by session id and name, so reconnecting, ending and resuming, or an extension restart does not clear it. "Stop all" also blocks new sessions and scheduled tasks until resumed. Running actions end at their next step, and MCP cancel (ESC in Claude Code) ends the running call. Tested. |
| Per-site permissions | ✅ | Allow, ask or block per site, plus a global "ask for every new site" mode. Rules come before categories, and when several match, the most specific wins (`allow mail.example.com` beats `block example.com`, in either order), for the navigate check and the network rules alike. The question comes on `navigate`, and also before any tool acts on a new site the tab reached by a link or redirect. Answers come from an extension window that pages and agents cannot reach. Tested. |
| Blocked site categories | 🟡 | Banking and payments (106 domains), gambling (32), adult (21) and piracy (25). Each category has a catch-all switch and opens in the settings to list every site, each of which can be unblocked on its own; search covers all lists. Enforced for agent tabs only, both before navigation and with network rules that catch links and redirects, per-site unblocks included. These are our own lists, much shorter than a commercial category database, so sites not on them get through. Tested, including through the settings page. |
| Confirmation before risky actions | 🟡 | Clicks and Enter presses are checked against the target's text: buy, pay, order, subscribe, transfer, send, post, publish, delete, close account and similar (English and Spanish). Enter in a form is checked against the form's submit button, and Enter in a chat box against a nearby Send button or the box's own label. Enter with modifiers (ctrl+Enter) and line breaks in `type` count as Enter. Each Enter is checked right before it is pressed, so `Tab Enter` is checked where Tab lands. Clicks and Enter are followed into iframes, so a Buy button inside a payment iframe is held, and a click that an overlay would catch is checked against the overlay too. A target that cannot be read is held. Two modes: the agent must repeat the call with `confirm: true` (default), or the user answers in the browser. A text check can miss unusual wording or icon-only buttons. Tested. |
| Shortcuts | 🟡 | Saved prompts that start an agent from the toolbar popup (Run button), using an agent you define in `agents.json`. There is no in-browser chat to type `/shortcut` into. Agents can also read saved prompts with `workflows_list` and `workflow_get`. Tested (task path). |
| Scheduled tasks | ✅ | Daily, weekly, every N minutes, or once, run through `chrome.alarms`. The native host starts the configured agent CLI with the prompt, and the agent works in its own tab group. Runs only while the browser is open. Tested end to end. |
| Workflow recording (teach mode) | 🟡 | Records clicks, typing, selects, checkboxes and Enter in the recorded tab, with each target described by role, name and selector. Replay finds elements by those descriptions and can swap in new values. A page redesign can break replay; it stops and says at which step. Tested (record and replay). |
| Side panel chat | ❌ | Not built. You talk to the agent in its own app (terminal, editor); the browser shows what it does. |
| Keyboard shortcuts | ✅ | Alt+Shift+K stops all agents; Alt+Shift+R starts or stops recording. Both can be changed in `chrome://extensions/shortcuts`. |
| Works with any agent | ✅ | MCP over stdio, plus the `aic` CLI and a documented socket protocol. Claude Code completed a real form-filling task through it (Haiku, 13 turns). pi connects and lists all 24 tools. Codex is not installed on this machine, so it is untested there; it uses the same stdio MCP server. |
| Popups from agent tabs | ✅ | Claimed by the opener's session. Pages opened with window features (chat widgets, sign-in popups) open as normal tabs instead of popup windows, so input reaches them on Wayland/Hyprland, and they keep `window.opener`. Tested headless and in headed Chromium on Hyprland. |
| Background tabs | ✅ | Focus emulation on every agent tab, so mouse presses are not dropped when the tab is not in front. Debugger attach is retried for newly claimed popup tabs. Tested headless and in headed Chromium on Hyprland, with the window on a hidden workspace. |
| Remote browsers | ❌ | Local profiles only. |
| Settings UI | ✅ | Sessions, safety, workflows, scheduled tasks, activity and setup, in light and dark (follows the system, or pinned). Changes save as they are made, with Undo for safety changes. Settings saved by earlier versions are migrated. Tested (`10-settings-ui`). |

## Known gaps and differences

- `find` uses heuristics, not a model.
- Blocked categories and risky-action checks are pattern lists; treat them as guard rails, not guarantees. `javascript_tool` can click without the risky-action check; turn it off for the strictest setup.
- The browser shows Chrome's "Agent in Chrome started debugging this browser" bar while an agent is attached, like Claude in Chrome. Cancel stops all agents.
- No side panel chat, no remote browsers.
- Coordinates inside cross-origin iframes work for clicks; `read_page` refs are better for typing into them.
- A session's first tab opens in your last-used window and becomes the active tab, like Claude in Chrome. Chrome never draws a tab opened in the background, so it could not be captured. The "new window" setting gives each session its own window instead.
- Agents may not open local files (`file://`) or browser pages (`chrome://`, `about:` other than `about:blank`).
- Automated tests run in throwaway Chromium instances, headless and headed on Hyprland. A first run in an everyday profile, with 1Password and other extensions installed, found the password-manager frame problem that suite `09-other-extensions` now covers.
