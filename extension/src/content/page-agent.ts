// The page agent. Injected on demand into each frame of a session's tab, in the extension's
// isolated world. It builds the page outline with ref ids, finds elements, extracts text and fills
// forms. Refs map to elements through WeakRefs, so they live as long as the element does.

type Opts = Record<string, any>;

interface Item { depth: number; line?: string; frame?: string }

(() => {
  const g = globalThis as any;
  if (g.__aic)
    return;

  const INDICATOR_ATTR = 'data-aic-indicator';
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BASE', 'TITLE']);
  const INLINE_TAGS = new Set(['B', 'I', 'EM', 'STRONG', 'SPAN', 'SMALL', 'CODE', 'MARK', 'ABBR', 'SUP', 'SUB', 'TIME', 'U', 'S', 'Q', 'CITE', 'KBD', 'VAR', 'SAMP', 'DFN', 'BDI', 'BDO', 'DEL', 'INS', 'FONT', 'BR', 'WBR', 'DATA', 'BIG', 'TT', 'STRIKE']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'textbox', 'searchbox', 'combobox', 'listbox', 'option', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'clickable']);
  const NAME_FROM_CONTENT = new Set(['button', 'link', 'heading', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'treeitem', 'cell', 'columnheader', 'rowheader', 'tooltip', 'switch', 'checkbox', 'radio', 'clickable', 'gridcell', 'legend', 'caption', 'summary']);
  const LEAF_ROLES = new Set(['button', 'link', 'heading', 'textbox', 'searchbox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton', 'img', 'option', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'progressbar', 'meter', 'clickable', 'separator']);
  const STRUCTURAL_ROLES = new Set(['navigation', 'main', 'banner', 'contentinfo', 'complementary', 'region', 'form', 'search', 'dialog', 'alertdialog', 'alert', 'status', 'list', 'listitem', 'table', 'row', 'cell', 'columnheader', 'rowheader', 'grid', 'gridcell', 'tablist', 'tabpanel', 'menu', 'menubar', 'toolbar', 'tree', 'group', 'radiogroup', 'article', 'figure', 'iframe', 'combobox', 'listbox', 'video', 'audio', 'details', 'heading', 'img', 'tooltip', 'log', 'marquee', 'timer', 'feed', 'note', 'definition', 'term', 'math', 'application', 'document', 'paragraph', 'blockquote', 'caption', 'legend', 'summary']);
  const INTERACTIVE_SELECTOR = 'a[href],button,input,select,textarea,[role],[tabindex],[contenteditable=""],[contenteditable="true"],img,svg,iframe,summary,label';

  const state = {
    counter: 0,
    refToEl: new Map<string, WeakRef<Element>>(),
    elToRef: new WeakMap<Element, string>(),
    prefix: 'ref_',
  };

  // Frame identity. Content scripts cannot map an <iframe> element to its extension frame id, so
  // the parent posts a random token into each child frame; the background asks each child for the
  // token it got and matches them up.
  const frameTokens = new WeakMap<Element, string>();
  let myToken: string | undefined;
  window.addEventListener('message', event => {
    const data = event.data;
    if (window.parent !== window && event.source === window.parent && data && typeof data === 'object' && typeof data.__aicFrameToken === 'string')
      myToken = data.__aicFrameToken;
  });
  function tokenFor(el: Element): string {
    let token = frameTokens.get(el);
    if (!token) {
      token = Math.random().toString(36).slice(2) + Date.now().toString(36);
      frameTokens.set(el, token);
    }
    try {
      (el as HTMLIFrameElement).contentWindow?.postMessage({ __aicFrameToken: token }, '*');
    } catch {}
    return token;
  }
  function allFrameElements(): Element[] {
    const out: Element[] = [];
    const visit = (root: Document | ShadowRoot) => {
      out.push(...Array.from(root.querySelectorAll('iframe,frame')));
      for (const el of Array.from(root.querySelectorAll('*'))) {
        const sr = shadowRootOf(el);
        if (sr)
          visit(sr);
      }
    };
    visit(document);
    return out;
  }

  class AgentError extends Error {
    code: string;
    constructor(message: string, code = 'page_error') {
      super(message);
      this.code = code;
    }
  }

  // ── refs ──

  function refFor(el: Element): string {
    let ref = state.elToRef.get(el);
    if (!ref) {
      ref = state.prefix + (++state.counter);
      state.elToRef.set(el, ref);
      state.refToEl.set(ref, new WeakRef(el));
    }
    return ref;
  }

  function elFor(ref: string): Element {
    const el = state.refToEl.get(ref)?.deref();
    if (!el) {
      throw new AgentError(state.refToEl.has(ref) || /^ref_/.test(ref) && Number(ref.split('_').pop()) <= state.counter
        ? `${ref} no longer exists on the page (it changed). Call read_page or find again to get fresh refs.`
        : `${ref} is not a known ref on this page. Call read_page or find to get refs.`, 'stale_ref');
    }
    if (!el.isConnected)
      throw new AgentError(`${ref} was removed from the page. Call read_page or find again to get fresh refs.`, 'stale_ref');
    return el;
  }

  // ── tree walking (composed tree: shadow roots and slots) ──

  function shadowRootOf(el: Element): ShadowRoot | null {
    if (el.shadowRoot)
      return el.shadowRoot;
    try {
      return (chrome as any).dom?.openOrClosedShadowRoot?.(el) ?? null;
    } catch {
      return null;
    }
  }

  function childrenOf(node: Node): Node[] {
    if (node instanceof Element) {
      const root = shadowRootOf(node);
      if (root)
        return Array.from(root.childNodes);
      if (node.tagName === 'SLOT') {
        const assigned = (node as HTMLSlotElement).assignedNodes({ flatten: true });
        if (assigned.length)
          return assigned;
      }
    }
    return Array.from(node.childNodes);
  }

  function isHidden(el: Element): boolean {
    if (el.hasAttribute(INDICATOR_ATTR))
      return true;
    const anyEl = el as any;
    if (typeof anyEl.checkVisibility === 'function') {
      if (anyEl.checkVisibility({ visibilityProperty: true }))
        return false;
      // display: contents has no box but its children can be visible.
      return getComputedStyle(el).display !== 'contents';
    }
    const style = getComputedStyle(el);
    return style.display === 'none' || style.visibility === 'hidden';
  }

  function inViewport(el: Element): boolean {
    const r = el.getBoundingClientRect();
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && r.width > 0 && r.height > 0;
  }

  // ── roles and names ──

  function roleOf(el: Element): string {
    const explicit = el.getAttribute('role')?.trim().split(/\s+/)[0];
    if (explicit && explicit !== 'none' && explicit !== 'presentation' && explicit !== 'generic')
      return explicit;
    if (explicit === 'none' || explicit === 'presentation')
      return '';
    const tag = el.tagName;
    switch (tag) {
      case 'A': case 'AREA': return el.hasAttribute('href') ? 'link' : '';
      case 'BUTTON': return 'button';
      case 'SUMMARY': return 'button';
      case 'SELECT': {
        const s = el as HTMLSelectElement;
        return s.multiple || s.size > 1 ? 'listbox' : 'combobox';
      }
      case 'OPTION': return 'option';
      case 'TEXTAREA': return 'textbox';
      case 'INPUT': {
        const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
        switch (type) {
          case 'hidden': return '';
          case 'button': case 'submit': case 'reset': case 'image': return 'button';
          case 'checkbox': return (el as HTMLElement).getAttribute('switch') !== null ? 'switch' : 'checkbox';
          case 'radio': return 'radio';
          case 'range': return 'slider';
          case 'number': return 'spinbutton';
          case 'search': return 'searchbox';
          case 'file': return 'button';
          case 'color': return 'button';
          default: return el.hasAttribute('list') ? 'combobox' : 'textbox';
        }
      }
      case 'IMG': {
        const alt = el.getAttribute('alt');
        return alt === '' && !el.hasAttribute('aria-label') ? '' : 'img';
      }
      case 'SVG': case 'svg': return el.getAttribute('aria-label') || el.querySelector(':scope > title') ? 'img' : '';
      case 'H1': case 'H2': case 'H3': case 'H4': case 'H5': case 'H6': return 'heading';
      case 'NAV': return 'navigation';
      case 'MAIN': return 'main';
      case 'HEADER': return el.closest('article,aside,main,nav,section') ? '' : 'banner';
      case 'FOOTER': return el.closest('article,aside,main,nav,section') ? '' : 'contentinfo';
      case 'ASIDE': return 'complementary';
      case 'FORM': return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') || el.hasAttribute('name') ? 'form' : '';
      case 'SECTION': return el.hasAttribute('aria-label') || el.hasAttribute('aria-labelledby') ? 'region' : '';
      case 'SEARCH': return 'search';
      case 'UL': case 'OL': case 'MENU': return 'list';
      case 'LI': return el.parentElement && /^(UL|OL|MENU)$/.test(el.parentElement.tagName) ? 'listitem' : '';
      case 'TABLE': return 'table';
      case 'TR': return 'row';
      case 'TH': return el.getAttribute('scope') === 'row' ? 'rowheader' : 'columnheader';
      case 'TD': return 'cell';
      case 'DIALOG': return 'dialog';
      case 'DETAILS': return 'group';
      case 'FIELDSET': return 'group';
      case 'PROGRESS': return 'progressbar';
      case 'METER': return 'meter';
      case 'IFRAME': case 'FRAME': return 'iframe';
      case 'VIDEO': return 'video';
      case 'AUDIO': return 'audio';
      case 'ARTICLE': return 'article';
      case 'FIGURE': return 'figure';
      case 'HR': return 'separator';
      case 'BLOCKQUOTE': return 'blockquote';
    }
    if ((el as HTMLElement).isContentEditable && !(el.parentElement as HTMLElement | null)?.isContentEditable)
      return 'textbox';
    return '';
  }

  function clean(s: string | null | undefined, max = 100): string {
    if (!s)
      return '';
    const t = s.replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max - 1) + '…' : t;
  }

  function textOf(el: Element, max = 200): string {
    let t = '';
    const walk = (node: Node) => {
      if (t.length > max)
        return;
      if (node.nodeType === Node.TEXT_NODE) {
        t += node.textContent;
        return;
      }
      if (!(node instanceof Element))
        return;
      if (SKIP_TAGS.has(node.tagName) || node.hasAttribute(INDICATOR_ATTR))
        return;
      if (node !== el && isHidden(node))
        return;
      const label = node.getAttribute('aria-label');
      if (label && node !== el) {
        t += ` ${label} `;
        return;
      }
      if (node.tagName === 'IMG') {
        t += ` ${node.getAttribute('alt') ?? ''} `;
        return;
      }
      if (node.tagName === 'INPUT' && node !== el) {
        const input = node as HTMLInputElement;
        if (['button', 'submit', 'reset'].includes(input.type))
          t += ` ${input.value} `;
        return;
      }
      const block = node !== el && /^(DIV|P|LI|TR|BR|H[1-6])$/.test(node.tagName);
      if (block)
        t += ' ';
      for (const child of childrenOf(node))
        walk(child);
      if (block)
        t += ' ';
    };
    walk(el);
    return clean(t, max);
  }

  function byIds(el: Element, attr: string): string {
    const ids = el.getAttribute(attr);
    if (!ids)
      return '';
    const root = el.getRootNode() as Document | ShadowRoot;
    return ids.split(/\s+/).map(id => {
      const target = (root.getElementById ? root.getElementById(id) : null) ?? document.getElementById(id);
      return target ? (target.getAttribute('aria-label') || textOf(target)) : '';
    }).join(' ');
  }

  function nameOf(el: Element, role: string): string {
    const labelledBy = byIds(el, 'aria-labelledby');
    if (labelledBy.trim())
      return clean(labelledBy);
    const aria = el.getAttribute('aria-label');
    if (aria?.trim())
      return clean(aria);
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'METER' || tag === 'PROGRESS') {
      const input = el as HTMLInputElement;
      if (tag === 'INPUT' && ['button', 'submit', 'reset'].includes(input.type))
        return clean(input.value || (input.type === 'submit' ? 'Submit' : input.type === 'reset' ? 'Reset' : ''));
      if (tag === 'INPUT' && input.type === 'image')
        return clean(input.alt || input.value || 'Submit');
      const labels = input.labels ? Array.from(input.labels).map(l => textOf(l)).join(' ') : '';
      if (labels.trim())
        return clean(labels);
      const wrapping = el.closest('label');
      if (wrapping)
        return clean(textOf(wrapping));
      if (input.title)
        return clean(input.title);
      if (tag === 'INPUT' && input.type === 'file')
        return 'Choose file';
      return '';
    }
    if (tag === 'IMG' || tag === 'AREA')
      return clean(el.getAttribute('alt') || el.getAttribute('title'));
    if (tag === 'SVG' || tag === 'svg') {
      const title = el.querySelector(':scope > title');
      return clean(title?.textContent);
    }
    if (tag === 'IFRAME' || tag === 'FRAME')
      return clean(el.getAttribute('title') || el.getAttribute('name'));
    if (tag === 'FIELDSET') {
      const legend = el.querySelector(':scope > legend');
      if (legend)
        return textOf(legend);
    }
    if (tag === 'TABLE') {
      const caption = (el as HTMLTableElement).caption;
      if (caption)
        return textOf(caption);
    }
    if (tag === 'FIGURE') {
      const caption = el.querySelector(':scope > figcaption');
      if (caption)
        return textOf(caption);
    }
    if (tag === 'DIALOG' || role === 'dialog' || role === 'alertdialog') {
      const heading = el.querySelector('h1,h2,h3,[role=heading]');
      if (heading)
        return textOf(heading);
    }
    if (NAME_FROM_CONTENT.has(role)) {
      const t = textOf(el);
      if (t)
        return t;
    }
    return clean(el.getAttribute('title'));
  }

  function hintOf(el: Element): string {
    const hints: string[] = [];
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test') || el.getAttribute('data-qa') || el.getAttribute('data-cy');
    if (testId)
      hints.push(`testid:${testId}`);
    const icon = iconName(el);
    if (icon)
      hints.push(`icon:${icon}`);
    const name = el.getAttribute('name');
    if (name)
      hints.push(`name:${name}`);
    if (el.id && !/\d{3,}|^[:_]|[a-f0-9]{8}/i.test(el.id))
      hints.push(`id:${el.id}`);
    const described = byIds(el, 'aria-describedby');
    if (described)
      hints.push(`desc:${clean(described, 40)}`);
    const img = el.querySelector('img[src]') as HTMLImageElement | null;
    if (!icon && img?.src)
      hints.push(`img:${img.src.split('/').pop()!.split('?')[0].slice(0, 40)}`);
    const context = contextOf(el);
    if (context)
      hints.push(`in:${context}`);
    return hints.slice(0, 3).join('; ');
  }

  function iconName(el: Element): string {
    const candidates = [el, ...Array.from(el.querySelectorAll('svg,i,span,use,img')).slice(0, 4)];
    for (const c of candidates) {
      const use = c.tagName.toLowerCase() === 'use' ? c : c.querySelector?.('use');
      const href = use?.getAttribute('href') || use?.getAttribute('xlink:href');
      if (href?.includes('#'))
        return clean(href.split('#').pop()!.replace(/^icon[-_]?/i, ''), 30);
      const cls = typeof c.className === 'string' ? c.className : c.getAttribute('class') ?? '';
      const m = /(?:^|\s)(?:fa[srlbd]?-|icon-|bi-|lucide-|ti-|mdi-|glyphicon-|ri-|octicon-|tabler-icon-)([\w-]+)/.exec(cls) || /(?:^|\s)([\w-]+?)[-_]icon(?:\s|$)/.exec(cls);
      if (m && !/^(solid|regular|light|brands|fw|lg|xs|sm|\dx)$/.test(m[1]))
        return clean(m[1], 30);
      const lig = c.classList?.contains('material-icons') || c.classList?.contains('material-symbols-outlined') ? c.textContent : '';
      if (lig)
        return clean(lig, 30);
    }
    return '';
  }

  function contextOf(el: Element): string {
    let node: Element | null = el.parentElement;
    for (let i = 0; node && i < 6; i++, node = node.parentElement) {
      const label = node.getAttribute('aria-label');
      if (label)
        return clean(label, 40);
      const heading = node.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > header h2, :scope > header h3');
      if (heading)
        return clean(heading.textContent, 40);
    }
    return '';
  }

  function isInteractive(el: Element, role: string): boolean {
    if (INTERACTIVE_ROLES.has(role)) {
      if (role === 'option')
        return el.tagName !== 'OPTION';
      return true;
    }
    if ((el as HTMLElement).isContentEditable && !(el.parentElement as HTMLElement | null)?.isContentEditable)
      return true;
    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && Number(tabindex) >= 0 && !STRUCTURAL_ROLES.has(role))
      return true;
    if (el.hasAttribute('onclick'))
      return true;
    return false;
  }

  /** Elements without a role that look clickable (cursor: pointer), outermost only. */
  function looksClickable(el: Element): boolean {
    if (!/^(DIV|SPAN|LI|IMG|SVG|svg|I|P|LABEL|TD|SECTION|ARTICLE|FIGURE)$/.test(el.tagName))
      return false;
    if (getComputedStyle(el).cursor !== 'pointer')
      return false;
    const parent = el.parentElement;
    if (parent && getComputedStyle(parent).cursor === 'pointer')
      return false;
    // A pointer element that only wraps one real control is that control.
    if (el.querySelector('a[href],button,input,select,textarea,[role=button],[role=link]'))
      return false;
    return !!(textOf(el, 50) || el.querySelector('svg,img') || el.getAttribute('title'));
  }

  function propsOf(el: Element, role: string, opts: { focused?: Element | null } = {}): string {
    const p: string[] = [];
    const tag = el.tagName;
    const html = el as HTMLElement;
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      const input = el as HTMLInputElement;
      const type = (input.type || 'text').toLowerCase();
      if (!['checkbox', 'radio', 'button', 'submit', 'reset', 'image', 'file', 'range'].includes(type)) {
        if (type === 'password')
          p.push(`value="${input.value ? '•'.repeat(Math.min(input.value.length, 12)) : ''}"`);
        else if (input.value)
          p.push(`value="${clean(input.value, 80)}"`);
        if (input.placeholder && clean(input.placeholder) !== nameOf(el, role))
          p.push(`placeholder="${clean(input.placeholder, 60)}"`);
      }
      if (type === 'file' && input.files?.length)
        p.push(`files="${Array.from(input.files).map(f => f.name).join(', ')}"`);
      if (type === 'range')
        p.push(`value=${input.value}`, `min=${input.min || 0}`, `max=${input.max || 100}`);
      if (!['text', 'checkbox', 'radio', 'submit', 'button', 'search', 'number', 'range'].includes(type) && tag === 'INPUT')
        p.push(`type=${type}`);
      if (tag === 'TEXTAREA')
        p.push('multiline');
      if (input.readOnly)
        p.push('readonly');
      if (input.required)
        p.push('required');
    }
    if (tag === 'SELECT') {
      const select = el as HTMLSelectElement;
      const selected = Array.from(select.selectedOptions).map(o => clean(o.label || o.text, 60));
      p.push(`value="${selected.join(', ')}"`);
      p.push(`options=${select.options.length}`);
      if (select.multiple)
        p.push('multiple');
    }
    if (role === 'checkbox' || role === 'radio' || role === 'switch' || role === 'menuitemcheckbox' || role === 'menuitemradio') {
      const aria = el.getAttribute('aria-checked');
      const checked = tag === 'INPUT' ? (el as HTMLInputElement).checked : aria === 'true';
      if (aria === 'mixed' || (tag === 'INPUT' && (el as HTMLInputElement).indeterminate))
        p.push('mixed');
      else
        p.push(checked ? 'checked' : 'unchecked');
    }
    if (role === 'heading') {
      const level = el.getAttribute('aria-level') ?? (/^H(\d)$/.exec(tag)?.[1]);
      if (level)
        p.push(`level=${level}`);
    }
    if (role === 'link') {
      const href = el.getAttribute('href');
      if (href && !href.startsWith('javascript:'))
        p.push(`href="${shortHref((el as HTMLAnchorElement).href || href)}"`);
    }
    if (role === 'option' || role === 'tab' || role === 'treeitem' || role === 'gridcell') {
      if (el.getAttribute('aria-selected') === 'true' || (tag === 'OPTION' && (el as HTMLOptionElement).selected))
        p.push('selected');
    }
    const expanded = el.getAttribute('aria-expanded');
    if (expanded)
      p.push(`expanded=${expanded}`);
    else if (tag === 'DETAILS')
      p.push(`expanded=${(el as HTMLDetailsElement).open}`);
    else if (tag === 'SUMMARY' && el.parentElement?.tagName === 'DETAILS')
      p.push(`expanded=${(el.parentElement as HTMLDetailsElement).open}`);
    const pressed = el.getAttribute('aria-pressed');
    if (pressed)
      p.push(`pressed=${pressed}`);
    const popup = el.getAttribute('aria-haspopup');
    if (popup && popup !== 'false')
      p.push(`haspopup=${popup}`);
    if ((html as HTMLButtonElement).disabled || el.getAttribute('aria-disabled') === 'true')
      p.push('disabled');
    if (el.getAttribute('aria-invalid') === 'true')
      p.push('invalid');
    if (role === 'dialog' && (el.getAttribute('aria-modal') === 'true' || (tag === 'DIALOG' && el.matches(':modal'))))
      p.push('modal');
    if (role === 'slider' && tag !== 'INPUT' && el.getAttribute('aria-valuenow'))
      p.push(`value=${el.getAttribute('aria-valuenow')}`);
    if (opts.focused === el)
      p.push('focused');
    return p.length ? ' ' + p.join(' ') : '';
  }

  function shortHref(href: string): string {
    try {
      const u = new URL(href, location.href);
      const s = u.origin === location.origin ? u.pathname + u.search + u.hash : u.href;
      return s.length > 90 ? s.slice(0, 89) + '…' : s;
    } catch {
      return clean(href, 90);
    }
  }

  function line(el: Element, role: string, name: string, focused: Element | null, withHint: boolean): string {
    let s = role;
    if (name)
      s += ` "${name.replace(/"/g, '\\"')}"`;
    s += ` [${refFor(el)}]`;
    s += propsOf(el, role, { focused });
    if (withHint && !name) {
      const hint = hintOf(el);
      if (hint)
        s += ` hint="${hint}"`;
    }
    return s;
  }

  function deepActiveElement(): Element | null {
    let a: Element | null = document.activeElement;
    while (a && shadowRootOf(a)?.activeElement)
      a = shadowRootOf(a)!.activeElement;
    return a;
  }

  // ── snapshot ──

  function snapshot(opts: Opts): { items: Item[]; truncated?: boolean; header: string } {
    const filter = opts.filter === 'interactive' ? 'interactive' : 'all';
    const maxDepth = Number.isFinite(opts.depth) ? Number(opts.depth) : 15;
    const baseDepth = Number(opts.baseDepth ?? 0);
    const items: Item[] = [];
    const focused = deepActiveElement();
    const started = performance.now();
    let visited = 0;
    let truncated = false;
    const budgetMs = Number(opts.budgetMs ?? 4000);
    const maxNodes = Number(opts.maxNodes ?? 30000);

    let root: Element = document.body ?? document.documentElement;
    if (opts.refId)
      root = elFor(String(opts.refId));

    const textRun: string[] = [];
    let runDepth = 0;
    const flush = () => {
      if (!textRun.length)
        return;
      const t = clean(textRun.join(' '), 300);
      textRun.length = 0;
      if (t && filter === 'all')
        items.push({ depth: runDepth, line: `text "${t.replace(/"/g, '\\"')}"` });
    };

    const isPlainInline = (el: Element) =>
      INLINE_TAGS.has(el.tagName) && !el.hasAttribute('role') && !el.hasAttribute('tabindex') && !el.hasAttribute('onclick') && !shadowRootOf(el) && !el.querySelector(INTERACTIVE_SELECTOR);

    const walk = (node: Node, depth: number, noText: boolean) => {
      for (const child of childrenOf(node)) {
        if (truncated)
          return;
        if (child.nodeType === Node.TEXT_NODE) {
          if (!noText && filter === 'all') {
            const t = child.textContent ?? '';
            if (t.trim()) {
              if (!textRun.length)
                runDepth = depth;
              textRun.push(t);
            }
          }
          continue;
        }
        if (!(child instanceof Element))
          continue;
        if (++visited > maxNodes || (visited % 200 === 0 && performance.now() - started > budgetMs)) {
          truncated = true;
          return;
        }
        if (SKIP_TAGS.has(child.tagName) || child.getAttribute('aria-hidden') === 'true')
          continue;
        if (isHidden(child))
          continue;
        if (filter === 'all' && !noText && isPlainInline(child)) {
          const t = (child as HTMLElement).innerText ?? child.textContent ?? '';
          if (child.tagName === 'BR') {
            flush();
          } else if (t.trim()) {
            if (!textRun.length)
              runDepth = depth;
            textRun.push(t);
          }
          continue;
        }
        let role = roleOf(child);
        let interactive = isInteractive(child, role);
        if (!role && !interactive && looksClickable(child)) {
          role = 'clickable';
          interactive = true;
        }
        if (!role && interactive)
          role = 'generic';
        const emit = filter === 'interactive' ? interactive || role === 'iframe' : !!role;
        if (emit) {
          flush();
          const name = nameOf(child, role);
          if (filter === 'interactive' && role === 'iframe') {
            items.push({ depth: 0, frame: tokenFor(child) });
            continue;
          }
          items.push({ depth: filter === 'interactive' ? 0 : depth, line: line(child, role, name, focused, interactive) });
          if (role === 'iframe') {
            items.push({ depth: depth + 1, frame: tokenFor(child) });
            continue;
          }
          if (child.tagName === 'SELECT') {
            if (filter === 'all')
              listOptions(child as HTMLSelectElement, depth + 1, items);
            continue;
          }
          const leaf = LEAF_ROLES.has(role) && !child.querySelector(INTERACTIVE_SELECTOR.replace(',img,svg', '').replace(',label', ''));
          if (leaf || depth + 1 >= maxDepth + baseDepth)
            continue;
          walk(child, filter === 'interactive' ? 0 : depth + 1, noText || NAME_FROM_CONTENT.has(role));
        } else {
          const block = !INLINE_TAGS.has(child.tagName);
          if (block)
            flush();
          walk(child, depth, noText);
          if (block)
            flush();
        }
      }
    };

    if (opts.refId) {
      const role = roleOf(root) || (isInteractive(root, '') ? 'generic' : 'element');
      items.push({ depth: baseDepth, line: line(root, role, nameOf(root, role), focused, true) });
      if (root.tagName === 'IFRAME' || root.tagName === 'FRAME')
        items.push({ depth: baseDepth + 1, frame: tokenFor(root) });
      else
        walk(root, baseDepth + 1, false);
    } else {
      walk(root, baseDepth, false);
    }
    flush();

    const se = document.scrollingElement ?? document.documentElement;
    const header = `Viewport ${innerWidth}x${innerHeight}, scrolled to ${Math.round(scrollX)},${Math.round(scrollY)} of ${se.scrollWidth}x${se.scrollHeight}.`;
    const modal = topModal();
    return { items, truncated, header: modal ? `${header}\nA modal dialog is open: ${modal}. Elements outside it may not respond.` : header };
  }

  function listOptions(select: HTMLSelectElement, depth: number, items: Item[]): void {
    const options = Array.from(select.options);
    for (const option of options.slice(0, 25))
      items.push({ depth, line: `option "${clean(option.label || option.text, 80)}" [${refFor(option)}]${option.selected ? ' selected' : ''}${option.disabled ? ' disabled' : ''}${option.value !== option.text ? ` value="${clean(option.value, 40)}"` : ''}` });
    if (options.length > 25)
      items.push({ depth, line: `… ${options.length - 25} more options (use form_input with the option text)` });
  }


  function topModal(): string {
    const candidates = Array.from(document.querySelectorAll('dialog[open], [aria-modal="true"], [role="dialog"], [role="alertdialog"]'));
    for (const el of candidates.reverse()) {
      if (isHidden(el))
        continue;
      const modal = (el.tagName === 'DIALOG' && el.matches(':modal')) || el.getAttribute('aria-modal') === 'true';
      if (!modal)
        continue;
      const role = roleOf(el) || 'dialog';
      const name = nameOf(el, role);
      return `${role}${name ? ` "${name}"` : ''} [${refFor(el)}]`;
    }
    return '';
  }

  // ── find ──

  const STOP = new Set(['the', 'a', 'an', 'on', 'in', 'of', 'for', 'to', 'with', 'that', 'which', 'is', 'page', 'element', 'elements', 'this', 'at', 'and', 'or', 'its', 'my', 'me', 'please', 'find', 'where', 'can', 'i', 'contains', 'containing', 'called', 'named', 'labeled', 'labelled', 'text', 'says', 'saying', 'shows', 'showing', 'any', 'all', 'some', 'there', 'one']);
  const ROLE_WORDS: Record<string, string[]> = {
    button: ['button', 'clickable'], btn: ['button'], link: ['link'], links: ['link'], hyperlink: ['link'], anchor: ['link'],
    input: ['textbox', 'searchbox', 'combobox', 'spinbutton'], field: ['textbox', 'searchbox', 'combobox', 'spinbutton'], textbox: ['textbox', 'searchbox'], textfield: ['textbox'], box: ['textbox', 'searchbox', 'combobox', 'checkbox'],
    bar: ['searchbox', 'textbox', 'navigation', 'toolbar'], search: ['searchbox'], searchbox: ['searchbox'], textarea: ['textbox'],
    checkbox: ['checkbox'], check: ['checkbox'], tick: ['checkbox'], radio: ['radio'], toggle: ['switch', 'checkbox', 'button'], switch: ['switch', 'checkbox'],
    dropdown: ['combobox', 'listbox', 'button'], select: ['combobox', 'listbox'], picker: ['combobox', 'listbox', 'button'], combobox: ['combobox'], menu: ['menu', 'menuitem', 'combobox', 'button'], option: ['option', 'menuitem'],
    image: ['img'], img: ['img'], picture: ['img'], photo: ['img'], icon: ['img', 'button'], logo: ['img', 'link'],
    heading: ['heading'], title: ['heading'], header: ['heading', 'banner'], headline: ['heading'],
    tab: ['tab'], slider: ['slider'], dialog: ['dialog', 'alertdialog'], modal: ['dialog', 'alertdialog'], popup: ['dialog', 'menu'],
    form: ['form'], nav: ['navigation'], navigation: ['navigation'], table: ['table'], row: ['row'], list: ['list'], item: ['listitem', 'menuitem', 'option'],
    product: [], card: [], text: [], paragraph: [], label: [],
  };

  function tokens(s: string): string[] {
    return s.toLowerCase().replace(/[^\p{L}\p{N}\s'-]/gu, ' ').split(/\s+/).filter(Boolean);
  }

  function find(query: string, opts: Opts): { matches: Array<{ ref: string; line: string; score: number }>; total: number } {
    const q = query.trim();
    const quoted = Array.from(q.matchAll(/["“']([^"”']+)["”']/g)).map(m => m[1].toLowerCase());
    const words = tokens(q);
    const roleHints = new Set<string>();
    const content: string[] = [];
    for (const w of words) {
      const singular = w.endsWith('s') && ROLE_WORDS[w.slice(0, -1)] ? w.slice(0, -1) : w;
      if (ROLE_WORDS[singular]) {
        ROLE_WORDS[singular].forEach(r => roleHints.add(r));
        if (singular === 'search' || singular === 'menu' || singular === 'logo' || singular === 'title' || singular === 'header' || singular === 'icon' || singular === 'product' || singular === 'card')
          content.push(singular);
        continue;
      }
      if (!STOP.has(w))
        content.push(w);
    }
    const phrase = content.join(' ');
    const focused = deepActiveElement();
    const scored: Array<{ el: Element; role: string; name: string; score: number }> = [];

    const consider = (el: Element) => {
      let role = roleOf(el);
      let interactive = isInteractive(el, role);
      if (!role && !interactive && looksClickable(el)) {
        role = 'clickable';
        interactive = true;
      }
      const directText = Array.from(el.childNodes).some(n => n.nodeType === Node.TEXT_NODE && n.textContent!.trim().length > 1);
      if (!interactive && !role && !directText)
        return;
      if (!interactive && !role)
        role = 'text';
      if (!interactive && !role)
        return;
      const name = role === 'text' ? textOf(el, 160) : nameOf(el, role);
      const fields: Array<[string, number]> = [
        [name.toLowerCase(), 3],
        [(el.getAttribute('placeholder') ?? '').toLowerCase(), 3],
        [(el.getAttribute('title') ?? '').toLowerCase(), 2],
        [(el.getAttribute('aria-label') ?? '').toLowerCase(), 2],
        [(el.getAttribute('aria-description') ?? '').toLowerCase(), 1],
        [[el.id, el.getAttribute('name'), el.getAttribute('data-testid'), typeof el.className === 'string' ? el.className : '', el.getAttribute('type'), el.getAttribute('href')?.slice(0, 80), iconName(el)].join(' ').toLowerCase().replace(/[-_/.#]/g, ' '), 1],
      ];
      if (role !== 'text' && !NAME_FROM_CONTENT.has(role) && interactive)
        fields.push([textOf(el, 120).toLowerCase(), 1]);
      let score = 0;
      let matched = 0;
      for (const word of content) {
        let best = 0;
        for (const [value, weight] of fields) {
          if (!value)
            continue;
          if (new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRe(word)}([^\\p{L}\\p{N}]|$)`, 'u').test(value))
            best = Math.max(best, weight);
          else if (word.length > 3 && value.includes(word))
            best = Math.max(best, weight * 0.6);
        }
        if (best > 0)
          matched++;
        score += best;
      }
      if (content.length && matched === 0 && !(roleHints.size && roleHints.has(role) && content.every(w => ['search', 'menu', 'logo', 'title', 'header', 'icon', 'product', 'card'].includes(w))))
        return;
      if (content.length && matched === content.length)
        score += 3;
      if (phrase && name.toLowerCase().includes(phrase))
        score += 4;
      for (const qt of quoted) {
        if (name.toLowerCase().includes(qt) || textOf(el, 300).toLowerCase().includes(qt))
          score += 5;
        else
          score -= 4;
      }
      if (roleHints.size) {
        if (roleHints.has(role))
          score += 4;
        else if (role === 'text' || role === 'generic')
          score -= 2;
      }
      if (role === 'searchbox' && content.includes('search'))
        score += 3;
      if (interactive)
        score += 0.5;
      if (inViewport(el))
        score += 0.5;
      if (role === 'text')
        score -= Math.min(2, name.length / 200);
      if (score <= 0)
        return;
      scored.push({ el, role, name, score });
    };

    const walk = (node: Node) => {
      for (const child of childrenOf(node)) {
        if (!(child instanceof Element))
          continue;
        if (SKIP_TAGS.has(child.tagName) || child.getAttribute('aria-hidden') === 'true' || isHidden(child))
          continue;
        consider(child);
        walk(child);
      }
    };
    walk(document.body ?? document.documentElement);

    // Prefer the element itself over a wrapper that matched through its text.
    scored.sort((a, b) => b.score - a.score);
    const kept: typeof scored = [];
    for (const s of scored) {
      if (kept.some(k => k.score >= s.score && k.el.contains(s.el) && k.role !== 'text' && s.role === 'text'))
        continue;
      if (s.role === 'text' && kept.some(k => s.el.contains(k.el) && k.score >= s.score - 1))
        continue;
      kept.push(s);
    }
    const limit = Number(opts.limit ?? 20);
    return {
      total: kept.length,
      matches: kept.slice(0, limit).map(s => {
        const context = contextOf(s.el);
        const base = s.role === 'text' ? `text "${s.name}" [${refFor(s.el)}]` : line(s.el, s.role, s.name, focused, true);
        return { ref: refFor(s.el), score: Math.round(s.score * 10) / 10, line: context && !base.includes(`in:${context}`) ? `${base} — in "${context}"` : base };
      }),
    };
  }

  function escapeRe(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // ── page text ──

  function pageText(opts: Opts): { text: string; source: string } {
    const max = Number(opts.maxChars ?? 50000);
    let root: Element | null = null;
    let source = 'body';
    const articles = Array.from(document.querySelectorAll('article')).filter(a => !isHidden(a) && (a as HTMLElement).innerText.length > 400);
    if (articles.length === 1) {
      root = articles[0];
      source = 'article';
    }
    if (!root) {
      const main = document.querySelector('main, [role="main"]');
      if (main && !isHidden(main) && (main as HTMLElement).innerText.trim().length > 200) {
        root = main;
        source = 'main';
      }
    }
    if (!root)
      root = document.body ?? document.documentElement;
    const skipChrome = source === 'body';
    const out: string[] = [];
    let current = '';
    let length = 0;
    const push = () => {
      const t = current.replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim();
      if (t) {
        out.push(t);
        length += t.length + 2;
      }
      current = '';
    };
    const walk = (node: Node, listPrefix: string) => {
      if (length > max)
        return;
      if (node.nodeType === Node.TEXT_NODE) {
        current += node.textContent;
        return;
      }
      if (!(node instanceof Element))
        return;
      const tag = node.tagName;
      if (SKIP_TAGS.has(tag) || node.hasAttribute(INDICATOR_ATTR) || node.getAttribute('aria-hidden') === 'true')
        return;
      if (isHidden(node))
        return;
      if (skipChrome && (tag === 'NAV' || tag === 'ASIDE' || (tag === 'FOOTER' && !node.closest('article')) || node.getAttribute('role') === 'navigation'))
        return;
      if (/^H[1-6]$/.test(tag)) {
        push();
        current = '#'.repeat(Number(tag[1])) + ' ' + textOf(node, 300);
        push();
        return;
      }
      if (tag === 'BR') {
        current += '\n';
        return;
      }
      if (tag === 'IMG') {
        const alt = node.getAttribute('alt');
        if (alt && alt.length > 3)
          current += ` [image: ${clean(alt, 80)}] `;
        return;
      }
      if (tag === 'PRE') {
        push();
        current = '```\n' + (node as HTMLElement).innerText + '\n```';
        push();
        return;
      }
      if (tag === 'TR') {
        push();
        const cells = Array.from((node as HTMLTableRowElement).cells).map(c => clean((c as HTMLElement).innerText, 200));
        current = '| ' + cells.join(' | ') + ' |';
        push();
        return;
      }
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT')
        return;
      const display = getComputedStyle(node).display;
      const block = display !== 'inline' && display !== 'inline-block' && display !== 'contents' && !INLINE_TAGS.has(tag) && tag !== 'A';
      if (block)
        push();
      if (tag === 'LI') {
        const parent = node.parentElement;
        const index = parent?.tagName === 'OL' ? Array.from(parent.children).indexOf(node) + 1 : 0;
        current = `${listPrefix}${index ? index + '.' : '-'} `;
      }
      if (tag === 'BLOCKQUOTE')
        current = '> ';
      const nextPrefix = tag === 'UL' || tag === 'OL' ? listPrefix + '  ' : listPrefix;
      for (const child of childrenOf(node))
        walk(child, tag === 'LI' ? nextPrefix : nextPrefix);
      if (block)
        push();
    };
    walk(root, '');
    push();
    let text = out.join('\n\n');
    if (text.length > max)
      text = text.slice(0, max);
    return { text, source };
  }

  // ── geometry ──

  function deepElementFromPoint(x: number, y: number): Element | null {
    let el = document.elementFromPoint(x, y);
    for (let i = 0; el && i < 10; i++) {
      const root = shadowRootOf(el);
      const inner = root?.elementFromPoint(x, y);
      if (!inner || inner === el)
        break;
      el = inner;
    }
    return el;
  }

  function describe(el: Element | null): string {
    if (!el)
      return 'nothing';
    const role = roleOf(el) || el.tagName.toLowerCase();
    const name = nameOf(el, roleOf(el)) || textOf(el, 40);
    return `${role}${name ? ` "${clean(name, 60)}"` : ''}`;
  }

  function resolve(ref: string, opts: Opts): { x: number; y: number; desc: string; covered?: string; inViewport: boolean } {
    let el = elFor(ref);
    let target: Element = el;
    let rect = visibleRect(el);
    // A visually hidden checkbox or radio is usually toggled through its label.
    if (!rect && (el as HTMLInputElement).labels?.length) {
      target = (el as HTMLInputElement).labels![0];
      rect = visibleRect(target);
    }
    if (!rect)
      throw new AgentError(`${ref} (${describe(el)}) is not visible on the page, so it cannot be clicked. It may be in a closed menu or collapsed section; open that first, or use form_input for form fields.`, 'not_visible');
    if (opts.scroll) {
      const fully = rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth;
      if (!fully) {
        target.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' as ScrollBehavior });
        rect = visibleRect(target) ?? rect;
      }
    }
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, innerWidth);
    const bottom = Math.min(rect.bottom, innerHeight);
    const inView = right > left && bottom > top;
    const x = inView ? (left + right) / 2 : rect.left + rect.width / 2;
    const y = inView ? (top + bottom) / 2 : rect.top + rect.height / 2;
    let covered: string | undefined;
    if (inView) {
      const hit = deepElementFromPoint(x, y);
      const ok = hit && (hit === target || target.contains(hit) || hit.contains(target) && hit.tagName === 'LABEL' || isLabelFor(hit, el) || composedContains(target, hit));
      if (!ok && hit && !(hit.tagName === 'IFRAME' && target.tagName === 'IFRAME'))
        covered = describe(hit);
    }
    return { x, y, desc: describe(el), covered, inViewport: inView };
  }

  function composedContains(parent: Element, child: Element): boolean {
    let node: Node | null = child;
    while (node) {
      if (node === parent)
        return true;
      node = (node as Element).assignedSlot ?? node.parentNode ?? ((node as ShadowRoot).host ?? null);
    }
    return false;
  }

  function isLabelFor(hit: Element, el: Element): boolean {
    const label = hit.closest('label');
    return !!label && ((label as HTMLLabelElement).control === el || label.contains(el));
  }

  function visibleRect(el: Element): DOMRect | null {
    if (isHidden(el))
      return null;
    const rects = Array.from(el.getClientRects()).filter(r => r.width > 0 && r.height > 0);
    if (rects.length)
      return rects[0];
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 ? r : null;
  }

  function frameRects(): Array<{ token: string; x: number; y: number }> {
    const out: Array<{ token: string; x: number; y: number }> = [];
    const visit = (root: Document | ShadowRoot) => {
      for (const el of Array.from(root.querySelectorAll('iframe,frame'))) {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        out.push({
          token: tokenFor(el),
          x: r.left + el.clientLeft + parseFloat(s.paddingLeft || '0'),
          y: r.top + el.clientTop + parseFloat(s.paddingTop || '0'),
        });
      }
      for (const el of Array.from(root.querySelectorAll('*'))) {
        const sr = shadowRootOf(el);
        if (sr)
          visit(sr);
      }
    };
    visit(document);
    return out;
  }

  // ── forms ──

  function setNativeValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string): void {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter)
      setter.call(el, value);
    else
      el.value = value;
  }

  function fire(el: Element, ...types: string[]): void {
    for (const type of types) {
      const event = type === 'input' ? new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }) : new Event(type, { bubbles: true, composed: true });
      el.dispatchEvent(event);
    }
  }

  function truthy(value: unknown): boolean {
    if (typeof value === 'boolean')
      return value;
    const s = String(value).trim().toLowerCase();
    return !['false', '0', 'no', 'off', 'unchecked', ''].includes(s);
  }

  function formInput(ref: string, value: unknown): string {
    const el = elFor(ref);
    const role = roleOf(el);
    const label = describe(el);
    const html = el as HTMLElement;
    if ((el as HTMLInputElement).disabled)
      throw new AgentError(`${label} [${ref}] is disabled.`, 'disabled');
    if (el.tagName === 'SELECT') {
      const select = el as HTMLSelectElement;
      const wanted = Array.isArray(value) ? value.map(String) : [String(value)];
      const options = Array.from(select.options);
      const pick = (w: string) => options.find(o => o.value === w)
        ?? options.find(o => o.text.trim() === w.trim() || o.label.trim() === w.trim())
        ?? options.find(o => o.text.trim().toLowerCase() === w.trim().toLowerCase())
        ?? options.find(o => o.text.toLowerCase().includes(w.trim().toLowerCase()));
      const chosen = wanted.map(pick);
      if (chosen.some(o => !o)) {
        const list = options.slice(0, 30).map(o => `"${clean(o.text, 40)}"${o.value !== o.text ? ` (value ${o.value})` : ''}`).join(', ');
        throw new AgentError(`No option matches ${JSON.stringify(value)} in ${label}. Options: ${list}${options.length > 30 ? ', …' : ''}`, 'no_option');
      }
      select.focus();
      if (select.multiple) {
        for (const o of options)
          o.selected = chosen.includes(o);
      } else {
        setNativeValue(select, chosen[0]!.value);
        chosen[0]!.selected = true;
      }
      fire(select, 'input', 'change');
      return `Selected "${chosen.map(o => clean(o!.text, 60)).join(', ')}" in ${label}.`;
    }
    if (el.tagName === 'INPUT') {
      const input = el as HTMLInputElement;
      const type = (input.type || 'text').toLowerCase();
      if (type === 'checkbox' || type === 'radio') {
        const want = truthy(value);
        if (type === 'radio' && !want)
          throw new AgentError(`A radio button cannot be unchecked directly; choose another option in its group.`, 'bad_value');
        if (input.checked !== want)
          input.click();
        if (input.checked !== want) {
          input.checked = want;
          fire(input, 'input', 'change');
        }
        return `${want ? 'Checked' : 'Unchecked'} ${label}.`;
      }
      if (type === 'file')
        throw new AgentError(`${label} is a file input. Use file_upload with paths, or upload_image with a screenshot id.`, 'bad_target');
      if (['button', 'submit', 'reset', 'image'].includes(type))
        throw new AgentError(`${label} is a button, not a field. Click it with computer left_click.`, 'bad_target');
      if (input.readOnly)
        throw new AgentError(`${label} is read-only.`, 'readonly');
      input.focus();
      setNativeValue(input, String(value));
      fire(input, 'input', 'change');
      const now = input.value;
      if (type !== 'password' && String(value) !== '' && now === '' && ['number', 'date', 'time', 'datetime-local', 'month', 'week', 'email', 'color', 'range'].includes(type))
        throw new AgentError(`${label} did not accept ${JSON.stringify(value)} (a ${type} input). Use the format it expects, e.g. 2026-12-31 for dates.`, 'bad_value');
      return `Set ${label} to ${type === 'password' ? '(hidden)' : JSON.stringify(now)}.`;
    }
    if (el.tagName === 'TEXTAREA') {
      const area = el as HTMLTextAreaElement;
      if (area.readOnly)
        throw new AgentError(`${label} is read-only.`, 'readonly');
      area.focus();
      setNativeValue(area, String(value));
      fire(area, 'input', 'change');
      return `Set ${label} to ${JSON.stringify(clean(area.value, 120))}.`;
    }
    if (html.isContentEditable) {
      html.focus();
      const selection = getSelection();
      const range = document.createRange();
      range.selectNodeContents(html);
      selection?.removeAllRanges();
      selection?.addRange(range);
      const ok = document.execCommand('insertText', false, String(value));
      if (!ok)
        html.textContent = String(value);
      fire(html, 'input', 'change');
      return `Set ${label} to ${JSON.stringify(clean(html.innerText, 120))}.`;
    }
    if (role === 'checkbox' || role === 'switch' || role === 'radio' || role === 'menuitemcheckbox') {
      const want = truthy(value);
      const now = el.getAttribute('aria-checked') === 'true';
      if (now !== want)
        html.click();
      return `${want ? 'Checked' : 'Unchecked'} ${label}${(el.getAttribute('aria-checked') === 'true') !== want ? ' (the page did not update aria-checked; check with a screenshot)' : ''}.`;
    }
    if (role === 'slider' || role === 'spinbutton')
      throw new AgentError(`${label} is a custom ${role}. Click it and use arrow keys (computer key) instead.`, 'bad_target');
    const inner = el.querySelector('input:not([type=hidden]),textarea,select,[contenteditable=""],[contenteditable="true"]');
    if (inner)
      return formInput(refFor(inner), value);
    throw new AgentError(`${label} [${ref}] is not a form field. Use computer to click it and type, or find the field's own ref with read_page filter "interactive".`, 'bad_target');
  }

  // ── files ──

  function makeFiles(files: Array<{ name: string; mimeType: string; data: string; lastModified?: number }>): DataTransfer {
    const dt = new DataTransfer();
    for (const f of files) {
      const binary = atob(f.data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++)
        bytes[i] = binary.charCodeAt(i);
      dt.items.add(new File([bytes], f.name, { type: f.mimeType, lastModified: f.lastModified ?? Date.now() }));
    }
    return dt;
  }

  function fileInputFor(el: Element): HTMLInputElement | null {
    if (el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'file')
      return el as HTMLInputElement;
    if (el.tagName === 'LABEL') {
      const control = (el as HTMLLabelElement).control;
      if (control instanceof HTMLInputElement && control.type === 'file')
        return control;
    }
    const inner = el.querySelector('input[type=file]') ?? shadowRootOf(el)?.querySelector('input[type=file]');
    return inner as HTMLInputElement | null;
  }

  function setFiles(ref: string, files: Array<{ name: string; mimeType: string; data: string }>): string {
    const el = elFor(ref);
    const input = fileInputFor(el);
    const dt = makeFiles(files);
    const names = files.map(f => f.name).join(', ');
    if (input) {
      if (!input.multiple && files.length > 1)
        throw new AgentError(`${describe(input)} takes one file, but ${files.length} were given.`, 'bad_value');
      input.files = dt.files;
      fire(input, 'input', 'change');
      return `Attached ${names} to ${describe(input)}.`;
    }
    dropOn(el, dt);
    return `Dropped ${names} onto ${describe(el)}.`;
  }

  function dropOn(el: Element, dt: DataTransfer, point?: { x: number; y: number }): void {
    const r = el.getBoundingClientRect();
    const clientX = point?.x ?? r.left + r.width / 2;
    const clientY = point?.y ?? r.top + r.height / 2;
    for (const type of ['dragenter', 'dragover', 'drop']) {
      el.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt, clientX, clientY }));
    }
  }

  function dropAt(x: number, y: number, files: Array<{ name: string; mimeType: string; data: string }>): string {
    const el = deepElementFromPoint(x, y);
    if (!el)
      throw new AgentError(`There is no element at (${Math.round(x)}, ${Math.round(y)}).`, 'bad_target');
    const input = el.tagName === 'INPUT' && (el as HTMLInputElement).type === 'file' ? el as HTMLInputElement : null;
    const dt = makeFiles(files);
    if (input) {
      input.files = dt.files;
      fire(input, 'input', 'change');
      return `Attached ${files.map(f => f.name).join(', ')} to ${describe(input)}.`;
    }
    dropOn(el, dt, { x, y });
    return `Dropped ${files.map(f => f.name).join(', ')} onto ${describe(el)}.`;
  }

  // ── misc ──

  function scrollTo(ref: string): string {
    const el = elFor(ref);
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior });
    return `Scrolled ${describe(el)} [${ref}] into view.`;
  }

  function hit(x: number, y: number): string {
    const el = deepElementFromPoint(x, y);
    if (!el)
      return '';
    const interactive = el.closest('a[href],button,input,select,textarea,[role=button],[role=link],[role=checkbox],[role=tab],[role=menuitem],[role=option],label,summary,[onclick],[tabindex]') ?? el;
    const role = roleOf(interactive);
    return `${describe(interactive)}${role || isInteractive(interactive, role) ? ` [${refFor(interactive)}]` : ''}`;
  }

  function info(): Record<string, unknown> {
    const focused = deepActiveElement();
    const se = document.scrollingElement ?? document.documentElement;
    return {
      url: location.href,
      title: document.title,
      focused: focused && focused !== document.body ? `${describe(focused)} [${refFor(focused)}]` : '',
      scrollX: Math.round(scrollX), scrollY: Math.round(scrollY),
      scrollWidth: se.scrollWidth, scrollHeight: se.scrollHeight,
      width: innerWidth, height: innerHeight,
      readyState: document.readyState,
    };
  }

  /** Facts about the element at a point or ref, for risky-action checks and GIF labels. */
  function target(ref: string | null, x?: number, y?: number): { text: string; role: string; form?: string; frame?: { token: string; x: number; y: number } } {
    let el: Element | null = ref ? elFor(ref) : deepElementFromPoint(x ?? 0, y ?? 0);
    if (!el)
      return { text: '', role: '' };
    // A point inside an iframe: the background asks the child frame what is under the point.
    if (!ref && (el.tagName === 'IFRAME' || el.tagName === 'FRAME')) {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      const left = r.left + el.clientLeft + parseFloat(s.paddingLeft || '0');
      const top = r.top + el.clientTop + parseFloat(s.paddingTop || '0');
      return {
        text: [el.getAttribute('title') ?? '', el.getAttribute('name') ?? '', el.id].join(' ').trim(),
        role: 'iframe',
        frame: { token: tokenFor(el), x: (x ?? 0) - left, y: (y ?? 0) - top },
      };
    }
    el = el.closest('a[href],button,input,[role=button],[role=link],[role=menuitem],summary') ?? el;
    const role = roleOf(el);
    const form = el.closest('form');
    return {
      text: [nameOf(el, role) || textOf(el, 80), el.getAttribute('value') ?? '', el.getAttribute('title') ?? '', el.id, el.getAttribute('name') ?? '', el.getAttribute('data-testid') ?? ''].join(' ').trim(),
      role,
      form: form ? clean([form.getAttribute('action'), form.id, form.getAttribute('name'), form.getAttribute('aria-label')].filter(Boolean).join(' '), 120) : undefined,
    };
  }

  /**
   * What pressing Enter in the focused element would trigger, for the risky action check: a text
   * field submits its form (so the form's submit button counts), and in a chat box Enter often
   * presses the nearby Send button.
   */
  function enterTarget(): { text: string; role: string; frame?: { token: string } } {
    const el = deepActiveElement();
    if (!el || el === document.body || el === document.documentElement)
      return { text: '', role: '' };
    // Focus is inside an iframe (a rich text editor, a chat widget): ask that frame.
    if (el.tagName === 'IFRAME' || el.tagName === 'FRAME')
      return { text: [el.getAttribute('title') ?? '', el.getAttribute('name') ?? ''].join(' ').trim(), role: 'iframe', frame: { token: tokenFor(el) } };
    const input = el as HTMLInputElement;
    const isTextField = el.tagName === 'INPUT' && !['button', 'submit', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color'].includes(input.type);
    if (isTextField && !input.form) {
      // A search or chat box outside a form: Enter usually presses a button next to it.
      return nearbySendButton(el) ?? messageBox(el);
    }
    if (isTextField) {
      const form = input.form;
      if (!form)
        return { text: '', role: '' };
      const submit = form.querySelector('button:not([type]), button[type=submit], input[type=submit], input[type=image]');
      const formText = clean([form.getAttribute('action'), form.id, form.getAttribute('name'), form.getAttribute('aria-label')].filter(Boolean).join(' '), 120);
      if (submit) {
        const t = target(refFor(submit));
        return { text: `${t.text} ${formText}`.trim(), role: t.role || 'button' };
      }
      return { text: formText, role: 'form' };
    }
    if (el.tagName === 'TEXTAREA' || (el as HTMLElement).isContentEditable) {
      // A message box: Enter usually sends. With no Send button in sight, describe the box itself,
      // so a chat box ("Message #general") still counts as sending.
      return nearbySendButton(el) ?? messageBox(el);
    }
    return target(refFor(el));
  }

  /** A text box with no button next to it. In a chat ("Message #general", "Write a reply") Enter sends. */
  function messageBox(el: Element): { text: string; role: string } {
    const label = clean([nameOf(el, roleOf(el)), el.getAttribute('placeholder') ?? '', el.getAttribute('aria-placeholder') ?? '', el.getAttribute('data-placeholder') ?? ''].join(' '), 80);
    const role = roleOf(el) || 'textbox';
    if (/\b(message|messages|chat|reply|comment|dm|write to)\b|mensaje|escribe/i.test(label))
      return { text: `send message (Enter in "${label}")`, role };
    return { text: label, role };
  }

  function nearbySendButton(el: Element): { text: string; role: string } | undefined {
    const box = el.getBoundingClientRect();
    // Only buttons right next to the box count, not any button elsewhere on the page.
    const near = (b: Element) => {
      const r = b.getBoundingClientRect();
      return r.width > 0 && Math.abs((r.top + r.bottom) / 2 - (box.top + box.bottom) / 2) < box.height / 2 + 120 && r.left < box.right + 300 && r.right > box.left - 300;
    };
    let node: Element | null = el;
    for (let i = 0; node && i < 5; i++) {
      node = node.parentElement;
      const buttons = node ? Array.from(node.querySelectorAll('button, [role=button], input[type=submit]')).slice(0, 12) : [];
      const send = buttons.find(b => near(b) && /\b(send|post|reply|submit|publish|comment|tweet|search)\b|enviar|publicar|responder/i.test(`${nameOf(b, roleOf(b))} ${b.getAttribute('type') === 'submit' ? 'submit' : ''}`));
      if (send) {
        const t = target(refFor(send));
        return { text: t.text, role: t.role || 'button' };
      }
    }
    return undefined;
  }

  /** For workflow replay: find the element that best matches a recorded description. */
  function locate(step: Opts): string {
    const candidates: Array<{ el: Element; score: number }> = [];
    if (step.selector) {
      try {
        const el = document.querySelector(step.selector);
        if (el && !isHidden(el))
          candidates.push({ el, score: 5 });
      } catch {}
    }
    const want = clean(step.name ?? '', 100).toLowerCase();
    const walk = (node: Node) => {
      for (const child of childrenOf(node)) {
        if (!(child instanceof Element) || SKIP_TAGS.has(child.tagName) || isHidden(child))
          continue;
        const role = roleOf(child);
        if (step.role && role === step.role) {
          const name = nameOf(child, role).toLowerCase();
          let score = 0;
          if (want && name === want)
            score += 6;
          else if (want && name.includes(want))
            score += 3;
          if (step.id && child.id === step.id)
            score += 4;
          if (step.testid && child.getAttribute('data-testid') === step.testid)
            score += 5;
          if (step.fieldName && child.getAttribute('name') === step.fieldName)
            score += 4;
          if (score > 0)
            candidates.push({ el: child, score });
        }
        walk(child);
      }
    };
    walk(document.body ?? document.documentElement);
    candidates.sort((a, b) => b.score - a.score);
    if (!candidates.length)
      throw new AgentError(`Cannot find ${step.role ?? 'element'} "${step.name ?? ''}" on this page.`, 'not_found');
    return refFor(candidates[0].el);
  }

  const api: Record<string, (...args: any[]) => unknown> = {
    snapshot, find, pageText, resolve, frameRects, formInput, setFiles, dropAt, scrollTo, hit, info, target, locate, enterTarget,
    ping: () => 'pong',
    myToken: () => myToken ?? null,
    postTokens: () => allFrameElements().map(tokenFor).length,
  };

  g.__aic = {
    /** Refs keep counting up across documents in a tab, so a ref from an old page never names an element on a new one. */
    bump(min: number) {
      if (Number.isFinite(min) && min > state.counter)
        state.counter = min;
    },
    /** The background tells each frame its id, so refs from subframes are unique in the tab. */
    frame(id: number) {
      if (id !== 0)
        state.prefix = `ref_f${id}_`;
    },
    get counter() {
      return state.counter;
    },
    call(method: string, args: unknown[]) {
      const fn = api[method];
      if (!fn)
        throw new AgentError(`Unknown page agent method ${method}`);
      return fn(...args);
    },
  };
})();
