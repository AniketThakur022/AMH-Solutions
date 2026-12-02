/* Wedding Card Maker — small shared helpers (CORE-1).
   Plain ES module, no dependencies. Safe to import from every builder module.
   Text rules follow SPEC §4.1: lengths are Unicode code points, cleaning removes
   control and bidi characters but keeps ZWJ/ZWNJ (needed by Indic scripts). */

const SVG_NS = 'http://www.w3.org/2000/svg';
// keys h() refuses outright: markup injection and inline event handlers
const BANNED_KEYS = new Set(['innerhtml', 'outerhtml', 'srcdoc', 'insertadjacenthtml']);
// keys set as DOM properties instead of attributes
const PROP_KEYS = new Set(['value', 'checked', 'selected', 'indeterminate', 'muted', 'textContent', 'defaultValue', 'defaultChecked']);
// attributes that load or navigate to a URL
const URL_KEYS = new Set(['href', 'src', 'action', 'formaction', 'poster', 'xlink:href']);

function isNode(v) {
  return typeof Node !== 'undefined' && v instanceof Node;
}

function isChildLike(v) {
  return typeof v === 'string' || typeof v === 'number' || Array.isArray(v) || isNode(v);
}

// javascript:, vbscript: and non-media data: URLs are never written into a URL attribute
function isSafeUrlValue(v) {
  const s = String(v).replace(/[\u0000- \u007f-\u009f]/g, '').toLowerCase();
  if (/^(javascript|vbscript):/.test(s)) return false;
  if (/^data:/.test(s) && !/^data:(image|audio|video)\//.test(s)) return false;
  return true;
}

function setStyle(el, value) {
  if (value && typeof value === 'object') {
    for (const k of Object.keys(value)) {
      const v = value[k];
      if (v == null || v === false) continue;
      if (k.startsWith('--') || k.includes('-')) el.style.setProperty(k, String(v));
      else el.style[k] = String(v);
    }
  } else {
    el.setAttribute('style', String(value));
  }
}

function setAttrs(el, attrs) {
  for (const key of Object.keys(attrs)) {
    if (/^on/i.test(key) || BANNED_KEYS.has(key.toLowerCase())) {
      throw new TypeError('h(): "' + key + '" is not allowed — add event listeners in code and children as text');
    }
    const value = attrs[key];
    if (value == null || value === false) continue;
    if (key === 'class' || key === 'className') {
      el.setAttribute('class', Array.isArray(value) ? value.filter(Boolean).join(' ') : String(value));
    } else if (key === 'style') {
      setStyle(el, value);
    } else if (key === 'dataset' && typeof value === 'object') {
      for (const k of Object.keys(value)) if (value[k] != null) el.dataset[k] = String(value[k]);
    } else if (PROP_KEYS.has(key)) {
      el[key] = value;
    } else if (URL_KEYS.has(key.toLowerCase()) && !isSafeUrlValue(value)) {
      continue;   // an unsafe link is simply left out
    } else {
      el.setAttribute(key, value === true ? '' : String(value));
    }
  }
}

function appendChildren(el, children) {
  for (const child of children) {
    if (child == null || child === false || child === true) continue;
    if (Array.isArray(child)) appendChildren(el, child);
    else if (isNode(child)) el.appendChild(child);
    else el.appendChild(document.createTextNode(String(child)));
  }
}

/**
 * Creates a DOM element. Text children become text nodes (never parsed as HTML).
 * Attribute keys are read with Object.keys; `class` may be a string or an array,
 * `style` a string or an object, `dataset` an object; `value`, `checked`, `selected`,
 * `textContent` … are set as properties. `innerHTML`, `outerHTML`, `srcdoc` and every
 * `on*` key throw a TypeError (add listeners in code). URL attributes (`href`, `src`, …)
 * holding `javascript:`/`vbscript:`/non-media `data:` URLs are left out.
 * Use the `svg:` prefix for SVG elements, e.g. `h('svg:path', {d: 'M0 0'})`.
 * If `attrs` is a string, number, Node or array it is treated as the first child.
 * @param {string} tag
 * @param {object|null} [attrs]
 * @param {...*} children
 * @returns {Element}
 */
export function h(tag, attrs, ...children) {
  if (typeof tag !== 'string' || !/^(svg:)?[a-zA-Z][a-zA-Z0-9-]*$/.test(tag)) throw new TypeError('h(): bad tag name');
  const el = tag.startsWith('svg:') ? document.createElementNS(SVG_NS, tag.slice(4)) : document.createElement(tag);
  if (isChildLike(attrs)) children.unshift(attrs);
  else if (attrs && typeof attrs === 'object') setAttrs(el, attrs);
  appendChildren(el, children);
  return el;
}

/**
 * Delays calls to `fn` until `ms` milliseconds have passed without a new call.
 * The returned function has `.flush()` (run a pending call now and return its result),
 * `.cancel()` (drop a pending call) and `.pending()` (true while a call is waiting).
 * @param {Function} fn
 * @param {number} ms
 * @returns {Function & {flush: Function, cancel: Function, pending: Function}}
 */
export function debounce(fn, ms) {
  let timer = null;
  let lastArgs = null;
  let lastThis = null;
  function run() {
    const args = lastArgs || [];
    const self = lastThis;
    timer = null;
    lastArgs = null;
    lastThis = null;
    return fn.apply(self, args);
  }
  function debounced(...args) {
    lastArgs = args;
    lastThis = this;
    if (timer) clearTimeout(timer);
    timer = setTimeout(run, Math.max(0, +ms || 0));
  }
  debounced.flush = () => {
    if (!timer) return undefined;
    clearTimeout(timer);
    return run();
  };
  debounced.cancel = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    lastArgs = null;
    lastThis = null;
  };
  debounced.pending = () => timer !== null;
  return debounced;
}

