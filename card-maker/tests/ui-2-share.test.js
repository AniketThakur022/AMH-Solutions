// UI-2B tests: the Share step (steps/share.js), backups (backup.js), publishing and private links
// (publish-ui.js), opening a backup or a private link (open-card.js), in headless Chromium.
// Run:  PORT=8836 node card-maker/tests/ui-2-share.test.js     (Playwright + Chromium; never "playwright install")
// Env:  PORT (default 8836): the in-memory publish server (tests/fixtures/mock-api.js) serves card-maker/ on PORT
//       (server mode; http://localhost:PORT is its separate card address when the test turns cardBase on) and
//       tests/serve.js serves the repository root on PORT+1 (the app at /card-maker/, a static host: helper mode).
//       SHOTS: folder for the screenshots (default <tmp>/wcm-ui-2-share-shots).
//       ONLY: some parts only, e.g. ONLY=helper,server (parts: helper, server, errors, split, links, more, narrow,
//       fixes).
// Cards, photos and songs are made in the page through the app's own modules (generated JPEGs from
// tests/fixtures/gen.js, a silent MP3); everything on the Share step is then used through its buttons.
// Fails on page errors, console errors, failed requests (HTTP ≥ 400 or network errors) and any
// securitypolicyviolation — except the deliberate ones each part allows by URL and status (api/health 404 on the
// static host; the failures the mock is told to make; a preview frame's requests aborted when it is retired).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { serve } = require('./serve');
const { startMockApi } = require('./fixtures/mock-api.js');

const PORT = +(process.env.PORT || 8836);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65533) {
  console.error('PORT must be a port number (got ' + process.env.PORT + ')');
  process.exit(1);
}
const ROOT = path.resolve(__dirname, '..');            // card-maker/
const REPO = path.resolve(ROOT, '..');
const BASE = `http://127.0.0.1:${PORT}/`;
const NESTED = `http://127.0.0.1:${PORT + 1}/card-maker/`;
const CARD_BASE = `http://localhost:${PORT}`;
const SHOTS = process.env.SHOTS || path.join(os.tmpdir(), 'wcm-ui-2-share-shots');
fs.mkdirSync(SHOTS, { recursive: true });
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-ui-2-share-'));
const ONLY = String(process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);
const runs = (name) => !ONLY.length || ONLY.includes(name);

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const SMALL = { width: 360, height: 740 };
const CARD = { bride: 'Aditi', groom: 'Vikas', date: '2027-02-14', time: '19:30', venue: 'Chawla Greens', address: 'Mopka Road, Bilaspur' };
const EXPIRY = 'Monday, 14 June 2027';                 // 2027-02-14 + 120 days (the mock's expireDays)
const KEY_RE = /[#&]key=[A-Za-z0-9_-]{43}/;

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

/* ------------------------------------------------------------------ the mock */

let mock = null;
const mockConfig = (v) => mock.configure(v);
const mockCard = (slug) => mock.state().cards.find((c) => c.slug === slug) || null;
const mockLog = () => mock.state().log;

/* ------------------------------------------------------------------ browser helpers */

// every frame: CSP violations become console errors (and so fail the run)
function initScript() {
  document.addEventListener('securitypolicyviolation', (e) => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));
}

function fromPreviewFrame(r) {
  try {
    const f = r.frame();
    return !!f && /^wcm-preview-\d+$/.test(f.name());
  } catch (e) {
    return false;
  }
}

// collects everything that went wrong on a page; allow(re, statuses) permits deliberate failures
// (status 0 = a network error) for URLs matching re
function watch(page, label) {
  const errors = [];
  const rules = [{ re: /\/api\/health$/, statuses: [404] }];
  const allowed = (url, status) => rules.some((r) => r.re.test(url) && (!r.statuses || r.statuses.includes(status)));
  page.on('pageerror', (e) => errors.push(label + ' pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const at = (m.location() && m.location().url) || '';
    if (/^Failed to load resource/.test(m.text()) && rules.some((r) => r.re.test(at))) return;
    errors.push(label + ' console: ' + m.text() + (at ? ' @ ' + at : ''));
  });
  page.on('response', (r) => {
    if (r.status() >= 400 && !allowed(r.url(), r.status())) errors.push(label + ' http ' + r.status() + ' ' + r.url());
  });
  page.on('requestfailed', (r) => {
    const why = (r.failure() || {}).errorText || '';
    if (why === 'net::ERR_ABORTED' && fromPreviewFrame(r)) return;
    // an <audio> stopped while it was still reading the song (the Song step stops its player when it is left)
    if (why === 'net::ERR_ABORTED' && r.resourceType() === 'media') return;
    if (/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(r.url())) return;
    if (allowed(r.url(), 0)) return;
    errors.push(label + ' request failed ' + r.url() + ' ' + why);
  });
  page.on('dialog', (d) => { errors.push(label + ' DIALOG ' + d.message()); d.dismiss().catch(() => {}); });
  return {
    errors,
    allow(re, statuses) {
      const rule = { re, statuses: statuses || null };
      rules.push(rule);
      return () => { const i = rules.indexOf(rule); if (i >= 0) rules.splice(i, 1); };
    },
  };
}

async function newContext(browser, viewport, extra = {}) {
  const phone = viewport.width < 900;
  const ctx = await browser.newContext({
    viewport, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone, acceptDownloads: true,
    ...(extra.userAgent ? { userAgent: extra.userAgent } : {}),
  });
  await ctx.addInitScript(initScript);
  if (extra.init) await ctx.addInitScript(extra.init);
  // WhatsApp is never really opened: its pages answer with an empty page here
  await ctx.route(/^https:\/\/(wa\.me|api\.whatsapp\.com)\//, (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<!DOCTYPE html><title>WhatsApp</title>' }));
  return ctx;
}

const isDesktop = (page) => page.viewportSize().width >= 900;

async function waitStep(page, step) {
  await page.waitForFunction((s) => document.documentElement.getAttribute('data-step') === s
    && document.querySelector('#form[data-step="' + s + '"]'), step, { timeout: 20000 });
}

async function useApp(page) {
  await page.evaluate(async () => {
    const { app } = await import(new URL('builder/app.js', document.baseURI).href);
    window.__app = app;
  });
}

// a new card with the couple's details (through the app's API: the form steps are UI-1's tests)
async function newCardWith(page, f = CARD) {
  await useApp(page);
  await page.evaluate(async (d) => {
    const app = window.__app;
    await app.newCard();
    app.update((s) => {
      s.sender = d.sender || 'bride';
      s.bride.name = d.bride;
      s.groom.name = d.groom;
      s.wedding.date = d.date;
      s.wedding.time = d.time || '';
      s.venue.name = d.venue || '';
      s.venue.address = d.address || '';
    });
    await app.saveNow();
  }, f);
  await waitStep(page, 'couple');
}

async function loadGen(page) {
  if (await page.evaluate(() => !!window.WCMGen)) return;
  await page.addScriptTag({ url: new URL('tests/fixtures/gen.js', page.url()).href });
}

// generated JPEGs, prepared by media.processPhoto and stored like the Photos step does; returns their ids
async function addPhotos(page, n, { label = 'P', hue = 20 } = {}) {
  await loadGen(page);
  return page.evaluate(async ([count, tag, hue0]) => {
    const base = document.baseURI;
    const media = await import(new URL('builder/media.js', base).href);
    const st = await import(new URL('builder/state.js', base).href);
    const app = window.__app;
    const ids = [];
    for (let i = 0; i < count; i++) {
      const portrait = i % 3 !== 2;
      const blob = await window.WCMGen.jpeg(portrait ? 900 : 1400, portrait ? 1200 : 900, { label: tag + (i + 1), hue: (hue0 + i * 53) % 360 });
      const r = await media.processPhoto(blob);
      let entry = null;
      app.update((s) => { entry = st.addPhotoEntry(s, { w: r.w, h: r.h, sig: blob.size + '-' + (Date.now() + i) }); }, { render: false });
      const m = app.card.media;
      await m.set('photo:' + entry.id + ':t', r.t);
      await m.set('photo:' + entry.id + ':s', r.s);
      await m.set('photo:' + entry.id + ':l', r.l);
      ids.push(entry.id);
    }
    app.update((s) => { st.autoAssignPhotos(s); });
    await app.saveNow();
    return ids;
  }, [n, label, hue]);
}

async function addSong(page) {
  await loadGen(page);
  return page.evaluate(async () => {
    const st = await import(new URL('builder/state.js', document.baseURI).href);
    const app = window.__app;
    const blob = new Blob([window.WCMGen.silentMp3(6)], { type: 'audio/mpeg' });
    let id = '';
    app.update((s) => {
      id = st.newId(s, 'm');
      s.music = { id, name: 'our-song.mp3', ext: 'mp3', type: 'audio/mpeg', size: blob.size, duration: 6, start: 0 };
    }, { render: false });
    await app.card.media.set('music:' + id, blob);
    await app.saveNow();
    return id;
  });
}

async function go(page, step) {
  await page.evaluate((s) => window.__app.go(s), step);
  await waitStep(page, step);
}

const stateOf = (page) => page.evaluate(() => JSON.parse(JSON.stringify(window.__app.card.state)));
const infoOf = (page) => page.evaluate(() => window.__app.store.loadPublishInfo(window.__app.card.id));
const textOf = (page, selector) => page.$eval(selector, (el) => el.textContent.replace(/\s+/g, ' ').trim());
// changes one field of the open card through app.update (as a step does)
const setField = (page, field, value) => page.evaluate(([p, v]) => {
  window.__app.update((s) => {
    const parts = p.split('.');
    let o = s;
    for (let i = 0; i < parts.length - 1; i++) o = o[parts[i]];
    o[parts[parts.length - 1]] = v;
  });
}, [field, value]);

async function msgOf(page, field) {
  return page.$eval('[data-field="' + field + '"]', (el) => {
    const box = el.closest('.field, .group');
    const m = box && box.querySelector('.field__msg, .group__msg');
    return m ? m.textContent : null;
  });
}
async function waitMsg(page, field, text) {
  await page.waitForFunction(([f, t]) => {
    const el = document.querySelector('[data-field="' + f + '"]');
    const box = el && el.closest('.field, .group');
    const m = box && box.querySelector('.field__msg, .group__msg');
    return !!m && m.textContent === t;
  }, [field, text], { timeout: 15000 }).catch(() => {});
  return msgOf(page, field);
}
async function waitText(page, selector, re, timeout = 30000) {
  await page.waitForFunction(([sel, src]) => [...document.querySelectorAll(sel)].some((el) => new RegExp(src).test(el.textContent)),
    [selector, re.source], { timeout }).catch(() => {});
  return page.$$eval(selector, (els) => els.map((e) => e.textContent.replace(/\s+/g, ' ').trim()));
}
async function confirmDialog(page) {
  await page.waitForSelector('.sheet--confirm');
  await page.click('.sheet--confirm .sheet__foot .btn:last-child');
  await page.waitForFunction(() => !document.querySelector('.sheet--confirm'));
}

let shotCount = 0;
const strayText = [];
// a screenshot of the screen (scrolled to `selector` first); every screen is also checked for stray
// "null" / "undefined" / "[object Object]" text (a value that should never reach the page)
async function shot(page, name, selector) {
  if (selector) {
    await page.$eval(selector, (el) => el.scrollIntoView({ block: 'start' })).catch(() => {});
  }
  await sleep(350);
  await page.screenshot({ path: path.join(SHOTS, name + '.png') });
  shotCount += 1;
  const stray = await page.evaluate(() => {
    const t = (document.querySelector('#app') ? document.querySelector('#app').innerText : '') + '\n'
      + [...document.querySelectorAll('.sheet, .toast, .banner')].map((e) => e.innerText).join('\n');
    const m = /\b(null|undefined|NaN)\b|\[object Object\]/.exec(t);
    return m ? t.slice(Math.max(0, m.index - 40), m.index + 30) : '';
  }).catch(() => '');
  if (stray) strayText.push(name + ': …' + stray.replace(/\s+/g, ' ') + '…');
}

// sideways scrolling: the whole page, or (with `scope`, e.g. '.sheet') only what is inside that element
async function noSideScroll(page, scope) {
  return page.evaluate((sc) => {
    const w = window.innerWidth;
    const over = [];
    if (!sc && document.documentElement.scrollWidth > w + 1) over.push('document ' + document.documentElement.scrollWidth);
    if (!sc && document.body.scrollWidth > w + 1) over.push('body ' + document.body.scrollWidth);
    const inScope = (sel) => (sc ? [...document.querySelectorAll(sc)].flatMap((root) => [root, ...root.querySelectorAll(sel)]) : [...document.querySelectorAll(sel)]);
    for (const el of inScope('.sheet__panel, .sheet__body, .card')) {
      if (el.matches && el.matches('.sheet__panel, .sheet__body, .card') && el.scrollWidth > el.clientWidth + 1) over.push((el.className || el.tagName) + ' ' + el.scrollWidth + '>' + el.clientWidth);
    }
    for (const el of (sc ? inScope('*') : document.querySelectorAll('#form *, .sheet *'))) {
      const r = el.getBoundingClientRect();
      if (r.width && (r.right > w + 1 || r.left < -1) && getComputedStyle(el).position !== 'fixed') {
        over.push('outside: ' + (el.className || el.tagName) + ' ' + Math.round(r.left) + '…' + Math.round(r.right));
        break;
      }
    }
    return over;
  }, scope || null);
}

/* ------------------------------------------------------------------ zip files (STORE, as zip.js writes them) */

function zipEntries(buf) {
  let i = buf.length - 22;
  while (i >= 0 && buf.readUInt32LE(i) !== 0x06054b50) i--;
  if (i < 0) throw new Error('not a zip');
  const count = buf.readUInt16LE(i + 10);
  let off = buf.readUInt32LE(i + 16);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    const size = buf.readUInt32LE(off + 20);
    const nameLen = buf.readUInt16LE(off + 28);
    const extra = buf.readUInt16LE(off + 30);
    const comment = buf.readUInt16LE(off + 32);
    const local = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nameLen).toString('utf8');
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out.set(name, buf.slice(dataAt, dataAt + size));
    off += 46 + nameLen + extra + comment;
  }
  return out;
}

