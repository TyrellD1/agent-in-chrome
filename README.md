# Agent in Chrome

A Chromium extension that lets **any agent** use your real browser: Claude Code, pi, Codex, any MCP client, or a shell script through the `aic` CLI. It has the same tools as Claude in Chrome (same names, same parameters), so prompts and habits carry over.

Each agent session gets its own tab group. You see a glow, a cursor and a Stop button while it works. It cannot touch your own tabs, it is kept away from banks, gambling and similar sites, and it is stopped before clicking things like "Buy now" or "Delete account".

```
agent ──MCP stdio──▶ aic mcp ──unix socket──▶ aic native-host ──native messaging──▶ extension ──chrome.debugger──▶ tabs
        (or the aic CLI)                         (started by Chromium)                 (MV3 service worker)
```

Status: version 0.1. 139 automated tests pass against throwaway headless Chromium 159, and the 70 that open no extra windows also pass in headed Chromium on Hyprland. Claude Code has completed a real task with it end to end, and it has passed a test run in a real, everyday Chromium profile with a password manager installed. See [docs/PARITY.md](docs/PARITY.md) for each feature's status, gaps included.

Agent in Chrome is an independent project. It is not affiliated with or endorsed by Anthropic or Google.

## Install (Linux, Chromium)

You need Node 20 or newer and Chromium (Chrome, Brave and Edge work too).

```sh
git clone https://github.com/TyrellD1/agent-in-chrome.git ~/projects/agent-in-chrome
cd ~/projects/agent-in-chrome
npm ci && npm run build
scripts/install-omarchy.sh          # asks before each step; --dry-run shows what it would do
```

The script:

1. copies the built extension to `~/.local/share/agent-in-chrome/extension`, and puts `aic` in `~/.local/bin`;
2. runs `aic install`, which writes the native messaging host manifest for Chromium;
3. tells you how to load the extension (or, with `--flags`, adds `--load-extension` to `~/.config/chromium-flags.conf`);
4. registers the MCP server with Claude Code, pi and Codex, if they are installed.

To load the extension by hand, open `chrome://extensions`, turn on Developer mode, choose **Load unpacked**, and pick `~/.local/share/agent-in-chrome/extension`. Its id is always `ejmmjbaancakjolpcpiffglaeldpmead` (the manifest pins it), so the native host trusts it wherever it is loaded from.

Check everything with:

```sh
aic doctor
```

### Other agents

```sh
claude mcp add --scope user agent-in-chrome -- aic mcp
pi mcp add agent-in-chrome -- aic mcp
codex mcp add agent-in-chrome -- aic mcp
```

Any MCP client works: the server is `aic mcp` on stdio. Options: `--session NAME` (tab group title; by default it comes from the client, e.g. "claude" or "pi"), `--resume` (take back the grey group of an earlier session with the same name), `--browser DEVICE_ID`, and `--placement window|tab`.

## Using it

Agents call the tools like they would with Claude in Chrome: `tabs_context_mcp`, `navigate`, `read_page`, `find`, `computer`, `form_input` and so on. There are 20 Claude in Chrome tools and 4 extras: `handle_dialog`, `workflows_list`, `workflow_get` and `workflow_run`.

From a shell, the CLI has a short command per tool. CLI sessions persist between commands (`--session NAME` picks the group):

```sh
aic tabs --create                 # list the session's tabs, open one if there are none
aic go example.com
aic read -i                       # interactive elements with refs
aic click ref_4
aic fill ref_2 "Ada Lovelace"
aic key Enter
aic shot --out /tmp/page.png
aic js 'document.title'
aic batch - <<< '[{"name":"navigate","input":{"url":"example.com"}},{"name":"get_page_text","input":{}}]'
aic help
```

### Sessions and tab groups

- Each MCP server process is one session. Each CLI session name is one session too (default `cli`).
- A session's first tab opens in the browser window you used last, in the session's own tab group, and comes to the front once (Chrome never draws a tab opened in the background, so it could not be captured). A new window opens only when no browser window is open. Setting: give each session its own new window instead. Later tabs, and popups its pages open, join its group.
- When a session ends, its group turns grey with a ✓ and the tabs stay. `aic mcp --resume` takes the group back for a new session with the same name; CLI sessions do this on their own.
- Drag one of your own tabs into an agent's group to hand it over. Drag it out to take it back.
- Pages opened with `window.open(..., 'width=…')` become normal tabs in the agent's group, so they get input on Wayland/Hyprland. Background agent tabs get focus emulation, so clicks are not dropped.

