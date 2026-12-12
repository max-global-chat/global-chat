// Harness for ~/workspace/global-chat/index.html
// Loads the REAL inline script from index.html into a Node vm with a stub DOM
// (no static-HTML parsing; getElementById auto-creates stubs), fake timers,
// FakeXHR and a fake IntersectionObserver. Lives with the project (not /tmp)
// so it survives VM restarts.
//
// loadApp(opts):
//   seedLocalStorage / seedSessionStorage: {key: value} pre-seeded stores
//   withHistory: provide window.history (pushState stack + back() firing popstate)
//   withSessionStorage: provide sessionStorage
//   withWindowEvents: provide window.addEventListener/removeEventListener/dispatchEvent
//   withDocumentEvents: provide document.addEventListener/removeEventListener/dispatchEvent
//   withServiceWorker: provide navigator.serviceWorker.register (recorded)
//   withIndexedDB: provide a fake IndexedDB (the 'gc_e2ee_v1' / 'kv'
//     store the app uses for Signal state and the identity mirror)
//   seedIndexedDB: {storeKey: value} pre-seeded kv entries; implies
//     withIndexedDB. A test carries the mirror across a simulated
//     reload by passing a previous app's idbDump() here, the way it
//     carries localStorage with seedLocalStorage + lsDump().
//   standalone: matchMedia('(display-mode: standalone|fullscreen|minimal-ui)')
//     matches (the app is already installed / running from the home screen)
//   iosUserAgent: use this UA string (iPhone Safari, in-app browsers, …)
//   navigatorLanguage: navigator.language value (default: ABSENT, so the
//     app's English fallback is exercised; 'hi-IN' tests Hindi first run)
//   navigatorStandalone: navigator.standalone === true (iOS home-screen launch)
//   innerHeight: provide window.innerHeight (default: ABSENT, so code that
//     falls back when it is missing keeps exercising that path)
//   visualViewport: {height, offsetTop?, scale?} — provide window.visualViewport
//     with addEventListener/dispatch; returned as app.visualViewport so tests
//     can mutate height/offsetTop/scale and fire 'resize'/'scroll'
//   clipboardFail: navigator.clipboard.writeText rejects (legacy copy path)
//   share: 'ok' | 'abort' | 'absent' | Error — navigator.share stub behaviour;
//     canShare() returns true unless opts.share === 'absent'; default (no opt)
//     leaves navigator.share/canShare ABSENT, as in a desktop browser
// Without those options the corresponding globals are ABSENT, so the app's
// guards (window.history && ..., typeof sessionStorage !== 'undefined', ...)
// are exercised too.
import vm from 'node:vm';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const HTML_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'index.html');

export function extractScript() {
  const html = fs.readFileSync(HTML_PATH, 'utf8');
  const blocks = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  if (!blocks.length) throw new Error('no inline script found in index.html');
  return blocks[blocks.length - 1][1];
}