/**
 * Formats a byte count for people: "1 byte", "512 bytes", "240 KB", "4.9 MB", "42 MB".
 * 1 KB = 1024 bytes, 1 MB = 1024 KB (the same MB as every size limit in this app).
 * @param {number} n
 * @returns {string}
 */
export function formatBytes(n) {
  let v = Number(n);
  if (!Number.isFinite(v) || v < 0) v = 0;
  if (v < 1024) {
    const b = Math.round(v);
    return b + (b === 1 ? ' byte' : ' bytes');
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = 0;
  v /= 1024;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  const text = i > 0 && v < 10 ? String(Math.round(v * 10) / 10) : String(Math.round(v));
  return text + ' ' + units[i];
}

/**
 * ASCII slug: accents removed, lower-case, runs of anything else become one "-".
 * "Aditi Sharma" → "aditi-sharma"; "José" → "jose"; text without ASCII letters → "".
 * @param {string} s
 * @param {number} [max] optional maximum length (cut at a "-" boundary where possible)
 * @returns {string}
 */
export function slugify(s, max) {
  let out = String(s == null ? '' : s)
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (max > 0 && out.length > max) out = out.slice(0, max).replace(/-+$/g, '');
  return out;
}

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/**
 * Escapes text for use inside HTML text or a quoted attribute (& < > " ').
 * @param {*} s
 * @returns {string}
 */
export function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

function isHigh(c) { return c >= 0xd800 && c <= 0xdbff; }
function isLow(c) { return c >= 0xdc00 && c <= 0xdfff; }

/**
 * Number of Unicode code points in a string (what `[...s].length` gives; Python `len()`).
 * An emoji like 👰 counts 1, "👍🏽" counts 2, a ZWJ counts 1.
 * @param {string} s
 * @returns {number}
 */
export function codePoints(s) {
  const str = typeof s === 'string' ? s : String(s == null ? '' : s);
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    if (isHigh(str.charCodeAt(i)) && i + 1 < str.length && isLow(str.charCodeAt(i + 1))) i++;
    n++;
  }
  return n;
}

/**
 * Cuts a string to at most `max` code points (never splits a surrogate pair).
 * @param {string} s
 * @param {number} max
 * @returns {string}
 */
export function clampText(s, max) {
  const str = typeof s === 'string' ? s : String(s == null ? '' : s);
  if (!(max >= 0) || str.length <= max) return str;    // UTF-16 length ≥ code points
  let i = 0;
  let n = 0;
  while (i < str.length && n < max) {
    i += isHigh(str.charCodeAt(i)) && i + 1 < str.length && isLow(str.charCodeAt(i + 1)) ? 2 : 1;
    n++;
  }
  return str.slice(0, i);
}

// C0/C1 controls and the bidi embedding/override/isolate controls (§4.1); ZWJ/ZWNJ are kept
const STRIP_SINGLE = /[\u0000-\u001f\u007f-\u009f\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;
const STRIP_MULTI = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;

/**
 * Cleans user text exactly as SPEC §4.1 (the server mirrors it): removes C0/C1 control
 * characters (U+0000–U+001F, U+007F–U+009F) — except "\n" when `multiline` — and the bidi
 * controls U+202A–U+202E and U+2066–U+2069; keeps U+200C/U+200D; turns "\r\n"/"\r" into
 * "\n" in multi-line text; then trims (JavaScript `trim()`, which includes U+FEFF).
 * Multi-line fields are exactly `texts.*` and `whatsappMessage` (and the state's message
 * text). Anything that is not a string becomes "".
 * @param {*} s
 * @param {boolean} [multiline=false]
 * @returns {string}
 */
export function cleanText(s, multiline = false) {
  if (typeof s !== 'string') return '';
  if (multiline) return s.replace(/\r\n?/g, '\n').replace(STRIP_MULTI, '').trim();
  return s.replace(STRIP_SINGLE, '').trim();
}

/**
 * FNV-1a 32-bit hash of the UTF-8 bytes of a string, as 8 lower-case hex digits.
 * fnv1a('') === '811c9dc5', fnv1a('a') === 'e40c292c'.
 * @param {string} str
 * @returns {string}
 */
export function fnv1a(str) {
  const bytes = new TextEncoder().encode(String(str == null ? '' : str));
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Base64url encoding without padding (RFC 4648 §5) of bytes.
 * @param {Uint8Array|ArrayBuffer} bytes
 * @returns {string}
 */
export function base64url(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = '';
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * A new random edit key: 32 bytes from crypto.getRandomValues, base64url (43 characters,
 * matches ^[A-Za-z0-9_-]{43}$).
 * @returns {string}
 */
export function randomKey() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * Resolves after `ms` milliseconds.
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, +ms || 0)));
}
