// Template tests (TEMPLATES role, SPEC §7 and §12):
//   * the registry templates/templates.json (§7.1) and royal.css === engine/template.css;
//   * every templates/<id>.css against the template contract (§7.2): size, the one allowed Google Fonts
//     @import on line 1, data: urls only, :root tokens + .wcm-card/.wcm-send prefixed rules (a small
//     tokenizer that skips comments and strings), --arch-mask + --arch-path together and identical;
//   * every design rendered through tests/engine-harness.html with generated photos at 390×844 and
//     1440×900: no page errors, failed requests or CSP violations (in any frame), the design really
//     applied, fonts loaded, nothing wider than the screen, text contrast measured section by section
//     (text colour from computed styles, the background from the pixels behind the text with the text
//     hidden), also on a pure white and a pure black photo; names fit at 360 px; the cover opens within
//     2.0 s and respects prefers-reduced-motion;
//   * send.html and the exported card (index.html) with each template.css in a scratch site;
//   * the thumbnails (480×640 JPEG ≤ 60 KB).
// Royal is the engine's own base look (engine/card.css): its contrast shortfalls are reported as WARN
// (owner: ENGINE), as is the send page's WhatsApp button colour, which no template sets.
//
// Run:  PORT=8811 node card-maker/tests/templates.test.js       (Playwright + Chromium; uses PORT and PORT+1)
//       SHOTS=<dir>  also saves screenshots of every design (phone + laptop) to <dir>/<id>/
//       ONLY=<id,id> / PARTS=cover,sections,plain,photos,names,motion,site,base limit the browser part;
//       FONTS=skip  when Google Fonts is unreachable
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require('playwright');
const { serve } = require('./serve');

const PORT = +(process.env.PORT || 8811);
const SHOTS = process.env.SHOTS ? path.resolve(process.env.SHOTS) : '';
const ONLY = process.env.ONLY ? process.env.ONLY.split(',') : null;
const FONTS = process.env.FONTS !== 'skip';
// PARTS=cover,sections,plain,photos,names,motion,site,base limits the browser part (default: everything)
const PARTS = process.env.PARTS ? process.env.PARTS.split(',') : null;
const part = (p) => !PARTS || PARTS.includes(p);
const ROOT = path.resolve(__dirname, '..');            // card-maker/
const TPL = path.join(ROOT, 'templates');
const ENGINE = path.join(ROOT, 'engine');
const HARNESS = `http://127.0.0.1:${PORT}/tests/engine-harness.html`;
const PHONE = { width: 390, height: 844 };
const LAPTOP = { width: 1440, height: 900 };

const results = [];
const warnings = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });
const warn = (name, detail) => warnings.push({ name, detail });
const read = (p) => fs.readFileSync(p, 'utf8');
const cp = (s) => [...String(s)].length;                 // length in code points

/* =====================================================================
   colour helpers (WCAG 2 relative luminance and contrast)
   ===================================================================== */
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const lum = (r, g, b) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const ratio = (l1, l2) => (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
const hexRgb = (h) => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };

/* PNG (8-bit RGB/RGBA, not interlaced — what Chromium screenshots are) → RGBA pixels */
function decodePNG(buf) {
  let p = 8, w = 0, h = 0, depth = 0, type = 0, inter = 0;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), kind = buf.toString('ascii', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (kind === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; type = data[9]; inter = data[12]; }
    else if (kind === 'IDAT') idat.push(data);
    else if (kind === 'IEND') break;
    p += 12 + len;
  }
  if (depth !== 8 || (type !== 6 && type !== 2) || inter) throw new Error(`unsupported PNG (depth ${depth}, type ${type}, interlace ${inter})`);
  const bpp = type === 6 ? 4 : 3, stride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const px = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride), cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], o = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = raw[o + x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c, pa = Math.abs(q - a), pb = Math.abs(q - b), pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    for (let x = 0; x < w; x++) {
      const d = (y * w + x) * 4;
      px[d] = cur[x * bpp]; px[d + 1] = cur[x * bpp + 1]; px[d + 2] = cur[x * bpp + 2]; px[d + 3] = bpp === 4 ? cur[x * bpp + 3] : 255;
    }
    [prev, cur] = [cur, prev];
  }
  return { w, h, px };
}

/* JPEG → {w, h} from the first SOFn marker */
function jpegSize(buf) {
  if (buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let p = 2;
  while (p + 9 < buf.length) {
    if (buf[p] !== 0xFF) return null;
    const m = buf[p + 1];
    if (m === 0xD8 || (m >= 0xD0 && m <= 0xD7) || m === 0x01) { p += 2; continue; }
    if (m === 0xD9 || m === 0xDA) return null;
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) return { h: buf.readUInt16BE(p + 5), w: buf.readUInt16BE(p + 7) };
    p += 2 + buf.readUInt16BE(p + 2);
  }
  return null;
}

/* =====================================================================
   CSS tokenizer: a tree of {type:'at'|'rule'|'decl', …}; comments skipped, strings and url() kept whole
   ===================================================================== */