// ---------------------------------------------------------------- stub DOM
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'circle', 'path', 'line', 'rect', 'polygon', 'ellipse', 'stop', 'use', 'animate']);
const ENT = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };
function decodeEnt(s) { return String(s).replace(/&(?:amp|lt|gt|quot|nbsp|#39);/g, (m) => ENT[m] || m); }

class StubText {
  constructor(text) { this.nodeType = 3; this.textContent = String(text); this.parentNode = null; }
}

function parseAttrs(s, el) {
  const re = /([a-zA-Z_:][a-zA-Z0-9_:\-\.]*)(\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = re.exec(s))) {
    const name = m[1];
    const val = m[2] !== undefined ? (m[3] !== undefined ? m[3] : (m[4] !== undefined ? m[4] : (m[5] || ''))) : '';
    el.setAttribute(name, val);
  }
}

function parseHTML(html, parent, doc) {
  const stack = [parent];
  const re = /<!--[\s\S]*?-->|<(\/?)([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[0].startsWith('<!--')) continue;
    if (m[5] !== undefined) {
      const text = decodeEnt(m[5]);
      if (text) { const t = new StubText(text); t.parentNode = stack[stack.length - 1]; stack[stack.length - 1].children.push(t); }
      continue;
    }
    const closing = !!m[1], tag = m[2].toLowerCase(), attrStr = m[3] || '', selfClose = !!m[4];
    if (closing) {
      for (let i = stack.length - 1; i > 0; i--) { if (stack[i].tagName.toLowerCase() === tag) { stack.length = i; break; } }
      continue;
    }
    const el = new StubEl(tag, doc);
    parseAttrs(attrStr, el);
    const top = stack[stack.length - 1];
    el.parentNode = top; top.children.push(el);
    if (!VOID.has(tag) && !selfClose) stack.push(el);
  }
}

function matchSimple(el, s) {
  if (!el || el.nodeType !== 1) return false;
  let rest = s, tag = null;
  const tm = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  if (tm) { tag = tm[1]; rest = rest.slice(tm[0].length); }
  if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
  while (rest.length) {
    if (rest[0] === '.') {
      const cm = rest.match(/^\.([a-zA-Z0-9_-]+)/); if (!cm) return false;
      if (!el._classSet.has(cm[1])) return false;
      rest = rest.slice(cm[0].length);
    } else if (rest[0] === '[') {
      const am = rest.match(/^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/); if (!am) return false;
      const name = am[1], val = am[2] !== undefined ? am[2] : (am[3] !== undefined ? am[3] : am[4]);
      if (val === undefined) { if (!el.hasAttribute(name)) return false; }
      else if (el.getAttribute(name) !== val) return false;
      rest = rest.slice(am[0].length);
    } else return false;
  }
  return true;
}

function tokenizeSelector(part) {
  // [{comb, simple}] — comb is null for the first, '>' or ' ' after
  const toks = [];
  const re = /\s*>\s*|\s+/g;
  let last = 0, m, pending = null;
  const push = (end) => {
    const chunk = part.slice(last, end).trim();
    if (chunk) toks.push({ comb: pending, simple: chunk });
    pending = null;
  };
  while ((m = re.exec(part))) {
    push(m.index);
    pending = m[0].includes('>') ? '>' : ' ';
    last = m.index + m[0].length;
  }
  push(part.length);
  if (toks.length) toks[0].comb = null;
  return toks;
}

function matchComplex(el, part) {
  const toks = tokenizeSelector(part);
  if (!toks.length) return false;
  let cur = el;
  for (let i = toks.length - 1; i >= 0; i--) {
    if (!matchSimple(cur, toks[i].simple)) return false;
    if (i === 0) return true;
    const comb = toks[i].comb;
    if (comb === '>') {
      cur = cur.parentNode;
      if (!cur || cur.nodeType !== 1) return false;
    } else {
      let a = cur.parentNode, found = false;
      while (a) {
        if (a.nodeType === 1 && matchSimple(a, toks[i - 1].simple)) { found = true; cur = a; break; }
        a = a.parentNode;
      }
      if (!found) return false;
    }
  }
  return true;
}

function matchesSelector(el, sel) {
  return sel.split(',').some((part) => matchComplex(el, part.trim()));
}

function escAttr(s) { return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;'); }
function escText(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
function serializeEl(el) {
  let out = '';
  for (const c of el.children) {
    if (c.nodeType === 3) { out += escText(c.textContent); continue; }
    const tag = c.tagName.toLowerCase();
    let attrs = '';
    for (const [k, v] of Object.entries(c.attributes)) {
      if (k === 'class') continue;
      attrs += ' ' + k + '="' + escAttr(v) + '"';
    }
    if (c._classSet.size) attrs += ' class="' + escAttr([...c._classSet].join(' ')) + '"';
    if (VOID.has(tag)) { out += '<' + tag + attrs + '>'; continue; }
    out += '<' + tag + attrs + '>' + serializeEl(c) + '</' + tag + '>';
  }
  return out;
}

function findAll(root, sel, out, includeSelf) {
  if (includeSelf && matchesSelector(root, sel)) out.push(root);
  for (const c of root.children || []) {
    if (c.nodeType === 1) {
      if (matchesSelector(c, sel)) out.push(c);
      findAll(c, sel, out, false);
    }
  }
  return out;
}

export class StubEl {
  constructor(tag, doc) {
    this.tagName = (tag || 'div').toUpperCase();
    this.nodeType = 1;
    this._doc = doc || null;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this._listeners = {};
    /* style is a plain bag with the CSSStyleDeclaration methods the app
       uses (setProperty/getPropertyValue), so documentElement.style can
       hold --app-height / --vv-top like a real browser. */
    this.style = {
      setProperty(n, v) { this[n] = v; },
      getPropertyValue(n) { return this[n] || ''; },
      removeProperty(n) { delete this[n]; },
    };
    this._classSet = new Set();
    this._html = '';
    this._isFragment = false;
    // media-ish props (harmless on non-media elements)
    this.paused = true; this.currentTime = 0; this.duration = NaN; this.readyState = 0;
    this.muted = false; this.error = null; this.volume = 1;
    this.scrollTop = 0; this.scrollHeight = 0; this.clientHeight = 0;
    this.disabled = false; this.value = ''; this.checked = false;
    this.src = ''; this.href = ''; this.download = ''; this.target = '';
    this.files = null; this._clicked = false; this._msTracked = false;
  }
  get id() { return this.attributes.id || ''; }
  set id(v) { this.setAttribute('id', v); }
  get className() { return [...this._classSet].join(' '); }
  set className(v) { this._classSet = new Set(String(v || '').split(/\s+/).filter(Boolean)); }
  get classList() {
    const self = this;
    return {
      add(...c) { c.forEach((x) => self._classSet.add(x)); },
      remove(...c) { c.forEach((x) => self._classSet.delete(x)); },
      toggle(c, force) {
        if (force === undefined) {
          if (self._classSet.has(c)) { self._classSet.delete(c); return false; }
          self._classSet.add(c); return true;
        }
        if (force) { self._classSet.add(c); return true; }
        self._classSet.delete(c); return false;
      },
      contains(c) { return self._classSet.has(c); },
    };
  }
  get textContent() { return this.children.map((c) => c.textContent || '').join(''); }
  set textContent(v) {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    const s = String(v == null ? '' : v);
    if (s) { const t = new StubText(s); t.parentNode = this; this.children = [t]; }
  }
  get innerHTML() { return serializeEl(this); }
  set innerHTML(v) {
    this._html = String(v == null ? '' : v);
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    if (this._html) parseHTML(this._html, this, this._doc);
  }
  getAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attributes, n) ? this.attributes[n] : null; }
  setAttribute(n, v) {
    this.attributes[n] = String(v);
    if (n === 'class') this._classSet = new Set(String(v).split(/\s+/).filter(Boolean));
    if (n === 'id' && this._doc) this._doc._byId.set(String(v), this);
  }
  removeAttribute(n) { delete this.attributes[n]; if (n === 'class') this._classSet = new Set(); }
  hasAttribute(n) { return Object.prototype.hasOwnProperty.call(this.attributes, n); }
  appendChild(child) {
    if (!child) return child;
    if (child._isFragment) {
      const kids = [...child.children];
      kids.forEach((k) => this.appendChild(k));
      child.children = [];
      return child;
    }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) { this.children.splice(i, 1); child.parentNode = null; }
    return child;
  }
  insertBefore(child, ref) {
    if (child._isFragment) { const kids = [...child.children]; kids.forEach((k) => this.insertBefore(k, ref)); child.children = []; return child; }
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i >= 0) this.children.splice(i, 0, child); else this.children.push(child);
    return child;
  }
  replaceChild(nw, old) {
    const i = this.children.indexOf(old);
    if (i < 0) return old;
    if (nw.parentNode) nw.parentNode.removeChild(nw);
    nw.parentNode = this; old.parentNode = null;
    this.children[i] = nw;
    return old;
  }
  contains(node) {
    let n = node;
    while (n) { if (n === this) return true; n = n.parentNode; }
    return false;
  }
  addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
  removeEventListener(type, fn) {
    const l = this._listeners[type]; if (!l) return;
    const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1);
  }
  dispatch(type, ev) {
    if (typeof type === 'object') { ev = type; type = ev.type; }
    ev = ev || {};
    if (!ev.target) ev.target = this;
    ev.currentTarget = this;
    for (const fn of (this._listeners[type] || []).slice()) fn.call(this, ev);
    return true;
  }
  dispatchEvent(ev) { return this.dispatch(ev.type, ev); }
  click() { this._clicked = true; this.dispatch('click', { target: this }); }
  focus() { if (this._doc) this._doc.activeElement = this; }
  select() {}
  blur() { if (this._doc && this._doc.activeElement === this) this._doc.activeElement = null; }
  play() { this.paused = false; this.dispatch('play', { target: this }); return undefined; }
  pause() { this.paused = true; this.dispatch('pause', { target: this }); }
  load() {}
  querySelector(sel) { const all = this.querySelectorAll(sel); return all[0] || null; }
  querySelectorAll(sel) { const out = []; for (const c of this.children) findAll(c, sel, out, true); return out; }
  closest(sel) {
    let n = this;
    while (n) { if (n.nodeType === 1 && matchesSelector(n, sel)) return n; n = n.parentNode; }
    return null;
  }
  cloneNode(deep) {
    const el = new StubEl(this.tagName, this._doc);
    el.attributes = { ...this.attributes };
    el._classSet = new Set(this._classSet);
    el.style = { ...this.style };
    el._html = this._html;
    el.paused = this.paused; el.currentTime = this.currentTime; el.duration = this.duration;
    el.readyState = this.readyState; el.muted = this.muted;
    el.disabled = this.disabled; el.value = this.value;
    el.src = this.src; el.href = this.href; el.download = this.download;
    if (deep) for (const c of this.children) {
      if (c.nodeType === 3) { const t = new StubText(c.textContent); t.parentNode = el; el.children.push(t); }
      else el.appendChild(c.cloneNode(true));
    }
    return el;
  }
}

