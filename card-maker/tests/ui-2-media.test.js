// UI-2A tests: the Photos step (builder/steps/photos.js, photo-queue.js, photo-roles.js, photo-sheet.js) and the
// Song step (builder/steps/song.js), in headless Chromium.
// Run:  PORT=8834 node card-maker/tests/ui-2-media.test.js        (Playwright + Chromium; never "playwright install")
// Env:  PORT (default 8834): card-maker/ is served on PORT (the app at /) and the repository root on PORT+1 (the app
//       at /card-maker/, as on GitHub Pages).
//       SHOTS: folder for the screenshots (default: <tmp>/wcm-ui-2-media-shots).
//       ONLY: run some parts only, e.g. ONLY=phone,reload (parts: phone, desktop, limit, switch, reload, nested, small,
//       fixes).
// Every photo and song is generated in the page by tests/fixtures/gen.js (no real photos or songs).
// Fails on page errors, console errors, failed requests (HTTP ≥ 400 or network errors), dialogs and any
// securitypolicyviolation — except the deliberate ones: GET api/health answers 404 on a static host (helper mode),
// requests of a preview frame aborted when that frame is retired, loads of the page's own blob: media aborted because
// the picture or the player was taken away (a sheet closed, a song stopped), Google Fonts unreachable, and the "Leave
// site?" question when the page is reloaded while photos are being prepared (the reload test accepts it).
// While a batch of photos is watched, the CPU is slowed down 6× (CDP), like a mid-range phone.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { serve } = require('./serve');

const PORT = +(process.env.PORT || 8834);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65533) {
  console.error('PORT must be a port number (got ' + process.env.PORT + ')');
  process.exit(1);
}
const ROOT = path.resolve(__dirname, '..');            // card-maker/
const REPO = path.resolve(ROOT, '..');
const BASE = `http://127.0.0.1:${PORT}/`;
const NESTED = `http://127.0.0.1:${PORT + 1}/card-maker/`;
const SHOTS = process.env.SHOTS || path.join(os.tmpdir(), 'wcm-ui-2-media-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const ONLY = String(process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const runs = (name) => !ONLY.length || ONLY.includes(name);

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const SMALL = { width: 360, height: 740 };
const T0 = 1767000000000;                             // lastModified of the generated files (+ n)

const results = [];
let group = '';
function check(name, ok, detail) {
  const full = (group ? group + ': ' : '') + name;
  results.push({ name: full, ok: !!ok, detail });
  if (!ok) {
    const d = detail === undefined ? '' : ' — ' + String(typeof detail === 'string' ? detail : JSON.stringify(detail)).slice(0, 900);
    console.log('  FAIL ' + full + d);
  }
}
async function part(name, fn) {
  group = name;
  const t0 = Date.now();
  try {
    await fn();
  } catch (e) {
    check('runs to the end', false, String((e && e.stack) || e).slice(0, 1500));
  }
  console.log('  [' + name + '] ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ browser helpers */

// before the page's own scripts: CSP violations become console errors; every <audio>/<video> that plays is
// remembered (the Song step's player is not in the DOM), so a test can see that playback stopped
function initScript() {
  document.addEventListener('securitypolicyviolation', (e) => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));
  window.__played = [];
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    if (!window.__played.includes(this)) window.__played.push(this);
    return play.apply(this, arguments);
  };
}

function watch(page, label, opts = {}) {
  const errors = [];
  const allowedUrl = (u) => /\/api\/health$/.test(u);
  page.on('pageerror', (e) => errors.push(label + ' pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const at = (m.location() && m.location().url) || '';
    if (/^Failed to load resource/.test(m.text()) && allowedUrl(at)) return;
    errors.push(label + ' console: ' + m.text() + (at ? ' @ ' + at : ''));
  });
  page.on('response', (r) => { if (r.status() >= 400 && !allowedUrl(r.url())) errors.push(label + ' http ' + r.status() + ' ' + r.url()); });
  page.on('requestfailed', (r) => {
    const why = (r.failure() || {}).errorText || '';
    if (why === 'net::ERR_ABORTED' && fromPreviewFrame(r)) return;      // a preview frame was retired
    if (why === 'net::ERR_ABORTED' && /^blob:/.test(r.url())) return;   // a picture or the player was taken away mid-load
    if (/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(r.url())) return;
    if (why === 'net::ERR_ABORTED' && opts.reloading && opts.reloading()) return;   // the reload test leaves the page
    errors.push(label + ' request failed ' + r.url() + ' ' + why);
  });
  page.on('dialog', (d) => {
    if (d.type() === 'beforeunload' && opts.leave && opts.leave()) {
      d.accept().catch(() => {});
      return;
    }
    errors.push(label + ' DIALOG ' + d.type() + ' ' + d.message());
    d.dismiss().catch(() => {});
  });
  return errors;
}

function fromPreviewFrame(r) {
  try {
    const f = r.frame();
    return !!f && /^wcm-preview-\d+$/.test(f.name());
  } catch (e) {
    return false;
  }
}

async function newContext(browser, viewport) {
  const phone = viewport.width < 900;
  const ctx = await browser.newContext({ viewport, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone });
  await ctx.addInitScript(initScript);
  return ctx;
}

const sel = (field) => '[data-field="' + field + '"]';
const isDesktop = (page) => page.viewportSize().width >= 900;
const stepOf = (page) => page.evaluate(() => document.documentElement.getAttribute('data-step'));

async function waitStep(page, step) {
  await page.waitForFunction((s) => document.documentElement.getAttribute('data-step') === s
    && document.querySelector('#form[data-step="' + s + '"]'), step, { timeout: 10000 });
}
async function waitSaved(page) {
  await page.waitForFunction(() => document.documentElement.getAttribute('data-save') === 'saved', null, { timeout: 10000 });
}
async function closeKeyboard(page) {
  await page.evaluate(() => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); });
  await page.waitForFunction(() => !document.documentElement.classList.contains('is-typing'));
}
// the app's own navigation (the step list on a computer, Next/Back on a phone are tested by UI-1)
async function goStep(page, step) {
  if (isDesktop(page)) {
    await page.click('.steplist__btn[data-step="' + step + '"]');
  } else {
    await closeKeyboard(page);
    await page.evaluate((s) => window.__app.go(s), step);
  }
  await waitStep(page, step);
}

// loads the fixture generator and the modules a test looks into (again after every page load)
async function prep(page, base = BASE) {
  await page.addScriptTag({ url: base + 'tests/fixtures/gen.js' });
  await page.evaluate(async () => {
    const at = (p) => new URL(p, document.baseURI).href;
    window.__app = (await import(at('builder/app.js'))).app;
    window.__q = await import(at('builder/photo-queue.js'));
    window.__files = window.__files || {};
    // a generated file: {kind, name, lm, w, h, label, hue, exif, seconds, again}
    window.__make = async (sp) => {
      const G = window.WCMGen;
      if (sp.again) return window.__files[sp.again];
      let parts;
      let type = 'image/jpeg';
      const kind = sp.kind || 'jpeg';
      if (kind === 'jpeg') parts = [await G.jpeg(sp.w, sp.h, { label: sp.label, hue: sp.hue, exifOrientation: sp.exif, quality: sp.quality })];
      else if (kind === 'heic') { parts = [G.heicHeader(), new Uint8Array(3000)]; type = 'image/heic'; }
      else if (kind === 'broken') {
        const b = new Uint8Array(6000);
        let s = 7;
        for (let i = 0; i < b.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; b[i] = s & 255; }
        b.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46], 0);
        parts = [b];
      } else if (kind === 'text') { parts = ['hello, this is not a photo']; type = 'text/plain'; }
      else if (kind === 'mp3') { parts = [G.silentMp3(sp.seconds || 40)]; type = 'audio/mpeg'; }
      else if (kind === 'id3') { parts = [G.id3Mp3(sp.seconds || 20)]; type = 'audio/mpeg'; }
      else if (kind === 'wav') { parts = [G.wav(sp.seconds || 2)]; type = 'audio/wav'; }
      else if (kind === 'ogg') { parts = [G.oggHeader(), new Uint8Array(4000)]; type = 'audio/ogg'; }
      else if (kind === 'bigmp3') {
        const big = new Uint8Array(15 * 1024 * 1024 + 200 * 1024);
        const frame = G.silentMp3(1).subarray(0, 417);
        for (let o = 0; o + 417 <= big.length; o += 417 * 64) big.set(frame, o);
        parts = [big];
        type = 'audio/mpeg';
      }
      const f = new File(parts, sp.name, { type, lastModified: sp.lm });
      window.__files[sp.name] = f;
      return f;
    };
    // "picks" files in a file picker of the app (the same path as the phone's picker: its change event);
    // __ready makes the files first, so a test can slow the CPU down only for the app's own work
    window.__ready = async (specs) => {
      window.__picked = [];
      for (const sp of specs) window.__picked.push(await window.__make(sp));
    };
    window.__fire = (action) => {
      const dt = new DataTransfer();
      for (const f of window.__picked || []) dt.items.add(f);
      const input = document.querySelector('[data-action="' + action + '"]');
      if (!input) throw new Error('no file input ' + action);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    };
    window.__pick = async (action, specs) => {
      await window.__ready(specs);
      window.__fire(action);
    };
  });
}

let lmSeq = 0;
// n generated JPEG specs (unique names and lastModified)
function jpegs(n, { w = 360, h = 480, prefix = 'photo', hue = 0, big = false } = {}) {
  const out = [];
  for (let i = 0; i < n; i++) {
    lmSeq += 1;
    const land = i % 3 === 1;
    out.push({
      kind: 'jpeg', name: prefix + '-' + lmSeq + '.jpg', lm: T0 + lmSeq, label: String(i + 1), hue: (hue + i * 37) % 360,
      w: big ? (land ? 4000 : 3000) : (land ? h : w), h: big ? (land ? 3000 : 4000) : (land ? w : h),
    });
  }
  return out;
}

async function pickPhotos(page, specs) {
  await page.evaluate((s) => window.__pick('add-photos-input', s), specs);
}
// like a mid-range phone: the files are made first, then the CPU is slowed down while the app prepares them
async function pickPhotosSlowly(page, specs, rate = 6) {
  await page.evaluate((s) => window.__ready(s), specs);
  await throttle(page, rate);
  await page.evaluate(() => window.__fire('add-photos-input'));
}
async function throttle(page, rate) {
  if (!page.__cdp) page.__cdp = await page.context().newCDPSession(page);
  await page.__cdp.send('Emulation.setCPUThrottlingRate', { rate });
}
async function pickSong(page, spec) {
  await page.evaluate((s) => window.__pick('song-input', [s]), spec);
}
// the batch for the open card has finished (nothing prepared, Share not blocked)
async function batchDone(page, timeout = 90000) {
  await page.waitForFunction(() => !window.__q.queueStatus(window.__app.card.id) && !window.__app.isBlocked('share')
    && !!window.__q.lastSummary(window.__app.card.id), null, { timeout });
  if (page.__cdp) await throttle(page, 1);
  await sleep(120);
}
const live = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__app.card.state)));
const cardIdOf = (page) => page.evaluate(() => window.__app.card && window.__app.card.id);