function parseCss(src) {
  let i = 0, line = 1;
  const errors = [];
  const n = src.length;
  // read a string starting at src[i] (quote char), returns the raw text including quotes
  function str() {
    const q = src[i]; let s = q; i++;
    while (i < n && src[i] !== q) {
      if (src[i] === '\\') { s += src[i] + (src[i + 1] || ''); i += 2; continue; }
      if (src[i] === '\n') { errors.push(`line ${line}: unterminated string`); break; }
      s += src[i++];
    }
    s += src[i] || ''; i++;
    return s;
  }
  // text up to one of the stop characters at nesting depth 0 (outside strings, comments, parentheses);
  // until.line is the line of its first significant character
  function until(stops) {
    let s = '', paren = 0;
    until.line = 0;
    const mark = () => { if (!until.line) until.line = line; };
    while (i < n) {
      const c = src[i];
      if (c === '/' && src[i + 1] === '*') {
        const e = src.indexOf('*/', i + 2);
        const end = e < 0 ? n : e + 2;
        line += (src.slice(i, end).match(/\n/g) || []).length;
        if (e < 0) errors.push(`line ${line}: unterminated comment`);
        i = end; s += ' '; continue;
      }
      if (c === '"' || c === "'") { mark(); s += str(); continue; }
      if (c === '\n') line++;
      if (c === '(') paren++;
      if (c === ')') paren = Math.max(0, paren - 1);
      if (!paren && stops.includes(c)) { mark(); return s; }
      if (!/\s/.test(c)) mark();
      s += c; i++;
    }
    return s;
  }
  function block(depth) {             // contents of a {…} or the whole sheet
    const items = [];
    for (;;) {
      const pre = until(';{}');
      const startLine = until.line || line;
      const c = src[i];
      const text = pre.trim();
      if (i >= n) { if (text) errors.push(`line ${startLine}: unexpected end after "${text.slice(0, 40)}"`); if (depth) errors.push('missing }'); return items; }
      i++;
      if (c === '}') {
        if (text) items.push({ type: 'decl', text, line: startLine });
        if (!depth) { errors.push(`line ${line}: unexpected }`); continue; }
        return items;
      }
      if (c === ';') { if (text) items.push(text[0] === '@' ? { type: 'at', name: text.split(/[\s(]/)[0].toLowerCase(), prelude: text, line: startLine, statement: true } : { type: 'decl', text, line: startLine }); continue; }
      // c === '{'
      if (text[0] === '@') {
        const name = text.split(/[\s(]/)[0].toLowerCase();
        items.push({ type: 'at', name, prelude: text, line: startLine, children: block(depth + 1) });
      } else {
        items.push({ type: 'rule', selector: text, line: startLine, children: block(depth + 1) });
      }
    }
  }
  const tree = block(0);
  return { tree, errors };
}
const splitTop = (s, sep) => {            // split on sep outside (), [] and strings
  const out = []; let cur = '', d = 0, q = '';
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (q) { cur += c; if (c === '\\') { cur += s[++k] || ''; } else if (c === q) q = ''; continue; }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '(' || c === '[') d++;
    if (c === ')' || c === ']') d--;
    if (c === sep && !d) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  return out.map(x => x.trim()).filter(Boolean);
};
const decl = (text) => { const k = text.indexOf(':'); return k < 0 ? null : { prop: text.slice(0, k).trim(), value: text.slice(k + 1).trim() }; };
const unquote = (s) => s.replace(/^\s*["']|["']\s*$/g, '');

// tokens a template may set: everything declared in :root of engine/card.css and engine/send.css
function rootTokens(file) {
  const { tree } = parseCss(read(file));
  const out = {};
  for (const it of tree) if (it.type === 'rule' && it.selector === ':root') for (const d of it.children) { const x = d.type === 'decl' && decl(d.text); if (x) out[x.prop] = x.value; }
  return out;
}
const BASE_TOKENS = rootTokens(path.join(ENGINE, 'card.css'));
const SEND_TOKENS = rootTokens(path.join(ENGINE, 'send.css'));
const ENGINE_KEYFRAMES = new Set((read(path.join(ENGINE, 'card.css')).match(/@keyframes\s+([\w-]+)/g) || []).map(s => s.split(/\s+/)[1]));
const ARCH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9 ,.\-]{4,600}$/;        // what card.js accepts for --arch-path
const IMPORT_RE = /^@import url\("(https:\/\/fonts\.googleapis\.com\/css2\?[^"'()\s\\]+&display=swap)"\);$/;
const DEVA_FAMILIES = ['Tiro Devanagari Hindi', 'Noto Serif Devanagari', 'Noto Sans Devanagari', 'Kohinoor Devanagari', 'Yatra One', 'Rozha One',
  'Kalam', 'Amita', 'Sahitya', 'Gotu', 'Eczar', 'Martel', 'Laila', 'Kurale', 'Mukta', 'Hind', 'Tiro Devanagari Sanskrit', 'Tiro Devanagari Marathi', 'Poppins', 'Baloo 2'];
const firstFamily = (v) => unquote(splitTop(String(v || ''), ',')[0] || '');

// all checks of §7.2 for one stylesheet → {errors, tokens, imports}
function lintTemplate(file) {
  const src = read(file);
  const errors = [];
  const bytes = Buffer.byteLength(src);
  if (bytes > 40 * 1024) errors.push(`${bytes} bytes (max 40 KB)`);
  if (src.charCodeAt(0) === 0xFEFF) errors.push('starts with a byte-order mark (the @import must be the first line)');
  const { tree, errors: perr } = parseCss(src);
  errors.push(...perr);
  const tokens = {};
  const imports = [];
  const firstLine = src.split('\n')[0];
  // every url(…) / image-set( / src( token outside strings (a url( inside a quoted string is just text)
  const urls = (text, where) => {
    let q = '';
    for (let k = 0; k < text.length; k++) {
      const c = text[k];
      if (q) { if (c === '\\') k++; else if (c === q) q = ''; continue; }
      if (c === '"' || c === "'") { q = c; continue; }
      if (/[\w-]/.test(text[k - 1] || '')) continue;
      const rest = text.slice(k, k + 10).toLowerCase();
      if (rest.startsWith('image-set(') || rest.startsWith('src(')) errors.push(`${where}: image-set()/src() is not allowed`);
      if (!rest.startsWith('url(')) continue;
      let j = k + 4;
      while (/\s/.test(text[j] || '')) j++;
      let v = '';
      if (text[j] === '"' || text[j] === "'") {
        const qq = text[j++];
        while (j < text.length && text[j] !== qq) { if (text[j] === '\\') j++; v += text[j++]; }
      } else {
        while (j < text.length && text[j] !== ')') v += text[j++];
      }
      v = v.trim();
      if (!/^data:/i.test(v)) errors.push(`${where}: url(${v.slice(0, 60)}) — only data: urls are allowed`);
      k = j;
    }
  };
  const okSel = (sel) => sel === ':root' || /^\.wcm-(card|send)(?![\w-])/.test(sel);
  function walk(items, ctx) {
    items.forEach((it, idx) => {
      const where = `line ${it.line}`;
      if (it.type === 'decl') {
        if (ctx !== 'rule') errors.push(`${where}: declaration outside a rule: ${it.text.slice(0, 60)}`);
        return;
      }
      if (it.type === 'at') {
        if (it.name === '@import') {
          const top = ctx === 'top' && idx === 0 && it.line === 1;
          if (!top) errors.push(`${where}: @import is allowed only as the very first line`);
          const m = IMPORT_RE.exec(firstLine.trim());
          if (top && !m) errors.push(`line 1: the @import must be @import url("https://fonts.googleapis.com/css2?…&display=swap");`);
          if (top && m) imports.push(m[1]);
          return;
        }
        if (it.statement) { errors.push(`${where}: ${it.name} is not allowed`); return; }
        if (it.name === '@media' || it.name === '@supports') {
          if (ctx !== 'top' && ctx !== 'group') errors.push(`${where}: ${it.name} inside a rule`);
          urls(it.prelude, where);
          walk(it.children, 'group');
          return;
        }
        if (it.name === '@keyframes' || it.name === '@-webkit-keyframes') {
          const kf = it.prelude.split(/\s+/)[1];
          if (ENGINE_KEYFRAMES.has(kf)) errors.push(`${where}: @keyframes ${kf} would replace the engine's animation of that name`);
          for (const k of it.children) {
            if (k.type !== 'rule' || !/^(from|to|[\d.]+%)(\s*,\s*(from|to|[\d.]+%))*$/.test(k.selector)) { errors.push(`${where}: bad keyframe ${k.selector || k.text}`); continue; }
            for (const d of k.children) { if (d.type === 'decl') urls(d.text, `line ${d.line}`); }
          }
          return;
        }
        errors.push(`${where}: at-rule ${it.name} is not allowed`);
        return;
      }
      // style rule
      urls(it.selector, where);
      const sels = splitTop(it.selector, ',');
      for (const s of sels) if (!okSel(s)) errors.push(`${where}: selector "${s.slice(0, 60)}" must be :root or start with .wcm-card`);
      const isRoot = sels.length === 1 && sels[0] === ':root';
      if (sels.includes(':root') && !isRoot) errors.push(`${where}: :root must be a rule of its own`);
      if (isRoot && ctx !== 'top') errors.push(`${where}: :root tokens belong at the top level`);
      for (const d of it.children) {
        if (d.type !== 'decl') { errors.push(`line ${d.line}: nested blocks inside a rule are not allowed`); continue; }
        urls(d.text, `line ${d.line}`);
        if (/!\s*important/i.test(d.text)) errors.push(`line ${d.line}: !important is not allowed (it would beat the engine's still and reduced-motion rules)`);
        const x = decl(d.text);
        if (!x) { errors.push(`line ${d.line}: not a declaration: ${d.text.slice(0, 50)}`); continue; }
        if (isRoot) {
          if (!/^--[\w-]+$/.test(x.prop)) errors.push(`line ${d.line}: :root may only set design tokens (custom properties), not ${x.prop}`);
          else if (!(x.prop in BASE_TOKENS) && !(x.prop in SEND_TOKENS) && x.prop !== '--arch-path') errors.push(`line ${d.line}: ${x.prop} is not a token of engine/card.css or send.css (typo?)`);
          tokens[x.prop] = x.value;
        }
      }
    });
  }
  walk(tree, 'top');
  // the arch: mask and outline change together, same path, the box the engine expects
  const hasMask = '--arch-mask' in tokens, hasPath = '--arch-path' in tokens;
  if (hasMask !== hasPath) errors.push('--arch-mask and --arch-path must be set together');
  if (hasMask && hasPath) {
    const m = /^url\("data:image\/svg\+xml,([^"]*)"\)$/.exec(tokens['--arch-mask']);
    let svg = '';
    try { svg = m ? decodeURIComponent(m[1]) : ''; } catch (e) { svg = ''; }
    const d = (/\sd='([^']*)'/.exec(svg) || /\sd="([^"]*)"/.exec(svg) || [])[1];
    const p = unquote(tokens['--arch-path']);
    if (!m) errors.push('--arch-mask must be url("data:image/svg+xml,…")');
    if (!/viewBox=['"]0 0 100 150['"]/.test(svg)) errors.push("--arch-mask needs viewBox='0 0 100 150'");
    if (!/preserveAspectRatio=['"]none['"]/.test(svg)) errors.push("--arch-mask needs preserveAspectRatio='none'");
    if (!/^"[^"]*"$/.test(tokens['--arch-path'].trim())) errors.push('--arch-path must be a quoted string');
    if (!ARCH_RE.test(p)) errors.push('--arch-path has characters or a length card.js refuses');
    if (d !== p) errors.push('--arch-path is not the same outline as --arch-mask');
  }
  if ('--f-deva' in tokens && !DEVA_FAMILIES.includes(firstFamily(tokens['--f-deva'])))
    errors.push(`--f-deva should start with a Devanagari family (got ${firstFamily(tokens['--f-deva'])})`);
  for (const f of ['--f-script', '--f-serif', '--f-caps', '--f-deva']) {
    if (!(f in tokens)) continue;
    const fam = firstFamily(tokens[f]);
    // card.html loads the base families; anything else must come from this file's @import
    const loaded = ['Pinyon Script', 'Cormorant Garamond', 'Cinzel', 'Tiro Devanagari Hindi'].includes(fam) ||
      imports.some(u => u.split('?')[1].split('&').some(q => q.startsWith('family=') && q.slice(7).split(':')[0].replace(/\+/g, ' ') === fam));
    if (!loaded) errors.push(`${f}: "${fam}" is neither loaded by card.html nor by this file's @import`);
  }
  return { errors, tokens, imports, bytes };
}

/* =====================================================================
   0. the linter itself: known-good and known-bad stylesheets
   ===================================================================== */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-lint-'));
  const ARCH = 'M0,150 V50 A50,50 0 0 1 100,50 V150 Z';
  const mask = (d) => `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 150' preserveAspectRatio='none'%3E%3Cpath d='${d}'/%3E%3C/svg%3E")`;
  const IMP = '@import url("https://fonts.googleapis.com/css2?family=Lora:ital,wght@0,400;1,400&display=swap");';
  const good = IMP + '\n/* url(http://x.example) } { @import "y.css"; */\n:root { --gold: #fff; --f-serif: \'Lora\', serif; --arch-mask: ' + mask(ARCH) +
    '; --arch-path: "' + ARCH + '"; }\n.wcm-card .a::after { content: "} { ; url(http://x.example)"; }\n.wcm-card, .wcm-send .b { color: red }\n' +
    '@media (min-width: 700px) { .wcm-card .c { color: blue } }\n@supports (mask: none) { .wcm-card .d { color: green } }\n@keyframes tpl-fade { from { opacity: 0 } 50%, to { opacity: 1 } }\n';
  const cases = [
    ['a stylesheet that follows every rule', good, null],
    ['a selector without .wcm-card', good + '.hero { color: red }', /must be :root or start with \.wcm-card/],
    ['a .wcm-cards look-alike selector', good + '.wcm-cards .a { color: red }', /must be :root or start with \.wcm-card/],
    ['an external url()', good + '.wcm-card .x { background: url(https://example.com/a.png) }', /only data: urls/],
    ['an @import that is not the first line', '\n' + good, /only as the very first line/],
    ['an @import of another host', good.replace('https://fonts.googleapis.com/css2?', 'https://example.com/css2?'), /must be @import url/],
    ['!important', good + '.wcm-card .x { color: red !important }', /!important/],
    ['@font-face', good + '@font-face { font-family: x; src: url(data:font/woff2;base64,AA) }', /@font-face is not allowed/],
    ['an arch outline that differs from the mask', good.replace('--arch-path: "' + ARCH, '--arch-path: "M0,150 V60 A50,50 0 0 1 100,60'), /not the same outline/],
    ['--arch-mask without --arch-path', good.replace('--arch-path: "' + ARCH + '"', '--gold-l: #eee'), /set together/],
    ['a token the engine does not have', good.replace('--gold: #fff', '--d80: 1, 2, 3'), /not a token/],
    ['a property other than a token in :root', good.replace('--gold: #fff', 'color: red'), /only set design tokens/],
    ['a keyframes name of the engine', good + '@keyframes spin { to { opacity: 0 } }', /replace the engine/],
    ['a font family nobody loads', good.replace("--f-serif: 'Lora'", "--f-serif: 'Nonexistent Serif'"), /neither loaded/],
    ['a file over 40 KB', good + '/*' + 'x'.repeat(41 * 1024) + '*/', /max 40 KB/]
  ];
  const bad = [];
  cases.forEach(([name, css, want], k) => {
    const f = path.join(dir, `case${k}.css`);
    fs.writeFileSync(f, css);
    const errs = lintTemplate(f).errors;
    if (want ? !errs.some(e => want.test(e)) : errs.length) bad.push(`${name}: ${errs.join(' / ') || 'not flagged'}`);
  });
  fs.rmSync(dir, { recursive: true, force: true });
  check(`the stylesheet linter (comment- and string-aware tokenizer) passes a valid sheet and flags ${cases.length - 1} kinds of violation`, !bad.length, bad.join(' | '));
}

/* =====================================================================
   1. registry + stylesheets (no browser)
   ===================================================================== */
let registry = null;
try { registry = JSON.parse(read(path.join(TPL, 'templates.json'))); } catch (e) { check('templates.json is valid JSON', false, e.message); }
const HEX = /^#[0-9a-fA-F]{6}$/;
const lint = {};
if (registry) {
  const errs = [];
  const keys = Object.keys(registry).sort().join(',');
  if (keys !== 'default,templates,version') errs.push('top-level keys must be version, default, templates (got ' + keys + ')');
  if (registry.version !== 1) errs.push('version must be 1');
  if (!Array.isArray(registry.templates) || !registry.templates.length) errs.push('templates must be a non-empty array');
  const ids = new Set();
  for (const t of registry.templates || []) {
    const w = 'template ' + (t && t.id);
    if (!t || typeof t !== 'object') { errs.push('a template entry is not an object'); continue; }
    const extra = Object.keys(t).filter(k => !['id', 'name', 'description', 'themeColor', 'ink', 'thumb', 'effects', 'petals'].includes(k));
    if (extra.length) errs.push(`${w}: unknown keys ${extra.join(', ')}`);
    if (typeof t.id !== 'string' || !/^[a-z][a-z0-9-]{1,23}$/.test(t.id)) errs.push(`${w}: id must match ^[a-z][a-z0-9-]{1,23}$`);
    if (ids.has(t.id)) errs.push(`${w}: duplicate id`);
    ids.add(t.id);
    if (typeof t.id === 'string' && !fs.existsSync(path.join(TPL, t.id + '.css'))) errs.push(`${w}: templates/${t.id}.css is missing`);
    if (typeof t.name !== 'string' || !t.name.trim() || cp(t.name) > 30) errs.push(`${w}: name must be 1–30 characters`);
    if (typeof t.description !== 'string' || !t.description.trim() || cp(t.description) > 80) errs.push(`${w}: description must be 1–80 characters`);
    if (!HEX.test(t.themeColor || '')) errs.push(`${w}: themeColor must be #rrggbb`);
    if (!HEX.test(t.ink || '')) errs.push(`${w}: ink must be #rrggbb`);
    if (typeof t.thumb !== 'string' || !/^thumbs\/[a-z0-9-]+\.jpg$/.test(t.thumb)) errs.push(`${w}: thumb must be thumbs/<name>.jpg (relative to templates/)`);
    const fx = t.effects;
    if (!fx || typeof fx !== 'object' || Object.keys(fx).sort().join(',') !== 'petals,sparkles,toran' || !Object.values(fx).every(v => typeof v === 'boolean'))
      errs.push(`${w}: effects must be {petals, toran, sparkles} booleans`);
    if (t.petals !== undefined && (!Array.isArray(t.petals) || t.petals.length > 8 ||
      !t.petals.every(p => Array.isArray(p) && p.length === 2 && HEX.test(p[0]) && HEX.test(p[1])))) errs.push(`${w}: petals must be ≤ 8 pairs of #rrggbb`);
  }
  if (registry.default !== 'royal') errs.push('default must be royal');
  if (!ids.has('royal')) errs.push('royal is mandatory');
  if (!ids.has(registry.default)) errs.push('default is not one of the templates');
  check('registry templates/templates.json follows §7.1 (ids, names ≤ 30, descriptions ≤ 80, colours, thumbs, effects, petals)', !errs.length, errs.join(' | '));
  check('templates/royal.css is byte-identical to engine/template.css',
    fs.existsSync(path.join(TPL, 'royal.css')) && fs.readFileSync(path.join(TPL, 'royal.css')).equals(fs.readFileSync(path.join(ENGINE, 'template.css'))), '');

  for (const t of registry.templates || []) {
    if (!t || !fs.existsSync(path.join(TPL, t.id + '.css'))) continue;
    const L = lint[t.id] = lintTemplate(path.join(TPL, t.id + '.css'));
    check(`${t.id}.css follows the template contract (${(L.bytes / 1024).toFixed(1)} KB; @import ${L.imports.length ? 'Google Fonts only, line 1' : 'none'}; data: urls; :root tokens + .wcm-card rules; arch mask = path)`,
      !L.errors.length, L.errors.slice(0, 12).join(' | '));
  }
  // themeColor is the cover's dark colour; the set offers more than one arch and font pairing
  const tone = (t, k) => { const v = (lint[t.id] && lint[t.id].tokens[k]) || BASE_TOKENS[k]; return v ? v.split(',').map(Number) : null; };
  const badTheme = (registry.templates || []).filter(t => {
    if (!HEX.test(t.themeColor || '')) return true;
    const c = hexRgb(t.themeColor);
    return !['--door', '--d850', '--d800', '--d900', '--d940'].some(k => { const v = tone(t, k); return v && Math.hypot(v[0] - c[0], v[1] - c[1], v[2] - c[2]) <= 12; });
  }).map(t => t.id);
  check('every themeColor is the cover\'s dark colour (one of --door/--d850/--d800/--d900/--d940)', !badTheme.length, badTheme.join(', '));
  const archOf = (t) => unquote((lint[t.id] && lint[t.id].tokens['--arch-path']) || 'base');
  const arches = new Set((registry.templates || []).map(archOf));
  const pairs = new Set((registry.templates || []).map(t => {
    const tk = (lint[t.id] && lint[t.id].tokens) || {};
    return firstFamily(tk['--f-script'] || BASE_TOKENS['--f-script']) + ' + ' + firstFamily(tk['--f-serif'] || BASE_TOKENS['--f-serif']);
  }));
  const basePair = firstFamily(BASE_TOKENS['--f-script']) + ' + ' + firstFamily(BASE_TOKENS['--f-serif']);
  check(`the designs offer at least three arch shapes (base + two) — ${arches.size} different`, arches.size >= 3, [...arches].join(' | '));
  check(`at least two designs use their own script/serif pairing — ${[...pairs].filter(p => p !== basePair).join('; ')}`,
    [...pairs].filter(p => p !== basePair).length >= 2, [...pairs].join(' | '));

  // thumbnails
  const thumbErr = [];
  for (const t of registry.templates || []) {
    const f = path.join(TPL, t.thumb || ('thumbs/' + t.id + '.jpg'));
    if (!fs.existsSync(f)) { thumbErr.push(`${t.id}: ${t.thumb} missing`); continue; }
    const b = fs.readFileSync(f), sz = jpegSize(b);
    if (!sz) thumbErr.push(`${t.id}: not a JPEG`);
    else if (sz.w !== 480 || sz.h !== 640) thumbErr.push(`${t.id}: ${sz.w}×${sz.h} (want 480×640)`);
    if (b.length > 60 * 1024) thumbErr.push(`${t.id}: ${(b.length / 1024).toFixed(1)} KB (max 60 KB)`);
  }
  check('every design has its thumbnail: 480×640 JPEG ≤ 60 KB', !thumbErr.length, thumbErr.join(' | '));
}

/* =====================================================================
   2. browser checks
   ===================================================================== */
// what to measure: [selector, label, options]; gold-gradient text is decorative and reported as such
const COVER_TEXT = [
  ['.gate__shubh', 'blessing line'], ['.gate__eyebrow', 'eyebrow'], ['.gate__names', 'names'], ['.gate__guest-label', 'guest label'],
  ['.gate__guest-name', 'guest name'], ['#openBtn span', 'open button'], ['.gate__hint', 'tap hint']
];
const PAGE_TEXT = [
  ['.hero__eyebrow', 'hero eyebrow', { top: true }], ['.hero__names .n', 'hero names', { top: true }], ['.hero__date', 'hero date', { top: true }], ['.hero__city', 'hero day · time · city', { top: true }],
  ['.scroll-cue__txt', 'hero scroll cue', { top: true }],
  ['#invite .invocation', 'invitation blessing line'], ['#invite .eyebrow', 'invitation eyebrow'], ['#invite .title', 'invitation title'],
  ['#invite .lead:not(.lead--sm)', 'invitation message'], ['.person__name', 'couple name'], ['.person__role', 'couple role'],
  ['.person__parents', 'couple parents'], ['.couple__amp', 'couple &'], ['#invite .lead--sm', 'invitation note'],
  ['#date .eyebrow', 'date eyebrow'], ['#date .title', 'date title'], ['.bigdate__day', 'date weekday'], ['.bigdate__main', 'date'],
  ['.bigdate__when', 'date time'], ['.cd__num[data-cd="days"]', 'countdown number'], ['.cd__lbl', 'countdown label'], ['#calBtn span', 'calendar button'],
  ['#events .eyebrow', 'events eyebrow'], ['#events .title', 'events title'], ['.event__name', 'event name'], ['.event__note', 'event note'],
  ['.event__row span', 'event date row'], ['.event__row.is-tba span', 'event "to be announced" row'], ['.event__map', 'event map link'],
  ['#venue .eyebrow', 'venue eyebrow'], ['#venue .title', 'venue title'], ['.venue__name', 'venue name'], ['.venue__addr', 'venue address'], ['#venueMap span', 'venue map button'],
  ['.quote__text', 'quote on its photo'],
  ['#moments .eyebrow', 'moments eyebrow'], ['#moments .title', 'moments title'], ['.chapter__no', 'album number'], ['.chapter__title', 'album title'],
  ['.chapter__note', 'album note'], ['.swipe-hint span', 'swipe hint'],
  ['#rsvp .eyebrow', 'closing eyebrow (photo)'], ['#rsvp .title', 'closing title'], ['#rsvp .lead', 'closing message (photo)'], ['#rsvpBtn span', 'RSVP button'],
  ['#shareBtn span', 'share button (photo)'], ['.closing__names', 'closing names (photo)'], ['.closing__shubh', 'closing blessing line (photo)'],
  ['.dock a.on', 'dock: current link', { dock: true }], ['.dock a:not(.on)', 'dock: link', { dock: true }]
];
const PLAIN_TEXT = [
  ['.quote__text', 'quote band (no photo)'], ['.cd-note', 'countdown note after the date'], ['#rsvp .eyebrow', 'closing eyebrow (no photo)'], ['#rsvp .lead', 'closing message (no photo)'],
  ['#shareBtn span', 'share button (no photo)'], ['.closing__names', 'closing names (no photo)'], ['.closing__shubh', 'closing blessing line (no photo)']
];
const WHITE_TEXT = [
  ['.hero__eyebrow', 'hero eyebrow on a white photo', { top: true, phoneOnly: true }], ['.hero__date', 'hero date on a white photo', { top: true, phoneOnly: true }],
  ['.hero__city', 'hero city on a white photo', { top: true, phoneOnly: true }], ['.quote__text', 'quote on a white photo'],
  ['#rsvp .eyebrow', 'closing eyebrow on a white photo'], ['#rsvp .lead', 'closing message on a white photo'],
  ['#shareBtn span', 'share button on a white photo'], ['.closing__names', 'closing names on a white photo']
];
const BLACK_TEXT = [['.quote__text', 'quote on a black photo']];
const SEND_TEXT = [
  ['#side', 'send: eyebrow'], ['h1', 'send: heading'], ['#whose', 'send: couple'], ['.intro', 'send: intro'], ['label', 'send: label'],
  ['label span', 'send: label note'], ['.hint', 'send: hint'], ['#name', 'send: name field', { input: true }], ['#msg', 'send: message field', { input: true }],
  ['#copyMsg', 'send: button'], ['#copyLink', 'send: outline button'], ['#wa', 'send: WhatsApp button', { engineOwned: true }], ['#out', 'send: message preview']
];

const CFG = {           // realistic content on top of the harness's generated photos
  venue: { name: 'The Leela Palace', address: 'Old Airport Road, Bengaluru', mapUrl: 'https://maps.app.goo.gl/abc123' },
  events: [
    { icon: 'haldi', name: 'Haldi', note: 'Wear something yellow', date: '2027-02-12', time: '10 AM onwards', venue: 'At Residence', mapUrl: '' },
    { icon: 'sangeet', name: 'Sangeet', note: 'An evening of music and dance', date: '2027-02-13', time: '7 PM onwards', venue: 'Grand Ballroom, The Leela Palace', mapUrl: 'https://maps.app.goo.gl/abc123' },
    { icon: 'wedding', name: 'Wedding', note: '', date: '2027-02-14', time: '7:30 PM', venue: 'The Leela Palace, Old Airport Road, Bengaluru', mapUrl: 'https://maps.app.goo.gl/abc123' },
    { icon: 'reception', name: 'Reception', note: '', date: '', time: '', venue: '', mapUrl: '' }
  ],
  texts: {},
  gallery: [
    { title: 'Our Moments', layout: 'grid', note: '', photos: ['p4', 'p5', 'p6', 'p7'] },
    { title: 'The Proposal', layout: 'coverflow', note: 'Udaipur, 2025', photos: ['p1', 'p2', 'p3', 'p5'] },
    { title: 'Family', layout: 'ribbon', note: '', photos: ['p6', 'p2', 'p1', 'p3'] }
  ]
};

(async () => {
  if (!registry) throw new Error('no registry');
  const srv = await serve(ROOT, PORT);
  const browser = await chromium.launch();
  const errors = [];                     // [template, message]
  let current = '';
  const tables = {};                     // id → [{vp, label, kind, ratio, need, …}] for the summary table
  const watch = (page) => {
    page.on('pageerror', e => errors.push([current, 'pageerror: ' + e.message]));
    page.on('console', m => { if (m.type() === 'error') errors.push([current, 'console: ' + m.text() + ' @ ' + ((m.location() && m.location().url) || '')]); });
    page.on('response', r => { if (r.status() >= 400) errors.push([current, 'http ' + r.status() + ' ' + r.url()]); });
    page.on('requestfailed', r => {
      const why = (r.failure() && r.failure().errorText) || '';
      if (/^blob:/.test(r.url()) || /ERR_ABORTED/.test(why)) return;     // closing a page cancels what is still loading
      errors.push([current, 'request failed: ' + r.url() + ' ' + why]);
    });
    page.on('dialog', d => { errors.push([current, 'dialog ' + d.message()]); d.dismiss(); });
  };
  const newCtx = async (vp, extra) => {
    const ctx = await browser.newContext(Object.assign({ viewport: vp, deviceScaleFactor: 1 }, extra || {}));
    // CSP violations in any frame (init scripts also run inside the card's iframe) fail the run
    await ctx.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', e => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));
    });
    return ctx;
  };

  // render one design through the harness (the builder's side of the preview protocol)
  async function open(t, vp, cfgOver, msgOver, opts) {
    opts = opts || {};
    const ctx = await newCtx(vp, opts.reduced ? { reducedMotion: 'reduce' } : null);
    const page = await ctx.newPage(); watch(page);
    await page.goto(opts.harness || HARNESS, { waitUntil: 'load' });
    await page.evaluate(([v, q]) => {
      const f = document.getElementById('card');
      f.style.width = v.width + 'px'; f.style.height = v.height + 'px';
      if (q) { window.log = []; f.src = '../engine/card.html?preview=1' + q; }     // reload with extra query (e.g. a guest's name)
    }, [vp, opts.query || '']);
    await page.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:ready'), null, { timeout: 15000 });
    await page.evaluate(async ([id, ink, cfgOver, msgOver, special]) => {
      // the tinted watermark like the builder makes it (og.js tintInk), as a blob: URL
      const svg = await (await fetch('../engine/ornaments/mandala-ink.svg')).text();
      const inkSrc = URL.createObjectURL(new Blob([svg.replace(/#8A2A24/gi, ink)], { type: 'image/svg+xml' }));
      const cfg = Object.assign({}, cfgOver);
      if (special) {                      // a pure white or black photo everywhere
        const c = document.createElement('canvas'); c.width = 900; c.height = 1350;
        const x = c.getContext('2d'); x.fillStyle = special; x.fillRect(0, 0, 900, 1350);
        const url = await new Promise(r => c.toBlob(b => r(URL.createObjectURL(b)), 'image/jpeg', 0.9));
        cfg.photos = { q1: { s: url, l: url, w: 900, h: 1350 } };
        cfg.heroPhotos = ['q1']; cfg.quotePhoto = { tall: 'q1', wide: 'q1' }; cfg.closingPhoto = { tall: 'q1', wide: 'q1' };
        cfg.invitePhoto = ''; cfg.gallery = []; cfg.widePhotos = [];
        cfg.couple = { first: { name: 'Ananya', role: 'The Bride', parents: '', photo: '' }, second: { name: 'Rohan', role: 'The Groom', parents: '', photo: '' } };
      }
      await window.render(cfg, Object.assign({ templateHref: new URL('../templates/' + id + '.css', location.href).href, inkSrc }, msgOver));
    }, [t.id, t.ink, Object.assign({ petals: t.petals || [], effects: t.effects }, cfgOver || {}), msgOver || {}, opts.special || '']);
    await page.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:rendered'), null, { timeout: 15000 });
    const frame = page.frame({ url: /card\.html\?preview/ });
    await frame.evaluate(() => document.fonts.ready);
    return { ctx, page, frame };
  }

  // contrast of one text element: text colour from computed styles; background = the pixels behind it with the text hidden
  async function measure(page, frame, sel, label, o) {
    o = o || {};
    const info = await frame.evaluate(async ([sel, o]) => {
      if (o.dock) {                     // over the invitation; the dock slides in (.6 s) and its current link fades (.35 s)
        window.scrollTo({ top: document.getElementById('invite').offsetTop + 200, behavior: 'instant' });
        window.dispatchEvent(new Event('scroll'));
        await new Promise(r => setTimeout(r, 900));
      }
      const el = [...document.querySelectorAll(sel)].find(e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden');
      if (!el) return null;
      if (o.top) window.scrollTo({ top: 0, behavior: 'instant' });
      else if (!o.dock && !el.closest('#gate')) el.scrollIntoView({ block: 'center', behavior: 'instant' });
      window.dispatchEvent(new Event('scroll'));
      if (!document.getElementById('wcm-cc')) {
        const st = document.createElement('style'); st.id = 'wcm-cc';
        st.textContent = '[data-wcm-cc],[data-wcm-cc] *{color:transparent!important;-webkit-text-fill-color:transparent!important;text-shadow:none!important;caret-color:transparent!important}' +
          '[data-wcm-cc] svg,[data-wcm-cc] img{visibility:hidden!important}' +
          // while measuring: overlays and the randomly placed, twinkling sparkles are not the text's background
          'html[data-wcm-cc-hide] .dock,html[data-wcm-cc-hide] .music,html[data-wcm-cc-hide] .progress,html[data-wcm-cc-hide] .toast,' +
          'html[data-wcm-cc-on] .sparkles{visibility:hidden!important}';
        document.head.appendChild(st);
      }
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      // let lazy images that just came on screen finish (they are part of the background)
      for (let k = 0; k < 40; k++) {
        const vis = [...document.images].filter(im => { const r = im.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight && r.width > 0; });
        if (vis.every(im => im.complete)) break;
        await new Promise(r => setTimeout(r, 50));
      }
      const cs = getComputedStyle(el);
      let op = 1;
      for (let e = el; e && e.nodeType === 1; e = e.parentElement) op *= parseFloat(getComputedStyle(e).opacity);
      let rects;
      if (o.input) {
        const r = el.getBoundingClientRect();
        const pl = parseFloat(cs.paddingLeft), pt = parseFloat(cs.paddingTop);
        rects = [{ x: r.left + pl, y: r.top + pt, w: Math.min(r.width - 2 * pl, 400), h: Math.min(parseFloat(cs.lineHeight) || 24, r.height - 2 * pt) }];
      } else {
        const rg = document.createRange(); rg.selectNodeContents(el);
        rects = [...rg.getClientRects()].filter(r => r.width > 1 && r.height > 1).map(r => ({ x: r.left, y: r.top, w: r.width, h: r.height }));
      }
      rects = rects.map(r => {
        const x0 = Math.max(0, r.x), y0 = Math.max(0, r.y), x1 = Math.min(innerWidth, r.x + r.w), y1 = Math.min(innerHeight, r.y + r.h);
        return { x: Math.floor(x0), y: Math.floor(y0), w: Math.ceil(x1) - Math.floor(x0), h: Math.ceil(y1) - Math.floor(y0) };
      }).filter(r => r.w > 1 && r.h > 1);
      const fill = cs.webkitTextFillColor || cs.color;
      // gold-gradient lettering (background-clip: text, transparent fill) is decoration, not body text
      const decorative = /^rgba\(.*,\s*0\)$|^transparent$/.test(fill.trim());
      el.setAttribute('data-wcm-cc', '');
      document.documentElement.setAttribute('data-wcm-cc-on', '');
      if (!o.dock) document.documentElement.setAttribute('data-wcm-cc-hide', '');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return { color: fill, op, size: parseFloat(cs.fontSize), weight: parseInt(cs.fontWeight, 10) || 400, rects, decorative };
    }, [sel, o]);
    if (!info) return { label, kind: 'missing' };
    const done = () => frame.evaluate((sel) => {
      document.querySelectorAll('[data-wcm-cc]').forEach(e => e.removeAttribute('data-wcm-cc'));
      document.documentElement.removeAttribute('data-wcm-cc-hide');
      document.documentElement.removeAttribute('data-wcm-cc-on');
    }, sel);
    if (info.decorative) { await done(); return { label, kind: 'decorative', size: info.size }; }
    if (!info.rects.length) { await done(); return { label, kind: 'missing' }; }
    const off = await page.evaluate(() => { const r = document.getElementById('card'); if (!r) return { x: 0, y: 0 }; const b = r.getBoundingClientRect(); return { x: b.left, y: b.top }; }).catch(() => ({ x: 0, y: 0 }));
    const xs = info.rects.map(r => r.x), ys = info.rects.map(r => r.y);
    const clip = { x: Math.min(...xs), y: Math.min(...ys) };
    clip.width = Math.max(...info.rects.map(r => r.x + r.w)) - clip.x;
    clip.height = Math.max(...info.rects.map(r => r.y + r.h)) - clip.y;
    const png = await page.screenshot({ clip: { x: clip.x + off.x, y: clip.y + off.y, width: clip.width, height: clip.height }, animations: 'disabled' });
    await done();
    const img = decodePNG(png);
    const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(info.color) ||
      /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)/.exec(info.color);
    if (!m) return { label, kind: 'unparsed', detail: info.color };
    let fg = [+m[1], +m[2], +m[3]];
    if (/color\(srgb/.test(info.color)) fg = fg.map(v => v * 255);
    const a = (m[4] == null ? 1 : +m[4]) * info.op;
    const vals = [];
    for (const r of info.rects) {
      for (let y = r.y - clip.y; y < r.y - clip.y + r.h; y++) {
        for (let x = r.x - clip.x; x < r.x - clip.x + r.w; x++) {
          if (x < 0 || y < 0 || x >= img.w || y >= img.h) continue;
          const d = (y * img.w + x) * 4, bg = [img.px[d], img.px[d + 1], img.px[d + 2]];
          const t = [0, 1, 2].map(k => fg[k] * a + bg[k] * (1 - a));
          vals.push(ratio(lum(t[0], t[1], t[2]), lum(bg[0], bg[1], bg[2])));
        }
      }
    }
    vals.sort((p, q) => p - q);
    const worst = vals[Math.floor(vals.length * 0.03)] || 0;           // 3rd percentile: robust to a stray sparkle
    const large = info.size >= 24 || (info.size >= 18.66 && info.weight >= 700);
    return { label, kind: 'text', ratio: +worst.toFixed(2), median: +(vals[vals.length >> 1] || 0).toFixed(2), need: large ? 3 : 4.5, size: info.size, alpha: +a.toFixed(2) };
  }
  async function measureAll(t, vpName, page, frame, list) {
    const out = [];
    for (const [sel, label, o] of list) {
      if (o && o.phoneOnly && vpName !== 'phone') continue;
      const r = await measure(page, frame, sel, label, o);
      r.vp = vpName; r.sel = sel; r.engineOwned = !!(o && o.engineOwned);
      out.push(r);
    }
    (tables[t.id] = tables[t.id] || []).push(...out);
    return out;
  }
  const judge = (t, what, rows) => {
    const low = rows.filter(r => r.kind === 'text' && r.ratio < r.need);
    const mine = low.filter(r => t.id !== 'royal' && !r.engineOwned);
    const owned = low.filter(r => t.id === 'royal' || r.engineOwned);
    const fmt = r => `${r.label} [${r.vp}] ${r.ratio}:1 < ${r.need}`;
    for (const r of owned) warn(`${t.id}: ${r.label} [${r.vp}] contrast ${r.ratio}:1 < ${r.need}:1 — set by the engine (card.css/send.css), not by this template`, r.sel);
    const n = rows.filter(r => r.kind === 'text').length;
    check(`${t.id}: text contrast — ${what}: ${n} texts measured, ` + (owned.length
      ? `${n - owned.length} at ≥ 4.5:1 (≥ 3:1 large), ${owned.length} below but set by the engine (see WARN)`
      : 'all at ≥ 4.5:1 (≥ 3:1 large)'), !mine.length && n > 0, mine.map(fmt).join(' | '));
  };
  const shot = async (page, frame, t, vpName, name, fn) => {
    if (!SHOTS) return;
    if (fn) await frame.evaluate(fn);
    await page.waitForTimeout(350);
    const dir = path.join(SHOTS, t.id);
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${vpName}-${name}.png`) });
  };
  const scrollTo = (sel) => new Function(`const e = document.querySelector(${JSON.stringify(sel)}); if (e) window.scrollTo({ top: e.getBoundingClientRect().top + scrollY, behavior: 'instant' }); window.dispatchEvent(new Event('scroll'));`);

  // the tokens this design declares must be what the card computes (the stylesheet really applied)
  const tokenCheck = async (t, frame) => frame.evaluate((tokens) => {
    const cs = getComputedStyle(document.documentElement);
    const norm = s => String(s).replace(/\s+/g, ' ').replace(/\s*,\s*/g, ',').trim();
    const bad = Object.keys(tokens).filter(k => norm(cs.getPropertyValue(k)) !== norm(tokens[k]));
    return { bad, d800: cs.getPropertyValue('--d800').trim() };
  }, (lint[t.id] && lint[t.id].tokens) || {});
  const fontCheck = async (frame, fams) => frame.evaluate(async (fams) => {
    await document.fonts.ready;
    const loaded = new Set([...document.fonts].filter(f => f.status === 'loaded').map(f => f.family.replace(/["']/g, '')));
    return fams.filter(f => !loaded.has(f));
  }, fams);
  const famsOf = (t, list) => list.map(k => firstFamily(((lint[t.id] && lint[t.id].tokens) || {})[k] || BASE_TOKENS[k]));

  const templates = registry.templates.filter(t => !ONLY || ONLY.includes(t.id));
  try {
    for (const t of templates) {
      current = t.id;
      const fams = famsOf(t, ['--f-script', '--f-serif', '--f-caps', '--f-deva']);
      for (const [vpName, vp] of [['phone', PHONE], ['laptop', LAPTOP]]) {
        /* cover, with a guest's name (…/?to=) */
        let ctx, page, frame;
        if (part('cover')) {
          ({ ctx, page, frame } = await open(t, vp, CFG, { cover: true, animate: true, music: false }, { query: '&to=Sharma%20Family' }));
          await page.waitForTimeout(2800);                 // the cover's entrance animations (≤ 2.65 s)
          const tk = await tokenCheck(t, frame);
          check(`${t.id} [${vpName}]: the design is applied — every token it declares is what the card computes${t.id === 'royal' ? '' : ' (--d800 ' + tk.d800 + ')'}`,
            !tk.bad.length && (t.id === 'royal' ? tk.d800 === BASE_TOKENS['--d800'] : tk.d800 !== BASE_TOKENS['--d800']), tk.bad.join(', ') + ' d800=' + tk.d800);
          await shot(page, frame, t, vpName, 'cover');
          judge(t, `cover [${vpName}]`, await measureAll(t, vpName, page, frame, COVER_TEXT));
          // opening: every transition of the cover finishes within 2.0 s
          await frame.click('#openBtn');
          const tr = await frame.evaluate(() => {
            const sec = (v) => Math.max(...String(v).split(',').map(s => parseFloat(s) * (/ms$/.test(s.trim()) ? 0.001 : 1)));
            let worst = 0, who = '';
            for (const el of [document.getElementById('gate'), ...document.querySelectorAll('#gate *')]) {
              for (const pseudo of [null, '::before', '::after']) {
                const cs = getComputedStyle(el, pseudo);
                const durs = String(cs.transitionDuration).split(','), dels = String(cs.transitionDelay).split(',');
                durs.forEach((d, k) => {
                  const total = sec(d) + sec(dels[k % dels.length] || '0s');
                  if (total > worst) { worst = total; who = (el.className || el.id) + (pseudo || ''); }
                });
              }
            }
            return { worst: +worst.toFixed(3), who };
          });
          check(`${t.id} [${vpName}]: cover-open transitions finish within 2.0 s (longest ${tr.worst} s)`, tr.worst <= 2.0, JSON.stringify(tr));
          await page.waitForTimeout(2400);
          const gone = await frame.evaluate(() => !document.getElementById('gate'));
          check(`${t.id} [${vpName}]: the cover is gone after opening`, gone, String(gone));
          await ctx.close();
        }

        /* every section, final state at once (what the builder preview shows) */
        if (part('sections')) {
          ({ ctx, page, frame } = await open(t, vp, CFG, { cover: false, animate: false, music: false }));
          const missingFonts = await fontCheck(frame, fams);
          if (FONTS) check(`${t.id} [${vpName}]: its fonts loaded (${fams.join(', ')})`, !missingFonts.length, missingFonts.join(', '));
          else if (missingFonts.length) warn(`${t.id}: fonts not loaded (FONTS=skip)`, missingFonts.join(', '));
          const over = await frame.evaluate(() => {
            // text that runs past the screen edge (decorative mandalas overflow on purpose and are clipped)
            const wide = [...document.querySelectorAll('main *')].filter(e => {
              if (e.closest('.cflow, .ribbon, .toran, [aria-hidden="true"]')) return false;
              if (![...e.childNodes].some(c => c.nodeType === 3 && c.textContent.trim())) return false;
              const r = e.getBoundingClientRect(); return r.width && (r.right > innerWidth + 1 || r.left < -1);
            }).slice(0, 5).map(e => e.className || e.tagName);
            return { page: document.documentElement.scrollWidth > document.documentElement.clientWidth, wide };
          });
          check(`${t.id} [${vpName}]: nothing is wider than the screen`, !over.page && !over.wide.length, JSON.stringify(over));
          await shot(page, frame, t, vpName, 'hero', () => window.scrollTo({ top: 0, behavior: 'instant' }));
          await shot(page, frame, t, vpName, 'invitation', scrollTo('#invite'));
          await shot(page, frame, t, vpName, 'couple', scrollTo('#couple'));
          await shot(page, frame, t, vpName, 'date', scrollTo('#date'));
          await shot(page, frame, t, vpName, 'events', scrollTo('#events'));
          await shot(page, frame, t, vpName, 'venue', scrollTo('#venue'));
          await shot(page, frame, t, vpName, 'quote', scrollTo('#quote'));
          await shot(page, frame, t, vpName, 'gallery', scrollTo('#moments'));
          await shot(page, frame, t, vpName, 'closing', scrollTo('#rsvp'));
          judge(t, `all sections [${vpName}]`, await measureAll(t, vpName, page, frame, PAGE_TEXT));
          await ctx.close();
        }

        /* no photo behind the quote or the closing: the plain band and the plain closing */
        if (part('plain')) {
          // (a date already past, so the countdown shows its closing note too)
          ({ ctx, page, frame } = await open(t, vp, Object.assign({}, CFG, { quotePhoto: '', closingPhoto: '', date: '2025-11-30T19:30:00+04:00' }), { cover: false, animate: false }));
          await shot(page, frame, t, vpName, 'quote-band', () => { const e = document.querySelector('#quote'); window.scrollTo({ top: e.getBoundingClientRect().top + scrollY - innerHeight / 3, behavior: 'instant' }); });
          judge(t, `no-photo quote band and closing [${vpName}]`, await measureAll(t, vpName, page, frame, PLAIN_TEXT));
          await ctx.close();
        }

        /* worst cases: a pure white photo (light text) and a pure black photo (dark text) */
        if (part('photos')) {
          ({ ctx, page, frame } = await open(t, vp, CFG, { cover: false, animate: false }, { special: '#ffffff' }));
          await shot(page, frame, t, vpName, 'white-photo-hero', () => window.scrollTo({ top: 0, behavior: 'instant' }));
          judge(t, `on a white photo [${vpName}]`, await measureAll(t, vpName, page, frame, WHITE_TEXT));
          await ctx.close();
          ({ ctx, page, frame } = await open(t, vp, CFG, { cover: false, animate: false }, { special: '#000000' }));
          judge(t, `on a black photo [${vpName}]`, await measureAll(t, vpName, page, frame, BLACK_TEXT));
          await ctx.close();
        }
      }

      /* long names at 360 px, with and without portraits */
      for (const portraits of part('names') ? [true, false] : []) {
        const { ctx, page, frame } = await open(t, { width: 360, height: 760 }, {
          couple: { first: { name: 'Aishwaryalakshmi', role: 'The Bride', parents: '', photo: portraits ? 'p2' : '' },
                    second: { name: 'Venkataraghavan Subramanian', role: 'The Groom', parents: '', photo: 'p3' } }
        }, { cover: true, animate: false });
        await page.waitForTimeout(600);
        const fit = await frame.evaluate(() => {
          const r = document.createRange();
          const els = [...document.querySelectorAll('.gate__names, .hero__names .n, .person__name, .closing__names')];
          return { n: els.length, tooWide: els.filter(el => { const p = el.parentElement; r.selectNodeContents(el); return r.getBoundingClientRect().width > p.clientWidth + 0.5; }).map(el => el.className),
            pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
        });
        check(`${t.id}: long names fit at 360 px (${portraits ? 'under the portraits' : 'stacked, no portraits'})`, fit.n >= 5 && !fit.tooWide.length && !fit.pageOverflow, JSON.stringify(fit));
        await ctx.close();
      }

      /* prefers-reduced-motion: the cover opens at once and nothing keeps moving */
      if (part('motion')) {
        const { ctx, page, frame } = await open(t, PHONE, CFG, { cover: true, animate: true }, { reduced: true });
        await page.waitForTimeout(300);
        await frame.click('#openBtn');
        await page.waitForTimeout(150);
        const rm = await frame.evaluate(() => {
          const sec = (v) => Math.max(...String(v).split(',').map(s => parseFloat(s) * (/ms$/.test(s.trim()) ? 0.001 : 1)));
          let anim = 0, trans = 0, who = '';
          for (const el of document.querySelectorAll('*')) {
            for (const pseudo of [null, '::before', '::after']) {
              const cs = getComputedStyle(el, pseudo);
              if (cs.animationName !== 'none' && sec(cs.animationDuration) > anim) { anim = sec(cs.animationDuration); who = 'animation ' + (el.className || el.tagName) + (pseudo || ''); }
              if (sec(cs.transitionDuration) > trans) { trans = sec(cs.transitionDuration); if (trans > 0.01) who += ' transition ' + (el.className || el.tagName) + (pseudo || ''); }
            }
          }
          const door = document.querySelector('.gate__door--l');
          return { anim, trans, who, doorOpen: !door || getComputedStyle(door).transform !== 'none' };
        });
        check(`${t.id}: with reduced motion the cover opens at once and no animation or transition is longer than 0.01 s`,
          rm.anim <= 0.01 && rm.trans <= 0.01 && rm.doorOpen, JSON.stringify(rm));
        await ctx.close();
      }

      /* the exported layout: a scratch site with this template.css — the card itself and send.html */
      if (part('site')) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-tpl-'));
        try {
          fs.mkdirSync(path.join(dir, 'ornaments'));
          fs.copyFileSync(path.join(ENGINE, 'card.html'), path.join(dir, 'index.html'));
          for (const f of ['card.css', 'card.js', 'send.html', 'send.css', 'send.js']) fs.copyFileSync(path.join(ENGINE, f), path.join(dir, f));
          fs.copyFileSync(path.join(TPL, t.id + '.css'), path.join(dir, 'template.css'));
          fs.copyFileSync(path.join(ENGINE, 'ornaments', 'mandala.svg'), path.join(dir, 'ornaments', 'mandala.svg'));
          fs.writeFileSync(path.join(dir, 'ornaments', 'mandala-ink.svg'), read(path.join(ENGINE, 'ornaments', 'mandala-ink.svg')).replace(/#8A2A24/gi, t.ink));
          const config = {
            side: 'bride', template: t.id,
            couple: { first: { name: 'Ananya', role: 'The Bride', parents: 'Daughter of Mr. Arun & Mrs. Beena', photo: '' },
                      second: { name: 'Rohan', role: 'The Groom', parents: 'Son of Mr. Chetan & Mrs. Divya', photo: '' } },
            invocation: '॥ श्री गणेशाय नमः ॥', shubh: '॥ शुभ विवाह ॥', date: '2027-02-14T19:30:00+05:30', timeText: '', city: 'Bengaluru',
            timeZone: 'Asia/Kolkata', utcOffset: '+05:30', venue: CFG.venue, events: CFG.events, rsvp: { whatsapp: '919876543210' }, phoneCode: '91',
            guestLabel: 'A special invitation for', whatsappMessage: '🙏 Namaste {name} 🙏\n\nWith great joy, we invite you and your family to the wedding of our daughter.\n\n💌 Your invitation is here:\n{link}',
            photos: {}, heroPhotos: [], invitePhoto: '', quotePhoto: '', closingPhoto: '', widePhotos: [], gallery: [], films: [], music: '', musicStart: 0,
            effects: t.effects, petals: t.petals || [], texts: {}
          };
          fs.writeFileSync(path.join(dir, 'config.js'), 'window.WEDDING = ' + JSON.stringify(config).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026') + ';\n');
          const srv2 = await serve(dir, PORT + 1);
          try {
            for (const [vpName, vp] of [['phone', PHONE], ['laptop', LAPTOP]]) {
              const ctx = await newCtx(vp);
              const page = await ctx.newPage(); watch(page);
              // the exported card, under its own CSP, with a guest's name
              await page.goto(`http://127.0.0.1:${PORT + 1}/?to=Sharma%20Family`, { waitUntil: 'load' });
              await page.waitForFunction(() => document.documentElement.getAttribute('data-ready') === '1', null, { timeout: 15000 });
              await page.waitForTimeout(2800);
              const tk = await tokenCheck(t, page.mainFrame());
              check(`${t.id} [${vpName}]: exported card (index.html + template.css) renders with the design under its CSP`,
                !tk.bad.length && (t.id === 'royal' ? tk.d800 === BASE_TOKENS['--d800'] : tk.d800 !== BASE_TOKENS['--d800']), JSON.stringify(tk));
              judge(t, `exported cover [${vpName}]`, await measureAll(t, vpName, page, page.mainFrame(), COVER_TEXT));
              // the send page shares body/.eyebrow/.btn names with the card: it must stay readable
              await page.goto(`http://127.0.0.1:${PORT + 1}/send.html`, { waitUntil: 'load' });
              await page.evaluate(() => document.fonts.ready);
              await page.fill('#name', 'Sharma Family');
              await page.waitForTimeout(200);
              const sendFonts = await fontCheck(page.mainFrame(), famsOf(t, ['--f-serif', '--f-caps']));
              if (FONTS) check(`${t.id} [${vpName}]: send page fonts loaded`, !sendFonts.length, sendFonts.join(', '));
              const sp = await page.evaluate(() => ({ body: document.body.className, card: getComputedStyle(document.querySelector('.card')).backgroundColor,
                overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth }));
              check(`${t.id} [${vpName}]: send page keeps its own layout (body.wcm-send, ivory card, no sideways scroll)`,
                sp.body === 'wcm-send' && /^rgb\(2[2-5]\d, 2[2-5]\d, 2[0-5]\d\)$/.test(sp.card) && !sp.overflow, JSON.stringify(sp));
              if (SHOTS) {
                fs.mkdirSync(path.join(SHOTS, t.id), { recursive: true });
                await page.screenshot({ path: path.join(SHOTS, t.id, `${vpName}-send.png`), fullPage: true });
              }
              judge(t, `send page [${vpName}]`, await measureAll(t, vpName, page, page.mainFrame(), SEND_TEXT));
              await ctx.close();
            }
          } finally {
            srv2.close();
          }
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      }
      const mine = errors.filter(e => e[0] === t.id);
      check(`${t.id}: no script errors, failed requests or CSP violations`, !mine.length, mine.map(e => e[1]).slice(0, 8).join(' | '));
    }
    /* the other base path: the repository root served, the app under /card-maker/ (as on GitHub Pages) */
    if (part('base')) {
      const srv3 = await serve(path.resolve(ROOT, '..'), PORT + 1);
      try {
        for (const t of templates) {
          current = 'base:' + t.id;
          const { ctx, frame } = await open(t, PHONE, CFG, { cover: false, animate: false },
            { harness: `http://127.0.0.1:${PORT + 1}/card-maker/tests/engine-harness.html` });
          const tk = await tokenCheck(t, frame);
          const href = await frame.evaluate(() => document.getElementById('templateCss').href);
          const mine = errors.filter(e => e[0] === current);
          check(`${t.id}: renders the same under the /card-maker/ base path (template.css from ${new URL(href).pathname})`,
            !tk.bad.length && href.endsWith('/card-maker/templates/' + t.id + '.css') && !mine.length, JSON.stringify({ tk, href, errors: mine.map(e => e[1]) }));
          await ctx.close();
        }
      } finally {
        srv3.close();
      }
    }
  } finally {
    await browser.close();
    srv.close();
  }

  // a compact table of the lowest measured contrast per design (for the report)
  console.log('\nLowest text contrast per design (measured; need 4.5:1, 3:1 for large text):');
  for (const id of Object.keys(tables)) {
    const rows = tables[id].filter(r => r.kind === 'text').sort((a, b) => (a.ratio / a.need) - (b.ratio / b.need)).slice(0, 4);
    console.log('  ' + id.padEnd(9) + rows.map(r => `${r.label} [${r.vp}] ${r.ratio}:1`).join(' · '));
  }
  const stray = errors.filter(e => !templates.some(t => t.id === e[0] || 'base:' + t.id === e[0]));
  check('no errors outside a design run', !stray.length, stray.map(e => e[1]).join(' | '));

  let failed = 0;
  console.log('');
  for (const r of results) { if (!r.ok) failed++; console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '\n       ' + String(r.detail).slice(0, 1200))); }
  for (const w of warnings) console.log('WARN ' + w.name);
  console.log(`\n${results.length - failed} passed, ${failed} failed, ${warnings.length} warnings`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