function makeDocument() {
  const byId = new Map();
  const doc = {
    _byId: byId, createdAnchors: [], hidden: false, activeElement: null, title: '',
    documentElement: null, body: null, head: null,
    getElementById(id) {
      if (byId.has(id)) return byId.get(id);
      const el = new StubEl('div', doc);
      el.setAttribute('id', id);
      byId.set(id, el);
      return el;
    },
    createElement(tag) {
      const el = new StubEl(tag, doc);
      if (tag.toLowerCase() === 'a') doc.createdAnchors.push(el);
      return el;
    },
    createDocumentFragment() {
      const f = new StubEl('#document-fragment', doc);
      f._isFragment = true;
      return f;
    },
    createTextNode(t) { return new StubText(t); },
    querySelector(sel) { const all = this.querySelectorAll(sel); return all[0] || null; },
    querySelectorAll(sel) {
      const roots = [doc.documentElement, doc.body, doc.head, ...byId.values()];
      const out = [], seen = new Set();
      for (const r of roots) {
        if (!r) continue;
        for (const el of findAll(r, sel, [], true)) if (!seen.has(el)) { seen.add(el); out.push(el); }
      }
      return out;
    },
  };
  doc.documentElement = new StubEl('html', doc);
  doc.body = new StubEl('body', doc);
  doc.head = new StubEl('head', doc);
  return doc;
}

