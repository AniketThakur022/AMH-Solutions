// Integration test: the card maker's real publishing code (builder/api.js, store.js, media.js) in headless Chromium
// against the real publish server (server/app.py), with generated photos and a silent MP3 (never real media).
//
// Run:  WCM_PYTHON=/path/to/venv/bin/python PORT=8876 node card-maker/tests/real-server.test.js
// Env:  PORT        (default 8876) a small proxy listens on PORT: it serves card-maker/tests/ (tests/core-device.html
//                   exposes window.DEV) and forwards everything else, Host header kept, to the server on PORT+1 — so
//                   the test page, the builder modules, the API and the cards share one origin, as in production.
//       WCM_PYTHON  (default python3) a Python with Flask (and gunicorn for WCM_SERVER=gunicorn). Without it the test
//                   prints one "SKIPPED: …" line and exits 0.
//       WCM_SERVER  'dev' (default: python app.py) | 'gunicorn' (gthread, 2 workers × 8 threads, as in production)
//       WCM_MODES   comma list, default 'single,split':
//                   single — PUBLIC_BASE_URL=http://127.0.0.1:PORT (builder and cards on one address)
//                   split  — and CARD_BASE_URL=http://localhost:PORT (cards on their own origin)
// Each mode gets a fresh temporary CARD_DATA_DIR (under os.tmpdir(), outside card-maker/), removed at the end.
// Flows per mode: publish (3 photos, song, og.jpg) · a guest opens the card (CSP header, data-ready, guest name,
// every photo decoded, the send page; no console errors, failed requests or CSP violations) · what each address
// serves · a second phone opens the private link (photos downloaded, remote -1600.jpg and song usable as <img>/<audio>) ·
// update (a new photo and a new song) · a third phone and a guest's browser keep copies (HTTP cache on) · conflict
// (409 changed) with the same new photo and song ids on both phones · "Replace it with mine" interrupted (the commit
// gets no answer: the online card, its files and og.jpg stay exactly as they were) · the first phone saves again
// (still its own photo and song) · "Replace it with mine" again (fresh ids: the forcing phone's bytes online, the other
// names gone, og.jpg from its cover) · the third phone and the guest's browser then get the new bytes · another
// phone's unfinished upload under the same id (a normal save puts its own bytes online) · key rotation (old key 404) ·
// delete (outdated key refused while the card is live; afterwards the template.css check says gone) · a switched-off
// and an expired card answer 410 · the server log has no errors, keys or guest names.
// Only the strict guest page check routes Google Fonts (an empty stylesheet: the test stays off the internet); the
// phone pages load no web fonts and run without routing, so Chromium's HTTP cache is on as on a real phone.
// Lost answers are made by the proxy (it reads the request, then closes the connection without answering).
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { spawn, spawnSync } = require('child_process');
const { chromium } = require('playwright');
const { staticHandler } = require('./serve');

const ROOT = path.resolve(__dirname, '..');                       // card-maker/
const SERVER_DIR = path.join(ROOT, 'server');
const PORT = +(process.env.PORT || 8876);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65534) {
  console.error('PORT must be a port number (got ' + process.env.PORT + ')');
  process.exit(1);
}
const PY = process.env.WCM_PYTHON || 'python3';
const SERVER = process.env.WCM_SERVER === 'gunicorn' ? 'gunicorn' : 'dev';
const MODES = (process.env.WCM_MODES || 'single,split').split(',').map((s) => s.trim()).filter((s) => s === 'single' || s === 'split');
const BUILDER = 'http://127.0.0.1:' + PORT;
const CARDS_SPLIT = 'http://localhost:' + PORT;
const ADMIN_TOKEN = 'integration-admin-token-' + 'x'.repeat(24);
const PAGE = '/tests/core-device.html';
const REGISTRY = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'templates.json'), 'utf8'));
const CARD_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
// settings of the server that must come from this test only
const SERVER_ENV = ['PUBLIC_BASE_URL', 'CARD_BASE_URL', 'CARD_DATA_DIR', 'PUBLISH_CODE', 'TRUST_PROXY_HOPS', 'PUBLISH_PER_HOUR',
  'MAX_NEW_CARDS_PER_DAY', 'MAX_CARDS', 'UPDATES_PER_HOUR', 'UPDATES_PER_HOUR_PER_IP', 'BAD_KEYS_PER_HOUR', 'MAX_CARD_MB',
  'MAX_DATA_MB', 'EXPIRE_DAYS_AFTER_WEDDING', 'ADMIN_TOKEN', 'ADMIN_CONTACT', 'SERVER_SECRET', 'PORT', 'XDG_DATA_HOME'];

/* ------------------------------------------------------------------ results */

const results = [];
let currentGroup = 'start';
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });

async function group(label, fn) {
  currentGroup = label;
  const t0 = Date.now();
  try {
    for (const [name, ok, detail] of await fn()) check(label + ': ' + name, ok, detail);
  } catch (e) {
    check(label + ': runs to the end', false, String((e && e.stack) || e).slice(0, 1500));
  }
  console.log('  [' + label + '] ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
}

// a check list for Node-side groups: t(name, ok, detail); t.out is what group() expects
function T() {
  const out = [];
  const t = (name, ok, detail) => out.push([name, !!ok, ok ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail)]);
  t.out = out;
  return t;
}

/* ------------------------------------------------------------------ HTTP from Node */

/**
 * One request to the proxy (127.0.0.1:PORT). `host` sets the Host header (e.g. the card address in split mode).
 * @returns {Promise<{status: number, headers: object, buf: Buffer, text: string, json: *}>}
 */
function req(method, pathName, { host, headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...(data ? { 'Content-Length': data.length, 'Content-Type': 'application/json' } : {}), ...headers };
    if (host) h.Host = host;
    const r = http.request({ host: '127.0.0.1', port: PORT, method, path: pathName, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (e) { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8'), json });
      });
    });
    r.on('error', reject);
    r.setTimeout(30000, () => r.destroy(new Error('timeout: ' + method + ' ' + pathName)));
    if (data) r.write(data);
    r.end();
  });
}

const sha256 = (buf) => require('crypto').createHash('sha256').update(buf).digest('hex');
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/* ------------------------------------------------------------------ the proxy */

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer']);
const strip = (headers) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k.toLowerCase())));

// requests the proxy reads and then drops without an answer (a 4G connection that dies), set by the test
const faults = [];

/**
 * Makes every `method` request to exactly `pathName` get no answer (the proxy reads it, never forwards it, and
 * closes the connection) until the returned function is called. The browser's own resends get the same.
 * @returns {Function} stop
 */
function dropRequests(method, pathName) {
  const rule = { method, path: pathName, seen: 0 };
  faults.push(rule);
  return () => {
    const i = faults.indexOf(rule);
    if (i >= 0) faults.splice(i, 1);
    return rule.seen;
  };
}

/**
 * Serves card-maker/tests/ under /tests/ on the builder address and forwards everything else to the server on
 * PORT+1 with the Host header kept (Flask then sees the address the browser used, like behind nginx).
 * Listens on 127.0.0.1 (and ::1 when available, so "localhost" works however it resolves).
 */