async function readCards(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('wedding-card-maker');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const all = db.transaction('cards', 'readonly').objectStore('cards').getAll();
      all.onsuccess = () => { resolve(all.result); db.close(); };
      all.onerror = () => { reject(all.error); db.close(); };
    };
  }));
}
async function savedState(page, id) {
  await waitSaved(page);
  const rec = (await readCards(page)).find((c) => c.id === id);
  return rec ? rec.state : null;
}
// the media keys stored for a card in IndexedDB ('photo:p4:t', 'music:m9' …)
async function mediaKeys(page, id) {
  return page.evaluate((cid) => new Promise((resolve, reject) => {
    const req = indexedDB.open('wedding-card-maker');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const r = db.transaction('media', 'readonly').objectStore('media').getAllKeys();
      r.onsuccess = () => {
        resolve(r.result.map(String).filter((k) => k.startsWith(cid + '/')).map((k) => k.slice(cid.length + 1)).sort());
        db.close();
      };
      r.onerror = () => { reject(r.error); db.close(); };
    };
  }), id);
}
const photoKeys = (ids) => ids.flatMap((id) => ['photo:' + id + ':l', 'photo:' + id + ':s', 'photo:' + id + ':t']).sort();
// waits until the stored media keys of a card pass a test (files are deleted one after another)
async function waitKeys(page, id, ok, timeout = 5000) {
  const until = Date.now() + timeout;
  let keys = await mediaKeys(page, id);
  while (!ok(keys) && Date.now() < until) {
    await sleep(100);
    keys = await mediaKeys(page, id);
  }
  return keys;
}

async function noSideScroll(page) {
  return page.evaluate(() => {
    const w = window.innerWidth;
    const over = [];
    if (document.documentElement.scrollWidth > w + 1) over.push('document ' + document.documentElement.scrollWidth);
    if (document.body.scrollWidth > w + 1) over.push('body ' + document.body.scrollWidth);
    for (const el of document.querySelectorAll('.sheet__panel, .sheet__body, .card, .ph-grid, .song-card')) {
      if (el.scrollWidth > el.clientWidth + 1) over.push((el.className || el.tagName) + ' ' + el.scrollWidth + '>' + el.clientWidth);
    }
    for (const b of document.querySelectorAll('.ph-badge')) {
      if (b.scrollWidth > b.clientWidth + 1) over.push('badge "' + b.textContent + '" is cut');
    }
    return over;
  });
}

async function shot(page, name, { scroll = false, el = null } = {}) {
  await sleep(350);
  if (el) {
    await page.evaluate((s) => {
      const e = document.querySelector(s);
      if (e) e.scrollIntoView({ block: 'start' });
    }, el);
    await sleep(150);
  }
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
  if (!scroll) return;
  for (let i = 1; i <= 3; i++) {
    const more = await page.evaluate((k) => {
      const sheet = document.querySelector('.sheet__body');
      const desk = window.matchMedia('(min-width: 900px) and (min-height: 600px)').matches;
      const box = sheet || (desk ? document.querySelector('.main') : document.scrollingElement);
      const max = box.scrollHeight - box.clientHeight;
      if (max < 40 || box.scrollTop >= max - 2) return false;
      box.scrollTop = Math.min(max, box.scrollTop + box.clientHeight * 0.85);
      return true;
    }, i);
    if (!more) break;
    await sleep(150);
    await page.screenshot({ path: path.join(SHOTS, name + '-' + (i + 1) + '.png') });
  }
}

/* ------------------------------------------------------------------ preview helpers (desktop) */

async function frontId(page) {
  return page.evaluate(() => {
    const f = document.querySelector('.side .pv__frame.is-front');
    return f ? +f.getAttribute('data-preview-id') : 0;
  });
}
async function waitFront(page, afterId) {
  await page.waitForFunction((after) => {
    const f = document.querySelector('.side .pv__frame.is-front');
    if (!f || +f.getAttribute('data-preview-id') <= after) return false;
    try { return f.contentDocument.documentElement.getAttribute('data-ready') === '1'; } catch (e) { return false; }
  }, afterId, { timeout: 15000 });
  await sleep(60);
}
async function inPreview(page, fn, arg) {
  const el = await page.$('.side .pv__frame.is-front');
  const fr = el && (await el.contentFrame());
  return fr ? fr.evaluate(fn, arg) : null;
}
// what the card in the front preview frame shows
async function previewPhotos(page) {
  return inPreview(page, () => {
    const src = (img) => (img ? img.getAttribute('src') : null);
    const src2 = (q) => src(document.querySelector(q));
    return {
      hero: Array.from(document.querySelectorAll('#heroMedia .hero__slide')).map((s) => s.getAttribute('data-id')),
      invite: src2('#inviteArch img'),
      portraits: Array.from(document.querySelectorAll('#couple .arch img')).map(src),
      quote: src2('#quoteBg img'),
      quoteWide: (document.querySelector('#quoteBg source') || { getAttribute: () => null }).getAttribute('srcset'),
      closing: src2('#closingBg img'),
      closingWide: (document.querySelector('#closingBg source') || { getAttribute: () => null }).getAttribute('srcset'),
      chapters: Array.from(document.querySelectorAll('#gallery .chapter')).map((c) => ({
        title: c.querySelector('.chapter__title').textContent,
        note: (c.querySelector('.chapter__note') || {}).textContent || '',
        layout: c.querySelector('.pgrid') ? 'grid' : c.querySelector('.cflow') ? 'coverflow' : c.querySelector('.ribbon') ? 'ribbon' : '?',
        count: new Set(Array.from(c.querySelectorAll('img')).map(src)).size,
      })),
      moments: !document.getElementById('moments').hidden,
      styles: Array.from(document.querySelectorAll('img')).map((i) => [i.getAttribute('src'), getComputedStyle(i).objectPosition]),
      music: !!document.querySelector('.music, #music, [data-music]'),
    };
  });
}
const urlOf = (page, id, size = 's') => page.evaluate(([pid, sz]) => window.__app.card.media.url('photo:' + pid + ':' + sz), [id, size]);

// a change on the open card, then the desktop preview shows it (a fresh frame, rendered)
async function afterPreview(page, change) {
  const before = await frontId(page);
  await change();
  await waitFront(page, before);
  return previewPhotos(page);
}

// the Undo bar after a removal (says what is on the page when it does not come)
async function waitUndo(page) {
  try {
    await page.waitForSelector('.undo__bar', { timeout: 5000 });
  } catch (e) {
    const info = await page.evaluate(() => {
      const bars = Array.from(document.querySelectorAll('.undo__bar'));
      return {
        bars: bars.length,
        style: bars.map((b) => { const cs = getComputedStyle(b); const r = b.getBoundingClientRect(); return [cs.display, cs.visibility, cs.opacity, r.width, r.height, r.top]; }),
        stack: (document.querySelector('.bottomstack') || {}).outerHTML ? document.querySelector('.bottomstack').outerHTML.slice(0, 600) : null,
        undoParent: (document.querySelector('.undo') || {}).parentElement ? document.querySelector('.undo').parentElement.className : null,
        layers: Array.from(document.querySelectorAll('.layers > *')).map((x) => x.className),
        albums: window.__app.card.state.albums.length,
        music: !!window.__app.card.state.music,
        now: Date.now(),
      };
    });
    throw new Error('no Undo bar: ' + JSON.stringify(info));
  }
}

// the batch summary on the Photos step: its first line and each listed problem, as one text
async function summaryOf(page) {
  return page.$eval('.ph-summary__note', (n) => [n.querySelector('.note__text'), ...n.querySelectorAll('.ph-summary__list li')]
    .map((e) => e.textContent).join(' '));
}

/* ------------------------------------------------------------------ photo sheet helpers */

async function openSheet(page, id) {
  await closeKeyboard(page);
  await page.click('.ph-grid .ph-tile[data-photo="' + id + '"]');
  await page.waitForSelector('.ph-sheet[data-photo="' + id + '"] .sheet__panel');
  await sleep(120);
}
async function closeSheet(page) {
  await page.click('.ph-sheet [data-action="photo-done"]');
  await page.waitForFunction(() => !document.querySelector('.ph-sheet'));
}
const toggleRow = (role) => '.ph-sheet [data-role="' + role + '"] .toggle__row';
const pairPill = (place, mode) => '.ph-sheet fieldset[data-role="' + place + '"] input[value="' + mode + '"] + .choice__box';
async function sheetState(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector('.ph-sheet ' + s);
    const on = (role) => { const i = q('[data-role="' + role + '"] input'); return i ? { on: i.checked, disabled: i.disabled, hint: (q('[data-role="' + role + '"] .toggle__hint') || {}).textContent } : null; };
    const pair = (place) => { const c = q('fieldset[data-role="' + place + '"] input:checked'); const m = q('fieldset[data-role="' + place + '"] .group__msg'); return { mode: c ? c.value : null, msg: m ? m.textContent : '' }; };
    return {
      title: q('.sheet__title').textContent,
      cover: on('cover'), bride: on('bride'), groom: on('groom'), invite: on('invite'),
      quote: pair('quotePhoto'), closing: pair('closingPhoto'),
      first: !q('.ph-first').hidden,
      tallWarn: !q('.ph-tallwarn').hidden ? q('.ph-tallwarn').textContent : '',
      album: q('.ph-albumsel select').value,
      albums: Array.from(document.querySelectorAll('.ph-sheet .ph-albumsel option')).map((o) => o.textContent),
      earlier: !q('[data-action="photo-earlier"]').disabled,
      later: !q('[data-action="photo-later"]').disabled,
      crop: q('.ph-crop--tall .ph-crop__img').style.objectPosition,
      dot: !q('.ph-focus__dot').hidden,
    };
  });
}
async function tileBadges(page, id) {
  return page.$$eval('.ph-grid__item[data-photo="' + id + '"] .ph-badge', (l) => l.map((b) => b.textContent));
}

/* ------------------------------------------------------------------ a new card with names and a date */

async function freshCard(browser, viewport, label, base = BASE) {
  const ctx = await newContext(browser, viewport);
  const page = await ctx.newPage();
  const flags = { leave: false, reloading: false };
  const errors = watch(page, label, { leave: () => flags.leave, reloading: () => flags.reloading });
  await page.goto(base);
  await page.waitForSelector('html[data-view="home"] .home');
  await page.click('[data-action="new-card"]');
  await waitStep(page, 'couple');
  await prep(page, base);
  return { ctx, page, errors, flags };
}
async function nameCard(page, bride, groom, date) {
  await page.fill(sel('bride.name'), bride);
  await page.fill(sel('groom.name'), groom);
  await page.evaluate((d) => window.__app.update((s) => { s.wedding.date = d; }), date);
}

/* ------------------------------------------------------------------ the main flow (phone and desktop) */