function makeTimers() {
  let now = 1793000000000; // fixed epoch (~29 Nov 2026)
  let nextId = 1;
  const timers = new Map();
  return {
    get now() { return now; },
    setTimeout(fn, ms = 0, ...args) { const id = nextId++; timers.set(id, { fn, at: now + Math.max(0, ms), interval: 0, args }); return id; },
    setInterval(fn, ms = 0, ...args) { const id = nextId++; timers.set(id, { fn, at: now + Math.max(0, ms), interval: Math.max(1, ms), args }); return id; },
    clearTimeout(id) { timers.delete(id); },
    clearInterval(id) { timers.delete(id); },
    tick(ms) {
      const end = now + ms;
      for (;;) {
        let best = null, bestAt = Infinity;
        for (const [id, t] of timers) if (t.at <= end && t.at < bestAt) { best = id; bestAt = t.at; }
        if (!best) break;
        const t = timers.get(best);
        now = bestAt;
        if (t.interval) t.at = now + t.interval; else timers.delete(best);
        t.fn(...t.args);
      }
      now = end;
    },
  };
}

export function makeFakeXHR() {
  class FakeXHR {
    constructor() {
      this.headers = {}; this.status = 0; this.responseText = ''; this.response = null;
      this.readyState = 0; this.responseType = ''; this.aborted = false; this.sent = false;
      this.upload = {};
      FakeXHR.instances.push(this);
    }
    open(method, url, async = true) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(body) { this.body = body; this.sent = true; }
    abort() { this.aborted = true; if (this.onabort) this.onabort(); }
    respond(status, body = '', response) {
      this.status = status;
      this.responseText = typeof body === 'string' ? body : '';
      if (response !== undefined) this.response = response;
      this.readyState = 4;
      if (this.onload) this.onload();
    }
    fail() { this.readyState = 4; if (this.onerror) this.onerror(); }
    progress(loaded, total, computable = true) { if (this.onprogress) this.onprogress({ loaded, total, lengthComputable: computable }); }
    uploadProgress(loaded, total) { if (this.upload.onprogress) this.upload.onprogress({ loaded, total, lengthComputable: true }); }
  }
  FakeXHR.instances = [];
  return FakeXHR;
}

// Fake fetch with a manually-stepped streaming body: each read() waits
// until the test calls step(), so chunk delivery (and therefore the
// Download % display) is fully deterministic. Mirrors the real
// Response shape the app uses: status, ok, headers.get('Content-Length'),
// body.getReader(), blob().
export function makeFakeFetch() {
  class FakeReader {
    constructor(chunks) { this._chunks = [...chunks]; this._waiters = []; }
    read() { return new Promise((resolve) => { this._waiters.push(resolve); }); }
    step() {
      const resolve = this._waiters.shift();
      if (!resolve) return false;
      if (this._chunks.length) resolve({ done: false, value: this._chunks.shift() });
      else resolve({ done: true, value: undefined });
      return true;
    }
  }
  class FakeResponse {
    constructor(status, chunks, opts = {}) {
      this.status = status;
      this.ok = status >= 200 && status < 300;
      this._chunks = chunks || [];
      this._contentLength = opts.contentLength !== undefined ? opts.contentLength : null;
      this.headers = { get: (n) => (String(n).toLowerCase() === 'content-length' ? this._contentLength : null) };
      this._reader = null;
      this.body = opts.noReader ? null : {
        getReader: () => {
          if (!this._reader) this._reader = new FakeReader(this._chunks);
          return this._reader;
        },
      };
    }
    async blob() { return new Blob(this._chunks); }
    async text() {
      return this._chunks.map((c) => (typeof c === 'string' ? c : new TextDecoder().decode(c))).join('');
    }
    async json() { return JSON.parse(await this.text()); }
  }
  const calls = [];
  async function fakeFetch(url) {
    const call = { url, response: null, reader: null, _resolve: null, _reject: null };
    call.respond = (status, chunks, opts = {}) => {
      const resp = new FakeResponse(status, chunks, opts);
      call.response = resp;
      call.reader = resp.body ? resp.body.getReader() : null;
      call._resolve(resp);
    };
    call.step = () => (call.reader ? call.reader.step() : false);
    call.fail = () => call._reject(new Error('network error'));
    calls.push(call);
    return new Promise((resolve, reject) => { call._resolve = resolve; call._reject = reject; });
  }
  fakeFetch.calls = calls;
  return fakeFetch;
}

export function makeFakeIO() {
  class FakeIO {
    constructor(cb, opts) { this.cb = cb; this.opts = opts; this.targets = []; FakeIO.instances.push(this); }
    observe(el) { if (!this.targets.includes(el)) this.targets.push(el); }
    unobserve(el) { this.targets = this.targets.filter((t) => t !== el); }
    disconnect() { this.targets = []; }
    static fire(entries) { for (const io of FakeIO.instances) io.cb(entries, io); }
  }
  FakeIO.instances = [];
  return FakeIO;
}