async function startProxy() {
  const serveTests = staticHandler(path.join(ROOT, 'tests'));
  const handler = (req, res) => {
    const host = String(req.headers.host || '').toLowerCase();
    if (host === '127.0.0.1:' + PORT && /^\/tests\//.test(req.url)) {
      req.url = req.url.slice('/tests'.length);
      return serveTests(req, res);
    }
    const fault = faults.find((f) => f.method === req.method && f.path === req.url.split('?')[0]);
    if (fault) {
      fault.seen++;
      req.resume();
      req.on('end', () => req.socket.destroy());
      return undefined;
    }
    const up = http.request({ host: '127.0.0.1', port: PORT + 1, method: req.method, path: req.url, headers: strip(req.headers), agent: false }, (r) => {
      res.writeHead(r.statusCode, strip(r.headers));
      r.pipe(res);
    });
    up.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('proxy: the server did not answer');
    });
    req.pipe(up);
  };
  const servers = [];
  for (const addr of ['127.0.0.1', '::1']) {
    const s = http.createServer(handler);
    try {
      await new Promise((resolve, reject) => {
        s.once('error', reject);
        s.listen(PORT, addr, resolve);
      });
      servers.push(s);
    } catch (e) {
      if (addr === '127.0.0.1') throw new Error('port ' + PORT + ' is not free (' + e.code + ')');
    }
  }
  return {
    close: () => Promise.all(servers.map((s) => new Promise((resolve) => {
      if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      s.close(() => resolve());
    }))),
  };
}

/* ------------------------------------------------------------------ the server */

// servers and data folders still in use: removed even when the test is interrupted (Ctrl-C) or crashes
const running = new Set();
process.on('exit', () => {
  for (const r of running) {
    try { r.proc.kill('SIGKILL'); } catch (e) { /* already gone */ }
    try { fs.rmSync(r.dataDir, { recursive: true, force: true }); } catch (e) { /* best effort */ }
  }
});
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(130));

function pythonHas(modules) {
  const r = spawnSync(PY, ['-c', modules.map((m) => 'import ' + m).join('; ')], { encoding: 'utf8', timeout: 30000 });
  return !r.error && r.status === 0;
}

/**
 * Starts `python app.py` (or gunicorn) for one mode on PORT+1 with a fresh data folder; resolves once
 * /api/health answers. Returns {log(), dataDir, stop()}.
 */