async function mainFlow(browser, viewport) {
  const desk = viewport.width >= 900;
  const tag = desk ? 'desktop' : 'phone';
  const { ctx, page, errors } = await freshCard(browser, viewport, tag);
  let cardId = null;
  let ids = [];

  await part(tag + ' photos: an empty step', async () => {
    await nameCard(page, desk ? 'Meera' : 'Aditi', desk ? 'Arjun' : 'Vikas', '2027-02-14');
    await goStep(page, 'photos');
    cardId = await cardIdOf(page);
    const head = await page.evaluate(() => ({ h1: document.querySelector('h1').textContent, intro: document.querySelector('.stephead__intro').textContent }));
    check('heading "Photos" and "Add up to 60 photos — pick your favourites."', head.h1 === 'Photos' && head.intro === 'Add up to 60 photos — pick your favourites.', head);
    check('"Add photos" opens a picker for many photos', await page.$eval('[data-action="add-photos-input"]', (i) => i.multiple && i.accept === 'image/*' && i.type === 'file'));
    check('no photos yet: the empty note', await page.isVisible('.ph-photos .note') && (await page.textContent('.ph-count')) === 'No photos yet.');
    if (desk) check('desktop: "drag photos … and drop them" hint', await page.isVisible('.ph-drop__hint'));
    else check('phone: no drag & drop hint', !(await page.isVisible('.ph-drop__hint')));
    await shot(page, tag + '-photos-empty');
  });

  await part(tag + ' photos: add 5 (EXIF portrait, a large one), thumbnails, badges, autoAssign', async () => {
    lmSeq += 10;
    const specs = [
      { kind: 'jpeg', name: 'IMG_0001.jpg', lm: T0 + 1001, w: 1200, h: 800, exif: 6, label: 'R', hue: 10 },      // stored landscape, upright portrait
      { kind: 'jpeg', name: 'IMG_0002.jpg', lm: T0 + 1002, w: 1600, h: 1067, label: 'L', hue: 120 },
      { kind: 'jpeg', name: 'IMG_0003.jpg', lm: T0 + 1003, w: 4000, h: 6000, label: 'Big', hue: 200, quality: 0.9 },  // large: never stored above 1600
      { kind: 'jpeg', name: 'IMG_0004.jpg', lm: T0 + 1004, w: 1800, h: 1200, label: 'W', hue: 280 },
      { kind: 'jpeg', name: 'IMG_0005.jpg', lm: T0 + 1005, w: 900, h: 1350, label: 'P', hue: 330 },
    ];
    await pickPhotos(page, specs);
    await page.waitForSelector('.ph-progress:not([hidden])', { timeout: 5000 }).catch(() => {});
    await batchDone(page);
    const st = await live(page);
    ids = st.photos.map((p) => p.id);
    check('5 photos in the state, in the picked order', st.photos.length === 5, st.photos.length);
    const rot = st.photos[0];
    check('the EXIF-rotated photo is upright (portrait)', rot && rot.h > rot.w && rot.w === 800 && rot.h === 1200, rot);
    const large = st.photos[2];
    check('the large photo is stored at 1600 px on its long edge', large && large.h === 1600 && large.w === 1067, large);
    check('every photo has its sig and the first album', st.photos.every((p) => /^\d+-\d+$/.test(p.sig) && p.album === st.albums[0].id), st.photos);
    const keys = await mediaKeys(page, cardId);
    check('each photo saved as t, s and l (nothing else)', JSON.stringify(keys) === JSON.stringify(photoKeys(ids)), keys);
    const thumbs = await page.$$eval('.ph-grid .ph-tile__img', (l) => l.map((i) => ({ ok: i.complete && i.naturalWidth > 0, max: Math.max(i.naturalWidth, i.naturalHeight), src: i.getAttribute('src') })));
    check('5 tiles show their 240 px thumbnails (blob: URLs)', thumbs.length === 5 && thumbs.every((t) => t.ok && t.max <= 240 && t.max >= 200 && /^blob:/.test(t.src)), thumbs);
    // autoAssign (SPEC §5.4): cover = up to 4 portraits, big frame, blessing and last photo filled
    const portraits = st.photos.filter((p) => p.h >= p.w).map((p) => p.id);
    check('autoAssign: the cover is the portraits (≤ 4), in order', JSON.stringify(st.cover) === JSON.stringify(portraits.slice(0, 4)), { cover: st.cover, portraits });
    check('autoAssign: big frame, blessing and last photo are chosen', !!st.invitePhoto && !!st.quotePhoto.tall && !!st.closingPhoto.tall, st);
    check('autoAssign never picks the bride’s or groom’s photo', st.bride.photo === '' && st.groom.photo === '');
    const b0 = await tileBadges(page, st.cover[0]);
    check('badges in words: the first cover photo says "Cover, first"', b0.includes('Cover, first'), b0);
    const bInvite = await tileBadges(page, st.invitePhoto);
    check('badges in words: "Big frame"', bInvite.includes('Big frame'), bInvite);
    const labels = await page.$$eval('.ph-grid .ph-tile', (l) => l.map((b) => b.getAttribute('aria-label')));
    check('each tile is named for screen readers ("Photo 1 of 5 — Cover, first, …")', labels.length === 5 && /^Photo 1 of 5 — Cover, first/.test(labels[0]), labels);
    const sum = await summaryOf(page);
    check('summary "5 photos added."', sum === '5 photos added.', sum);
    check('"5 of 60 photos"', (await page.textContent('.ph-count')) === '5 of 60 photos');
    const offer = await page.textContent('.ph-offer .offer').catch(() => '');
    check('after the first photos: a backup reminder offer (not forced)', /backup copy/i.test(offer) && await page.isVisible('[data-action="photos-backup"]'), offer);
    check('…and no sticky backup banner', !(await page.$('[data-banner^="photos"]')));
    await shot(page, tag + '-photos-added', { scroll: true });
    await page.click('[data-action="photos-backup-later"]');
    check('"Not now" puts the reminder away', !(await page.isVisible('.ph-offer .offer')));
    const saved = await savedState(page, cardId);
    check('the card is saved with the 5 photos and their places', saved && saved.photos.length === 5 && JSON.stringify(saved.cover) === JSON.stringify(st.cover));
    if (desk) {
      await waitFront(page, 0);
      await page.waitForFunction(() => {
        const f = document.querySelector('.side .pv__frame.is-front');
        try { return f.contentDocument.querySelectorAll('#heroMedia .hero__slide').length > 0; } catch (e) { return false; }
      }, null, { timeout: 15000 });
      const pv = await previewPhotos(page);
      check('preview: the cover slideshow is the cover photos', JSON.stringify(pv.hero) === JSON.stringify(st.cover), pv.hero);
      check('preview: the big frame shows its photo', pv.invite === (await urlOf(page, st.invitePhoto)), pv.invite);
      check('preview: the blessing and the last photo show', !!pv.quote && !!pv.closing, pv);
      check('preview: the photo gallery has the 5 photos', pv.moments && pv.chapters.length === 1 && pv.chapters[0].count === 5, pv.chapters);
    }
  });

  await part(tag + ' photos: duplicates are skipped and counted' + (desk ? ' (dropped on the page)' : ''), async () => {
    const specs = [{ again: 'IMG_0002.jpg' }, { again: 'IMG_0004.jpg' }, ...jpegs(1, { prefix: 'new' })];
    if (desk) {
      await page.evaluate(async (s) => {
        const dt = new DataTransfer();
        for (const sp of s) dt.items.add(await window.__make(sp));
        const zone = document.querySelector('.ph-photos');
        const fire = (type) => zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt }));
        fire('dragenter');
        fire('dragover');
        window.__dropMark = document.documentElement.classList.contains('ph-dropping');
        fire('drop');
      }, specs);
      check('dragging photos over the page marks the drop place', await page.evaluate(() => window.__dropMark));
    } else {
      await pickPhotos(page, specs);
    }
    await batchDone(page);
    const st = await live(page);
    check('1 new photo added, 2 duplicates skipped', st.photos.length === 6, st.photos.length);
    const sum = await summaryOf(page);
    check('summary "1 photo added. 2 were already on the card, so they were skipped."', sum === '1 photo added. 2 were already on the card, so they were skipped.', sum);
    check('FAM-4 skipped duplicates alone are not a warning (an ordinary note)', await page.isVisible('.ph-summary .note--ok') && !(await page.isVisible('.ph-summary .note--warn')));
    check('the drop place is unmarked again', !(await page.evaluate(() => document.documentElement.classList.contains('ph-dropping'))));
  });

  await part(tag + ' photos: a HEIC, a broken file and a text file never stop the batch', async () => {
    const specs = [
      ...jpegs(1, { prefix: 'ok-a' }),
      { kind: 'heic', name: 'IMG_9001.HEIC', lm: T0 + 9001 },
      { kind: 'broken', name: 'damaged.jpg', lm: T0 + 9002 },
      { kind: 'text', name: 'notes.txt', lm: T0 + 9003 },
      ...jpegs(1, { prefix: 'ok-b' }),
    ];
    await pickPhotos(page, specs);
    await batchDone(page);
    const st = await live(page);
    check('the two photos around the failures are added', st.photos.length === 8, st.photos.length);
    const sum = await summaryOf(page);
    check('the summary names each failure (SPEC §10.5 wording)', sum === '2 added. 1 could not be opened (iPhone HEIC format) — send it to yourself on WhatsApp as a photo, then add it again.'
      + ' 1 could not be opened — it may be damaged or very large. Send it to yourself on WhatsApp as a photo, then add it again.'
      + ' 1 file is not a photo, so it was left out.', sum);
    check('the summary is a warning', await page.isVisible('.ph-summary .note--warn'));
    await shot(page, tag + '-photos-failures', { el: '.ph-add' });
    await page.click('[data-action="summary-ok"]');
    check('"OK" puts the summary away', !(await page.isVisible('.ph-summary__note')));
  });

  await part(tag + ' photos: progress, Share waits, other steps while preparing', async () => {
    await goStep(page, 'photos');
    const before = (await live(page)).photos.length;
    await pickPhotosSlowly(page, jpegs(8, { prefix: 'big', big: true }));
    await page.waitForSelector('.ph-progress:not([hidden])', { timeout: 5000 });
    const text = await page.textContent('.ph-progress .progress__text');
    check('progress "Preparing photos 1 of 8 — you can carry on with other steps"', /^Preparing photos [12] of 8 — you can carry on with other steps$/.test(text), text);
    check('the progress is a live region with a progress bar', await page.$eval('.ph-progress', (el) => el.querySelector('[aria-live]') && el.querySelector('[role="progressbar"]') ? true : false));
    check('no banner on the Photos step itself (its own progress shows)', !(await page.$('[data-banner="photos"]')));
    check('Share is blocked while photos are prepared', await page.evaluate(() => window.__app.isBlocked('share')));
    const went = await page.evaluate(() => window.__app.go('share'));
    await page.waitForSelector('.toast:has-text("Photos are still being prepared")', { timeout: 3000 }).catch(() => {});
    check('going to Share says why and stays (and promises only what happens: a "Go to Share" button)', went === false && (await stepOf(page)) === 'photos'
      && (await page.isVisible('.toast:has-text("Photos are still being prepared — please wait. When they are ready, a “Go to Share” button appears at the top.")')));
    const leave = await page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
    check('leaving the page asks first', leave === true);
    await goStep(page, 'wedding');
    await page.waitForSelector('[data-banner="photos"]', { timeout: 5000 });
    const banner = await page.textContent('[data-banner="photos"] .banner__text');
    check('on another step a banner says "Preparing photos N of 8 — you can carry on with other steps"', /^Preparing photos \d of 8 — you can carry on with other steps$/.test(banner), banner);
    check('the banner is a live region', await page.$eval('[data-banner="photos"]', (b) => b.getAttribute('role') === 'status'));
    await shot(page, tag + '-photos-banner-other-step');
    // typing on the other step while photos keep arriving
    await page.click(sel('venue.name'));
    await page.type(sel('venue.name'), 'Chawla Greens', { delay: 40 });
    const mid = (await live(page)).photos.length;
    await page.waitForFunction((n) => window.__app.card.state.photos.length > n, mid, { timeout: 30000 });
    check('photos keep arriving while the family is on another step', (await live(page)).photos.length > mid);
    const typed = await page.evaluate(() => ({ v: document.querySelector('[data-field="venue.name"]').value, f: document.activeElement && document.activeElement.getAttribute('data-field') }));
    check('typing on that step is not interrupted (value and focus kept)', typed.v === 'Chawla Greens' && typed.f === 'venue.name', typed);
    await batchDone(page);
    // FAM-2: Share was asked for meanwhile, so the end offers it (a banner with "Go to Share")
    await page.waitForSelector('[data-banner="photos-ready"]', { timeout: 5000 }).catch(() => {});
    const ready = await page.evaluate(() => {
      const b = document.querySelector('[data-banner="photos-ready"]');
      return b ? { text: b.querySelector('.banner__text').textContent, buttons: [...b.querySelectorAll('.btn')].map((x) => x.textContent.trim()) } : null;
    });
    check('FAM-2 Share was asked for while preparing: the end says "8 photos added. You can open Share now." with "Go to Share"',
      !!ready && ready.text === '8 photos added. You can open Share now.' && ready.buttons[0] === 'Go to Share' && (await stepOf(page)) === 'wedding', ready);
    check('the progress banner has gone', !(await page.$('[data-banner="photos"]')));
    check('Share opens again', !(await page.evaluate(() => window.__app.isBlocked('share'))));
    await shot(page, tag + '-photos-ready-go-share');
    const leave2 = await page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
    check('…and leaving is free again', leave2 === false);
    const st = await live(page);
    check('all 8 photos are on the card', st.photos.length === before + 8 && st.venue.name === 'Chawla Greens', { n: st.photos.length, venue: st.venue.name });
    await page.click('[data-banner="photos-ready"] .btn--primary');
    await waitStep(page, 'share');
    check('FAM-2 "Go to Share" opens the Share step, and the banner goes', (await stepOf(page)) === 'share' && !(await page.$('[data-banner="photos-ready"]')));
    await goStep(page, 'photos');
    ids = st.photos.map((p) => p.id);
    check('all tiles are back on the Photos step', (await page.$$('.ph-grid .ph-tile')).length === ids.length);
    const keys = await mediaKeys(page, cardId);
    check('media: exactly t, s and l for every photo', JSON.stringify(keys) === JSON.stringify(photoKeys(ids)), { keys: keys.length, want: ids.length * 3 });
  });

  await part(tag + ' photo sheet: every place, the album and the order', async () => {
    await goStep(page, 'photos');
    let st = await live(page);
    // a portrait and a landscape that have no place yet
    const free = st.photos.filter((p) => !st.cover.includes(p.id) && st.invitePhoto !== p.id && ![st.quotePhoto.tall, st.quotePhoto.wide, st.closingPhoto.tall, st.closingPhoto.wide].includes(p.id));
    const P = free.find((p) => p.h > p.w);
    const L = free.find((p) => p.w > p.h);
    const P2 = free.find((p) => p.h > p.w && p !== P);
    await openSheet(page, P.id);
    let sh = await sheetState(page);
    const at = st.photos.findIndex((p) => p.id === P.id) + 1;
    check('the sheet is titled "Photo N of M"', sh.title === 'Photo ' + at + ' of ' + st.photos.length, sh.title);
    check('a free photo: no place is on', !sh.cover.on && !sh.bride.on && !sh.groom.on && !sh.invite.on && sh.quote.mode === 'none' && sh.closing.mode === 'none', sh);
    check('the sheet pushes a history entry', await page.evaluate(() => history.state && history.state.sheet === 1));
    await shot(page, tag + '-photo-sheet', { scroll: true });
    // cover
    const coverBefore = st.cover.slice();
    const pv1 = await (desk ? afterPreview(page, () => page.click(toggleRow('cover'))) : page.click(toggleRow('cover')));
    st = await live(page);
    check('"Use on the cover slideshow" adds it at the end of the cover', JSON.stringify(st.cover) === JSON.stringify([...coverBefore, P.id]), st.cover);
    sh = await sheetState(page);
    check('the sheet says its place ("Cover photo N of N.") and offers "Show it first"', sh.cover.on && sh.cover.hint === 'Cover photo ' + st.cover.length + ' of ' + st.cover.length + '.' && sh.first, sh.cover);
    if (desk) check('preview: the cover slideshow has it', JSON.stringify(pv1.hero) === JSON.stringify(st.cover), pv1.hero);
    await page.click('.ph-sheet [data-action="cover-first"]');
    st = await live(page);
    check('"Show it first" makes it the first slide', st.cover[0] === P.id && st.cover.length === coverBefore.length + 1, st.cover);
    sh = await sheetState(page);
    check('…and says it is also the link picture on WhatsApp', /first on the cover — it is also the picture when the link is sent on WhatsApp/.test(sh.cover.hint) && !sh.first, sh.cover.hint);
    // bride and groom (portraits show only when both have one)
    await page.click(toggleRow('bride'));
    st = await live(page);
    check('"Bride’s photo" sets bride.photo', st.bride.photo === P.id);
    await closeSheet(page);
    await openSheet(page, P2.id);
    sh = await sheetState(page);
    check('another photo: "Bride’s photo" says another photo is the bride’s photo now', !sh.bride.on && /Another photo is the bride’s photo now/.test(sh.bride.hint), sh.bride);
    const pv2 = await (desk ? afterPreview(page, () => page.click(toggleRow('groom'))) : page.click(toggleRow('groom')));
    st = await live(page);
    check('"Groom’s photo" sets groom.photo', st.groom.photo === P2.id);
    if (desk) check('preview: both portraits show above the names', pv2.portraits.length === 2 && pv2.portraits[0] === (await urlOf(page, P.id)) && pv2.portraits[1] === (await urlOf(page, P2.id)), pv2.portraits);
    // big frame
    const pv3 = await (desk ? afterPreview(page, () => page.click(toggleRow('invite'))) : page.click(toggleRow('invite')));
    st = await live(page);
    check('"Photo in the big frame" sets invitePhoto', st.invitePhoto === P2.id);
    if (desk) check('preview: the big frame shows it', pv3.invite === (await urlOf(page, P2.id)), pv3.invite);
    sh = await sheetState(page);
    check('a portrait in a tall place: no warning', sh.tallWarn === '', sh.tallWarn);
    await closeSheet(page);
    // a landscape photo: blessing on both, then only on computers with the portrait on phones
    await openSheet(page, L.id);
    await page.click(toggleRow('invite'));
    sh = await sheetState(page);
    check('a landscape in a tall place: "On phones only the middle of this photo shows."', sh.tallWarn.startsWith('On phones only the middle of this photo shows.'), sh.tallWarn);
    await page.click(toggleRow('invite'));
    sh = await sheetState(page);
    st = await live(page);
    check('turning the big frame off clears it (and the warning)', st.invitePhoto === '' && sh.tallWarn === '', { inv: st.invitePhoto, warn: sh.tallWarn });
    await page.click(pairPill('quotePhoto', 'both'));
    st = await live(page);
    check('blessing "Phones and computers": tall and wide are this photo', st.quotePhoto.tall === L.id && st.quotePhoto.wide === L.id, st.quotePhoto);
    sh = await sheetState(page);
    check('…and a landscape on phones gets the warning', sh.tallWarn !== '', sh.tallWarn);
    await closeSheet(page);
    await openSheet(page, P.id);
    const pvQuote = await (desk ? afterPreview(page, () => page.click(pairPill('quotePhoto', 'tall'))) : page.click(pairPill('quotePhoto', 'tall')));
    st = await live(page);
    check('another photo "Only on phones": tall = it, wide stays the landscape', st.quotePhoto.tall === P.id && st.quotePhoto.wide === L.id, st.quotePhoto);
    await closeSheet(page);
    await openSheet(page, L.id);
    sh = await sheetState(page);
    check('the landscape now reads "Only on computers"', sh.quote.mode === 'wide' && sh.tallWarn === '', sh);
    if (desk) {
      check('preview: phones get the portrait, computers the landscape', pvQuote.quote === (await urlOf(page, P.id)) && pvQuote.quoteWide === (await urlOf(page, L.id)), { quote: pvQuote.quote, wide: pvQuote.quoteWide });
    }
    const badges = await tileBadges(page, L.id);
    check('badge "Blessing on computers"', badges.includes('Blessing on computers'), badges);
    // the last photo: "Only on phones" with nothing else for computers shows on both, and says so
    st = await live(page);
    const closingWas = st.closingPhoto;
    await closeSheet(page);
    for (const id of new Set([closingWas.tall, closingWas.wide].filter(Boolean))) {
      await openSheet(page, id);
      await page.click(pairPill('closingPhoto', 'none'));
      await closeSheet(page);
    }
    st = await live(page);
    check('"Not here" empties the last photo', st.closingPhoto.tall === '' && st.closingPhoto.wide === '', st.closingPhoto);
    await openSheet(page, L.id);
    await page.click(pairPill('closingPhoto', 'tall'));
    sh = await sheetState(page);
    st = await live(page);
    check('"Only on phones" with no photo for computers: shown on both, and the sheet says why', sh.closing.mode === 'both' && sh.closing.msg === 'No other photo is chosen for computers, so this photo shows there too.' && st.closingPhoto.tall === L.id, sh.closing);
    await shot(page, tag + '-photo-sheet-places', { el: '.ph-sheet fieldset[data-role="closingPhoto"]' });
    // the album
    check('the album list: the album and "Not in the photo gallery"', JSON.stringify(sh.albums) === JSON.stringify(['Our Moments', 'Not in the photo gallery']), sh.albums);
    await page.selectOption('.ph-sheet .ph-albumsel select', '');
    st = await live(page);
    check('"Not in the photo gallery" takes it out of the album', st.photos.find((p) => p.id === L.id).album === '');
    await closeSheet(page);
    const lb = await tileBadges(page, L.id);
    check('its badge says "Not in the gallery"', lb.includes('Not in the gallery'), lb);
    await openSheet(page, L.id);
    await page.selectOption('.ph-sheet .ph-albumsel select', st.albums[0].id);
    // the order
    st = await live(page);
    const i0 = st.photos.findIndex((p) => p.id === L.id);
    await page.click('.ph-sheet [data-action="photo-earlier"]');
    st = await live(page);
    sh = await sheetState(page);
    check('"Move earlier" moves it one place up (title follows)', st.photos.findIndex((p) => p.id === L.id) === i0 - 1 && sh.title.startsWith('Photo ' + i0 + ' of'), { at: st.photos.findIndex((p) => p.id === L.id), i0, title: sh.title });
    const tileOrder = await page.$$eval('.ph-grid .ph-tile', (l) => l.map((b) => b.getAttribute('data-photo')));
    check('the grid follows the new order', JSON.stringify(tileOrder) === JSON.stringify(st.photos.map((p) => p.id)), tileOrder);
    await page.click('.ph-sheet [data-action="photo-later"]');
    st = await live(page);
    check('"Move later" moves it back', st.photos.findIndex((p) => p.id === L.id) === i0);
    // the first photo cannot move earlier
    await closeSheet(page);
    await openSheet(page, st.photos[0].id);
    sh = await sheetState(page);
    check('the first photo: "Move earlier" is off, "Move later" on', !sh.earlier && sh.later, sh);
    await closeSheet(page);
    // the phone's Back closes the sheet
    await openSheet(page, L.id);
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('.ph-sheet'));
    check('Back closes the photo sheet and stays on Photos', (await stepOf(page)) === 'photos');
    const saved = await savedState(page, cardId);
    check('every choice is saved', saved && saved.bride.photo === P.id && saved.groom.photo === P2.id && saved.quotePhoto.tall === P.id && saved.quotePhoto.wide === L.id && saved.cover[0] === P.id, saved && { cover: saved.cover, q: saved.quotePhoto });
  });

  await part(tag + ' photo sheet: "Tap on the faces"', async () => {
    await goStep(page, 'photos');
    const st = await live(page);
    const id = st.cover[0];
    await openSheet(page, id);
    await page.$eval('.ph-sheet .ph-focus__img', (el) => el.scrollIntoView({ block: 'center' }));
    await sleep(150);
    const box = await (await page.$('.ph-sheet .ph-focus__img')).boundingBox();
    const tap = async (fx, fy) => {
      if (desk) await page.mouse.click(box.x + box.width * fx, box.y + box.height * fy);
      else await page.touchscreen.tap(box.x + box.width * fx, box.y + box.height * fy);
    };
    const pv = await (desk ? afterPreview(page, () => tap(0.25, 0.3)) : tap(0.25, 0.3));
    let p = (await live(page)).photos.find((x) => x.id === id);
    check('a tap sets the focus point (25%, 30%)', p.focus && Math.abs(p.focus[0] - 25) <= 2 && Math.abs(p.focus[1] - 30) <= 2, p.focus);
    const sh = await sheetState(page);
    check('the crop previews follow it, the point is marked', sh.crop === p.focus[0] + '% ' + p.focus[1] + '%' && sh.dot, sh);
    check('"Saved — this part stays in view."', (await page.textContent('.ph-sheet .ph-focus__msg')) === 'Saved — this part stays in view.');
    if (desk) {
      const want = await urlOf(page, id);
      const styled = pv.styles.filter(([src]) => src === want).map(([, pos]) => pos);
      check('preview: every image of that photo keeps that part in view', styled.length > 0 && styled.every((pos) => pos === p.focus[0] + '% ' + p.focus[1] + '%'), styled);
    }
    await page.focus('.ph-sheet .ph-focus__pick');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowDown');
    const q = (await live(page)).photos.find((x) => x.id === id);
    check('the arrow keys move it by 5', q.focus[0] === p.focus[0] + 5 && q.focus[1] === p.focus[1] + 5, q.focus);
    const label = await page.getAttribute('.ph-sheet .ph-focus__pick', 'aria-label');
    check('the picture says where the point is', label === 'Tap on the faces. Now: ' + q.focus[0] + '% from the left, ' + q.focus[1] + '% from the top. The arrow keys move it.', label);
    await shot(page, tag + '-photo-sheet-focus', { el: '.ph-sheet .ph-focus' });
    await closeSheet(page);
    const tilePos = await page.$eval('.ph-grid__item[data-photo="' + id + '"] .ph-tile__img', (i) => i.style.objectPosition);
    check('the tile shows the same part', tilePos === q.focus[0] + '% ' + q.focus[1] + '%', tilePos);
    await openSheet(page, id);
    await page.click('.ph-sheet [data-action="focus-reset"]');
    p = (await live(page)).photos.find((x) => x.id === id);
    check('"Back to the middle" clears it', p.focus === null);
    await closeSheet(page);
  });

  await part(tag + ' photos: remove, Undo, and the files go only when the bar closes', async () => {
    await goStep(page, 'photos');
    let st = await live(page);
    const id = st.cover[0];
    const at = st.photos.findIndex((p) => p.id === id);
    const was = { cover: st.cover.slice(), bride: st.bride.photo, quote: { ...st.quotePhoto } };
    await openSheet(page, id);
    await page.click('.ph-sheet [data-action="photo-remove"]');
    await waitUndo(page);
    st = await live(page);
    check('the photo leaves the card and every place', !st.photos.some((p) => p.id === id) && !st.cover.includes(id) && st.bride.photo !== id && st.quotePhoto.tall !== id, st);
    check('the Undo bar says "Photo removed."', (await page.textContent('.undo__text')) === 'Photo removed.');
    check('its tile is gone', !(await page.$('.ph-grid__item[data-photo="' + id + '"]')));
    check('its files are still on the phone while Undo shows', (await mediaKeys(page, cardId)).filter((k) => k.startsWith('photo:' + id + ':')).length === 3);
    await shot(page, tag + '-photos-undo');
    await page.click('.undo__btn');
    await page.waitForFunction((pid) => window.__app.card.state.photos.some((p) => p.id === pid), id);
    st = await live(page);
    check('Undo brings it back to its place in the order', st.photos.findIndex((p) => p.id === id) === at, st.photos.findIndex((p) => p.id === id));
    check('…with its places on the card', JSON.stringify(st.cover) === JSON.stringify(was.cover) && st.bride.photo === was.bride && st.quotePhoto.tall === was.quote.tall, { cover: st.cover, bride: st.bride.photo, q: st.quotePhoto });
    check('…and its tile', !!(await page.$('.ph-grid__item[data-photo="' + id + '"]')));
    // removed again, now for good; a shaky double tap on another photo's Remove right after is ignored
    const n = st.photos.length;
    await sleep(800);
    await openSheet(page, id);
    await page.click('.ph-sheet [data-action="photo-remove"]');
    await waitUndo(page);
    const other = (await live(page)).photos[0].id;
    await page.evaluate((pid) => document.querySelector('.ph-grid .ph-tile[data-photo="' + pid + '"]').click(), other);
    await page.waitForSelector('.ph-sheet[data-photo="' + other + '"]');
    // (Remove sits at the end of the sheet: tapped from code at once, as a shaky second tap would come)
    await page.evaluate(() => document.querySelector('.ph-sheet [data-action="photo-remove"]').click());
    await sleep(200);
    st = await live(page);
    check('removed again; a second Remove within 0.7 s (a shaky double tap) removes nothing more', st.photos.length === n - 1 && st.photos.some((p) => p.id === other), st.photos.length);
    await page.click('.undo__close');
    await page.waitForFunction(() => !document.querySelector('.undo__bar'));
    const keys = await waitKeys(page, cardId, (k) => !k.some((x) => x.startsWith('photo:' + id + ':')));
    check('when the bar closes, its three files are deleted', !keys.some((k) => k.startsWith('photo:' + id + ':')), keys.filter((k) => k.includes(id)));
    ids = st.photos.map((p) => p.id);
    check('…and only those', JSON.stringify(keys.filter((k) => k.startsWith('photo:'))) === JSON.stringify(photoKeys(ids)));
  });

  await part(tag + ' albums: add, rename, layout, note, Fix this, remove', async () => {
    await goStep(page, 'photos');
    await page.click('[data-action="add-album"]');
    await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-field') === 'albums.1.title');
    let st = await live(page);
    check('"Add an album" adds an empty album and puts the cursor in its title', st.albums.length === 2 && st.albums[1].title === '' && st.albums[1].layout === 'grid', st.albums);
    check('the new album is shown as "Album 2" until it has a title', (await page.textContent('.ph-album[data-album="' + st.albums[1].id + '"] .ph-album__name')) === 'Album 2');
    await page.type(sel('albums.1.title'), 'Haldi', { delay: 30 });
    check('typing renames it as you type', (await page.textContent('.ph-album[data-album="' + st.albums[1].id + '"] .ph-album__name')) === 'Haldi');
    await page.click('fieldset[data-field="albums.1.layout"] input[value="ribbon"] + .choice__box');
    await page.fill(sel('albums.1.note'), 'Fun in yellow');
    st = await live(page);
    check('title, layout "Moving strip" (ribbon) and note are kept', st.albums[1].title === 'Haldi' && st.albums[1].layout === 'ribbon' && st.albums[1].note === 'Fun in yellow', st.albums[1]);
    const layouts = await page.$$eval('fieldset[data-field="albums.1.layout"] .choice__label', (l) => l.map((x) => x.textContent));
    check('layouts in words: Photo wall / Swipe one by one / Moving strip', JSON.stringify(layouts) === JSON.stringify(['Photo wall', 'Swipe one by one', 'Moving strip']), layouts);
    // two photos into the new album (from their sheets)
    const two = st.photos.slice(0, 2).map((p) => p.id);
    for (const id of two) {
      await openSheet(page, id);
      await page.selectOption('.ph-sheet .ph-albumsel select', st.albums[1].id);
      await closeSheet(page);
    }
    st = await live(page);
    check('photos move into "Haldi" from their sheets', two.every((id) => st.photos.find((p) => p.id === id).album === st.albums[1].id));
    check('the album shows its count ("2 photos")', (await page.textContent('.ph-album[data-album="' + st.albums[1].id + '"] .ph-album__count')) === '2 photos');
    const bHaldi = await tileBadges(page, two[0]);
    check('with two albums the badges name the album', bHaldi.includes('Haldi'), bHaldi);
    if (desk) {
      await waitSaved(page);
      const before = await frontId(page);
      await page.evaluate(() => window.__app.refreshPreview());
      await waitFront(page, before);
      const pv = await previewPhotos(page);
      check('preview: two albums, "Haldi" as a moving strip with its note', pv.chapters.length === 2 && pv.chapters[1].title === 'Haldi' && pv.chapters[1].layout === 'ribbon'
        && pv.chapters[1].note === 'Fun in yellow' && pv.chapters[1].count === 2, pv.chapters);
    }
    await shot(page, tag + '-photos-albums', { el: '.ph-albums' });
    // a title that is too long, found and fixed from "Things to fix" on a later step
    await page.fill(sel('albums.1.title'), 'Haldi ceremony at the family home in Bilaspur');
    check('a too long title shows the counter message at once', /at most 40 letters/.test(await page.$eval(sel('albums.1.title'), (el) => el.closest('.field').querySelector('.field__msg').textContent)));
    await goStep(page, 'design');
    await page.waitForSelector('.stephead__fix:not([hidden])');
    await page.click('.stephead__fix');
    await page.waitForSelector('.sheet--problems [data-problem="albums.1.title"]');
    const where = await page.textContent('.sheet--problems [data-problem="albums.1.title"] .problems__where');
    check('"Things to fix" lists the album title under "Step 4 · Photos"', where === 'Step 4 · Photos', where);
    await page.click('.sheet--problems [data-problem="albums.1.title"] .btn');
    await waitStep(page, 'photos');
    await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-field') === 'albums.1.title');
    const msg = await page.$eval(sel('albums.1.title'), (el) => el.closest('.field').querySelector('.field__msg').textContent);
    check('"Fix this" goes to Photos, focuses the album title and shows the message', /album title “Haldi ceremony at the family home in Bilaspur” is too long — please use at most 40 letters/.test(msg), msg);
    await shot(page, tag + '-photos-fix-album-title');
    await page.fill(sel('albums.1.title'), 'Haldi');
    // remove the album: its photos move to the first album; Undo brings both back
    st = await live(page);
    const haldi = st.albums[1].id;
    await page.click('.ph-album[data-album="' + haldi + '"] [data-action="remove-album"]');
    await waitUndo(page);
    st = await live(page);
    check('"Remove album": the album goes, its photos move to the first album', st.albums.length === 1 && two.every((id) => st.photos.find((p) => p.id === id).album === st.albums[0].id), st.albums);
    const ut = await page.textContent('.undo__text');
    check('the Undo bar says where the photos went', ut === 'Album “Haldi” removed — its photos are now in “Our Moments”.', ut);
    await page.click('.undo__btn');
    await page.waitForFunction(() => window.__app.card.state.albums.length === 2);
    await page.waitForSelector('.ph-album[data-album="' + haldi + '"]');
    st = await live(page);
    check('Undo brings the album and its photos back', st.albums[1].id === haldi && st.albums[1].title === 'Haldi' && two.every((id) => st.photos.find((p) => p.id === id).album === haldi), st.albums);
    await sleep(800);                       // a second Remove within 0.7 s is a shaky double tap: ignored
    await page.click('.ph-album[data-album="' + haldi + '"] [data-action="remove-album"]');
    await waitUndo(page);
    await page.click('.undo__close');
    await page.waitForFunction(() => !document.querySelector('.undo__bar'));
    const saved = await savedState(page, cardId);
    check('saved: one album, every photo in it', saved && saved.albums.length === 1 && saved.photos.every((p) => p.album === saved.albums[0].id || p.album === ''), saved && saved.albums);
  });

  await songFlow(page, tag, cardId);

  check(tag + ': no page errors, console errors, failed requests or CSP violations', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ the song */

async function songFlow(page, tag, cardId) {
  const desk = tag === 'desktop';
  await part(tag + ' song: messages for files that cannot be used', async () => {
    await goStep(page, 'music');
    const head = await page.evaluate(() => ({ h1: document.querySelector('h1').textContent }));
    check('heading "Song"', head.h1 === 'Song', head);
    check('rights reminder "Use only music you are allowed to share."', await page.isVisible('.note:has-text("Use only music you are allowed to share.")'));
    await page.click('.song-where .disclosure__btn');
    const where = await page.textContent('.song-where__text');
    check('"Where do I find my song?"', where === 'Songs from YouTube or music apps can’t be added. Use an MP3 you received on WhatsApp or saved in Downloads (in the picker, look under Audio or Downloads).', where);
    check('the picker takes songs', await page.$eval('[data-action="song-input"]', (i) => /audio\/\*/.test(i.accept) && /\.mp3/.test(i.accept) && !i.multiple));
    await shot(page, tag + '-song-empty');
    for (const kind of ['wav', 'ogg']) {
      await pickSong(page, { kind, name: 'song.' + kind, lm: T0 + 7000 });
      await page.waitForSelector('.song-msg .note', { timeout: 10000 });
      const m = await page.textContent('.song-msg .note__text');
      check(kind.toUpperCase() + ': "This type of song file does not play on many iPhones. Please choose an MP3."', m === 'This type of song file does not play on many iPhones. Please choose an MP3.', m);
      check(kind.toUpperCase() + ': no song is added', (await live(page)).music === null);
      if (kind === 'wav') await shot(page, tag + '-song-wrong-type');
    }
    await pickSong(page, { kind: 'bigmp3', name: 'Wedding song (full).mp3', lm: T0 + 7001 });
    await page.waitForFunction(() => /under 15 MB/.test((document.querySelector('.song-msg .note__text') || {}).textContent || ''), null, { timeout: 20000 });
    const big = await page.textContent('.song-msg .note__text');
    check('more than 15 MB: "This song is 15.2 MB. It must be under 15 MB — an MP3 of a 4-minute song is usually 4–8 MB."', big === 'This song is 15.2 MB. It must be under 15 MB — an MP3 of a 4-minute song is usually 4–8 MB.', big);
    check('…and no song is added', (await live(page)).music === null);
  });

  let mid = null;
  await part(tag + ' song: add a silent MP3, play, pause, "Start the song at"', async () => {
    await goStep(page, 'music');
    await pickSong(page, { kind: 'mp3', seconds: 40, name: 'Shehnai Wedding Tune.mp3', lm: T0 + 7100 });
    await page.waitForSelector('.song-card', { timeout: 20000 });
    let st = await live(page);
    mid = st.music && st.music.id;
    check('state.music: id, name, mp3, audio/mpeg, size, length, start 0', !!mid && st.music.name === 'Shehnai Wedding Tune.mp3' && st.music.ext === 'mp3' && st.music.type === 'audio/mpeg'
      && st.music.size > 600000 && st.music.duration > 39 && st.music.duration < 41 && st.music.start === 0, st.music);
    check('the song’s file is saved', (await mediaKeys(page, cardId)).includes('music:' + mid));
    check('the earlier message is gone', !(await page.$('.song-msg .note')));
    const shown = await page.evaluate(() => ({ name: document.querySelector('.song-name').textContent, meta: document.querySelector('.song-meta').textContent }));
    check('name and length are shown ("Length 0:39")', shown.name === 'Shehnai Wedding Tune.mp3' && /^Length 0:39 · 623(\.\d)? KB$/.test(shown.meta), shown);
    await waitSaved(page);
    // play / pause
    await page.click('[data-action="song-play"]');
    await page.waitForFunction(() => /Pause/.test(document.querySelector('[data-action="song-play"]').textContent), null, { timeout: 5000 });
    await page.waitForFunction(() => /^0:0[1-9]/.test(document.querySelector('.song-time').textContent), null, { timeout: 6000 }).catch(() => {});
    const t1 = await page.textContent('.song-time');
    check('Play plays (the button says Pause, the time runs)', /^0:0[1-9] \/ 0:39$/.test(t1), t1);
    await shot(page, tag + '-song-playing');
    await page.click('[data-action="song-play"]');
    await page.waitForFunction(() => /Play/.test(document.querySelector('[data-action="song-play"]').textContent));
    check('Pause pauses', await page.evaluate(() => window.__played.every((a) => a.paused)));
    // start slider
    for (let i = 0; i < 3; i++) await page.click('[data-action="start-later"]');
    st = await live(page);
    check('+5 s three times: the song starts at 15 s', st.music.start === 15 && (await page.textContent('.song-start__value')) === '0:15', st.music.start);
    await page.click('[data-action="start-earlier"]');
    st = await live(page);
    check('−5 s: 10 s', st.music.start === 10);
    await page.focus(sel('music.start'));
    await page.keyboard.press('ArrowRight');
    st = await live(page);
    const aria = await page.getAttribute(sel('music.start'), 'aria-valuetext');
    check('the slider moves with the keyboard (11 s) and says it in words', st.music.start === 11 && aria === '11 seconds' && (await page.inputValue(sel('music.start'))) === '11', { start: st.music.start, aria });
    check('the slider cannot go past the end of the song', (await page.getAttribute(sel('music.start'), 'max')) === '38');
    await page.click('[data-action="play-from"]');
    await page.waitForFunction(() => /^0:1[1-9]/.test(document.querySelector('.song-time').textContent), null, { timeout: 6000 }).catch(() => {});
    const t2 = await page.textContent('.song-time');
    check('"Play from here" plays from 0:11', /^0:1[1-9] \/ 0:39$/.test(t2), t2);
    await shot(page, tag + '-song-card', { scroll: !desk });
    // leaving the step stops the song
    await goStep(page, 'design');
    await sleep(200);
    check('leaving the step stops the song', await page.evaluate(() => window.__played.length > 0 && window.__played.every((a) => a.paused)));
    await goStep(page, 'music');
    await page.click('[data-action="song-play"]');
    await page.waitForFunction(() => /Pause/.test(document.querySelector('[data-action="song-play"]').textContent));
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(150);
    const stopped = await page.evaluate(() => window.__played.every((a) => a.paused));
    await page.evaluate(() => {
      delete document.visibilityState;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    check('a hidden page stops the song', stopped);
    const saved = await savedState(page, cardId);
    check('the song and its start are saved', saved && saved.music && saved.music.id === mid && saved.music.start === 11, saved && saved.music);
    const pvOk = desk ? await page.evaluate(() => window.__app.previewConfig().musicStart) : 11;
    check('the card config gets musicStart 11', pvOk === 11, pvOk);
  });

  await part(tag + ' song: replace keeps the old one until the new one is saved; remove and Undo', async () => {
    await goStep(page, 'music');
    await pickSong(page, { kind: 'wav', name: 'voice.wav', lm: T0 + 7200 });
    await page.waitForSelector('.song-msg .note');
    let st = await live(page);
    check('a wrong replacement keeps the song (and says why)', st.music && st.music.id === mid && /does not play on many iPhones/.test(await page.textContent('.song-msg .note__text')));
    await pickSong(page, { kind: 'id3', seconds: 20, name: 'Second song.mp3', lm: T0 + 7201 });
    await page.waitForFunction((old) => { const m = window.__app.card.state.music; return m && m.id !== old; }, mid, { timeout: 20000 });
    st = await live(page);
    const mid2 = st.music.id;
    check('"Choose another song" replaces it (start back to 0)', st.music.name === 'Second song.mp3' && st.music.start === 0 && st.music.duration > 19 && st.music.duration < 21, st.music);
    await waitSaved(page);
    let keys = await waitKeys(page, cardId, (k) => !k.includes('music:' + mid));
    check('once saved, the old song’s file is deleted and the new one kept', keys.includes('music:' + mid2) && !keys.includes('music:' + mid), keys.filter((k) => k.startsWith('music:')));
    // remove + Undo
    await page.click('[data-action="remove-song"]');
    await waitUndo(page);
    st = await live(page);
    check('"Remove the song": no song on the card, "Add a song" is back', st.music === null && await page.isVisible('[data-action="add-song"]'));
    check('the Undo bar names it', (await page.textContent('.undo__text')) === '“Second song.mp3” removed.');
    check('its file stays while Undo shows', (await mediaKeys(page, cardId)).includes('music:' + mid2));
    await shot(page, tag + '-song-removed-undo');
    await page.click('.undo__btn');
    await page.waitForSelector('.song-card');
    st = await live(page);
    check('Undo brings the song back', st.music && st.music.id === mid2 && st.music.name === 'Second song.mp3');
    await sleep(800);                       // a second Remove within 0.7 s is a shaky double tap: ignored
    await page.click('[data-action="remove-song"]');
    await waitUndo(page);
    await page.click('.undo__close');
    await page.waitForFunction(() => !document.querySelector('.undo__bar'));
    keys = await waitKeys(page, cardId, (k) => !k.some((x) => x.startsWith('music:')));
    check('when the bar closes the file is deleted', !keys.some((k) => k.startsWith('music:')), keys.filter((k) => k.startsWith('music:')));
    // the final card has a song again
    await pickSong(page, { kind: 'mp3', seconds: 30, name: 'Shehnai.mp3', lm: T0 + 7300 });
    await page.waitForSelector('.song-card', { timeout: 20000 });
    check('a song can be added again', !!(await live(page)).music);
  });
}

/* ------------------------------------------------------------------ 62 photos: the limit of 60 */

async function limitFlow(browser) {
  const { ctx, page, errors } = await freshCard(browser, PHONE, 'limit');
  await part('limit: 62 photos — only 60 fit', async () => {
    await nameCard(page, 'Kavya', 'Rohan', '2027-03-01');
    await page.evaluate(() => window.__app.go('photos'));
    await waitStep(page, 'photos');
    const cardId = await cardIdOf(page);
    await pickPhotos(page, jpegs(62, { w: 240, h: 320, prefix: 'many' }));
    await page.waitForSelector('.ph-progress:not([hidden])', { timeout: 5000 });
    const t = await page.textContent('.ph-progress .progress__text');
    check('progress counts only what fits ("of 60")', /^Preparing photos \d+ of 60 — you can carry on with other steps$/.test(t), t);
    await batchDone(page, 180000);
    const st = await live(page);
    check('60 photos on the card', st.photos.length === 60, st.photos.length);
    const sum = await summaryOf(page);
    check('"Only 60 photos fit. The first 60 were added; 2 were not."', sum === 'Only 60 photos fit. The first 60 were added; 2 were not.', sum);
    check('the card is full: "Add photos" is off and says why', await page.$eval('[data-action="add-photos"]', (b) => b.disabled) && await page.isVisible('.note:has-text("The card holds 60 photos — it is full.")'));
    check('"60 of 60 photos"', (await page.textContent('.ph-count')) === '60 of 60 photos');
    const keys = await mediaKeys(page, cardId);
    check('180 media files (t, s, l of 60 photos)', keys.length === 180 && JSON.stringify(keys) === JSON.stringify(photoKeys(st.photos.map((p) => p.id))), keys.length);
    await shot(page, 'phone-photos-60', { scroll: true });
    // the cover slideshow holds 6 photos
    let cover = (await live(page)).cover;
    for (const p of st.photos.filter((x) => !cover.includes(x.id)).slice(0, 6 - cover.length)) {
      await openSheet(page, p.id);
      await page.click(toggleRow('cover'));
      await closeSheet(page);
    }
    cover = (await live(page)).cover;
    check('six photos on the cover', cover.length === 6, cover);
    const seventh = st.photos.find((p) => !cover.includes(p.id));
    await openSheet(page, seventh.id);
    const sh = await sheetState(page);
    check('a seventh: "Use on the cover slideshow" is off and says the slideshow holds 6', sh.cover.disabled && !sh.cover.on
      && sh.cover.hint === 'The cover slideshow holds 6 photos. Take one off to add this one.', sh.cover);
    await closeSheet(page);
    check('the cover line says "6 photos (up to 6)"', (await page.textContent('.ph-coverline')) === 'Cover slideshow: 6 photos (up to 6).');
    // six albums at most
    for (let i = 1; i < 6; i++) {
      await page.click('[data-action="add-album"]');
      await page.waitForFunction((n) => window.__app.card.state.albums.length === n, i + 1);
      await page.type(sel('albums.' + i + '.title'), 'Album ' + (i + 1));
    }
    check('six albums: "Add an album" is off and says why', await page.$eval('[data-action="add-album"]', (b) => b.disabled)
      && (await page.textContent('.ph-albums__full')) === 'A card can have up to 6 albums.');
    // thumbnails missing (as after opening a backup): made again from the 800 px versions
    const gone = st.photos.slice(0, 3).map((p) => p.id);
    await page.evaluate(([cid, ids]) => new Promise((resolve, reject) => {
      const r = indexedDB.open('wedding-card-maker');
      r.onsuccess = () => {
        const tx = r.result.transaction('media', 'readwrite');
        for (const id of ids) tx.objectStore('media').delete(cid + '/photo:' + id + ':t');
        tx.oncomplete = () => { r.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    }), [cardId, gone]);
    check('three thumbnails deleted from the phone', (await mediaKeys(page, cardId)).length === 177);
    await page.reload();
    await page.waitForSelector('#form[data-step="photos"]');
    await prep(page);
    await page.waitForFunction(() => document.querySelectorAll('.ph-grid .ph-tile__img[src]').length === 60, null, { timeout: 30000 });
    const keys2 = await waitKeys(page, cardId, (k) => k.length === 180, 10000);
    check('after the reload the missing thumbnails are made again, and every tile shows one', keys2.length === 180
      && await page.$$eval('.ph-grid .ph-tile__img', (l) => l.every((i) => i.complete && i.naturalWidth > 0)), keys2.length);
    // 360 × 740: nothing scrolls sideways (the step, the photo sheet, the song)
    await page.setViewportSize(SMALL);
    await sleep(400);
    let over = await noSideScroll(page);
    check('360×740: the Photos step does not scroll sideways', over.length === 0, over);
    await openSheet(page, st.photos[1].id);
    over = await noSideScroll(page);
    check('360×740: the photo sheet does not scroll sideways', over.length === 0, over);
    await shot(page, 'small-photo-sheet', { scroll: true });
    await closeSheet(page);
    await page.evaluate(() => window.__app.go('music'));
    await waitStep(page, 'music');
    await pickSong(page, { kind: 'mp3', seconds: 12, name: 'A very long song file name that a family might really have on the phone.mp3', lm: T0 + 8800 });
    await page.waitForSelector('.song-card', { timeout: 20000 });
    over = await noSideScroll(page);
    check('360×740: the Song step does not scroll sideways', over.length === 0, over);
    await shot(page, 'small-song', { scroll: true });
    // 200 % text (the phone's large text setting): still nothing sideways, the words never cut
    await page.setViewportSize(PHONE);
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; window.dispatchEvent(new Event('resize')); });
    await sleep(300);
    over = await noSideScroll(page);
    check('200 % text: the Song step does not scroll sideways', over.length === 0, over);
    await shot(page, 'phone-200pct-song');
    await page.evaluate(() => window.__app.go('photos'));
    await waitStep(page, 'photos');
    over = await noSideScroll(page);
    check('200 % text: the Photos step does not scroll sideways', over.length === 0, over);
    await shot(page, 'phone-200pct-photos', { el: '.ph-photos' });
    await openSheet(page, st.photos[0].id);
    over = await noSideScroll(page);
    check('200 % text: the photo sheet does not scroll sideways', over.length === 0, over);
    await shot(page, 'phone-200pct-photo-sheet');
    await closeSheet(page);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; window.dispatchEvent(new Event('resize')); });
  });
  check('limit: no page errors, console errors, failed requests or CSP violations', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ another card opened while preparing */

async function switchFlow(browser) {
  const { ctx, page, errors } = await freshCard(browser, PHONE, 'switch');
  await part('switch: opening another card stops the batch; nothing goes to the wrong card', async () => {
    await nameCard(page, 'Isha', 'Kabir', '2027-04-10');
    const cardA = await cardIdOf(page);
    await page.evaluate(() => window.__app.go('photos'));
    await waitStep(page, 'photos');
    await pickPhotosSlowly(page, jpegs(10, { prefix: 'sw', big: true }));
    await page.waitForFunction(() => window.__app.card.state.photos.length >= 2, null, { timeout: 60000 });
    // "My cards" → "Make a new card" while photos are still being prepared
    await page.click('.top__cards');
    await page.waitForSelector('html[data-view="home"]');
    const addedOnHome = await page.evaluate(() => window.__app.card.state.photos.length);
    await page.click('[data-action="new-card"]');
    await waitStep(page, 'couple');
    const cardB = await cardIdOf(page);
    await page.waitForSelector('[data-banner="photos-stopped"]', { timeout: 30000 });
    const text = await page.textContent('[data-banner="photos-stopped"] .banner__text');
    const m = /^Preparing photos for “Isha & Kabir \(bride's side\)” stopped, because another card was opened\. (\d+) photos? (?:was|were) added to it; (\d+) (?:was|were) not — open that card and add (?:it|them) again\.$/.exec(text);
    check('a banner says the batch stopped, how many were added, and that the rest must be added again', !!m, text);
    const added = m ? +m[1] : -1;
    const rest = m ? +m[2] : -1;
    check('added + not added = the 10 picked', added + rest === 10 && added >= addedOnHome, { added, rest, addedOnHome });
    check('the new card has no photos', (await live(page)).photos.length === 0 && (await mediaKeys(page, cardB)).length === 0);
    check('Share is not blocked any more', !(await page.evaluate(() => window.__app.isBlocked('share'))));
    await shot(page, 'phone-photos-stopped-other-card');
    // "Open “…”" goes back to the first card: exactly the photos the banner counted, each complete
    await page.click('[data-banner="photos-stopped"] .btn--primary');
    await page.waitForFunction((id) => window.__app.card && window.__app.card.id === id, cardA);
    await waitSaved(page).catch(() => {});
    const st = await live(page);
    check('"Open …" opens the first card, with the photos that were added', st.photos.length === added, { photos: st.photos.length, added });
    const keys = await mediaKeys(page, cardA);
    check('each photo complete (t, s, l), no leftover files', JSON.stringify(keys) === JSON.stringify(photoKeys(st.photos.map((p) => p.id))), keys);
    check('the banner went away', !(await page.$('[data-banner="photos-stopped"]')));
  });
  check('switch: no page errors, console errors, failed requests or CSP violations', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ the page reloaded while preparing */

async function reloadFlow(browser) {
  const { ctx, page, errors, flags } = await freshCard(browser, DESKTOP, 'reload');
  await part('reload: photos already saved survive; nothing half-saved', async () => {
    await nameCard(page, 'Pooja', 'Nikhil', '2027-05-20');
    const cardId = await cardIdOf(page);
    await goStep(page, 'photos');
    const specs = jpegs(10, { prefix: 'rl', big: true });
    await pickPhotosSlowly(page, specs);
    // reload once 3 photos are saved in the browser (the next one may be half-way: it must leave nothing behind)
    for (let i = 0; i < 600; i++) {
      const rec = (await readCards(page)).find((c) => c.id === cardId);
      if (rec && rec.state.photos.length >= 3) break;
      await sleep(100);
    }
    flags.leave = true;
    flags.reloading = true;
    await page.reload();
    await page.waitForSelector('#form[data-step="photos"]', { timeout: 15000 });
    flags.leave = false;
    await prep(page);
    flags.reloading = false;
    await page.waitForSelector('[data-banner="photos-interrupted"]', { timeout: 10000 });
    const st = await live(page);
    const n = st.photos.length;
    check('the card opens again on Photos with the photos saved before the reload', n >= 3 && n < 10, n);
    check('the places the batch would have filled at its end are filled now (cover, big frame)', st.cover.length > 0 && !!st.invitePhoto, { cover: st.cover, invite: st.invitePhoto });
    const saved = await savedState(page, cardId);
    check('the saved card lists the same photos', saved && saved.photos.length === n);
    const keys = await mediaKeys(page, cardId);
    check('every photo is complete (t, s, l) and no half-saved files are left', JSON.stringify(keys) === JSON.stringify(photoKeys(st.photos.map((p) => p.id))), { keys: keys.length, photos: n });
    const text = await page.textContent('[data-banner="photos-interrupted"] .banner__text');
    check('the family is told: "Adding photos stopped before it was finished … N of 10 photos were added …"', text === 'Adding photos stopped before it was finished (the page was closed). ' + n + ' of 10 photos were added — please add the others again. Photos already on the card are skipped.', text);
    check('nothing is reported as "could not be restored"', !(await page.isVisible('.toast:has-text("could not be restored")')));
    check('Share is not blocked after the reload', !(await page.evaluate(() => window.__app.isBlocked('share'))));
    await shot(page, 'desktop-photos-interrupted');
    await page.click('[data-banner="photos-interrupted"] .btn');
    check('"OK" puts the note away', !(await page.$('[data-banner="photos-interrupted"]')));
    // the family picks the same 10 photos again (the same files: same size and date): the saved ones are
    // skipped as duplicates, the others are added
    await pickPhotos(page, specs);
    await batchDone(page);
    const after = await live(page);
    const sum = await summaryOf(page);
    check('picking the same 10 again adds only the missing ones', after.photos.length === 10, after.photos.length);
    check('"… ' + n + ' were already on the card, so they were skipped."', sum === (10 - n) + ' ' + (10 - n === 1 ? 'photo' : 'photos') + ' added. ' + n + ' ' + (n === 1 ? 'was' : 'were') + ' already on the card, so ' + (n === 1 ? 'it was' : 'they were') + ' skipped.', sum);
  });
  check('reload: no page errors, console errors, failed requests or CSP violations', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ review fixes (UI-2 FIX) */

async function fixesFlow(browser) {
  const { ctx, page, errors } = await freshCard(browser, PHONE, 'fixes');
  await part('fixes: FAM-4 skipped duplicates alone end with a short note on another step, never a warning banner', async () => {
    await nameCard(page, 'Neha', 'Arjun', '2027-04-10');
    await page.evaluate(() => window.__app.go('photos'));
    await waitStep(page, 'photos');
    const first = jpegs(2, { prefix: 'fx' });
    await pickPhotos(page, first);
    await batchDone(page);
    // the same two again and one new (large) photo; the batch ends while the family is on another step
    await pickPhotosSlowly(page, [{ again: first[0].name }, { again: first[1].name }, ...jpegs(1, { prefix: 'fx-new', big: true })]);
    await goStep(page, 'wedding');
    await batchDone(page);
    await page.waitForSelector('.toast:has-text("1 photo added.")', { timeout: 5000 }).catch(() => {});
    const toast = await page.$$eval('.toast', (l) => l.map((t) => t.textContent));
    check('the end is an ordinary note: "1 photo added. 2 were already on the card, so they were skipped."',
      toast.includes('1 photo added. 2 were already on the card, so they were skipped.'), toast);
    check('…no sticky warning banner ("photos-done") on the other step', !(await page.$('[data-banner="photos-done"]')));
    await shot(page, 'phone-photos-dupes-other-step');
    await goStep(page, 'photos');
    check('…and on the Photos step the summary is not a warning', await page.isVisible('.ph-summary .note--ok') && !(await page.isVisible('.ph-summary .note--warn')));
    // a real failure still warns on another step (a HEIC file)
    await pickPhotosSlowly(page, [{ kind: 'heic', name: 'IMG_7001.HEIC', lm: T0 + 7001 }, ...jpegs(1, { prefix: 'fx-more', big: true })]);
    await goStep(page, 'wedding');
    await batchDone(page);
    await page.waitForSelector('[data-banner="photos-done"]', { timeout: 5000 }).catch(() => {});
    const warn = await page.evaluate(() => {
      const b = document.querySelector('[data-banner="photos-done"]');
      return b ? { cls: b.className, text: b.textContent } : null;
    });
    check('…while a photo that could not be opened still gives the warning banner', !!warn && /banner--warn/.test(warn.cls) && /iPhone HEIC/.test(warn.text), warn);
    await page.click('[data-banner="photos-done"] .btn--secondary');
  });

  await part('fixes: FAM-14 the photo sheet at 360×740 with 200 % text keeps most of the screen for the choices', async () => {
    await page.setViewportSize(SMALL);
    await goStep(page, 'photos');
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; window.dispatchEvent(new Event('resize')); });
    await sleep(300);
    const id = (await live(page)).photos[1].id;
    await openSheet(page, id);
    const m = await page.evaluate(() => {
      const sh = document.querySelector('.ph-sheet');
      const r = (sel) => { const e = sh.querySelector(sel); return e ? e.getBoundingClientRect() : null; };
      return {
        vh: window.innerHeight,
        body: r('.sheet__body').height,
        head: r('.sheet__head').height,
        foot: r('.sheet__foot').height,
        footButtons: [...sh.querySelectorAll('.sheet__foot .btn')].map((b) => b.getAttribute('data-action')),
        removeInBody: !!sh.querySelector('.sheet__body [data-action="photo-remove"]'),
        thumb: r('.ph-sheet__thumb').width,
      };
    });
    check('the footer holds only "Done"; "Remove this photo" is at the end of the sheet', JSON.stringify(m.footButtons) === '["photo-done"]' && m.removeInBody, m);
    check('the scrolling choices get at least half of the screen (header ' + Math.round(m.head) + ' px, footer ' + Math.round(m.foot) + ' px)', m.body >= m.vh * 0.5, m);
    check('the small picture next to the title stays small (≤ 52 px)', m.thumb <= 52.5, m.thumb);
    const over = await noSideScroll(page);
    check('…nothing scrolls sideways', over.length === 0, over);
    await shot(page, 'small-200pct-photo-sheet');
    await page.$eval('.ph-sheet .sheet__body', (b) => { b.scrollTop = b.scrollHeight; });
    await sleep(200);
    await shot(page, 'small-200pct-photo-sheet-end');
    // Remove from the end of the sheet still removes the photo (with Undo)
    const before = (await live(page)).photos.length;
    await page.click('.ph-sheet [data-action="photo-remove"]');
    await page.waitForFunction(() => !document.querySelector('.ph-sheet'));
    await waitUndo(page);
    check('"Remove this photo" at the end of the sheet removes it (Undo bar)', (await live(page)).photos.length === before - 1);
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; window.dispatchEvent(new Event('resize')); });
    await page.setViewportSize(PHONE);
  });
  check('fixes: no page errors, console errors, failed requests or CSP violations', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ the app at /card-maker/ */

async function nestedFlow(browser) {
  const { ctx, page, errors } = await freshCard(browser, PHONE, 'nested', NESTED);
  await part('nested: the app at /card-maker/ (photos through the real file input, a song)', async () => {
    await page.evaluate(() => window.__app.go('photos'));
    await waitStep(page, 'photos');
    // bytes made in the page, handed to the real file chooser by Playwright
    const files = await page.evaluate(async () => {
      const out = [];
      for (const [w, h, label] of [[600, 800, 'N1'], [800, 600, 'N2']]) {
        const b = await window.WCMGen.jpeg(w, h, { label });
        const bytes = new Uint8Array(await b.arrayBuffer());
        let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        out.push({ name: label + '.jpg', b64: btoa(s) });
      }
      return out;
    });
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="add-photos"]')]);
    await chooser.setFiles(files.map((f) => ({ name: f.name, mimeType: 'image/jpeg', buffer: Buffer.from(f.b64, 'base64') })));
    await batchDone(page);
    const st = await live(page);
    check('2 photos added under /card-maker/', st.photos.length === 2 && (await page.$$('.ph-grid .ph-tile__img')).length === 2);
    const loaded = await page.$$eval('.ph-grid .ph-tile__img', (l) => l.every((i) => i.complete && i.naturalWidth > 0));
    check('their thumbnails load', loaded);
    await page.evaluate(() => window.__app.go('music'));
    await waitStep(page, 'music');
    await pickSong(page, { kind: 'mp3', seconds: 8, name: 'Short.mp3', lm: T0 + 9900 });
    await page.waitForSelector('.song-card', { timeout: 20000 });
    check('a song is added under /card-maker/', (await page.textContent('.song-name')) === 'Short.mp3');
  });
  check('nested: no page errors, console errors, failed requests or CSP violations', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ run */

(async () => {
  const t0 = Date.now();
  const s1 = await serve(ROOT, PORT);
  const s2 = await serve(REPO, PORT + 1);
  const browser = await chromium.launch();
  try {
    if (runs('phone')) await mainFlow(browser, PHONE);
    if (runs('desktop')) await mainFlow(browser, DESKTOP);
    if (runs('limit') || runs('small')) await limitFlow(browser);
    if (runs('switch')) await switchFlow(browser);
    if (runs('reload')) await reloadFlow(browser);
    if (runs('nested')) await nestedFlow(browser);
    if (runs('fixes')) await fixesFlow(browser);
  } finally {
    await browser.close();
    s1.close();
    s2.close();
  }
  const failed = results.filter((r) => !r.ok);
  console.log('\nScreenshots: ' + SHOTS);
  console.log('ui-2-media: ' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed (' + ((Date.now() - t0) / 1000).toFixed(0) + ' s)');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