// Minimal fake IndexedDB, faithful for the app's one store only: the
// 'gc_e2ee_v1' database, 'kv' object store, string values, get/put/
// delete through requests whose onsuccess/onerror fire on a later
// microtask (so handlers attached after the call still run — the app
// attaches them synchronously after get()/put()/delete() returns).
// Both the app's Signal store (E2EE openDb) and the identity mirror
// (mirrorOpenDb) open the same database, so they share one underlying
// kv map here, exactly as in a real browser. `seedKv` pre-fills that
// map (keys are the store keys, e.g. 'id:uid', 'identity').
// A test wipes one store by simply not seeding it: seed only
// localStorage (IDB wipe) or only seedKv (localStorage wipe).
export function makeFakeIndexedDB(seedKv = {}) {
  const dbs = new Map(); // name -> { version, stores: Map<storeName, Map> }
  class FakeRequest {
    constructor() { this.result = null; this.error = null; this.onsuccess = null; this.onerror = null; this.onupgradeneeded = null; this.onblocked = null; }
  }
  class FakeObjectStore {
    constructor(map) { this._map = map; }
    get(key) {
      const req = new FakeRequest();
      req.result = this._map.has(key) ? this._map.get(key) : undefined;
      queueMicrotask(() => { if (typeof req.onsuccess === 'function') { try { req.onsuccess.call(req, { target: req }); } catch (e) {} } });
      return req;
    }
    put(value, key) {
      const req = new FakeRequest();
      this._map.set(key, value);
      req.result = key;
      queueMicrotask(() => { if (typeof req.onsuccess === 'function') { try { req.onsuccess.call(req, { target: req }); } catch (e) {} } });
      return req;
    }
    delete(key) {
      const req = new FakeRequest();
      this._map.delete(key);
      req.result = undefined;
      queueMicrotask(() => { if (typeof req.onsuccess === 'function') { try { req.onsuccess.call(req, { target: req }); } catch (e) {} } });
      return req;
    }
  }
  class FakeDB {
    constructor(rec) { this._rec = rec; }
    createObjectStore(name) {
      if (!this._rec.stores.has(name)) this._rec.stores.set(name, new Map());
      return new FakeObjectStore(this._rec.stores.get(name));
    }
    transaction(storeNames) {
      const name = Array.isArray(storeNames) ? storeNames[0] : storeNames;
      if (!this._rec.stores.has(name)) this._rec.stores.set(name, new Map());
      const store = new FakeObjectStore(this._rec.stores.get(name));
      return { objectStore: () => store };
    }
  }
  // The seeded database already exists at version 1 with its kv map,
  // so open() takes the no-upgrade path for it, like a real browser
  // opening an existing database.
  dbs.set('gc_e2ee_v1', { version: 1, stores: new Map([['kv', new Map(Object.entries(seedKv))]]) });
  const indexedDB = {
    open(name, version) {
      const req = new FakeRequest();
      let rec = dbs.get(name);
      let upgraded = false;
      if (!rec) { rec = { version: version || 1, stores: new Map() }; dbs.set(name, rec); upgraded = true; }
      else if (version && version > rec.version) { rec.version = version; upgraded = true; }
      const db = new FakeDB(rec);
      req.result = db;
      queueMicrotask(() => {
        if (upgraded && typeof req.onupgradeneeded === 'function') {
          try { req.onupgradeneeded.call(req, { target: req }); } catch (e) {}
        }
        if (typeof req.onsuccess === 'function') { try { req.onsuccess.call(req, { target: req }); } catch (e) {} }
      });
      return req;
    },
    _dumpKv() {
      const rec = dbs.get('gc_e2ee_v1');
      if (!rec || !rec.stores.has('kv')) return {};
      return Object.fromEntries(rec.stores.get('kv'));
    },
  };
  return indexedDB;
}

