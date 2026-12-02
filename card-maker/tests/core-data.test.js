// CORE-1 tests: builder/util.js, sniff.js, state.js, zip.js, site.js, og.js and tests/fixtures/gen.js,
// in headless Chromium with generated media only (no real photos or songs).
// Run:  node card-maker/tests/core-data.test.js          (needs Playwright + Chromium)
// Env:  PORT (default 8821). Serves card-maker/ on PORT (app at /) and the repo root on PORT+1 (app at /card-maker/).
'use strict';
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { serve } = require('./serve');
const G = require('./fixtures/gen.js');

const PORT = +(process.env.PORT || 8821);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65534) {
  console.error('PORT must be a port number (got ' + process.env.PORT + ')');
  process.exit(1);
}
const ROOT = path.resolve(__dirname, '..');              // card-maker/
const REPO = path.resolve(ROOT, '..');                   // repository root: the app is at /card-maker/
const BASES = [
  { label: 'app at /', url: `http://127.0.0.1:${PORT}/tests/core-data.html` },
  { label: 'app at /card-maker/', url: `http://127.0.0.1:${PORT + 1}/card-maker/tests/core-data.html` },
];
const EXPORT = `http://127.0.0.1:${PORT}/__export/`;     // the exported website/ folder, served from memory by page.route
const REGISTRY = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'templates.json'), 'utf8'));
const CASES_TEXT = fs.readFileSync(path.join(__dirname, 'fixtures', 'configs', 'cases.json'), 'utf8');

const results = [];
let currentGroup = 'start';
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });
const merge = (prefix, list) => list.forEach(([name, ok, detail]) => check(prefix + name, ok, detail));

async function group(label, fn) {
  currentGroup = label;
  try {
    merge(label + ': ', await fn());
  } catch (e) {
    check(label + ': runs to the end', false, String((e && e.stack) || e).slice(0, 1200));
  }
}

/* ------------------------------------------------------------------ Node-side checks */

function fnv1aRef(str) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(str, 'utf8')) { h ^= b; h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, '0');
}

async function genChecks() {
  const out = [];
  const t = (name, ok, detail) => out.push([name, !!ok, detail]);
  const ascii = (u8, from, n) => Buffer.from(u8.slice(from, from + n)).toString('latin1');
  const mp3 = G.silentMp3(40);
  const frameOk = (at) => mp3[at] === 0xff && mp3[at + 1] === 0xfb && mp3[at + 2] === 0x90 && mp3[at + 3] === 0x64;
  t('silentMp3(40): 1531 frames of FF FB 90 64 + 413 zero bytes', mp3.length === 1531 * 417 && frameOk(0) && frameOk(417) && frameOk(417 * 1530) &&
    mp3.slice(4, 417).every((b) => b === 0), mp3.length);
  const id3 = G.id3Mp3(1);
  t('id3Mp3: ID3v2.3 tag, then MP3 frames', ascii(id3, 0, 3) === 'ID3' && id3[3] === 3 && ascii(id3, 10, 4) === 'TIT2' && id3[30] === 0xff && id3[31] === 0xfb);
  const wav = G.wav(1);
  t('wav: RIFF/WAVE PCM 8 kHz mono 16-bit', ascii(wav, 0, 4) === 'RIFF' && ascii(wav, 8, 4) === 'WAVE' && wav.length === 44 + 16000);
  const ogg = G.oggHeader();
  const opus = G.oggHeader({ opus: true });
  t('oggHeader: an Ogg page with a Vorbis (or Opus) header', ascii(ogg, 0, 4) === 'OggS' && ogg[28] === 1 && ascii(ogg, 29, 6) === 'vorbis' && ogg.length === 27 + 1 + 30 &&
    ascii(opus, 0, 4) === 'OggS' && ascii(opus, 28, 8) === 'OpusHead');
  t('heicHeader: ftyp box with brand heic', ascii(G.heicHeader(), 4, 8) === 'ftypheic');
  const aac = G.adtsAac(431);
  t('adtsAac(431): 431 ADTS frames of 16 bytes', aac.length === 431 * 16 && aac[0] === 0xff && aac[1] === 0xf1 && aac[16] === 0xff);
  let rejected = false;
  try { await G.jpeg(10, 10); } catch (e) { rejected = /browser/.test(e.message); }
  t('jpeg() explains that it needs a browser when run in Node', rejected);
  return out;
}

function pageCspHashOk() {
  const html = fs.readFileSync(path.join(__dirname, 'core-data.html'), 'utf8');
  const m = /<script type="module">([\s\S]*?)<\/script>/.exec(html);
  const hash = m ? crypto.createHash('sha256').update(m[1], 'utf8').digest('base64') : '';
  return { ok: !!m && html.includes("'sha256-" + hash + "'"), hash };
}

// an independent reader: Python's zipfile (skipped when python3 is not installed)
function pythonZipCheck(buf) {
  const script = 'import io,json,sys,zipfile\n' +
    'z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\n' +
    'print(json.dumps({"bad":z.testzip(),"names":z.namelist(),"utf8":[bool(i.flag_bits&0x800) for i in z.infolist()],' +
    '"stored":[i.compress_type==0 for i in z.infolist()],"dates":[list(i.date_time) for i in z.infolist()]}))\n';
  try {
    return JSON.parse(execFileSync('python3', ['-I', '-c', script], { input: buf, maxBuffer: 1 << 24 }).toString());
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    return { error: String(e.stderr || e.message).slice(0, 400) };
  }
}

/* ------------------------------------------------------------------ in-page helpers */

function installHelpers() {
  window.T = () => {
    const out = [];
    const t = (name, ok, detail) => {
      out.push([name, !!ok, ok ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail)]);
    };
    t.out = out;
    return t;
  };
  window.eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  // a design of the registry by id (the default design when no id is given)
  window.tpl = (registry, id) => registry.templates.find((x) => x.id === (id || registry.default));
  window.bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
  window.sameBytes = (a, b) => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  window.b64 = async (blob) => {
    const u8 = await bytesOf(blob);
    let s = '';
    for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(s);
  };
  window.errOf = async (fn) => {
    try { await fn(); return null; } catch (e) { return { name: e && e.name, code: e && e.code, message: e && e.message }; }
  };
  window.deflateRaw = async (bytes) =>
    new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  // `total` zero bytes, DEFLATE-compressed by the browser without ever holding them all
  window.deflateZeros = async (total) => {
    let left = total;
    const chunk = new Uint8Array(1 << 20);
    const rs = new ReadableStream({
      pull(c) {
        if (left <= 0) { c.close(); return; }
        const n = Math.min(left, chunk.length);
        left -= n;
        c.enqueue(chunk.slice(0, n));
      },
    });
    return new Uint8Array(await new Response(rs.pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
  };
  // the state used by several groups: a full bride's-side card with every kind of function and photo role
  window.richState = function (S, registry) {
    const s = S.newState(registry);
    s.sender = 'bride';
    Object.assign(s.bride, { name: 'Aditi', father: 'Rajesh Sharma', mother: 'Sunita Sharma', photo: 'p10' });
    Object.assign(s.groom, { name: 'Vikas', father: 'Late Anil Verma', mother: 'Smt. Meena Verma', photo: 'p11' });
    Object.assign(s.wedding, { date: '2026-12-09', time: '19:30', timeText: '', city: 'Bilaspur', timeZone: 'Asia/Kolkata' });
    Object.assign(s.venue, { name: 'Chawla Greens', address: 'Mopka Road, Bilaspur', mapUrl: '' });
    s.rsvp = { whatsapp: '919876543210', code: '91' };
    s.albums = [{ id: 'a2', title: 'Our Moments', layout: 'grid', note: '' }, { id: 'a20', title: 'Empty', layout: 'ribbon', note: '' },
      { id: 'a21', title: 'Trip', layout: 'coverflow', note: 'Goa' }];
    s.photos = [
      { id: 'p10', w: 1067, h: 1600, album: '', focus: null, sig: '' },
      { id: 'p11', w: 1067, h: 1600, album: '', focus: [40, 20], sig: '' },
      { id: 'p12', w: 1600, h: 1067, album: 'a2', focus: null, sig: '' },
      { id: 'p13', w: 1200, h: 1600, album: 'a21', focus: null, sig: '' },
      { id: 'p14', w: 1067, h: 1600, album: '', focus: null, sig: '' },
      { id: 'p15', w: 1600, h: 900, album: '', focus: null, sig: '' },
    ];
    s.cover = ['p13', 'p404'];
    s.invitePhoto = 'p13';
    s.quotePhoto = { tall: '', wide: 'p15' };
    s.closingPhoto = { tall: '', wide: '' };
    s.events = [
      { id: 'e30', icon: 'haldi', name: 'Haldi', note: 'Wear yellow', linked: false, date: '', time: '10 AM onwards', where: 'home', venue: '', mapUrl: '' },
      { id: 'e1', icon: 'wedding', name: 'Wedding', note: '', linked: true, date: '', time: '', where: 'venue', venue: '', mapUrl: '' },
      { id: 'e32', icon: 'reception', name: 'Reception', note: '', linked: false, date: '', time: '8 PM', where: 'venue', venue: 'ignored', mapUrl: '' },
      { id: 'e31', icon: 'mehndi', name: 'Mehndi', note: '', linked: false, date: '2026-12-07', time: '4 PM', where: 'other', venue: 'Sharma Niwas', mapUrl: 'https://maps.app.goo.gl/mehndi1' },
      { id: 'e33', icon: 'sangeet', name: 'Sangeet', note: '', linked: false, date: '2026-12-08', time: '', where: '', venue: 'ignored', mapUrl: 'https://maps.app.goo.gl/ignored' },
      { id: 'e34', icon: 'lotus', name: '', note: '', linked: false, date: '2026-12-06', time: '', where: '', venue: '', mapUrl: '' },
    ];
    s.music = { id: 'm40', name: 'song.mp3', ext: 'mp3', type: 'audio/mpeg', size: 1000, duration: 40, start: 12 };
    s.texts = { quote: 'Our quote', inviteNote: '' };
    s.seq = 41;
    return s;
  };
  // a test-only zip writer: STORE or DEFLATE, optional data descriptors, sizes that may lie
  window.makeZip = async (files, prefix) => {
    const enc = new TextEncoder();
    const parts = prefix ? [prefix] : [];
    const central = [];
    let offset = prefix ? prefix.length : 0;
    const start = offset;
    for (const f of files) {
      const name = enc.encode(f.name);
      const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data || new Uint8Array(0);
      const method = f.method || 0;
      const body = f.body || (method === 8 ? await deflateRaw(data) : data);
      const crc = f.crc !== undefined ? f.crc : CORE.zip.crc32(data);
      const usize = f.usize !== undefined ? f.usize : data.length;
      const flags = 0x800 | (f.descriptor ? 8 : 0) | (f.flags || 0);
      const lh = new Uint8Array(30 + name.length);
      const l = new DataView(lh.buffer);
      l.setUint32(0, 0x04034b50, true); l.setUint16(4, 20, true); l.setUint16(6, flags, true); l.setUint16(8, method, true);
      if (!f.descriptor) { l.setUint32(14, crc, true); l.setUint32(18, body.length, true); l.setUint32(22, usize, true); }
      l.setUint16(26, name.length, true);
      lh.set(name, 30);
      parts.push(lh, body);
      let size = lh.length + body.length;
      if (f.descriptor) {
        const dd = new Uint8Array(16);
        const d = new DataView(dd.buffer);
        d.setUint32(0, 0x08074b50, true); d.setUint32(4, crc, true); d.setUint32(8, body.length, true); d.setUint32(12, usize, true);
        parts.push(dd);
        size += 16;
      }
      const ch = new Uint8Array(46 + name.length);
      const c = new DataView(ch.buffer);
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 0x031e, true); c.setUint16(6, 20, true); c.setUint16(8, flags, true);
      c.setUint16(10, method, true); c.setUint32(16, crc, true); c.setUint32(20, body.length, true); c.setUint32(24, usize, true);
      c.setUint16(28, name.length, true); c.setUint32(42, offset - start, true);
      ch.set(name, 46);
      central.push(ch);
      offset += size;
    }
    let cd = 0;
    for (const c of central) cd += c.length;
    const end = new Uint8Array(22);
    const e = new DataView(end.buffer);
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, cd, true); e.setUint32(16, offset - start, true);
    return new Blob([...parts, ...central, end], { type: 'application/zip' });
  };
}

/* ------------------------------------------------------------------ groups (run inside the page) */

async function utilGroup(expected) {
  const t = T();
  const { h, debounce, formatBytes, slugify, escapeHtml, codePoints, clampText, cleanText, fnv1a, base64url, randomKey, sleep } = CORE.util;
  const cp = String.fromCodePoint;

  const el = h('p', { class: ['a', null, 'b'], title: 'T', dataset: { id: 'x1' }, style: { color: 'red', '--gap': '4px' } },
    'Hello ', h('b', null, '<i>bold</i>'), ['x', null, false, true, 2]);
  t('h(): text children stay text; arrays flattened; null/false/true skipped',
    el.innerHTML === 'Hello <b>&lt;i&gt;bold&lt;/i&gt;</b>x2' && el.className === 'a b' && el.title === 'T' && el.dataset.id === 'x1', el.outerHTML);
  t('h(): style object, custom property included', el.style.color === 'red' && el.style.getPropertyValue('--gap').trim() === '4px', el.getAttribute('style'));
  for (const key of ['innerHTML', 'outerHTML', 'srcdoc', 'onclick', 'onClick', 'ONLOAD', 'onmouseover']) {
    let err = null;
    try { h('div', { [key]: 'x' }); } catch (e) { err = e; }
    t('h(): "' + key + '" is rejected with a TypeError', err instanceof TypeError, String(err));
  }
  const unsafe = ['javascript:alert(1)', ' JaVaScRiPt:alert(1)', 'java\tscript:alert(1)', 'vbscript:x', 'data:text/html,<script>alert(1)</script>'];
  t('h(): unsafe URLs are left out of href/src', unsafe.every((u) => !h('a', { href: u }).hasAttribute('href') && !h('source', { src: u }).hasAttribute('src')));
  // <source> outside a media element never loads, so these checks make no requests
  t('h(): https, relative, blob: and data:image URLs are kept',
    h('a', { href: 'https://wa.me/919876543210' }).getAttribute('href') === 'https://wa.me/919876543210' &&
    h('source', { src: 'photos/p1-800.jpg' }).getAttribute('src') === 'photos/p1-800.jpg' &&
    h('source', { src: 'blob:' + location.origin + '/x' }).hasAttribute('src') && h('source', { src: 'data:image/png;base64,AAAA' }).hasAttribute('src'));
  const input = h('input', { type: 'checkbox', value: 'v', checked: true, disabled: true, hidden: false });
  t('h(): value/checked as properties, true → empty attribute, false → left out',
    input.value === 'v' && input.checked && input.getAttribute('disabled') === '' && !input.hasAttribute('hidden'));
  const svg = h('svg:svg', { viewBox: '0 0 10 10', class: 'icon' }, h('svg:path', { d: 'M0 0L10 10' }));
  t('h(): the svg: prefix makes SVG elements', svg.namespaceURI === 'http://www.w3.org/2000/svg' && svg.firstChild.namespaceURI === 'http://www.w3.org/2000/svg' &&
    svg.getAttribute('viewBox') === '0 0 10 10' && svg.firstChild.getAttribute('d') === 'M0 0L10 10' && svg.getAttribute('class') === 'icon');
  t('h(): a string or node in place of attrs is a child', h('span', 'text').textContent === 'text' && h('div', h('i', null, 'x')).innerHTML === '<i>x</i>');
  let badTag = null;
  try { h('img src=x onerror=alert(1)'); } catch (e) { badTag = e; }
  t('h(): a bad tag name throws', badTag instanceof TypeError);

  const calls = [];
  const d = debounce((x) => { calls.push(x); return x * 2; }, 40);
  d(1); d(2); d(3);
  t('debounce: pending() after calls', d.pending() === true);
  const r = d.flush();
  t('debounce: flush() runs once with the last arguments and returns the result', r === 6 && calls.join() === '3' && !d.pending(), { r, calls });
  d(4); d.cancel();
  await sleep(80);
  t('debounce: cancel() drops the waiting call', calls.join() === '3' && !d.pending(), calls);
  d(5); d(6);
  await sleep(150);
  t('debounce: runs once after the quiet time', calls.join() === '3,6', calls);
  t('debounce: flush() with nothing waiting returns undefined', d.flush() === undefined);

  const fb = [[0, '0 bytes'], [1, '1 byte'], [512, '512 bytes'], [1023, '1023 bytes'], [1024, '1 KB'], [245760, '240 KB'], [5123456, '4.9 MB'],
    [44040192, '42 MB'], [15728640, '15 MB'], [3221225472, '3 GB'], [-5, '0 bytes'], [NaN, '0 bytes'], ['2048', '2 KB']];
  t('formatBytes', fb.every(([n, s]) => formatBytes(n) === s), fb.map(([n]) => formatBytes(n)));
  const sl = [['Aditi Sharma', 'aditi-sharma'], ['  José  María ', 'jose-maria'], ['अदिति', ''], ['A&B -- C!', 'a-b-c'], ['Ünïcödé', 'unicode'], [null, '']];
  t('slugify (ASCII only)', sl.every(([a, b]) => slugify(a) === b) && slugify('aditi sharma', 6) === 'aditi', sl.map(([a]) => slugify(a)));
  t('escapeHtml', escapeHtml('<a href="x">\'&\'</a>') === '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;' && escapeHtml(null) === '' && escapeHtml(5) === '5');

  const bride = cp(0x1f470);
  const family = cp(0x1f468, 0x200d, 0x1f469, 0x200d, 0x1f467);
  const lone = String.fromCharCode(0xd800);
  t('codePoints counts code points like [...s].length', codePoints(bride) === 1 && codePoints(cp(0x1f44d, 0x1f3fd)) === 2 && codePoints(family) === 5 &&
    codePoints('अदिति') === 5 && codePoints('') === 0 && codePoints(lone) === 1 && codePoints(null) === 0 &&
    [family, 'x' + lone + 'y', cp(0x1d49c, 0x1d4b7)].every((s) => codePoints(s) === [...s].length));
  t('clampText cuts by code points and never splits a pair', clampText(bride.repeat(3), 2) === bride.repeat(2) && clampText('ab' + bride, 3) === 'ab' + bride &&
    clampText('abc', 10) === 'abc' && clampText('a' + bride + 'b', 2) === 'a' + bride);

  const zwj = cp(0x200d);
  const zwnj = cp(0x200c);
  const messy = '  A\u0000d\u0009i\nt\ri' + cp(0x85, 0x202e) + ' ' + cp(0x2066) + 'x' + cp(0x2069) + ' ' + zwj + zwnj + ' ';
  t('cleanText (single line): controls, bidi and newlines removed, ZWJ/ZWNJ kept, trimmed', cleanText(messy) === 'Aditi x ' + zwj + zwnj, JSON.stringify(cleanText(messy)));
  t('cleanText (multi-line): CRLF/CR → LF, other controls removed', cleanText('a\r\nb\rc\n\u0007d\t ', true) === 'a\nb\nc\nd');
  t('cleanText trims no-break spaces and U+FEFF, keeps inner ZWJ', cleanText(cp(0xa0, 0xfeff) + 'Aditi' + zwj + 'x' + cp(0xa0)) === 'Aditi' + zwj + 'x');
  t('cleanText of a non-string is ""', cleanText(5) === '' && cleanText(null) === '' && cleanText({}) === '');
  t('fnv1a matches the FNV-1a 32-bit reference over UTF-8', expected.fnv.every(([s, hex]) => fnv1a(s) === hex), expected.fnv.map(([s]) => fnv1a(s)));
  t('base64url without padding', base64url(new Uint8Array([0xfb, 0xff, 0xbf])) === '-_-_' && base64url(new Uint8Array([1])) === 'AQ' &&
    base64url(new Uint8Array(0)) === '' && base64url(new Uint8Array([104, 105]).buffer) === 'aGk');
  const k1 = randomKey();
  const k2 = randomKey();
  t('randomKey: 43 base64url characters, different each time', /^[A-Za-z0-9_-]{43}$/.test(k1) && /^[A-Za-z0-9_-]{43}$/.test(k2) && k1 !== k2, [k1, k2]);
  const t0 = performance.now();
  await sleep(50);
  t('sleep waits', performance.now() - t0 >= 45);
  return t.out;
}

