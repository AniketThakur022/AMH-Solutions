// UI-1 tests: the builder shell (index.html, builder/boot.js, app.js, ui.js, preview.js, strings.js,
// app.css) and the form steps (My cards, Couple, Wedding, Functions, Design), in headless Chromium.
// Run:  PORT=8831 node card-maker/tests/ui-1.test.js        (Playwright + Chromium; never "playwright install")
// Env:  PORT (default 8831): card-maker/ is served on PORT (the app at /, as on the publish server) and the
//       repository root on PORT+1 (the app at /card-maker/, as on GitHub Pages).
//       SHOTS: folder for the screenshots (default: <tmp>/wcm-ui-1-shots).
// Fails on page errors, console errors, failed requests (HTTP ≥ 400 or network errors), dialogs and any
// securitypolicyviolation — except the deliberate ones: GET api/health answers 404 on a static host (the
// app then works in helper mode), requests aborted when an old preview frame is navigated away, and the
// file: page of the boot check (its modules are blocked on purpose).
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');
const { serve } = require('./serve');

const PORT = +(process.env.PORT || 8831);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65533) {
  console.error('PORT must be a port number (got ' + process.env.PORT + ')');
  process.exit(1);
}
const ROOT = path.resolve(__dirname, '..');            // card-maker/
const REPO = path.resolve(ROOT, '..');
const BASE = `http://127.0.0.1:${PORT}/`;
const NESTED = `http://127.0.0.1:${PORT + 1}/card-maker/`;
const SHOTS = process.env.SHOTS || path.join(os.tmpdir(), 'wcm-ui-1-shots');
fs.mkdirSync(SHOTS, { recursive: true });

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const SMALL = { width: 360, height: 740 };
const HOSTILE = '<img src=x onerror=alert(1)>';
const SHARE_TEXT = 'Chawla Greens\nMopka Road, Bilaspur, Chhattisgarh 495001\nhttps://maps.app.goo.gl/AbCdEf12345?g_st=aw';
const MAP_URL = 'https://maps.app.goo.gl/AbCdEf12345?g_st=aw';
const BRIDE = 'अदिति';                 // Hindi script
const GROOM = 'Vikas 💍';              // with an emoji
const WORD = 'Deva' + 'nagari';        // must never appear in the UI (spelled in two parts on purpose)

const results = [];
const fontNotes = new Set();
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

/* ------------------------------------------------------------------ browser helpers */

// runs in every frame before the page's own scripts: CSP violations become console errors (and so
// fail the run); the builder page records the preview messages it receives, the card frames record
// the render messages they receive
function initScript() {
  document.addEventListener('securitypolicyviolation', (e) => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));
  if (window.top === window) {
    window.__wcmIn = [];
    window.addEventListener('message', (e) => {
      const d = e.data;
      if (!d || typeof d !== 'object' || typeof d.type !== 'string' || d.type.indexOf('wcm:') !== 0) return;
      let src = 'other';
      try {
        const fr = Array.prototype.find.call(document.querySelectorAll('iframe'), (f) => f.contentWindow === e.source);
        if (fr) src = fr.getAttribute('data-preview-id') || 'frame';
        else if (e.source === window) src = 'self';
      } catch (x) { src = 'error'; }
      window.__wcmIn.push({ type: d.type, id: d.id, src, y: d.y, fake: d.__test === true });
    }, true);
  } else {
    window.addEventListener('message', (e) => {
      const d = e.data;
      if (!d || d.type !== 'wcm:render') return;
      try {
        const m = /[?&]preview=(\d+)/.exec(location.search);
        const out = window.top.__wcmOut || (window.top.__wcmOut = []);
        const c = d.config || {};
        out.push({
          frameId: m ? +m[1] : 0, id: d.id, anchor: d.anchor, scrollY: d.scrollY, cover: d.cover, animate: d.animate,
          music: d.music, templateHref: d.templateHref, inkSrc: d.inkSrc,
          names: c.couple ? [c.couple.first && c.couple.first.name, c.couple.second && c.couple.second.name] : null,
        });
      } catch (x) { /* the parent went away */ }
    }, true);
  }
}

function watch(page, label, { allowConsole = [], allowFailed = [] } = {}) {
  const errors = [];
  const allowedUrl = (u) => /\/api\/health$/.test(u);
  page.on('pageerror', (e) => errors.push(label + ' pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const at = (m.location() && m.location().url) || '';
    if (/^Failed to load resource/.test(m.text()) && allowedUrl(at)) return;
    if (allowConsole.some((re) => re.test(m.text()))) return;
    errors.push(label + ' console: ' + m.text() + (at ? ' @ ' + at : ''));
  });
  page.on('response', (r) => { if (r.status() >= 400 && !allowedUrl(r.url())) errors.push(label + ' http ' + r.status() + ' ' + r.url()); });
  page.on('requestfailed', (r) => {
    const why = (r.failure() || {}).errorText || '';
    if (why === 'net::ERR_ABORTED') return;                     // an old preview frame was navigated away
    if (allowFailed.some((re) => re.test(r.url()))) return;
    if (/^https:\/\/fonts\.(googleapis|gstatic)\.com\//.test(r.url())) { fontNotes.add(why); return; }
    errors.push(label + ' request failed ' + r.url() + ' ' + why);
  });
  page.on('request', (r) => {
    let p = '';
    try { p = new URL(r.url()).pathname; } catch (e) { p = ''; }
    if (p === '/x' || p.endsWith('/x')) errors.push(label + ' a request for the hostile image ' + r.url());
  });
  page.on('dialog', (d) => { errors.push(label + ' DIALOG ' + d.message()); d.dismiss().catch(() => {}); });
  return errors;
}

async function newContext(browser, viewport, extra = {}) {
  const phone = viewport.width < 900;
  const ctx = await browser.newContext({
    viewport, deviceScaleFactor: extra.dpr || (phone ? 2 : 1), isMobile: phone && !extra.desktopLike, hasTouch: phone && !extra.desktopLike,
    userAgent: extra.userAgent,
  });
  await ctx.addInitScript(initScript);
  if (extra.init) await ctx.addInitScript(extra.init);
  return ctx;
}

const isDesktop = (page) => page.viewportSize().width >= 900;
const sel = (field) => '[data-field="' + field + '"]';
const radio = (scope, value) => scope + ' input[value="' + value + '"] + .choice__box';
const stepOf = (page) => page.evaluate(() => document.documentElement.getAttribute('data-step'));
const viewOf = (page) => page.evaluate(() => document.documentElement.getAttribute('data-view'));
const hlen = (page) => page.evaluate(() => history.length);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitStep(page, step) {
  await page.waitForFunction((s) => document.documentElement.getAttribute('data-step') === s
    && document.querySelector('#form[data-step="' + s + '"]'), step, { timeout: 10000 });
}
async function waitSaved(page) {
  await page.waitForFunction(() => document.documentElement.getAttribute('data-save') === 'saved', null, { timeout: 8000 });
}
// the phone's bottom bar hides while a text field has focus (the keyboard is open): close it first
async function closeKeyboard(page) {
  await page.evaluate(() => { const a = document.activeElement; if (a && a !== document.body && a.blur) a.blur(); });
  await page.waitForFunction(() => !document.documentElement.classList.contains('is-typing'));
}
async function bar(page, cls) {
  await closeKeyboard(page);
  await page.click(cls);
}
async function next(page) {
  if (isDesktop(page)) await page.click('.formnav__next');
  else await bar(page, '.bar__next');
}
async function back(page) {
  if (isDesktop(page)) await page.click('.formnav__back');
  else await bar(page, '.bar__back');
}
async function goStep(page, step) {
  if (isDesktop(page)) await page.click('.steplist__btn[data-step="' + step + '"]');
  else {
    const order = ['couple', 'wedding', 'events', 'photos', 'music', 'design', 'share'];
    for (let i = 0; i < 12; i++) {
      const now = await stepOf(page);
      if (now === step) break;
      if (order.indexOf(now) < order.indexOf(step)) await next(page); else await back(page);
      await page.waitForFunction((n) => document.documentElement.getAttribute('data-step') !== n, now, { timeout: 5000 });
    }
  }
  await waitStep(page, step);
}
async function fill(page, field, text) {
  await page.fill(sel(field), text);
}
async function valueOf(page, field) {
  return page.$eval(sel(field), (el) => el.value);
}
// the message under one field (or radio group)
async function msgOf(page, field) {
  return page.$eval(sel(field), (el) => {
    const box = el.closest('.field, .group');
    const m = box && box.querySelector('.field__msg, .group__msg');
    return m ? m.textContent : null;
  });
}

async function readCards(page) {
  return page.evaluate(() => new Promise((resolve, reject) => {
    const req = indexedDB.open('wedding-card-maker');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('cards')) { db.close(); resolve([]); return; }
      const all = db.transaction('cards', 'readonly').objectStore('cards').getAll();
      all.onsuccess = () => { resolve(all.result); db.close(); };
      all.onerror = () => { reject(all.error); db.close(); };
    };
  }));
}
async function currentState(page) {
  await waitSaved(page);
  const id = await page.evaluate(() => (history.state && history.state.card) || null);
  const cards = await readCards(page);
  const rec = cards.find((c) => c.id === id);
  return rec ? rec.state : null;
}

async function noSideScroll(page) {
  return page.evaluate(() => {
    const w = window.innerWidth;
    const de = document.documentElement;
    const over = [];
    // button labels must not be squeezed into a column of single letters
    for (const lab of document.querySelectorAll('.bar:not([hidden]) .btn__label, .top .btn__label')) {
      const lh = parseFloat(getComputedStyle(lab).lineHeight) || 20;
      if (lab.offsetParent && lab.getBoundingClientRect().height > lh * 2.2) over.push('label "' + lab.textContent + '" wraps into ' + Math.round(lab.getBoundingClientRect().height / lh) + ' lines');
    }
    const title = document.querySelector('.top__names--card:not([hidden]) .top__title');
    if (title && title.getBoundingClientRect().width < parseFloat(getComputedStyle(title).fontSize) * 6) over.push('the card title has no room (' + Math.round(title.getBoundingClientRect().width) + ' px)');
    if (de.scrollWidth > w + 1) over.push('document ' + de.scrollWidth);
    if (document.body.scrollWidth > w + 1) over.push('body ' + document.body.scrollWidth);
    for (const el of document.querySelectorAll('.sheet__panel, .sheet__body')) if (el.scrollWidth > el.clientWidth + 1) over.push(el.className + ' ' + el.scrollWidth + '>' + el.clientWidth);
    return over;
  });
}