// Fake WebRTC for call tests (and any transfer test that opens a peer
// connection): mirrors the API surface the app uses — addTrack,
// createOffer/createAnswer, setLocal/RemoteDescription, addIceCandidate,
// onicecandidate (one fake candidate after setLocalDescription, like a
// real browser gathering host candidates), ontrack (fired by the test via
// _fireRemoteTrack), getSenders, close. getUserMedia records every call
// (constraints included) so tests can prove no permission was requested
// before the user tapped to start/accept a call.
export function makeFakeMedia() {
  class FakeMediaTrack {
    constructor(kind) { this.kind = kind; this.enabled = true; this.stopped = false; this.id = kind + '-track'; }
    stop() { this.stopped = true; }
  }
  class FakeMediaStream {
    constructor(withVideo) {
      this._tracks = [new FakeMediaTrack('audio')];
      if (withVideo) this._tracks.push(new FakeMediaTrack('video'));
    }
    getTracks() { return this._tracks.slice(); }
    getAudioTracks() { return this._tracks.filter((t) => t.kind === 'audio'); }
    getVideoTracks() { return this._tracks.filter((t) => t.kind === 'video'); }
  }
  class FakeRTCPeerConnection {
    constructor(config) {
      this.config = config; this.localDescription = null; this.remoteDescription = null;
      this.connectionState = 'new'; this.onicecandidate = null; this.ontrack = null;
      this.onconnectionstatechange = null; this._senders = []; this._candidates = [];
      this.closed = false; FakeRTCPeerConnection.instances.push(this);
    }
    addTrack(track) { const s = { track }; this._senders.push(s); return s; }
    getSenders() { return this._senders.slice(); }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\nfake-offer' }; }
    async createAnswer() { return { type: 'answer', sdp: 'v=0\r\nfake-answer' }; }
    async setLocalDescription(d) {
      this.localDescription = d;
      if (this.onicecandidate) {
        Promise.resolve().then(() => {
          if (this.closed) return;
          const c = { candidate: 'candidate:fake 1 udp 1 1.2.3.4 9 typ host', sdpMLineIndex: 0 };
          this._candidates.push(c); this.onicecandidate({ candidate: c });
        });
      }
    }
    async setRemoteDescription(d) { this.remoteDescription = d; }
    async addIceCandidate(c) { this._candidates.push(c); }
    close() { this.closed = true; this.connectionState = 'closed'; if (this.onconnectionstatechange) this.onconnectionstatechange(); }
    _fireRemoteTrack(stream) { if (this.ontrack) this.ontrack({ streams: [stream], track: (stream.getVideoTracks()[0] || stream.getAudioTracks()[0]) }); }
  }
  FakeRTCPeerConnection.instances = [];
  FakeRTCPeerConnection.FakeMediaStream = FakeMediaStream;
  const gumCalls = [];
  const mediaDevices = {
    calls: gumCalls,
    async getUserMedia(constraints) { gumCalls.push(constraints); return new FakeMediaStream(!!(constraints && constraints.video)); },
    async enumerateDevices() {
      return [
        { kind: 'audiooutput', deviceId: 'default', label: 'Default' },
        { kind: 'audiooutput', deviceId: 'spk1', label: 'Speaker' },
      ];
    },
  };
  return { FakeRTCPeerConnection, FakeMediaStream, mediaDevices, gumCalls };
}

