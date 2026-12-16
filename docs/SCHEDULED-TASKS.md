# Scheduled tasks and shortcuts

A scheduled task or shortcut starts an agent on your machine with a prompt. The agent then drives the browser through the normal tools, in its own tab group named `task <task name>`.

## 1. Define your agents

Create `~/.config/agent-in-chrome/agents.json`. Each entry is a command. `{prompt}` is replaced by the task's prompt and `{session}` by the session name; if `{prompt}` does not appear, the prompt is added as the last argument.

```json
{
  "claude": {
    "command": ["claude", "-p", "{prompt}", "--allowedTools", "mcp__agent-in-chrome"],
    "cwd": "~/projects"
  },
  "pi": {
    "command": ["pi", "-p", "{prompt}"]
  },
  "codex": {
    "command": ["codex", "exec", "{prompt}"]
  }
}
```

Optional keys: `cwd` (working directory, default your home) and `env` (extra environment variables).

Only agents in this file can be started. The extension sends the agent's name and the prompt; it cannot run anything else.

Each run writes the agent's output to `~/.local/state/agent-in-chrome/tasks/<time>-<task id>.log`.

The agent must have the Agent in Chrome MCP server configured (see the README), or use the `aic` CLI. It gets `AIC_SESSION` in its environment, which both use as the session name.

## 2. Add a task

Open the extension's settings (toolbar button → Settings, workflows and tasks → Scheduled tasks). Give it a name, the agent's name from `agents.json`, a prompt, and when to run:

- every day at a time
- every week on a day at a time
- every N minutes
- once at a date and time
- only when I start it: a **shortcut**, which gets a Run button in the toolbar popup

Tasks use `chrome.alarms`, so they run only while the browser is open. If the browser was closed at the scheduled time, the missed run happens once when the browser starts again, as long as it was missed less than 24 hours ago.

"Run now" in settings, or Run in the popup, starts a task right away. The task card shows the last run and its result, such as `Started claude (pid 1234). Log: …` or why it failed.