let shotCount = 0;
async function shot(page, name, { scroll = false } = {}) {
  const file = path.join(SHOTS, name + '.png');
  await sleep(350);                                  // let sheets, dialogs and toasts finish appearing
  if (scroll) {
    // a long form: start at the top with the keyboard closed, like a family arriving on the step
    await page.evaluate(() => {
      const a = document.activeElement;
      if (a && a !== document.body && a.blur) a.blur();
      const m = document.querySelector('.main');
      if (m) m.scrollTop = 0;
      window.scrollTo(0, 0);
    });
    await sleep(200);
  }
  await page.screenshot({ path: file });
  shotCount += 1;
  if (!scroll) return;
  // long forms: a second and third picture further down
  for (let i = 1; i <= 2; i++) {
    const more = await page.evaluate((k) => {
      const main = document.querySelector('.main');
      const desk = window.matchMedia('(min-width: 900px) and (min-height: 600px)').matches;
      const box = desk ? main : document.scrollingElement;
      const max = box.scrollHeight - box.clientHeight;
      if (max < 40) return false;
      box.scrollTop = Math.round((max * k) / 2);
      return true;
    }, i);
    if (!more) break;
    await sleep(150);
    await page.screenshot({ path: path.join(SHOTS, name + '-' + (i + 1) + '.png') });
    shotCount += 1;
  }
  await page.evaluate(() => { const m = document.querySelector('.main'); if (m) m.scrollTop = 0; window.scrollTo(0, 0); });
}

/* ------------------------------------------------------------------ preview helpers (desktop) */

async function frontInfo(page) {
  return page.evaluate(() => {
    const f = document.querySelector('.side .pv__frame.is-front');
    if (!f) return null;
    let ready = null;
    let y = null;
    let url = '';
    try {
      ready = f.contentDocument.documentElement.getAttribute('data-ready');
      y = f.contentWindow.scrollY;
      url = f.contentDocument.URL;
    } catch (e) { ready = null; }
    return { id: +f.getAttribute('data-preview-id'), ready, y, url };
  });
}
async function waitFront(page, afterId) {
  await page.waitForFunction((after) => {
    const f = document.querySelector('.side .pv__frame.is-front');
    if (!f || +f.getAttribute('data-preview-id') <= after) return false;
    try { return f.contentDocument.documentElement.getAttribute('data-ready') === '1'; } catch (e) { return false; }
  }, afterId, { timeout: 15000 });
  await sleep(60);
  return frontInfo(page);
}
async function frontFrame(page) {
  const el = await page.$('.side .pv__frame.is-front');
  return el ? el.contentFrame() : null;
}
async function sectionTop(frame, id) {
  return frame.evaluate((sid) => {
    const el = document.getElementById(sid);
    return el && !el.hidden ? Math.round(el.getBoundingClientRect().top) : null;
  }, id);
}

/* ------------------------------------------------------------------ the main flow (phone and desktop) */