### Safety

- **Your tabs are off limits.** Agents only see and act on tabs in their own group.
- **Blocked categories:** banking and payments, gambling, adult and piracy sites (184 domains). In settings, each category has a catch-all switch and opens to show every site in it, so you can unblock sites one by one (or search all the lists). Agent tabs are redirected away from blocked sites, even through links and redirects. Your own tabs are not affected.
- **Site rules:** `allow`, `ask` or `block` per site. Rules come before categories, and the most specific rule wins: `allow mail.example.com` beats `block example.com`. "ask" opens a small extension window that only you can answer.
- **Risky actions:** clicks and Enter presses on buy, pay, send, post, delete and similar get held. By default the agent must repeat the call with `confirm: true`, which tells it to ask you first. You can switch to answering in the browser each time, or turn the check off.
- **Stop:** the Stop button on the page, the toolbar popup, Alt+Shift+K, or Cancel on Chrome's "started debugging" bar. A stopped session's tools fail until you resume it, even if the agent reconnects or the extension restarts. "Stop all" also holds back new sessions and scheduled tasks until you resume. An action already running (long typing, a batch, a wait) ends at its next step. Pressing ESC in Claude Code cancels the running call the same way.
- `javascript_tool` can be turned off.

These rules lower risk; they do not make an agent safe on sites you would not trust it with. The text checks can miss unusual wording, and `javascript_tool` can do anything the page's own scripts can, including clicking a button without the risky-action check. Turn it off in settings and use "ask me in the browser" for risky actions if you want the strictest setup. Any program running as your user can connect to the local socket, the same trust level as your shell. See the limits in [docs/PARITY.md](docs/PARITY.md).

### Workflows, shortcuts and scheduled tasks

- **Teach a workflow:** in the toolbar popup, name it and press Record (or Alt+Shift+R), do the task, then stop. Agents can list it, read it as steps, and replay it with new values (`workflow_run` with `params`).
- **Shortcuts and scheduled tasks** start an agent from the browser. You define agents once in `~/.config/agent-in-chrome/agents.json` (for example `claude -p {prompt}`). A shortcut has a Run button in the popup; a scheduled task runs daily, weekly, every N minutes or once. See [docs/SCHEDULED-TASKS.md](docs/SCHEDULED-TASKS.md).

### Settings

Open settings from the toolbar popup. Changes save as you make them, and safety changes can be undone from the message that confirms them. The pages follow your system's light or dark mode; you can pin one in Setup or in the popup. Settings saved by an earlier version are migrated automatically.

### Several browsers

Every Chromium profile with the extension shows up in `list_connected_browsers`. With more than one, the agent picks with `select_browser`, or calls `switch_browser`, which shows a Connect prompt in each browser. Set `AIC_BROWSER` to pin one.

## Docs

- [docs/PARITY.md](docs/PARITY.md): feature parity with Claude in Chrome, row by row
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how the pieces fit, sessions and ownership, how input and safety work
- [docs/PROTOCOL.md](docs/PROTOCOL.md): the local socket protocol, for integrations that do not speak MCP
- [docs/SCHEDULED-TASKS.md](docs/SCHEDULED-TASKS.md): `agents.json`, shortcuts and schedules
- [docs/TESTING.md](docs/TESTING.md): the test harness and what it covers

## Development

```sh
npm run build        # dist/extension and dist/aic.mjs
npm run typecheck
npm test             # builds, then runs every suite against throwaway headless Chromium
npm run test:hyprland  # the same suites headed, on a hidden Hyprland special workspace
```

Tests start their own Chromium with a temporary profile (`--user-data-dir` in a temp dir, `--load-extension=dist/extension`, `--headless=new`), install the native host into that profile only, and serve fixtures from a local web server. They never touch your real browser profile. Set `AIC_TEST_CHROMIUM` to use another binary.

## License

Apache-2.0. The tab ownership and tab group design follows Microsoft's Playwright extension (Apache-2.0); see [NOTICE](NOTICE). GIF encoding uses [gifenc](https://github.com/mattdesl/gifenc) (MIT). The UI uses the [Inter](https://rsms.me/inter/) font (SIL Open Font License) and [Lucide](https://lucide.dev) icons (ISC). Tool names and parameters match Claude in Chrome so agents can switch between them; the descriptions and all code are our own.