async function sniffGroup() {
  const t = T();
  const { sniffImage, sniffAudio, AUDIO_OK, AUDIO_TYPE } = CORE.sniff;
  const G = WCMGen;
  const enc = (s) => new TextEncoder().encode(s);
  const cat = (...parts) => {
    const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  };
  const canvasBytes = async (type) => {
    const c = document.createElement('canvas');
    c.width = 8; c.height = 8;
    c.getContext('2d').fillRect(0, 0, 4, 4);
    return bytesOf(await new Promise((r) => c.toBlob(r, type)));
  };
  t('sniffImage: JPEG from a canvas', sniffImage(await bytesOf(await G.jpeg(40, 30, { label: 'x' }))) === 'jpeg');
  t('sniffImage: JPEG with an EXIF segment', sniffImage(await bytesOf(await G.jpeg(40, 30, { exifOrientation: 6 }))) === 'jpeg');
  t('sniffImage: PNG', sniffImage(await canvasBytes('image/png')) === 'png');
  t('sniffImage: WebP', sniffImage(await canvasBytes('image/webp')) === 'webp');
  t('sniffImage: GIF87a / GIF89a', sniffImage(cat(enc('GIF89a'), new Uint8Array(20))) === 'gif' && sniffImage(cat(enc('GIF87a'), new Uint8Array(20))) === 'gif');
  t('sniffImage: HEIC (iPhone)', sniffImage(G.heicHeader()) === 'heic');
  const box = (major, compat) => cat(new Uint8Array([0, 0, 0, 16 + 4 * compat.length]), enc('ftyp' + major), new Uint8Array(4), enc(compat.join('')));
  t('sniffImage: mif1 HEIF is HEIC; AVIF is not', sniffImage(box('mif1', ['mif1', 'heic'])) === 'heic' && sniffImage(box('avif', ['mif1', 'avif'])) === null &&
    sniffImage(box('mif1', ['mif1', 'avif'])) === null);
  t('sniffImage: unknown, short, empty or not bytes → null', sniffImage(enc('hello world!')) === null && sniffImage(new Uint8Array([0xff, 0xd8])) === null &&
    sniffImage(new Uint8Array(0)) === null && sniffImage(null) === null && sniffImage('JFIF') === null);
  t('sniffImage: accepts an ArrayBuffer', sniffImage((await bytesOf(await G.jpeg(8, 8))).buffer) === 'jpeg');
  const A = [
    ['silent MP3', G.silentMp3(1), '', 'mp3'], ['MP3 with an ID3 tag', G.id3Mp3(1), '', 'mp3'], ['ADTS AAC', G.adtsAac(10), '', 'aac'],
    ['MPEG-2 ADTS AAC (FF F9)', new Uint8Array([0xff, 0xf9, 0x50, 0x80, 0, 0x1f, 0xfc]), '', 'aac'], ['MP3 frame FF E3', new Uint8Array([0xff, 0xe3, 0x18, 0xc4]), '', 'mp3'],
    ['M4A (ftyp)', cat(new Uint8Array([0, 0, 0, 0x20]), enc('ftypM4A '), new Uint8Array(20)), '', 'm4a'], ['WAV', G.wav(0.1), '', 'wav'],
    ['Ogg Vorbis', G.oggHeader(), '', 'ogg'], ['Ogg Opus', G.oggHeader({ opus: true }), '', 'opus'],
    ['WebM', cat(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]), new Uint8Array(20)), '', 'webm'],
    ['unknown bytes named Song.MP3', enc('just some bytes'), 'Song.MP3', 'mp3'], ['unknown bytes named x.opus', enc('just some bytes'), 'x.opus', 'opus'],
    ['unknown bytes named x.flac', enc('just some bytes'), 'x.flac', null], ['unknown bytes without a name', enc('just some bytes'), '', null],
    ['magic bytes win over the name', G.wav(0.1), 'song.mp3', 'wav'], ['FF E1 (no layer, not ADTS) uses the name', new Uint8Array([0xff, 0xe1, 0, 0]), 'a.m4a', 'm4a'],
  ];
  for (const [label, bytes, name, want] of A) t('sniffAudio: ' + label + ' → ' + want, sniffAudio(bytes, name) === want, sniffAudio(bytes, name));
  t('AUDIO_OK and AUDIO_TYPE (frozen)', eq(AUDIO_OK, ['mp3', 'm4a', 'aac']) && eq(AUDIO_TYPE, { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac' }) &&
    Object.isFrozen(AUDIO_OK) && Object.isFrozen(AUDIO_TYPE));
  // decoded in memory (no media element, so no request is left half-way)
  const duration = async (bytes) => {
    try { return (await new OfflineAudioContext(2, 44100, 44100).decodeAudioData(bytes.slice().buffer)).duration; } catch (e) { return -1; }
  };
  const d40 = await duration(G.silentMp3(40));
  t('gen.silentMp3(40) decodes as about 40 s in Chromium', d40 > 39 && d40 < 41, d40);
  const dA = await duration(G.adtsAac(431));
  t('gen.adtsAac(431) decodes as about 10 s in Chromium', dA > 9.5 && dA < 10.5, dA);
  return t.out;
}

async function textDefaultsGroup() {
  const t = T();
  const S = CORE.state;
  const html = await (await fetch('../engine/card.html')).text();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const found = {};
  for (const el of doc.querySelectorAll('[data-text]')) {
    let s = '';
    for (const n of el.childNodes) s += n.nodeName === 'BR' ? '\n' : n.textContent.replace(/\s+/g, ' ');
    found[el.getAttribute('data-text')] = s.split('\n').map((l) => l.trim()).join('\n');
  }
  t('TEXT_KEYS are exactly the data-text keys of engine/card.html', eq(Object.keys(found).sort(), [...S.TEXT_KEYS].sort()), { html: Object.keys(found), js: S.TEXT_KEYS });
  const diff = S.TEXT_KEYS.filter((k) => found[k] !== S.TEXT_DEFAULTS[k]);
  t('TEXT_DEFAULTS equal the default strings of engine/card.html (whitespace collapsed, <br> as \\n)', diff.length === 0, diff.map((k) => [k, found[k], S.TEXT_DEFAULTS[k]]));
  t('engine/card.html has exactly one @meta block', (html.match(/<!-- @meta/g) || []).length === 1 && (html.match(/<!-- \/@meta -->/g) || []).length === 1);
  t('FAMILY_TEXTS: "our daughter" for the bride, "our son" for the groom', /our daughter,/.test(S.FAMILY_TEXTS.bride.inviteLead) &&
    /our son,/.test(S.FAMILY_TEXTS.groom.inviteLead) && S.FAMILY_TEXTS.groom.heroEyebrow === 'Join us for the wedding of' &&
    S.FAMILY_TEXTS.bride.inviteNote === 'Your presence and blessings will make the celebration complete.');
  return t.out;
}

function casesGroup({ casesText, registry }) {
  const t = T();
  const { validateConfig, STEPS } = CORE.state;
  const cases = JSON.parse(casesText);                 // parsed here so "__proto__" keys stay own keys
  const get = (o, p) => p.split('.').reduce((x, k) => (x !== null && typeof x === 'object' && Object.prototype.hasOwnProperty.call(x, k) ? x[k] : undefined), o);
  const failures = [];
  for (const c of cases) {
    const r = validateConfig(c.config, { registry, mode: 'site' });
    let why = '';
    if (r.ok !== c.valid) why = 'ok=' + r.ok + ' ' + JSON.stringify(r.errors.slice(0, 2));
    else if (!c.valid && r.errors[0].field !== c.field) why = 'first error field ' + r.errors[0].field + ', expected ' + c.field;
    if (!c.valid && !(r.errors[0].message && STEPS.includes(r.errors[0].step))) why += ' (no message or step)';
    for (const [p, v] of Object.entries(c.expect || {})) if (!eq(get(r.config, p), v)) why += ' expect ' + p + ' got ' + JSON.stringify(get(r.config, p));
    for (const p of c.absent || []) if (get(r.config, p) !== undefined) why += ' ' + p + ' should be dropped';
    if (why) failures.push(c.name + ': ' + why);
  }
  t('cases.json has at least 40 cases (' + cases.length + ')', cases.length >= 40);
  t('cases.json: every case is a full config with name/valid (and field when invalid)',
    cases.every((c) => typeof c.name === 'string' && typeof c.valid === 'boolean' && c.config && typeof c.config === 'object' && (c.valid || typeof c.field === 'string')));
  t('cases.json: names are unique', new Set(cases.map((c) => c.name)).size === cases.length);
  t('cases.json: validateConfig gives the expected result for all ' + cases.length + ' cases', failures.length === 0, failures.slice(0, 12).join(' | '));
  return t.out;
}

function validateExtraGroup({ registry }) {
  const t = T();
  const S = CORE.state;
  const o = location.origin;
  const base = { couple: { first: { name: 'A' }, second: { name: 'B' } }, date: '2026-12-09', whatsappMessage: '{link}' };
  const preview = { ...base, photos: { p1: { s: 'blob:' + o + '/1', l: 'blob:' + o + '/1', w: 10, h: 20 } }, heroPhotos: ['p1'], music: 'blob:' + o + '/m' };
  const pv = S.validateConfig(preview, { registry, mode: 'preview' });
  const st = S.validateConfig(preview, { registry, mode: 'site' });
  t('preview mode accepts blob: media; site mode refuses them', pv.ok && !st.ok && eq(st.errors.map((e) => e.field), ['photos.p1', 'music']), { pv: pv.errors, st: st.errors });
  const withPetals = (p) => S.validateConfig({ ...base, petals: p }, { registry });
  t('petals: up to 8 pairs of #rrggbb', withPetals([['#ffffff', '#000000']]).ok && withPetals(Array(8).fill(['#ffffff', '#000000'])).ok);
  t('petals: 9 pairs, a short hex, one colour, text or a number → error on "petals" (design step)',
    [Array(9).fill(['#ffffff', '#000000']), [['#fff', '#000000']], [['#ffffff']], 'pink', [['#ffffff', 5]]].every((p) => {
      const r = withPetals(p);
      return !r.ok && r.errors[0].field === 'petals' && r.errors[0].step === 'design';
    }));
  t('petals: missing → the design\'s petals from the registry', eq(S.validateConfig(base, { registry }).config.petals, tpl(registry).petals));
  const n = S.validateConfig(null, { registry });
  t('a config that is not an object → error on field ""', !n.ok && n.errors[0].field === '' && typeof n.errors[0].message === 'string');
  t('the cleaned config has every §4 key, in §4 order', eq(Object.keys(S.validateConfig(base, { registry }).config),
    ['side', 'template', 'couple', 'invocation', 'shubh', 'date', 'timeText', 'city', 'timeZone', 'utcOffset', 'venue', 'events', 'rsvp', 'phoneCode',
      'guestLabel', 'whatsappMessage', 'photos', 'heroPhotos', 'invitePhoto', 'quotePhoto', 'closingPhoto', 'widePhotos', 'gallery', 'films', 'music',
      'musicStart', 'effects', 'petals', 'texts']));
  const many = S.validateConfig({ side: 'x', template: 'nope', couple: {}, date: 'x', whatsappMessage: '', music: 'x', texts: { quote: 5 } }, { registry });
  t('several errors come in §4 order, each with a message and a step', eq(many.errors.map((e) => e.field),
    ['side', 'template', 'couple.first.name', 'couple.second.name', 'date', 'whatsappMessage', 'music', 'texts.quote']) &&
    many.errors.every((e) => e.message && S.STEPS.includes(e.step)), many.errors.map((e) => e.field));
  t('error messages are plain language', many.errors[2].message === 'Please type the first name on the card.' &&
    many.errors[4].message === 'Please choose the wedding date again — it must be a real date between 2020 and 2100.', many.errors.map((e) => e.message));
  const steps = [['side', 'couple'], ['couple.first.name', 'couple'], ['invocation', 'couple'], ['date', 'wedding'], ['timeText', 'wedding'], ['city', 'wedding'],
    ['timeZone', 'wedding'], ['utcOffset', 'wedding'], ['venue.mapUrl', 'wedding'], ['rsvp.whatsapp', 'wedding'], ['phoneCode', 'wedding'],
    ['events.2.venue', 'events'], ['photos', 'photos'], ['photos.p3', 'photos'], ['heroPhotos', 'photos'], ['invitePhoto', 'photos'],
    ['quotePhoto', 'photos'], ['closingPhoto', 'photos'], ['widePhotos', 'photos'], ['gallery.1.photos', 'photos'], ['music', 'music'],
    ['musicStart', 'music'], ['template', 'design'], ['effects.petals', 'design'], ['petals', 'design'], ['texts.quote', 'design'], ['shubh', 'design'],
    ['whatsappMessage', 'share'], ['guestLabel', 'share'], ['bride.father', 'couple'], ['sender', 'couple'], ['wedding.date', 'wedding'],
    ['albums.0.title', 'photos'], ['cover', 'photos'], ['blessing', 'design'], ['message.signedBy', 'share'], ['siteUrl', 'share'], ['nonsense', 'couple'], ['', 'couple']];
  const wrong = steps.filter(([f, s]) => S.stepForField(f) !== s);
  t('stepForField follows SPEC §4.2 (config and state paths)', wrong.length === 0, wrong);
  t('STEPS', eq(S.STEPS, ['couple', 'wedding', 'events', 'photos', 'music', 'design', 'share']));
  t('constants are frozen', [S.STEPS, S.TIME_ZONES, S.PHONE_CODES, S.EVENT_PRESETS, S.ICONS, S.LIMITS, S.TEXT_KEYS, S.TEXT_DEFAULTS, S.FAMILY_TEXTS,
    S.BLESSINGS, S.COVER_LINES, S.FIELD_STEPS, S.MAP_HOSTS].every(Object.isFrozen) && Object.isFrozen(S.TIME_ZONES[0]) && Object.isFrozen(S.EVENT_PRESETS.haldi));
  t('TIME_ZONES and PHONE_CODES as SPEC §5.6', S.TIME_ZONES.length === 7 && eq(S.TIME_ZONES[0], ['Asia/Kolkata', '+05:30', 'India', '91']) &&
    eq(S.TIME_ZONES[6], ['Asia/Singapore', '+08:00', 'Singapore / Malaysia', '65']) && S.PHONE_CODES.length === 14 &&
    eq(S.PHONE_CODES.find((r) => r[0] === '60'), ['60', 'Malaysia', null]) && eq(S.PHONE_CODES.find((r) => r[0] === '968'), ['968', 'Oman', 8]));
  t('BLESSINGS and COVER_LINES as SPEC §5.8', S.BLESSINGS.length === 6 && S.BLESSINGS[0].value === '॥ श्री गणेशाय नमः ॥' &&
    S.BLESSINGS[2].meaning === 'Bismillah — in the name of God (Muslim)' && S.BLESSINGS[4].value === '' && S.BLESSINGS[5].value === null &&
    S.COVER_LINES[0].value === '॥ शुभ विवाह ॥' && S.COVER_LINES[0].meaning === 'Shubh Vivah — “auspicious wedding”');
  t('EVENT_PRESETS and ICONS as SPEC §4/§5.8', S.EVENT_PRESETS.engagement.note === 'Ring ceremony' && S.EVENT_PRESETS.other.name === '' &&
    S.EVENT_PRESETS.other.icon === 'lotus' && Object.keys(S.EVENT_PRESETS).length === 7 && S.ICONS.length === 8 && S.ICONS.includes('carnival'));
  t('LIMITS', S.LIMITS.musicBytes === 15 * 1024 * 1024 && S.LIMITS.photos === 60 && S.LIMITS.events === 12 && S.LIMITS.cardJsonBytes === 300 * 1024 && S.LIMITS.ogBytes === 250 * 1024);
  return t.out;
}

function normalizeGroup({ registry }) {
  const t = T();
  const S = CORE.state;
  const shape = (s) => {
    const p = [];
    const need = (cond, what) => { if (!cond) p.push(what); };
    const str = (v) => typeof v === 'string';
    need(s.app === 'wedding-card-maker' && s.version === 1, 'app/version');
    need(Number.isInteger(s.seq) && s.seq >= 1 && s.seq <= 10000, 'seq');
    need(['bride', 'groom', 'couple'].includes(s.sender) && ['bride-first', 'groom-first'].includes(s.order), 'sender/order');
    for (const who of ['bride', 'groom']) need(['name', 'father', 'mother', 'parentsLine', 'photo'].every((k) => str(s[who][k])), who);
    need(str(s.invocation) && str(s.blessing), 'lines');
    need(['date', 'time', 'timeText', 'city', 'timeZone'].every((k) => str(s.wedding[k])), 'wedding');
    need(['name', 'address', 'mapUrl'].every((k) => str(s.venue[k])), 'venue');
    need(/^[0-9]{0,20}$/.test(s.rsvp.whatsapp) && /^[0-9]{1,4}$/.test(s.rsvp.code), 'rsvp');
    need(Array.isArray(s.events) && s.events.length <= 12 && s.events.every((e) => /^e[0-9]{1,4}$/.test(e.id) && typeof e.linked === 'boolean' &&
      S.ICONS.includes(e.icon) && ['', 'venue', 'home', 'other'].includes(e.where)), 'events');
    need(Array.isArray(s.photos) && s.photos.length <= 60 && s.photos.every((x) => /^p[0-9]{1,4}$/.test(x.id) && Number.isInteger(x.w) && Number.isInteger(x.h) &&
      x.w >= 1 && x.h >= 1 && (x.focus === null || (Array.isArray(x.focus) && x.focus.length === 2))), 'photos');
    need(Array.isArray(s.cover) && s.cover.length <= 6, 'cover');
    need(str(s.invitePhoto) && str(s.quotePhoto.tall) && str(s.quotePhoto.wide) && str(s.closingPhoto.tall) && str(s.closingPhoto.wide), 'photo roles');
    need(Array.isArray(s.albums) && s.albums.length <= 6 && s.albums.every((a) => /^a[0-9]{1,4}$/.test(a.id) && ['grid', 'coverflow', 'ribbon'].includes(a.layout)), 'albums');
    need(s.music === null || (/^m[0-9]{1,4}$/.test(s.music.id) && ['mp3', 'm4a', 'aac'].includes(s.music.ext) &&
      s.music.type === { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac' }[s.music.ext]), 'music');
    need(['petals', 'toran', 'sparkles'].every((k) => typeof s.effects[k] === 'boolean'), 'effects');
    need(Object.getPrototypeOf(s.texts) === Object.prototype && Object.keys(s.texts).every((k) => S.TEXT_KEYS.includes(k) && str(s.texts[k])), 'texts');
    need(str(s.message.text) && str(s.message.basedOn) && str(s.message.signedBy) && str(s.siteUrl), 'message/siteUrl');
    const ids = [...s.events, ...s.photos, ...s.albums].map((x) => x.id).concat(s.music ? [s.music.id] : []);
    need(new Set(ids).size === ids.length, 'unique ids');
    need(ids.every((id) => +id.slice(1) < s.seq), 'seq above every id');
    const pids = new Set(s.photos.map((x) => x.id));
    need([s.bride.photo, s.groom.photo, s.invitePhoto, s.quotePhoto.tall, s.quotePhoto.wide, s.closingPhoto.tall, s.closingPhoto.wide, ...s.cover]
      .every((id) => id === '' || pids.has(id)), 'photo references');
    const aids = new Set(s.albums.map((a) => a.id));
    need(s.photos.every((x) => x.album === '' || aids.has(x.album)), 'album references');
    need(eq(s, JSON.parse(JSON.stringify(s))), 'plain JSON');
    return p;
  };

  const hostile = '{"__proto__":{"polluted":"yes"},"constructor":{"prototype":{"polluted2":"yes"}},"app":"wedding-card-maker","version":1,"seq":7,' +
    '"bride":{"__proto__":{"name":"Evil"},"name":"Aditi","father":"<b>Rajesh</b>"},"groom":{"name":"Vikas","constructor":"x"},' +
    '"texts":{"__proto__":"x","constructor":"y","quote":"Q","hasOwnProperty":"z","toString":"w"},' +
    '"wedding":{"__proto__":{"date":"2026-12-09"}},"photos":[{"id":"p1","w":10,"h":10,"album":"__proto__"}],' +
    '"albums":[{"id":"a2","title":"x","__proto__":{"layout":"ribbon"}}],"effects":{"__proto__":{"petals":false}}}';
  const r1 = S.normalizeState(JSON.parse(hostile), { registry });
  const s1 = r1.state;
  t('hostile card.json: "__proto__"/"constructor" keys pollute nothing', ({}).polluted === undefined && ({}).polluted2 === undefined &&
    Object.getPrototypeOf(s1) === Object.prototype && s1.polluted === undefined && Object.prototype.polluted === undefined);
  t('hostile card.json: values hidden under "__proto__" are ignored', s1.bride.name === 'Aditi' && s1.wedding.date === '' && s1.albums[0].layout === 'grid' &&
    s1.effects.petals === true && s1.photos[0].album === '');
  t('hostile card.json: texts keep only real wording keys', eq(s1.texts, { quote: 'Q' }), s1.texts);
  t('hostile card.json: markup is kept as plain text', s1.bride.father === '<b>Rajesh</b>');
  t('hostile card.json: the result is a well-formed state', shape(s1).length === 0, shape(s1));

  const big = (v) => new Array(1000000).fill(v);
  const raw2 = { app: 'wedding-card-maker', photos: big({ id: 'p1', w: 10, h: 10 }), events: big({ id: 'e1', name: 'x' }), cover: big('p1'),
    albums: big({ id: 'a1' }), texts: {} };
  const t0 = performance.now();
  const r2 = S.normalizeState(raw2, { registry });
  const ms = performance.now() - t0;
  t('million-item arrays are cut before looping (' + ms.toFixed(1) + ' ms)', ms < 500 && r2.state.photos.length === 1 && r2.state.events.length === 12 &&
    r2.state.cover.length === 1 && r2.state.albums.length === 1 && shape(r2.state).length === 0, { ms, p: r2.state.photos.length, e: r2.state.events.length, shape: shape(r2.state) });

  const wrong = { app: 'wedding-card-maker', seq: 'x', template: 42, sender: 'mother', order: 5, bride: 'Aditi', groom: 7, invocation: 5, blessing: null,
    wedding: [], venue: null, rsvp: 'x', events: {}, photos: 'abc', albums: 5, cover: 'p1', invitePhoto: {}, quotePhoto: 'p1', closingPhoto: [],
    music: 'song', effects: [], texts: 'x', message: 3, siteUrl: 12 };
  const r3 = S.normalizeState(wrong, { registry });
  const fresh = S.newState(registry);
  t('wrong types everywhere → defaults, never throws', shape(r3.state).length === 0 && r3.state.invocation === fresh.invocation && r3.state.blessing === fresh.blessing &&
    eq(r3.state.events, fresh.events) && eq(r3.state.albums, fresh.albums) && r3.state.sender === 'bride' && r3.state.template === 'royal', shape(r3.state));

  const raw4 = {
    app: 'wedding-card-maker', seq: 2,
    albums: [{ id: 'a1', title: 'A' }, { id: 'a1', title: 'dup' }, { id: 'album', title: 'bad' }],
    photos: [{ id: 'p1', w: 100, h: 200, album: 'a1' }, { id: 'p1', w: 1, h: 1 }, { id: '<img src=x>', w: 1, h: 1 }, { id: 'p12345', w: 1, h: 1 },
      { id: 'P2', w: 1, h: 1 }, { id: 'p3', w: 0, h: 5 }, { id: 'p4', w: '100', h: 100 }, { id: 'p5', w: 1.6, h: 2.4, focus: [150, -3], sig: '<x>' }],
    events: [{ id: 'e9', name: 'A' }, { id: 'e9', name: 'B' }, { id: 'x', name: 'C' }, { name: 'D' }],
    cover: ['p1', 'p1', 'p99', '<img>', 'p5'], invitePhoto: 'p404', quotePhoto: { tall: 'p1', wide: 'nope' }, bride: { photo: 'p5' }, groom: { photo: 'p3' },
    music: { id: 'm1', ext: 'mp3', type: 'audio/mpeg', name: 'x', size: 10 },
  };
  const s4 = S.normalizeState(raw4, { registry }).state;
  t('bad ids: bad/duplicate albums and photos dropped, sizes rounded, focus clamped', eq(s4.albums.map((a) => a.id), ['a1']) &&
    eq(s4.photos.map((p) => [p.id, p.w, p.h, p.album, p.focus, p.sig]), [['p1', 100, 200, 'a1', null, ''], ['p5', 2, 2, '', [100, 0], '']]), s4.photos);
  t('bad ids: functions with bad or repeated ids get new ids above every used id', eq(s4.events.map((e) => [e.id, e.name]), [['e9', 'A'], ['e10', 'B'], ['e11', 'C'], ['e12', 'D']]) &&
    s4.seq === 13, { events: s4.events.map((e) => e.id), seq: s4.seq });
  t('bad ids: references to unknown photos are dropped', eq(s4.cover, ['p1', 'p5']) && s4.invitePhoto === '' && eq(s4.quotePhoto, { tall: 'p1', wide: '' }) &&
    s4.bride.photo === 'p5' && s4.groom.photo === '' && shape(s4).length === 0, shape(s4));

  const songOf = (music) => S.normalizeState({ app: 'wedding-card-maker', music }, { registry }).state.music;
  const html = songOf({ id: 'm3', ext: 'MP3', type: '<img src=x onerror=alert(1)>', name: '<b>song</b>.mp3', size: 1000, duration: 'x', start: 900 });
  t('html in music.type is replaced by the canonical type', eq(html, { id: 'm3', name: '<b>song</b>.mp3', ext: 'mp3', type: 'audio/mpeg', size: 1000, duration: null, start: 600 }), html);
  t('a song with a bad type, id, size or shape is dropped', songOf({ id: 'm3', ext: 'ogg', type: 'audio/ogg' }) === null && songOf({ id: 'x', ext: 'mp3' }) === null &&
    songOf({ id: 'm3', ext: 'mp3', size: 16 * 1024 * 1024 }) === null && songOf('song.mp3') === null && songOf([1]) === null);
  t('m4a and aac songs get their canonical types', songOf({ id: 'm3', ext: 'm4a', type: 'audio/x-m4a' }).type === 'audio/mp4' && songOf({ id: 'm3', ext: 'aac' }).type === 'audio/aac');

  for (const v of [null, undefined, 'x', 42, [], true]) {
    const r = S.normalizeState(v, { registry });
    t('not an object (' + JSON.stringify(v === undefined ? 'undefined' : v) + ') → a fresh card and a problem note', eq(r.state, S.newState(registry)) && r.problems.length > 0);
  }
  const evil = { app: 'wedding-card-maker' };
  Object.defineProperty(evil, 'bride', { enumerable: true, get() { throw new Error('boom'); } });
  const trap = new Proxy({}, { get() { throw new Error('trap'); }, has() { throw new Error('trap'); }, getOwnPropertyDescriptor() { throw new Error('trap'); }, ownKeys() { throw new Error('trap'); } });
  let threw = false;
  let r5;
  let r6;
  try { r5 = S.normalizeState(evil, { registry }); r6 = S.normalizeState(trap, { registry }); } catch (e) { threw = true; }
  t('throwing getters and proxies never make normalizeState throw', !threw && shape(r5.state).length === 0 && shape(r6.state).length === 0 && r5.problems.length > 0);
  t('an unknown design becomes the registry default', S.normalizeState({ template: 'no-such' }, { registry }).state.template === 'royal');
  t('a missing registry still works (built-in default design)', S.normalizeState({ template: 'royal' }, {}).state.template === 'royal' && S.newState(undefined).template === 'royal');

  const rich = S.newState(registry);
  Object.assign(rich.bride, { name: 'Aditi', father: 'Rajesh', mother: 'Sunita', photo: 'p4' });
  rich.photos = [{ id: 'p4', w: 1067, h: 1600, album: 'a2', focus: [50, 30], sig: '123-456' }];
  rich.music = { id: 'm5', name: 'song.mp3', ext: 'mp3', type: 'audio/mpeg', size: 5000, duration: 40.5, start: 12 };
  rich.texts = { quote: 'Two hearts\nOne journey' };
  rich.seq = 6;
  t('normalizeState keeps a good state unchanged (fresh and rich)', eq(S.normalizeState(S.newState(registry), { registry }).state, S.newState(registry)) &&
    eq(S.normalizeState(rich, { registry }).state, rich), S.normalizeState(rich, { registry }).problems);
  const once = S.normalizeState(raw4, { registry }).state;
  t('normalizeState is idempotent', eq(S.normalizeState(once, { registry }).state, once));

  const two = S.normalizeState({ events: [{ id: 'e1', name: 'Wedding', linked: true }, { id: 'e2', name: 'Again', linked: true }] }, { registry }).state;
  t('only the first linked function stays linked', two.events[0].linked === true && two.events[1].linked === false);
  const misc = S.normalizeState({
    siteUrl: 'http://insecure.example.com/', rsvp: { whatsapp: '+91 98765-43210', code: 'abc' },
    wedding: { date: '2026-02-30', time: '7:30', timeZone: 'Mars/Base', timeText: ' 8 PM onwards ' },
    venue: { mapUrl: 'javascript:alert(1)' }, events: [{ id: 'e1', name: 'X', mapUrl: 'https://example.com/not-a-map', where: 'garden', icon: 'party' }],
    invocation: '', message: { text: 'x'.repeat(2500), signedBy: 's'.repeat(100) },
    bride: { name: 'N'.repeat(45), father: 'F'.repeat(70) }, albums: [{ id: 'a1', title: 'T'.repeat(50), layout: 'masonry' }],
  }, { registry }).state;
  t('formats enforced: siteUrl https only, phone digits, dates, times, zones, links, enums',
    misc.siteUrl === '' && misc.rsvp.whatsapp === '919876543210' && misc.rsvp.code === '91' && misc.wedding.date === '' && misc.wedding.time === '' &&
    misc.wedding.timeZone === 'Asia/Kolkata' && misc.wedding.timeText === '8 PM onwards' && misc.venue.mapUrl === '' &&
    misc.events[0].mapUrl === 'https://example.com/not-a-map' && misc.events[0].where === '' && misc.events[0].icon === 'lotus' && misc.invocation === '', misc);
  t('state-only limits are clamped; config limits are kept for validateState to report',
    misc.message.text.length === 2000 && misc.message.signedBy.length === 80 && misc.bride.father.length === 55 && misc.albums[0].title.length === 40 &&
    misc.albums[0].layout === 'grid' && misc.bride.name.length === 45);
  t('siteUrl with https is kept', S.normalizeState({ siteUrl: 'https://cards.example.com/aditi-vikas/' }, { registry }).state.siteUrl === 'https://cards.example.com/aditi-vikas/');
  t('more than 60 photos, 12 functions, 6 albums are cut', S.normalizeState({
    photos: Array.from({ length: 70 }, (_, i) => ({ id: 'p' + (i + 1), w: 10, h: 10 })),
    events: Array.from({ length: 20 }, (_, i) => ({ id: 'e' + (100 + i), name: 'F' })),
    albums: Array.from({ length: 9 }, (_, i) => ({ id: 'a' + (200 + i) })),
  }, { registry }).state.photos.length === 60);
  return t.out;
}


function engineConfigGroup({ registry }) {
  const t = T();
  const S = CORE.state;
  const s = richState(S, registry);
  const c = S.toEngineConfig(s, { registry, mode: 'site' });
  const search = 'https://www.google.com/maps/search/?api=1&query=Chawla%20Greens%2C%20Mopka%20Road%2C%20Bilaspur';
  t('every §4 key, in §4 order', eq(Object.keys(c), ['side', 'template', 'couple', 'invocation', 'shubh', 'date', 'timeText', 'city', 'timeZone', 'utcOffset',
    'venue', 'events', 'rsvp', 'phoneCode', 'guestLabel', 'whatsappMessage', 'photos', 'heroPhotos', 'invitePhoto', 'quotePhoto', 'closingPhoto', 'widePhotos',
    'gallery', 'films', 'music', 'musicStart', 'effects', 'petals', 'texts']), Object.keys(c));
  t('couple by order, roles, parents composed with titles', eq(c.couple, {
    first: { name: 'Aditi', role: 'The Bride', parents: 'Daughter of Mr. Rajesh Sharma & Mrs. Sunita Sharma', photo: 'p10' },
    second: { name: 'Vikas', role: 'The Groom', parents: 'Son of Late Anil Verma & Smt. Meena Verma', photo: 'p11' },
  }), c.couple);
  t('date with time and offset; venue search link when no map link is typed', c.date === '2026-12-09T19:30:00+05:30' && c.timeText === '' &&
    eq(c.venue, { name: 'Chawla Greens', address: 'Mopka Road, Bilaspur', mapUrl: search }) && c.timeZone === 'Asia/Kolkata' && c.utcOffset === '+05:30', c.venue);
  t('functions: sorted (undated Haldi before the wedding stays first), unnamed dropped, linked and where-modes', eq(c.events, [
    { icon: 'haldi', name: 'Haldi', note: 'Wear yellow', date: '', time: '10 AM onwards', venue: 'At Residence', mapUrl: '' },
    { icon: 'mehndi', name: 'Mehndi', note: '', date: '2026-12-07', time: '4 PM', venue: 'Sharma Niwas', mapUrl: 'https://maps.app.goo.gl/mehndi1' },
    { icon: 'sangeet', name: 'Sangeet', note: '', date: '2026-12-08', time: '', venue: '', mapUrl: '' },
    { icon: 'wedding', name: 'Wedding', note: '', date: '2026-12-09', time: '7:30 PM', venue: 'Chawla Greens, Mopka Road, Bilaspur', mapUrl: search },
    { icon: 'reception', name: 'Reception', note: '', date: '', time: '8 PM', venue: 'Chawla Greens, Mopka Road, Bilaspur', mapUrl: search },
  ]), c.events);
  t('sortedEvents keeps state objects and sorts by carried dates', eq(S.sortedEvents(s).map((e) => e.id), ['e30', 'e34', 'e31', 'e33', 'e1', 'e32']) && S.sortedEvents(s)[0] === s.events[0]);
  t('only shown photos (cover, frame, quote, portraits, albums); p14 left out', eq(Object.keys(c.photos), ['p10', 'p11', 'p12', 'p13', 'p15']) &&
    eq([...S.usedPhotoIds(s)].sort(), ['p10', 'p11', 'p12', 'p13', 'p15']), Object.keys(c.photos));
  t('site media paths; f only when focus is set', eq(c.photos.p11, { s: 'photos/p11-800.jpg', l: 'photos/p11-1600.jpg', w: 1067, h: 1600, f: [40, 20] }) &&
    eq(c.photos.p12, { s: 'photos/p12-800.jpg', l: 'photos/p12-1600.jpg', w: 1600, h: 1067 }));
  t('photo roles: hero (unknown id skipped), frame, quote falls back tall ← wide, closing empty', eq(c.heroPhotos, ['p13']) && c.invitePhoto === 'p13' &&
    eq(c.quotePhoto, { tall: 'p15', wide: 'p15' }) && c.closingPhoto === '' && eq(c.widePhotos, ['p12', 'p15']), [c.heroPhotos, c.quotePhoto, c.widePhotos]);
  t('gallery: albums with photos, in state order', eq(c.gallery, [{ title: 'Our Moments', layout: 'grid', note: '', photos: ['p12'] },
    { title: 'Trip', layout: 'coverflow', note: 'Goa', photos: ['p13'] }]), c.gallery);
  t('rsvp, phoneCode, guestLabel, films, music, effects, petals', eq(c.rsvp, { whatsapp: '919876543210' }) && c.phoneCode === '91' &&
    c.guestLabel === 'A special invitation for' && eq(c.films, []) && c.music === 'music/m40.mp3' && c.musicStart === 12 &&
    eq(c.effects, { petals: true, toran: true, sparkles: true }) && eq(c.petals, tpl(registry).petals));
  t('family-voice texts for the bride\'s side; typed wording wins; empty override = default', eq(c.texts, {
    heroEyebrow: 'Join us for the wedding of', inviteLead: S.FAMILY_TEXTS.bride.inviteLead, inviteNote: S.FAMILY_TEXTS.bride.inviteNote, quote: 'Our quote',
  }), c.texts);
  t('the message is messageText(state)', c.whatsappMessage === S.messageText(s));
  const v = S.validateConfig(c, { registry, mode: 'site' });
  t('the site config passes validateConfig unchanged', v.ok && eq(v.config, c), v.errors);

  const groom = structuredClone(s);
  groom.sender = 'groom';
  groom.order = 'groom-first';
  groom.texts = { heroEyebrow: 'Our own words' };
  const cg = S.toEngineConfig(groom, { registry, mode: 'site' });
  t('groom\'s side: groom first, "our son", typed heroEyebrow kept', cg.side === 'groom' && cg.couple.first.name === 'Vikas' && cg.couple.first.role === 'The Groom' &&
    cg.texts.inviteLead === S.FAMILY_TEXTS.groom.inviteLead && cg.texts.heroEyebrow === 'Our own words', cg.texts);
  const couple = structuredClone(s);
  couple.sender = 'couple';
  t('the couple: no family voice', eq(S.toEngineConfig(couple, { registry, mode: 'site' }).texts, { quote: 'Our quote' }));

  const calls = [];
  const preview = S.toEngineConfig(s, { registry, mode: 'preview', photoUrl: (id, size) => { calls.push(size); return 'blob:' + location.origin + '/' + id; }, musicUrl: (id) => 'blob:' + location.origin + '/' + id });
  t('preview: s = l = photoUrl(id, "s"); musicUrl as a function', preview.photos.p12.s === 'blob:' + location.origin + '/p12' && preview.photos.p12.l === preview.photos.p12.s &&
    calls.length === 5 && calls.every((x) => x === 's') && preview.music === 'blob:' + location.origin + '/m40', { calls, music: preview.music });
  t('preview config passes validateConfig in preview mode', S.validateConfig(preview, { registry, mode: 'preview' }).ok);
  const empty = S.newState(registry);
  empty.wedding.time = '18:00';
  empty.music = { id: 'm3', name: 'a.mp3', ext: 'mp3', type: 'audio/mpeg', size: 1, duration: null, start: 0 };
  const pe = S.toEngineConfig(empty, { registry, mode: 'preview', today: '2026-12-02', musicUrl: 'blob:x' });
  t('preview: empty names → Bride/Groom, empty date → today + 30 days, musicUrl as a string', pe.couple.first.name === 'Bride' && pe.couple.second.name === 'Groom' &&
    pe.date === '2027-01-01T18:00:00+05:30' && pe.music === 'blob:x' && pe.events[0].date === '2027-01-01', [pe.couple, pe.date, pe.events[0]]);
  const site = S.toEngineConfig(empty, { registry, mode: 'site' });
  t('site: empty names and date stay empty (validation reports them)', site.couple.first.name === '' && site.date === '' && site.music === 'music/m3.mp3');

  const fall = S.newState(registry);
  fall.photos = [{ id: 'p7', w: 1600, h: 1000, album: '', focus: null, sig: '' }, { id: 'p8', w: 1000, h: 1600, album: 'a2', focus: null, sig: '' }];
  fall.closingPhoto = { tall: 'p8', wide: '' };
  const cf = S.toEngineConfig(fall, { registry, mode: 'site' });
  t('empty cover → the first photo, which is then shown; closing wide ← tall', eq(cf.heroPhotos, ['p7']) && eq(Object.keys(cf.photos), ['p7', 'p8']) &&
    eq(cf.closingPhoto, { tall: 'p8', wide: 'p8' }), [cf.heroPhotos, Object.keys(cf.photos), cf.closingPhoto]);
  const dubai = structuredClone(s);
  dubai.wedding.timeZone = 'Asia/Dubai';
  const cd = S.toEngineConfig(dubai, { registry, mode: 'site' });
  t('time zone and offset come from TIME_ZONES', cd.date === '2026-12-09T19:30:00+04:00' && cd.timeZone === 'Asia/Dubai' && cd.utcOffset === '+04:00' &&
    S.validateConfig(cd, { registry }).ok);
  const h1 = S.configHash(c);
  const changed = structuredClone(s);
  changed.wedding.city = 'Raipur';
  t('configHash: 8 hex digits, stable, changes with the card', /^[0-9a-f]{8}$/.test(h1) && h1 === S.configHash(S.toEngineConfig(s, { registry, mode: 'site' })) &&
    h1 !== S.configHash(S.toEngineConfig(changed, { registry, mode: 'site' })));
  return t.out;
}

function messagesGroup({ registry }) {
  const t = T();
  const S = CORE.state;
  const s = richState(S, registry);
  const expected = ['🙏 Namaste {name} 🙏', '', 'With great joy, we invite you and your family to the wedding of our daughter', '',
    '✨ *Aditi* with *Vikas* ✨', '', '🗓️ *Wednesday, 9 December 2026 · 7:30 PM*', 'Celebrations begin on 7 December',
    '📍 *Chawla Greens, Mopka Road, Bilaspur*', '', '💌 Your invitation is here:', '{link}', '', 'Your presence and blessings will mean the world to us.', '',
    'With warm regards,', '*Mr. Rajesh Sharma & Mrs. Sunita Sharma*'].join('\n');
  t('defaultMessage, bride\'s side (exact text of SPEC §5.5)', S.defaultMessage(s) === expected, S.defaultMessage(s));
  const g = structuredClone(s);
  g.sender = 'groom';
  g.wedding.timeText = '8 PM onwards';
  const gm = S.defaultMessage(g);
  t('groom\'s side: "our son", groom first, timeText, the late father left out of the signature',
    gm.includes('to the wedding of our son\n\n✨ *Vikas* with *Aditi* ✨') && gm.includes('🗓️ *Wednesday, 9 December 2026 · 8 PM onwards*') &&
    gm.endsWith('With warm regards,\n*Smt. Meena Verma*'), gm);
  const c = structuredClone(s);
  c.sender = 'couple';
  c.order = 'groom-first';
  c.wedding = { date: '', time: '', timeText: '', city: '', timeZone: 'Asia/Kolkata' };
  c.venue = { name: '', address: '', mapUrl: '' };
  const cm = S.defaultMessage(c);
  t('the couple: "our wedding", display order, "&", no date or venue lines, names as signature', cm === ['🙏 Namaste {name} 🙏', '',
    'With great joy, we invite you and your family to our wedding', '', '✨ *Vikas* & *Aditi* ✨', '', '💌 Your invitation is here:', '{link}', '',
    'Your presence and blessings will mean the world to us.', '', 'With warm regards,', '*Vikas & Aditi*'].join('\n'), cm);
  const n = structuredClone(s);
  n.wedding.time = '';
  n.message.signedBy = 'The Sharma Family';
  n.events = n.events.filter((e) => e.linked);
  const nm = S.defaultMessage(n);
  t('no time → just the date; no earlier function → no "Celebrations begin"; signedBy wins', nm.includes('🗓️ *Wednesday, 9 December 2026*\n📍') &&
    !nm.includes('Celebrations') && nm.endsWith('*The Sharma Family*'), nm);
  const sig = (father, mother) => {
    const x = structuredClone(s);
    x.bride.father = father;
    x.bride.mother = mother;
    x.message.signedBy = '';
    return S.defaultMessage(x).split('\n').pop();
  };
  const sigs = [
    [['Shri Ram Lal', 'Shrimati Kamla Devi'], '*Shri Ram Lal & Shrimati Kamla Devi*'], [['Lt. Shri Ram Lal', 'Kamla Devi'], '*Mrs. Kamla Devi*'],
    [['Lt. Col. R. Singh', ''], '*Lt. Col. R. Singh*'], [['स्व. श्री राम', 'श्रीमती सीता'], '*श्रीमती सीता*'], [['स्वर्गीय राम', ''], '*Aditi & Vikas*'],
    [['Swargiya Ram', 'Sw. Sita'], '*Aditi & Vikas*'], [['Latesh Kumar', 'late Sita'], '*Mr. Latesh Kumar*'], [['Dr.Ram', 'Sita'], '*Dr.Ram & Mrs. Sita*'],
    [['', ''], '*Aditi & Vikas*'],
  ];
  const badSig = sigs.filter(([[f, m], want]) => sig(f, m) !== want);
  t('signature: living parents with titles (Late/Lt./Sw./Swargiya/स्व/स्वर्गीय left out; "Lt. Col." is a rank)', badSig.length === 0, badSig.map(([[f, m]]) => [f, m, sig(f, m)]));
  const p = (person, who) => S.parentsText(person, who);
  t('parentsText: titles not doubled, missing parent left out, own line wins', p({ father: 'Shri Ram', mother: 'Smt. Sita' }, 'bride') === 'Daughter of Shri Ram & Smt. Sita' &&
    p({ father: '', mother: 'Sita' }, 'groom') === 'Son of Mrs. Sita' && p({ father: 'Mr Ram' }, 'bride') === 'Daughter of Mr Ram' &&
    p({ father: '', mother: '' }, 'bride') === '' && p({ father: 'Ram', parentsLine: 'Grand-daughter of Shri Hari' }, 'bride') === 'Grand-daughter of Shri Hari' &&
    p({ father: 'Mrinal Sen' }, 'groom') === 'Son of Mr. Mrinal Sen', [p({ father: 'Mrinal Sen' }, 'groom')]);
  const m = structuredClone(s);
  m.message.text = '  Come to our wedding!  ';
  t('messageText: typed text without {link} gets "\\n\\n{link}"', S.messageText(m) === 'Come to our wedding!\n\n{link}');
  m.message.text = 'Hi {name}, see {link}';
  t('messageText: typed text with {link} is used as is', S.messageText(m) === 'Hi {name}, see {link}');
  m.message.text = ' \n ';
  t('messageText: only spaces → the default message', S.messageText(m) === S.defaultMessage(m));
  t('fillMessage: no guest name → "🙏 Namaste 🙏"', S.fillMessage('🙏 Namaste {name} 🙏\n{link}', '', 'https://x.example/c/') === '🙏 Namaste 🙏\nhttps://x.example/c/');
  t('fillMessage: guest name and link; "$&" in a link stays literal', S.fillMessage('Namaste {name}\n{link}', 'Sharma Family', 'https://x.example/?a=$&b') ===
    'Namaste Sharma Family\nhttps://x.example/?a=$&b');
  t('fillMessage: a missing {link} is appended', S.fillMessage('Hello {name}  ', 'Ravi', 'L') === 'Hello Ravi\n\nL');
  return t.out;
}

function phoneGroup() {
  const t = T();
  const { normalizePhone } = CORE.state;
  const sp = String.fromCodePoint;
  const rows = [
    ['98765 43210', '91', true, '919876543210'], ['098765-43210', '91', true, '919876543210'], ['+91 98765 43210', '91', true, '919876543210'],
    ['0091 (98765) 43210', '91', true, '919876543210'], ['919876543210', '91', true, '919876543210'], ['+44 7700 900123', '91', true, '447700900123'],
    ['050 123 4567', '971', true, '971501234567'], ['9123.4567', '968', true, '96891234567'], ['012-345 6789', '60', true, '60123456789'],
    ['81234567', '65', true, '6581234567'], ['7700 900123', '44', true, '447700900123'], ['9876543210', '999', true, '9999876543210'],
    [sp(0xa0) + '98765' + sp(0x202f) + '43210 ', '91', true, '919876543210'],
    ['98765 4321', '91', false, ''], ['12345', '91', false, ''], ['98765abc10', '91', false, ''], ['+', '91', false, ''], ['', '91', false, ''],
    ['+1234567890123456', '91', false, ''], ['+1234567', '91', false, ''], ['9876543210', '', false, ''], ['9876543210', 'x1', false, ''],
    ['++919876543210', '91', false, ''], ['९८७६५४३२१०', '91', false, ''],
  ];
  const bad = rows.filter(([input, code, ok, digits]) => { const r = normalizePhone(input, code); return r.ok !== ok || r.digits !== digits; });
  t('normalizePhone follows SPEC §5.6 (' + rows.length + ' numbers)', bad.length === 0, bad.map(([i, c]) => [i, c, normalizePhone(i, c)]));
  t('message for India', normalizePhone('123', '91').message === 'Please check the number — 10 digits, like 98765 43210, or type it with + and the country code.');
  t('message uses the national length (UAE 9, Oman 8)', normalizePhone('1', '971').message === 'Please check the number — 9 digits, like 98765 4321, or type it with + and the country code.' &&
    normalizePhone('1', '968').message === 'Please check the number — 8 digits, like 9876 5432, or type it with + and the country code.');
  t('message without a known national length', normalizePhone('+1', '60').message === 'Please check the number — type it with + and the country code.');
  t('a good number has an empty message', normalizePhone('98765 43210', '91').message === '');
  return t.out;
}

function mapsGroup() {
  const t = T();
  const { mapLinkFrom, isMapUrl, mapSearchUrl } = CORE.state;
  const share = 'Chawla Greens\nMopka Road, Bilaspur, Chhattisgarh 495001\nhttps://maps.app.goo.gl/AbC123xyz';
  t('mapLinkFrom: Maps share text → link + name/address lines', eq(mapLinkFrom(share), { url: 'https://maps.app.goo.gl/AbC123xyz', rest: 'Chawla Greens\nMopka Road, Bilaspur, Chhattisgarh 495001' }), mapLinkFrom(share));
  t('mapLinkFrom: trailing .,;:)] trimmed', mapLinkFrom('Venue (https://maps.app.goo.gl/x1).').url === 'https://maps.app.goo.gl/x1' &&
    mapLinkFrom('see https://goo.gl/maps/abc, thanks').url === 'https://goo.gl/maps/abc' && mapLinkFrom('[https://maps.apple.com/?q=x];').url === 'https://maps.apple.com/?q=x');
  const bare = ['maps.app.goo.gl/AbC', 'goo.gl/maps/xyz', 'maps.google.co.in/maps?q=x', 'google.com/maps/place/X', 'www.google.co.in/maps/dir/a', 'maps.apple.com/?q=Hall'];
  t('mapLinkFrom: bare map links get https://', bare.every((b) => mapLinkFrom('Hall ' + b).url === 'https://' + b), bare.map((b) => mapLinkFrom('Hall ' + b).url));
  t('mapLinkFrom: the first URL wins', mapLinkFrom('a https://maps.app.goo.gl/one b https://maps.app.goo.gl/two').url === 'https://maps.app.goo.gl/one');
  t('mapLinkFrom: no link → url "" and the tidy text as rest', eq(mapLinkFrom('  Chawla Greens,  Bilaspur  '), { url: '', rest: 'Chawla Greens, Bilaspur' }) &&
    eq(mapLinkFrom(''), { url: '', rest: '' }) && eq(mapLinkFrom(null), { url: '', rest: '' }));
  t('mapLinkFrom returns any http link; isMapUrl decides', mapLinkFrom('https://example.com/x').url === 'https://example.com/x' && !isMapUrl('https://example.com/x'));
  t('isMapUrl cleans first; empty or not text → false', isMapUrl('  https://maps.app.goo.gl/x  ') && !isMapUrl('') && !isMapUrl(null) && !isMapUrl(5));
  const q = mapSearchUrl("St. Mary's Hall", 'Mopka Road, Bilaspur');
  t('mapSearchUrl: Google Maps search, apostrophe encoded, a valid map link', q === 'https://www.google.com/maps/search/?api=1&query=St.%20Mary%27s%20Hall%2C%20Mopka%20Road%2C%20Bilaspur' && isMapUrl(q), q);
  t('mapSearchUrl: name only', mapSearchUrl('Chawla Greens', '') === 'https://www.google.com/maps/search/?api=1&query=Chawla%20Greens');
  t('mapSearchUrl: too long → name alone; still too long or nothing → ""', mapSearchUrl('Hall', 'x'.repeat(600)) === 'https://www.google.com/maps/search/?api=1&query=Hall' &&
    mapSearchUrl('y'.repeat(600), '') === '' && mapSearchUrl('', '') === '');
  t('mapSearchUrl: a Devanagari venue is still a valid link', isMapUrl(mapSearchUrl('चावला ग्रीन्स', 'बिलासपुर')));
  return t.out;
}

function helpersGroup({ registry }) {
  const t = T();
  const S = CORE.state;
  t('formatDateLong', S.formatDateLong('2026-12-09') === 'Wednesday, 9 December 2026' && S.formatDateLong('2028-02-29') === 'Tuesday, 29 February 2028' &&
    S.formatDateLong('2100-12-31') === 'Friday, 31 December 2100' && S.formatDateLong('2026-02-30') === '' && S.formatDateLong('') === '' && S.formatDateLong(null) === '');
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const mismatch = [];
  for (let i = 0; i < 400; i++) {
    const d = new Date(Date.UTC(2020, 0, 1) + Math.floor(Math.random() * 29585) * 86400000);
    const iso = d.toISOString().slice(0, 10);
    const parts = Object.fromEntries(fmt.formatToParts(d).map((x) => [x.type, x.value]));
    const want = parts.weekday + ', ' + parts.day + ' ' + parts.month + ' ' + parts.year;
    if (S.formatDateLong(iso) !== want) mismatch.push([iso, S.formatDateLong(iso), want]);
  }
  t('formatDateLong agrees with Intl for 400 random dates (2020–2100)', mismatch.length === 0, mismatch.slice(0, 3));
  const times = [['00:00', '12:00 AM'], ['00:05', '12:05 AM'], ['09:00', '9:00 AM'], ['12:00', '12:00 PM'], ['12:30', '12:30 PM'], ['19:30', '7:30 PM'],
    ['23:59', '11:59 PM'], ['24:00', ''], ['7:30', ''], ['', ''], [null, '']];
  t('formatTime', times.every(([a, b]) => S.formatTime(a) === b), times.map(([a]) => S.formatTime(a)));
  t('daysFromToday', S.daysFromToday('2026-12-09', '2026-12-02') === 7 && S.daysFromToday('2026-11-30', '2026-12-02') === -2 &&
    S.daysFromToday('2028-03-01', '2028-02-28') === 2 && S.daysFromToday('x', '2026-12-02') === null &&
    S.daysFromToday('2026-12-02', new Date(2026, 11, 2, 23, 59)) === 0 && S.daysFromToday('2027-12-02', '2026-12-02') === 365);
  const s = richState(S, registry);
  t('displayNames', eq(S.displayNames(s), ['Aditi', 'Vikas']) && eq(S.displayNames({ ...s, order: 'groom-first' }), ['Vikas', 'Aditi']) &&
    eq(S.displayNames(S.newState(registry), { preview: true }), ['Bride', 'Groom']) && eq(S.displayNames(null), ['', '']));
  t('deriveTitle', S.deriveTitle(s) === "Aditi & Vikas (bride's side)" && S.deriveTitle({ ...s, sender: 'groom', order: 'groom-first' }) === "Vikas & Aditi (groom's side)" &&
    S.deriveTitle({ ...s, sender: 'couple' }) === 'Aditi & Vikas' && S.deriveTitle({ ...S.newState(registry), sender: 'couple' }) === 'New wedding card',
  [S.deriveTitle(s), S.deriveTitle({ ...s, sender: 'groom', order: 'groom-first' })]);
  const zb = (b, g, today) => S.zipBaseName({ bride: { name: b }, groom: { name: g } }, today);
  t('zipBaseName', zb('Aditi', 'Vikas', '2026-12-02') === 'aditi-vikas-wedding-card-2026-12-02' && zb('अदिति', 'विकास', '2026-12-02') === 'wedding-card-2026-12-02' &&
    zb('अदिति', 'Vikas Kumar', '2026-12-02') === 'vikas-kumar-wedding-card-2026-12-02' &&
    zb('Aishwaryalakshmi Venkataraman', 'Vikas', new Date(2027, 0, 5)) === 'aishwaryalakshmi-ven-vikas-wedding-card-2027-01-05',
  [zb('Aishwaryalakshmi Venkataraman', 'Vikas', new Date(2027, 0, 5))]);

  const n = S.newState(registry);
  t('newState: one linked Wedding (e1), album a2, seq 3, default design and its effects', n.seq === 3 && eq(n.events.map((e) => [e.id, e.linked, e.where]), [['e1', true, 'venue']]) &&
    eq(n.albums, [{ id: 'a2', title: 'Our Moments', layout: 'grid', note: '' }]) && n.template === registry.default && eq(n.effects, tpl(registry).effects) &&
    n.invocation === '॥ श्री गणेशाय नमः ॥' && n.blessing === '॥ शुभ विवाह ॥' && n.rsvp.code === '91' && n.music === null);
  const ids = S.newState(registry);
  const first = S.newId(ids, 'p');
  let badPrefix = null;
  try { S.newId(ids, 'x'); } catch (e) { badPrefix = e; }
  ids.seq = 9999;
  const last = S.newId(ids, 'e');
  let full = null;
  try { S.newId(ids, 'a'); } catch (e) { full = e; }
  t('newId: prefix + seq, seq advances, bad prefix and > 9999 throw', first === 'p3' && last === 'e9999' && ids.seq === 10000 && badPrefix instanceof TypeError &&
    full instanceof Error && /new card/.test(full.message));

  const ev = S.newState(registry);
  for (const p of ['haldi', 'reception', 'engagement', 'other', 'sangeet', 'mehndi']) S.insertEventPreset(ev, p);
  t('insertEventPreset: ordered by preset rank', eq(ev.events.map((e) => e.name), ['Engagement', 'Haldi', 'Mehndi', 'Sangeet', '', 'Wedding', 'Reception']),
    ev.events.map((e) => e.name));
  t('insertEventPreset: new functions have where "" and are not linked; Engagement note', ev.events.filter((e) => e.id !== 'e1').every((e) => e.where === '' && !e.linked) &&
    ev.events[0].note === 'Ring ceremony' && ev.events[4].icon === 'lotus');
  t('insertEventPreset: unknown chip → null', S.insertEventPreset(ev, 'party') === null && S.insertEventPreset(ev, '__proto__') === null);
  while (ev.events.length < 12) S.insertEventPreset(ev, 'other');
  t('insertEventPreset: 12 functions at most', S.insertEventPreset(ev, 'haldi') === null && ev.events.length === 12);
  const rew = S.newState(registry);
  rew.events = [];
  const w1 = S.insertEventPreset(rew, 'wedding');
  const w2 = S.insertEventPreset(rew, 'wedding');
  t('a Wedding added back is linked again (only one linked)', w1.linked === true && w2.linked === false);

  const u = richState(S, registry);
  const beforeCfg = S.toEngineConfig(u, { registry, mode: 'site' }).events;
  const un = S.unlinkWedding(u);
  const afterCfg = S.toEngineConfig(u, { registry, mode: 'site' }).events;
  t('unlinkWedding copies date, time, venue line and map into the function', un && un.linked === false && un.date === '2026-12-09' && un.time === '7:30 PM' &&
    un.venue === 'Chawla Greens, Mopka Road, Bilaspur' && un.mapUrl.startsWith('https://www.google.com/maps/search/') && un.where === 'venue', un);
  t('unlinkWedding: the card looks the same; a second call → null', eq(beforeCfg, afterCfg) && S.unlinkWedding(u) === null);

  const o = richState(S, registry);
  o.message = { text: 'Mine {link}', basedOn: 'x', signedBy: 'Me' };
  o.siteUrl = 'https://cards.example.com/aditi/';
  const other = S.otherFamilyCard(o);
  t('otherFamilyCard: sender and order flipped, message and address reset, original untouched', other.sender === 'groom' && other.order === 'groom-first' &&
    eq(other.message, { text: '', basedOn: '', signedBy: '' }) && other.siteUrl === '' && o.sender === 'bride' && o.message.text === 'Mine {link}' && eq(other.photos, o.photos));

  const rc = richState(S, registry);
  rc.bride.photo = 'p12';
  rc.closingPhoto = { tall: 'p14', wide: 'p12' };
  const have = new Set(['photo:p10:s', 'photo:p10:l', 'photo:p11:s', 'photo:p11:l', 'photo:p12:s', 'photo:p13:s', 'photo:p13:l', 'photo:p15:s', 'photo:p15:l']);
  const rec = S.reconcile(rc, (k) => have.has(k));
  t('reconcile: photos without both sizes dropped, every reference cleared, missing song dropped', eq(rec.state.photos.map((p) => p.id), ['p10', 'p11', 'p13', 'p15']) &&
    rec.state.bride.photo === '' && eq(rec.state.closingPhoto, { tall: '', wide: '' }) && rec.state.music === null && eq(rec.dropped, { photos: 2, music: true }) &&
    rc.photos.length === 6 && rc.music !== null, rec);
  const rec2 = S.reconcile(rc, () => { throw new Error('store broke'); });
  t('reconcile: a throwing media check counts as missing', rec2.state.photos.length === 0 && rec2.dropped.photos === 6);
  t('stripUnusedPhotos drops only photos the card does not show', eq(S.stripUnusedPhotos(richState(S, registry)).photos.map((p) => p.id), ['p10', 'p11', 'p12', 'p13', 'p15']));

  const ap = S.newState(registry);
  const port = (id) => ({ id, w: 1000, h: 1500, album: 'a2', focus: null, sig: '' });
  const land = (id) => ({ id, w: 1500, h: 1000, album: 'a2', focus: null, sig: '' });
  ap.photos = [port('p1'), port('p2'), land('p3'), port('p4'), port('p5'), land('p6'), port('p7'), port('p8'), port('p9')];
  ap.bride.photo = 'p1';
  S.autoAssignPhotos(ap);
  t('autoAssignPhotos: cover = 4 portraits (never the bride\'s), frame = next portrait, quote, closing', eq(ap.cover, ['p2', 'p4', 'p5', 'p7']) && ap.invitePhoto === 'p8' &&
    eq(ap.quotePhoto, { tall: 'p9', wide: 'p3' }) && eq(ap.closingPhoto, { tall: 'p6', wide: 'p6' }), [ap.cover, ap.invitePhoto, ap.quotePhoto, ap.closingPhoto]);
  const keep = S.newState(registry);
  keep.photos = [port('p1'), port('p2'), land('p3'), port('p4')];
  keep.cover = ['p4'];
  keep.invitePhoto = 'p4';
  keep.quotePhoto = { tall: '', wide: 'p3' };
  S.autoAssignPhotos(keep);
  t('autoAssignPhotos never changes a choice; fills only empty roles', eq(keep.cover, ['p4']) && keep.invitePhoto === 'p4' && eq(keep.quotePhoto, { tall: '', wide: 'p3' }) &&
    eq(keep.closingPhoto, { tall: 'p1', wide: 'p1' }), [keep.closingPhoto]);
  const lands = S.newState(registry);
  lands.photos = [land('p1'), land('p2')];
  lands.groom.photo = 'p2';
  S.autoAssignPhotos(lands);
  t('autoAssignPhotos with only landscapes; the groom\'s photo is never chosen', eq(lands.cover, ['p1']) && lands.invitePhoto === 'p1' &&
    eq(lands.quotePhoto, { tall: 'p1', wide: 'p1' }) && ![...lands.cover, lands.invitePhoto, lands.quotePhoto.tall, lands.closingPhoto.tall].includes('p2'));
  const ct = S.newState(registry);
  ct.effects.petals = false;
  const chosen = S.chooseTemplate(ct, registry, 'royal');
  const before = JSON.stringify(ct);
  const unknown = S.chooseTemplate(ct, registry, 'no-such-design');
  t('chooseTemplate copies the design\'s effects; an unknown id changes nothing', chosen === true && unknown === false && ct.template === 'royal' &&
    eq(ct.effects, tpl(registry).effects) && JSON.stringify(ct) === before);
  const every = registry.templates.filter((x) => { const st = S.newState(registry); return !(S.chooseTemplate(st, registry, x.id) && st.template === x.id && eq(st.effects, x.effects)); });
  t('chooseTemplate works for every design in the registry (' + registry.templates.length + ')', every.length === 0, every.map((x) => x.id));
  const add = S.newState(registry);
  add.albums = [];
  const e1 = S.addPhotoEntry(add, { w: 1067.4, h: 1600, sig: '12-34' });
  t('addPhotoEntry: new id, an "Our Moments" album is created when there is none', e1.id === 'p4' && e1.album === 'a3' && e1.w === 1067 && e1.sig === '12-34' &&
    e1.focus === null && eq(add.albums, [{ id: 'a3', title: 'Our Moments', layout: 'grid', note: '' }]), [e1, add.albums]);
  while (add.photos.length < 60) S.addPhotoEntry(add, { w: 10, h: 10 });
  t('addPhotoEntry: 60 photos at most', S.addPhotoEntry(add, { w: 10, h: 10 }) === null && add.photos.length === 60);
  return t.out;
}

function validateStateGroup({ registry }) {
  const t = T();
  const S = CORE.state;
  const fresh = S.validateState(S.newState(registry), { registry, today: '2026-12-02' });
  t('a new card: names and date are errors, with plain words and steps', eq(fresh.errors.map((e) => [e.step, e.field]), [['couple', 'bride.name'], ['couple', 'groom.name'], ['wedding', 'wedding.date']]) &&
    fresh.errors[0].message === "Please type the bride's first name." && fresh.errors[2].message === 'Please choose the wedding date.', fresh.errors);
  const good = richState(S, registry);
  const r = S.validateState(good, { registry, today: '2026-12-02' });
  t('a complete card has no errors', r.errors.length === 0, r.errors);
  t('warnings: map search, unused photo, function without "Where?", unnamed function, blessing and cover line', eq(r.warnings.map((w) => w.field),
    ['invocation', 'venue.mapUrl', 'events.4.where', 'events.5.name', 'photos', 'blessing']) &&
    r.warnings.find((w) => w.field === 'photos').message === '1 photo is not used on the card, so it stays only on this phone.' &&
    r.warnings.find((w) => w.field === 'invocation').message === 'Blessing at the top of the card: “॥ श्री गणेशाय नमः ॥” — Shri Ganeshaya Namah — a prayer to Lord Ganesha (Hindu).' &&
    r.warnings.find((w) => w.field === 'blessing').message === 'Line on the cover: “॥ शुभ विवाह ॥” — Shubh Vivah — “auspicious wedding”.', r.warnings);
  t('warnings come in step order', eq(r.warnings.map((w) => w.step), ['couple', 'wedding', 'events', 'events', 'photos', 'design']));
  const bare = S.newState(registry);
  Object.assign(bare.bride, { name: 'A' });
  Object.assign(bare.groom, { name: 'B' });
  bare.wedding.date = '2026-11-01';
  bare.invocation = 'Om';
  const rb = S.validateState(bare, { registry, today: '2026-12-02' });
  t('warnings: no photos, no venue, no song, no RSVP, date in the past, own blessing', rb.errors.length === 0 && eq(rb.warnings.map((w) => w.field).sort(),
    ['blessing', 'invocation', 'music', 'photos', 'rsvp.whatsapp', 'venue.name', 'wedding.date'].sort()) &&
    rb.warnings.find((w) => w.field === 'invocation').message === 'Blessing at the top of the card: “Om” — your own words.', rb);
  bare.wedding.date = '2028-06-03';
  t('warning: date more than 18 months away', S.validateState(bare, { registry, today: '2026-12-02' }).warnings.some((w) => w.field === 'wedding.date' && /18 months/.test(w.message)));
  bare.wedding.date = '2028-06-02';
  t('no warning at exactly 18 months', !S.validateState(bare, { registry, today: '2026-12-02' }).warnings.some((w) => w.field === 'wedding.date'));
  const unused = richState(S, registry);
  unused.photos.push({ id: 'p16', w: 10, h: 10, album: '', focus: null, sig: '' });
  t('"2 photos are not used …"', S.validateState(unused, { registry }).warnings.some((w) => w.message === '2 photos are not used on the card, so they stay only on this phone.'));

  const bad = (mut) => { const s = richState(S, registry); mut(s); return S.validateState(s, { registry, today: '2026-12-02' }).errors; };
  const cases = [
    ['father 56 letters', (s) => { s.bride.father = 'F'.repeat(56); }, 'bride.father', 'couple'],
    ['groom name 41 letters', (s) => { s.groom.name = 'G'.repeat(41); }, 'groom.name', 'couple'],
    ['date in 2019', (s) => { s.wedding.date = '2019-12-31'; }, 'wedding.date', 'wedding'],
    ['time 25:00', (s) => { s.wedding.time = '25:00'; }, 'wedding.time', 'wedding'],
    ['map link not a map', (s) => { s.venue.mapUrl = 'https://example.com/x'; }, 'venue.mapUrl', 'wedding'],
    ['WhatsApp number of 5 digits', (s) => { s.rsvp.whatsapp = '12345'; }, 'rsvp.whatsapp', 'wedding'],
    ['13 functions', (s) => { while (s.events.length < 13) s.events.push({ id: 'e' + (100 + s.events.length), icon: 'lotus', name: 'F', note: '', linked: false, date: '', time: '', where: 'home', venue: '', mapUrl: '' }); }, 'events', 'events'],
    ['function map link not a map', (s) => { s.events[3].mapUrl = 'https://example.com/m'; }, 'events.3.mapUrl', 'events'],
    ['function name 41 letters', (s) => { s.events[0].name = 'N'.repeat(41); }, 'events.0.name', 'events'],
    ['album title 41 letters', (s) => { s.albums[0].title = 'T'.repeat(41); }, 'albums.0.title', 'photos'],
    ['song of 42 MB', (s) => { s.music.size = 42 * 1024 * 1024; }, 'music', 'music'],
    ['wording of 401 letters', (s) => { s.texts.quote = 'q'.repeat(401); }, 'texts.quote', 'design'],
    ['message of 2001 letters', (s) => { s.message.text = 'm'.repeat(1995) + '{link}'; }, 'message.text', 'share'],
    ['web address with http', (s) => { s.siteUrl = 'http://example.com/'; }, 'siteUrl', 'share'],
    ['a photo with width 0 (config safety net)', (s) => { s.photos[2].w = 0; }, 'photos', 'photos'],
    ['unknown design', (s) => { s.template = 'nope'; }, 'template', 'design'],
  ];
  const wrong = cases.filter(([, mut, field, step]) => { const e = bad(mut); return !e.some((x) => x.field === field && x.step === step && x.message); });
  t('validateState errors name the field, the step and what to fix (' + cases.length + ' cases)', wrong.length === 0, wrong.map(([name, mut]) => [name, bad(mut)]));
  const big = bad((s) => { s.music.size = 42 * 1024 * 1024; });
  t('song too big: the message of SPEC §10.6', big.some((e) => e.message === 'This song is 42 MB. It must be under 15 MB — an MP3 of a 4-minute song is usually 4–8 MB.'), big);
  const order = bad((s) => { s.siteUrl = 'http://x'; s.bride.name = ''; s.texts.quote = 'q'.repeat(401); s.events[0].name = 'N'.repeat(41); });
  t('errors come in step order', eq(order.map((e) => e.step), ['couple', 'events', 'design', 'share']), order);
  return t.out;
}

async function zipGroup() {
  const t = T();
  const { createZip, openZip, crc32, ZipError } = CORE.zip;
  const enc = new TextEncoder();
  t('crc32 check value', crc32(enc.encode('123456789')) === 0xcbf43926 && crc32(new Uint8Array(0)) === 0);
  const big = new Uint8Array(3 * 1024 * 1024);
  for (let i = 0; i < big.length; i++) big[i] = (i * 7 + (i >> 11)) & 255;
  const entries = [
    { name: 'top/README.txt', data: 'Hello — नमस्ते\n' },
    { name: 'top/website/photos/p1-800.jpg', data: new Blob([big], { type: 'image/jpeg' }) },
    { name: 'top/bytes.bin', data: new Uint8Array([0, 1, 2, 255]) },
    { name: 'top/फ़ोटो/नमस्ते.txt', data: 'unicode name' },
    { name: 'top/empty.txt', data: '' },
    { name: 'top/buffer.bin', data: new Uint8Array([9, 8, 7]).buffer },
  ];
  const zip = await createZip(entries, { date: new Date(2026, 11, 2, 18, 42, 10) });
  t('createZip returns an application/zip Blob', zip instanceof Blob && zip.type === 'application/zip');
  const z = await openZip(zip);
  t('round trip: the same names in order', eq(z.names(), entries.map((e) => e.name)), z.names());
  const back = await Promise.all(entries.map((e) => z.read(e.name, 10 * 1024 * 1024)));
  const want = [enc.encode('Hello — नमस्ते\n'), big, new Uint8Array([0, 1, 2, 255]), enc.encode('unicode name'), new Uint8Array(0), new Uint8Array([9, 8, 7])];
  t('round trip: the same bytes (string, Blob, Uint8Array, ArrayBuffer)', back.every((b, i) => sameBytes(b, want[i])));
  const bytes = await bytesOf(zip);
  const dv = new DataView(bytes.buffer);
  t('local header: STORE, UTF-8 flag, sizes, DOS date and time', dv.getUint32(0, true) === 0x04034b50 && dv.getUint16(8, true) === 0 && (dv.getUint16(6, true) & 0x800) !== 0 &&
    dv.getUint16(12, true) === (((2026 - 1980) << 9) | (12 << 5) | 2) && dv.getUint16(10, true) === ((18 << 11) | (42 << 5) | 5) &&
    dv.getUint32(18, true) === dv.getUint32(22, true));
  t('too-small cap → too_large; maxBytes is respected exactly', (await errOf(() => z.read('top/website/photos/p1-800.jpg', big.length - 1))).code === 'too_large' &&
    (await z.read('top/website/photos/p1-800.jpg', big.length)).length === big.length);

  const repacked = await makeZip([
    { name: 'Backup/', data: '' },
    { name: 'Backup/a.txt', data: 'stored' },
    { name: 'Backup/b.txt', data: 'deflated '.repeat(1000), method: 8, descriptor: true },
    { name: '__MACOSX/Backup/._b.txt', data: 'mac' },
    { name: 'Backup/._a.txt', data: 'mac' },
    { name: 'Backup/.DS_Store', data: 'ds' },
    { name: 'Thumbs.db', data: 'thumbs' },
  ]);
  const rz = await openZip(repacked);
  t('re-zipped: folders and __MACOSX/, ._*, .DS_Store, Thumbs.db are hidden', eq(rz.names(), ['Backup/a.txt', 'Backup/b.txt']), rz.names());
  t('re-zipped: DEFLATE with a data descriptor is decompressed', new TextDecoder().decode(await rz.read('Backup/b.txt', 1e6)) === 'deflated '.repeat(1000) &&
    new TextDecoder().decode(await rz.read('Backup/a.txt', 100)) === 'stored');
  const saved = window.DecompressionStream;
  let noDs;
  try { window.DecompressionStream = undefined; noDs = await errOf(() => rz.read('Backup/b.txt', 1e6)); } finally { window.DecompressionStream = saved; }
  t('without DecompressionStream: the friendly re-packed message', noDs && noDs.code === 'repacked' &&
    noDs.message === 'This backup was re-packed on another device. Please open the original .zip you downloaded.', noDs);

  const bombBody = await deflateZeros(64 * 1024 * 1024);
  const bomb = await makeZip([{ name: 'bomb.bin', method: 8, body: bombBody, crc: 0, usize: 100 }, { name: 'ok.txt', data: 'fine' }]);
  const bz = await openZip(bomb);
  const t0 = performance.now();
  const e1 = await errOf(() => bz.read('bomb.bin', 4 * 1024 * 1024));
  const e2 = await errOf(() => bz.read('bomb.bin'));
  t('compression bomb (' + bombBody.length + ' bytes → 64 MB, declared 100) stops at the cap', e1 && e1.code === 'too_large' && e2 && e2.code === 'too_large' &&
    performance.now() - t0 < 15000, [e1, e2]);
  t('after the bomb, other entries still read fine', new TextDecoder().decode(await bz.read('ok.txt', 100)) === 'fine');

  const nasty = await makeZip(['../evil.txt', '/abs.txt', 'a\\b.txt', 'nul\u0000x.txt', 'a/../b.txt', 'ok.txt'].map((name) => ({ name, data: 'x' })));
  const nz = await openZip(nasty);
  t('path traversal names (.., leading /, \\, NUL) are refused', eq(nz.names(), ['ok.txt']) && (await errOf(() => nz.read('../evil.txt'))).code === 'not_found' &&
    (await errOf(() => nz.read('/abs.txt'))).code === 'not_found', nz.names());
  for (const name of ['../x', '/x', 'a\\b', 'x\u0000', '', 'dir/']) {
    const e = await errOf(() => createZip([{ name, data: 'x' }]));
    t('createZip refuses the name ' + JSON.stringify(name), e && e.code === 'bad_name', e);
  }
  t('createZip refuses duplicate names and missing data', (await errOf(() => createZip([{ name: 'a', data: '1' }, { name: 'a', data: '2' }]))).code === 'bad_name' &&
    (await errOf(() => createZip([{ name: 'a', data: 5 }]))).code === 'bad_name');

  const notZip = [new Blob([enc.encode('hello, this is not a zip file at all ...')]), new Blob([]), await WCMGen.jpeg(20, 20), new Blob([bytes.slice(0, bytes.length - 10)])];
  const nz2 = await Promise.all(notZip.map((b) => errOf(() => openZip(b))));
  t('not a zip, empty, a JPEG, a cut-off zip → not_zip with a friendly message', nz2.every((e) => e && e.code === 'not_zip' && /not a backup copy/.test(e.message)), nz2);
  t('openZip of something that is not a Blob → not_zip', (await errOf(() => openZip('PK'))).code === 'not_zip');
  const many = await makeZip(Array.from({ length: 501 }, (_, i) => ({ name: 'f' + i, data: '' })));
  t('more than 500 entries → too_many', (await errOf(() => openZip(many))).code === 'too_many');
  const corrupt = bytes.slice();
  corrupt[46] ^= 0xff;                                // a byte inside README.txt's data (header 30 + name 14)
  const cz = await openZip(new Blob([corrupt]));
  t('a damaged entry fails its CRC check', (await errOf(() => cz.read('top/README.txt', 1e6))).code === 'damaged');
  const enc8 = await makeZip([{ name: 'secret.txt', data: 'x', flags: 1 }, { name: 'bz.txt', data: 'x', method: 12 }]);
  const ez = await openZip(enc8);
  t('encrypted or unknown compression → the re-packed message', (await errOf(() => ez.read('secret.txt'))).code === 'unsupported' && (await errOf(() => ez.read('bz.txt'))).code === 'repacked');
  const prefixed = await openZip(new Blob([new Uint8Array(100).fill(7), zip]));
  t('a zip with bytes in front (self-extracting style) still opens', new TextDecoder().decode(await prefixed.read('top/README.txt', 1e6)) === 'Hello — नमस्ते\n');
  t('ZipError is an Error with a code', new ZipError('x', 'y') instanceof Error && new ZipError('x', 'y').code === 'x');
  return { out: t.out, zipB64: await b64(zip) };
}

async function ogGroup() {
  const t = T();
  const { makeOgImage, tintInk } = CORE.og;
  const dims = async (blob) => { const b = await createImageBitmap(blob); const d = [b.width, b.height]; b.close(); return d; };
  const noisy = await WCMGen.jpeg(1600, 1067, { noise: true, quality: 0.95 });
  const t0 = performance.now();
  const og = await makeOgImage(noisy, [50, 40]);
  const ms = performance.now() - t0;
  const head = await bytesOf(og.slice(0, 3));
  t('makeOgImage: a busy noisy photo (' + noisy.size + ' bytes) → JPEG 1200×630 ≤ 250 KB (' + og.size + ' bytes, ' + ms.toFixed(0) + ' ms)',
    noisy.size > 600 * 1024 && og.size <= 250 * 1024 && og.type === 'image/jpeg' && eq(await dims(og), [1200, 630]) && head[0] === 0xff && head[1] === 0xd8, { size: og.size });
  const portrait = await makeOgImage(await WCMGen.jpeg(1067, 1600, { label: 'P', hue: 300 }), [50, 10]);
  const tiny = await makeOgImage(await WCMGen.jpeg(300, 200, { label: 'T' }), null);
  t('makeOgImage: portraits and small photos are cover-cropped to 1200×630', eq(await dims(portrait), [1200, 630]) && eq(await dims(tiny), [1200, 630]) &&
    portrait.size <= 250 * 1024 && tiny.size <= 250 * 1024);
  // a red mark at (50 %, 80 %) of a 1000×1500 portrait: with focus [50, 80] it lands in the middle of the 1200×630 crop,
  // with the default focus [50, 40] it is cropped away
  const c = document.createElement('canvas');
  c.width = 1000; c.height = 1500;
  const g = c.getContext('2d');
  g.fillStyle = '#204060'; g.fillRect(0, 0, 1000, 1500);
  g.fillStyle = '#ff0000'; g.fillRect(480, 1180, 40, 40);
  const marked = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.95));
  const redAt = async (blob) => {
    const b = await createImageBitmap(blob);
    const cv = document.createElement('canvas');
    cv.width = b.width; cv.height = b.height;
    const x = cv.getContext('2d');
    x.drawImage(b, 0, 0);
    b.close();
    const d = x.getImageData(0, 0, cv.width, cv.height).data;
    let sx = 0, sy = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 80 && d[i + 2] < 80) { const p = i / 4; sx += p % cv.width; sy += Math.floor(p / cv.width); n++; }
    return n ? [Math.round(sx / n), Math.round(sy / n)] : null;
  };
  const focused = await redAt(await makeOgImage(marked, [50, 80]));
  const centred = await redAt(await makeOgImage(marked, null));
  t('makeOgImage crops around the focus point (default [50, 40])', focused && Math.abs(focused[0] - 600) <= 6 && Math.abs(focused[1] - 315) <= 6 && centred === null,
    { focused, centred });
  const broken = await errOf(() => makeOgImage(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0, 1, 2])], { type: 'image/jpeg' })));
  t('makeOgImage: a photo that cannot be opened → a friendly error', broken && /could not be opened/.test(broken.message), broken);
  const svg = '<svg><g stroke="#8A2A24" fill="#8a2a24"/><path fill="#8A2a24"/></svg>';
  t('tintInk recolours every #8A2A24 (any case)', tintInk(svg, '#123456') === '<svg><g stroke="#123456" fill="#123456"/><path fill="#123456"/></svg>');
  t('tintInk: an invalid colour leaves the SVG unchanged', tintInk(svg, 'red') === svg && tintInk(svg, '#12345') === svg && tintInk(svg, '#1234567') === svg && tintInk(null, '#123456') === '');
  return t.out;
}