async function download(page, click) {
  const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 60000 }), click()]);
  const name = dl.suggestedFilename();
  const file = path.join(WORK, Date.now() + '-' + name);
  await dl.saveAs(file);
  return { name, file, entries: zipEntries(fs.readFileSync(file)) };
}

// GET of the API from Node (not through a page): status of a card for a key
async function apiStatus(slug, key) {
  const r = await fetch(BASE + 'api/cards/' + slug, { headers: { 'X-Edit-Key': key } });
  return r.status;
}

// the first card published through the Share step: consent ticked, the code typed when asked
async function publishFirst(page, { code } = {}) {
  await go(page, 'share');
  await page.waitForSelector('[data-action="publish"]');
  if (!(await page.isChecked('[data-field="consent"]'))) await page.check('[data-field="consent"]');
  if (code !== undefined && (await page.$('[data-field="publishCode"]'))) await page.fill('[data-field="publishCode"]', code);
  await page.click('[data-action="publish"]');
  await page.waitForSelector('.sh-guests', { timeout: 60000 });
  return infoOf(page);
}

async function saveChanges(page, doneRe = /Done\. Everyone who has the link now sees the new version\./) {
  await page.waitForSelector('[data-action="save-changes"]', { timeout: 10000 });
  await page.click('[data-action="save-changes"]');
  return waitText(page, '[data-sh="status"] .note', doneRe, 60000);
}

/* ------------------------------------------------------------------ helper mode: backup copy and opening it */

async function helperMode(browser, vp, tag) {
  const ctx = await newContext(browser, vp);
  const page = await ctx.newPage();
  const w = watch(page, tag);
  await page.goto(NESTED);
  await page.waitForSelector('html[data-view="home"] .home');
  await newCardWith(page);
  const photoIds = await addPhotos(page, 3);
  await addSong(page);
  // one more photo that is not used anywhere on the card (no role, no album): it stays on the phone
  const [unusedId] = await addPhotos(page, 1, { label: 'U', hue: 90 });
  await page.evaluate((id) => window.__app.update((s) => {
    const p = s.photos.find((x) => x.id === id);
    p.album = '';
    s.cover = s.cover.filter((x) => x !== id);
    if (s.invitePhoto === id) s.invitePhoto = '';
    for (const k of ['quotePhoto', 'closingPhoto']) for (const side of ['tall', 'wide']) if (s[k][side] === id) s[k][side] = '';
    for (const w of ['bride', 'groom']) if (s[w].photo === id) s[w].photo = '';
  }), unusedId);
  await go(page, 'share');
  await page.waitForSelector('html[data-server="static"]');
  await page.waitForSelector('.sh-helper');
  const helper = await page.evaluate(() => {
    const box = document.querySelector('.sh-helper');
    return {
      title: box.querySelector('.card__title').textContent,
      warn: box.querySelector('[data-sh="helper-warn"] strong') && box.querySelector('[data-sh="helper-warn"] strong').textContent,
      closed: box.querySelectorAll('[aria-expanded="false"], [hidden]').length,
      site: !!box.querySelector('[data-field="siteUrl"]'),
      publish: !!document.querySelector('[data-action="publish"]'),
      backup: !!box.querySelector('[data-action="backup"]'),
      noShare: box.textContent.includes('save the backup copy first, then send the .zip file'),
    };
  });
  check('helper mode: the heading, the bold warning, nothing folded away, no "Get my invitation link"',
    helper.title === 'Your invitation is ready — it needs a web address before you can send it'
    && helper.warn === 'Do not send this file to guests — they need a link, not a file.'
    && helper.closed === 0 && helper.site && !helper.publish && helper.backup && helper.noShare, helper);
  await shot(page, tag + '-helper', '.sh-helper');

  // "Already have a web address for this card?"
  await page.fill('[data-field="siteUrl"]', 'http://our-wedding.example.com');
  await page.press('[data-field="siteUrl"]', 'Tab');
  const bad = await waitMsg(page, 'siteUrl', 'The web address must start with https:// — please check it.');
  const stBad = await stateOf(page);
  await page.fill('[data-field="siteUrl"]', 'https://our-wedding.example.com/');
  await page.press('[data-field="siteUrl"]', 'Tab');
  const ok = await waitMsg(page, 'siteUrl', 'Web address saved.');
  const stOk = await stateOf(page);
  const siteWa = await page.getAttribute('[data-action="site-whatsapp"]', 'href');
  check('siteUrl: a wrong address is not kept (with its message), a right one is saved and gives "Send on WhatsApp" with it',
    bad === 'The web address must start with https:// — please check it.' && stBad.siteUrl === '' && ok === 'Web address saved.'
    && stOk.siteUrl === 'https://our-wedding.example.com/' && !!siteWa && decodeURIComponent(siteWa).includes('https://our-wedding.example.com/'),
  { bad, ok, site: stOk.siteUrl, siteWa });
  await shot(page, tag + '-helper-site', '.sh-site');

  // Save a backup copy (.zip)
  const z = await download(page, () => page.click('.sh-helper [data-action="backup"]'));
  await page.waitForSelector('.sheet--bk .bk-result .note--ok');
  const saying = await textOf(page, '.sheet--bk .bk-result .note--ok');
  const top = z.name.replace(/\.zip$/, '') + '/';
  const names = [...z.entries.keys()];
  const need = ['README.txt', 'card.json', 'website/index.html', 'website/config.js', 'website/send.html', 'website/template.css', 'website/og.jpg']
    .concat(photoIds.flatMap((id) => ['website/photos/' + id + '-800.jpg', 'website/photos/' + id + '-1600.jpg']));
  const missing = need.filter((n) => !z.entries.has(top + n));
  check('Save a backup copy downloads <name>.zip with the website, card.json, the photos, the song and og.jpg',
    /^aditi-vikas-wedding-card-\d{4}-\d{2}-\d{2}\.zip$/.test(z.name) && !missing.length && names.some((n) => /website\/music\/m\d+\.mp3$/.test(n)), { name: z.name, missing });
  check('…"Your phone is saving <name> — usually in Downloads."', saying === 'Your phone is saving ' + z.name + ' — usually in Downloads.', saying);
  const leftOut = await page.$$eval('.sheet--bk .bk-result .note--info', (ns) => ns.map((n) => n.textContent.trim()));
  const beforeNote = await page.$$eval('.sh-helper .note--info', (ns) => ns.map((n) => n.textContent.trim()));
  check('the photo not used on the card is left out — and the step says so before and after saving',
    leftOut.includes('1 photo is not used on the card, so it is not in the backup copy.') && beforeNote.includes('1 photo is not used on the card, so it is not in the backup copy.')
    && !names.some((n) => n.includes('/' + unusedId + '-')), { leftOut, beforeNote });
  const zipped = JSON.parse(z.entries.get(top + 'card.json').toString('utf8'));
  check('card.json in the backup is the card (with its web address, without the unused photo)', zipped.bride.name === 'Aditi' && zipped.siteUrl === 'https://our-wedding.example.com/'
    && zipped.photos.length === 3 && !zipped.photos.some((p) => p.id === unusedId));
  await shot(page, tag + '-backup-sheet');
  await page.click('[data-action="backup-done"]');
  await page.waitForFunction(() => !document.querySelector('.sheet--bk'));
  const focusAfter = await page.evaluate(() => {
    const a = document.activeElement;
    return a ? (a.getAttribute('data-action') || a.tagName) + (a.closest('.sh-helper') ? '@helper' : '') : '';
  });
  check('ENG-6 after the backup sheet closes, the keyboard focus is back on "Save a backup copy (.zip)"', focusAfter === 'backup@helper', focusAfter);
  const last = await page.evaluate(async () => ({ setting: await window.__app.store.getSetting('lastBackup:' + window.__app.card.id), line: document.querySelector('.sh-helper [data-sh="last-backup"]').textContent }));
  check('the backup is recorded (setting lastBackup:<id>) and the step says "Last backup: just now"', typeof last.setting === 'number' && Date.now() - last.setting < 60000 && last.line === 'Last backup: just now', last);
  const original = await stateOf(page);
  original.photos = original.photos.filter((p) => p.id !== unusedId);     // left out of the backup
  check(tag + ' helper: no errors', w.errors.length === 0, w.errors);
  await ctx.close();
  return { file: z.file, original };
}

async function openBackupFile(browser, vp, tag, backup) {
  const ctx = await newContext(browser, vp);
  const page = await ctx.newPage();
  const w = watch(page, tag);
  await page.goto(NESTED);
  await page.waitForSelector('html[data-view="home"] .home');
  await page.waitForSelector('[data-action="home:open-backup"]');
  await shot(page, tag + '-home-actions', '.home__more');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="home:open-backup"]')]);
  await chooser.setFiles(backup.file);
  await waitStep(page, 'couple');
  const toast = await waitText(page, '.toast', /Your backup is open/, 10000);
  await useApp(page);
  const got = await stateOf(page);
  const o = backup.original;
  const pick = (s) => ({
    names: [s.bride.name, s.groom.name], sender: s.sender, date: s.wedding.date, time: s.wedding.time, venue: s.venue, template: s.template,
    siteUrl: s.siteUrl, photos: s.photos.map((p) => [p.id, p.w, p.h, p.sig].join('/')), cover: s.cover, invite: s.invitePhoto,
    music: s.music && [s.music.id, s.music.ext, s.music.size].join('/'), message: s.message, seq: s.seq,
  });
  check('"Open a backup (.zip)" in a fresh browser gives the same card', JSON.stringify(pick(got)) === JSON.stringify(pick(o)), { got: pick(got), want: pick(o) });
  const media = await page.evaluate(() => {
    const app = window.__app;
    const s = app.card.state;
    const keys = s.photos.flatMap((p) => ['photo:' + p.id + ':t', 'photo:' + p.id + ':s', 'photo:' + p.id + ':l']).concat(s.music ? ['music:' + s.music.id] : []);
    return keys.filter((k) => !app.card.media.isLocal(k));
  });
  check('…with every photo (thumbnails made again) and the song on this phone', media.length === 0, media);
  check('…and says so', toast.some((t) => t === 'Your backup is open: “Aditi & Vikas (bride\'s side)”.'), toast);
  await shot(page, tag + '-backup-opened');
  // a file that is not a backup: a plain message, nothing added
  const junk = path.join(WORK, 'not-a-backup.zip');
  fs.writeFileSync(junk, 'this is not a zip file at all');
  await page.evaluate(() => window.__app.showHome());
  await page.waitForSelector('[data-action="home:open-backup"]');
  const before = await page.evaluate(() => window.__app.store.listCards().then((l) => l.length));
  const [chooser2] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="home:open-backup"]')]);
  await chooser2.setFiles(junk);
  const bad = await waitText(page, '.sheet--op .note--error', /backup/, 10000);
  await shot(page, tag + '-backup-not-a-zip');
  const after = await page.evaluate(() => window.__app.store.listCards().then((l) => l.length));
  check('a file that is not a backup: a plain message and no new card',
    bad.some((t) => /not a backup copy|could not be opened as a backup/.test(t)) && after === before, { bad, before, after });
  await page.click('.sheet--op [data-choice="stop"]');
  await page.waitForFunction(() => !document.querySelector('.sheet--op'));
  // FAM-6: the same backup again — asked first, never a silent second card
  const cardsBefore = await page.evaluate(() => window.__app.store.listCards().then((l) => l.length));
  const [chooser3] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="home:open-backup"]')]);
  await chooser3.setFiles(backup.file);
  await page.waitForSelector('.sheet--op [data-choice="open"]', { timeout: 15000 });
  const twinText = await textOf(page, '.sheet--op .op-sheet');
  await shot(page, tag + '-backup-twice');
  await page.click('.sheet--op [data-choice="open"]');
  await waitStep(page, 'couple');
  const cardsAfter = await page.evaluate(() => window.__app.store.listCards().then((l) => l.length));
  check('FAM-6 the same backup opened again: asked first ("This card is already on this phone"), "Open the one on this phone" makes no second card',
    twinText.includes('This card is already on this phone') && twinText.includes('“Aditi & Vikas (bride\'s side)” is already on this phone')
    && cardsAfter === cardsBefore && (await stateOf(page)).bride.name === 'Aditi', { twinText, cardsBefore, cardsAfter });
  await page.evaluate(() => window.__app.showHome());
  const [chooser4] = await Promise.all([page.waitForEvent('filechooser'), page.click('[data-action="home:open-backup"]')]);
  await chooser4.setFiles(backup.file);
  await page.waitForSelector('.sheet--op [data-choice="copy"]', { timeout: 15000 });
  await page.click('.sheet--op [data-choice="copy"]');
  await waitStep(page, 'couple');
  const cardsCopy = await page.evaluate(() => window.__app.store.listCards().then((l) => l.length));
  check('…"Make a second copy" makes one, when the family wants it', cardsCopy === cardsBefore + 1, { cardsBefore, cardsCopy });
  check(tag + ' open backup: no errors', w.errors.length === 0, w.errors);
  await ctx.close();
}