async function startServer(mode) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-real-'));
  const env = { ...process.env };
  for (const k of SERVER_ENV) delete env[k];
  Object.assign(env, {
    CARD_DATA_DIR: dataDir, PUBLIC_BASE_URL: BUILDER, ADMIN_TOKEN, PORT: String(PORT + 1),
    PYTHONDONTWRITEBYTECODE: '1', PYTHONUNBUFFERED: '1',
  });
  if (mode === 'split') env.CARD_BASE_URL = CARDS_SPLIT;
  // gunicorn's access log as server/README.md suggests (no client address, no query string) plus the worker's pid
  const args = SERVER === 'gunicorn'
    ? ['-m', 'gunicorn', '-k', 'gthread', '--threads', '8', '-w', '2', '--timeout', '120', '-b', '127.0.0.1:' + (PORT + 1),
      '--access-logfile', '-', '--access-logformat', '%(p)s "%(m)s %(U)s" %(s)s', 'app:app']
    : ['app.py'];
  const proc = spawn(PY, args, { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const handle = { proc, dataDir };
  running.add(handle);
  let log = '';
  proc.stdout.on('data', (d) => { log += d; });
  proc.stderr.on('data', (d) => { log += d; });
  let exited = null;
  proc.on('exit', (code, signal) => { exited = { code, signal }; });
  const deadline = Date.now() + 30000;
  for (;;) {
    if (exited) {
      running.delete(handle);
      fs.rmSync(dataDir, { recursive: true, force: true });
      throw new Error('the server stopped at start (' + JSON.stringify(exited) + '):\n' + log.slice(-3000));
    }
    const ok = await new Promise((resolve) => {
      const r = http.get({ host: '127.0.0.1', port: PORT + 1, path: '/api/health', agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      r.on('error', () => resolve(false));
      r.setTimeout(2000, () => r.destroy());
    });
    if (ok) break;
    if (Date.now() > deadline) {
      proc.kill('SIGKILL');
      running.delete(handle);
      fs.rmSync(dataDir, { recursive: true, force: true });
      throw new Error('the server did not answer within 30 s:\n' + log.slice(-3000));
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return {
    dataDir,
    log: () => log,
    stop: async () => {
      if (!exited) {
        const gone = new Promise((resolve) => proc.once('exit', resolve));
        proc.kill('SIGTERM');
        const timer = setTimeout(() => proc.kill('SIGKILL'), 10000);
        await gone;
        clearTimeout(timer);
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
      running.delete(handle);
    },
  };
}

function runPython(code, ...args) {
  const r = spawnSync(PY, ['-c', code, ...args], { encoding: 'utf8', timeout: 30000, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
  if (r.error || r.status !== 0) throw new Error('python failed: ' + (r.error ? r.error.message : r.stderr));
  return r.stdout;
}

// moves a card's expiry into the past (the server reads it from SQLite on every request)
function expireNow(dataDir, slug) {
  runPython('import sqlite3, sys, time\nc = sqlite3.connect(sys.argv[1], timeout=30)\n' +
    "c.execute('UPDATE cards SET expires = ? WHERE slug = ?', (time.time() - 60, sys.argv[2]))\nc.commit()\nc.close()",
  path.join(dataDir, 'wcm.sqlite3'), slug);
}

function cleanupNow(dataDir) {
  const env = { ...process.env, CARD_DATA_DIR: dataDir, PYTHONDONTWRITEBYTECODE: '1' };
  for (const k of ['PUBLIC_BASE_URL', 'CARD_BASE_URL']) delete env[k];
  const r = spawnSync(PY, ['app.py', 'cleanup'], { cwd: SERVER_DIR, env, encoding: 'utf8', timeout: 60000 });
  if (r.error || r.status !== 0) throw new Error('cleanup failed: ' + (r.error ? r.error.message : r.stderr));
  return r.stdout;
}

/**
 * What the live card serves right now, from the card address: config.js (text) and the sha256 of every file
 * its config uses (both photo sizes, the song) and of og.jpg ('HTTP <status>' when a file does not answer 200).
 */
async function liveFiles(slug, cardHost) {
  const cfg = await req('GET', '/c/' + slug + '/config.js', { host: cardHost });
  if (cfg.status !== 200) return { config: 'HTTP ' + cfg.status, files: {} };
  const config = JSON.parse(cfg.text.replace(/^window\.WEDDING = /, '').replace(/;\s*$/, ''));
  const names = Object.keys(config.photos).flatMap((id) => ['photos/' + id + '-800.jpg', 'photos/' + id + '-1600.jpg'])
    .concat(config.music ? [config.music] : [], ['og.jpg']);
  const files = {};
  for (const n of names) {
    const r = await req('GET', '/c/' + slug + '/' + n, { host: cardHost });
    files[n] = r.status === 200 ? sha256(r.buf) : 'HTTP ' + r.status;
  }
  return { config: cfg.text, files };
}

const photoNames = (live) => Object.keys(live.files).filter((n) => n.startsWith('photos/'));

/* ------------------------------------------------------------------ browser pages */

const DELIBERATE = /^\/(api|c)(\/|$)/;
function deliberate(url) {
  if (!url) return false;
  if (url.startsWith('blob:')) return true;
  try {
    return DELIBERATE.test(new URL(url).pathname);
  } catch (e) {
    return false;
  }
}

// phone pages: page errors, console errors, CSP violations, dialogs and unexpected failures are problems;
// API / card answers ≥ 400 that a test provokes on purpose (409, 404, 410) are not
function watch(page, errors, label, strict) {
  const where = () => '[' + label + ' / ' + currentGroup + '] ';
  page.on('pageerror', (e) => errors.push(where() + 'pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const loc = m.location() || {};
    if (!strict && /^Failed to load resource/.test(m.text()) && deliberate(loc.url)) return;
    errors.push(where() + 'console: ' + m.text() + ' @ ' + (loc.url || ''));
  });
  page.on('response', (r) => { if (r.status() >= 400 && (strict || !deliberate(r.url()))) errors.push(where() + 'http ' + r.status() + ' ' + r.url()); });
  page.on('requestfailed', (r) => {
    if (strict || !deliberate(r.url())) errors.push(where() + 'request failed ' + r.url() + ' ' + ((r.failure() || {}).errorText || ''));
  });
  page.on('dialog', (d) => { errors.push(where() + 'dialog: ' + d.message()); d.dismiss().catch(() => {}); });
}

/**
 * A browser context like a phone's: no request routing, so Chromium's HTTP cache works as on a real phone
 * (Playwright switches the cache off once anything is routed). `fonts: true` is only for the strict guest page
 * check: the card pages load Google Fonts, which are then answered with an empty stylesheet (off the internet).
 */
async function newContext(browser, { fonts = false } = {}) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  if (fonts) {
    await ctx.route(/^https:\/\/fonts\.googleapis\.com\//, (r) => r.fulfill({ status: 200, contentType: 'text/css', body: '' }));
    await ctx.route(/^https:\/\/fonts\.gstatic\.com\//, (r) => r.fulfill({ status: 404, body: '' }));
  }
  await ctx.addInitScript(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => {
      window.__csp.push(e.violatedDirective + ' ' + e.blockedURI);
      console.error('CSP violation: ' + e.violatedDirective + ' blocked ' + e.blockedURI);
    });
  });
  return ctx;
}

// page-side helpers (run in the test page)
function installHelpers(registry) {
  window.REG = registry;
  window.T = () => {
    const out = [];
    const t = (name, ok, detail) => out.push([name, !!ok, ok ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail)]);
    t.out = out;
    return t;
  };
  window.eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  window.sha = async (blob) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
  window.errOf = async (fn) => {
    try {
      await fn();
      return null;
    } catch (e) {
      const o = {};
      for (const k of ['name', 'code', 'status', 'message', 'field', 'rev', 'updatedAt', 'renamed']) if (e && e[k] !== undefined) o[k] = e[k];
      return o;
    }
  };
  window.deleteDb = () => new Promise((res) => {
    const r = indexedDB.deleteDatabase('wedding-card-maker');
    r.onsuccess = r.onerror = r.onblocked = () => res();
  });
  window.addPhotos = async (st, media, specs) => {
    const ids = [];
    for (const sp of specs) {
      const file = new File([await WCMGen.jpeg(sp.w, sp.h, { hue: sp.hue })], 'photo.jpg', { type: 'image/jpeg', lastModified: sp.lastModified });
      const r = await DEV.media.processPhoto(file);
      const e = DEV.state.addPhotoEntry(st, { w: r.w, h: r.h, sig: r.sig });
      for (const v of ['t', 's', 'l']) if (!(await media.set('photo:' + e.id + ':' + v, r[v]))) throw new Error('media.set failed');
      ids.push(e.id);
    }
    DEV.state.autoAssignPhotos(st);
    return ids;
  };
  window.addSong = async (st, media, seconds) => {
    const file = new File([WCMGen.silentMp3(seconds)], 'song.mp3', { type: 'audio/mpeg' });
    const a = await DEV.media.inspectAudio(file);
    if (!a.ok) throw new Error('inspectAudio: ' + a.message);
    const id = DEV.state.newId(st, 'm');
    st.music = { id, name: 'song.mp3', ext: a.ext, type: a.type, size: a.size, duration: a.duration, start: 0 };
    if (!(await media.set('music:' + id, new Blob([file], { type: a.type })))) throw new Error('media.set failed');
    return id;
  };
  window.newCard = async (o) => {
    const store = await DEV.store.openStore({ registry: REG });
    const st = DEV.state.newState(REG);
    st.bride.name = o.bride || 'Aditi';
    st.groom.name = o.groom || 'Vikas';
    st.wedding.date = o.date;
    st.wedding.time = '19:30';
    st.venue.name = 'Chawla Greens';
    st.venue.address = 'Mopka Road, Bilaspur';
    st.rsvp.whatsapp = '919876543210';
    DEV.state.chooseTemplate(st, REG, o.template || 'royal');
    const id = await store.createCard(st);
    const m = store.media(id);
    const ids = await addPhotos(st, m, o.photos);
    const mid = o.song ? await addSong(st, m, o.song) : null;
    await store.saveCard(id, st);
    return { store, id, st, m, ids, mid };
  };
  window.pub = (c, extra = {}) => DEV.api.publishCard({ store: c.store, cardId: c.id, state: c.st, media: c.m, registry: REG, consent: true, ...extra });
  // the colour in the middle of a JPEG (base64), e.g. og.jpg fetched by the test
  window.middleRgb = async (b64) => {
    const bytes = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
    const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const cv = document.createElement('canvas');
    cv.width = bmp.width;
    cv.height = bmp.height;
    const g = cv.getContext('2d');
    g.drawImage(bmp, 0, 0);
    const d = g.getImageData(bmp.width >> 1, bmp.height >> 1, 1, 1).data;
    bmp.close();
    return [d[0], d[1], d[2]];
  };
  window.shasOf = async (m) => {
    const out = {};
    for (const k of m.keys()) out[k] = await sha(await m.get(k));
    return out;
  };
}

async function openPhone(browser, errors, label) {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  watch(page, errors, label, false);
  await page.goto(BUILDER + PAGE, { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ready') === '1' && window.DEV && window.WCMGen, null, { timeout: 15000 });
  await page.evaluate(installHelpers, REGISTRY);
  return { ctx, page };
}

/* ------------------------------------------------------------------ page-side flows */

async function phoneAPublishes({ date, cards }) {
  const t = T();
  await deleteDb();
  const server = await DEV.api.checkServer();
  t('checkServer → server (publishing on, no code needed, cards expire 120 days after the wedding)', server.mode === 'server' && server.needsCode === false &&
    server.expireDays === 120, server);
  const c = await newCard({ date, template: 'emerald', photos: [{ w: 1200, h: 1600, hue: 10, lastModified: 1 }, { w: 1600, h: 1200, hue: 120, lastModified: 2 },
    { w: 1000, h: 1000, hue: 220, lastModified: 3 }], song: 12 });
  const labels = [];
  const info = await pub(c, { onProgress: (f, l) => labels.push([f, l]) });
  t('publishCard → rev 1; card links on ' + cards + '; the private link on the builder', info.rev === 1 && info.url === cards + '/c/' + info.slug + '/' &&
    info.sendUrl === info.url + 'send.html' && info.editUrl === location.origin + '/?edit=' + info.slug + '#key=' + info.editKey &&
    /^aditi-vikas-[a-km-np-z2-9]{8}$/.test(info.slug) && info.og === c.st.cover[0], info);
  t('8 uploads (3 photos × 2 sizes, the song, og.jpg) with progress up to 1', labels.some(([, l]) => l === 'Sending 8 of 8') && labels[labels.length - 1][0] === 1, labels.slice(-3));
  t('the private link can be read back (parseEditLink)', eq(DEV.api.parseEditLink('Private link: ' + info.editUrl), { slug: info.slug, key: info.editKey }));
  window.A = c;
  window.A.info = info;
  return { out: t.out, info, ids: c.ids, mid: c.mid, shas: await shasOf(c.m), hero: c.st.cover[0] };
}

async function phoneBOpens({ editUrl, ids, mid, shas }) {
  const t = T();
  await deleteDb();
  const link = DEV.api.parseEditLink(editUrl);
  const store = await DEV.store.openStore({ registry: REG });
  const r = await DEV.api.openPublishedCard({ store, slug: link.slug, editKey: link.key, registry: REG });
  const { state: st, media: m } = await store.loadCard(r.cardId);
  const local = await Promise.all(ids.map(async (id) => m.isLocal('photo:' + id + ':s') && (await sha(await m.get('photo:' + id + ':s'))) === shas['photo:' + id + ':s']));
  t('opening the private link: the published state, every -800.jpg downloaded (same bytes), nothing dropped', eq(r.dropped, { photos: 0, music: false }) &&
    local.every(Boolean) && st.template === 'emerald' && st.venue.name === 'Chawla Greens' && eq(st.photos.map((p) => p.id), ids), { dropped: r.dropped, local });
  const big = (id) => location.origin + '/c/' + link.slug + '/photos/' + id + '-1600.jpg';
  t('-1600.jpg and the song are remote entries on the builder\'s own address', ids.every((id) => !m.isLocal('photo:' + id + ':l') && m.url('photo:' + id + ':l') === big(id)) &&
    !m.isLocal('music:' + mid) && m.url('music:' + mid) === location.origin + '/c/' + link.slug + '/music/' + mid + '.mp3', m.keys());
  const img = new Image();
  img.src = m.url('photo:' + ids[1] + ':l');
  await img.decode();
  const audio = new Audio();
  audio.preload = 'metadata';
  const loaded = new Promise((res) => {
    audio.addEventListener('loadedmetadata', () => res(true), { once: true });
    audio.addEventListener('error', () => res(false), { once: true });
    setTimeout(() => res(false), 8000);
  });
  audio.src = m.url('music:' + mid);
  const songOk = await loaded;
  t('the preview can show a remote -1600.jpg (<img>) and play the remote song (<audio>)', img.naturalWidth === 1600 && songOk && Math.abs(audio.duration - 12) < 0.5,
    [img.naturalWidth, songOk, audio.duration]);
  audio.removeAttribute('src');
  audio.load();
  const got = await m.get('photo:' + ids[0] + ':l');
  t('get() of a remote -1600.jpg downloads it (the published bytes)', got && (await sha(got)) === shas['photo:' + ids[0] + ':l'] && m.isLocal('photo:' + ids[0] + ':l'));
  const info = await store.loadPublishInfo(r.cardId);
  t('publish info saved on this phone (rev 1, same key)', info.slug === link.slug && info.editKey === link.key && info.rev === 1, info);
  window.B = { store, id: r.cardId, st, m };
  return { out: t.out, seq: st.seq };
}

async function phoneAUpdates() {
  const t = T();
  const c = window.A;
  const [pid] = await addPhotos(c.st, c.m, [{ w: 1000, h: 1500, hue: 40, lastModified: 4 }]);
  const mid = await addSong(c.st, c.m, 9);                          // a new song (a new id) replaces the first one
  c.st.venue.name = 'Chawla Greens Lawn';
  const info = await pub(c);
  t('phone A adds photo ' + pid + ', changes the song (' + mid + ') and saves → rev 2', info.rev === 2 && info.slug === window.A.info.slug, info);
  window.A.info = info;
  return { out: t.out, pid, mid, a: { s: await sha(await c.m.get('photo:' + pid + ':s')), l: await sha(await c.m.get('photo:' + pid + ':l')), song: await sha(await c.m.get('music:' + mid)) } };
}

// a third phone opens the private link and keeps the large photos (get() downloads them: HTTP cache warm)
async function phoneROpens({ editUrl }) {
  const t = T();
  await deleteDb();
  const link = DEV.api.parseEditLink(editUrl);
  const store = await DEV.store.openStore({ registry: REG });
  const r = await DEV.api.openPublishedCard({ store, slug: link.slug, editKey: link.key, registry: REG });
  const { state: st, media: m } = await store.loadCard(r.cardId);
  const large = {};
  for (const p of st.photos) large[p.id] = await sha(await m.get('photo:' + p.id + ':l'));
  t('a third phone opens the private link (rev 2) and keeps every -1600.jpg', st.photos.every((p) => m.isLocal('photo:' + p.id + ':l')) &&
    (await store.loadPublishInfo(r.cardId)).rev === 2, Object.keys(large));
  window.R = { store, id: r.cardId, st, m };
  return { out: t.out, large };
}

async function phoneBConflict({ pid, mid }) {
  const t = T();
  const b = window.B;
  const [mine] = await addPhotos(b.st, b.m, [{ w: 1000, h: 1500, hue: 200, lastModified: 5 }]);
  const song = await addSong(b.st, b.m, 7);
  b.st.cover = [mine, ...b.st.cover.filter((id) => id !== mine)];   // B's new photo opens its card (and makes its og.jpg)
  b.st.venue.name = 'Hotel B';
  t('(setup) phone B made the same new photo and song ids for its own photo and song', mine === pid && song === mid, [mine, pid, song, mid]);
  const e = await errOf(() => DEV.api.publishCard({ store: b.store, cardId: b.id, state: b.st, media: b.m, registry: REG }));
  t('saving the older version → ApiError 409 changed (rev 2, updatedAt)', e && e.status === 409 && e.code === 'changed' && e.rev === 2 && typeof e.updatedAt === 'string', e);
  return { out: t.out, b: { s: await sha(await b.m.get('photo:' + mine + ':s')), l: await sha(await b.m.get('photo:' + mine + ':l')), song: await sha(await b.m.get('music:' + song)) } };
}

// "Replace it with mine" while the proxy drops every commit (Node checks what the card serves meanwhile)
async function phoneBForceStops({ pid, mid }) {
  const t = T();
  const b = window.B;
  const e = await errOf(() => DEV.api.publishCard({ store: b.store, cardId: b.id, state: b.st, media: b.m, registry: REG, force: true }));
  t('"Replace it with mine" whose commit gets no answer → ApiError offline (the card stays safe on the phone)', e && e.status === 0 && e.code === 'offline', e);
  const newPid = b.st.cover[0];
  const newMid = b.st.music.id;
  const saved = await b.store.loadCard(b.id);
  t('… phone B gave its colliding photo and song fresh ids first (' + pid + ' → ' + newPid + ', ' + mid + ' → ' + newMid + '), saved on the phone; the error says so',
    newPid !== pid && newMid !== mid && eq(e.renamed, { [pid]: newPid, [mid]: newMid }) && !JSON.stringify(b.st).includes('"' + pid + '"') &&
    saved.state.cover[0] === newPid && saved.state.music.id === newMid &&
    eq(saved.dropped, { photos: 0, music: false }) && saved.media.isLocal('photo:' + newPid + ':l') && saved.media.isLocal('music:' + newMid), { newPid, newMid });
  return { out: t.out, newPid, newMid };
}

async function phoneASavesAgain() {
  const t = T();
  const c = window.A;
  c.st.venue.address = 'Mopka Road, Bilaspur, C.G.';
  const info = await pub(c);
  t('phone A (it never saw the interrupted replace) saves another change normally → rev 3', info.rev === 3, info);
  return t.out;
}

async function phoneBForce() {
  const t = T();
  const b = window.B;
  const e = await errOf(() => DEV.api.publishCard({ store: b.store, cardId: b.id, state: b.st, media: b.m, registry: REG }));
  t('phone B, trying a normal save first → 409 changed (rev 3)', e && e.code === 'changed' && e.rev === 3, e);
  const info = await DEV.api.publishCard({ store: b.store, cardId: b.id, state: b.st, media: b.m, registry: REG, force: true });
  t('"Replace it with mine" again → rev 4; the upload record is cleared', info.rev === 4 && !('sent' in (await b.store.loadPublishInfo(b.id))), info);
  window.B.info = info;
  return t.out;
}

// the third phone loads the latest version: every photo it now has must be the server's bytes
async function phoneRLatest() {
  const r = window.R;
  const info = await r.store.loadPublishInfo(r.id);
  await DEV.api.openPublishedCard({ store: r.store, slug: info.slug, editKey: info.editKey, registry: REG });
  const loaded = await r.store.loadCard(r.id);
  Object.assign(r, { st: loaded.state, m: loaded.media });
  const out = {};
  for (const p of loaded.state.photos) {
    out['photos/' + p.id + '-800.jpg'] = await sha(await loaded.media.get('photo:' + p.id + ':s'));
    out['photos/' + p.id + '-1600.jpg'] = await sha(await loaded.media.get('photo:' + p.id + ':l'));
  }
  out['music/' + loaded.state.music.id + '.' + loaded.state.music.ext] = await sha(await loaded.media.get('music:' + loaded.state.music.id));
  return { files: out, rev: (await r.store.loadPublishInfo(r.id)).rev };
}

// the third phone adds a photo; its save stops after the uploads (the proxy drops its commits)
async function phoneRUnfinished() {
  const t = T();
  const r = window.R;
  const [x] = await addPhotos(r.st, r.m, [{ w: 1000, h: 1500, hue: 300, lastModified: 6 }]);
  const e = await errOf(() => DEV.api.publishCard({ store: r.store, cardId: r.id, state: r.st, media: r.m, registry: REG }));
  t('the third phone adds photo ' + x + '; its save stops after the uploads (offline)', e && e.code === 'offline', e);
  return { out: t.out, x, r: await sha(await r.m.get('photo:' + x + ':s')) };
}

async function phoneBSavesSameId({ x }) {
  const t = T();
  const b = window.B;
  const [y] = await addPhotos(b.st, b.m, [{ w: 1500, h: 1000, hue: 90, lastModified: 7 }]);
  t('(setup) phone B makes the same id ' + y + ' for its own photo', y === x, [x, y]);
  const info = await DEV.api.publishCard({ store: b.store, cardId: b.id, state: b.st, media: b.m, registry: REG });
  t('phone B saves normally → rev 5', info.rev === 5, info);
  window.B.info = info;
  return { out: t.out, b: { s: await sha(await b.m.get('photo:' + y + ':s')), l: await sha(await b.m.get('photo:' + y + ':l')) } };
}

async function phoneBRotates({ rev }) {
  const t = T();
  const b = window.B;
  const before = await b.store.loadPublishInfo(b.id);
  const rot = await DEV.api.rotateKey({ store: b.store, cardId: b.id });
  const old = await errOf(() => DEV.api.checkLatest({ slug: rot.slug, editKey: before.editKey }));
  const now = await DEV.api.checkLatest({ slug: rot.slug, editKey: rot.editKey });
  t('rotateKey → a new key and private link; the old key now gets 404 not_found; the new one works', rot.editKey !== before.editKey &&
    rot.editUrl === location.origin + '/?edit=' + rot.slug + '#key=' + rot.editKey && old && old.status === 404 && old.code === 'not_found' && now.rev === rev, { old, now });
  return { out: t.out, oldKey: before.editKey, newKey: rot.editKey };
}

/* ------------------------------------------------------------------ a guest's browser cache */

// runs in a page on the card address (the card's 404 page: no web fonts): fetches every photo of the live card
// with the normal HTTP cache, as the card's <img> elements load them. Photos are served with max-age=86400.
async function guestCache() {
  const sha = async (blob) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const text = await (await fetch('config.js')).text();
  const config = JSON.parse(text.replace(/^window\.WEDDING = /, '').replace(/;\s*$/, ''));
  const out = {};
  for (const id of Object.keys(config.photos)) {
    for (const v of ['-800.jpg', '-1600.jpg']) {
      const res = await fetch('photos/' + id + v);
      out['photos/' + id + v] = res.ok ? await sha(await res.blob()) : 'HTTP ' + res.status;
    }
  }
  return out;
}

async function phoneADeletesOutdated() {
  const t = T();
  const c = window.A;
  const e = await errOf(() => DEV.api.deleteCard({ store: c.store, cardId: c.id }));
  t('phone A (key outdated) cannot remove the live card: DELETE 404, template.css still 200 → ApiError not_found, its link kept', e && e.status === 404 &&
    e.code === 'not_found' && (await c.store.loadPublishInfo(c.id)) !== null, e);
  return t.out;
}

async function phoneBDeletes() {
  const t = T();
  const b = window.B;
  await DEV.api.deleteCard({ store: b.store, cardId: b.id });
  const after = await b.store.loadCard(b.id);
  t('phone B (current key) removes the card: its link is forgotten, the card stays complete on the phone', (await b.store.loadPublishInfo(b.id)) === null &&
    after && after.media.keys().every((k) => after.media.isLocal(k)) && eq(after.dropped, { photos: 0, music: false }), after && after.media.keys());
  return t.out;
}

async function phoneADeletesAfterwards() {
  const t = T();
  const c = window.A;
  const e = await errOf(() => DEV.api.deleteCard({ store: c.store, cardId: c.id }));
  t('phone A afterwards: DELETE 404, template.css 404 → the card is gone, its link forgotten (no error)', e === null && (await c.store.loadPublishInfo(c.id)) === null, e);
  return t.out;
}

async function phoneAPublishesAnother({ date, hue }) {
  const c = await newCard({ date, photos: [{ w: 900, h: 1200, hue, lastModified: 100 + hue }] });
  const info = await pub(c);
  window.more = window.more || {};
  window.more[info.slug] = c;
  return info;
}

async function disabledCardOnPhones({ slug, oldInfo }) {
  const t = T();
  const c = window.more[slug];
  // a phone that still has the key from before a key change
  const oldPhone = await DEV.store.openStore({ registry: REG });
  const oldId = await oldPhone.createCard(c.st);
  await oldPhone.savePublishInfo(oldId, oldInfo);
  const e = await errOf(() => DEV.api.deleteCard({ store: oldPhone, cardId: oldId }));
  t('a switched-off card removed with an outdated key: DELETE 404, template.css 410 → treated as gone (link forgotten)', e === null &&
    (await oldPhone.loadPublishInfo(oldId)) === null, e);
  await oldPhone.removeCard(oldId);
  const info = await c.store.loadPublishInfo(c.id);
  const latest = await errOf(() => DEV.api.checkLatest({ slug, editKey: info.editKey }));
  const saving = await errOf(() => pub(c));
  t('the current key gets 410 gone ("no longer available") from the API, also when saving', latest && latest.status === 410 && latest.code === 'gone' &&
    saving && saving.status === 410 && saving.code === 'gone', [latest, saving]);
  await DEV.api.deleteCard({ store: c.store, cardId: c.id });
  t('… and can still remove it (DELETE 204)', (await c.store.loadPublishInfo(c.id)) === null);
  return t.out;
}

async function rotateMore({ slug }) {
  const c = window.more[slug];
  const before = await c.store.loadPublishInfo(c.id);
  await DEV.api.rotateKey({ store: c.store, cardId: c.id });
  return before;
}

async function expiredCardOnPhone({ slug }) {
  const t = T();
  const c = window.more[slug];
  const info = await c.store.loadPublishInfo(c.id);
  const latest = await errOf(() => DEV.api.checkLatest({ slug, editKey: info.editKey }));
  t('an expired card: the API answers 410 gone', latest && latest.status === 410 && latest.code === 'gone', latest);
  await DEV.api.deleteCard({ store: c.store, cardId: c.id });
  t('… the family can still remove what is left (DELETE 204, link forgotten)', (await c.store.loadPublishInfo(c.id)) === null);
  return t.out;
}

/* ------------------------------------------------------------------ the guest */

/**
 * A guest opens the card the way a forwarded link does: /c/<slug>?to=… on the builder address (no slash) — the
 * server redirects to the card's page (on the card address in split mode), query kept. Checks the card page fully.
 */
async function guestVisit(browser, { info, cards, mode, ids }) {
  const t = T();
  const errors = [];
  const ctx = await newContext(browser, { fonts: true });
  try {
    const page = await ctx.newPage();
    watch(page, errors, 'guest', true);
    const resp = await page.goto(BUILDER + '/c/' + info.slug + '?to=Sharma%20Family', { waitUntil: 'load' });
    t('the forwarded link ends on ' + cards + '/c/<slug>/?to=… (query kept' + (mode === 'split' ? ', on the card address' : '') + ')',
      page.url() === info.url + '?to=Sharma%20Family', page.url());
    const h = resp.headers();
    t('the page has the card Content-Security-Policy header (with frame-ancestors), noindex and nosniff', resp.status() === 200 &&
      h['content-security-policy'] === CARD_CSP && h['x-robots-tag'] === 'noindex, nofollow, noarchive, noimageindex' && h['x-content-type-options'] === 'nosniff', h);
    await page.waitForSelector('html[data-ready="1"]', { timeout: 20000 });
    const head = await page.evaluate(() => ({
      guest: (document.getElementById('gateGuestName') || {}).textContent || '',
      title: document.title,
      og: (document.querySelector('meta[property="og:image"]') || {}).content || '',
      ogUrl: (document.querySelector('meta[property="og:url"]') || {}).content || '',
      template: [...document.styleSheets].some((s) => /\/template\.css$/.test(s.href || '')),
      origin: location.origin,
    }));
    t('data-ready=1; the guest\'s name is on the cover; title and absolute og:image/og:url on the card address', head.guest === 'Sharma Family' &&
      head.title === 'Aditi & Vikas — Wedding Invitation' && head.og === info.url + 'og.jpg' && head.ogUrl === info.url && head.template && head.origin === cards, head);
    await page.click('#openBtn');
    await page.waitForTimeout(2500);
    await page.evaluate(async () => {
      for (let y = 0; y < document.documentElement.scrollHeight; y += 500) {
        window.scrollTo(0, y);
        await new Promise((r) => setTimeout(r, 60));
      }
    });
    const media = await page.evaluate(async () => {
      const imgs = [...document.images].filter((i) => /\/photos\/p[0-9]+-(800|1600)\.jpg$/.test(i.currentSrc || i.src));
      for (const i of imgs) i.loading = 'eager';                        // any lazy one the scroll did not reach
      const ok = await Promise.all(imgs.map((i) => i.decode().then(() => i.naturalWidth > 0, () => false)));
      const music = document.getElementById('musicBtn');
      const shown = imgs.map((i) => /\/photos\/(p[0-9]+)-/.exec(i.currentSrc || i.src)[1]);
      return { n: imgs.length, ok, ids: [...new Set(shown)], music: !!music && !music.hidden, csp: window.__csp };
    });
    t('every photo on the card decodes (all ' + ids.length + ' photos appear), and the song button is shown', media.n >= ids.length && media.ok.every(Boolean) &&
      ids.every((id) => media.ids.includes(id)) && media.music && media.csp.length === 0, media);
    // the send page of the same card
    const send = await ctx.newPage();
    watch(send, errors, 'send page', true);
    const sresp = await send.goto(info.sendUrl, { waitUntil: 'load' });
    await send.fill('#name', 'Sharma Family');
    await send.waitForFunction(() => /\/c\/[a-z0-9-]+\/\?to=Sharma/.test((document.getElementById('out') || {}).textContent || ''), null, { timeout: 10000 });
    const out = await send.evaluate(() => ({ out: document.getElementById('out').textContent, wa: document.getElementById('wa').href, csp: window.__csp }));
    t('the send page works: a personal link for the guest, a WhatsApp button, no CSP violation', sresp.status() === 200 &&
      sresp.headers()['content-security-policy'] === CARD_CSP && out.out.includes(info.url + '?to=Sharma') && out.wa.startsWith('https://wa.me/') && out.csp.length === 0, out);
  } finally {
    await ctx.close();
  }
  t('the guest saw no console errors, page errors, failed requests, HTTP errors or CSP violations', errors.length === 0, errors.join(' | '));
  return t.out;
}

/* ------------------------------------------------------------------ one mode */

async function runMode(browser, mode, errors) {
  const cards = mode === 'split' ? CARDS_SPLIT : BUILDER;
  const cardHost = cards.replace(/^http:\/\//, '');
  const date = new Date(Date.now() + 60 * 86400e3).toISOString().slice(0, 10);
  const label = (s) => mode + ': ' + s;
  console.log('\n' + mode + ' mode (' + SERVER + ' server' + (mode === 'split' ? ', cards on ' + cards : '') + ')');
  const server = await startServer(mode);
  let A = null;
  let B = null;
  let R = null;
  let W = null;
  const keys = [];
  try {
    A = await openPhone(browser, errors, mode + ' phone A');
    B = await openPhone(browser, errors, mode + ' phone B');
    let pubA = null;
    await group(label('phone A publishes'), async () => {
      pubA = await A.page.evaluate(phoneAPublishes, { date, cards });
      keys.push(pubA.info.editKey);
      const t = T();
      const g = await req('GET', '/api/cards/' + pubA.info.slug, { headers: { 'X-Edit-Key': pubA.info.editKey } });
      const want = pubA.ids.flatMap((id) => ['photos/' + id + '-800.jpg', 'photos/' + id + '-1600.jpg']).concat('music/' + pubA.mid + '.mp3', 'og.jpg').sort();
      t('the server stores both sizes of every photo, the song and og.jpg; the card is committed', g.status === 200 && eq(g.json.stored, want) &&
        g.json.committed === true && g.json.rev === 1, g.json);
      const big = await req('GET', '/c/' + pubA.info.slug + '/photos/' + pubA.ids[0] + '-1600.jpg', { host: cardHost });
      t('the published -1600.jpg is phone A\'s file, byte for byte', big.status === 200 && sha256(big.buf) === pubA.shas['photo:' + pubA.ids[0] + ':l']);
      return pubA.out.concat(t.out);
    });
    const slug = pubA.info.slug;

    await group(label('a guest opens the card'), () => guestVisit(browser, { info: pubA.info, cards, mode, ids: pubA.ids }));

    await group(label('what each address answers'), async () => {
      const t = T();
      const builderFiles = ['template.css', 'photos/' + pubA.ids[0] + '-800.jpg', 'photos/' + pubA.ids[1] + '-1600.jpg', 'music/' + pubA.mid + '.mp3'];
      const cardOnly = ['config.js', 'card.css', 'card.js', 'send.css', 'send.js', 'og.jpg', 'ornaments/mandala.svg', 'ornaments/mandala-ink.svg'];
      const here = await Promise.all(builderFiles.map((n) => req('GET', '/c/' + slug + '/' + n)));
      const there = await Promise.all(builderFiles.map((n) => req('GET', '/c/' + slug + '/' + n, { host: cardHost })));
      t('the photos, the song and template.css answer 200 on the builder address and on the card address, same bytes and headers',
        here.every((r, i) => r.status === 200 && there[i].status === 200 && r.buf.equals(there[i].buf) &&
          r.headers['content-security-policy'] === there[i].headers['content-security-policy'] && r.headers['cache-control'] === there[i].headers['cache-control']),
        here.map((r, i) => builderFiles[i] + ' ' + r.status + '/' + there[i].status));
      const others = await Promise.all(cardOnly.map((n) => req('GET', '/c/' + slug + '/' + n)));
      const onCards = await Promise.all(cardOnly.map((n) => req('GET', '/c/' + slug + '/' + n, { host: cardHost })));
      const pageHere = await req('GET', '/c/' + slug + '/?to=Sharma%20Family');
      const sendHere = await req('GET', '/c/' + slug + '/send.html');
      if (mode === 'split') {
        t('split: on the builder address the card\'s pages, config.js, scripts, og.jpg and ornaments answer 308 to the card address (200 there)',
          pageHere.status === 308 && pageHere.headers.location === cards + '/c/' + slug + '/?to=Sharma%20Family' && sendHere.status === 308 &&
          sendHere.headers.location === cards + '/c/' + slug + '/send.html' &&
          others.every((r, i) => r.status === 308 && r.headers.location === cards + '/c/' + slug + '/' + cardOnly[i]) && onCards.every((r) => r.status === 200),
          [pageHere.status, sendHere.status, others.map((r, i) => cardOnly[i] + ' ' + r.status), onCards.map((r) => r.status)]);
        const off = await Promise.all(['/', '/builder/api.js', '/api/health', '/templates/templates.json', '/tests/core-device.html'].map((p) => req('GET', p, { host: cardHost })));
        t('split: the card address answers nothing outside /c/ (builder, API and tests are 404 there)', off.every((r) => r.status === 404), off.map((r) => r.status));
      } else {
        t('one address: the card\'s pages and all its files are served there (200)', pageHere.status === 200 && sendHere.status === 200 &&
          others.every((r) => r.status === 200), [pageHere.status, sendHere.status, others.map((r) => r.status)]);
      }
      return t.out;
    });

    let bOpen = null;
    await group(label('phone B opens the private link'), async () => {
      bOpen = await B.page.evaluate(phoneBOpens, { editUrl: pubA.info.editUrl, ids: pubA.ids, mid: pubA.mid, shas: pubA.shas });
      return bOpen.out;
    });

    let upd = null;
    await group(label('phone A saves a change: a new photo and a new song'), async () => {
      upd = await A.page.evaluate(phoneAUpdates);
      const now = await liveFiles(slug, cardHost);
      const t = T();
      t('the card serves A\'s new photo ' + upd.pid + ' and song ' + upd.mid, now.files['photos/' + upd.pid + '-800.jpg'] === upd.a.s &&
        now.files['photos/' + upd.pid + '-1600.jpg'] === upd.a.l && now.files['music/' + upd.mid + '.mp3'] === upd.a.song, now.files);
      return upd.out.concat(t.out);
    });

    R = await openPhone(browser, errors, mode + ' phone R');
    W = await newContext(browser);                                  // a guest's browser: no routing, HTTP cache on
    const wpage = await W.newPage();
    watch(wpage, errors, mode + ' guest browser', false);
    await group(label('a third phone and a guest\'s browser keep copies (HTTP cache on)'), async () => {
      const r = await R.page.evaluate(phoneROpens, { editUrl: pubA.info.editUrl });
      await wpage.goto(cards + '/c/' + slug + '/a-page-without-fonts', { waitUntil: 'load' });   // the card's 404 page, on the card address
      const warm = await wpage.evaluate(guestCache);
      const now = await liveFiles(slug, cardHost);
      const t = T();
      t('(setup) the guest\'s browser has every photo of the card (rev 2) in its cache, byte for byte', Object.keys(warm).length === photoNames(now).length &&
        Object.entries(warm).every(([n, h]) => now.files[n] === h), { warm, now: now.files });
      return r.out.concat(t.out);
    });

    let conflict = null;
    let stopped = null;
    let ogA = null;
    await group(label('phone B: conflict, then "Replace it with mine" interrupted'), async () => {
      conflict = await B.page.evaluate(phoneBConflict, { pid: upd.pid, mid: upd.mid });
      const before = await liveFiles(slug, cardHost);
      ogA = before.files['og.jpg'];
      const stop = dropRequests('PUT', '/api/cards/' + slug);
      let seen = 0;
      try {
        stopped = await B.page.evaluate(phoneBForceStops, { pid: upd.pid, mid: upd.mid });
      } finally {
        seen = stop();
      }
      const after = await liveFiles(slug, cardHost);
      const t = T();
      t('(setup) the proxy dropped every try of the commit (' + seen + ')', seen >= 3, seen);
      t('… the online card is exactly as it was: the same config.js, the same bytes in every file it uses (A\'s photo and song), the same og.jpg',
        after.config === before.config && eq(after.files, before.files) && after.files['photos/' + upd.pid + '-800.jpg'] === upd.a.s &&
        after.files['music/' + upd.mid + '.mp3'] === upd.a.song && typeof ogA === 'string' && ogA.length === 64, { before: before.files, after: after.files });
      const loose = await Promise.all(['photos/' + stopped.newPid + '-800.jpg', 'music/' + stopped.newMid + '.mp3'].map((n) => req('GET', '/c/' + slug + '/' + n, { host: cardHost })));
      t('… what B sent is not served (404) until a commit names it', loose.every((r) => r.status === 404), loose.map((r) => r.status));
      return conflict.out.concat(stopped.out, t.out);
    });

    await group(label('phone A saves again: still its own photo and song'), async () => {
      const out = await A.page.evaluate(phoneASavesAgain);
      const now = await liveFiles(slug, cardHost);
      const og = await req('GET', '/c/' + slug + '/og.jpg', { host: cardHost });
      const rgb = await A.page.evaluate((b64) => window.middleRgb(b64), og.buf.toString('base64'));
      const t = T();
      t('the card still serves A\'s photo ' + upd.pid + ', A\'s song ' + upd.mid + ' and A\'s og.jpg (red): nothing of B\'s interrupted replace went online',
        now.files['photos/' + upd.pid + '-800.jpg'] === upd.a.s && now.files['photos/' + upd.pid + '-1600.jpg'] === upd.a.l &&
        now.files['music/' + upd.mid + '.mp3'] === upd.a.song && now.files['og.jpg'] === ogA && rgb[0] > rgb[2] + 40, { files: now.files, rgb });
      return out.concat(t.out);
    });

    await group(label('phone B: "Replace it with mine" again'), async () => {
      const out = await B.page.evaluate(phoneBForce);
      const now = await liveFiles(slug, cardHost);
      const t = T();
      t('the card serves B\'s photo and song under their fresh ids (' + stopped.newPid + ', ' + stopped.newMid + '), B\'s version',
        now.files['photos/' + stopped.newPid + '-800.jpg'] === conflict.b.s && now.files['photos/' + stopped.newPid + '-1600.jpg'] === conflict.b.l &&
        now.files['music/' + stopped.newMid + '.mp3'] === conflict.b.song && now.config.includes('"name":"Hotel B"'), now.files);
      const old = await Promise.all(['photos/' + upd.pid + '-800.jpg', 'photos/' + upd.pid + '-1600.jpg', 'music/' + upd.mid + '.mp3']
        .map((n) => req('GET', '/c/' + slug + '/' + n, { host: cardHost })));
      t('… A\'s ' + upd.pid + ' and ' + upd.mid + ' answer 404 now: no address ever served two different files', old.every((r) => r.status === 404), old.map((r) => r.status));
      const og = await req('GET', '/c/' + slug + '/og.jpg', { host: cardHost });
      const rgb = await B.page.evaluate((b64) => window.middleRgb(b64), og.buf.toString('base64'));
      t('… og.jpg is made from B\'s cover photo (blue)', og.status === 200 && rgb[2] > rgb[0] + 40, rgb);
      return out.concat(t.out);
    });

    await group(label('after the replace: the third phone and the guest\'s browser get the new bytes'), async () => {
      const r = await R.page.evaluate(phoneRLatest);
      const now = await liveFiles(slug, cardHost);
      const t = T();
      t('the third phone loads the latest version (rev 4): every photo (-800 and -1600) and the song are the server\'s bytes', r.rev === 4 &&
        Object.keys(r.files).length === photoNames(now).length + 1 && Object.entries(r.files).every(([n, h]) => now.files[n] === h), { r: r.files, now: now.files });
      await wpage.reload({ waitUntil: 'load' });
      const after = await wpage.evaluate(guestCache);
      t('the guest\'s browser (photos cached for a day) gets the server\'s bytes for every photo the card shows now', Object.keys(after).length === photoNames(now).length &&
        Object.entries(after).every(([n, h]) => now.files[n] === h), { after, now: now.files });
      return t.out;
    });

    await group(label('another phone\'s unfinished upload under the same id'), async () => {
      const stop = dropRequests('PUT', '/api/cards/' + slug);
      let r = null;
      try {
        r = await R.page.evaluate(phoneRUnfinished);
      } finally {
        stop();
      }
      const g = await req('GET', '/api/cards/' + slug, { headers: { 'X-Edit-Key': pubA.info.editKey } });
      const t = T();
      t('(setup) its photo ' + r.x + ' is stored on the server but not on the card', g.status === 200 && g.json.stored.includes('photos/' + r.x + '-800.jpg') &&
        !g.json.state.photos.some((p) => p.id === r.x), g.json.stored);
      const b = await B.page.evaluate(phoneBSavesSameId, { x: r.x });
      const now = await liveFiles(slug, cardHost);
      t('phone B\'s normal save puts B\'s own photo online under ' + r.x + ' (the stored file was not B\'s upload, so it was sent again)',
        now.files['photos/' + r.x + '-800.jpg'] === b.b.s && now.files['photos/' + r.x + '-1600.jpg'] === b.b.l && b.b.s !== r.r, now.files);
      return r.out.concat(b.out, t.out);
    });

    let rot = null;
    await group(label('phone B makes a new private link'), async () => {
      rot = await B.page.evaluate(phoneBRotates, { rev: 5 });
      keys.push(rot.newKey);
      const t = T();
      const old = await req('GET', '/api/cards/' + slug, { headers: { 'X-Edit-Key': rot.oldKey } });
      t('the old key gets the same 404 not_found as an unknown card', old.status === 404 && old.json.code === 'not_found', old.json);
      return rot.out.concat(t.out);
    });

    await group(label('removing the card'), async () => {
      const out = [].concat(await A.page.evaluate(phoneADeletesOutdated), await B.page.evaluate(phoneBDeletes), await A.page.evaluate(phoneADeletesAfterwards));
      const t = T();
      const here = await req('HEAD', '/c/' + slug + '/template.css');
      const there = await req('HEAD', '/c/' + slug + '/config.js', { host: cardHost });
      const page = await req('GET', '/c/' + slug + '/', { host: cardHost });
      t('afterwards template.css (builder address) and config.js (card address) are 404 and the link shows "This invitation could not be found."',
        here.status === 404 && there.status === 404 && page.status === 404 && page.text.includes('This invitation could not be found.'), [here.status, there.status, page.status]);
      return out.concat(t.out);
    });

    await group(label('a card switched off by the service → 410'), async () => {
      const info = await A.page.evaluate(phoneAPublishesAnother, { date, hue: 60 });
      keys.push(info.editKey);
      const oldInfo = await A.page.evaluate(rotateMore, { slug: info.slug });
      const t = T();
      const off = await req('POST', '/api/admin/cards/' + info.slug + '/disable', { headers: { Authorization: 'Bearer ' + ADMIN_TOKEN, 'X-WCM': '1' } });
      t('(setup) the admin switches the card off (204)', off.status === 204, off.status);
      const page = await req('GET', '/c/' + info.slug + '/?to=Sharma%20Family', { host: cardHost });
      const heads = await Promise.all([req('HEAD', '/c/' + info.slug + '/template.css'), req('HEAD', '/c/' + info.slug + '/config.js', { host: cardHost }),
        req('GET', '/c/' + info.slug + '/photos/p4-800.jpg', { host: cardHost })]);
      t('its link shows "This invitation is no longer available." (410); template.css, config.js and photos answer 410', page.status === 410 &&
        page.text.includes('This invitation is no longer available.') && heads.every((r) => r.status === 410), [page.status, heads.map((r) => r.status)]);
      return t.out.concat(await A.page.evaluate(disabledCardOnPhones, { slug: info.slug, oldInfo }));
    });

    await group(label('an expired card → 410'), async () => {
      const info = await A.page.evaluate(phoneAPublishesAnother, { date, hue: 90 });
      keys.push(info.editKey);
      const t = T();
      const live = await req('HEAD', '/c/' + info.slug + '/template.css');
      expireNow(server.dataDir, info.slug);
      const page = await req('GET', '/c/' + info.slug + '/', { host: cardHost });
      const heads = await Promise.all([req('HEAD', '/c/' + info.slug + '/template.css'), req('HEAD', '/c/' + info.slug + '/config.js', { host: cardHost })]);
      t('past its expiry the link shows the 410 page; template.css and config.js answer 410', live.status === 200 && page.status === 410 &&
        page.text.includes('This invitation is no longer available.') && heads.every((r) => r.status === 410), [live.status, page.status, heads.map((r) => r.status)]);
      const cleaned = cleanupNow(server.dataDir);
      const folder = fs.existsSync(path.join(server.dataDir, 'cards', info.slug));
      const after = await req('HEAD', '/c/' + info.slug + '/config.js', { host: cardHost });
      t('`python app.py cleanup` deletes its files; the link still answers 410', /removed 0 unfinished card\(s\), 1 expired card\(s\)/.test(cleaned) && !folder &&
        after.status === 410, [cleaned, folder, after.status]);
      const out = await A.page.evaluate(expiredCardOnPhone, { slug: info.slug });
      const gone = await req('HEAD', '/c/' + info.slug + '/config.js', { host: cardHost });
      t('once the family removed it the link is 404', gone.status === 404, gone.status);
      return t.out.concat(out);
    });
  } finally {
    for (const ctx of [A && A.ctx, B && B.ctx, R && R.ctx, W]) if (ctx) await ctx.close();
    const log = server.log();
    await server.stop();
    await group(label('server log'), async () => {
      const t = T();
      const bad = log.split('\n').filter((l) => /"[A-Z]+ [^"]*" 5[0-9]{2}\b/.test(l) || /Traceback|\bERROR\b|unhandled error/.test(l));
      t('no 5xx answers, tracebacks or errors in the server log', bad.length === 0, bad.slice(0, 20).join('\n'));
      t('no edit keys and no guest names (query strings of /c/) in the server log', keys.every((k) => !log.includes(k)) && !log.includes('Sharma'),
        keys.filter((k) => log.includes(k)).length + ' keys');
      t('the request log is there (it shows paths and statuses only)', /"GET \/api\/health" 200/.test(log), log.slice(0, 500));
      if (SERVER === 'gunicorn') {
        const perWorker = {};
        for (const m of log.matchAll(/^<(\d+)> "/gm)) perWorker[m[1]] = (perWorker[m[1]] || 0) + 1;
        console.log('  gunicorn requests per worker: ' + JSON.stringify(perWorker));
        t('gunicorn booted 2 gthread workers', (log.match(/Booting worker with pid/g) || []).length === 2 && /Using worker: gthread/.test(log), log.slice(0, 800));
      }
      return t.out;
    });
    console.log('  data folder removed: ' + !fs.existsSync(server.dataDir));
  }
}

/* ------------------------------------------------------------------ main */

(async () => {
  const need = SERVER === 'gunicorn' ? ['flask', 'gunicorn'] : ['flask'];
  if (!pythonHas(need)) {
    console.log('SKIPPED: real-server.test.js needs a Python with ' + need.join(' and ') + ' (tried "' + PY + '") — set WCM_PYTHON to a Python with ' +
      need.map((m) => m[0].toUpperCase() + m.slice(1)).join(' and ') + ', e.g. WCM_PYTHON=/path/to/venv/bin/python');
    process.exit(0);
  }
  if (!MODES.length) {
    console.error('WCM_MODES must list single and/or split');
    process.exit(1);
  }
  const proxy = await startProxy();
  const browser = await chromium.launch();
  const errors = [];
  try {
    for (const mode of MODES) await runMode(browser, mode, errors);
    check('phone pages: no page errors, console errors, unexpected failed requests, dialogs or CSP violations', errors.length === 0, errors.join(' | '));
  } catch (e) {
    check('the test runs to the end', false, String((e && e.stack) || e).slice(0, 3000));
  } finally {
    await browser.close();
    await proxy.close();
  }
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '\n       ' + String(r.detail).slice(0, 2000)));
  }
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
