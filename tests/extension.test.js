/**
 * tests/extension.test.js
 * Real integration & regression test suite executing background.js,
 * contentScript.js, and popup.js against a lightweight DOM + Chrome API harness.
 * Run with: node --test tests/extension.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const BACKGROUND_SRC = fs.readFileSync(path.join(ROOT, 'background.js'), 'utf8');
const CONTENT_SRC = fs.readFileSync(path.join(ROOT, 'contentScript.js'), 'utf8');
const POPUP_JS_SRC = fs.readFileSync(path.join(ROOT, 'popup.js'), 'utf8');
const POPUP_HTML_SRC = fs.readFileSync(path.join(ROOT, 'popup.html'), 'utf8');
const POPUP_CSS_SRC = fs.readFileSync(path.join(ROOT, 'popup.css'), 'utf8');

// ─── Minimal CSS.escape polyfill ────────────────────────────────────────────
function cssEscape(str) {
  return String(str).replace(/([^\w-])/g, '\\$1');
}

// ─── Lightweight DOM Harness ────────────────────────────────────────────────
function createDomEnvironment(initialUrl = 'https://example.com/dashboard') {
  class MockStyle {
    constructor(owner) {
      this._owner = owner;
      this._props = new Map();
      this._priorities = new Map();
    }
    get length() {
      return this._props.size;
    }
    setProperty(prop, val, priority = '') {
      const key = String(prop).toLowerCase();
      if (val === '' || val == null) {
        this._props.delete(key);
        this._priorities.delete(key);
      } else {
        this._props.set(key, String(val));
        if (priority) this._priorities.set(key, priority);
        else this._priorities.delete(key);
      }
      this._syncAttr();
    }
    getPropertyValue(prop) {
      return this._props.get(String(prop).toLowerCase()) || '';
    }
    get width() {
      return this._props.get('width') || '';
    }
    set width(v) {
      this.setProperty('width', v);
    }
    get cssText() {
      const parts = [];
      for (const [k, v] of this._props.entries()) {
        const prio = this._priorities.get(k) === 'important' ? ' !important' : '';
        parts.push(`${k}: ${v}${prio};`);
      }
      return parts.join(' ');
    }
    set cssText(str) {
      this._props.clear();
      this._priorities.clear();
      if (str && typeof str === 'string') {
        for (const chunk of str.split(';')) {
          const idx = chunk.indexOf(':');
          if (idx === -1) continue;
          const k = chunk.slice(0, idx).trim().toLowerCase();
          let v = chunk.slice(idx + 1).trim();
          let prio = '';
          if (/!important\s*$/i.test(v)) {
            prio = 'important';
            v = v.replace(/!important\s*$/i, '').trim();
          }
          if (k && v) {
            this._props.set(k, v);
            if (prio) this._priorities.set(k, prio);
          }
        }
      }
      this._syncAttr();
    }
    _syncAttr() {
      if (!this._owner) return;
      const text = this.cssText;
      if (text) this._owner._attrs.set('style', text);
      else this._owner._attrs.delete('style');
    }
  }

  // Allow numeric index access on MockStyle (dummy.style[i])
  function wrapStyle(owner) {
    const raw = new MockStyle(owner);
    return new Proxy(raw, {
      get(target, prop) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) {
          return Array.from(target._props.keys())[Number(prop)];
        }
        const val = target[prop];
        return typeof val === 'function' ? val.bind(target) : val;
      },
      set(target, prop, value) {
        target[prop] = value;
        return true;
      }
    });
  }

  class MockNode {
    constructor(nodeType) {
      this.nodeType = nodeType;
      this.parentNode = null;
      this.childNodes = [];
    }
    get parentElement() {
      return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null;
    }
    get previousSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx > 0 ? this.parentNode.childNodes[idx - 1] : null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx !== -1 && idx + 1 < this.parentNode.childNodes.length
        ? this.parentNode.childNodes[idx + 1]
        : null;
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur._isDocRoot) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }

  class MockText extends MockNode {
    constructor(value) {
      super(3);
      this.nodeValue = String(value ?? '');
    }
    get textContent() {
      return this.nodeValue;
    }
    set textContent(v) {
      this.nodeValue = String(v ?? '');
    }
  }

  class MockClassList {
    constructor(el) {
      this._el = el;
    }
    _list() {
      const cls = this._el._attrs.get('class') || '';
      return cls.split(/\s+/).filter(Boolean);
    }
    _save(arr) {
      if (arr.length) this._el._attrs.set('class', arr.join(' '));
      else this._el._attrs.delete('class');
    }
    get length() {
      return this._list().length;
    }
    contains(c) {
      return this._list().includes(c);
    }
    add(...items) {
      const arr = this._list();
      for (const c of items) if (!arr.includes(c)) arr.push(c);
      this._save(arr);
    }
    remove(...items) {
      this._save(this._list().filter(c => !items.includes(c)));
    }
    toggle(c, force) {
      const has = this.contains(c);
      const next = force !== undefined ? Boolean(force) : !has;
      if (next && !has) this.add(c);
      else if (!next && has) this.remove(c);
      return next;
    }
    [Symbol.iterator]() {
      return this._list()[Symbol.iterator]();
    }
  }

  function parseHtmlInto(container, html) {
    container.childNodes = [];
    if (!html || typeof html !== 'string') return;
    // Simple tokenizer for tags and text nodes sufficient for test fixtures
    const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    const stack = [container];
    let match;
    while ((match = tokenRe.exec(html)) !== null) {
      const [, isClose, rawTag, rawAttrs, text] = match;
      const parent = stack[stack.length - 1];
      if (text !== undefined) {
        if (text.length > 0) parent.appendChild(new MockText(text));
        continue;
      }
      const tag = rawTag.toLowerCase();
      if (isClose) {
        if (stack.length > 1) stack.pop();
        continue;
      }
      const el = new MockElement(tag, container._doc);
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am;
      while ((am = attrRe.exec(rawAttrs)) !== null) {
        el.setAttribute(am[1], am[2] ?? am[3] ?? am[4] ?? '');
      }
      parent.appendChild(el);
      const selfClosing = rawAttrs.trim().endsWith('/') || ['img', 'input', 'br', 'hr', 'meta', 'link'].includes(tag);
      if (!selfClosing) {
        stack.push(el);
      }
    }
  }

  class MockElement extends MockNode {
    constructor(tagName, doc) {
      super(1);
      this.tagName = String(tagName).toUpperCase();
      this._doc = doc;
      this._attrs = new Map();
      this.style = wrapStyle(this);
      this.classList = new MockClassList(this);
      this.listeners = new Map();
      this.disabled = false;
      this.hidden = false;
      this.checked = false;
      this.value = '';
      this.title = '';
      this.inert = false;
      this.files = [];
      this._textContent = '';
    }
    get id() {
      return this._attrs.get('id') || '';
    }
    set id(v) {
      if (v) this._attrs.set('id', String(v));
      else this._attrs.delete('id');
    }
    get className() {
      return this._attrs.get('class') || '';
    }
    set className(v) {
      if (v) this._attrs.set('class', String(v));
      else this._attrs.delete('class');
    }
    get children() {
      return this.childNodes.filter(n => n.nodeType === 1);
    }
    get firstElementChild() {
      return this.children[0] || null;
    }
    get firstChild() {
      return this.childNodes[0] || null;
    }
    get attributes() {
      return Array.from(this._attrs.entries()).map(([name, value]) => ({ name, value }));
    }
    getAttribute(name) {
      return this._attrs.has(name) ? this._attrs.get(name) : null;
    }
    setAttribute(name, value) {
      this._attrs.set(name, String(value));
      if (name === 'style') {
        this.style.cssText = String(value);
      }
      if (name === 'hidden') this.hidden = true;
    }
    removeAttribute(name) {
      this._attrs.delete(name);
      if (name === 'style') {
        this.style._props.clear();
        this.style._priorities.clear();
      }
      if (name === 'hidden') this.hidden = false;
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    get textContent() {
      if (this.tagName === 'STYLE' || this.tagName === 'SCRIPT') return this._textContent;
      if (this.childNodes.length === 0) return this._textContent;
      return this.childNodes.map(n => n.textContent).join('');
    }
    set textContent(v) {
      const str = String(v ?? '');
      if (this.tagName === 'STYLE' || this.tagName === 'SCRIPT') {
        this._textContent = str;
        return;
      }
      this._textContent = '';
      this.childNodes = str ? [new MockText(str)] : [];
      this.childNodes.forEach(n => { n.parentNode = this; });
    }
    get innerHTML() {
      return this.childNodes.map(n => n.nodeType === 3 ? n.nodeValue : n.outerHTML).join('');
    }
    set innerHTML(html) {
      parseHtmlInto(this, html);
    }
    get outerHTML() {
      const tag = this.tagName.toLowerCase();
      const attrs = Array.from(this._attrs.entries())
        .map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`)
        .join('');
      return `<${tag}${attrs}>${this.innerHTML}</${tag}>`;
    }
    appendChild(node) {
      if (node.parentNode) {
        const idx = node.parentNode.childNodes.indexOf(node);
        if (idx !== -1) node.parentNode.childNodes.splice(idx, 1);
      }
      node.parentNode = this;
      this.childNodes.push(node);
      if (this.tagName === 'HEAD' || this.tagName === 'HTML' || this.isConnected) {
        this._doc._onNodeAppended(node);
      }
      return node;
    }
    insertBefore(newNode, refNode) {
      if (!refNode) return this.appendChild(newNode);
      if (newNode.parentNode) {
        const oldIdx = newNode.parentNode.childNodes.indexOf(newNode);
        if (oldIdx !== -1) newNode.parentNode.childNodes.splice(oldIdx, 1);
      }
      const idx = this.childNodes.indexOf(refNode);
      newNode.parentNode = this;
      if (idx === -1) this.childNodes.push(newNode);
      else this.childNodes.splice(idx, 0, newNode);
      return newNode;
    }
    remove() {
      if (this.parentNode) {
        const idx = this.parentNode.childNodes.indexOf(this);
        if (idx !== -1) this.parentNode.childNodes.splice(idx, 1);
        this.parentNode = null;
      }
    }
    removeChild(node) {
      const idx = this.childNodes.indexOf(node);
      if (idx !== -1) {
        this.childNodes.splice(idx, 1);
        node.parentNode = null;
      }
      return node;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx !== -1) list.splice(idx, 1);
    }
    dispatchEvent(evt) {
      const list = this.listeners.get(evt.type) || [];
      for (const fn of list.slice()) fn(evt);
    }
    click() {
      this.dispatchEvent({ type: 'click', target: this, stopPropagation() {} });
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSimpleSelector(cur, sel)) return cur;
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      return querySelectorAllIn(this, selector);
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  function matchesSegment(el, seg) {
    if (!el || el.nodeType !== 1) return false;
    let rest = seg.trim();
    if (!rest) return false;

    // Validate malformed selector characters
    if (/[{}\[\]]/.test(rest.replace(/\[[^\]]*\]/g, ''))) {
      throw new Error('Invalid selector: ' + seg);
    }

    // Extract :nth-of-type(n)
    let nthOfType = null;
    const nthMatch = rest.match(/:nth-of-type\((\d+)\)/);
    if (nthMatch) {
      nthOfType = Number(nthMatch[1]);
      rest = rest.replace(nthMatch[0], '');
    }

    // Extract [attr="val"] or [attr]
    const attrFilters = [];
    rest = rest.replace(/\[([^\]=]+)(?:="([^"]*)")?\]/g, (_, a, v) => {
      attrFilters.push({ a: a.trim(), v });
      return '';
    });

    // Extract #id and .class tokens
    const idMatch = rest.match(/#([a-zA-Z0-9_\\:-]+)/);
    const idVal = idMatch ? idMatch[1].replace(/\\/g, '') : null;
    if (idMatch) rest = rest.replace(idMatch[0], '');

    const classes = [];
    rest = rest.replace(/\.([a-zA-Z0-9_\\:-]+)/g, (_, c) => {
      classes.push(c.replace(/\\/g, ''));
      return '';
    });

    const tag = rest.trim().toLowerCase();
    if (tag && tag !== '*' && el.tagName.toLowerCase() !== tag) return false;
    if (idVal && el.id !== idVal) return false;
    for (const c of classes) if (!el.classList.contains(c)) return false;
    for (const f of attrFilters) {
      if (!el.hasAttribute(f.a)) return false;
      if (f.v !== undefined && el.getAttribute(f.a) !== f.v) return false;
    }
    if (nthOfType !== null) {
      const parent = el.parentNode;
      if (!parent) return false;
      const sameTag = parent.children.filter(c => c.tagName === el.tagName);
      if (sameTag.indexOf(el) + 1 !== nthOfType) return false;
    }
    return true;
  }

  function matchesSimpleSelector(el, selector) {
    if (!selector || typeof selector !== 'string') throw new Error('Invalid selector');
    if (/[{}]/.test(selector)) throw new Error('Invalid selector');
    const trimmed = selector.trim();
    if (!trimmed) throw new Error('Empty selector');

    const childParts = trimmed.split('>').map(s => s.trim());
    let cur = el;
    for (let i = childParts.length - 1; i >= 0; i--) {
      if (!cur || !matchesSegment(cur, childParts[i])) return false;
      if (i > 0) cur = cur.parentNode;
    }
    return true;
  }

  function collectElements(root, out = []) {
    for (const child of root.childNodes || []) {
      if (child.nodeType === 1) {
        out.push(child);
        collectElements(child, out);
      }
    }
    return out;
  }

  function querySelectorAllIn(root, selector) {
    if (!selector || typeof selector !== 'string' || /[{}]/.test(selector)) {
      throw new Error('DOMException: Invalid selector ' + selector);
    }
    // Check invalid CSS like "div[" or "???"
    if (/[\[\]]/.test(selector) && !/^[a-zA-Z0-9_.*#:\-\s>()[\]="'\\]+$/.test(selector)) {
      throw new Error('DOMException: Invalid selector ' + selector);
    }
    if (/^[?!@$%^&]/.test(selector.trim())) {
      throw new Error('DOMException: Invalid selector ' + selector);
    }

    const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length === 0) throw new Error('DOMException: Empty selector');
    const all = collectElements(root);
    const matched = [];
    for (const el of all) {
      for (const p of parts) {
        if (matchesSimpleSelector(el, p)) {
          matched.push(el);
          break;
        }
      }
    }
    return matched;
  }

  class MockTemplate extends MockElement {
    constructor(doc) {
      super('template', doc);
      this.content = new MockElement('#document-fragment', doc);
      this.content._doc = doc;
    }
    set innerHTML(html) {
      parseHtmlInto(this.content, html);
    }
    get innerHTML() {
      return this.content.innerHTML;
    }
  }

  const observers = [];
  class MockMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.records = [];
      this.disconnected = false;
      observers.push(this);
    }
    observe(target, options) {
      this.target = target;
      this.options = options;
      this.disconnected = false;
    }
    disconnect() {
      this.disconnected = true;
    }
    takeRecords() {
      const out = this.records.slice();
      this.records = [];
      return out;
    }
    _trigger(records) {
      if (!this.disconnected) this.cb(records, this);
    }
  }

  const docListeners = new Map();
  const winListeners = new Map();
  let scriptAppendBehavior = null;

  const doc = {
    readyState: 'complete',
    visibilityState: 'visible',
    _doc: null,
    _onNodeAppended(node) {
      if (node.tagName === 'SCRIPT' && scriptAppendBehavior) {
        scriptAppendBehavior(node);
      }
    },
    createElement(tag) {
      if (String(tag).toLowerCase() === 'template') return new MockTemplate(doc);
      return new MockElement(tag, doc);
    },
    createElementNS(_ns, tag) {
      return new MockElement(tag, doc);
    },
    createTextNode(val) {
      return new MockText(val);
    },
    createDocumentFragment() {
      const frag = new MockElement('#document-fragment', doc);
      return frag;
    },
    createTreeWalker(root) {
      const texts = [];
      function walk(n) {
        for (const c of n.childNodes || []) {
          if (c.nodeType === 3) texts.push(c);
          else walk(c);
        }
      }
      walk(root);
      let idx = 0;
      return {
        nextNode() {
          return idx < texts.length ? texts[idx++] : null;
        }
      };
    },
    getElementById(id) {
      return collectElements(doc.documentElement).find(el => el.id === id) || null;
    },
    querySelectorAll(sel) {
      return querySelectorAllIn(doc.documentElement, sel);
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent(evt) {
      for (const fn of (docListeners.get(evt.type) || []).slice()) fn(evt);
    }
  };
  doc._doc = doc;

  const html = new MockElement('html', doc);
  html._isDocRoot = true;
  const head = new MockElement('head', doc);
  const body = new MockElement('body', doc);
  html.appendChild(head);
  html.appendChild(body);
  doc.documentElement = html;
  doc.head = head;
  doc.body = body;

  const win = {
    location: { href: initialUrl },
    document: doc,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = winListeners.get(type);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx !== -1) arr.splice(idx, 1);
    },
    dispatchEvent(evt) {
      for (const fn of (winListeners.get(evt.type) || []).slice()) fn(evt);
    }
  };

  return {
    window: win,
    document: doc,
    MutationObserver: MockMutationObserver,
    observers,
    MockElement,
    MockText,
    setScriptBehavior(fn) {
      scriptAppendBehavior = fn;
    }
  };
}

// ─── Chrome API Mock Factory ────────────────────────────────────────────────
function createChromeMock(initialStore = {}) {
  const store = { ...initialStore };
  const messageListeners = [];
  const commandListeners = [];
  const tabUpdatedListeners = [];
  const badges = new Map();
  let lastError = null;
  let forceStorageError = null;

  const chrome = {
    runtime: {
      get lastError() {
        return lastError;
      },
      onMessage: {
        addListener(fn) {
          messageListeners.push(fn);
        }
      },
      sendMessage(msg, cb) {
        const res = Promise.resolve({ success: true });
        if (typeof cb === 'function') cb({ success: true });
        return res;
      }
    },
    storage: {
      local: {
        get(keys, cb) {
          const out = {};
          if (Array.isArray(keys)) {
            for (const k of keys) if (k in store) out[k] = structuredClone(store[k]);
          } else if (typeof keys === 'string') {
            if (keys in store) out[keys] = structuredClone(store[keys]);
          }
          cb(out);
        },
        set(obj, cb) {
          if (forceStorageError) {
            lastError = { message: forceStorageError };
            if (cb) cb();
            lastError = null;
            return;
          }
          Object.assign(store, structuredClone(obj));
          if (cb) cb();
        },
        remove(key, cb) {
          delete store[key];
          if (cb) cb();
        },
        getBytesInUse(key, cb) {
          const val = store[key];
          const bytes = val === undefined ? 0 : Buffer.byteLength(JSON.stringify(val), 'utf8');
          cb(bytes);
        }
      }
    },
    action: {
      setBadgeText({ text, tabId }) {
        badges.set(tabId, { ...(badges.get(tabId) || {}), text });
      },
      setBadgeBackgroundColor({ color, tabId }) {
        badges.set(tabId, { ...(badges.get(tabId) || {}), color });
      }
    },
    commands: {
      onCommand: {
        addListener(fn) {
          commandListeners.push(fn);
        }
      }
    },
    tabs: {
      _activeTab: { id: 1, url: 'https://example.com/dashboard' },
      _onSendMessage: null,
      query(_q, cb) {
        const res = [chrome.tabs._activeTab];
        if (cb) cb(res);
        return Promise.resolve(res);
      },
      get(tabId, cb) {
        cb({ id: tabId, url: chrome.tabs._activeTab.url });
      },
      sendMessage(tabId, msg, cb) {
        if (chrome.tabs._onSendMessage) {
          const out = chrome.tabs._onSendMessage(tabId, msg);
          if (out instanceof Promise) {
            return out.then(v => { if (cb) cb(v); return v; });
          }
          if (cb) cb(out);
          return Promise.resolve(out);
        }
        return dispatchToListeners(messageListeners, msg, { tab: { id: tabId } }, cb);
      },
      onUpdated: {
        addListener(fn) {
          tabUpdatedListeners.push(fn);
        }
      }
    },
    scripting: {
      _injected: [],
      _shouldFail: false,
      async executeScript(opts) {
        if (chrome.scripting._shouldFail) throw new Error('Cannot inject');
        chrome.scripting._injected.push(opts);
      }
    }
  };

  function dispatchToListeners(listeners, msg, sender, cb) {
    return new Promise((resolve) => {
      let responded = false;
      const sendResponse = (resp) => {
        if (responded) return;
        responded = true;
        if (cb) cb(resp);
        resolve(resp);
      };
      for (const fn of listeners) {
        const isAsync = fn(msg, sender, sendResponse);
        if (!isAsync && !responded) {
          // If listener didn't respond synchronously or async
        }
      }
    });
  }

  return {
    chrome,
    store,
    badges,
    messageListeners,
    commandListeners,
    tabUpdatedListeners,
    setStorageError(msg) { forceStorageError = msg; },
    sendMessage(msg) {
      return dispatchToListeners(messageListeners, msg, {});
    }
  };
}

// ─── Loaders for Real Extension Scripts ─────────────────────────────────────
function loadContentScript({ url = 'https://example.com/dashboard', initialStore = {}, readyState = 'complete', setupDom } = {}) {
  const dom = createDomEnvironment(url);
  dom.document.readyState = readyState;
  if (setupDom) setupDom(dom);

  const chromeMock = createChromeMock(initialStore);
  const context = {
    window: dom.window,
    document: dom.document,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_TEXT: 4 },
    MutationObserver: dom.MutationObserver,
    CSS: { escape: cssEscape },
    URL,
    chrome: chromeMock.chrome,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    console,
    Array,
    Object,
    Map,
    Set,
    Promise,
    Error,
    Date,
    Math,
    JSON,
    Buffer
  };
  dom.window.CSS = context.CSS;

  vm.runInNewContext(CONTENT_SRC, context, { filename: 'contentScript.js' });
  return { dom, chromeMock };
}

function loadBackground() {
  const chromeMock = createChromeMock();
  const context = {
    chrome: chromeMock.chrome,
    URL,
    console,
    Promise
  };
  vm.runInNewContext(BACKGROUND_SRC, context, { filename: 'background.js' });
  return { chromeMock, context };
}

// ─── Test Suites ────────────────────────────────────────────────────────────

describe('Background Service Worker (real background.js)', () => {
  test('keyboard shortcut injects content script and immediately toggles on pre-existing tab', async () => {
    const { chromeMock } = loadBackground();
    let callCount = 0;
    chromeMock.chrome.tabs._onSendMessage = async (_tabId, msg) => {
      callCount++;
      if (callCount === 1) throw new Error('Receiving end does not exist');
      assert.equal(msg.action, 'toggle');
      return { isActive: true, changesCount: 2 };
    };

    await chromeMock.commandListeners[0]('toggle-extension');
    assert.equal(chromeMock.chrome.scripting._injected.length, 1);
    assert.equal(callCount, 2, 'Must follow up injection with toggle message');
    assert.deepEqual(chromeMock.badges.get(1), { text: '2', color: '#0A84FF' });
  });

  test('tabs.onUpdated clears badge on full load even when url is present, and fires urlChanged only on SPA updates', () => {
    const { chromeMock } = loadBackground();
    const sent = [];
    chromeMock.chrome.tabs._onSendMessage = async (tabId, msg) => {
      sent.push({ tabId, msg });
    };

    chromeMock.badges.set(7, { text: '3' });
    // Full navigation: Chrome provides both status: 'loading' and url
    chromeMock.tabUpdatedListeners[0](7, { status: 'loading', url: 'https://example.com/next' });
    assert.equal(chromeMock.badges.get(7).text, '');
    assert.equal(sent.length, 0, 'Must NOT send urlChanged to unloading page');

    // SPA navigation: url changes without status: 'loading'
    chromeMock.tabUpdatedListeners[0](7, { url: 'https://example.com/spa-route' });
    assert.equal(sent.length, 1);
    assert.deepEqual(
      JSON.parse(JSON.stringify(sent[0].msg)),
      { action: 'urlChanged', newUrl: 'https://example.com/spa-route' }
    );
  });
});

describe('Content Script Core & Bug Fixes (real contentScript.js)', () => {
  test('recording is strictly OFF by default on install and reload, while preserving replay', async () => {
    const savedKey = 'devtools_persist_https://example.com/dashboard';
    const { dom, chromeMock } = loadContentScript({
      initialStore: {
        [savedKey]: [{ type: 'inlineStyle', selector: '#box', property: 'width', value: '100%', cssText: 'width: 100%;' }]
      },
      setupDom(d) {
        const box = d.document.createElement('div');
        box.id = 'box';
        box.style.width = '79%';
        d.document.body.appendChild(box);
      }
    });

    await new Promise(r => setTimeout(r, 20));
    const state = await chromeMock.sendMessage({ action: 'getState' });
    assert.equal(state.isActive, false, 'Recording must default to OFF');
    assert.equal(state.changesCount, 1, 'Saved changes must be preserved');
    assert.equal(dom.document.getElementById('box').style.width, '100%', 'Saved change must still replay when OFF');
  });

  test('injectJS persists changes even when tracking is OFF, keeps distinct scripts, and rejects CSP/errors', async () => {
    const { dom, chromeMock } = loadContentScript();
    await new Promise(r => setTimeout(r, 15));

    // Tracking is OFF by default
    const res1 = await chromeMock.sendMessage({ action: 'injectJS', code: 'window.a = 1;', label: 'Custom Override' });
    assert.equal(res1.success, true);
    assert.equal(res1.changesCount, 1);

    // Second script with same default label must NOT overwrite the first
    const res2 = await chromeMock.sendMessage({ action: 'injectJS', code: 'window.b = 2;', label: 'Custom Override' });
    assert.equal(res2.success, true);
    assert.equal(res2.changesCount, 2);

    const saved = chromeMock.store['devtools_persist_https://example.com/dashboard'];
    assert.equal(saved.length, 2);

    // Simulate CSP block on script append
    dom.setScriptBehavior(() => {
      dom.document.dispatchEvent({
        type: 'securitypolicyviolation',
        blockedURI: 'inline',
        violatedDirective: 'script-src'
      });
    });
    const resCsp = await chromeMock.sendMessage({ action: 'injectJS', code: 'alert(1)' });
    assert.equal(resCsp.success, false);
    assert.match(resCsp.error, /Content-Security-Policy/);
    assert.equal(chromeMock.store['devtools_persist_https://example.com/dashboard'].length, 2);
  });

  test('nodeInserted records exact insertIndex (no off-by-one) and restores element at middle position', async () => {
    let listEl;
    const { dom, chromeMock } = loadContentScript({
      setupDom(d) {
        listEl = d.document.createElement('ul');
        listEl.id = 'list';
        const liA = d.document.createElement('li');
        liA.textContent = 'A';
        const liB = d.document.createElement('li');
        liB.textContent = 'B';
        listEl.appendChild(liA);
        listEl.appendChild(liB);
        d.document.body.appendChild(listEl);
      }
    });
    await new Promise(r => setTimeout(r, 15));
    await chromeMock.sendMessage({ action: 'startTracking' });

    // Insert X between A and B -> [A, X, B]
    const liX = dom.document.createElement('li');
    liX.textContent = 'X';
    const liB = listEl.children[1];
    listEl.insertBefore(liX, liB);

    const mainObserver = dom.observers.find(o => !o.disconnected);
    mainObserver._trigger([{
      type: 'childList',
      target: listEl,
      addedNodes: [liX],
      removedNodes: [],
      nextSibling: liB,
      previousSibling: listEl.children[0]
    }]);

    const snap = await chromeMock.sendMessage({ action: 'saveSnapshot' });
    assert.equal(snap.changesCount, 1);

    const savedChanges = chromeMock.store['devtools_persist_https://example.com/dashboard'];
    assert.equal(savedChanges[0].insertIndex, 1);

    // Reload into fresh page with original [A, B]
    const reload = loadContentScript({
      initialStore: {
        'devtools_persist_https://example.com/dashboard': savedChanges
      },
      setupDom(d) {
        const ul = d.document.createElement('ul');
        ul.id = 'list';
        const a = d.document.createElement('li');
        a.textContent = 'A';
        const b = d.document.createElement('li');
        b.textContent = 'B';
        ul.appendChild(a);
        ul.appendChild(b);
        d.document.body.appendChild(ul);
      }
    });
    await new Promise(r => setTimeout(r, 30));
    const texts = reload.dom.document.getElementById('list').children.map(el => el.textContent);
    assert.deepEqual(texts, ['A', 'X', 'B']);
  });

  test('nodeRemoved records childIndex and removes only the targeted duplicate sibling on reload', async () => {
    let container;
    const { dom, chromeMock } = loadContentScript({
      setupDom(d) {
        container = d.document.createElement('div');
        container.id = 'cards';
        for (let i = 0; i < 3; i++) {
          const c = d.document.createElement('div');
          c.className = 'card';
          c.setAttribute('data-idx', String(i));
          c.textContent = 'Same text';
          container.appendChild(c);
        }
        d.document.body.appendChild(container);
      }
    });
    await new Promise(r => setTimeout(r, 15));
    await chromeMock.sendMessage({ action: 'startTracking' });

    const first = container.children[0];
    const second = container.children[1];
    second.remove();

    const mainObserver = dom.observers.find(o => !o.disconnected);
    mainObserver._trigger([{
      type: 'childList',
      target: container,
      addedNodes: [],
      removedNodes: [second],
      previousSibling: first,
      nextSibling: container.children[1]
    }]);

    await chromeMock.sendMessage({ action: 'saveSnapshot' });
    const saved = chromeMock.store['devtools_persist_https://example.com/dashboard'];
    assert.equal(saved[0].childIndex, 1);

    // Reload and verify only middle card (data-idx="1") is removed
    const reload = loadContentScript({
      initialStore: { 'devtools_persist_https://example.com/dashboard': saved },
      setupDom(d) {
        const cards = d.document.createElement('div');
        cards.id = 'cards';
        for (let i = 0; i < 3; i++) {
          const c = d.document.createElement('div');
          c.className = 'card';
          c.setAttribute('data-idx', String(i));
          c.textContent = 'Same text';
          cards.appendChild(c);
        }
        d.document.body.appendChild(cards);
      }
    });
    await new Promise(r => setTimeout(r, 30));
    const remaining = reload.dom.document.getElementById('cards').children.map(c => c.getAttribute('data-idx'));
    assert.deepEqual(remaining, ['0', '2']);
  });

  test('childList TEXT_NODE addition to empty element is captured and restored', async () => {
    let box;
    const { dom, chromeMock } = loadContentScript({
      setupDom(d) {
        box = d.document.createElement('div');
        box.id = 'empty-box';
        d.document.body.appendChild(box);
      }
    });
    await new Promise(r => setTimeout(r, 15));
    await chromeMock.sendMessage({ action: 'startTracking' });

    const textNode = dom.document.createTextNode('Added via DevTools');
    box.appendChild(textNode);

    const mainObserver = dom.observers.find(o => !o.disconnected);
    mainObserver._trigger([{
      type: 'childList',
      target: box,
      addedNodes: [textNode],
      removedNodes: []
    }]);

    await chromeMock.sendMessage({ action: 'saveSnapshot' });
    const saved = chromeMock.store['devtools_persist_https://example.com/dashboard'];
    assert.equal(saved.length, 1);
    assert.equal(saved[0].type, 'characterData');
    assert.equal(saved[0].newValue, 'Added via DevTools');

    const reload = loadContentScript({
      initialStore: { 'devtools_persist_https://example.com/dashboard': saved },
      setupDom(d) {
        const b = d.document.createElement('div');
        b.id = 'empty-box';
        d.document.body.appendChild(b);
      }
    });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(reload.dom.document.getElementById('empty-box').textContent, 'Added via DevTools');
  });

  test('clearing inline style persists and removes pre-existing inline style on reload', async () => {
    let box;
    const { dom, chromeMock } = loadContentScript({
      setupDom(d) {
        box = d.document.createElement('div');
        box.id = 'styled-box';
        box.setAttribute('style', 'width: 79%;');
        d.document.body.appendChild(box);
      }
    });
    await new Promise(r => setTimeout(r, 15));
    await chromeMock.sendMessage({ action: 'startTracking' });

    box.removeAttribute('style');
    const mainObserver = dom.observers.find(o => !o.disconnected);
    mainObserver._trigger([{
      type: 'attributes',
      target: box,
      attributeName: 'style',
      oldValue: 'width: 79%;'
    }]);

    await chromeMock.sendMessage({ action: 'saveSnapshot' });
    const saved = chromeMock.store['devtools_persist_https://example.com/dashboard'];
    assert.equal(saved[0].cleared, true);

    const reload = loadContentScript({
      initialStore: { 'devtools_persist_https://example.com/dashboard': saved },
      setupDom(d) {
        const b = d.document.createElement('div');
        b.id = 'styled-box';
        b.setAttribute('style', 'width: 79%;');
        d.document.body.appendChild(b);
      }
    });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(reload.dom.document.getElementById('styled-box').getAttribute('style'), null);
  });

  test('CSS !important preserves semicolons inside url(...) and quoted strings', async () => {
    const css = 'background-image: url("data:image/svg+xml;utf8,<svg></svg>"); content: "a;b"; width: 100%';
    const { dom } = loadContentScript({
      initialStore: {
        'devtools_persist_https://example.com/dashboard': [
          { type: 'inlineStyle', selector: '#hero', cssText: css }
        ]
      },
      setupDom(d) {
        const hero = d.document.createElement('div');
        hero.id = 'hero';
        d.document.body.appendChild(hero);
      }
    });
    await new Promise(r => setTimeout(r, 25));
    const overrideEl = dom.document.getElementById('__devtools_persist_overrides__');
    assert.ok(overrideEl);
    assert.ok(
      overrideEl.textContent.includes('url("data:image/svg+xml;utf8,<svg></svg>") !important;'),
      'Must not split semicolon inside data URI'
    );
    assert.ok(
      overrideEl.textContent.includes('content: "a;b" !important;'),
      'Must not split semicolon inside quotes'
    );
  });

  test('multi-box collision-free selectors isolate width edits to the target box only', async () => {
    let boxes = [];
    const { dom, chromeMock } = loadContentScript({
      setupDom(d) {
        const container = d.document.createElement('div');
        container.className = 'container';
        for (let i = 0; i < 3; i++) {
          const col = d.document.createElement('div');
          col.className = 'col';
          const box = d.document.createElement('div');
          box.className = 'box';
          box.style.width = '79%';
          col.appendChild(box);
          container.appendChild(col);
          boxes.push(box);
        }
        d.document.body.appendChild(container);
      }
    });
    await new Promise(r => setTimeout(r, 15));
    await chromeMock.sendMessage({ action: 'startTracking' });

    boxes[1].style.width = '100%';
    const mainObserver = dom.observers.find(o => !o.disconnected);
    mainObserver._trigger([{
      type: 'attributes',
      target: boxes[1],
      attributeName: 'style',
      oldValue: 'width: 79%;'
    }]);

    await chromeMock.sendMessage({ action: 'saveSnapshot' });
    const saved = chromeMock.store['devtools_persist_https://example.com/dashboard'];
    assert.equal(saved.length, 1);
    assert.equal(saved[0].property, 'width');
    assert.equal(saved[0].value, '100%');
    assert.ok(saved[0].selector.includes(':nth-of-type(2)'));

    // Reload into fresh multi-box page
    let reloadedBoxes = [];
    loadContentScript({
      initialStore: { 'devtools_persist_https://example.com/dashboard': saved },
      setupDom(d) {
        const container = d.document.createElement('div');
        container.className = 'container';
        for (let i = 0; i < 3; i++) {
          const col = d.document.createElement('div');
          col.className = 'col';
          const box = d.document.createElement('div');
          box.className = 'box';
          box.style.width = '79%';
          col.appendChild(box);
          container.appendChild(col);
          reloadedBoxes.push(box);
        }
        d.document.body.appendChild(container);
      }
    });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(reloadedBoxes[0].style.width, '79%');
    assert.equal(reloadedBoxes[1].style.width, '100%');
    assert.equal(reloadedBoxes[2].style.width, '79%');
  });

  test('startTracking then stopTracking before DOMContentLoaded does not attach observer on DOMContentLoaded', async () => {
    const { dom, chromeMock } = loadContentScript({ readyState: 'loading' });
    await new Promise(r => setTimeout(r, 15));

    await chromeMock.sendMessage({ action: 'startTracking' });
    await chromeMock.sendMessage({ action: 'stopTracking' });

    const beforeCount = dom.observers.length;
    dom.document.dispatchEvent({ type: 'DOMContentLoaded' });

    // No active MutationObserver should exist after DOMContentLoaded
    const activeObservers = dom.observers.filter(o => !o.disconnected);
    assert.equal(activeObservers.length, 0);
    assert.equal(dom.observers.length, beforeCount);
  });

  test('SPA urlChanged isolates save queue and never overwrites new route with old empty changes', async () => {
    const { dom, chromeMock } = loadContentScript({ url: 'https://example.com/pageA' });
    await new Promise(r => setTimeout(r, 15));
    await chromeMock.sendMessage({ action: 'startTracking' });

    const el = dom.document.createElement('div');
    el.id = 'title';
    dom.document.body.appendChild(el);
    el.style.width = '90%';

    const mainObserver = dom.observers.find(o => !o.disconnected);
    mainObserver._trigger([{
      type: 'attributes',
      target: el,
      attributeName: 'style',
      oldValue: ''
    }]);

    // Immediately switch SPA route while debounce timer is pending
    await chromeMock.sendMessage({ action: 'urlChanged', newUrl: 'https://example.com/pageB' });
    await new Promise(r => setTimeout(r, 25));

    const pageA = chromeMock.store['devtools_persist_https://example.com/pageA'];
    const pageB = chromeMock.store['devtools_persist_https://example.com/pageB'];
    assert.equal(pageA.length, 1, 'Page A pending change must be flushed to Page A key');
    assert.equal(pageB, undefined, 'Page B key must not be overwritten');
  });

  test('importChanges sanitizes scripts/on* handlers, rejects unsafe selectors, and catches storage errors', async () => {
    const { chromeMock } = loadContentScript();
    await new Promise(r => setTimeout(r, 15));

    const payload = JSON.stringify({
      changes: [
        { type: 'inlineStyle', selector: 'body {} * { color: red }', cssText: 'width: 100%;' },
        {
          type: 'nodeInserted',
          parentSelector: 'body',
          outerHTML: '<div onclick="alert(1)"><script>evil()</script><span>Safe</span></div>'
        }
      ]
    });

    const res = await chromeMock.sendMessage({ action: 'importChanges', json: payload });
    assert.equal(res.success, true);
    assert.equal(res.count, 1, 'Unsafe CSS selector must be rejected');

    const stored = chromeMock.store['devtools_persist_https://example.com/dashboard'];
    assert.ok(!stored[0].outerHTML.includes('<script'));
    assert.ok(!stored[0].outerHTML.includes('onclick'));
    assert.ok(stored[0].outerHTML.includes('<span>Safe</span>'));

    // Storage failure must reject cleanly instead of hanging sendResponse
    chromeMock.setStorageError('QUOTA_BYTES exceeded');
    const errRes = await chromeMock.sendMessage({ action: 'importChanges', json: payload });
    assert.equal(errRes.success, false);
    assert.match(errRes.error, /QUOTA_BYTES/);
  });

  test('clearAllChanges cancels pending debounced save timer', async () => {
    const { dom, chromeMock } = loadContentScript();
    await new Promise(r => setTimeout(r, 15));
    await chromeMock.sendMessage({ action: 'startTracking' });

    const el = dom.document.createElement('div');
    el.id = 'item';
    dom.document.body.appendChild(el);
    el.setAttribute('data-x', '1');
    const mainObserver = dom.observers.find(o => !o.disconnected);
    mainObserver._trigger([{ type: 'attributes', target: el, attributeName: 'data-x', oldValue: null }]);

    // Clear before 300ms debounce fires
    await chromeMock.sendMessage({ action: 'clearChanges' });
    await new Promise(r => setTimeout(r, 350));

    assert.equal(
      chromeMock.store['devtools_persist_https://example.com/dashboard'],
      undefined,
      'Pending flush must not recreate storage entry after clearAllChanges'
    );
  });

  test('waitForElement times out cleanly on missing selector and reveals page', async () => {
    const { dom, chromeMock } = loadContentScript({
      initialStore: {
        'devtools_persist_https://example.com/dashboard': [
          { type: 'inlineStyle', selector: '#does-not-exist', cssText: 'color: red;' }
        ]
      }
    });
    const start = Date.now();
    // Wait past ELEMENT_WAIT_TIMEOUT (1800ms) so waitForElement resolves null and removes antiflash
    await new Promise(r => setTimeout(r, 1900));
    const elapsed = Date.now() - start;
    assert.ok(elapsed >= 1800);
    assert.equal(dom.document.getElementById('__devtools_persist_antiflash__'), null);
    const state = await chromeMock.sendMessage({ action: 'getState' });
    assert.equal(state.changesCount, 1);
  });

  test('deleteChange persists immediately to storage and updates badge', async () => {
    const key = 'devtools_persist_https://example.com/dashboard';
    const { chromeMock } = loadContentScript({
      initialStore: {
        [key]: [
          { type: 'inlineStyle', selector: '#a', cssText: 'width: 100%;' },
          { type: 'inlineStyle', selector: '#b', cssText: 'color: red;' }
        ]
      }
    });
    await new Promise(r => setTimeout(r, 20));
    const res = await chromeMock.sendMessage({ action: 'deleteChange', index: 0 });
    assert.equal(res.success, true);
    assert.equal(res.changesCount, 1);
    assert.equal(chromeMock.store[key].length, 1);
    assert.equal(chromeMock.store[key][0].selector, '#b');
  });

  test('reEnforceSavedChanges defeats late website script resets on load', async () => {
    let box;
    const { dom } = loadContentScript({
      initialStore: {
        'devtools_persist_https://example.com/dashboard': [
          { type: 'inlineStyle', selector: '#box', property: 'width', value: '100%', cssText: 'width: 100%;' }
        ]
      },
      setupDom(d) {
        box = d.document.createElement('div');
        box.id = 'box';
        box.style.width = '79%';
        d.document.body.appendChild(box);
      }
    });
    await new Promise(r => setTimeout(r, 20));
    // Website script reverts width back to 79% before load event
    box.style.width = '79%';
    dom.window.dispatchEvent({ type: 'load' });
    assert.equal(box.style.width, '100%');
  });
});

describe('Simplified Popup UI & Controller (real popup.html, popup.css, popup.js)', () => {
  test('popup.html and popup.css have no external Google Fonts requests', () => {
    assert.equal(POPUP_HTML_SRC.includes('fonts.googleapis.com'), false);
    assert.equal(POPUP_CSS_SRC.includes('fonts.googleapis.com'), false);
  });

  test('every DOM id queried by popup.js exists in popup.html', () => {
    const idMatches = [...POPUP_JS_SRC.matchAll(/document\.getElementById\('([^']+)'\)/g)].map(m => m[1]);
    assert.ok(idMatches.length >= 15);
    for (const id of idMatches) {
      assert.ok(
        POPUP_HTML_SRC.includes(`id="${id}"`),
        `popup.html is missing id="${id}" queried by popup.js`
      );
    }
  });

  test('popup.js handles restricted tabs, inline clear confirm, JS injection, and rapid delete lock', () => {
    const dom = createDomEnvironment('chrome://extensions/');
    const ids = [
      'track-toggle', 'save-btn', 'clear-btn', 'clear-confirm-group',
      'confirm-clear-btn', 'cancel-clear-btn', 'dev-toggle-btn', 'dev-panel',
      'dev-chevron', 'debug-toggle', 'js-code', 'inject-js-btn', 'export-btn',
      'import-btn', 'import-file', 'changes-list', 'empty-state', 'status-label',
      'url-text', 'stat-changes', 'stat-size', 'restricted-notice',
      'restricted-text', 'main-content', 'toast-container', 'shortcut-kbd'
    ];
    const elements = new Map();
    for (const id of ids) {
      const el = dom.document.createElement(id.includes('btn') ? 'button' : 'div');
      el.id = id;
      if (id === 'save-btn' || id === 'inject-js-btn') {
        const span = dom.document.createElement('span');
        span.className = 'btn-label';
        span.textContent = id === 'save-btn' ? 'Save Snapshot' : 'Run & Save';
        el.appendChild(span);
        el.querySelector = (sel) => sel === '.btn-label' ? span : null;
      }
      dom.document.body.appendChild(el);
      elements.set(id, el);
    }

    const chromeMock = createChromeMock();
    const sentToTab = [];
    let deleteResponders = [];
    chromeMock.chrome.tabs._activeTab = { id: 42, url: 'https://example.com/app' };
    chromeMock.chrome.tabs.sendMessage = (_tabId, msg, cb) => {
      sentToTab.push(msg);
      if (msg.action === 'getState') {
        cb({ isActive: true, changesCount: 2, debugMode: true });
      } else if (msg.action === 'getChanges') {
        cb({
          changes: [
            { type: 'inlineStyle', selector: '#a', property: 'width', value: '100%', timestamp: Date.now() },
            { type: 'characterData', selector: '#b', newValue: 'Hi', timestamp: Date.now() }
          ]
        });
      } else if (msg.action === 'injectJS') {
        cb({ success: true, changesCount: 3 });
      } else if (msg.action === 'clearChanges') {
        cb({ success: true });
      } else if (msg.action === 'deleteChange') {
        deleteResponders.push(() => cb({ success: true, changesCount: 1 }));
      }
    };

    let confirmCalled = false;
    const activeTimers = new Set();
    const trackedSetTimeout = (fn, ms) => {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        fn();
      }, ms);
      activeTimers.add(id);
      return id;
    };
    const trackedClearTimeout = (id) => {
      activeTimers.delete(id);
      clearTimeout(id);
    };

    const context = {
      document: dom.document,
      navigator: { platform: 'Linux x86_64', userAgent: 'Linux' },
      chrome: chromeMock.chrome,
      Blob: class {},
      URL: { createObjectURL: () => 'blob:1', revokeObjectURL: () => {} },
      FileReader: class {},
      confirm: () => { confirmCalled = true; return true; },
      setTimeout: trackedSetTimeout,
      clearTimeout: trackedClearTimeout,
      Date,
      JSON,
      Math,
      console
    };

    vm.runInNewContext(POPUP_JS_SRC, context, { filename: 'popup.js' });
    dom.document.dispatchEvent({ type: 'DOMContentLoaded' });

    try {
      // Non-Mac shortcut hint
      assert.equal(elements.get('shortcut-kbd').textContent, 'Ctrl+Shift+D');
      // Debug toggle synced from getState
      assert.equal(elements.get('debug-toggle').checked, true);

      // Rapid delete lock: clicking two delete buttons before first finishes sends only 1 deleteChange
      const delButtons = elements.get('changes-list').querySelectorAll('.change-delete-btn');
      assert.equal(delButtons.length, 2);
      delButtons[0].click();
      delButtons[1].click();
      const deleteCalls = sentToTab.filter(m => m.action === 'deleteChange');
      assert.equal(deleteCalls.length, 1, 'Second rapid delete must be locked while first is in flight');
      deleteResponders[0]();

      // Inline clear confirmation without window.confirm()
      elements.get('clear-btn').click();
      assert.equal(confirmCalled, false, 'Must not call window.confirm()');
      assert.equal(elements.get('clear-confirm-group').hidden, false);
      elements.get('confirm-clear-btn').click();
      assert.ok(sentToTab.some(m => m.action === 'clearChanges'));

      // Inject JS preserves button label and refreshes stats
      elements.get('js-code').value = 'document.title = "Test";';
      elements.get('inject-js-btn').click();
      assert.equal(elements.get('inject-js-btn').querySelector('.btn-label').textContent, 'Run & Save');
    } finally {
      for (const id of activeTimers) clearTimeout(id);
    }
  });

  test('popup.js disables controls with inert on restricted chrome:// URLs', () => {
    const dom = createDomEnvironment('chrome://extensions/');
    const ids = [
      'track-toggle', 'save-btn', 'clear-btn', 'clear-confirm-group',
      'confirm-clear-btn', 'cancel-clear-btn', 'dev-toggle-btn', 'dev-panel',
      'dev-chevron', 'debug-toggle', 'js-code', 'inject-js-btn', 'export-btn',
      'import-btn', 'import-file', 'changes-list', 'empty-state', 'status-label',
      'url-text', 'stat-changes', 'stat-size', 'restricted-notice',
      'restricted-text', 'main-content', 'toast-container', 'shortcut-kbd'
    ];
    const elements = new Map();
    const mainEl = dom.document.createElement('main');
    mainEl.id = 'main-content';
    dom.document.body.appendChild(mainEl);
    elements.set('main-content', mainEl);

    for (const id of ids) {
      if (id === 'main-content') continue;
      const el = dom.document.createElement(id.includes('btn') ? 'button' : 'div');
      el.id = id;
      if (id === 'save-btn' || id === 'inject-js-btn') {
        const span = dom.document.createElement('span');
        span.className = 'btn-label';
        el.appendChild(span);
        el.querySelector = (sel) => sel === '.btn-label' ? span : null;
      }
      if (['track-toggle', 'save-btn', 'clear-btn', 'inject-js-btn', 'js-code'].includes(id)) {
        mainEl.appendChild(el);
      } else {
        dom.document.body.appendChild(el);
      }
      elements.set(id, el);
    }

    const chromeMock = createChromeMock();
    chromeMock.chrome.tabs._activeTab = { id: 9, url: 'chrome://settings' };

    const context = {
      document: dom.document,
      navigator: { platform: 'MacIntel', userAgent: 'Mac' },
      chrome: chromeMock.chrome,
      Blob: class {},
      URL: { createObjectURL: () => 'blob:1', revokeObjectURL: () => {} },
      FileReader: class {},
      setTimeout,
      clearTimeout,
      Date,
      JSON,
      Math,
      console
    };

    vm.runInNewContext(POPUP_JS_SRC, context, { filename: 'popup.js' });
    dom.document.dispatchEvent({ type: 'DOMContentLoaded' });

    assert.equal(elements.get('shortcut-kbd').textContent, '⌘⇧D');
    assert.equal(elements.get('restricted-notice').hidden, false);
    assert.equal(elements.get('main-content').inert, true);
    assert.equal(elements.get('save-btn').disabled, true);
  });
});
