# Local protocol

Use this to drive the browser from a program that does not speak MCP. The `aic` CLI and MCP server are both built on it (`src/node/client.ts`), and the types are in `src/shared/protocol.ts`.

## Finding a browser

Each running browser with the extension has a native host process. It writes two files to `$XDG_RUNTIME_DIR/agent-in-chrome/` (or `$AIC_SOCKET_DIR`):

- `<pid>.sock`: a Unix socket, mode 0600
- `<pid>.json`: `{ pid, socket, startedAt, hostVersion, browser: { deviceId, name, platform, extensionVersion, protocolVersion, sessions: [...] } }`

Ignore files whose pid is not running.

## Messages

Newline-delimited JSON over the socket. Every request has a numeric `id`, and its reply carries the same `id`.

1. Say hello. This opens or rejoins a session:

```json
{"type":"hello","id":1,"client":{"name":"my-tool","kind":"script","version":"1.0","pid":1234},
 "session":{"id":"script:report","name":"report","persistent":true,"resume":true}}
```

Reply: `{"type":"hello","id":1,"browser":{...},"session":{"id":"script:report","name":"report","color":"blue"}}`

Session fields:

- `id`: the same id gets the same session (and tabs) after a reconnect.
- `name`: the tab group title.
- `persistent`: keep the session when the connection closes (the CLI does this). Otherwise it ends 3 seconds after the last connection closes.
- `resume`: adopt a free grey "✓ name" group from an earlier session.
- `color`, `placement` (`window` or `tab`), `closeTabsOnEnd`: optional.

2. Call tools:

```json
{"type":"call","id":2,"tool":"navigate","args":{"url":"example.com"}}
```

Reply: `{"type":"result","id":2,"result":{"content":[{"type":"text","text":"..."}],"isError":false,"structured":{...}}}`

Content items are `text`, `image` (`data` base64, `mimeType`) or `file` (`filename`, `mimeType`, `data`; the MCP server writes these to disk). `structured` is optional machine-readable data, for example the tab list.

On a protocol-level problem the reply is `{"type":"error","id":2,"error":"message","code":"..."}`.

Calls from one session run one at a time, in order.

3. Other requests:

- `{"type":"info","id":3}` → `{"type":"info","id":3,"info":{...host info...}}` (answered by the host, without the extension)
- `{"type":"pair","id":4,"client":{...},"session":{...},"timeoutMs":120000}`: asks the user in the browser whether this agent may use it. Replies `hello` if they accept, `error` if not.

Tool names and arguments are the ones from `tools/list` (`aic tools` prints them). `file_upload` takes `files: [{name, mimeType, data}]` on the socket; the `paths` form is handled by the MCP server and CLI. Two extra calls exist for CLI use: `_session_info` and `_session_end` (`{"closeTabs": false}`).

## Native messaging (host ↔ extension)

For reference: messages from the host to the extension are `host` (host info), `open` (a client said hello), `msg` (a client request), `close`, `chunk` (pieces of a message over 1 MB: `{t:'chunk', id, i, n, d}`) and `spawned`. Messages from the extension are `msg` (a reply for a client), `info` (browser info for the `.json` file), `spawn` (start a task's agent) and `log`. The host name is `com.tyrelld1.agent_in_chrome`, and only extension id `ejmmjbaancakjolpcpiffglaeldpmead` may connect.