async function siteGroup({ registry, explicit, label, exportFiles }) {
  const t = T();
  const S = CORE.state;
  const Z = CORE.zip;
  const SITE = CORE.site;
  const G = WCMGen;
  const reg = JSON.parse(JSON.stringify(registry));
  const design = tpl(reg);                           // the default design, with an unusual ink and theme colour
  design.ink = '#123456';
  design.themeColor = '#654321';
  const s = S.newState(reg);
  s.sender = 'bride';
  Object.assign(s.bride, { name: 'Aditi', father: 'Rajesh Sharma', mother: 'Sunita Sharma' });
  Object.assign(s.groom, { name: 'Vikas', father: 'Anil Verma', mother: 'Meena Verma' });
  Object.assign(s.wedding, { date: '2026-12-09', time: '19:30', city: 'Bilaspur' });
  Object.assign(s.venue, { name: 'Chawla Greens', address: 'Mopka Road, Bilaspur', mapUrl: 'https://maps.app.goo.gl/Ab12Cd' });
  s.rsvp.whatsapp = '919876543210';
  const media = new Map();
  const spec = [['p10', 1067, 1600, 'a2', 10], ['p11', 1600, 1067, 'a2', 200], ['p12', 1200, 1600, '', 300], ['p13', 1067, 1600, '', 120]];
  for (const [id, w, h, album, hue] of spec) {
    media.set('photo:' + id + ':l', await G.jpeg(w, h, { label: id, hue }));
    media.set('photo:' + id + ':s', await G.jpeg(Math.round(w / 2), Math.round(h / 2), { label: id, hue }));
    media.set('photo:' + id + ':t', await G.jpeg(Math.round(w / 8), Math.round(h / 8), { label: id, hue }));
  }
  s.photos = spec.map(([id, w, h, album]) => ({ id, w, h, album, focus: id === 'p10' ? [50, 30] : null, sig: '' }));
  s.cover = ['p10', 'p11'];
  s.invitePhoto = 'p12';
  const mp3 = G.silentMp3(40);
  media.set('music:m20', new Blob([mp3], { type: 'audio/mpeg' }));
  s.music = { id: 'm20', name: 'Our song.mp3', ext: 'mp3', type: 'audio/mpeg', size: mp3.length, duration: 39.9, start: 5 };
  const hostileText = 'Danger </script><script>alert(1)</script> & <b>' + String.fromCharCode(0x2028) + ' line';
  s.texts = { quote: hostileText };
  s.seq = 50;
  const store = { get: async (k) => media.get(k) || null };
  const opts = { registry: reg, today: '2026-12-02' };
  if (explicit) { opts.engineBase = '../engine/'; opts.templatesBase = '../templates/'; }
  const built = await SITE.buildSite(s, store, opts);
  const top = 'aditi-vikas-wedding-card-2026-12-02/';
  const web = top + 'website/';
  t('[' + label + '] zip name and folder', built.name === 'aditi-vikas-wedding-card-2026-12-02.zip');
  const names = built.entries.map((e) => e.name);
  t('[' + label + '] the files of SPEC §6, unused photo p13 left out', eq(names, [top + 'README.txt', top + 'card.json', web + 'index.html', web + 'send.html',
    web + 'card.css', web + 'card.js', web + 'send.css', web + 'send.js', web + 'ornaments/mandala.svg', web + 'template.css', web + 'config.js',
    web + 'ornaments/mandala-ink.svg', web + 'photos/p10-800.jpg', web + 'photos/p10-1600.jpg', web + 'photos/p11-800.jpg', web + 'photos/p11-1600.jpg',
    web + 'photos/p12-800.jpg', web + 'photos/p12-1600.jpg', web + 'music/m20.mp3', web + 'og.jpg']) && built.skipped.unusedPhotos === 1, names);
  const entry = (n) => built.entries.find((e) => e.name === n).data;
  const text = async (d) => (typeof d === 'string' ? d : new TextDecoder().decode(await bytesOf(d)));
  const engine = async (f) => (await fetch('../engine/' + f)).text();
  const cardHtml = await engine('card.html');
  const index = await text(entry(web + 'index.html'));
  const info = { title: 'Aditi & Vikas — Wedding Invitation', themeColor: '#654321', ogImage: 'og.jpg', url: '', preload: 'photos/p10-800.jpg' };
  const block = SITE.renderMetaBlock(info);
  const re = /^[ \t]*<!-- @meta[\s\S]*?<!-- \/@meta -->/m;
  t('[' + label + '] index.html = card.html with only the @meta block replaced', index === cardHtml.replace(re, () => block) && index.includes(block) && !/<!-- @meta  \(/.test(index));
  t('[' + label + '] the meta block of SPEC §6', block === [
    '  <!-- @meta -->',
    '  <title>Aditi &amp; Vikas — Wedding Invitation</title>',
    '  <meta name="description" content="With the blessings of our families, we invite you to celebrate our wedding." />',
    '  <meta name="robots" content="noindex, nofollow, noarchive, noimageindex" />',
    '  <meta name="theme-color" content="#654321" />',
    '  <meta property="og:type" content="website" />',
    '  <meta property="og:title" content="Aditi &amp; Vikas — Wedding Invitation" />',
    '  <meta property="og:description" content="With the blessings of our families, we invite you to celebrate our wedding." />',
    '  <meta property="og:image" content="og.jpg" />',
    '  <meta property="og:image:width" content="1200" />',
    '  <meta property="og:image:height" content="630" />',
    '  <meta name="twitter:card" content="summary_large_image" />',
    '  <link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns%3D%27http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%27%20viewBox%3D%270%200%2064%2064%27%3E%3Ccircle%20cx%3D%2732%27%20cy%3D%2732%27%20r%3D%2732%27%20fill%3D%27%23654321%27%2F%3E%3C%2Fsvg%3E" />',
    '  <link rel="preload" as="image" href="photos/p10-800.jpg" />',
    '  <!-- /@meta -->'].join('\n'), block);
  t('[' + label + '] the CSP meta tag and <body class="wcm-card"> of card.html stay',
    (!cardHtml.includes('http-equiv="Content-Security-Policy"') || index.includes('http-equiv="Content-Security-Policy"')) &&
    (!cardHtml.includes('<body class="wcm-card">') || index.includes('<body class="wcm-card">')));
  const configJs = await text(entry(web + 'config.js'));
  const json = configJs.slice('window.WEDDING = '.length, -2);
  const expected = S.validateConfig(S.toEngineConfig(s, { registry: reg, mode: 'site' }), { registry: reg }).config;
  t('[' + label + '] config.js = "window.WEDDING = <json>;\\n" with < > & U+2028 escaped', configJs.startsWith('window.WEDDING = {') && configJs.endsWith('};\n') &&
    !/[<>&]/.test(configJs) && !configJs.includes(String.fromCharCode(0x2028)) && configJs.includes('\\u003c/script\\u003e') && configJs.includes('\\u2028') &&
    eq(JSON.parse(json), expected) && JSON.parse(json).texts.quote === hostileText);
  t('[' + label + '] template.css is templates/<id>.css', (await text(entry(web + 'template.css'))) === (await (await fetch('../templates/royal.css')).text()));
  const ink = await text(entry(web + 'ornaments/mandala-ink.svg'));
  const inkSrc = await engine('ornaments/mandala-ink.svg');
  t('[' + label + '] mandala-ink.svg tinted with the design\'s ink', !/#8a2a24/i.test(ink) && ink.split('#123456').length === inkSrc.split(/#8a2a24/i).length && inkSrc.includes('#8A2A24'));
  const same = [];
  for (const f of ['send.html', 'card.css', 'card.js', 'send.css', 'send.js', 'ornaments/mandala.svg']) if ((await text(entry(web + f))) !== (await engine(f))) same.push(f);
  t('[' + label + '] engine files copied unchanged', same.length === 0, same);
  t('[' + label + '] photo and song entries are the stored Blobs (no copies in memory)', entry(web + 'photos/p10-800.jpg') === media.get('photo:p10:s') &&
    entry(web + 'photos/p12-1600.jpg') === media.get('photo:p12:l') && entry(web + 'music/m20.mp3') === media.get('music:m20'));
  const og = entry(web + 'og.jpg');
  const ogBmp = await createImageBitmap(og);
  t('[' + label + '] og.jpg: JPEG 1200×630 ≤ 250 KB', og.type === 'image/jpeg' && og.size <= 250 * 1024 && ogBmp.width === 1200 && ogBmp.height === 630);
  ogBmp.close();
  const readme = await text(entry(top + 'README.txt'));
  t('[' + label + '] README.txt explains the folders and names no keys or links', readme.startsWith("Wedding invitation — Aditi & Vikas (bride's side)\nSaved on Wednesday, 2 December 2026") &&
    readme.includes('website/') && readme.includes('do not upload it') && readme.includes('Open a backup (.zip)') && !/key|edit=|#key/i.test(readme) &&
    readme.includes('1 photo that is not used on the card'), readme);
  const cardJson = JSON.parse(await text(entry(top + 'card.json')));
  t('[' + label + '] card.json is the state without the unused photo', eq(cardJson, S.stripUnusedPhotos(s)) && !cardJson.photos.some((p) => p.id === 'p13'));

  const zip = await Z.createZip(built.entries);
  const imp = await SITE.importZip(zip, { registry: reg });
  const wantState = S.normalizeState(S.stripUnusedPhotos(s), { registry: reg }).state;
  t('[' + label + '] importZip round trip: the same state', eq(imp.state, wantState) && eq(imp.dropped, { photos: 0, music: false }), imp.dropped);
  const keys = [...imp.media.keys()].sort();
  t('[' + label + '] importZip: photos (both sizes) and the song, no thumbnails', eq(keys, ['music:m20', 'photo:p10:l', 'photo:p10:s', 'photo:p11:l', 'photo:p11:s', 'photo:p12:l', 'photo:p12:s']), keys);
  let sameMedia = true;
  for (const k of keys) if (!sameBytes(await bytesOf(imp.media.get(k)), await bytesOf(media.get(k)))) sameMedia = false;
  t('[' + label + '] importZip: identical bytes; Blobs typed by sniffing', sameMedia && imp.media.get('photo:p10:s').type === 'image/jpeg' && imp.media.get('music:m20').type === 'audio/mpeg');

  // the same backup, re-zipped on another computer: extra top folder, DEFLATE with data descriptors, macOS extras
  const files = [];
  for (const e of built.entries) {
    const data = typeof e.data === 'string' ? new TextEncoder().encode(e.data) : await bytesOf(e.data);
    files.push({ name: 'Downloads copy/' + e.name, data, method: 8, descriptor: true });
  }
  files.push({ name: '__MACOSX/Downloads copy/' + top + '._card.json', data: 'mac' }, { name: 'Downloads copy/' + top + '.DS_Store', data: 'x' },
    { name: 'Downloads copy/' + top + 'website/card.json', data: '{"app":"wedding-card-maker","bride":{"name":"Decoy"}}' });
  const rezip = await makeZip(files);
  const imp2 = await SITE.importZip(rezip, { registry: reg });
  t('[' + label + '] importZip of a re-zipped copy (extra folder, DEFLATE, __MACOSX/, deeper card.json ignored)', eq(imp2.state, wantState) && imp2.media.size === 7 &&
    eq(imp2.dropped, { photos: 0, music: false }), imp2.dropped);
  const saved = window.DecompressionStream;
  let noDs;
  try { window.DecompressionStream = undefined; noDs = await errOf(() => SITE.importZip(rezip, { registry: reg })); } finally { window.DecompressionStream = saved; }
  t('[' + label + '] importZip of a DEFLATE copy without DecompressionStream → the friendly message', noDs && noDs.code === 'repacked' &&
    noDs.message === 'This backup was re-packed on another device. Please open the original .zip you downloaded.', noDs);

  const withUrl = structuredClone(s);
  withUrl.siteUrl = 'https://cards.example.com/aditi-vikas';
  const b2 = await SITE.buildSite(withUrl, store, opts);
  const index2 = await text(b2.entries.find((e) => e.name.endsWith('website/index.html')).data);
  t('[' + label + '] with the card\'s address: absolute og:image and og:url', index2.includes('<meta property="og:image" content="https://cards.example.com/aditi-vikas/og.jpg" />') &&
    index2.includes('<meta property="og:url" content="https://cards.example.com/aditi-vikas/" />'));
  const noPhotos = structuredClone(s);
  noPhotos.photos = [];
  noPhotos.cover = [];
  noPhotos.invitePhoto = '';
  noPhotos.music = null;
  const b3 = await SITE.buildSite(noPhotos, store, opts);
  const index3 = await text(b3.entries.find((e) => e.name.endsWith('website/index.html')).data);
  t('[' + label + '] without photos: no og.jpg, no og:image and no preload lines', !b3.entries.some((e) => /og\.jpg$|photos\/|music\//.test(e.name)) &&
    !index3.includes('og:image') && !index3.includes('rel="preload"') && b3.skipped.unusedPhotos === 0);

  let filesOut = null;
  if (exportFiles) {
    filesOut = {};
    for (const e of built.entries) {
      if (!e.name.startsWith(web)) continue;
      filesOut[e.name.slice(web.length)] = typeof e.data === 'string' ? btoa(unescape(encodeURIComponent(e.data))) : await b64(e.data);
    }
  }
  return { out: t.out, files: filesOut, hostileText };
}

async function siteErrorsGroup({ registry }) {
  const t = T();
  const S = CORE.state;
  const Z = CORE.zip;
  const SITE = CORE.site;
  const G = WCMGen;
  const s = S.newState(registry);
  Object.assign(s.bride, { name: 'Aditi' });
  Object.assign(s.groom, { name: 'Vikas' });
  s.wedding.date = '2026-12-09';
  const store = { get: async () => null };
  const e404 = await errOf(() => SITE.buildSite(s, store, { registry, fetch: async () => new Response('nope', { status: 404 }) }));
  const eNet = await errOf(() => SITE.buildSite(s, store, { registry, fetch: async () => { throw new TypeError('Failed to fetch'); } }));
  t('buildSite: engine files that cannot be fetched → SiteError "fetch" in plain words', e404 && e404.code === 'fetch' && /check your internet connection/.test(e404.message) &&
    eNet && eNet.code === 'fetch', [e404, eNet]);
  const invalid = await errOf(() => SITE.buildSite(S.newState(registry), store, { registry }));
  t('buildSite: an unfinished card → SiteError "invalid" with the first message', invalid && invalid.code === 'invalid' && invalid.message === 'Please type the first name on the card.', invalid);
  const withPhoto = structuredClone(s);
  withPhoto.photos = [{ id: 'p5', w: 100, h: 150, album: 'a2', focus: null, sig: '' }];
  const missing = await errOf(() => SITE.buildSite(withPhoto, store, { registry }));
  t('buildSite: a photo missing on the phone → SiteError "missing"', missing && missing.code === 'missing' && /Photos step/.test(missing.message), missing);

  const zipOf = (files) => Z.createZip(files.map(([name, data]) => ({ name, data })));
  const imp = (blob) => errOf(() => SITE.importZip(blob, { registry }));
  t('importZip: not a zip → not_backup', (await imp(new Blob(['hello']))).code === 'not_backup');
  t('importZip: a zip without card.json → not_backup', (await imp(await zipOf([['hello.txt', 'hi']]))).code === 'not_backup');
  t('importZip: card.json of another app → not_backup', (await imp(await zipOf([['x/card.json', '{"app":"other"}']]))).code === 'not_backup' &&
    (await imp(await zipOf([['card.json', '[1,2]']]))).code === 'not_backup');
  t('importZip: card.json that is not JSON → unreadable', (await imp(await zipOf([['card.json', '{"app":']]))).code === 'unreadable');
  t('importZip: card.json over 300 KB → unreadable', (await imp(await zipOf([['card.json', '{"app":"wedding-card-maker","x":"' + 'a'.repeat(310 * 1024) + '"}']]))).code === 'unreadable');
  const state = S.newState(registry);
  Object.assign(state.bride, { name: 'Aditi' });
  state.template = 'no-such-design';
  state.photos = [{ id: 'p4', w: 100, h: 150, album: 'a2', focus: null, sig: '' }, { id: 'p5', w: 100, h: 150, album: 'a2', focus: null, sig: '' },
    { id: 'p6', w: 100, h: 150, album: 'a2', focus: null, sig: '' }];
  state.cover = ['p5'];
  state.music = { id: 'm7', name: 'a.mp3', ext: 'mp3', type: 'audio/mpeg', size: 1, duration: null, start: 0 };
  state.seq = 8;
  const jpg = await bytesOf(await G.jpeg(100, 150, { label: 'x' }));
  const png = await bytesOf(await new Promise((r) => { const c = document.createElement('canvas'); c.width = 5; c.height = 5; c.toBlob(r, 'image/png'); }));
  const huge = new Uint8Array(4 * 1024 * 1024 + 10);
  huge.set(jpg.subarray(0, 4));
  const z1 = await zipOf([['b/card.json', JSON.stringify(state)], ['b/website/photos/p4-800.jpg', jpg], ['b/website/photos/p4-1600.jpg', jpg],
    ['b/website/photos/p5-800.jpg', png], ['b/website/photos/p5-1600.jpg', jpg], ['b/website/photos/p6-800.jpg', jpg], ['b/website/photos/p6-1600.jpg', huge],
    ['b/website/music/m7.mp3', WCMGen.wav(0.2)], ['b/website/photos/p99-800.jpg', jpg], ['b/website/evil.html', '<script>alert(1)</script>']]);
  const r1 = await SITE.importZip(z1, { registry });
  t('importZip: a PNG named .jpg, a photo over 4 MB and a WAV named .mp3 are dropped; unknown files ignored',
    eq(r1.state.photos.map((p) => p.id), ['p4']) && eq(r1.dropped, { photos: 2, music: true }) && r1.state.music === null && eq(r1.state.cover, []) &&
    eq([...r1.media.keys()].sort(), ['photo:p4:l', 'photo:p4:s']), [r1.dropped, [...r1.media.keys()]]);
  t('importZip: an unknown design → the default design; problems listed', r1.state.template === 'royal' && r1.problems.length > 0);
  const hostile = '{"app":"wedding-card-maker","__proto__":{"polluted":1},"bride":{"name":"<img src=x onerror=alert(1)>"},"texts":{"__proto__":"x","quote":"Q"}}';
  const r2 = await SITE.importZip(await zipOf([['card.json', hostile]]), { registry });
  t('importZip: a hostile card.json is normalised safely', ({}).polluted === undefined && r2.state.bride.name === '<img src=x onerror=alert(1)>' && eq(r2.state.texts, { quote: 'Q' }));
  t('SiteError is an Error with a code', new SITE.SiteError('x', 'y') instanceof Error && new SITE.SiteError('x', 'y').code === 'x');
  t('siteFileList', eq(SITE.siteFileList({ photos: { p4: {}, x1: {} }, music: 'music/m9.m4a' }), [{ name: 'photos/p4-800.jpg', key: 'photo:p4:s' },
    { name: 'photos/p4-1600.jpg', key: 'photo:p4:l' }, { name: 'music/m9.m4a', key: 'music:m9' }]) && eq(SITE.siteFileList({ music: 'blob:x' }), []) && eq(SITE.siteFileList(null), []));
  t('renderConfigJs escapes < > & U+2028 U+2029', SITE.renderConfigJs({ a: '<&>' + String.fromCharCode(0x2028, 0x2029) }) ===
    'window.WEDDING = {"a":"\\u003c\\u0026\\u003e\\u2028\\u2029"};\n');
  t('renderMetaBlock escapes every value', SITE.renderMetaBlock({ title: '"><script>', themeColor: 'red;x', ogImage: 'a"b', url: '<u>' })
    .includes('<title>&quot;&gt;&lt;script&gt;</title>') && SITE.renderMetaBlock({ themeColor: 'red;x' }).includes('content="#4E1016"') &&
    SITE.renderMetaBlock({ ogImage: 'a"b', url: '<u>' }).includes('content="a&quot;b"'));
  t('siteBaseUrl', SITE.siteBaseUrl('https://x.example/card') === 'https://x.example/card/' && SITE.siteBaseUrl('https://x.example/c/index.html?a=1#b') === 'https://x.example/c/' &&
    SITE.siteBaseUrl('http://x.example/') === '' && SITE.siteBaseUrl('https://x y/') === '' && SITE.siteBaseUrl('') === '');
  return t.out;
}

/* ------------------------------------------------------------------ runner */

const MIME = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8', svg: 'image/svg+xml',
  jpg: 'image/jpeg', mp3: 'audio/mpeg', txt: 'text/plain; charset=utf-8' };

function watch(page, errors, label) {
  const where = () => '[' + label + ' / ' + currentGroup + '] ';
  page.on('pageerror', (e) => errors.push(where() + 'pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(where() + 'console: ' + m.text()); });
  page.on('response', (r) => { if (r.status() >= 400) errors.push(where() + 'http ' + r.status() + ' ' + r.url()); });
  page.on('requestfailed', (r) => {
    if (!/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(r.url())) errors.push(where() + 'request failed ' + r.url() + ' ' + ((r.failure() || {}).errorText || ''));
  });
  page.on('dialog', (d) => { errors.push(where() + 'dialog: ' + d.message()); d.dismiss().catch(() => {}); });
}

async function newContext(browser) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) => {
      console.error('CSP violation: ' + e.violatedDirective + ' blocked ' + e.blockedURI);
    });
  });
  // the card's Google Fonts stylesheet: answered locally so the test needs no internet
  await ctx.route(/^https:\/\/fonts\.googleapis\.com\//, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
  await ctx.route(/^https:\/\/fonts\.gstatic\.com\//, (r) => r.abort());
  return ctx;
}

async function openTestPage(ctx, url, errors, label) {
  const page = await ctx.newPage();
  watch(page, errors, label);
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ready') === '1' && window.CORE && window.WCMGen, null, { timeout: 15000 });
  await page.evaluate(installHelpers);
  return page;
}

async function renderExport(browser, files, hostileText, errors) {
  const out = [];
  const t = (name, ok, detail) => out.push([name, !!ok, detail]);
  const ctx = await newContext(browser);
  await ctx.route(new RegExp('^' + EXPORT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), (route) => {
    const rel = decodeURIComponent(new URL(route.request().url()).pathname.slice(new URL(EXPORT).pathname.length)) || 'index.html';
    const body = Object.prototype.hasOwnProperty.call(files, rel) ? Buffer.from(files[rel], 'base64') : null;
    if (!body) return route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' });
    return route.fulfill({ status: 200, contentType: MIME[rel.split('.').pop()] || 'application/octet-stream', body });
  });
  const page = await ctx.newPage();
  watch(page, errors, 'exported site');
  await page.goto(EXPORT + 'index.html?skipintro', { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ready') === '1', null, { timeout: 15000 });
  await page.waitForFunction(() => { const i = document.querySelector('.hero__slide img'); return i && i.complete && i.naturalWidth > 0; }, null, { timeout: 15000 });
  const info = await page.evaluate(() => ({
    title: document.title,
    names: [...document.querySelectorAll('#heroNames .n')].map((n) => n.textContent).join(' & '),
    quote: document.querySelector('[data-text="quote"]').textContent,
    lead: document.querySelector('[data-text="inviteLead"]').textContent,
    events: [...document.querySelectorAll('.event__name')].map((e) => e.textContent),
    map: document.querySelector('#venueMap').getAttribute('href'),
    csp: !!document.querySelector('meta[http-equiv="Content-Security-Policy"]'),
    music: !document.querySelector('#musicBtn').hidden,
    ink: [...document.querySelectorAll('img.watermark')].every((i) => /mandala-ink\.svg$/.test(i.getAttribute('src'))),
    ready: document.documentElement.getAttribute('data-ready'),
  }));
  t('the exported website renders in the engine (title, names, functions, map, song button)', info.ready === '1' && info.title === 'Aditi & Vikas — Wedding Invitation' &&
    info.names === 'Aditi & Vikas' && eq2(info.events, ['Wedding']) && info.map === 'https://maps.app.goo.gl/Ab12Cd' && info.music && info.ink, JSON.stringify(info));
  t('hostile wording from config.js is shown as plain text', info.quote === hostileText, JSON.stringify(info.quote));
  t('family voice on the exported card', /our daughter/.test(info.lead), info.lead);
  const send = await ctx.newPage();
  watch(send, errors, 'exported send.html');
  await send.goto(EXPORT + 'send.html', { waitUntil: 'load' });
  await send.waitForFunction(() => /Aditi/.test(document.title), null, { timeout: 10000 });
  const sendTitle = await send.title();
  t('send.html of the export reads config.js', sendTitle === 'Send invitations — Aditi & Vikas', sendTitle);
  await ctx.close();
  return out;
}
function eq2(a, b) { return JSON.stringify(a) === JSON.stringify(b); }

(async () => {
  const hash = pageCspHashOk();
  check('core-data.html: the CSP hash matches its inline module script', hash.ok, "expected 'sha256-" + hash.hash + "'");
  merge('gen.js (Node): ', await genChecks());

  const srv1 = await serve(ROOT, PORT);
  const srv2 = await serve(REPO, PORT + 1);
  const browser = await chromium.launch();
  const errors = [];
  const fnv = ['', 'a', 'foobar', 'अदिति & Vikas ' + String.fromCodePoint(0x1f64f), JSON.stringify({ a: 1, b: [2, 3] })].map((s) => [s, fnv1aRef(s)]);
  try {
    let exported = null;
    for (const [i, base] of BASES.entries()) {
      const ctx = await newContext(browser);
      const page = await openTestPage(ctx, base.url, errors, base.label);
      if (i === 0) {
        await group('util', () => page.evaluate(utilGroup, { fnv }));
        await group('sniff', () => page.evaluate(sniffGroup));
        await group('TEXT_DEFAULTS', () => page.evaluate(textDefaultsGroup));
        await group('validateConfig cases', () => page.evaluate(casesGroup, { casesText: CASES_TEXT, registry: REGISTRY }));
        await group('validateConfig', () => page.evaluate(validateExtraGroup, { registry: REGISTRY }));
        await group('normalizeState', () => page.evaluate(normalizeGroup, { registry: REGISTRY }));
        await group('toEngineConfig', () => page.evaluate(engineConfigGroup, { registry: REGISTRY }));
        await group('messages', () => page.evaluate(messagesGroup, { registry: REGISTRY }));
        await group('phone numbers', () => page.evaluate(phoneGroup));
        await group('map links', () => page.evaluate(mapsGroup));
        await group('helpers', () => page.evaluate(helpersGroup, { registry: REGISTRY }));
        await group('validateState', () => page.evaluate(validateStateGroup, { registry: REGISTRY }));
        await group('zip', async () => {
          const r = await page.evaluate(zipGroup);
          const py = pythonZipCheck(Buffer.from(r.zipB64, 'base64'));
          if (py === null) {
            console.log('note: python3 not found — the independent zipfile check was skipped');
          } else {
            r.out.push(['Python zipfile reads the zip (CRC ok, UTF-8 names, STORE, date)', !py.error && py.bad === null &&
              eq2(py.names, ['top/README.txt', 'top/website/photos/p1-800.jpg', 'top/bytes.bin', 'top/फ़ोटो/नमस्ते.txt', 'top/empty.txt', 'top/buffer.bin']) &&
              py.utf8.every(Boolean) && py.stored.every(Boolean) && eq2(py.dates[0], [2026, 12, 2, 18, 42, 10]), JSON.stringify(py)]);
          }
          return r.out;
        });
        await group('og', () => page.evaluate(ogGroup));
        await group('site errors', () => page.evaluate(siteErrorsGroup, { registry: REGISTRY }));
      }
      await group('site (' + base.label + ')', async () => {
        const r = await page.evaluate(siteGroup, { registry: REGISTRY, explicit: false, label: base.label + ', default folders', exportFiles: i === 0 });
        if (r.files) exported = r;
        return r.out;
      });
      await group('site (' + base.label + ', explicit folders)', async () =>
        (await page.evaluate(siteGroup, { registry: REGISTRY, explicit: true, label: base.label + ', engineBase/templatesBase', exportFiles: false })).out);
      await ctx.close();
    }
    if (exported) await group('exported website', () => renderExport(browser, exported.files, exported.hostileText, errors));
    else check('exported website: files were produced', false, 'the site group did not return files');
    check('no page errors, console errors, failed requests, dialogs or CSP violations', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close();
    srv1.close();
    srv2.close();
  }
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '\n       ' + String(r.detail).slice(0, 900)));
  }
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