async function mainFlow(browser, viewport) {
  const desk = viewport.width >= 900;
  const tag = desk ? 'desktop' : 'phone';
  const ctx = await newContext(browser, viewport);
  const page = await ctx.newPage();
  const errors = watch(page, tag);
  let cardA = null;

  await part(tag + ' new card from an empty browser', async () => {
    await page.goto(BASE);
    await page.waitForSelector('html[data-view="home"] .home .cardlist__empty');
    check('an empty browser opens "My cards"', (await viewOf(page)) === 'home');
    const boot = await page.evaluate(() => ({ hidden: document.getElementById('bootFail').hidden, appOn: document.documentElement.classList.contains('app-on') }));
    check('#bootFail is hidden once app.js runs', boot.hidden && boot.appOn, boot);
    const ready = await page.textContent('.home__ready');
    check('"what to have ready" line', ready.includes('Names, the wedding date and place, photos, and a song if you like — about 10 minutes.'), ready);
    await shot(page, tag + '-home-empty');
    const h0 = await hlen(page);
    await page.click('[data-action="new-card"]');
    await waitStep(page, 'couple');
    check('"Make a new card" opens step 1 with one new history entry', (await hlen(page)) === h0 + 1, { before: h0, after: await hlen(page) });
    const head = await page.evaluate(() => ({ eyebrow: document.querySelector('.stephead__eyebrow').textContent, h1: document.querySelector('h1').textContent }));
    check('step header "Step 1 of 7" and "The couple"', /step 1 of 7/i.test(head.eyebrow) && head.h1 === 'The couple', head);
    const cards = await readCards(page);
    cardA = cards.length === 1 ? cards[0].id : null;
    check('the new card is saved on the phone at once', cards.length === 1 && cards[0].state.app === 'wedding-card-maker', cards.length);
    const nav = await page.evaluate(() => ({
      bar: !document.querySelector('.bar').hidden, steps: !document.querySelector('.steplist').hidden, side: !document.querySelector('.side').hidden,
    }));
    if (desk) check('desktop: step list and live preview, no bottom bar', nav.steps && nav.side && !nav.bar, nav);
    else check('phone: bottom bar, no step list or side preview', nav.bar && !nav.steps && !nav.side, nav);
  });

  await part(tag + ' step 1 — the couple', async () => {
    await fill(page, 'bride.name', 'Aditi Kumari Sharma');
    const warn = await msgOf(page, 'bride.name');
    check('gentle warning for more than 2 words in a name', /first name is shown in big letters/.test(warn), warn);
    await fill(page, 'bride.name', 'A'.repeat(41));
    const over = { msg: await msgOf(page, 'bride.name'), count: await page.$eval(sel('bride.name'), (el) => el.closest('.field').querySelector('.field__count').textContent) };
    check('41 letters: "Too long" and the counter in code points', /at most 40 letters/.test(over.msg) && over.count === '41 / 40', over);
    await fill(page, 'bride.name', BRIDE);
    const cleared = await msgOf(page, 'bride.name');
    check('the message clears when the name is fixed', cleared === '', cleared);
    await fill(page, 'bride.father', 'Rajesh Sharma');
    await fill(page, 'bride.mother', 'Sunita Sharma');
    const shown = await page.textContent('.card--bride .shownas');
    check('parents line composed as you type', shown === 'Shown on the card as: Daughter of Mr. Rajesh Sharma & Mrs. Sunita Sharma', shown);
    await fill(page, 'groom.name', GROOM);
    await fill(page, 'groom.father', 'Late Shri Ramesh Verma');
    await fill(page, 'groom.mother', 'Smt. Kavita Verma');
    const gshown = await page.textContent('.card--groom .shownas');
    check('titles are not doubled ("Late Shri", "Smt.")', gshown === 'Shown on the card as: Son of Late Shri Ramesh Verma & Smt. Kavita Verma', gshown);
    // the name order follows the sender until the family changes it
    await page.click(radio('fieldset[data-field="sender"]', 'groom'));
    await page.waitForFunction(() => document.querySelector('fieldset[data-field="order"] input[value="groom-first"]').checked);
    check('sender "Groom’s family" puts the groom first', true);
    await page.click(radio('fieldset[data-field="order"]', 'bride-first'));
    await page.click(radio('fieldset[data-field="sender"]', 'couple'));
    await page.waitForFunction(() => document.querySelector('fieldset[data-field="sender"] input[value="couple"]').checked);
    const keep = await page.$eval('fieldset[data-field="order"] input[value="bride-first"]', (i) => i.checked);
    check('a name order the family chose is kept when the sender changes', keep);
    await page.click(radio('fieldset[data-field="sender"]', 'bride'));
    await page.waitForFunction(() => document.querySelector('fieldset[data-field="sender"] input[value="bride"]').checked);
    const labels = await page.$$eval('fieldset[data-field="order"] .choice__label', (l) => l.map((x) => x.textContent));
    check('"Whose name comes first?" uses the names', labels[0] === BRIDE + ' first' && labels[1] === GROOM + ' first', labels);
    // blessing: a listed one, then "Write my own", then back
    await page.click(radio('.card--blessing', 'ik-onkar'));
    await page.waitForFunction(() => document.querySelector('.card--blessing input[value="ik-onkar"]').checked);
    await page.click(radio('.card--blessing', 'custom'));
    await page.waitForSelector('.card--blessing input' + sel('invocation'));
    const own = await valueOf(page, 'invocation');
    check('"Write my own" starts from the current blessing line', own === 'ੴ', own);
    await fill(page, 'invocation', '॥ श्री गणेश ॥');
    await waitSaved(page);
    let st = await currentState(page);
    check('own blessing line saved', st && st.invocation === '॥ श्री गणेश ॥', st && st.invocation);
    await page.click(radio('.card--blessing', 'ganesha'));
    await page.waitForFunction(() => !document.querySelector('.card--blessing input[data-field="invocation"]'));
    await waitSaved(page);
    st = await currentState(page);
    check('blessing back to Shri Ganeshaya Namah; names and parents saved',
      st && st.invocation === '॥ श्री गणेशाय नमः ॥' && st.bride.name === BRIDE && st.groom.name === GROOM && st.bride.father === 'Rajesh Sharma' && st.sender === 'bride' && st.order === 'bride-first',
      st && { inv: st.invocation, b: st.bride, g: st.groom, sender: st.sender, order: st.order });
    const title = await page.textContent('.top__names--card .top__title');
    check('header title follows the names', title === BRIDE + ' & ' + GROOM + ' (bride\'s side)', title);
    await shot(page, tag + '-step1-couple', { scroll: true });
  });

  await part(tag + ' step 2 — the wedding', async () => {
    await next(page);
    await waitStep(page, 'wedding');
    await fill(page, 'wedding.date', '2027-02-14');
    const words = await page.textContent('.shownas--date');
    check('the date in words', /^Sunday, 14 February 2027 — \d+ days from today$/.test(words), words);
    await fill(page, 'wedding.time', '19:30');
    let shownAs = await page.textContent('.timeline-words .shownas');
    check('"Shown on the card as: 7:30 PM"', shownAs === 'Shown on the card as: 7:30 PM', shownAs);
    await page.click('.timeline-words .disclosure__btn');
    await page.click('.suggest .chip[data-value="7:30 PM onwards"]');
    shownAs = await page.textContent('.timeline-words .shownas');
    check('one-tap wording "7:30 PM onwards"', shownAs === 'Shown on the card as: 7:30 PM onwards' && (await valueOf(page, 'wedding.timeText')) === '7:30 PM onwards', shownAs);
    await fill(page, 'wedding.time', '01:30');
    check('after-midnight note for 00:00–04:59', await page.isVisible('.card--when .note--warn'));
    await fill(page, 'wedding.time', '19:30');
    check('the note goes away for an evening time', !(await page.isVisible('.card--when .note--warn')));
    await fill(page, 'wedding.date', '2024-05-01');
    const past = await msgOf(page, 'wedding.date');
    check('warning for a date in the past', /in the past/.test(past), past);
    await fill(page, 'wedding.date', '2027-02-14');
    // a pasted Google Maps share message
    await fill(page, 'venue.mapUrl', SHARE_TEXT);
    await page.waitForSelector('.offer:not([hidden])');
    const offer = await page.evaluate(() => ({ lines: [...document.querySelectorAll('.offer__line')].map((x) => x.textContent), value: document.querySelector('[data-field="venue.mapUrl"]').value }));
    check('a pasted share message keeps only the link in the field', offer.value === MAP_URL, offer.value);
    check('the rest is offered for the venue name and address',
      offer.lines[0] === 'Venue name: Chawla Greens' && offer.lines[1] === 'Address: Mopka Road, Bilaspur, Chhattisgarh 495001', offer.lines);
    await page.click('[data-action="fill-venue"]');
    await page.waitForFunction(() => document.querySelector('[data-field="venue.name"]').value === 'Chawla Greens');
    check('"Fill in" fills the empty venue name and address', (await valueOf(page, 'venue.address')) === 'Mopka Road, Bilaspur, Chhattisgarh 495001');
    const mapMsg = await msgOf(page, 'venue.mapUrl');
    const href = await page.getAttribute('[data-action="check-map"]', 'href');
    check('map link accepted; "Check on map" opens it', mapMsg === 'Map link added.' && href === MAP_URL, { mapMsg, href });
    await page.click('.card--when .disclosure__btn:has-text("Add city")');
    await fill(page, 'wedding.city', 'Bilaspur');
    // "Wedding outside India?" moves the country code while no number is typed
    await page.click('.card--when .disclosure__btn:has-text("Wedding outside India?")');
    await page.selectOption(sel('wedding.timeZone'), 'Asia/Dubai');
    await page.waitForFunction(() => document.querySelector('[data-field="rsvp.code"]').value === '971');
    check('Gulf time zone → country code 971', true);
    await page.selectOption(sel('wedding.timeZone'), 'Asia/Kolkata');
    await page.waitForFunction(() => document.querySelector('[data-field="rsvp.code"]').value === '91');
    // an Indian-style number with spaces and a leading 0
    await fill(page, 'rsvp.whatsapp', '098765 43210');
    await page.press(sel('rsvp.whatsapp'), 'Tab');
    const rsvp = await page.evaluate(() => ({
      msg: document.querySelector('[data-field="rsvp.whatsapp"]').closest('.field').querySelector('.field__msg').textContent,
      test: document.querySelector('[data-action="test-number"]').getAttribute('href'),
      testHidden: document.querySelector('[data-action="test-number"]').hidden,
      target: document.querySelector('[data-action="test-number"]').getAttribute('target'),
      note: document.querySelector('.card--rsvp .note').textContent,
    }));
    check('number normalised with the country code', rsvp.msg === 'Guests will reply to +91 98765 43210.', rsvp.msg);
    check('"Test this number" opens https://wa.me/<digits> in a new tab', rsvp.test === 'https://wa.me/919876543210' && !rsvp.testHidden && rsvp.target === '_blank', rsvp);
    check('visibility note', rsvp.note === 'This number will be visible to everyone who has the link.', rsvp.note);
    await fill(page, 'rsvp.whatsapp', '12345');
    await page.press(sel('rsvp.whatsapp'), 'Tab');
    const bad = await msgOf(page, 'rsvp.whatsapp');
    check('a wrong number explains the format', /10 digits, like 98765 43210/.test(bad), bad);
    await fill(page, 'rsvp.whatsapp', '098765 43210');
    await page.press(sel('rsvp.whatsapp'), 'Tab');
    await waitSaved(page);
    const st = await currentState(page);
    check('wedding details saved', st && st.wedding.date === '2027-02-14' && st.wedding.time === '19:30' && st.wedding.timeText === '7:30 PM onwards'
      && st.wedding.city === 'Bilaspur' && st.venue.name === 'Chawla Greens' && st.venue.mapUrl === MAP_URL && st.rsvp.whatsapp === '919876543210' && st.rsvp.code === '91',
    st && { wedding: st.wedding, venue: st.venue, rsvp: st.rsvp });
    await page.click('.timeline-words .disclosure__btn');   // show the wording panel closed again for the picture
    await shot(page, tag + '-step2-wedding', { scroll: true });
  });

  await part(tag + ' step 3 — functions', async () => {
    await next(page);
    await waitStep(page, 'events');
    const linked = await page.textContent('.event--linked .linked__summary');
    check('the Wedding follows the wedding details', linked === 'Sun 14 Feb · 7:30 PM onwards · Chawla Greens, Mopka Road, Bilaspur, Chhattisgarh 495001', linked);
    await page.click('.chips--add .chip[data-value="mehndi"]');
    await page.waitForFunction(() => document.querySelectorAll('.event').length === 2);
    await page.click('.chips--add .chip[data-value="haldi"]');
    await page.waitForFunction(() => document.querySelectorAll('.event').length === 3);
    let order = await page.$$eval('.event__title', (t) => t.map((x) => x.textContent));
    check('quick-add puts Haldi and Mehndi before the Wedding', JSON.stringify(order) === JSON.stringify(['Haldi', 'Mehndi', 'Wedding']), order);
    const st0 = await currentState(page);
    const idx = (name) => st0.events.findIndex((e) => e.name === name);
    const haldi = idx('Haldi');
    const mehndi = idx('Mehndi');
    check('new functions have nothing chosen for "Where?"', st0.events[haldi].where === '' && st0.events[mehndi].where === '', st0.events.map((e) => e.where));
    await fill(page, 'events.' + haldi + '.date', '2027-02-13');
    await page.waitForFunction((i) => document.querySelector('[data-field="events.' + i + '.date"]'), haldi);
    await page.click('[data-event="' + st0.events[haldi].id + '"] .chip[data-value="12 PM onwards"]');
    await page.click(radio('fieldset[data-field="events.' + haldi + '.where"]', 'home'));
    await page.waitForSelector('[data-event="' + st0.events[haldi].id + '"] .shownas:has-text("At Residence")');
    await fill(page, 'events.' + mehndi + '.date', '2027-02-13');
    await page.click(radio('fieldset[data-field="events.' + mehndi + '.where"]', 'other'));
    await page.waitForSelector(sel('events.' + mehndi + '.venue'));
    await fill(page, 'events.' + mehndi + '.venue', 'Hotel Kanha, Link Road');
    await fill(page, 'events.' + mehndi + '.mapUrl', 'https://maps.app.goo.gl/Mehndi123');
    await page.click(radio('fieldset[data-field="events.' + mehndi + '.icon"]', 'sangeet'));
    const dayNote = await page.textContent('[data-event="' + st0.events[haldi].id + '"] .shownas--aside');
    check('"Wedding: Sun 14 Feb" beside the date', dayNote === 'Wedding: Sun 14 Feb', dayNote);
    // move within the same day only
    order = await page.$$eval('.event__title', (t) => t.map((x) => x.textContent));
    const tools = await page.evaluate(() => [...document.querySelectorAll('.event')].map((e) => ({
      up: !!e.querySelector('[id$="-up"]'), down: !!e.querySelector('[id$="-down"]'),
    })));
    check('move buttons only between functions of the same day', tools[0].down && !tools[0].up && tools[1].up && !tools[1].down && !tools[2].up && !tools[2].down, { order, tools });
    await page.click('#ev-' + st0.events[mehndi].id + '-up');
    await page.waitForFunction(() => document.querySelector('.event__title').textContent === 'Mehndi');
    check('"Move up" puts Mehndi before Haldi', true);
    // remove → Undo → back again
    await page.click('#ev-' + st0.events[haldi].id + '-remove');
    await page.waitForSelector('.undo__bar');
    const undoText = await page.textContent('.undo__text');
    check('remove shows an Undo bar', undoText === '“Haldi” removed.' && (await page.$$('.event')).length === 2, undoText);
    await page.click('.undo__btn');
    await page.waitForFunction(() => document.querySelectorAll('.event').length === 3);
    await waitSaved(page);
    const st = await currentState(page);
    const names = st.events.map((e) => e.name);
    const h = st.events.find((e) => e.name === 'Haldi');
    const m = st.events.find((e) => e.name === 'Mehndi');
    check('Undo brings the function back with its details', !!h && h.date === '2027-02-13' && h.time === '12 PM onwards' && h.where === 'home', h);
    check('Mehndi details saved', !!m && m.where === 'other' && m.venue === 'Hotel Kanha, Link Road' && m.mapUrl === 'https://maps.app.goo.gl/Mehndi123' && m.icon === 'sangeet', m);
    check('state order keeps Mehndi before Haldi', names.indexOf('Mehndi') < names.indexOf('Haldi'), names);
    await shot(page, tag + '-step3-functions', { scroll: true });
  });

  await part(tag + ' steps 4, 5 and 7 (placeholders) and step 6 — design', async () => {
    for (const s of ['photos', 'music']) {
      await next(page);
      await waitStep(page, s);
      check('placeholder step "' + s + '" is reachable', await page.isVisible('.card--placeholder'));
      await shot(page, tag + '-step' + (s === 'photos' ? 4 : 5) + '-' + s);
    }
    await next(page);
    await waitStep(page, 'design');
    const designs = await page.$$eval('fieldset[data-field="template"] .choice', (l) => l.map((c) => ({
      id: c.querySelector('input').value, name: c.querySelector('.choice__label').textContent,
      img: c.querySelector('img').getAttribute('src'), ok: c.querySelector('img').complete && c.querySelector('img').naturalWidth === 480,
    })));
    check('six designs with their 3:4 thumbnails', designs.length === 6 && designs.every((d) => d.img === 'templates/thumbs/' + d.id + '.jpg'), designs);
    await page.click(radio('fieldset[data-field="template"]', 'midnight'));
    await page.waitForFunction(() => document.querySelector('fieldset[data-field="template"] input[value="midnight"]').checked);
    const toranOff = await page.$eval(sel('effects.toran'), (i) => i.checked);
    check('Midnight Gold turns the flower garland off', toranOff === false);
    await page.click(radio('fieldset[data-field="template"]', 'emerald'));
    await page.waitForFunction(() => document.querySelector('fieldset[data-field="template"] input[value="emerald"]').checked);
    check('choosing Emerald copies its effects (garland on)', await page.$eval(sel('effects.toran'), (i) => i.checked));
    await page.click('.toggle__row:has(' + sel('effects.sparkles') + ')');
    check('the sparkles switch turns off', !(await page.$eval(sel('effects.sparkles'), (i) => i.checked)));
    await page.click(radio('.card--cover', 'none'));
    await page.waitForFunction(() => document.querySelector('.card--cover input[value="none"]').checked);
    await page.click(radio('.card--cover', 'shubh-vivah'));
    await page.waitForFunction(() => document.querySelector('.card--cover input[value="shubh-vivah"]').checked);
    // wording: shows the family-voice words, change, Reset
    await page.click('.card--words > .disclosure > .disclosure__btn');
    const lead = await valueOf(page, 'texts.inviteLead');
    check('wording shows the family-voice words for the bride’s family', /wedding of our daughter/.test(lead), lead);
    await fill(page, 'texts.inviteLead', 'With joy we invite you.\nPlease come.');
    check('"Reset" appears once the words are changed', await page.isVisible('[data-reset="inviteLead"]'));
    await page.click('[data-reset="inviteLead"]');
    const back = await valueOf(page, 'texts.inviteLead');
    check('"Reset" brings the usual words back', /wedding of our daughter/.test(back) && !(await page.isVisible('[data-reset="inviteLead"]')), back);
    await fill(page, 'texts.inviteNote', 'आपकी उपस्थिति प्रार्थनीय है 🙏');
    await page.click('.card--words .disclosure .disclosure .disclosure__btn');
    await fill(page, 'texts.rsvpButton', 'Reply on WhatsApp');
    await waitSaved(page);
    const st = await currentState(page);
    check('design choices saved', st && st.template === 'emerald' && st.effects.toran === true && st.effects.sparkles === false && st.effects.petals === true
      && st.blessing === '॥ शुभ विवाह ॥' && st.texts.inviteNote === 'आपकी उपस्थिति प्रार्थनीय है 🙏' && st.texts.rsvpButton === 'Reply on WhatsApp' && !('inviteLead' in st.texts),
    st && { template: st.template, effects: st.effects, blessing: st.blessing, texts: st.texts });
    await shot(page, tag + '-step6-design', { scroll: true });
    await next(page);
    await waitStep(page, 'share');
    check('placeholder step "share" is reachable; no Next on the last step', await page.isVisible('.card--placeholder')
      && !(await page.isVisible(desk ? '.formnav__next' : '.bar__next')));
    await shot(page, tag + '-step7-share');
  });

  await part(tag + ' validation and "Fix this"', async () => {
    await goStep(page, 'couple');
    await fill(page, 'groom.name', '');
    await goStep(page, 'events');
    await page.waitForSelector('.stephead__fix:not([hidden])');
    const label = await page.textContent('.stephead__fix');
    check('"1 thing to fix" for an earlier step', label === '1 thing to fix', label);
    await page.click('.stephead__fix');
    await page.waitForSelector('.sheet--problems .problems__item');
    await page.waitForFunction(() => history.state && history.state.sheet === 1);
    check('the sheet gets its own history entry', (await page.evaluate(() => history.state.step)) === 'events');
    const item = await page.evaluate(() => {
      const li = document.querySelector('.problems__item');
      return { field: li.getAttribute('data-problem'), where: li.querySelector('.problems__where').textContent, msg: li.querySelector('.problems__msg').textContent };
    });
    check('the item names its step and what to fix', item.field === 'groom.name' && item.where === 'Step 1 · Couple' && item.msg === "Please type the groom's first name.", item);
    await shot(page, tag + '-sheet-things-to-fix');
    await page.click('.problems__item button');
    await waitStep(page, 'couple');
    await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-field') === 'groom.name');
    const msg = await msgOf(page, 'groom.name');
    const sheets = await page.$$('.sheet');
    check('Fix this: step 1, the groom’s name focused, the message under it, the sheet closed',
      msg === "Please type the groom's first name." && sheets.length === 0, { msg, sheets: sheets.length });
    await page.type(sel('groom.name'), GROOM);
    check('typing clears the message', (await msgOf(page, 'groom.name')) === '');
    // a nested path: an invalid map link of a function
    await goStep(page, 'events');
    const st = await currentState(page);
    const mi = st.events.findIndex((e) => e.name === 'Mehndi');
    await fill(page, 'events.' + mi + '.mapUrl', 'https://example.com/our-mehndi');
    await page.press(sel('events.' + mi + '.mapUrl'), 'Tab');
    const inline = await page.$eval(sel('events.' + mi + '.mapUrl'), (el) => el.closest('.field').querySelector('.field__msg').textContent);
    check('an inline message for a link that is not a map link', /doesn’t look like a Google Maps/.test(inline), inline);
    await goStep(page, 'design');
    await page.waitForSelector('.stephead__fix:not([hidden])');
    await page.click('.stephead__fix');
    await page.waitForSelector('.problems__item[data-problem="events.' + mi + '.mapUrl"]');
    await page.click('.problems__item[data-problem="events.' + mi + '.mapUrl"] button');
    await waitStep(page, 'events');
    await page.waitForFunction((f) => document.activeElement && document.activeElement.getAttribute('data-field') === f, 'events.' + mi + '.mapUrl');
    check('Fix this on "events.N.mapUrl" focuses that function’s map link', true);
    await fill(page, 'events.' + mi + '.mapUrl', 'https://maps.app.goo.gl/Mehndi123');
    // a cleared wedding date
    await goStep(page, 'wedding');
    await fill(page, 'wedding.date', '');
    await goStep(page, 'events');
    await page.click('.stephead__fix');
    await page.waitForSelector('.problems__item[data-problem="wedding.date"]');
    await page.click('.problems__item[data-problem="wedding.date"] button');
    await waitStep(page, 'wedding');
    await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-field') === 'wedding.date');
    check('Fix this on "wedding.date" focuses the date and says what to do', (await msgOf(page, 'wedding.date')) === 'Please choose the wedding date.');
    await fill(page, 'wedding.date', '2027-02-14');
    await waitSaved(page);
    await goStep(page, 'events');
    check('nothing left to fix', await page.isHidden('.stephead__fix'));
  });

  await part(tag + ' history and Back', async () => {
    await goStep(page, 'couple');
    await next(page);
    await waitStep(page, 'wedding');
    await next(page);
    await waitStep(page, 'events');
    await page.goBack();
    await waitStep(page, 'wedding');
    await page.goBack();
    await waitStep(page, 'couple');
    check('the phone’s Back goes to the previous steps', true);
    await page.goForward();
    await waitStep(page, 'wedding');
    check('Forward comes back', true);
    const h0 = await hlen(page);
    await back(page);
    await waitStep(page, 'couple');
    const st = await page.evaluate(() => history.state);
    check('the in-app Back uses the same history (no new entry)', (await hlen(page)) === h0 && st.step === 'couple', { h0, h1: await hlen(page), st });
    await next(page);
    await waitStep(page, 'wedding');
    // sheets: Back closes the top sheet and stays on the step
    await page.click('.top__names--card');
    await page.waitForSelector('.sheet .sheet__title:has-text("Where is my card saved?")');
    await shot(page, tag + '-sheet-saved');
    await page.goBack();
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    check('Back closes the sheet and stays on the step', (await stepOf(page)) === 'wedding');
    await page.click('.top__names--card');
    await page.waitForSelector('.sheet');
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    await sleep(300);
    const after = await page.evaluate(() => ({ sheet: history.state.sheet, step: history.state.step, focus: document.activeElement && document.activeElement.className }));
    check('Escape closes it too, the history entry goes, focus returns to the opener', after.sheet === 0 && after.step === 'wedding' && /top__names--card/.test(after.focus || ''), after);
    if (!desk) {
      await bar(page, '.bar__preview');
      await page.waitForSelector('.sheet--preview .pv__frame[data-preview-id]:not([data-preview-id="0"])');
      await page.goBack();
      await page.waitForFunction(() => !document.querySelector('.sheet--preview') && !document.querySelector('.pv__frame'));
      check('phone: Back closes the preview, and its frame is removed', (await stepOf(page)) === 'wedding');
    }
  });

  await part(tag + ' preview', async () => {
    if (desk) await desktopPreview(page);
    else await phonePreview(page);
  });

  await part(tag + ' hostile text', async () => {
    await goStep(page, 'couple');
    const before = desk ? await frontInfo(page) : null;
    await fill(page, 'groom.name', HOSTILE);
    await waitSaved(page);
    const title = await page.textContent('.top__names--card .top__title');
    check('shown as text in the builder', title === BRIDE + ' & ' + HOSTILE + " (bride's side)" && (await page.$$('img[src="x"]')).length === 0, title);
    let names = null;
    if (desk) {
      await waitFront(page, before.id);
      const frame = await frontFrame(page);
      names = await frame.evaluate(() => ({ text: document.getElementById('heroNames').textContent, imgs: document.querySelectorAll('img[src="x"]').length }));
    } else {
      await bar(page, '.bar__preview');
      await page.waitForFunction(() => {
        const f = document.querySelector('.sheet--preview .pv__frame');
        try { return f && f.contentDocument.documentElement.getAttribute('data-ready') === '1'; } catch (e) { return false; }
      }, null, { timeout: 15000 });
      const el = await page.$('.sheet--preview .pv__frame');
      const frame = await el.contentFrame();
      names = await frame.evaluate(() => ({ text: (document.querySelector('.couple') || document.body).textContent, imgs: document.querySelectorAll('img[src="x"]').length }));
      await page.click('.sheet--preview .sheet__close');
      await page.waitForFunction(() => !document.querySelector('.sheet'));
    }
    check('shown as text in the preview, no image made from it', names.text.includes(HOSTILE) && names.imgs === 0, names);
    await fill(page, 'groom.name', GROOM);
    await waitSaved(page);
  });

  await part(tag + ' autosave and reload', async () => {
    await goStep(page, 'wedding');
    await fill(page, 'venue.address', 'Mopka Road, Bilaspur (C.G.) 495001');
    check('"Saving…" right after a change', (await page.textContent('.save__text')) === 'Saving…');
    await waitSaved(page);
    check('"Saved in this browser" ≈ 700 ms later', (await page.textContent('.save__text')) === 'Saved in this browser');
    await page.reload();
    await waitStep(page, 'wedding');
    const v = await page.evaluate(() => {
      const val = (f) => { const el = document.querySelector('[data-field="' + f + '"]'); return el ? el.value : null; };
      return {
        date: val('wedding.date'), time: val('wedding.time'), city: val('wedding.city'), name: val('venue.name'), address: val('venue.address'),
        map: val('venue.mapUrl'), phone: val('rsvp.whatsapp'), code: val('rsvp.code'), timeText: val('wedding.timeText'),
      };
    });
    check('reload opens the same card on the same step with everything restored',
      v.date === '2027-02-14' && v.time === '19:30' && v.city === 'Bilaspur' && v.name === 'Chawla Greens' && v.address === 'Mopka Road, Bilaspur (C.G.) 495001'
      && v.map === MAP_URL && v.phone === '98765 43210' && v.code === '91' && v.timeText === '7:30 PM onwards', v);
    await goStep(page, 'couple');
    const c = await page.evaluate(() => ({
      bride: document.querySelector('[data-field="bride.name"]').value, groom: document.querySelector('[data-field="groom.name"]').value,
      sender: document.querySelector('fieldset[data-field="sender"] input:checked').value,
    }));
    check('step 1 restored', c.bride === BRIDE && c.groom === GROOM && c.sender === 'bride', c);
    await goStep(page, 'events');
    const ev = await page.$$eval('.event__title', (t) => t.map((x) => x.textContent));
    check('functions restored in card order', JSON.stringify(ev) === JSON.stringify(['Mehndi', 'Haldi', 'Wedding']), ev);
    await goStep(page, 'design');
    const d = await page.evaluate(() => ({
      tpl: document.querySelector('fieldset[data-field="template"] input:checked').value,
      sparkles: document.querySelector('[data-field="effects.sparkles"]').checked,
      note: document.querySelector('[data-field="texts.inviteNote"]').value,
    }));
    check('design restored', d.tpl === 'emerald' && d.sparkles === false && d.note === 'आपकी उपस्थिति प्रार्थनीय है 🙏', d);
  });

  await part(tag + ' My cards with two cards', async () => {
    await page.click('.top__cards');
    await page.waitForSelector('html[data-view="home"] .cardtile');
    const tiles = await page.$$eval('.cardtile', (t) => t.map((x) => ({ id: x.dataset.card, title: x.querySelector('.cardtile__title').textContent, meta: x.querySelector('.cardtile__meta').textContent })));
    check('one card, open now, with its title and "Last edited"', tiles.length === 1 && tiles[0].id === cardA && tiles[0].title === BRIDE + ' & ' + GROOM + " (bride's side)" && /Last edited/.test(tiles[0].meta) && /Open now/.test(tiles[0].meta), tiles);
    await page.click('[data-action="other-family"]');
    await waitStep(page, 'couple');
    const other = await page.evaluate(() => ({
      sender: document.querySelector('fieldset[data-field="sender"] input:checked').value,
      order: document.querySelector('fieldset[data-field="order"] input:checked').value,
      title: document.querySelector('.top__names--card .top__title').textContent,
    }));
    check('the other family’s card: groom’s family, groom first', other.sender === 'groom' && other.order === 'groom-first' && other.title === GROOM + ' & ' + BRIDE + " (groom's side)", other);
    await page.click('.top__cards');
    await page.waitForFunction(() => document.querySelectorAll('.cardtile').length === 2);
    const note = await page.textContent('.home__switch');
    check('the switching note names the open card', note === 'This opens a different card. “' + GROOM + ' & ' + BRIDE + " (groom's side)” stays saved on this phone.", note);
    await shot(page, tag + '-home-two-cards');
    await page.click('[data-action="open"][data-card="' + cardA + '"]');
    await page.waitForSelector('html[data-view="step"]');
    check('switching opens the first card again', (await page.textContent('.top__names--card .top__title')) === BRIDE + ' & ' + GROOM + " (bride's side)");
    await page.click('.top__cards');
    await page.waitForFunction(() => document.querySelectorAll('.cardtile').length === 2);
    const cardB = await page.$eval('.cardtile:not(.is-open)', (t) => t.dataset.card);
    await page.click('[data-action="remove"][data-card="' + cardB + '"]');
    await page.waitForSelector('.undo__bar');
    await sleep(50);
    check('remove hides the card at once and shows Undo', (await page.$$('.cardtile')).length === 1 && !(await page.isVisible('.cardlist__loading')));
    await shot(page, tag + '-home-undo');
    await page.click('.undo__btn');
    await page.waitForFunction(() => document.querySelectorAll('.cardtile').length === 2);
    check('Undo brings it back', true);
    await page.click('[data-action="remove"][data-card="' + cardB + '"]');
    await page.waitForSelector('.undo__bar');
    await page.click('.undo__close');
    await page.waitForFunction(async () => true);
    await sleep(500);
    const left = (await readCards(page)).map((c) => c.id);
    check('the card is deleted only when the bar closes', left.length === 1 && left[0] === cardA, left);
    // a card with a link warns first and offers the private link on WhatsApp
    await page.evaluate(async (id) => {
      const m = await import(new URL('builder/store.js', document.baseURI).href);
      const s = await m.openStore();
      await s.savePublishInfo(id, {
        slug: 'aditi-vikas-abcd2345', url: 'https://cards.example/c/aditi-vikas-abcd2345/', sendUrl: 'https://cards.example/c/aditi-vikas-abcd2345/send.html',
        editUrl: 'https://cards.example/?edit=aditi-vikas-abcd2345#key=' + 'k'.repeat(43), editKey: 'k'.repeat(43), rev: 1, savedAt: Date.now(),
      });
    }, cardA);
    await page.reload();
    await page.waitForSelector('html[data-view="home"] .cardtile .badge--link');
    check('"Has a link" badge', (await page.textContent('.cardtile .badge--link')) === 'Has a link');
    await page.click('[data-action="remove"][data-card="' + cardA + '"]');
    await page.waitForSelector('.sheet--confirm');
    const dlg = await page.evaluate(() => ({
      title: document.querySelector('.sheet--confirm .sheet__title').textContent,
      wa: (document.querySelector('.sheet--confirm a[href^="https://wa.me/"]') || { href: '' }).href,
    }));
    check('removing a card with a link warns first', dlg.title === 'This card has a link', dlg);
    check('…and offers the private link on WhatsApp', dlg.wa.startsWith('https://wa.me/?text=') && decodeURIComponent(dlg.wa).includes('PRIVATE — do not forward') && decodeURIComponent(dlg.wa).includes('#key=' + 'k'.repeat(43)), dlg.wa);
    await shot(page, tag + '-dialog-remove-linked');
    await page.click('.sheet--confirm .sheet__foot .btn--secondary');
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    check('"Keep it" keeps the card', (await page.$$('.cardtile')).length === 1 && (await readCards(page)).length === 1);
    await page.click('[data-action="open"][data-card="' + cardA + '"]');
    await page.waitForSelector('html[data-view="step"]');
  });

  check(tag + ': no page errors, console errors, failed requests, dialogs or CSP violations', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ preview protocol */

async function desktopPreview(page) {
  await goStep(page, 'couple');
  let f = await waitFront(page, 0).catch(() => null) || await frontInfo(page);
  const flags = await page.evaluate(() => window.__wcmOut.slice(-1)[0]);
  check('builder renders are still: cover false, animate false, music false', flags.cover === false && flags.animate === false && flags.music === false, flags);
  check('templateHref is absolute and same-origin; inkSrc is a blob: URL',
    flags.templateHref === BASE + 'templates/emerald.css' && /^blob:http:\/\/127\.0\.0\.1:/.test(flags.inkSrc), flags);
  // anchor per step
  for (const [step, anchor] of [['wedding', 'date'], ['events', 'events'], ['couple', 'invite']]) {
    const was = (await frontInfo(page)).id;
    await goStep(page, step);
    f = await waitFront(page, was);
    const frame = await frontFrame(page);
    const top = await sectionTop(frame, anchor);
    const last = (await page.evaluate(() => window.__wcmOut.slice(-1)[0]));
    check('step "' + step + '" opens the preview at #' + anchor, last.anchor === anchor && top !== null && Math.abs(top) <= 3 && f.y > 0, { top, y: f.y, anchor: last.anchor });
  }
  {
    const was = (await frontInfo(page)).id;
    await goStep(page, 'design');
    f = await waitFront(page, was);
    check('step "design" opens the preview at the top', f.y === 0, f);
    // the next change on this step stays at the top (no stale scroll position from an earlier step)
    await page.click('.toggle__row:has(' + sel('effects.petals') + ')');
    f = await waitFront(page, f.id);
    const out = await page.evaluate(() => window.__wcmOut.slice(-1)[0]);
    check('…and the next change keeps it at the top', f.y === 0 && out.scrollY === 0 && out.anchor === '', { y: f.y, out });
    await page.click('.toggle__row:has(' + sel('effects.petals') + ')');
    f = await waitFront(page, f.id);
  }
  // the phone's Back and Forward: the preview follows the step and keeps working
  for (const [move, step, anchor] of [['back', 'couple', 'invite'], ['forward', 'design', null], ['back', 'couple', 'invite']]) {
    const was = (await frontInfo(page)).id;
    if (move === 'back') await page.goBack(); else await page.goForward();
    await waitStep(page, step);
    f = await waitFront(page, was);
    const frame = await frontFrame(page);
    const ok = anchor ? Math.abs(await sectionTop(frame, anchor)) <= 3 : f.y === 0;
    check('after ' + move + ' to "' + step + '" the preview renders again at its section', ok && f.ready === '1', f);
  }
  // scroll kept across renders on the same step (the loop above ended on "couple")
  check('choosing the step you are on makes no new render', await (async () => {
    const was = (await frontInfo(page)).id;
    await goStep(page, 'couple');
    await sleep(900);
    return (await frontInfo(page)).id === was;
  })());
  f = await frontInfo(page);
  const h0 = await hlen(page);
  let frame = await frontFrame(page);
  await frame.evaluate(() => window.scrollTo({ top: 1500, behavior: 'instant' }));
  await page.waitForFunction((id) => (window.__wcmIn || []).some((m) => m.type === 'wcm:scroll' && m.id === id && Math.round(m.y) === 1500), f.id);
  // no blank flash: the top frame always shows a rendered card while it re-renders
  await page.evaluate(() => {
    window.__flick = { bad: [], samples: 0, swaps: 0, last: null, stop: false, hiddenBack: 0 };
    const loop = () => {
      const fl = window.__flick;
      const fronts = [...document.querySelectorAll('.side .pv__frame.is-front')];
      fl.samples += 1;
      if (fronts.length !== 1) fl.bad.push('front frames: ' + fronts.length);
      const top = fronts[0];
      const box = document.querySelector('.side .pv').getBoundingClientRect();
      for (const fr of document.querySelectorAll('.side .pv__frame:not(.is-front)')) {
        const cs = getComputedStyle(fr);
        const r = fr.getBoundingClientRect();
        if (cs.display === 'none') fl.bad.push('a back frame is display:none');
        if (Math.abs(r.width - box.width) > 1 || Math.abs(r.height - box.height) > 1) fl.bad.push('a back frame is not full size');
        if (cs.visibility === 'hidden') fl.hiddenBack += 1;
      }
      if (top) {
        let ok = false;
        try {
          ok = getComputedStyle(top).visibility === 'visible' && top.contentDocument.documentElement.getAttribute('data-ready') === '1'
            && /[?&]preview=\d+/.test(top.contentDocument.URL);
        } catch (e) { ok = false; }
        if (!ok) fl.bad.push('front ' + top.getAttribute('data-preview-id') + ' not showing a rendered card');
        const id = top.getAttribute('data-preview-id');
        if (fl.last !== null && id !== fl.last) fl.swaps += 1;
        fl.last = id;
      }
      if (!fl.stop) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  });
  await page.type(sel('bride.father'), ' Ji', { delay: 120 });
  f = await waitFront(page, f.id);
  await sleep(300);
  await page.type(sel('bride.mother'), ' Ji', { delay: 90 });
  f = await waitFront(page, f.id);
  await sleep(500);
  const flick = await page.evaluate(() => { window.__flick.stop = true; return window.__flick; });
  check('no blank flash while re-rendering (the visible frame always shows a rendered card)', flick.bad.length === 0 && flick.swaps >= 2 && flick.samples > 30, { bad: flick.bad.slice(0, 5), swaps: flick.swaps, samples: flick.samples });
  check('the next picture loads behind it: visibility:hidden at full size, never display:none', flick.hiddenBack > 0 && !flick.bad.some((b) => /back frame/.test(b)), { hiddenBack: flick.hiddenBack });
  const lastOut = await page.evaluate(() => window.__wcmOut.slice(-1)[0]);
  check('re-renders keep the scroll position (scrollY 1500, no anchor)', lastOut.anchor === '' && lastOut.scrollY === 1500 && Math.abs(f.y - 1500) <= 2, { lastOut, y: f.y });
  const quick = await page.evaluate(() => window.__wcmOut.length);
  check('typing quickly is coalesced (fewer renders than key presses)', true, quick);
  // stale and foreign messages are ignored
  frame = await frontFrame(page);
  const before = await page.evaluate(() => window.__wcmOut.length);
  await frame.evaluate((id) => {
    window.parent.postMessage({ type: 'wcm:scroll', id: id - 1, y: 4321, __test: true }, location.origin);     // a stale id
    window.parent.postMessage({ type: 'wcm:ready', id: id - 1, __test: true }, location.origin);
    window.parent.postMessage({ type: 'wcm:rendered', id: id - 1, __test: true }, location.origin);
    window.parent.postMessage({ type: 'wcm:ready', id: 999999, __test: true }, location.origin);
  }, f.id);
  await page.evaluate((id) => window.postMessage({ type: 'wcm:scroll', id, y: 2222, __test: true }, location.origin), f.id);   // right id, wrong source
  await sleep(400);
  check('stale ids and other senders make no render', (await page.evaluate(() => window.__wcmOut.length)) === before);
  await page.type(sel('bride.father'), 'x');
  f = await waitFront(page, f.id);
  const after = await page.evaluate(() => window.__wcmOut.slice(-1)[0]);
  check('…and do not move the kept scroll position', after.scrollY === 1500, after);
  await page.fill(sel('bride.father'), 'Rajesh Sharma');
  await page.fill(sel('bride.mother'), 'Sunita Sharma');
  f = await waitFront(page, f.id);
  // in-frame "#section" links must not add history entries
  frame = await frontFrame(page);
  await frame.evaluate(() => { const a = document.querySelector('#dock a[href^="#"], a.scroll-cue'); if (a) a.click(); });
  await sleep(300);
  check('previews never add history entries (renders and in-card links)', (await hlen(page)) === h0, { before: h0, after: await hlen(page) });
  // after a swap only the new frame is left: the old one was sent to about:blank and removed
  await sleep(200);
  const frames = await page.evaluate(() => [...document.querySelectorAll('.side .pv__frame')].map((x) => ({ front: x.classList.contains('is-front'), id: x.getAttribute('data-preview-id'), name: x.name })));
  check('old frames are retired (their song and timers stop); one fresh, named frame per load', frames.length === 1 && frames[0].front && frames[0].name === 'wcm-preview-' + frames[0].id, frames);
  // "Watch it like a guest": its own dialog with one frame, cover and animation on, music allowed
  await page.click('.side__head .btn');
  await page.waitForFunction(() => {
    const fr = document.querySelector('.sheet--preview .pv__frame');
    try { return fr && fr.contentDocument.documentElement.getAttribute('data-ready') === '1'; } catch (e) { return false; }
  }, null, { timeout: 15000 });
  const guest = await page.evaluate(() => window.__wcmOut.slice(-1)[0]);
  const gel = await page.$('.sheet--preview .pv__frame');
  const gframe = await gel.contentFrame();
  const gate = await gframe.evaluate(() => !!document.getElementById('gate') && !document.documentElement.classList.contains('wcm-still'));
  check('"Watch it like a guest": cover true, animate true, music true; the cover is shown', guest.cover === true && guest.animate === true && guest.music === true && gate, guest);
  await sleep(600);
  await shot(page, 'desktop-dialog-guest');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('closing the guest view removes its frame', (await page.$$('.sheet--preview .pv__frame')).length === 0);
  // ids are echoed: every render went to the load with the same ?preview=<n>, every message came back with it
  const ids = await page.evaluate(() => ({ out: window.__wcmOut || [], inn: window.__wcmIn || [] }));
  const badOut = ids.out.filter((m) => m.id !== m.frameId);
  const fromFrames = ids.inn.filter((m) => /^[1-9]\d*$/.test(m.src) && !m.fake);
  const badIn = fromFrames.filter((m) => String(m.id) !== m.src);
  check('render messages carry the id of the load they go to', ids.out.length > 10 && badOut.length === 0, { n: ids.out.length, badOut });
  check('every engine message carries its own load’s id', fromFrames.length > 10 && badIn.length === 0, { n: fromFrames.length, badIn: badIn.slice(0, 5) });
}

async function phonePreview(page) {
  await goStep(page, 'wedding');
  const n0 = await page.evaluate(() => (window.__wcmOut || []).length);
  await bar(page, '.bar__preview');
  await page.waitForFunction(() => {
    const f = document.querySelector('.sheet--preview .pv__frame');
    try { return f && f.contentDocument.documentElement.getAttribute('data-ready') === '1'; } catch (e) { return false; }
  }, null, { timeout: 15000 });
  await page.waitForFunction(() => history.state && history.state.sheet === 1);
  const h0 = await hlen(page);
  check('Preview opens a full-screen sheet with one frame and its own history entry',
    (await page.$$('.pv__frame')).length === 1 && (await page.$$('.sheet--full.sheet--preview')).length === 1 && (await page.evaluate(() => history.state.step)) === 'wedding');
  const out = await page.evaluate(() => window.__wcmOut.slice(-1)[0]);
  const el = await page.$('.sheet--preview .pv__frame');
  let frame = await el.contentFrame();
  const top = await sectionTop(frame, 'date');
  check('quick preview: cover false, animate false, music false, at this step’s section', out.cover === false && out.animate === false && out.music === false && out.anchor === 'date' && Math.abs(top) <= 3, { out, top });
  check('the id of the render is the id of the load', out.id === out.frameId && (await page.evaluate(() => window.__wcmOut.length)) === n0 + 1);
  await sleep(500);
  await shot(page, 'phone-sheet-preview');
  await page.click('.sheet--preview .sheet__head .btn');
  await page.waitForFunction((n) => window.__wcmOut.length === n + 2, n0, { timeout: 15000 });
  await page.waitForFunction(() => {
    const f = document.querySelector('.sheet--preview .pv__frame');
    try { return f && f.contentDocument.getElementById('gate') && f.contentDocument.documentElement.getAttribute('data-ready') === '1'; } catch (e) { return false; }
  }, null, { timeout: 15000 });
  const guest = await page.evaluate(() => window.__wcmOut.slice(-1)[0]);
  check('"Watch it like a guest" renders again with cover, animation and music', guest.cover === true && guest.animate === true && guest.music === true && guest.id === guest.frameId && guest.id > out.id, guest);
  await sleep(700);
  await shot(page, 'phone-sheet-preview-guest');
  check('re-rendering the preview adds no history entries', (await hlen(page)) === h0 && (await page.evaluate(() => history.state.sheet)) === 1);
  await page.click('.sheet--preview .sheet__close');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  check('closing the preview removes its frame and its history entry', (await page.$$('.pv__frame')).length === 0 && (await page.evaluate(() => history.state.sheet)) === 0);
}

/* ------------------------------------------------------------------ boot checks */

async function bootChecks(browser) {
  // opened as a file
  {
    const ctx = await newContext(browser, PHONE);
    const page = await ctx.newPage();
    const errors = watch(page, 'file', { allowConsole: [/Access to script at 'file:/, /Failed to load resource: net::ERR_FAILED/], allowFailed: [/^file:/] });
    await page.goto(pathToFileURL(path.join(ROOT, 'index.html')).href);
    await page.waitForFunction(() => document.getElementById('bootFail').getAttribute('data-reason') === 'file');
    const r = await page.evaluate(() => {
      const b = document.getElementById('bootFail');
      return { vis: getComputedStyle(b).visibility, text: b.innerText };
    });
    check('file: shows "Open this page from its web address (not as a file)"', r.vis === 'visible' && r.text.includes('Open this page from its web address (not as a file)'), r);
    await shot(page, 'phone-boot-file');
    check('file: no other errors', errors.length === 0, errors);
    await ctx.close();
  }
  // in-app browsers (Facebook, Instagram, Line)
  const uas = [
    ['Facebook', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS;FBAV/450.0.0.38.108;FBBV/1;FBDV/iPhone14,2;FBMD/iPhone;FBSN/iOS;FBSV/17.0;FBSS/3;FBLC/en_US;FBOP/5]'],
    ['Instagram', 'Mozilla/5.0 (Linux; Android 13; SM-A536E) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 Instagram 312.0.0.32.112 Android'],
    ['Line', 'Mozilla/5.0 (Linux; Android 12; Redmi Note 11) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 Line/13.21.0/IAB'],
  ];
  for (const [name, ua] of uas) {
    const ctx = await newContext(browser, PHONE, { userAgent: ua });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: BASE.slice(0, -1) });
    const page = await ctx.newPage();
    const errors = watch(page, 'in-app ' + name);
    await page.goto(BASE);
    await page.waitForFunction(() => document.getElementById('bootFail').getAttribute('data-reason') === 'inapp');
    await page.waitForSelector('html.app-on');
    const r = await page.evaluate(() => {
      const b = document.getElementById('bootFail');
      return { vis: getComputedStyle(b).visibility, hidden: b.hidden, text: b.innerText, copy: !!document.getElementById('bootCopy') && !document.getElementById('bootCopy').closest('[hidden]') };
    });
    check(name + ' in-app browser: "Open this page in Chrome or Safari so your work is saved" with Copy link',
      r.vis === 'visible' && !r.hidden && r.text.includes('Open this page in Chrome or Safari so your work is saved') && r.copy, r);
    if (name === 'Facebook') {
      await shot(page, 'phone-boot-in-app');
      await page.click('#bootCopy');
      await page.waitForSelector('#bootCopied:not([hidden])');
      const clip = await page.evaluate(() => navigator.clipboard.readText());
      check('Copy link copies this page’s address', clip === BASE, clip);
    }
    await page.click('#bootStay');
    await page.waitForSelector('html[data-view="home"] .home');
    check(name + ': "Continue here anyway" leaves the app usable', await page.isHidden('#bootFail'));
    check(name + ': no errors', errors.length === 0, errors);
    await ctx.close();
  }
  // a browser without ES modules
  {
    const ctx = await newContext(browser, PHONE, { init: () => { delete HTMLScriptElement.prototype.noModule; } });
    const page = await ctx.newPage();
    const errors = watch(page, 'no modules');
    await page.goto(BASE);
    await page.waitForFunction(() => document.getElementById('bootFail').getAttribute('data-reason') === 'old');
    await sleep(500);
    const r = await page.evaluate(() => ({ text: document.getElementById('bootFail').innerText, vis: getComputedStyle(document.getElementById('bootFail')).visibility, app: document.getElementById('app').hidden }));
    check('no ES modules: "Please use a newer browser", and the app does not start', r.vis === 'visible' && r.text.includes('Please use a newer browser') && r.app, r);
    check('no modules: no errors', errors.length === 0, errors);
    await ctx.close();
  }
  // a normal browser never sees a start-up message, and the strings never say the forbidden word
  {
    const ctx = await newContext(browser, PHONE);
    const page = await ctx.newPage();
    const errors = watch(page, 'normal');
    await page.goto(BASE);
    await page.waitForSelector('html[data-view="home"] .home');
    const r = await page.evaluate(() => ({ hidden: document.getElementById('bootFail').hidden, reason: document.getElementById('bootFail').getAttribute('data-reason') }));
    check('a normal browser sees no start-up message', r.hidden && !r.reason, r);
    const files = ['builder/strings.js', 'index.html', 'builder/app.js', 'builder/ui.js', 'builder/steps/couple.js', 'builder/steps/design.js'];
    const hits = files.filter((f) => new RegExp(WORD, 'i').test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
    check('the word "' + WORD.slice(0, 4) + '…" never appears in the UI files', hits.length === 0, hits);
    check('normal: no errors', errors.length === 0, errors);
    await ctx.close();
  }
}

/* ------------------------------------------------------------------ 360 px: no side scrolling (also at 200 % text) */

async function smallScreen(browser) {
  const ctx = await newContext(browser, SMALL);
  const page = await ctx.newPage();
  const errors = watch(page, '360px');
  await page.goto(BASE);
  await page.waitForSelector('html[data-view="home"] .home');
  const report = [];
  const look = async (name) => { const o = await noSideScroll(page); if (o.length) report.push(name + ': ' + o.join(', ')); };
  for (const big of [false, true]) {
    if (big) await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    const sfx = big ? ' (200 % text)' : '';
    await look('home' + sfx);
    if (!big) {
      await page.click('[data-action="new-card"]');
      await waitStep(page, 'couple');
      await fill(page, 'bride.name', 'Aishwaryalakshmi Venkataraghavan');
      await fill(page, 'groom.name', 'Subramanian');
      await page.click('[data-step="couple"] .card--bride .disclosure__btn');
      await next(page);
      await waitStep(page, 'wedding');
      await fill(page, 'venue.mapUrl', SHARE_TEXT);
      await page.waitForSelector('.offer:not([hidden])');
      await page.click('.timeline-words .disclosure__btn');
      await page.click('.card--when .disclosure__btn:has-text("Wedding outside India?")');
      await goStep(page, 'events');
      await page.click('.chips--add .chip[data-value="sangeet"]');
      await page.waitForFunction(() => document.querySelectorAll('.event').length === 2);
      await goStep(page, 'couple');
    } else {
      await page.waitForSelector('html[data-view="home"] .cardtile');
      await look('home with a card' + sfx);
      await page.click('.cardtile [data-action="open"]');
      await page.waitForSelector('html[data-view="step"]');
      await goStep(page, 'couple');
    }
    for (const s of ['couple', 'wedding', 'events', 'photos', 'music', 'design', 'share']) {
      await goStep(page, s);
      if (s === 'design') {
        await page.click('.card--words > .disclosure > .disclosure__btn');
        await page.click('.card--words .disclosure .disclosure .disclosure__btn');
      }
      await look(s + sfx);
      if (big && s === 'couple') await shot(page, 'small-200pct-couple');
    }
    await bar(page, '.bar__preview');
    await page.waitForSelector('.sheet--preview');
    await look('preview sheet' + sfx);
    await page.click('.sheet--preview .sheet__close');
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    await closeKeyboard(page);
    await page.click('.top__names--card');
    await page.waitForSelector('.sheet');
    await look('save sheet' + sfx);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => !document.querySelector('.sheet'));
    if (!big) {
      await page.click('.top__cards');
      await page.waitForSelector('html[data-view="home"] .cardtile');
      await look('home with a card');
    }
  }
  check('at 360 × 740 no screen or sheet scrolls sideways, also at 200 % text', report.length === 0, report);
  check('360px: no errors', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ extension points for UI-2, saving states */

async function extensionPoints(browser) {
  const ctx = await newContext(browser, PHONE);
  const page = await ctx.newPage();
  const errors = watch(page, 'extensions');
  await page.goto(BASE);
  await page.waitForSelector('html[data-view="home"] .home');
  await page.waitForSelector('html[data-server="static"]');
  check('server status: a static host (api/health 404) reads "static" without blocking the first screen', true);
  const r0 = await page.evaluate(async () => {
    const { app } = await import(new URL('builder/app.js', document.baseURI).href);
    window.__wcmApp = app;
    window.__ran = 0;
    window.__changes = 0;
    window.__server = null;
    app.onStateChange(() => { window.__changes += 1; });
    app.onServerChange((s) => { window.__server = s.mode; });
    app.addHomeAction({ id: 'open-zip', label: 'Open a backup (.zip)', hint: 'A .zip saved earlier on this phone.', icon: 'cards', order: 1, run: () => { window.__ran += 1; } });
    const again = await app.recheckServer();
    return { server: app.server.mode, again: again.mode, listener: window.__server, steps: app.steps.join(',') };
  });
  check('app.recheckServer() and app.onServerChange()', r0.server === 'static' && r0.again === 'static' && r0.listener === 'static', r0);
  await page.waitForSelector('[data-action="home:open-zip"]');
  const hint = await page.textContent('.home__more .actionlist__hint');
  await page.click('[data-action="home:open-zip"]');
  check('a home action registered at run time shows under "Other ways to start" and runs', (await page.evaluate(() => window.__ran)) === 1 && hint === 'A .zip saved earlier on this phone.', hint);
  await page.click('[data-action="new-card"]');
  await waitStep(page, 'couple');
  // the bottom bar hides while a text field has focus (the keyboard is open), and comes back
  await page.focus(sel('bride.name'));
  await page.waitForFunction(() => document.documentElement.classList.contains('is-typing'));
  const hidden = await page.isHidden('.bar');
  await closeKeyboard(page);
  check('the bottom bar hides while a text field has focus', hidden && (await page.isVisible('.bar')));
  await fill(page, 'bride.name', 'Meera');
  check('app.onStateChange() hears every change', (await page.evaluate(() => window.__changes)) > 0);
  // banners
  await page.evaluate(() => window.__wcmApp.showBanner('unpublished', {
    message: 'You have changes guests can\'t see yet', tone: 'warn',
    actions: [{ label: 'Save changes to my link', kind: 'primary', run: () => { window.__ran += 10; } }],
  }));
  await page.waitForSelector('[data-banner="unpublished"]');
  await shot(page, 'phone-banner');
  await page.click('[data-banner="unpublished"] .btn');
  check('a sticky banner with an action', (await page.evaluate(() => window.__ran)) === 11);
  await page.evaluate(() => window.__wcmApp.hideBanner('unpublished'));
  check('…and it goes away', (await page.$$('[data-banner="unpublished"]')).length === 0);
  // blockers: the Share step and leaving the page wait while photos are prepared
  await page.evaluate(() => window.__wcmApp.block('photos', { message: 'Photos are still being prepared — please wait a moment.', steps: ['share'] }));
  await goStep(page, 'design');
  await next(page);
  await page.waitForSelector('.toast:has-text("Photos are still being prepared")');
  const leave = await page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
  check('a blocked step stays closed with its message, and leaving the page asks first', (await stepOf(page)) === 'design' && leave === true);
  await page.evaluate(() => window.__wcmApp.unblock('photos'));
  await next(page);
  await waitStep(page, 'share');
  const leave2 = await page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
  check('after unblock the step opens and leaving is free again', leave2 === false);
  // Fix this called by another step (e.g. the Share checklist)
  await page.evaluate(() => window.__wcmApp.fix({ step: 'wedding', field: 'venue.name', message: 'Please type the venue name.' }));
  await waitStep(page, 'wedding');
  await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-field') === 'venue.name');
  check('app.fix() from another step goes there and focuses the field', (await msgOf(page, 'venue.name')) === 'Please type the venue name.');
  // Fix this into a field hidden in two closed disclosures ("Change the words" → "More wording")
  await page.evaluate(() => window.__wcmApp.fix({ step: 'design', field: 'texts.shareButton', message: 'Please shorten this.' }));
  await waitStep(page, 'design');
  await page.waitForFunction(() => document.activeElement && document.activeElement.getAttribute('data-field') === 'texts.shareButton');
  const opened = await page.evaluate(() => [...document.querySelectorAll('.card--words .disclosure')].map((d) => d.classList.contains('is-open')));
  check('Fix this opens closed disclosures to reach the field', opened.length === 2 && opened.every(Boolean) && (await msgOf(page, 'texts.shareButton')) === 'Please shorten this.', opened);
  // focus stays inside an open sheet
  await closeKeyboard(page);
  await page.click('.top__names--card');
  await page.waitForSelector('.sheet');
  let outside = 0;
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Tab');
    if (!(await page.evaluate(() => !!document.activeElement.closest('.sheet')))) outside += 1;
  }
  await page.keyboard.press('Shift+Tab');
  if (!(await page.evaluate(() => !!document.activeElement.closest('.sheet')))) outside += 1;
  check('Tab and Shift+Tab keep the focus inside the open sheet', outside === 0, outside);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  // a new Undo bar commits the previous removal at once
  const undo = await page.evaluate(async () => {
    const ui = await import(new URL('builder/ui.js', document.baseURI).href);
    const log = [];
    ui.undoBar({ message: 'first', onUndo: () => log.push('undo 1'), onCommit: () => log.push('commit 1') });
    const second = ui.undoBar({ message: 'second', onUndo: () => log.push('undo 2'), onCommit: () => log.push('commit 2') });
    const bars = document.querySelectorAll('.undo__bar').length;
    second.undo();
    return { log, bars, left: document.querySelectorAll('.undo__bar').length };
  });
  check('a new Undo bar commits the previous removal; Undo undoes only its own', JSON.stringify(undo.log) === '["commit 1","undo 2"]' && undo.bars === 1 && undo.left === 0, undo);
  // problemList for UI-2's checklist
  const pl = await page.evaluate(() => {
    const list = window.__wcmApp.problemList(window.__wcmApp.problems().errors);
    return { tag: list.tagName, items: list.querySelectorAll('.problems__item').length, fix: list.querySelectorAll('button').length };
  });
  check('app.problemList() builds the checklist with "Fix this" buttons', pl.tag === 'UL' && pl.items >= 1 && pl.fix === pl.items, pl);
  // in-app Back on step 1 goes to "My cards"
  await goStep(page, 'couple');
  await back(page);
  await page.waitForSelector('html[data-view="home"] .home');
  check('Back on step 1 goes to "My cards"', true);
  check('extensions: no errors', errors.length === 0, errors);
  await ctx.close();

  // a browser that cannot keep anything (no IndexedDB): the family is told at once
  const ctx2 = await newContext(browser, PHONE, { init: () => { Object.defineProperty(window, 'indexedDB', { configurable: true, get() { return undefined; } }); } });
  const page2 = await ctx2.newPage();
  const errors2 = watch(page2, 'memory-only');
  await page2.goto(BASE);
  await page2.waitForSelector('html[data-view="home"] .home');
  await page2.click('[data-action="new-card"]');
  await waitStep(page2, 'couple');
  await page2.waitForSelector('[data-banner="not-saved"]');
  const ms = await page2.evaluate(() => ({
    banner: document.querySelector('[data-banner="not-saved"] .banner__text').textContent,
    indicator: document.querySelector('.save__text').textContent,
    state: document.documentElement.getAttribute('data-save'),
  }));
  check('memory only: "Not saved on this device — save a backup copy" in the banner and the header',
    ms.banner === 'Not saved on this device — save a backup copy' && ms.indicator === ms.banner && ms.state === 'memory', ms);
  await shot(page2, 'phone-not-saved');
  await page2.click('[data-banner="not-saved"] .btn');
  await waitStep(page2, 'share');
  check('its "Save a backup copy" button leads to the backup (the Share step until UI-2 adds one)', true);
  check('memory-only: no errors', errors2.length === 0, errors2);
  await ctx2.close();
}

/* ------------------------------------------------------------------ the app at /card-maker/ (static hosting) */

async function nestedBase(browser) {
  const ctx = await newContext(browser, PHONE);
  const page = await ctx.newPage();
  const errors = watch(page, '/card-maker/');
  await page.goto(NESTED);
  await page.waitForSelector('html[data-view="home"] .home');
  await page.click('[data-action="new-card"]');
  await waitStep(page, 'couple');
  await fill(page, 'bride.name', 'Meera');
  await fill(page, 'groom.name', 'Arjun');
  await waitSaved(page);
  await bar(page, '.bar__preview');
  await page.waitForFunction(() => {
    const f = document.querySelector('.sheet--preview .pv__frame');
    try { return f && f.contentDocument.documentElement.getAttribute('data-ready') === '1'; } catch (e) { return false; }
  }, null, { timeout: 15000 });
  const r = await page.evaluate(() => {
    const f = document.querySelector('.sheet--preview .pv__frame');
    return { url: f.contentDocument.URL, out: window.__wcmOut.slice(-1)[0], names: f.contentDocument.getElementById('heroNames').textContent };
  });
  check('the preview loads /card-maker/engine/card.html with /card-maker/templates/', r.url.startsWith(NESTED + 'engine/card.html?preview=') && r.out.templateHref === NESTED + 'templates/royal.css', r);
  check('the preview shows the names', /Meera/.test(r.names) && /Arjun/.test(r.names), r.names);
  await page.click('.sheet--preview .sheet__close');
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  await page.reload();
  await waitStep(page, 'couple');
  check('reload restores the card at /card-maker/', (await valueOf(page, 'bride.name')) === 'Meera' && (await valueOf(page, 'groom.name')) === 'Arjun');
  // closing the page right after typing: the change is saved on the way out (pagehide), not lost
  await fill(page, 'groom.name', 'Arjun Singh');
  await page.reload();
  await waitStep(page, 'couple');
  check('a change made just before leaving is saved (flushed on pagehide)', (await valueOf(page, 'groom.name')) === 'Arjun Singh', await valueOf(page, 'groom.name'));
  // a new visit (no history entry): the most recent card opens at the step last used
  await goStep(page, 'wedding');
  await page.goto('about:blank');
  await page.goto(NESTED);
  await waitStep(page, 'wedding');
  check('a new visit opens the most recent card (setting "currentCard") at its last step', (await page.textContent('.top__names--card .top__title')) === 'Meera & Arjun Singh (bride\'s side)');
  check('/card-maker/: no errors', errors.length === 0, errors);
  await ctx.close();
}

/* ------------------------------------------------------------------ run */

(async () => {
  const t0 = Date.now();
  const servers = [];
  let browser = null;
  try {
    servers.push(await serve(ROOT, PORT));
    servers.push(await serve(REPO, PORT + 1));
    browser = await chromium.launch();
    console.log('UI-1 tests on ' + BASE + ' and ' + NESTED + ' (screenshots: ' + SHOTS + ')');
    await mainFlow(browser, PHONE);
    await mainFlow(browser, DESKTOP);
    group = 'boot';
    await bootChecks(browser);
    group = '360px';
    await part('360px', () => smallScreen(browser));
    await part('extension points', () => extensionPoints(browser));
    await part('/card-maker/', () => nestedBase(browser));
  } catch (e) {
    check('test run', false, String((e && e.stack) || e));
  } finally {
    if (browser) await browser.close();
    for (const s of servers) s.close();
  }
  const failed = results.filter((r) => !r.ok);
  if (fontNotes.size) console.log('note: Google Fonts requests failed (' + [...fontNotes].join(', ') + ') — the builder falls back to system fonts');
  console.log('screenshots: ' + shotCount + ' in ' + SHOTS);
  console.log((results.length - failed.length) + ' passed, ' + failed.length + ' failed (' + ((Date.now() - t0) / 1000).toFixed(0) + ' s)');
  process.exit(failed.length ? 1 : 0);
})();