// ---------------------------------------------------------------- loader
export function loadApp(opts = {}) {
  const timers = makeTimers();
  const doc = makeDocument();
  const lsStore = new Map(), ssStore = new Map();
  const makeStorage = (store) => ({
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
    /* Fresh start (9 Dec 2026): purgeAllStoredHistory enumerates
       stored keys, so the fake must mirror the real Storage API's
       length/key — otherwise the boot sweep silently no-ops here. */
    get length() { return store.size; },
    key: (i) => { const ks = [...store.keys()]; return (i >= 0 && i < ks.length) ? ks[i] : null; },
  });
  const localStorage = makeStorage(lsStore);
  const sessionStorage = makeStorage(ssStore);
  if (opts.seedLocalStorage) for (const [k, v] of Object.entries(opts.seedLocalStorage)) lsStore.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  /* 30-day retention / one-time wipe (1 Dec 2026): the shipped
     ROOM_RESET_AT is real build time (~5 weeks AFTER this fake
     clock), so without a seeded meta every test message would read
     as pre-reset and be wiped at boot. Seed a neutral meta when the
     caller did not provide one: resetAt 0 = no wipe, so existing
     tests exercise the retention rules only when they set a reset
     explicitly. A caller that DOES seed gc_meta_v1 (e.g. with a
     resetAt) keeps full control. */
  if (!lsStore.has('gc_meta_v1')) lsStore.set('gc_meta_v1', JSON.stringify({ name: 'X Group', logo: '', ts: 0, resetAt: 0, resetTs: 0 }));
  if (opts.seedSessionStorage) for (const [k, v] of Object.entries(opts.seedSessionStorage)) ssStore.set(k, typeof v === 'string' ? v : JSON.stringify(v));

  const FakeXHR = makeFakeXHR();
  const FakeFetch = makeFakeFetch();
  const FakeIO = makeFakeIO();
  const FakeMedia = makeFakeMedia();
  let blobN = 0;
  const alertCalls = [];   /* every window.alert() call, recorded for tests */
  const clipboardCalls = [];   /* navigator.clipboard.writeText calls, recorded for tests */
  const shareCalls = [];   /* navigator.share calls, recorded for tests */

  const winListeners = {};
  const swCalls = [];   /* serviceWorker.register calls, when opts.withServiceWorker */
  const sandbox = {
    console,
    setTimeout: timers.setTimeout, setInterval: timers.setInterval,
    clearTimeout: timers.clearTimeout, clearInterval: timers.clearInterval,
    Date: class extends Date { static now() { return timers.now; } },
    Math, JSON, Promise, Array, Object, String, Number, Boolean, RegExp, Error, TypeError,
    Uint8Array, ArrayBuffer, Map, Set, WeakMap, Symbol, parseInt, parseFloat, isFinite, isNaN,
    encodeURIComponent, decodeURIComponent,
    TextEncoder, TextDecoder, Blob,
    btoa: (s) => Buffer.from(String(s), 'latin1').toString('base64'),
    atob: (s) => Buffer.from(String(s), 'base64').toString('latin1'),
    document: doc,
    localStorage,
    navigator: {
      clipboard: {
        writeText: async (t) => {
          if (opts.clipboardFail) throw new Error('clipboard denied');
          clipboardCalls.push(String(t));
        },
      },
      userAgent: 'NodeTest/1.0', mediaDevices: FakeMedia.mediaDevices,
    },
    RTCPeerConnection: FakeMedia.FakeRTCPeerConnection,
    RTCSessionDescription: class { constructor(d) { Object.assign(this, d || {}); } },
    RTCIceCandidate: class { constructor(c) { Object.assign(this, c || {}); } },
    location: { href: 'https://x-group.is-a.dev/', origin: 'https://x-group.is-a.dev', pathname: '/', hash: '' },
    URL: { createObjectURL: () => 'blob:fake' + (++blobN), revokeObjectURL() {} },
    XMLHttpRequest: FakeXHR,
    IntersectionObserver: FakeIO,
    FileReader: class {
      constructor() { this.result = null; this.onload = null; this.onerror = null; }
      readAsDataURL(f) { this.result = (f && f._dataUrl) || 'data:application/octet-stream;base64,AAAA'; if (this.onload) this.onload(); }
      readAsArrayBuffer(f) { this.result = (f && f._buf) || new ArrayBuffer(0); if (this.onload) this.onload(); }
    },
    crypto: {
      subtle: {
        digest: async (alg, data) => {
          const buf = Buffer.from(data);
          const d = crypto.createHash('sha256').update(buf).digest();
          return d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength);
        },
      },
      getRandomValues: (arr) => { for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 256); return arr; },
    },
    NostrTools: {
      generateSecretKey: () => { const a = new Uint8Array(32); for (let i = 0; i < 32; i++) a[i] = 7; return a; },
      /* Deterministic stand-in for the real secp256k1 derivation: the
         DM room-id derivation only needs a stable 64-hex pubkey per
         secret, so sha256(secret) is a faithful stub. */
      getPublicKey: (sk) => crypto.createHash('sha256').update(Buffer.from(sk)).digest('hex'),
      finalizeEvent: (ev) => ({ ...ev, id: '00'.repeat(32), pubkey: '00'.repeat(32), sig: '00'.repeat(64) }),
    },
    matchMedia: (q) => ({ matches: !!opts.standalone && /display-mode:\s*(standalone|fullscreen|minimal-ui)/.test(String(q)), media: q, addEventListener() {}, removeEventListener() {} }),
    alert: (m) => { alertCalls.push(String(m)); },
  };
  sandbox.window = sandbox;
  /* The live site is HTTPS, so isSecureContext is true there — the
     clipboard path depends on it. */
  sandbox.isSecureContext = true;

  if (opts.iosUserAgent) sandbox.navigator.userAgent = opts.iosUserAgent;
  if (opts.navigatorLanguage !== undefined) sandbox.navigator.language = opts.navigatorLanguage;
  if (opts.navigatorStandalone) sandbox.navigator.standalone = true;
  /* window.innerHeight is ABSENT unless the caller provides it, so the
     app's fallback paths keep being exercised by older tests. */
  if (opts.innerHeight !== undefined) sandbox.innerHeight = opts.innerHeight;
  /* visualViewport stub for the keyboard fit: mutable height/offsetTop/
     scale + addEventListener/dispatch, returned as app.visualViewport. */
  if (opts.visualViewport) {
    const vvListeners = {};
    sandbox.visualViewport = {
      height: opts.visualViewport.height,
      offsetTop: opts.visualViewport.offsetTop || 0,
      scale: opts.visualViewport.scale || 1,
      addEventListener: (type, fn) => { (vvListeners[type] = vvListeners[type] || []).push(fn); },
      removeEventListener: (type, fn) => { const l = vvListeners[type]; if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } },
      dispatch: (type, ev) => { for (const fn of (vvListeners[type] || []).slice()) fn.call(sandbox.visualViewport, ev || {}); return true; },
    };
  }
  /* navigator.share / canShare stub (opts.share: 'ok' | 'abort' |
     'absent' | Error). ABSENT by default, as in a desktop browser. */
  if (opts.share && opts.share !== 'absent') {
    sandbox.navigator.canShare = () => true;
    sandbox.navigator.share = async (data) => {
      shareCalls.push(data);
      if (opts.share === 'abort') { const e = new Error('The user aborted a request.'); e.name = 'AbortError'; throw e; }
      if (opts.share instanceof Error) throw opts.share;
    };
  }
  if (opts.withServiceWorker) {
    sandbox.navigator.serviceWorker = {
      register: (url, options) => { swCalls.push({ url, options }); return Promise.resolve({ scope: '/' }); },
    };
  }

  if (opts.withWindowEvents) {
    sandbox.addEventListener = (type, fn) => { (winListeners[type] = winListeners[type] || []).push(fn); };
    sandbox.removeEventListener = (type, fn) => { const l = winListeners[type]; if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } };
    sandbox.dispatchEvent = (ev) => { for (const fn of (winListeners[ev.type] || []).slice()) fn.call(sandbox, ev); return true; };
    sandbox._winListeners = winListeners;
  }
  if (opts.withFetch) sandbox.fetch = FakeFetch;
  /* Fake IndexedDB (opt-in: withIndexedDB, or seedIndexedDB which
     implies it). Off by default, so suites that never asked for it
     keep exercising the localStorage-only fallback exactly as before. */
  let fakeIdb = null;
  if (opts.withIndexedDB || opts.seedIndexedDB) {
    fakeIdb = makeFakeIndexedDB(opts.seedIndexedDB || {});
    sandbox.indexedDB = fakeIdb;
  }
  /* Invite-link boot: set location.hash (e.g. '#g=gc-abc123') so
     bootSwitch() picks the linked group over the last-used one. */
  if (opts.locationHash !== undefined) {
    sandbox.location.hash = opts.locationHash;
    sandbox.location.href = 'https://x-group.is-a.dev/' + opts.locationHash;
  }
  if (opts.withHistory) {
    /* Entries carry their URL and traversal updates location.hash,
       like a real browser — the app reflects the current room in the
       hash (replaceState), and tests must see that. */
    const applyUrl = (url) => {
      if (typeof url !== 'string') return;
      const i = url.indexOf('#');
      sandbox.location.hash = i >= 0 ? url.slice(i) : '';
      sandbox.location.href = 'https://x-group.is-a.dev' + (url.charAt(0) === '/' ? url : '/' + url);
    };
    const hist = {
      _stack: [{ state: null, url: sandbox.location.href }], length: 1, _forward: null,
      pushState(state, title, url) { this._stack.push({ state, url }); this.length = this._stack.length; this._forward = null; applyUrl(url); },
      replaceState(state, title, url) { this._stack[this._stack.length - 1] = { state, url }; applyUrl(url); },
      back() {
        if (this._stack.length > 1) {
          this._forward = this._stack.pop(); this.length = this._stack.length;
          applyUrl(this._stack[this._stack.length - 1].url);
          if (sandbox.dispatchEvent) sandbox.dispatchEvent({ type: 'popstate', state: this._stack[this._stack.length - 1].state });
        }
      },
      /* Forward: re-enter the entry back() just popped, like a real
         browser's forward button (used by test-navigation.mjs). */
      forward() {
        if (this._forward) {
          const entry = this._forward; this._forward = null;
          this._stack.push(entry); this.length = this._stack.length;
          applyUrl(entry.url);
          if (sandbox.dispatchEvent) sandbox.dispatchEvent({ type: 'popstate', state: entry.state });
        }
      },
    };
    sandbox.history = hist;
  }
  if (opts.withSessionStorage) sandbox.sessionStorage = sessionStorage;
  if (opts.withDocumentEvents) {
    const dl = {};
    doc.addEventListener = (type, fn) => { (dl[type] = dl[type] || []).push(fn); };
    doc.removeEventListener = (type, fn) => { const l = dl[type]; if (l) { const i = l.indexOf(fn); if (i >= 0) l.splice(i, 1); } };
    doc.dispatchEvent = (ev) => { for (const fn of (dl[ev.type] || []).slice()) fn.call(doc, ev); return true; };
    doc.dispatch = (type, ev) => doc.dispatchEvent({ ...(ev || {}), type });
    doc._listeners = dl;
  }

  const ctx = vm.createContext(sandbox);
  /* Fresh start (9 Dec 2026): the shipped ROOM_RESET_AT is real build
     time (~5 weeks AFTER this fake clock), so without neutralising it
     every test message in every room would read as pre-reset — the
     fresh start applies the cutoff to ALL rooms, not just the default
     group (the old default-only scoping is what let the harness get
     away with the seeded neutral meta alone). Neutralise the literal
     in the EXECUTED copy only; the file on disk keeps the real value,
     verified statically by the wipe checks (wf0). Tests that need a
     cutoff set one explicitly via a seeded meta (resetAt) or
     applyMeta, exactly like the ex-series. */
  vm.runInContext(extractScript().replace(/var ROOM_RESET_AT=\d+/, 'var ROOM_RESET_AT=0'), ctx);

  return {
    ctx: sandbox, doc, timers, FakeXHR, FakeFetch, FakeIO, FakeMedia, alertCalls, serviceWorkerCalls: swCalls,
    clipboardCalls, shareCalls, visualViewport: sandbox.visualViewport || null,
    tick: (ms) => timers.tick(ms),
    flush: async (n = 8) => { for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r)); },
    ls: (k) => lsStore.get(k),
    lsDump: () => Object.fromEntries(lsStore),
    idbDump: () => (fakeIdb ? fakeIdb._dumpKv() : {}),
    ss: (k) => ssStore.get(k),
  };
}
