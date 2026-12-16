# Testing

```sh
npm test                      # build + every suite
node --test --test-concurrency=1 test/05-safety.test.mjs   # one suite (after npm run build)
```

Each suite starts one throwaway Chromium (`test/harness.mjs`):

- a new temporary `--user-data-dir`, with the native host manifest written into its `NativeMessagingHosts` folder, so nothing is installed for your real profile;
- `--load-extension=dist/extension --disable-extensions-except=dist/extension --headless=new`;
- the native host gets `AIC_SOCKET_DIR`, `XDG_STATE_HOME` and `XDG_CONFIG_HOME` inside the temp dir, plus `AIC_TEST_MODE=1`, which turns on the `_debug` tool the tests use to act like the user (drag tabs between groups, press Stop, answer confirmations, change settings);
- a local web server serves `test/fixtures/` on two origins (127.0.0.1 and localhost) for cross-origin frames.

Suites can add Chromium flags (`startBrowser({ extraArgs })`). `05-safety` and `10-settings-ui` map a few gambling domains to the fixture server with `--host-resolver-rules`, so per-site unblocks are checked with real page loads, and `10-settings-ui` adds `--remote-debugging-port=0` so it can drive the extension's own settings page, which agents can never open.

`npm run test:hyprland` runs the suites that open no extra windows in headed Chromium. The harness launches it with `hyprctl dispatch 'hl.dsp.exec_cmd(..., { workspace = "special:aictest silent" })'`, so the window lands on a hidden special workspace and never takes your screen, and agent tabs open in that window (`placement: tab`). The safety and agents suites are left out because they open confirmation windows, which would appear on your current workspace.

Chromium is killed and the temp dir removed after each suite (`AIC_KEEP_TMP=1` keeps it; `AIC_TEST_TMP` picks where it goes). Suites run one at a time, so only one Chromium runs at once.

| Suite | Covers |
|---|---|
| `01-core` | tab groups, session isolation, user tabs hidden, drag in/out of groups, navigate, read_page (filter, depth, ref_id, cap), get_page_text, find, stale refs, screenshots and zoom, background-tab screenshots, session end (grey ✓) and resume, ordering |
| `02-input` | clicks by coordinate (pixel accuracy) and ref, double/triple/right click, modifiers, hover, drag, typing (non-ASCII), key chords and repeat, wheel scroll, scroll_to, form_input on every field type, open and closed shadow DOM, same- and cross-origin iframes by ref and by coordinate |
| `03-devtools` | javascript_tool (values, promises, REPL, errors, off switch), console, network, alert/confirm/prompt, dialogs blocking other tools, beforeunload with force, resize_window |
| `04-files` | file_upload through MCP, upload_image to an input and by drop, save_to_disk, GIF record and export |
| `05-safety` | blocked categories (navigate, redirects, popups, trailing-dot and upper-case addresses), the catch-all switch and per-site unblocks through navigate, links, redirects and the network rules (a few gambling domains resolve to the fixture server with `--host-resolver-rules`), the most specific site rule winning in either order, settings migration from the earlier format, local files and browser pages refused, site rules, ask-per-site (including a site reached by a link), risky clicks (ref, coordinate, inside an iframe), Enter in payment forms, line breaks in `type`, ctrl+Enter in a chat box, `Tab Enter`, Enter in a search box not held, browser-confirm mode, off mode, indicator, Stop and Resume, Stop surviving a reconnect, Stop all holding back new sessions, no GIF export while stopped, page scripts cannot press Resume, MCP cancel |
| `06-popups` | `window.open` with features becomes a normal tab in the group with input and opener working, target=_blank and plain window.open, clicks, drags and typing in background tabs |
| `07-agents` | MCP initialize, tools/list, tools/call, errors, batch, grey group when the server exits, CLI commands and sessions, workflows record and replay, several browsers (list, select, switch) |
| `08-setup` | `aic install` into a given profile, doctor, scheduled tasks starting an agent that opens a page in its own group, shortcuts, unknown agents |
| `09-other-extensions` | a password-manager style extension that adds its own frame when a field gets focus (as 1Password does): clicking into fields and typing still work |
| `10-settings-ui` | the settings page driven over the DevTools protocol, checked end to end against the agent: the catch-all switch, opening a category to see all its sites, unblocking and re-blocking single sites (and Undo), quick clicks in a row all counting, turning one site on in a category that is off, search and the rule it offers, keyboard (`/`, Escape, Enter), adding, changing and removing site rules and refusing bad input, saving with limits, the Agent tabs wording, the theme across pages, migrated settings shown correctly, every view free of script errors, and a blocked page with nothing to press |

Real-agent checks (not in `npm test`, since they need accounts):

- Claude Code: `claude -p ... --mcp-config <file> --strict-mcp-config --allowedTools mcp__aic --model haiku` against a throwaway browser filled and submitted a form and returned the result (13 turns, under one cent).
- pi: `pi mcp add` with `PI_CODING_AGENT_DIR` set to a temp dir, then `pi mcp list`: connected, 24 tools.