// helper mode on a phone that can share files: "Send this file to the person who will put it online"
async function sendFile(browser, vp, tag) {
  const ctx = await newContext(browser, vp, {
    init: () => {
      window.__shared = [];
      navigator.canShare = (d) => !!(d && Array.isArray(d.files));
      navigator.share = async (d) => {
        window.__shared.push({ files: (d.files || []).map((f) => ({ name: f.name, type: f.type, size: f.size })), title: d.title, text: d.text, url: d.url });
      };
    },
  });
  const page = await ctx.newPage();
  const w = watch(page, tag);
  await page.goto(NESTED);
  await page.waitForSelector('html[data-view="home"] .home');
  await newCardWith(page);
  await addPhotos(page, 1);
  await go(page, 'share');
  await page.waitForSelector('.sh-helper [data-action="send-file"]');
  await page.click('.sh-helper [data-action="send-file"]');
  await page.waitForSelector('[data-action="send-file-now"]');
  await shot(page, tag + '-send-file');
  await page.click('[data-action="send-file-now"]');
  await page.waitForFunction(() => window.__shared.length === 1);
  const shared = await page.evaluate(() => window.__shared[0]);
  check('"Send this file to the person who will put it online" hands the .zip to the share sheet',
    shared.files.length === 1 && /\.zip$/.test(shared.files[0].name) && shared.files[0].type === 'application/zip' && shared.files[0].size > 10000, shared);
  check(tag + ' send file: no errors', w.errors.length === 0, w.errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ server mode: publishing, links, two phones */

async function serverFlow(browser, vp, tag) {
  mockConfig({ reset: true });
  mockConfig({ needsCode: true, publishCode: 'letmein' });
  const ctxA = await newContext(browser, vp);
  const A = await ctxA.newPage();
  const wA = watch(A, tag + ' phone A');
  await A.goto(BASE);
  await A.waitForSelector('html[data-view="home"] .home');
  await newCardWith(A);
  await addPhotos(A, 3);
  await addSong(A);
  await go(A, 'share');
  await A.waitForSelector('html[data-server="server"]');
  await A.waitForSelector('[data-action="publish"]');
  const consent = await textOf(A, '.sh-consent__text');
  check('the consent box has the §8.8 words with the expiry date (wedding + expireDays)',
    consent === 'These photos and details are ours to share, the people in the photos agree, and the card can be opened by anyone with the link until ' + EXPIRY + '.', consent);
  const codeAttrs = await A.$eval('[data-field="publishCode"]', (el) => ['autocapitalize', 'autocorrect', 'spellcheck', 'autocomplete'].map((a) => el.getAttribute(a)));
  check('the invitation code field: autocapitalize none, autocorrect off, spellcheck false, autocomplete off',
    JSON.stringify(codeAttrs) === '["none","off","false","off"]', codeAttrs);
  const says = await A.$$eval('.sh-says__row', (rows) => rows.map((r) => [...r.querySelectorAll('.sh-says__text > span')].map((x) => x.textContent).join(' | ')));
  check('"Please check what the card says": who sends it with its words, the blessing and the cover line with their meanings',
    says.length === 3 && says[0] === 'Sent by | Bride’s family — “…the wedding of our daughter” | Please make sure this is right.'
    && says[1] === 'Blessing at the top | ॥ श्री गणेशाय नमः ॥ | Shri Ganeshaya Namah — a prayer to Lord Ganesha (Hindu)'
    && says[2] === 'Line on the cover | ॥ शुभ विवाह ॥ | Shubh Vivah — “auspicious wedding”', says);
  await shot(A, tag + '-checklist', '.sh-checklist');
  await shot(A, tag + '-get-link', '.sh-get');

  // 1. without consent: nothing is sent
  await A.click('[data-action="publish"]');
  const c1 = await waitMsg(A, 'consent', 'Please tick this box first.');
  check('Get my invitation link without the consent tick: "Please tick this box first." and nothing sent',
    c1 === 'Please tick this box first.' && !mockLog().some((l) => l.method === 'POST'), c1);
  await shot(A, tag + '-consent-needed', '.sh-get');
  // 2. consent, no code
  await A.check('[data-field="consent"]');
  await A.click('[data-action="publish"]');
  const c2 = await waitMsg(A, 'publishCode', 'Please type the invitation code you were given.');
  check('…the invitation code is asked for before anything is sent', c2 === 'Please type the invitation code you were given.' && !mockLog().some((l) => l.method === 'POST'), c2);
  // 3. a wrong code: the server says so
  const off403 = wA.allow(/\/api\/cards$/, [403]);
  await A.fill('[data-field="publishCode"]', 'nope');
  await A.click('[data-action="publish"]');
  const c3 = await waitMsg(A, 'publishCode', 'This invitation code is not right. Please check it and try again.');
  check('…a wrong code: the server\'s 403 code_wrong is shown under the code field',
    c3 === 'This invitation code is not right. Please check it and try again.' && mockLog().some((l) => l.method === 'POST' && l.status === 403), c3);
  await shot(A, tag + '-code-wrong', '.sh-get');
  off403();
  // 4. the right code: progress, blocked steps, then the link
  await A.fill('[data-field="publishCode"]', 'letmein');
  mockConfig({ slowMs: 250 });
  const postsBefore = mockLog().filter((l) => l.method === 'POST').length;
  // ENG-7: a shaky double tap — the first tap shows "Checking…"/progress at once and the second does nothing
  const tapped = await A.$eval('[data-action="publish"]', (b) => {
    b.click();
    const now = document.querySelector('#form [data-action="publish"]');
    const gone = !now || now.hidden;
    b.click();
    return { gone, status: (document.querySelector('#form [data-sh="status"]') || {}).textContent || '' };
  });
  check('ENG-7 "Get my invitation link": at once the button gives way to "Checking the card service…" (no second send)',
    tapped.gone && /Checking the card service|Getting ready|Sending/.test(tapped.status), tapped);
  const prog = await waitText(A, '[data-sh="status"] .progress__text', /^Sending photo \d+ of 3 — keep this screen open$/, 30000);
  const live = await A.$eval('[data-sh="status"] .progress__text', (el) => el.getAttribute('aria-live')).catch(() => null);
  const blocked = await A.evaluate(async () => {
    const went = await window.__app.go('design');
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return { went, prevented: e.defaultPrevented, toast: [...document.querySelectorAll('.toast')].map((t) => t.textContent) };
  });
  check('FAM-11 progress counts the family\'s photos: "Sending photo 2 of 3 — keep this screen open" (aria-live)', prog.some((t) => /^Sending photo [1-3] of 3 — keep this screen open$/.test(t)) && live === 'polite', { prog, live });
  check('…while sending, other steps and leaving the page are blocked', blocked.went === false && blocked.prevented === true
    && blocked.toast.some((t) => t.includes('your card is being sent')), blocked);
  await shot(A, tag + '-sending', '.sh-get');
  await A.waitForSelector('.sh-guests', { timeout: 60000 });
  mockConfig({ slowMs: 0 });
  let info = await infoOf(A);
  const card = mockCard(info.slug);
  const creates = mockLog().filter((l) => l.method === 'POST').length - postsBefore;
  const commits = mockLog().filter((l) => l.method === 'PUT' && l.path === '/api/cards/' + info.slug).length;
  check('ENG-7 …the double tap sent the card once (1 create, 1 commit)', creates === 1 && commits === 1, { creates, commits });
  const remembered = await A.evaluate(() => window.__app.store.getSetting('publishCode'));
  check('published: the card is online (rev 1) and the code is remembered',
    !!card && card.committed && card.rev === 1 && remembered === 'letmein', { slug: info.slug, rev: card && card.rev, remembered });
  const notes = await waitText(A, '.sh-private .note--ok', /Your card is now safe online; keep your private link\./, 5000);
  check('"Your card is now safe online; keep your private link."', notes.includes('Your card is now safe online; keep your private link.'), notes);
  const toastsNow = await A.$$eval('.toast', (l) => l.map((t) => t.textContent));
  check('FAM-9 no toast after the first publish (it covered "Send on WhatsApp"; the page says it)', !toastsNow.some((t) => /safe online/.test(t)), toastsNow);
  await shot(A, tag + '-published', '.sh-guests');
  await shot(A, tag + '-private', '.sh-private');

  // links for guests
  const guest = await textOf(A, '[data-sh="guest-link"]');
  const waHref = await A.getAttribute('[data-action="send-whatsapp"]', 'href');
  const waText = new URL(waHref).searchParams.get('text') || '';
  const personal = await A.getAttribute('[data-action="send-personal"]', 'href');
  const relOk = await A.$$eval('.sh-guests a[target="_blank"]', (as) => as.every((a) => /noopener/.test(a.rel) && /noreferrer/.test(a.rel)));
  check('For guests: the link is the card address', guest === info.url && info.url === BASE + 'c/' + info.slug + '/', { guest, url: info.url });
  check('Send on WhatsApp: wa.me with one message for everyone (no name, the link, no private key)',
    waHref.startsWith('https://wa.me/?text=') && waText.startsWith('🙏 Namaste 🙏\n\nWith great joy, we invite you and your family to the wedding of our daughter')
    && waText.includes('\n' + info.url + '\n') && !/\{name\}|\{link\}|\[Guest|key=/.test(waText) && waText.includes('*Aditi* with *Vikas*'), waText);
  check('Send personal invitations → the send page; every outside link opens with noopener noreferrer', personal === info.sendUrl && relOk, { personal, relOk });
  const [guestPage] = await Promise.all([ctxA.waitForEvent('page'), A.click('[data-action="open-card"]')]);
  const wG = watch(guestPage, tag + ' guest');
  await guestPage.waitForSelector('html[data-ready="1"]', { timeout: 20000 });
  const guestText = await guestPage.evaluate(() => document.body.innerText);
  check('the guest link opens the card', guestPage.url() === info.url && guestText.includes('Aditi') && guestText.includes('Vikas'), guestPage.url());
  check('…with no errors on the card page', wG.errors.length === 0, wG.errors);
  await guestPage.close();

  // the private link: not on the page until "Show my private link"
  const hidden = await A.evaluate((key) => ({ inPage: document.documentElement.outerHTML.includes(key), shown: !!document.querySelector('[data-sh="private-link"]') }), info.editKey);
  await A.click('[data-action="show-private"]');
  await A.waitForSelector('[data-sh="private-link"]');
  const shownLink = await textOf(A, '[data-sh="private-link"]');
  const label = await textOf(A, '.sh-private__label');
  check('the private link is not on the page until "Show my private link"', !hidden.inPage && !hidden.shown, hidden);
  check('…then shown with "Private: anyone with this link can change or delete your card"',
    shownLink === info.editUrl && KEY_RE.test(shownLink) && label === 'Private: anyone with this link can change or delete your card', { shownLink, label });
  await shot(A, tag + '-private-shown', '.sh-private');
  const [waPage] = await Promise.all([ctxA.waitForEvent('page'), A.click('[data-action="save-links"]')]);
  await waPage.waitForLoadState('domcontentloaded').catch(() => {});
  const linksText = new URL(waPage.url()).searchParams.get('text') || '';
  await waPage.close();
  check('Save my links on WhatsApp: the guest link, the send link and the private link marked PRIVATE',
    waPage.url().startsWith('https://wa.me/?text=') && linksText.includes('For guests:\n' + info.url) && linksText.includes('Personal invitations:\n' + info.sendUrl)
    && linksText.includes('PRIVATE — do not forward. Use it to change your card later.\n' + info.editUrl), linksText);

  // changes guests can't see yet: the banner on every step, "Save changes to my link"
  await go(A, 'wedding');
  await A.fill('[data-field="venue.name"]', 'Hotel Kanha');
  await A.waitForSelector('[data-banner="unpublished"]', { timeout: 10000 });
  const banner = await textOf(A, '[data-banner="unpublished"]');
  check('the banner "You have changes guests can\'t see yet — Save changes to my link" on another step',
    banner.startsWith('You have changes guests can’t see yet') && banner.includes('Save changes to my link'), banner);
  await shot(A, tag + '-banner-unpublished');
  await A.click('[data-banner="unpublished"] .btn');
  await waitStep(A, 'share');
  const done = await waitText(A, '[data-sh="status"] .note', /Done\. Everyone who has the link now sees the new version\./, 60000);
  const hiddenAgain = await A.evaluate((key) => ({ inPage: document.documentElement.outerHTML.includes(key), shown: !!document.querySelector('[data-sh="private-link"]') }), info.editKey);
  check('FAM-13 the private link shown once is hidden again after leaving Share and coming back', !hiddenAgain.inPage && !hiddenAgain.shown, hiddenAgain);
  const updToasts = await A.$$eval('.toast', (l) => l.map((t) => t.textContent));
  check('FAM-9 …"Save changes to my link" says "Done…" on the step, not in a toast over it', !updToasts.some((t) => /Done\. Everyone/.test(t)), updToasts);
  check('…it goes to Share and saves: "Done. Everyone who has the link now sees the new version."',
    done.includes('Done. Everyone who has the link now sees the new version.') && mockCard(info.slug).rev === 2
    && mockCard(info.slug).config.venue.name === 'Hotel Kanha' && !(await A.$('[data-banner="unpublished"]')), done);
  await shot(A, tag + '-updated', '.sh-guests');
  info = await infoOf(A);
  const hashes = await A.evaluate(async (cfg) => {
    const st = await import(new URL('builder/state.js', document.baseURI).href);
    const app = window.__app;
    const info2 = await app.store.loadPublishInfo(app.card.id);
    return { mine: st.configHash(st.toEngineConfig(app.card.state, { registry: app.registry, mode: 'site' })), saved: info2.hash, online: st.configHash(cfg) };
  }, mockCard(info.slug).config);
  check('configHash(toEngineConfig(state, site)) equals the hash api.js saved and the hash of the published config',
    hashes.mine === hashes.saved && hashes.saved === hashes.online, hashes);

  // a save that stops half-way, then "Try again" goes on where it stopped
  const newIds = await addPhotos(A, 2, { label: 'N', hue: 200 });
  const failing = 'photos/' + newIds[1] + '-1600.jpg';
  const offFail = wA.allow(new RegExp('/files/' + failing.replace(/[./]/g, '\\$&') + '$'), [0]);
  mockConfig({ failNext: { path: '/api/cards/*/files/' + failing, method: 'PUT', status: 0, times: 3 } });
  await A.waitForSelector('[data-action="save-changes"]');
  await A.click('[data-action="save-changes"]');
  const stopped = await waitText(A, '[data-sh="status"] .note--error', /Sending stopped \(no internet\)\. Your card is safe on this phone\./, 60000);
  const uploads = () => mockLog().filter((l) => l.method === 'PUT' && l.path.includes('/files/'));
  const sentBefore = new Set(uploads().filter((l) => l.status === 200).map((l) => l.path));
  const failedTries = uploads().filter((l) => l.path.endsWith('/files/' + failing)).length;
  check('a failure half-way: "Sending stopped (no internet). Your card is safe on this phone." with Try again',
    stopped.includes('Sending stopped (no internet). Your card is safe on this phone.') && !!(await A.$('[data-action="try-again"]')) && failedTries === 3 && sentBefore.size > 0,
    { stopped, failedTries, sent: [...sentBefore] });
  await shot(A, tag + '-stopped', '.sh-guests');
  await A.click('[data-action="try-again"]');
  const resumed = await waitText(A, '[data-sh="status"] .note', /Done\. Everyone who has the link now sees the new version\./, 60000);
  const resent = uploads().filter((l) => l.status === 200 && sentBefore.has(l.path)).length - sentBefore.size;
  const failingOk = uploads().filter((l) => l.status === 200 && l.path.endsWith('/files/' + failing)).length;
  check('…Try again resumes: files already sent are not sent again', resumed.length > 0 && resent === 0 && failingOk === 1
    && mockCard(info.slug).rev === 3 && Object.keys(mockCard(info.slug).config.photos).includes(newIds[1]), { resent, failingOk, rev: mockCard(info.slug).rev });
  offFail();

  // Make a new private link: the old one stops working
  info = await infoOf(A);
  const oldKey = info.editKey;
  await A.click('[data-action="rotate"]');
  await A.waitForSelector('.sheet--confirm');
  await shot(A, tag + '-rotate-confirm');
  await confirmDialog(A);
  await A.waitForFunction((k) => {
    const el = document.querySelector('[data-sh="private-link"]');
    return !!el && !el.textContent.includes(k) && /#key=/.test(el.textContent);
  }, oldKey, { timeout: 20000 });
  const rotated = await infoOf(A);
  const st = { old: await apiStatus(info.slug, oldKey), now: await apiStatus(info.slug, rotated.editKey) };
  check('Make a new private link: a new link is shown and the old one stops working', rotated.editKey !== oldKey && st.old === 404 && st.now === 200, st);
  await A.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-action') === 'copy-private', null, { timeout: 3000 }).catch(() => {});
  const focusRot = await A.evaluate(() => (document.activeElement ? document.activeElement.getAttribute('data-action') || document.activeElement.tagName : ''));
  check('ENG-6 after "Make a new private link" the keyboard focus is on "Copy private link" (not lost)', focusRot === 'copy-private', focusRot);
  await shot(A, tag + '-rotated', '.sh-private');
  check(tag + ' phone A (publishing): no errors', wA.errors.length === 0, wA.errors);
  return { ctxA, A, wA, slug: info.slug };
}

async function twoPhones(browser, vp, tag, { ctxA, A, wA, slug }) {
  const infoA = await infoOf(A);
  // phone B opens the private link (?edit=…#key=…), with visible progress
  const ctxB = await newContext(browser, vp);
  const B = await ctxB.newPage();
  const wB = watch(B, tag + ' phone B');
  mockConfig({ slowMs: 300 });
  await B.goto(infoA.editUrl);
  const opening = await waitText(B, '.op-start .progress__text', /^Opening your card — getting \d+ of \d+ photos$/, 20000);
  const openingLive = await B.$eval('.op-start .progress__text', (el) => el.getAttribute('aria-live')).catch(() => null);
  const keyGoneAtOnce = !/key=|edit=/.test(B.url());
  await shot(B, tag + '-start-progress');
  mockConfig({ slowMs: 0 });
  check('opening a private link shows "Opening your card — getting 12 of 40 photos" (aria-live), the key already out of the address',
    opening.some((t) => /^Opening your card — getting \d+ of \d+ photos$/.test(t)) && openingLive === 'polite' && keyGoneAtOnce, { opening, openingLive, keyGoneAtOnce });
  await waitStep(B, 'share');
  await B.waitForSelector('.sh-guests');
  await useApp(B);
  const idB = await B.evaluate(() => window.__app.card.id);
  const toastB = await waitText(B, '.toast', /Your card is open on this phone/, 10000);
  const addr = B.url();
  check('a private link opens the card on another phone, on its Share step, and says what to do',
    toastB.includes('Your card is open on this phone. Changes go online only when you tap “Save changes to my link”.'), toastB);
  check('…the address bar has no key (or edit=) afterwards', addr === BASE && !/key=|edit=/.test(addr), addr);
  const remote = await B.evaluate(() => {
    const app = window.__app;
    const s = app.card.state;
    return { photos: s.photos.length, small: s.photos.every((p) => app.card.media.isLocal('photo:' + p.id + ':s')), large: s.photos.filter((p) => app.card.media.isLocal('photo:' + p.id + ':l')).length };
  });
  check('…its photos are on phone B (800 px now, 1600 px only when a backup needs them)', remote.photos === 5 && remote.small && remote.large === 0, remote);
  await shot(B, tag + '-phone-b-opened', '.sh-guests');

  // privacy: no entry of B's history keeps the private key
  const walk = await B.evaluate(async () => {
    const seen = [location.href];
    const n = history.length;
    for (let i = 0; i < n - 1; i++) {
      // the app's first entry is "My cards" (the tab's own blank page lies before it)
      if (history.state && history.state.v === 'home') break;
      const was = location.href + '|' + JSON.stringify(history.state);
      history.back();
      await new Promise((r) => setTimeout(r, 300));
      if (location.href + '|' + JSON.stringify(history.state) === was) break;
      seen.push(location.href);
    }
    return { n, seen };
  });
  check('no history entry of phone B keeps the key or edit= (history.length ' + walk.n + ')', walk.seen.length > 1 && walk.seen.every((u) => !/key=|edit=/.test(u)), walk);
  await go(B, 'share');
  await B.waitForSelector('.sh-guests');

  // conflict: B saves first, then A → "This card was changed on another phone on …"
  await setField(B, 'venue.address', 'Link Road, Bilaspur');
  await saveChanges(B);
  await setField(A, 'wedding.city', 'Bilaspur');
  await A.waitForSelector('[data-action="save-changes"]');
  await A.click('[data-action="save-changes"]');
  const conflictRe = /^This card was changed on another phone on \d{1,2} [A-Z][a-z]{2} at \d{1,2}:\d{2} [AP]M\.$/;
  const conflict = await waitText(A, '[data-sh="conflict"] .note', conflictRe, 30000);
  check('409 changed: "This card was changed on another phone on 3 Dec at 6:42 PM." with both choices',
    conflict.some((t) => conflictRe.test(t)) && !!(await A.$('[data-action="load-latest"]')) && !!(await A.$('[data-action="replace-mine"]')), conflict);
  await shot(A, tag + '-conflict', '[data-sh="conflict"]');
  // Load the latest version (A has changes guests can't see: asked first, with a backup offered)
  await A.click('[data-action="load-latest"]');
  await A.waitForSelector('.sheet--confirm [data-action="backup-first"]');
  const ask = await textOf(A, '.sheet--confirm .dialog__text');
  await shot(A, tag + '-load-latest-confirm');
  await A.click('.sheet--confirm .sheet__foot .btn:last-child');
  const loaded = await waitText(A, '.toast', /This phone now has the latest version of your card\./, 30000);
  const sA = await stateOf(A);
  check('Load the latest version: asked first (with "Save a backup copy first"), then this phone has the other phone\'s card',
    ask.startsWith('The card from the other phone will replace the card on this phone.') && loaded.length > 0
    && sA.venue.address === 'Link Road, Bilaspur' && sA.wedding.city === '' && !(await A.$('[data-sh="conflict"]')), { ask, address: sA.venue.address, city: sA.wedding.city });

  // the same new photo id on both phones → "Replace it with mine" gives A's photo a fresh id
  const [idA] = await addPhotos(A, 1, { label: 'A', hue: 300 });
  const [idOnB] = await addPhotos(B, 1, { label: 'B', hue: 120 });
  const sigA = (await stateOf(A)).photos.find((p) => p.id === idA).sig;
  await saveChanges(B);
  await A.waitForSelector('[data-action="save-changes"]');
  await A.click('[data-action="save-changes"]');
  await A.waitForSelector('[data-action="replace-mine"]', { timeout: 30000 });
  const putsBefore = mockLog().filter((l) => l.method === 'PUT' && l.path === '/api/cards/' + slug).length;
  await A.click('[data-action="replace-mine"]');
  await A.waitForSelector('.sheet--confirm');
  const askReplace = await textOf(A, '.sheet--confirm .sheet__panel');
  await shot(A, tag + '-replace-confirm');
  // "Cancel" first: nothing is sent
  await A.click('.sheet--confirm .sheet__foot .btn:first-child');
  await A.waitForFunction(() => !document.querySelector('.sheet--confirm'));
  const putsCancel = mockLog().filter((l) => l.method === 'PUT' && l.path === '/api/cards/' + slug).length;
  check('FAM-8 "Replace it with mine" asks first ("…will no longer be seen by guests"); Cancel sends nothing',
    /^Put this phone’s card online\?/.test(askReplace) && /The changes made on the other phone on \d{1,2} [A-Z][a-z]{2} at \d{1,2}:\d{2} [AP]M will no longer be seen by guests\./.test(askReplace)
    && putsCancel === putsBefore && !!(await A.$('[data-sh="conflict"]')), { askReplace, putsBefore, putsCancel });
  await A.click('[data-action="replace-mine"]');
  await confirmDialog(A);
  const replaced = await waitText(A, '[data-sh="status"] .note', /Done\. Everyone who has the link now sees the new version\./, 60000);
  const after = await A.evaluate((sig) => {
    const app = window.__app;
    const s = app.card.state;
    const mine = s.photos.find((p) => p.sig === sig);
    const id = mine ? mine.id : '';
    const pv = app.previewConfig();
    return {
      id, ids: s.photos.map((p) => p.id),
      local: ['t', 's', 'l'].every((v) => app.card.media.isLocal('photo:' + id + ':' + v)),
      thumb: app.card.media.url('photo:' + id + ':t'),
      preview: !!(pv && pv.photos[id] && /^blob:/.test(pv.photos[id].s)),
      conflictBox: !!document.querySelector('[data-sh="conflict"]'),
    };
  }, sigA);
  const online = mockCard(slug);
  const onlinePhoto = online.state.photos.find((p) => p.id === after.id);
  check('the same new photo id on two phones: B kept it, A\'s photo got a fresh id when replacing', idA === idOnB && !!after.id && after.id !== idA, { idA, idOnB, after: after.id });
  check('…A\'s card shows the renamed photo (media under the new id, thumbnail, preview) and no conflict is left',
    replaced.length > 0 && after.local && /^blob:/.test(after.thumb) && after.preview && !after.conflictBox, after);
  check('…the online card is A\'s, with A\'s photo under the new id', !!onlinePhoto && onlinePhoto.sig === sigA && Object.keys(online.config.photos).includes(after.id),
    { online: online.state.photos.map((p) => p.id + '/' + p.sig) });
  // the Photos step shows every photo under its id (its pictures come from media.url)
  await go(A, 'photos');
  await sleep(800);
  const imgs = await A.$$eval('#form img', (list) => list.map((i) => ({ src: i.getAttribute('src') || '', ok: i.complete && i.naturalWidth > 0 })));
  const thumbs = await A.evaluate(() => window.__app.card.state.photos.map((p) => window.__app.card.media.url('photo:' + p.id + ':t')));
  check('…the Photos step shows every photo after the rename', thumbs.every((u) => imgs.some((i) => i.src === u && i.ok)), { imgs: imgs.length, broken: imgs.filter((i) => !i.ok).length });
  await shot(A, tag + '-photos-after-replace');
  await go(A, 'share');

  // B opens the card again: the quiet check offers the version A put online
  await B.reload();
  await waitStep(B, 'share');
  await useApp(B);
  await B.waitForSelector('[data-banner="newer-version"]', { timeout: 20000 });
  const newer = await textOf(B, '[data-banner="newer-version"]');
  check('a card with a link, opened: the quiet check offers a newer version from another phone',
    /^A newer version of this card was saved on another phone on \d{1,2} [A-Z][a-z]{2} at \d{1,2}:\d{2} [AP]M\./.test(newer) && newer.includes('Load the latest version'), newer);
  await shot(B, tag + '-banner-newer');
  await B.click('[data-banner="newer-version"] .btn--primary');
  await waitText(B, '.toast', /This phone now has the latest version of your card\./, 30000);
  const sB = await stateOf(B);
  check('…Load the latest version (no changes on this phone: no question) brings A\'s card, renamed photo included',
    sB.photos.some((p) => p.id === after.id && p.sig === sigA) && !(await B.$('[data-banner="newer-version"]')), sB.photos.map((p) => p.id));
  await setField(B, 'wedding.timeText', '7 PM onwards');
  await saveChanges(B);
  // A has a change of its own (not sent yet) when it learns of B's newer version: one banner, not two
  await setField(A, 'wedding.city', 'Raipur');
  await A.evaluate(() => window.__app.saveNow());
  await A.reload();
  await waitStep(A, 'share');
  await useApp(A);
  await A.waitForSelector('[data-banner="newer-version"]', { timeout: 20000 });
  await sleep(700);                                     // the changes banner is worked out after a short wait
  const banners = await A.$$eval('[data-banner]', (l) => l.map((b) => b.getAttribute('data-banner') + ': ' + b.textContent.replace(/\s+/g, ' ').trim()));
  check('FAM-3 a newer version and this phone\'s own changes: one banner (it says both), not two with competing buttons',
    banners.length === 1 && banners[0].startsWith('newer-version: A newer version of this card was saved on another phone')
    && banners[0].includes('This phone has changes guests can’t see yet, too.'), banners);
  await shot(A, tag + '-banner-newer-and-mine');
  await A.click('[data-banner="newer-version"] .btn--secondary');
  await A.waitForSelector('[data-banner="unpublished"]', { timeout: 5000 }).catch(() => {});
  check('…"Not now" puts it away and "You have changes guests can\'t see yet" comes back', !(await A.$('[data-banner="newer-version"]')) && !!(await A.$('[data-banner="unpublished"]')));
  // saving them now meets the other phone's version: the conflict, then "Load the latest version" (asked first)
  await A.click('[data-action="save-changes"]');
  await A.waitForSelector('[data-action="load-latest"]', { timeout: 30000 });
  await A.click('[data-action="load-latest"]');
  await A.waitForSelector('.sheet--confirm [data-action="backup-first"]');
  await A.click('.sheet--confirm .sheet__foot .btn:last-child');
  await waitText(A, '.toast', /This phone now has the latest version of your card\./, 30000);
  const sA2 = await stateOf(A);
  check('…and the other way round', sA2.wedding.timeText === '7 PM onwards' && sA2.wedding.city === '', { timeText: sA2.wedding.timeText, city: sA2.wedding.city });

  // A makes a new private link: B's old one stops working, but the card is still online for guests
  await A.click('[data-action="rotate"]');
  await confirmDialog(A);
  await waitText(A, '.toast', /Your new private link is shown below/, 20000);
  const newLink = (await infoOf(A)).editUrl;
  const off404 = wB.allow(new RegExp('/api/cards/' + slug + '$'), [404]);
  const offHead = wB.allow(new RegExp('/c/' + slug + '/template\\.css$'), [404]);
  const offKey = wB.allow(new RegExp('/api/cards/' + slug + '/key$'), [404]);
  // FAM-1: B (still showing its old private link) taps "Make a new private link": it is told plainly, and
  // from then on its dead link is never shown, copied or sent
  const oldKeyB = (await infoOf(B)).editKey;
  await B.click('[data-action="rotate"]');
  await B.waitForSelector('.sheet--confirm');
  await B.click('.sheet--confirm .sheet__foot .btn:last-child');
  await B.waitForFunction(() => [...document.querySelectorAll('.sheet--confirm .dialog__text')].some((p) => /^A new private link/.test(p.textContent)), null, { timeout: 20000 }).catch(() => {});
  const rotTold = await textOf(B, '.sheet--confirm .dialog__text');
  await shot(B, tag + '-rotate-dead-key');
  await B.click('.sheet--confirm .sheet__foot .btn');
  await B.waitForFunction(() => !document.querySelector('.sheet--confirm'));
  await B.waitForSelector('[data-sh="private-dead"]', { timeout: 10000 });
  const deadB = await B.evaluate((k) => ({
    key: document.documentElement.outerHTML.includes(k),
    actions: ['show-private', 'copy-private', 'save-links', 'another-phone', 'rotate', 'remove-online'].filter((a) => document.querySelector('[data-action="' + a + '"]')),
    note: (document.querySelector('[data-sh="private-dead"]') || {}).textContent || '',
  }), oldKeyB);
  check('FAM-1 "Make a new private link" on a phone whose link stopped working says so plainly (not silently)',
    rotTold.startsWith('A new private link for this card was made on another phone'), rotTold);
  check('FAM-1 …then the dead private link is not offered: no Show / Copy / Save on WhatsApp / Continue / Make new / Remove, not in the page',
    !deadB.key && deadB.actions.length === 0 && deadB.note.startsWith('The private link on this phone no longer works, so it is not shown here.'), deadB);
  await shot(B, tag + '-private-dead', '.sh-private');
  await B.reload();
  await waitStep(B, 'share');
  await useApp(B);
  await B.waitForSelector('[data-banner="link-problem"]', { timeout: 20000 });
  const moved = await textOf(B, '[data-banner="link-problem"]');
  await B.waitForSelector('[data-sh="key-moved"]');
  check('the other phone\'s private link stopped working (a new one was made): explained, the guest link still offered',
    moved.startsWith('A new private link for this card was made on another phone') && moved.includes('Paste my new private link')
    && !moved.includes('Get a new link') && !!(await B.$('.sh-guests [data-action="send-whatsapp"]')), moved);
  check('FAM-1 …after a reload too, the old private link is nowhere on the page and cannot be sent',
    !(await B.evaluate((k) => document.documentElement.outerHTML.includes(k), oldKeyB)) && !(await B.$('[data-action="save-links"]')) && !!(await B.$('[data-sh="private-dead"]')));
  await shot(B, tag + '-banner-key-moved');
  await shot(B, tag + '-key-moved-step', '[data-sh="key-moved"]');
  // "Paste my new private link" → B takes over the new key (its own copy is kept: nothing to replace)
  await B.click('[data-action="paste-new"]');
  await B.waitForSelector('.sheet--op [data-field="privateLink"]');
  await B.fill('.sheet--op [data-field="privateLink"]', newLink);
  await B.click('.sheet--op [data-action="open-link"]');
  await B.waitForFunction(() => !document.querySelector('.sheet--op'), null, { timeout: 30000 });
  await waitStep(B, 'share');
  await useApp(B);
  await B.waitForFunction(() => !document.querySelector('[data-banner="link-problem"]') && !document.querySelector('[data-sh="key-moved"]'), null, { timeout: 20000 });
  const bInfo = await infoOf(B);
  check('…"Paste my new private link" gives phone B the new key', bInfo.editUrl === newLink && (await apiStatus(slug, bInfo.editKey)) === 200, bInfo.editUrl === newLink);

  // Remove my card from the internet (type the bride's first name)
  await A.click('[data-action="remove-online"]');
  await A.waitForSelector('.sheet--sh-remove');
  await A.fill('[data-field="removeName"]', 'Vikas');
  const disabledWrong = await A.$eval('[data-action="remove-confirm"]', (b) => b.disabled);
  const rmHint = await A.$eval('[data-field="removeName"]', (el) => (el.closest('.field').querySelector('.field__hint') || {}).textContent);
  check('FAM-12 the hint does not ask for an exact match (any letter case works)', rmHint === 'Capital or small letters — both are fine.', rmHint);
  await shot(A, tag + '-remove-sheet');
  await A.fill('[data-field="removeName"]', 'aditi');
  const enabled = await A.$eval('[data-action="remove-confirm"]', (b) => !b.disabled);
  await A.click('[data-action="remove-confirm"]');
  const removed = await waitText(A, '.toast', /Your card was removed from the internet\. It is still on this phone\./, 30000);
  await A.waitForSelector('[data-action="publish"]');
  await A.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-action') === 'publish', null, { timeout: 3000 }).catch(() => {});
  const focusRm = await A.evaluate(() => (document.activeElement ? document.activeElement.getAttribute('data-action') || document.activeElement.tagName : ''));
  check('ENG-6 after "Remove from the internet" the keyboard focus is on "Get my invitation link"', focusRm === 'publish', focusRm);
  const still = await A.evaluate(async () => (await window.__app.store.listCards()).some((c) => c.id === window.__app.card.id));
  check('Remove my card from the internet: only after typing the bride\'s name; the card is gone online and stays on this phone',
    disabledWrong && enabled && removed.length > 0 && !mockCard(slug) && still, { disabledWrong, enabled, removed, still });
  await shot(A, tag + '-removed', '.sh-checklist');
  // B opens the card again: it is no longer online — said plainly, and its dead link is not offered
  await B.reload();
  await waitStep(B, 'share');
  await useApp(B);
  await B.waitForSelector('[data-banner="link-problem"]', { timeout: 20000 });
  const problem = await textOf(B, '[data-banner="link-problem"]');
  await B.waitForSelector('.sh-linkgone [data-sh="removed"]');
  check('the other phone opens a card that was removed: explained ("Get a new link"), no dead link to send',
    problem.startsWith('This card was removed from the internet (on another phone).') && problem.includes('Get a new link')
    && !(await B.$('.sh-guests')) && !(await B.$('.sh-private')) && !!(await B.$('.sh-linkgone [data-action="get-new-link"]')), problem);
  await shot(B, tag + '-banner-link-problem');
  await shot(B, tag + '-link-removed-step', '.sh-linkgone');
  // "Get a new link": this phone forgets the old one; the first-publish screen comes back
  await B.click('.sh-linkgone [data-action="get-new-link"]');
  await confirmDialog(B);
  await B.waitForSelector('[data-action="publish"]');
  check('…"Get a new link" forgets the old link (the next publish makes a new one)', (await infoOf(B)) === null && !(await B.$('[data-banner="link-problem"]')));
  offHead();
  off404();
  offKey();
  check(tag + ' phone A: no errors', wA.errors.length === 0, wA.errors);
  check(tag + ' phone B: no errors', wB.errors.length === 0, wB.errors);
  await ctxB.close();
  await ctxA.close();
}

/* ------------------------------------------------------------------ messages for the things that go wrong */

async function errorCases(browser, vp, tag) {
  mockConfig({ reset: true });
  const ctx = await newContext(browser, vp);
  const page = await ctx.newPage();
  const w = watch(page, tag);
  await page.goto(BASE);
  await page.waitForSelector('html[data-view="home"] .home');
  await newCardWith(page);
  await addPhotos(page, 3);
  // FAM-5: the page is closed half-way through the first send (a phone that puts the browser away):
  // on the next visit the tick is still there and the step says the sending stopped, with Try again
  await go(page, 'share');
  await page.waitForSelector('[data-action="publish"]');
  await page.check('[data-field="consent"]');
  mockConfig({ slowMs: 400 });
  const offAbort = w.allow(/\/api\/cards/, [0]);
  await page.click('[data-action="publish"]');
  await waitText(page, '[data-sh="status"] .progress__text', /^Sending photo/, 30000);
  await page.evaluate(() => window.__app.unblock('sending'));          // no "Leave site?" question: the page just goes
  await page.reload();
  mockConfig({ slowMs: 0 });
  await waitStep(page, 'share');
  await useApp(page);
  const stoppedNote = await waitText(page, '[data-sh="status"] .note', /did not finish last time/, 15000);
  const ticked = await page.isChecked('[data-field="consent"]');
  await shot(page, tag + '-stopped-after-reload', '.sh-get');
  check('FAM-5 after a reload in the middle of sending: "Sending your card did not finish last time…", the tick is kept, one button to go on',
    stoppedNote.some((t) => t.startsWith('Sending your card did not finish last time (for example, the page was closed). Your card is safe on this phone')) && ticked
    && !(await page.$('[data-action="try-again"]')) && (await page.isVisible('[data-action="publish"]')), { stoppedNote, ticked });
  await page.click('[data-action="publish"]');
  await page.waitForSelector('.sh-guests', { timeout: 60000 });
  offAbort();
  const info = await infoOf(page);
  const slug = info.slug;
  const keptTick = await page.evaluate((id) => window.__app.store.getSetting('consent:' + id), await page.evaluate(() => window.__app.card.id));
  check('…Try again goes on and the card is online (one card, committed); the kept tick is forgotten once online',
    !!mockCard(slug) && mockCard(slug).committed && mock.state().cards.length === 1 && keptTick == null, { cards: mock.state().cards.length, keptTick });
  const commit = new RegExp('/api/cards/' + slug + '$');
  // 413 / 429 / 507: their friendly sentence, as is
  const cases = [[413, 'This file is too big for the server.'], [429, 'Too many tries — please wait 10 minutes and try again.'], [507, 'The card service is full right now. Please try again later.']];
  for (const [status, text] of cases) {
    const off = w.allow(commit, [status]);
    await setField(page, 'venue.address', 'Address ' + status);
    mockConfig({ failNext: { path: '/api/cards/' + slug, method: 'PUT', status } });
    await page.waitForSelector('[data-action="save-changes"]');
    await page.click('[data-action="save-changes"]');
    const got = await waitText(page, '[data-sh="status"] .note--error', new RegExp('^' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'), 20000);
    check(status + ': "' + text + '"', got.includes(text), got);
    if (status === 429) await shot(page, tag + '-error-429', '.sh-guests');
    off();
  }
  await page.click('[data-action="try-again"]');
  await waitText(page, '[data-sh="status"] .note', /Done\. Everyone/, 30000);
  // no internet while sending
  const offDown = w.allow(/\/api\//, [0]);
  mockConfig({ mode: 'down' });
  await setField(page, 'venue.address', 'Offline Road');
  await page.click('[data-action="save-changes"]');
  const off1 = await waitText(page, '[data-sh="status"] .note--error', /Sending stopped \(no internet\)/, 40000);
  check('no internet while sending: "Sending stopped (no internet). Your card is safe on this phone."', off1.includes('Sending stopped (no internet). Your card is safe on this phone.'), off1);
  mockConfig({ mode: 'server' });
  await page.click('[data-action="try-again"]');
  const back = await waitText(page, '[data-sh="status"] .note', /Done\. Everyone/, 40000);
  check('…Try again when it is back', back.some((t) => t.startsWith('Done.')) && mockCard(slug).config.venue.address === 'Offline Road', back);
  // no internet when the app starts: "No internet right now — Try again"
  mockConfig({ mode: 'down' });
  await page.reload();
  await page.waitForSelector('html[data-server="offline"]', { timeout: 20000 });
  await newCardWith(page, { ...CARD, bride: 'Meera', groom: 'Arjun', date: '2020-01-05' });
  await go(page, 'share');
  await page.waitForSelector('[data-sh="offline"]');
  const offText = await textOf(page, '[data-sh="offline"]');
  await shot(page, tag + '-offline', '.sh-get');
  mockConfig({ mode: 'server' });
  await page.click('[data-action="recheck"]');
  await page.waitForSelector('html[data-server="server"]', { timeout: 20000 });
  await page.waitForFunction(() => !document.querySelector('[data-sh="offline"]') && !!document.querySelector('[data-action="publish"]'));
  check('no internet at the start: "No internet right now." with Try again, which finds the service again', offText.startsWith('No internet right now.') && offText.includes('Try again'), offText);
  offDown();
  // a field the server refuses → Fix this goes to it
  const off400 = w.allow(/\/api\/cards\/[^/]+$/, [400]);
  await page.check('[data-field="consent"]');
  await page.click('[data-action="publish"]');
  await page.waitForSelector('[data-action="fix-error"]', { timeout: 30000 });
  const why = await textOf(page, '[data-sh="status"] .note--error');
  await shot(page, tag + '-error-invalid', '.sh-get');
  await page.click('[data-action="fix-error"]');
  await waitStep(page, 'wedding');
  await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-field') === 'wedding.date');
  const under = await msgOf(page, 'wedding.date');
  check('400 invalid with a field: its message and "Fix this" to that field', why === 'This wedding date is too long ago — the card would already have expired. Please check the date.' && under === why, { why, under });
  off400();
  // a switched-off card (410): said when the card is opened, and when saving
  mockConfig({ disableCard: slug });
  const off410 = w.allow(commit, [410]);
  await page.evaluate(() => window.__app.showHome());
  await page.waitForSelector('.cardtile [data-action="open"]');
  const openBtn = await page.$('.cardtile:has-text("Aditi") [data-action="open"]');
  await openBtn.click();
  await page.waitForSelector('[data-banner="link-problem"]', { timeout: 20000 });
  const gone = await textOf(page, '[data-banner="link-problem"]');
  await go(page, 'share');
  await page.waitForSelector('[data-sh="gone"]');
  await shot(page, tag + '-gone', '.sh-guests');
  check('a switched-off card (410): "This invitation is no longer online…" on opening and on the step',
    gone.startsWith('This invitation is no longer online — it was switched off, or its time online has ended.') && (await textOf(page, '[data-sh="gone"]')).startsWith('This invitation is no longer online'), gone);
  // an expired card: saving says the same
  await newCardWith(page, { ...CARD, bride: 'Ritu', groom: 'Kabir' });
  const info2 = await publishFirst(page);
  mockConfig({ expireCard: info2.slug });
  const off410b = w.allow(new RegExp('/api/cards/' + info2.slug + '$'), [410]);
  await setField(page, 'venue.address', 'Somewhere');
  await page.click('[data-action="save-changes"]');
  const expired = await waitText(page, '[data-sh="gone"] .note', /no longer online/, 20000);
  check('an expired card (410) when saving: said plainly', expired.some((t) => t.startsWith('This invitation is no longer online')), expired);
  off410();
  off410b();
  check(tag + ' errors: no unexpected errors', w.errors.length === 0, w.errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ cards on their own address (CARD_BASE_URL) */

async function splitOrigin(browser, vp, tag) {
  mockConfig({ reset: true });
  mockConfig({ cardBase: CARD_BASE });
  const ctxX = await newContext(browser, vp);
  const X = await ctxX.newPage();
  const wX = watch(X, tag + ' X');
  await X.goto(BASE);
  await X.waitForSelector('html[data-view="home"] .home');
  await newCardWith(X);
  const ids = await addPhotos(X, 3);
  await addSong(X);
  const info = await publishFirst(X);
  check('with a separate card address the guest link is on it', info.url === CARD_BASE + '/c/' + info.slug + '/', info.url);
  const [guest] = await Promise.all([ctxX.waitForEvent('page'), X.click('[data-action="open-card"]')]);
  const wG = watch(guest, tag + ' guest');
  await guest.waitForSelector('html[data-ready="1"]', { timeout: 20000 });
  check('…and opens the card there', guest.url() === info.url && wG.errors.length === 0, { url: guest.url(), errors: wG.errors });
  await guest.close();
  // another phone opens the private link, then saves a backup with the photos it had only online
  const ctxY = await newContext(browser, vp);
  const Y = await ctxY.newPage();
  const wY = watch(Y, tag + ' Y');
  const hosts = new Set();
  Y.on('request', (r) => { try { hosts.add(new URL(r.url()).host); } catch (e) { /* data: */ } });
  await Y.goto(info.editUrl);
  await waitStep(Y, 'share');
  await Y.waitForSelector('.sh-guests');
  await useApp(Y);
  // no internet: the photos that are only online cannot be fetched — said plainly, Try again
  const offDown = wY.allow(/\/c\//, [0]);
  mockConfig({ mode: 'down' });
  await Y.click('.sh-backup [data-action="backup"]');
  const offline = await waitText(Y, '.sheet--bk .note--error', /could not be downloaded/, 60000);
  await shot(Y, tag + '-backup-offline');
  check('a backup that needs photos from the link, with no internet: a plain message with Try again',
    offline.some((t) => t.startsWith('Some photos of this card are only on the internet so far, and they could not be downloaded.')) && !!(await Y.$('[data-action="backup-retry"]')), offline);
  mockConfig({ mode: 'server' });
  const z = await download(Y, () => Y.click('[data-action="backup-retry"]'));
  offDown();
  const top = z.name.replace(/\.zip$/, '') + '/';
  const missing = ids.flatMap((id) => ['website/photos/' + id + '-800.jpg', 'website/photos/' + id + '-1600.jpg']).filter((n) => !z.entries.has(top + n));
  await Y.waitForSelector('.sheet--bk .bk-result .note--ok');
  await shot(Y, tag + '-backup-remote');
  check('split address: a private link opens, and a backup gets the photos that were only online', !missing.length && [...z.entries.keys()].some((n) => /website\/music\//.test(n)), missing);
  check('…the builder never asked the card address for anything', !hosts.has('localhost:' + PORT), [...hosts]);
  check(tag + ' X: no errors (no CSP violation)', wX.errors.length === 0, wX.errors);
  check(tag + ' Y: no errors (no CSP violation)', wY.errors.length === 0, wY.errors);
  mockConfig({ cardBase: null });
  await ctxX.close();
  await ctxY.close();
}

/* ------------------------------------------------------------------ private links that do not work, pasting one */

async function linkFlows(browser, vp, tag) {
  mockConfig({ reset: true });
  const ctxP = await newContext(browser, vp);
  const P = await ctxP.newPage();
  const wP = watch(P, tag + ' P');
  await P.goto(BASE);
  await P.waitForSelector('html[data-view="home"] .home');
  await newCardWith(P);
  await addPhotos(P, 2);
  const info = await publishFirst(P);
  // this phone has changes guests can't see, and its own private link is opened: asked first
  await setField(P, 'venue.address', 'Changed on this phone');
  await P.evaluate(() => window.__app.saveNow());
  await P.goto(info.editUrl);
  await P.waitForSelector('.op-start [data-choice="local"]', { timeout: 20000 });
  const q = await textOf(P, '.op-start');
  await shot(P, tag + '-start-local-changes');
  await P.click('[data-choice="local"]');
  await waitStep(P, 'share');
  await useApp(P);
  const kept = await stateOf(P);
  const keptNote = await waitText(P, '.toast', /This phone’s version of your card is open/, 10000);
  check('a private link opened on a phone with changes guests can\'t see: asked first; "Keep this phone\'s version" keeps them',
    q.includes('This phone has changes to this card that guests can’t see yet.') && kept.venue.address === 'Changed on this phone' && keptNote.length > 0, { q, address: kept.venue.address });
  check(tag + ' P: no errors', wP.errors.length === 0, wP.errors);
  await ctxP.close();

  // a wrong key in the address: said plainly, the key never stays, then paste the right link
  const ctxQ = await newContext(browser, vp);
  const Q = await ctxQ.newPage();
  const wQ = watch(Q, tag + ' Q');
  wQ.allow(new RegExp('/api/cards/' + info.slug + '$'), [404]);
  await Q.goto(BASE + '?edit=' + info.slug + '#key=' + 'A'.repeat(43));
  await Q.waitForSelector('.op-start .note--error', { timeout: 20000 });
  const why = await textOf(Q, '.op-start .note--error');
  check('a private link that does not work: said plainly at start-up, with "Paste the private link again" and "Continue without it"',
    why.startsWith('This private link does not work any more.') && !!(await Q.$('[data-choice="paste"]')) && !!(await Q.$('[data-choice="stop"]')) && !/key=|edit=/.test(Q.url()), { why, url: Q.url() });
  await shot(Q, tag + '-start-error');
  await Q.click('[data-choice="paste"]');
  await Q.waitForSelector('[data-field="privateLink"]');
  await Q.fill('[data-field="privateLink"]', 'hello');
  await Q.click('[data-action="open-link"]');
  const pasteBad = await waitMsg(Q, 'privateLink', 'This is not a complete private link. Please copy the whole link and paste it here.');
  await Q.fill('[data-field="privateLink"]', 'Here is our private link: ' + info.editUrl + ' — please keep it safe.');
  await Q.click('[data-action="open-link"]');
  await waitStep(Q, 'share');
  await Q.waitForSelector('.sh-guests');
  check('…pasting a whole message with the right link opens the card', pasteBad === 'This is not a complete private link. Please copy the whole link and paste it here.' && !/key=/.test(Q.url()), pasteBad);
  check(tag + ' Q: no errors', wQ.errors.length === 0, wQ.errors);
  await ctxQ.close();

  // a link without its key: the paste box with a note; "Continue without it" opens the app
  const ctxR = await newContext(browser, vp, {
    init: () => {
      window.__shared = [];
      navigator.share = async (d) => { window.__shared.push({ title: d.title, text: d.text, url: d.url }); };
    },
  });
  const R = await ctxR.newPage();
  const wR = watch(R, tag + ' R');
  await R.goto(BASE + '?edit=' + info.slug);
  await R.waitForSelector('.op-start [data-field="privateLink"]');
  const note = await textOf(R, '.op-start .note--warn');
  await shot(R, tag + '-start-paste');
  await R.click('[data-choice="stop"]');
  await R.waitForSelector('html[data-view="home"] .home');
  check('a link without its key: the paste box says the link is not complete; "Continue without it" opens My cards',
    note === 'This is not a complete private link. Please copy the whole link and paste it here.' && !/edit=/.test(R.url()), note);
  // "Change a card I already published" on My cards
  await R.click('[data-action="home:edit-link"]');
  await R.waitForSelector('.sheet--op [data-field="privateLink"]');
  await shot(R, tag + '-paste-sheet');
  await R.fill('.sheet--op [data-field="privateLink"]', info.editUrl);
  await R.click('.sheet--op [data-action="open-link"]');
  await waitStep(R, 'share');
  await R.waitForSelector('.sh-guests');
  await useApp(R);
  check('"Change a card I already published": paste the private link → the card opens on its Share step', (await infoOf(R)).slug === info.slug);
  await R.click('[data-action="another-phone"]');
  await R.waitForFunction(() => window.__shared.length === 1);
  const shared = await R.evaluate(() => window.__shared[0]);
  check('Continue on another phone: the share sheet gets the private link', shared.url === info.editUrl && /PRIVATE/.test(shared.text), shared);
  check(tag + ' R: no errors', wR.errors.length === 0, wR.errors);
  await ctxR.close();
}

/* ------------------------------------------------------------------ the message, reminders, an unfinished card, the other family */

async function moreFlows(browser, vp, tag) {
  mockConfig({ reset: true });
  // a browser that does not promise to keep this site's storage
  const ctx = await newContext(browser, vp, {
    init: () => {
      if (navigator.storage) {
        navigator.storage.persist = async () => false;
        navigator.storage.persisted = async () => false;
      }
    },
  });
  const page = await ctx.newPage();
  const w = watch(page, tag);
  await page.goto(BASE);
  await page.waitForSelector('html[data-view="home"] .home');
  // an unfinished card still gets a backup copy (the header's "Save a backup copy" → Share)
  await useApp(page);
  await page.evaluate(() => window.__app.newCard());
  await waitStep(page, 'couple');
  await addPhotos(page, 1);
  await page.click('.top__names--card');
  await page.waitForSelector('.sheet .sheet__foot .btn');
  const z = await download(page, () => page.click('.sheet .sheet__foot .btn'));
  await waitStep(page, 'share');
  await page.waitForSelector('.sheet--bk .bk-result .note--warn');
  const draftNote = await textOf(page, '.sheet--bk .bk-result .note--warn');
  const names = [...z.entries.keys()];
  check('an unfinished card: the header\'s "Save a backup copy" goes to Share and still saves card.json with its photos (no website yet)',
    names.some((n) => n.endsWith('/card.json')) && names.some((n) => /website\/photos\/p\d+-1600\.jpg$/.test(n)) && !names.some((n) => n.endsWith('website/index.html'))
    && draftNote.startsWith('Your card is not finished yet'), { names, draftNote });
  await shot(page, tag + '-backup-draft');
  await page.click('[data-action="backup-done"]');

  // leaving Share with no link and no recent backup: one note saying where "Save a backup copy" is
  await page.evaluate(() => window.__app.newCard());
  await waitStep(page, 'couple');
  await newCardWith(page, { ...CARD, bride: 'Neha', groom: 'Rohan' });
  await go(page, 'share');
  await go(page, 'design');
  const remind = await waitText(page, '.toast', /^Your card has no link and no backup copy yet\./, 5000);
  await shot(page, tag + '-toast-backup-reminder');
  await go(page, 'share');
  await go(page, 'design');
  await sleep(300);
  const again = await page.$$eval('.toast', (ts) => ts.filter((t) => t.textContent.startsWith('Your card has no link')).length);
  check('leaving Share with no link and no backup: one reminder that says where "Save a backup copy" is (not every time)',
    remind.includes('Your card has no link and no backup copy yet. To keep it safe, tap your card’s name at the top, then “Save a backup copy”.') && again === 0, { remind, again });

  // the WhatsApp message: placeholders shown as [Guest's name] / [Invitation link], kept as {name} / {link}
  await go(page, 'share');
  const shown = await page.$eval('[data-field="message.text"]', (el) => el.value);
  check('the message shows {name} and {link} as "[Guest\'s name]" and "[Invitation link]"',
    shown.startsWith('🙏 Namaste [Guest\'s name] 🙏') && shown.includes('[Invitation link]') && !/\{name\}|\{link\}/.test(shown), shown.slice(0, 80));
  await page.fill('[data-field="message.text"]', 'Dear [Guest\'s name], please come!');
  await sleep(300);
  let s = await stateOf(page);
  const noLinkNote = await page.isVisible('.sh-message .note');
  check('…an edited message is stored with {name}; without [Invitation link] the link is added at the end (and the step says so)',
    s.message.text === 'Dear {name}, please come!' && s.message.basedOn.startsWith('🙏 Namaste {name} 🙏') && noLinkNote, { text: s.message.text, noLinkNote });
  await page.click('.sh-msg__chips .chip[data-value="link"]');
  await sleep(300);
  s = await stateOf(page);
  check('…the chip adds [Invitation link] where the cursor is', s.message.text === 'Dear {name}, please come![Invitation link]'.replace('[Invitation link]', '{link}'), s.message.text);
  await page.fill('[data-field="message.signedBy"]', 'Sharma family');
  await page.press('[data-field="message.signedBy"]', 'Tab');
  await page.waitForSelector('[data-sh="message-changed"]:not([hidden])');
  await shot(page, tag + '-message-changed', '.sh-message');
  await page.click('[data-action="message-new"]');
  await sleep(300);
  s = await stateOf(page);
  const fresh = await page.$eval('[data-field="message.text"]', (el) => el.value);
  check('…"The card details changed after you edited the message. [Use the new message]" brings the usual one back, signed by the new name',
    s.message.text === '' && fresh.endsWith('*Sharma family*'), { text: s.message.text, end: fresh.slice(-30) });

  // the link-preview picture is made here, from the first cover photo
  await addPhotos(page, 1);
  await go(page, 'design');
  await go(page, 'share');
  // this browser does not promise to keep the site's storage (persist() refused): a reminder in the page,
  // next to the section's own button (FAM-10: no second "Save a backup copy" button beside it)
  await page.waitForSelector('[data-sh="persist-offer"] .offer', { timeout: 10000 });
  const offer = await textOf(page, '[data-sh="persist-offer"] .offer');
  const offerButtons = await page.$$eval('[data-sh="persist-offer"] .offer .btn', (l) => l.length);
  const backupButtons = await page.$$eval('.sh-backup .btn', (l) => l.map((b) => b.textContent.trim()));
  await shot(page, tag + '-persist-offer', '.sh-backup');
  check('persist() refused: the Share step says "Keep your card safe" right above its one "Save a backup copy (.zip)" button',
    offer.startsWith('Keep your card safe') && offer.includes('This browser may clear saved cards') && offerButtons === 0
    && JSON.stringify(backupButtons) === '["Save a backup copy (.zip)"]', { offer, offerButtons, backupButtons });
  await page.waitForSelector('.sh-og__img', { timeout: 15000 });
  const og = await page.$eval('.sh-og__img', (img) => new Promise((resolve) => {
    const done = () => resolve({ src: img.getAttribute('src'), w: img.naturalWidth, h: img.naturalHeight });
    if (img.complete) done(); else img.addEventListener('load', done);
  }));
  check('the link-preview picture is made on the phone (a blob: image, 1200×630)', /^blob:/.test(og.src) && og.w === 1200 && og.h === 630, og);
  await shot(page, tag + '-og', '.sh-picture');

  // Make the other family's card
  const before = await page.evaluate(async () => (await window.__app.store.listCards()).length);
  await page.click('[data-action="share-other-family"]');
  await waitStep(page, 'couple');
  await useApp(page);
  const other = await stateOf(page);
  const after = await page.evaluate(async () => (await window.__app.store.listCards()).length);
  const toast = await waitText(page, '.toast', /This is the new card for the other family/, 5000);
  check('Make the other family\'s card: a new card, sent by the groom\'s family, his name first, the photos copied',
    after === before + 1 && other.sender === 'groom' && other.order === 'groom-first' && other.photos.length === 1 && toast.length > 0, { before, after, sender: other.sender, order: other.order });
  check(tag + ' more: no errors', w.errors.length === 0, w.errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ review fixes (UI-2 FIX) */

const INSTAGRAM_UA = 'Mozilla/5.0 (Linux; Android 13; SM-A536E) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 Instagram 312.0.0.32.112 Android';

// the private link `url` opened on a phone that does not have the card yet; resolves once its Share step shows
async function openLinkFresh(browser, vp, label, url, setup) {
  const ctx = await newContext(browser, vp, setup && setup.context);
  if (setup && setup.route) await setup.route(ctx);
  const page = await ctx.newPage();
  const w = watch(page, label);
  if (setup && setup.allow) setup.allow(w);
  return { ctx, page, w };
}

async function fixFlows(browser, vp, tag) {
  mockConfig({ reset: true });
  const ctx = await newContext(browser, vp);
  const page = await ctx.newPage();
  const w = watch(page, tag + ' fixes');
  await page.goto(BASE);
  await page.waitForSelector('html[data-view="home"] .home');
  await newCardWith(page, { ...CARD, bride: 'Uma', groom: 'Dev' });
  await addPhotos(page, 2);

  // ENG-1: the card goes online but the phone cannot keep its publish info (full): link and private link stay
  await page.evaluate(() => {
    const st = window.__app.store;
    const real = st.savePublishInfo.bind(st);
    window.__failInfo = true;
    st.savePublishInfo = async (id, info) => (window.__failInfo && info && info.rev ? false : real(id, info));
  });
  await go(page, 'share');
  await page.check('[data-field="consent"]');
  await page.click('[data-action="publish"]');
  await page.waitForSelector('.sh-guests', { timeout: 60000 });
  await sleep(1500);
  await page.evaluate(() => window.__app.refresh());
  await sleep(800);
  const unsaved = await page.evaluate(() => ({
    guest: !!document.querySelector('[data-sh="guest-link"]'),
    priv: (document.querySelector('[data-sh="private-link"]') || {}).textContent || '',
    note: [...document.querySelectorAll('.sh-private .note--error')].map((n) => n.textContent).join(' '),
    publish: !!document.querySelector('[data-action="publish"]'),
  }));
  check('ENG-1 online, but the phone could not keep the link: the guest link and the private link stay on screen, with the warning',
    unsaved.guest && /#key=[A-Za-z0-9_-]{43}/.test(unsaved.priv) && unsaved.note.startsWith('This phone could not save your private link.') && !unsaved.publish, unsaved);
  await shot(page, tag + '-unsaved-link', '.sh-private');
  await page.evaluate(() => { window.__failInfo = false; });
  await go(page, 'design');
  await go(page, 'share');
  let stored = null;
  for (let i = 0; i < 40 && !(stored && stored.rev === 1); i++) {
    stored = await infoOf(page);
    await sleep(250);
  }
  await page.waitForFunction(() => !document.querySelector('.sh-private .note--error'), null, { timeout: 10000 }).catch(() => {});
  check('ENG-1 …when the step is drawn again and there is room, the link is saved on the phone (and the warning goes)',
    !!stored && stored.rev === 1 && !stored.pending && !(await page.$('.sh-private .note--error')) && !!(await page.$('.sh-guests')), stored && { rev: stored.rev, pending: stored.pending });
  const info = await infoOf(page);

  // ENG-3: a photo that is not used on the card was never online — "Load the latest version" asks first
  const [unusedId] = await addPhotos(page, 1, { label: 'U', hue: 90 });
  await page.evaluate((id) => window.__app.update((s) => {
    const p = s.photos.find((x) => x.id === id);
    p.album = '';
    s.cover = s.cover.filter((x) => x !== id);
    if (s.invitePhoto === id) s.invitePhoto = '';
    for (const k of ['quotePhoto', 'closingPhoto']) for (const side of ['tall', 'wide']) if (s[k][side] === id) s[k][side] = '';
    for (const who of ['bride', 'groom']) if (s[who].photo === id) s[who].photo = '';
  }), unusedId);
  await page.evaluate(async () => {
    window.__pu = await import(new URL('builder/publish-ui.js', document.baseURI).href);
    window.__oc = await import(new URL('builder/open-card.js', document.baseURI).href);
    window.__q = await import(new URL('builder/photo-queue.js', document.baseURI).href);
    window.__ll = window.__pu.loadLatest(window.__app);
  });
  await page.waitForSelector('.sheet--confirm', { timeout: 10000 });
  const askUnused = await textOf(page, '.sheet--confirm .dialog__text');
  await shot(page, tag + '-latest-unused-photo');
  await page.click('.sheet--confirm .sheet__foot .btn:first-child');
  const llResult = await page.evaluate(() => window.__ll);
  check('ENG-3 "Load the latest version" with a photo only on this phone: asked first, and "Keep this phone\'s card" keeps it',
    askUnused.includes('1 photo on this phone is not used on the card, so it was never online — it will be removed from this phone.')
    && llResult === false && (await stateOf(page)).photos.some((p) => p.id === unusedId), askUnused);
  // …and the same when its private link is pasted on this phone
  await page.evaluate(() => { window.__paste = window.__oc.openPasteSheet(window.__app); });
  await page.waitForSelector('.sheet--op [data-field="privateLink"]');
  await page.fill('.sheet--op [data-field="privateLink"]', info.editUrl);
  await page.click('.sheet--op [data-action="open-link"]');
  await page.waitForSelector('.sheet--op [data-choice="local"]', { timeout: 15000 });
  const askPaste = await textOf(page, '.sheet--op .op-sheet');
  await page.click('.sheet--op [data-choice="local"]');
  await page.evaluate(() => window.__paste);
  await waitStep(page, 'share');
  check('ENG-3 …opening its private link on this phone asks too ("…opening the online version removes it"); keeping it keeps the photo',
    askPaste.includes('1 photo on this phone is not used on the card, so it was never online — opening the online version removes it from this phone.')
    && (await stateOf(page)).photos.some((p) => p.id === unusedId), askPaste);

  // ENG-5: photos being added to this card — "Load the latest version" waits instead of arriving in the middle
  await loadGen(page);
  const cdp = await ctx.newCDPSession(page);
  await page.evaluate(async () => {
    const files = [];
    for (let i = 0; i < 4; i++) files.push(new File([await window.WCMGen.jpeg(3000, 4000, { label: 'Q' + i, hue: i * 60 })], 'q' + i + '.jpg', { type: 'image/jpeg', lastModified: 1767100000000 + i }));
    window.__files = files;
  });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 6 });
  const busy = await page.evaluate(async () => {
    window.__q.addPhotos(window.__app, window.__files);
    const running = !!window.__q.queueStatus(window.__app.card.id);
    const r = await window.__pu.loadLatest(window.__app);
    return { running, r, sheet: !!document.querySelector('.sheet--confirm, .sheet--sh-progress'), toasts: [...document.querySelectorAll('.toast')].map((t) => t.textContent) };
  });
  check('ENG-5 while photos are being added: "Load the latest version" waits and says why (no question, nothing replaced)',
    busy.running && busy.r === false && !busy.sheet && busy.toasts.includes('Photos are still being added to this card. Please wait until they are ready, then load the latest version.'), busy);
  await page.waitForFunction(() => !window.__q.queueStatus(window.__app.card.id), null, { timeout: 120000 });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  check(tag + ' fixes (one phone): no errors', w.errors.length === 0, w.errors);
  await ctx.close();

  // FAM-7: the private key leaves the address bar before the app and the designs have loaded
  {
    let release = null;
    const held = new Promise((r) => { release = r; });
    const { ctx: c2, page: p2, w: w2 } = await openLinkFresh(browser, vp, tag + ' slow start', info.editUrl, {
      route: (bc) => bc.route(/templates\/templates\.json$/, async (route) => { await held; await route.continue(); }),
    });
    await p2.goto(info.editUrl, { waitUntil: 'domcontentloaded' });
    const early = await p2.evaluate(() => ({ href: location.href, startBox: !!document.querySelector('.op-start') }));
    release();
    await waitStep(p2, 'share');
    await p2.waitForSelector('.sh-guests', { timeout: 30000 });
    const taken = await p2.evaluate(() => (typeof window.wcmEditLink === 'string' ? window.wcmEditLink : 'none'));
    check('FAM-7 the key is out of the address bar at once (before the designs and the app have loaded), and the card still opens',
      !/key=|edit=/.test(early.href) && !early.startBox && taken === '', { early, taken });
    check(tag + ' slow start: no errors', w2.errors.length === 0, w2.errors);
    await c2.close();
  }

  // ENG-2: an in-app browser (Instagram): "Copy link" copies the private link as it was opened (key included)
  {
    const { ctx: c3, page: p3, w: w3 } = await openLinkFresh(browser, vp, tag + ' in-app', info.editUrl, { context: { userAgent: INSTAGRAM_UA } });
    await c3.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE.slice(0, -1) });
    await p3.goto(info.editUrl);
    await p3.waitForFunction(() => document.getElementById('bootFail').getAttribute('data-reason') === 'inapp');
    await p3.click('#bootCopy');
    await p3.waitForSelector('#bootCopied:not([hidden])');
    const clip = await p3.evaluate(() => navigator.clipboard.readText());
    const addr = await p3.evaluate(() => location.href);
    check('ENG-2 in an in-app browser "Copy link" copies the whole private link (with its key); the address bar has none',
      clip === info.editUrl && !/key=/.test(addr), { clip: clip.replace(/key=.*/, 'key=…'), addr });
    await p3.click('#bootStay');
    await waitStep(p3, 'share');
    await p3.waitForSelector('.sh-guests', { timeout: 30000 });
    check(tag + ' in-app: no errors', w3.errors.length === 0, w3.errors);
    await c3.close();
  }

  // ENG-4: the designs (templates.json) fail on a patchy start: "Try again" (not "reload", which would lose the link).
  // (One failed request alone is already tried again by itself; here the connection stays bad for a while.)
  {
    let failing = true;
    const { ctx: c4, page: p4, w: w4 } = await openLinkFresh(browser, vp, tag + ' no designs', info.editUrl, {
      route: (bc) => bc.route(/templates\/templates\.json$/, (route) => (failing ? route.abort('internetdisconnected') : route.continue())),
      allow: (wx) => wx.allow(/templates\/templates\.json$/, [0]),
    });
    await p4.goto(info.editUrl);
    await p4.waitForSelector('.op-start [data-choice="retry"]', { timeout: 20000 });
    failing = false;
    const why = await textOf(p4, '.op-start .note--error');
    const toasts = await p4.$$eval('.toast', (l) => l.map((t) => t.textContent));
    await shot(p4, tag + '-start-no-designs');
    check('ENG-4 no designs at the start of a private link: "…tap “Try again”…", with Try again, no second toast saying "reload"',
      why.startsWith('The card designs could not be loaded. Please check your internet and tap “Try again”') && !toasts.some((t) => /reload/i.test(t)) && !/key=/.test(p4.url()), { why, toasts });
    await p4.click('.op-start [data-choice="retry"]');
    await waitStep(p4, 'share');
    await p4.waitForSelector('.sh-guests', { timeout: 30000 });
    const designs = await p4.evaluate(() => import(new URL('builder/app.js', document.baseURI).href).then((m) => !!m.app.registry && m.app.registry.templates.length));
    check('ENG-4 …"Try again" loads the designs and opens the card', designs > 0, designs);
    check(tag + ' no designs: no errors', w4.errors.length === 0, w4.errors);
    await c4.close();
  }

  // a private link opened with no internet: said plainly, Try again opens it once the connection is back
  {
    const { ctx: c5, page: p5, w: w5 } = await openLinkFresh(browser, vp, tag + ' offline start', info.editUrl, {
      allow: (wx) => wx.allow(/\/api\//, [0]),
    });
    mockConfig({ mode: 'down' });
    await p5.goto(info.editUrl);
    await p5.waitForSelector('.op-start [data-choice="retry"]', { timeout: 30000 });
    const why = await textOf(p5, '.op-start .note--error');
    mockConfig({ mode: 'server' });
    await p5.click('.op-start [data-choice="retry"]');
    await waitStep(p5, 'share');
    await p5.waitForSelector('.sh-guests', { timeout: 30000 });
    check('no internet when a private link is opened: "No internet right now…" with Try again, which opens the card', why.startsWith('No internet right now.'), why);
    check(tag + ' offline start: no errors', w5.errors.length === 0, w5.errors);
    await c5.close();
  }
}

/* ------------------------------------------------------------------ 360 px: nothing scrolls sideways */

async function narrow(browser) {
  mockConfig({ reset: true });
  const report = [];
  for (const big of [false, true]) {
    const ctx = await newContext(browser, SMALL);
    const page = await ctx.newPage();
    const w = watch(page, '360px' + (big ? ' 200%' : ''));
    await page.goto(BASE);
    await page.waitForSelector('html[data-view="home"] .home');
    if (big) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const look = async (name, scope) => { const o = await noSideScroll(page, scope); if (o.length) report.push(name + (big ? ' (200 %)' : '') + ': ' + o.join(', ')); };
    await newCardWith(page, { ...CARD, bride: 'Aishwaryalakshmi', groom: 'Venkataraghavan' });
    await addPhotos(page, 1);
    await go(page, 'share');
    await page.waitForSelector('[data-action="publish"]');
    await look('share, no link yet');
    await publishFirst(page);
    await page.click('[data-action="show-private"]');
    await page.waitForSelector('[data-sh="private-link"]');
    await look('share with its links shown');
    if (!big) await shot(page, 'small-360-private', '.sh-private');
    await page.click('[data-action="remove-online"]');
    await page.waitForSelector('.sheet--sh-remove');
    await look('the remove sheet', '.sheet');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.sheet--sh-remove'));
    await page.click('[data-action="backup"]').catch(() => {});
    await page.waitForSelector('.sheet--bk .bk-result .note--ok', { timeout: 30000 });
    await look('the backup sheet', '.sheet');
    await page.click('[data-action="backup-done"]');
    await page.evaluate(() => window.__app.showHome());
    await page.click('[data-action="home:edit-link"]');
    await page.waitForSelector('.sheet--op');
    await look('the paste sheet', '.sheet');
    check('360px' + (big ? ' 200 %' : '') + ': no errors', w.errors.length === 0, w.errors);
    await ctx.close();
  }
  // helper mode
  const ctx = await newContext(browser, SMALL);
  const page = await ctx.newPage();
  const w = watch(page, '360px helper');
  await page.goto(NESTED);
  await page.waitForSelector('html[data-view="home"] .home');
  await newCardWith(page);
  await go(page, 'share');
  await page.waitForSelector('.sh-helper');
  const o = await noSideScroll(page);
  if (o.length) report.push('helper mode: ' + o.join(', '));
  check('360×740 (also at 200 % text): nothing scrolls sideways on the Share step and its sheets', report.length === 0, report);
  check('360px helper: no errors', w.errors.length === 0, w.errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ run */

(async () => {
  const t0 = Date.now();
  let browser = null;
  let staticSrv = null;
  try {
    mock = await startMockApi({ port: PORT });
    staticSrv = await serve(REPO, PORT + 1);
    browser = await chromium.launch();
    console.log('UI-2B tests: the publish mock on ' + BASE + ', the static app on ' + NESTED + ' (screenshots: ' + SHOTS + ')' + (ONLY.length ? ' — only ' + ONLY.join(', ') : ''));
    for (const [vp, tag] of [[PHONE, 'phone'], [DESKTOP, 'desktop']]) {
      if (runs('helper')) {
        let saved = null;
        await part(tag + ' helper mode', async () => { saved = await helperMode(browser, vp, tag); });
        if (saved) await part(tag + ' open a backup', () => openBackupFile(browser, vp, tag, saved));
        await part(tag + ' send the file', () => sendFile(browser, vp, tag));
      }
      if (runs('server')) {
        let a = null;
        await part(tag + ' publishing', async () => { a = await serverFlow(browser, vp, tag); });
        if (a) await part(tag + ' two phones', () => twoPhones(browser, vp, tag, a));
      }
      if (runs('errors')) await part(tag + ' problems', () => errorCases(browser, vp, tag));
      if (runs('split')) await part(tag + ' separate card address', () => splitOrigin(browser, vp, tag));
      if (runs('links')) await part(tag + ' private links', () => linkFlows(browser, vp, tag));
      if (runs('more')) await part(tag + ' message, reminders, other family', () => moreFlows(browser, vp, tag));
    }
    if (runs('narrow')) await part('360px', () => narrow(browser));
    if (runs('fixes')) await part('phone review fixes', () => fixFlows(browser, PHONE, 'phone'));
  } catch (e) {
    check('test run', false, String((e && e.stack) || e));
  } finally {
    if (browser) await browser.close();
    if (staticSrv) staticSrv.close();
    if (mock) await mock.close();
    fs.rmSync(WORK, { recursive: true, force: true });
  }
  group = '';
  check('no screen shows stray "null", "undefined", "NaN" or "[object Object]" (' + shotCount + ' screens)', strayText.length === 0, strayText);
  const failed = results.filter((r) => !r.ok);
  console.log('screenshots: ' + shotCount + ' in ' + SHOTS);
  console.log((results.length - failed.length) + ' passed, ' + failed.length + ' failed (' + ((Date.now() - t0) / 1000).toFixed(0) + ' s)');
  process.exit(failed.length ? 1 : 0);
})();
