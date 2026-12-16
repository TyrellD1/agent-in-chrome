// Tool definitions shared by the MCP server (tools/list) and the CLI (help text).
// Names and parameters follow Claude in Chrome's browser tools so prompts and skills written for it
// carry over. Descriptions are our own. A few extra parameters and tools are marked "extra".

export type JsonSchema = Record<string, unknown>;

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Handled by the MCP server or CLI itself, not sent to the extension. */
  local?: boolean;
  /** Changes nothing in the page or browser. */
  readOnly?: boolean;
}

const tabId = {
  type: 'number',
  description: 'Id of a tab in this session\'s tab group (from tabs_context_mcp). Optional: defaults to the session\'s current tab, which is the tab it last created or used.',
};

const actionSummary = {
  type: 'string',
  description: 'A few words saying what the action does and to what, for example "Opens the Filters menu". Shown in the browser\'s activity log and GIF labels.',
};

const confirm = {
  type: 'boolean',
  description: 'Extra. Set to true only after your user agreed to an action the extension flagged as risky (a purchase, send, post or delete). The first attempt returns an error that says why it was flagged.',
};

export const TOOLS: ToolDef[] = [
  {
    name: 'tabs_context_mcp',
    description: 'List the tabs in this session\'s tab group, with ids, titles and URLs. Call it once before other browser tools so you know which tabs exist. Each agent session has its own tab group and can only see and use its own tabs. With createIfEmpty, a session with no tabs gets a new window with a fresh tab in its group.',
    inputSchema: {
      type: 'object',
      properties: {
        createIfEmpty: { type: 'boolean', description: 'Create a tab (in a new window, inside a new tab group) when the session has none.' },
      },
    },
  },
  {
    name: 'tabs_create_mcp',
    description: 'Open a new tab in this session\'s tab group and make it the current tab. Returns its tab id. Close tabs you no longer need with tabs_close_mcp.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'Extra. URL to open. Defaults to about:blank.' },
        background: { type: 'boolean', description: 'Extra. Do not make the tab active in its window.' },
      },
    },
  },
  {
    name: 'tabs_close_mcp',
    description: 'Close a tab in this session\'s tab group. If it was the group\'s last tab, Chrome removes the group too.',
    inputSchema: {
      type: 'object',
      properties: { tabId: { type: 'integer', description: 'Id of the tab to close. Must be in this session\'s group.' } },
      required: ['tabId'],
    },
  },
  {
    name: 'navigate',
    description: 'Go to a URL in a tab, or go "back" or "forward" in its history. Waits for the page to load. URLs without a scheme get https://. Sites in blocked categories are refused.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'URL to open, or "back" / "forward".' },
        tabId,
        force: { type: 'boolean', description: 'If the page asks "Leave site?" because of unsaved changes, leave anyway. Use only after a first attempt returned that error and losing the input is fine.' },
      },
      required: ['url'],
    },
  },
  {
    name: 'read_page',
    readOnly: true,
    description: 'Get the page as an accessibility-style outline: one line per element with its role, name, state and a ref id such as ref_12. Pass refs to computer, form_input, scroll_to and upload tools. Refs stay valid while the element exists; after big page changes, read again. Hidden elements (display:none) are left out; elements outside the viewport are included. Output is capped at max_chars (default 50000) and cut at a line boundary with a note.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        filter: { type: 'string', enum: ['interactive', 'all'], description: '"interactive": only things you can click, type in or select, as a flat list (much shorter). "all" (default): the full outline with text.' },
        depth: { type: 'number', description: 'Maximum nesting depth of the outline (default 15).' },
        ref_id: { type: 'string', description: 'Only read this element and what is inside it.' },
        max_chars: { type: 'number', description: 'Maximum characters to return (default 50000).' },
      },
    },
  },
  {
    name: 'find',
    readOnly: true,
    description: 'Find elements by describing them in words, such as "search bar", "add to cart button" or "product title containing organic". Matches roles, names, labels, placeholders and text, and returns up to 20 elements with refs, best first. Matching is done locally by keyword scoring, not by a model, so use the words that appear on the page.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for.' },
        tabId,
      },
      required: ['query'],
    },
  },
  {
    name: 'get_page_text',
    readOnly: true,
    description: 'Get the readable text of the page, preferring the main article or main content, with headings, lists and links kept as plain markdown. Good for reading articles and documentation.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        max_chars: { type: 'number', description: 'Maximum characters to return (default 50000).' },
      },
    },
  },
  {
    name: 'computer',
    description: [
      'Use the mouse and keyboard in a tab, and take screenshots. Actions:',
      '* screenshot: capture the visible part of the page. Coordinates for other actions are pixels in this screenshot\'s full-size frame (reported with every screenshot).',
      '* left_click, right_click, double_click, triple_click: click at coordinate, or at the center of the element with ref. Clicking by ref scrolls the element into view first.',
      '* hover: move the mouse to coordinate or ref without clicking.',
      '* left_click_drag: drag from start_coordinate to coordinate.',
      '* type: type text into the focused element.',
      '* key: press keys, space separated, such as "Enter", "Tab Tab", "ctrl+a", "shift+ArrowDown". "cmd" means ctrl on Linux and Windows.',
      '* scroll: scroll at coordinate (default: center) in scroll_direction by scroll_amount wheel ticks.',
      '* scroll_to: scroll the element with ref into view.',
      '* zoom: capture region [x0, y0, x1, y1] at higher detail.',
      '* wait: wait duration seconds (max 30).',
      'Prefer refs from read_page or find over coordinates when you have them.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['left_click', 'right_click', 'type', 'screenshot', 'wait', 'scroll', 'key', 'left_click_drag', 'double_click', 'triple_click', 'zoom', 'scroll_to', 'hover'],
          description: 'The action to perform.',
        },
        tabId,
        coordinate: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: '[x, y] in screenshot pixels. For left_click_drag, the end point.' },
        start_coordinate: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: '[x, y] start point for left_click_drag.' },
        ref: { type: 'string', description: 'Element ref from read_page or find, instead of coordinate. Required for scroll_to.' },
        text: { type: 'string', description: 'Text to type, or keys to press for the key action.' },
        modifiers: { type: 'string', description: 'Modifier keys held during a click, joined with "+": ctrl, shift, alt, cmd/meta.' },
        scroll_direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        scroll_amount: { type: 'number', minimum: 1, maximum: 20, description: 'Wheel ticks to scroll (default 3).' },
        region: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: '[x0, y0, x1, y1] for zoom, in screenshot pixels.' },
        duration: { type: 'number', minimum: 0, maximum: 30, description: 'Seconds to wait, for the wait action.' },
        repeat: { type: 'number', minimum: 1, maximum: 100, description: 'Times to repeat the key sequence (key action only).' },
        scale: { type: 'number', minimum: 0.1, maximum: 1, description: 'For screenshot and zoom: shrink the returned image by this factor. Coordinates stay in the full-size frame.' },
        save_to_disk: { type: 'boolean', description: 'For screenshot and zoom: also save the image to a file and return its path.' },
        action_summary: actionSummary,
        confirm,
      },
      required: ['action'],
    },
  },
  {
    name: 'form_input',
    description: 'Set the value of a form field by ref: text inputs and text areas (string), selects (option value or visible text), checkboxes and radios (true/false), range, date and number inputs, and contenteditable editors. Fires the input and change events that page code listens for.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Element ref from read_page or find.' },
        value: { type: ['string', 'boolean', 'number'], description: 'The value to set.' },
        tabId,
        action_summary: actionSummary,
        confirm,
      },
      required: ['ref', 'value'],
    },
  },
  {
    name: 'javascript_tool',
    description: 'Run JavaScript in the page\'s own context (it can read and change the DOM, window and page variables). Top-level await works, and the value of the last expression is returned, so write the expression rather than "return". DOM nodes, errors and other objects are summarized. Output is capped at 50000 characters.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Always "javascript_exec". Optional.' },
        text: { type: 'string', description: 'The code to run.' },
        tabId,
      },
      required: ['text'],
    },
  },
  {
    name: 'read_console_messages',
    readOnly: true,
    description: 'Read console messages (log, info, warn, error, debug), uncaught exceptions and browser log entries from a tab, newest last. Messages are kept from the time the session took the tab, and reset when the tab moves to another site. Give a pattern to keep the output short.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        pattern: { type: 'string', description: 'Regular expression (case-insensitive) that a message must match.' },
        onlyErrors: { type: 'boolean', description: 'Only errors and exceptions.' },
        limit: { type: 'number', description: 'Maximum number of messages (default 100, newest kept).' },
        clear: { type: 'boolean', description: 'Clear the returned messages after reading.' },
      },
    },
  },
  {
    name: 'read_network_requests',
    readOnly: true,
    description: 'Read the HTTP requests a tab made (documents, scripts, XHR, fetch, images and more) with method, status, type, size and timing. Kept from the time the session took the tab, and reset when the tab moves to another site. Secrets in URLs (tokens, keys, passwords) are shown as REDACTED.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId,
        urlPattern: { type: 'string', description: 'Only requests whose URL contains this text.' },
        limit: { type: 'number', description: 'Maximum number of requests (default 100, newest kept).' },
        clear: { type: 'boolean', description: 'Clear the returned requests after reading.' },
      },
    },
  },
  {
    name: 'gif_creator',
    description: 'Record what happens in this session\'s tabs and export it as an animated GIF with click markers, drag arrows, action labels and a progress bar. start_recording, then take a screenshot so the first frame shows the start; take a screenshot just before stop_recording for the last frame. export writes the GIF to a file and returns its path (default: ~/Downloads), or downloads it in the browser (download: true), or drops it onto the page at coordinate.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start_recording', 'stop_recording', 'export', 'clear'] },
        tabId,
        download: { type: 'boolean', description: 'For export: save it through the browser\'s downloads instead of writing the file directly.' },
        filename: { type: 'string', description: 'For export: file name (default recording-<timestamp>.gif). It is saved in the Agent in Chrome downloads folder; the result gives the full path.' },
        coordinate: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'For export: drop the GIF onto the page element at this point, like a drag and drop upload.' },
        options: {
          type: 'object',
          description: 'For export.',
          properties: {
            showClickIndicators: { type: 'boolean' },
            showDragPaths: { type: 'boolean' },
            showActionLabels: { type: 'boolean' },
            showProgressBar: { type: 'boolean' },
            showWatermark: { type: 'boolean' },
            quality: { type: 'number', description: '1-30, lower is better quality (default 10).' },
          },
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'upload_image',
    description: 'Upload a screenshot taken with computer screenshot or zoom (by its imageId) to a file input (ref) or drop it onto a page element at a coordinate, like drag and drop. Screenshot ids are kept for the last 30 screenshots of the session.',
    inputSchema: {
      type: 'object',
      properties: {
        imageId: { type: 'string', description: 'The imageId printed with a screenshot.' },
        tabId,
        ref: { type: 'string', description: 'A file input, or any element to drop the image on.' },
        coordinate: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2, description: 'Drop point in screenshot pixels, instead of ref.' },
        filename: { type: 'string', description: 'File name for the upload (default image.png).' },
      },
      required: ['imageId'],
    },
  },
  {
    name: 'file_upload',
    description: 'Put local files into a file input (by ref) without opening the file picker. Do not click file inputs: that opens a native dialog you cannot use. Paths are read on the machine where this tool runs; at most 10 MB in total per call.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: 'Absolute paths of the files.' },
        ref: { type: 'string', description: 'Ref of the file input (or an element to drop the files on).' },
        tabId,
      },
      required: ['paths', 'ref'],
    },
  },
  {
    name: 'resize_window',
    description: 'Resize the browser window that holds a tab, for example to test a responsive layout. Sizes are in window pixels.',
    inputSchema: {
      type: 'object',
      properties: {
        width: { type: 'number' },
        height: { type: 'number' },
        tabId,
      },
      required: ['width', 'height'],
    },
  },
  {
    name: 'handle_dialog',
    description: 'Extra. Answer a JavaScript alert, confirm, prompt or "Leave site?" dialog that is blocking a tab. Other tools report such a dialog when one is open.',
    inputSchema: {
      type: 'object',
      properties: {
        accept: { type: 'boolean', description: 'true for OK / Leave, false for Cancel.' },
        promptText: { type: 'string', description: 'Text to enter in a prompt dialog.' },
        tabId,
      },
      required: ['accept'],
    },
  },
  {
    name: 'list_connected_browsers',
    local: true,
    readOnly: true,
    description: 'List the browsers (Chrome or Chromium profiles with this extension) running on this machine, with deviceId, name and whether this session uses it. When only one is connected, or one was selected, other tools just work.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'select_browser',
    local: true,
    description: 'Use the browser with this deviceId (from list_connected_browsers) for the rest of the session.',
    inputSchema: {
      type: 'object',
      properties: { deviceId: { type: 'string' } },
      required: ['deviceId'],
    },
  },
  {
    name: 'switch_browser',
    local: true,
    description: 'Ask in every connected browser which one to use: each shows a Connect prompt, and the first one the user accepts within 2 minutes is selected.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'browser_batch',
    description: 'Run several browser tool calls in one round trip, in order, stopping at the first error. Each item is {name, input}, where input is what you would pass to that tool. Screenshots come back between the outputs. Coordinates in a batch refer to the last screenshot taken before the batch. Batches cannot be nested.',
    inputSchema: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Tool name, such as computer, navigate, find or form_input.' },
              input: { type: 'object', description: 'That tool\'s input.' },
            },
            required: ['name', 'input'],
          },
        },
      },
      required: ['actions'],
    },
  },
  {
    name: 'workflows_list',
    readOnly: true,
    description: 'Extra. List the workflows the user recorded in the browser (Teach mode) and saved shortcuts, with ids and descriptions.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'workflow_get',
    readOnly: true,
    description: 'Extra. Get a recorded workflow as numbered steps (what was clicked, typed and visited), to follow it yourself or to adapt it.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'Workflow id or name.' } },
      required: ['id'],
    },
  },
  {
    name: 'workflow_run',
    description: 'Extra. Replay a recorded workflow step by step in a tab of this session. Stops at the first step it cannot do and reports where. Values can be replaced with params, keyed by the step\'s field name.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Workflow id or name.' },
        tabId,
        params: { type: 'object', description: 'Replacement values for typed fields, keyed by field name as shown by workflow_get.' },
        fromStart: { type: 'boolean', description: 'Open the page the recording started on first (default true). Set false to replay on the current page.' },
      },
      required: ['id'],
    },
  },
];

export const TOOL_NAMES = new Set(TOOLS.map(t => t.name));

/** Tools that run in the extension. */
export const EXTENSION_TOOLS = new Set(TOOLS.filter(t => !t.local).map(t => t.name));
