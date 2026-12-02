// Engine tests: the card renderer in preview mode, with generated photos and sound (no real media),
// plus an exported-style site for the send page.
// Run:  PORT=8871 node card-maker/tests/engine.test.js      (needs Playwright + Chromium; uses PORT and PORT+1)
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { serve } = require('./serve');

const PORT = +(process.env.PORT || 8871);
const ROOT = path.resolve(__dirname, '..');            // card-maker/
const HARNESS = `http://127.0.0.1:${PORT}/tests/engine-harness.html`;
const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });

// a published-style site (engine files + a config) in a temp folder, for the send page and a plain card
function makeSite(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wcm-engine-'));
  const E = path.join(ROOT, 'engine');
  fs.mkdirSync(path.join(dir, 'ornaments'));
  fs.copyFileSync(path.join(E, 'card.html'), path.join(dir, 'index.html'));
  for (const f of ['card.css', 'card.js', 'send.html', 'send.css', 'send.js', 'template.css']) fs.copyFileSync(path.join(E, f), path.join(dir, f));
  for (const f of ['mandala.svg', 'mandala-ink.svg']) fs.copyFileSync(path.join(E, 'ornaments', f), path.join(dir, 'ornaments', f));
  fs.writeFileSync(path.join(dir, 'config.js'), 'window.WEDDING = ' + JSON.stringify(config).replace(/</g, '\\u003c') + ';\n');
  return dir;
}

(async () => {
  const srv = await serve(ROOT, PORT);
  const browser = await chromium.launch();
  const errors = [];
  let expected404 = [];                                   // requests a test makes fail on purpose
  const watch = (page) => {
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => {
      if (m.type() !== 'error') return;
      const at = (m.location() && m.location().url) || '';
      if (/^Failed to load resource/.test(m.text()) && expected404.some(u => at.endsWith(u))) return;   // a deliberate 404
      errors.push('console: ' + m.text() + (at ? ' @ ' + at : ''));
    });
    page.on('response', r => { if (r.status() >= 400 && !expected404.some(u => r.url().endsWith(u))) errors.push('http ' + r.status() + ' ' + r.url()); });
    page.on('dialog', d => { errors.push('DIALOG ' + d.message()); d.dismiss(); });
  };
  const newCtx = async (opts) => {
    const ctx = await browser.newContext(Object.assign({ viewport: { width: 420, height: 900 } }, opts || {}));
    // CSP violations in any frame become console errors (and so fail the run)
    await ctx.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', e => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));
    });
    return ctx;
  };
  const open = async (cfgOver, msgOver) => {
    const ctx = await newCtx();
    // keep a handle on the card's Audio object (init scripts also run inside the iframe)
    await ctx.addInitScript(() => { const A = window.Audio; window.Audio = function (src) { const a = new A(src); window.__audio = a; return a; }; });
    const page = await ctx.newPage(); watch(page);
    await page.goto(HARNESS, { waitUntil: 'load' });
    await page.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:ready'), null, { timeout: 10000 });
    await page.evaluate(([c, m]) => window.render(c, m), [cfgOver || null, msgOver || null]);
    await page.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:rendered'), null, { timeout: 10000 });
    const frame = page.frame({ url: /card\.html\?preview/ });
    await frame.evaluate(() => document.fonts.ready);
    return { ctx, page, frame };
  };
  try {
    /* 1. full render through the preview protocol, cover shown */
    let { ctx, page, frame } = await open();
    const cover = await frame.evaluate(() => ({ names: document.querySelector('.gate__names').textContent.replace(/\s+/g, ' ').trim(),
      mono: document.querySelector('.gate__mono').textContent, btn: document.querySelector('[data-text="openButton"]').textContent,
      ready: document.documentElement.getAttribute('data-ready'), d800: getComputedStyle(document.documentElement).getPropertyValue('--d800').trim(),
      body: document.body.className }));
    check('cover from config; empty wording override keeps the default; template css loaded before render; body class wcm-card',
      cover.names === 'Ananya & Rohan' && cover.mono === 'A&R' && cover.btn === 'Open Invitation' && cover.ready === '1' && cover.d800 === '17, 30, 66' &&
      /\bwcm-card\b/.test(cover.body), JSON.stringify(cover));
    const ids = await page.evaluate(() => window.log.filter(m => m && /^wcm:/.test(m.type)).map(m => m.type + ':' + m.id));
    check('every message from the engine carries the preview id', ids.length >= 2 && ids.every(x => /:1$/.test(x)), JSON.stringify(ids));
    await frame.click('#openBtn');
    await page.waitForTimeout(2600);
    const body = await frame.evaluate(() => ({
      date: document.querySelector('#heroDate').textContent, sub: document.querySelector('#heroCity').textContent,
      slides: document.querySelectorAll('.hero__slide').length, toranHidden: document.querySelector('#toran').hidden,
      lead: document.querySelector('[data-text="inviteLead"]').innerHTML, quote: document.querySelector('[data-text="quote"]').textContent,
      arch: (document.querySelector('.arch__line path') || { getAttribute: () => '' }).getAttribute('d'),
      venueMapHidden: document.querySelector('#venueMap').hidden,
      evMaps: [...document.querySelectorAll('.event')].map(e => (e.querySelector('.event__map') || { getAttribute: () => null }).getAttribute('href')),
      evName2: document.querySelectorAll('.event__name')[1].textContent,
      rsvp: document.querySelector('#rsvpBtn').getAttribute('href'),
      chapters: [...document.querySelectorAll('.chapter__title')].map(x => x.textContent),
      chapterNo: [...document.querySelectorAll('.chapter__no')].map(x => x.textContent),
      wideTiles: document.querySelectorAll('.pgrid__item--wide').length,
      portraits: document.querySelectorAll('.person .arch').length,
      dock: [...document.querySelectorAll('#dock a')].map(a => a.textContent),
      plainQuote: document.querySelector('#quote').classList.contains('quote--plain') }));
    check('time zone: 7:30 PM Dubai time shown as Dubai time', body.date === '14 February 2027' && body.sub === 'Sunday · 7:30 PM · Dubai', JSON.stringify(body));
    check('missing slideshow id skipped; garland switched off by effects', body.slides === 1 && body.toranHidden, JSON.stringify(body));
    check('wording overrides keep line breaks and show markup as text', body.lead === 'Line one<br>Line &lt;two&gt;' && body.quote === 'Custom quote', body.lead);
    check('arch outline follows the template --arch-path', body.arch.startsWith('M0,150 V50 A50'), body.arch);
    check('javascript: links refused, https kept, markup in names shown as text', body.venueMapHidden &&
      JSON.stringify(body.evMaps) === JSON.stringify(['https://maps.app.goo.gl/x', null]) && body.evName2 === '<img src=x onerror=alert(1)>', JSON.stringify(body));
    check('RSVP number reduced to digits; dock says RSVP', /^https:\/\/wa\.me\/919876543210\?text=/.test(body.rsvp || '') && body.dock.includes('RSVP'), body.rsvp + ' ' + body.dock);
    check('empty album dropped and the shown albums numbered 01…; landscape photo gets a wide tile; both portraits shown; quote has its photo',
      JSON.stringify(body.chapters) === JSON.stringify(['Album <b>1</b>']) && JSON.stringify(body.chapterNo) === '["01"]' &&
      body.wideTiles === 2 && body.portraits === 2 && !body.plainQuote, JSON.stringify(body));
    const mus = await frame.evaluate(async () => {
      const a = window.__audio;
      if (!a) return null;
      for (let i = 0; i < 40 && (a.paused || a.currentTime < 12); i++) await new Promise(r => setTimeout(r, 100));
      return { t: +a.currentTime.toFixed(1), paused: a.paused, loop: a.loop, pressed: document.querySelector('#musicBtn').getAttribute('aria-pressed') };
    });
    check('song starts at musicStart (12 s) after opening the cover and loops by hand', mus && !mus.paused && mus.t >= 12 && mus.t < 20 && mus.loop === false && mus.pressed === 'true', JSON.stringify(mus));
    await ctx.close();

    /* 2. long names, one portrait missing, phone width */
    ({ ctx, page, frame } = await open({
      couple: { first: { name: 'Aishwaryalakshmi', role: 'The Bride', parents: '', photo: '' },
                second: { name: 'Venkataraghavan Subramanian', role: 'The Groom', parents: '', photo: 'p3' } }
    }, { cover: true }));
    await page.setViewportSize({ width: 360, height: 760 });
    await page.evaluate(() => { const f = document.getElementById('card'); f.style.width = '360px'; f.style.height = '760px'; });
    await page.waitForTimeout(800);
    const fit = await frame.evaluate(() => {
      const r = document.createRange();
      const els = [...document.querySelectorAll('.gate__names, .hero__names .n, .person__name, .closing__names')];
      return { nophoto: document.querySelector('#couple').classList.contains('couple--nophoto'),
        tooWide: els.filter(el => { const p = el.parentElement; r.selectNodeContents(el); return r.getBoundingClientRect().width > p.clientWidth; }).map(el => el.className),
        pageOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
    });
    check('long names fit at 360 px; with one portrait missing, names are stacked without frames', fit.nophoto && fit.tooWide.length === 0 && !fit.pageOverflow, JSON.stringify(fit));
    await ctx.close();

    /* 3. preview protocol details: cover:false, scroll restore, scroll reports, one render per load */
    ({ ctx, page, frame } = await open(null, { cover: false, scrollY: 1400 }));
    await page.waitForTimeout(500);
    const pv = await frame.evaluate(() => ({ gate: !!document.querySelector('#gate'), y: Math.round(window.scrollY) }));
    check('cover:false skips the cover; scrollY restored', !pv.gate && Math.abs(pv.y - 1400) < 5, JSON.stringify(pv));
    await frame.evaluate(() => window.scrollTo({ top: 2200, behavior: 'instant' }));
    await page.waitForTimeout(500);
    const ys = await page.evaluate(() => window.log.filter(m => m && m.type === 'wcm:scroll').map(m => m.y));
    check('preview reports scroll position', ys.length > 0 && Math.abs(ys[ys.length - 1] - 2200) < 5, JSON.stringify(ys));
    await page.evaluate(() => window.render(null, { scrollY: 0 }));
    await page.waitForTimeout(800);
    const rendered = await page.evaluate(() => window.log.filter(m => m && m.type === 'wcm:rendered').length);
    check('a second render message is ignored (one render per page load)', rendered === 1, String(rendered));
    await ctx.close();

    /* 3b. a render that opens at the top still reports where it is (the builder keeps that position) */
    ({ ctx, page, frame } = await open(null, { cover: false, scrollY: 0 }));
    await page.waitForTimeout(500);
    const y0 = await page.evaluate(() => window.log.filter(m => m && m.type === 'wcm:scroll').map(m => m.y));
    check('a render that opens at the top reports scroll position 0', y0.length > 0 && y0[0] === 0, JSON.stringify(y0));
    await ctx.close();

    /* 4. animate:false + anchor: final state at once, opens at the requested section */
    ({ ctx, page, frame } = await open(null, { cover: false, animate: false, anchor: 'venue', scrollY: 50 }));
    const still = await frame.evaluate(() => {
      const els = [...document.querySelectorAll('[data-reveal]')];
      const v = document.getElementById('venue').getBoundingClientRect().top;
      return { notIn: els.filter(e => !e.classList.contains('is-in')).length, total: els.length, venueTop: Math.round(v),
        eyebrowOpacity: getComputedStyle(document.querySelector('.hero__eyebrow')).opacity };
    });
    check('animate:false shows every section in its final state at once; anchor opens the preview at the venue',
      still.total > 10 && still.notIn === 0 && Math.abs(still.venueTop) < 4 && still.eyebrowOpacity === '1', JSON.stringify(still));
    await page.waitForTimeout(600);
    const stillGone = await frame.evaluate(() => document.documentElement.classList.contains('wcm-still'));
    check('the still mode switches itself off after the first frames', !stillGone, String(stillGone));
    await ctx.close();

    /* 5. wrong preview id ignored; a missing template stylesheet is reported and the base look is used */
    expected404 = ['/tests/fixtures/no-such-design.css'];
    {
      const c5 = await newCtx(); const p5 = await c5.newPage(); watch(p5);
      await p5.goto(HARNESS, { waitUntil: 'load' });
      await p5.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:ready'), null, { timeout: 10000 });
      await p5.evaluate(() => { window.frameId = 7; return window.render(null, { cover: false }); });   // stale id: ignored
      await p5.waitForTimeout(700);
      const ignored = await p5.evaluate(() => !window.log.some(m => m && m.type === 'wcm:rendered'));
      await p5.evaluate(() => { window.frameId = 1; return window.render(null, { cover: false, templateHref: new URL('fixtures/no-such-design.css', location.href).href }); });
      await p5.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:rendered'), null, { timeout: 10000 });
      const err = await p5.evaluate(() => window.log.filter(m => m && m.type === 'wcm:error'));
      const f5 = p5.frame({ url: /card\.html\?preview/ });
      const d800 = await f5.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--d800').trim());
      check('a render for another preview id is ignored', ignored, String(ignored));
      check('a design stylesheet that fails to load is reported (wcm:error) and the card still renders in the base look',
        err.length === 1 && err[0].what === 'template' && /no-such-design\.css$/.test(err[0].href) && err[0].id === 1 && d800 === '78, 16, 22', JSON.stringify({ err, d800 }));
      await c5.close();
    }
    expected404 = [];

    /* 6. a card with no photos and no RSVP number */
    ({ ctx, page, frame } = await open({
      photos: {}, heroPhotos: [], invitePhoto: '', quotePhoto: '', closingPhoto: '', gallery: [],
      couple: { first: { name: 'Meera', role: 'The Bride', parents: '', photo: '' }, second: { name: 'Arjun', role: 'The Groom', parents: '', photo: '' } },
      rsvp: { whatsapp: '' }, music: ''
    }, { cover: false, animate: false }));
    const bare = await frame.evaluate(() => ({
      momentsHidden: document.getElementById('moments').hidden,
      dock: [...document.querySelectorAll('#dock a')].map(a => a.textContent),
      plainQuote: document.querySelector('#quote').classList.contains('quote--plain'),
      quoteH: Math.round(document.querySelector('#quote').getBoundingClientRect().height),
      vh: window.innerHeight,
      rsvpHidden: document.getElementById('rsvpBtn').hidden,
      imgs: document.querySelectorAll('main img:not(.watermark)').length,
      musicHidden: !document.getElementById('musicBtn') || document.getElementById('musicBtn').hidden || getComputedStyle(document.getElementById('musicBtn')).display === 'none' }));
    check('no photos: "Our Moments" and its dock link hidden; the quote is a compact band; no RSVP button and the dock says Blessings',
      bare.momentsHidden && !bare.dock.includes('Moments') && bare.plainQuote && bare.quoteH < bare.vh * 0.6 && bare.rsvpHidden &&
      bare.dock.includes('Blessings') && !bare.dock.includes('RSVP'), JSON.stringify(bare));
    await ctx.close();

    /* 7. focus point → object-position (and per-size focus on the wide backgrounds) */
    {
      const c7 = await newCtx(); const p7 = await c7.newPage(); watch(p7);
      await p7.goto(HARNESS, { waitUntil: 'load' });
      await p7.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:ready'), null, { timeout: 10000 });
      await p7.evaluate(async () => {
        const cfg = await window.buildConfig();
        cfg.photos.p1.f = [20, 80]; cfg.photos.p6.f = [70, 10]; cfg.photos.p4.f = [33, 66];
        document.getElementById('card').contentWindow.postMessage({ type: 'wcm:render', id: 1, config: cfg,
          templateHref: new URL('fixtures/engine-navy.css', location.href).href, cover: false, animate: false }, location.origin);
      });
      await p7.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:rendered'), null, { timeout: 10000 });
      const f7 = p7.frame({ url: /card\.html\?preview/ });
      const fp = await f7.evaluate(() => ({
        hero: getComputedStyle(document.querySelector('.hero__slide img')).objectPosition,
        quoteImg: document.querySelector('#quoteBg img').getAttribute('style'),
        quotePos: getComputedStyle(document.querySelector('#quoteBg img')).objectPosition }));
      check('photo focus point becomes object-position (tall photo on phones, wide photo\'s focus kept for big screens)',
        fp.hero === '20% 80%' && /--fp:70% 10%/.test(fp.quoteImg) && /--fp-w:33% 66%/.test(fp.quoteImg) && fp.quotePos === '70% 10%', JSON.stringify(fp));
      await c7.close();
    }

    /* 8. bare engine page without data */
    const c8 = await newCtx();
    const p8 = await c8.newPage(); watch(p8);
    await p8.goto(`http://127.0.0.1:${PORT}/engine/card.html`, { waitUntil: 'load' });
    const msg = await p8.evaluate(() => document.querySelector('.gate__inner').textContent.trim());
    check('engine page without data shows a friendly message', msg === 'This invitation could not be loaded.', msg);
    await c8.close();

    /* 9. a published-style site: the card under its CSP, and the send page (phone numbers, remembered wording) */
    const cfg = await (async () => {
      const c = await newCtx(); const p = await c.newPage();
      await p.goto(HARNESS, { waitUntil: 'load' });
      const conf = await p.evaluate(async () => {
        const x = await window.buildConfig();
        x.photos = {}; x.heroPhotos = []; x.invitePhoto = ''; x.quotePhoto = ''; x.closingPhoto = ''; x.gallery = []; x.music = '';
        x.couple.first.photo = ''; x.couple.second.photo = '';
        x.phoneCode = '91'; x.side = 'bride';
        x.whatsappMessage = 'Namaste {name}\nPlease come.\n{link}';
        return x;
      });
      await c.close();
      return conf;
    })();
    const site = makeSite(cfg);
    const srv2 = await serve(site, PORT + 1);
    try {
      const c9 = await newCtx({ viewport: { width: 390, height: 844 } });
      await c9.addInitScript(() => {
        if (location.pathname.endsWith('send.html') && !sessionStorage.getItem('seeded')) {
          sessionStorage.setItem('seeded', '1');
          localStorage.setItem('wcm-message:/', JSON.stringify({ v: 'My own words {name}', base: 'an older card message' }));
        }
      });
      const p9 = await c9.newPage(); watch(p9);
      await p9.goto(`http://127.0.0.1:${PORT + 1}/`, { waitUntil: 'load' });
      await p9.waitForFunction(() => document.documentElement.getAttribute('data-ready') === '1', null, { timeout: 10000 });
      const pub = await p9.evaluate(() => ({ csp: !!document.querySelector('meta[http-equiv="Content-Security-Policy"]'), names: document.querySelector('.gate__names').textContent.replace(/\s+/g, ' ').trim() }));
      check('a published-style card renders under its own CSP with no violations', pub.csp && pub.names === 'Ananya & Rohan', JSON.stringify(pub));

      // in-card links scroll without adding history entries (the phone's Back leaves the card in one press)
      const h0 = await p9.evaluate(() => history.length);
      await p9.click('#openBtn');
      await p9.waitForTimeout(1200);
      const nav = await p9.evaluate(async () => {
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const links = [...document.querySelectorAll('#dock a')].map((a) => a.getAttribute('href'));
        const out = { links, hash: '', len: 0, eventsTop: null, cueTop: null };
        const events = document.querySelector('#dock a[href="#events"]');
        if (events) { events.click(); await wait(1500); out.eventsTop = Math.round(document.getElementById('events').getBoundingClientRect().top); }
        const cue = document.querySelector('a.scroll-cue');
        if (cue) { cue.click(); await wait(1500); out.cueTop = Math.round(document.getElementById('invite').getBoundingClientRect().top); }
        out.hash = location.hash;
        out.len = history.length;
        return out;
      });
      check('dock and scroll-cue links scroll to their section without a history entry or a #hash',
        nav.links.includes('#events') && nav.eventsTop !== null && Math.abs(nav.eventsTop) < 4 && nav.cueTop !== null && Math.abs(nav.cueTop) < 4 &&
        nav.hash === '' && nav.len === h0, JSON.stringify({ h0, ...nav }));

      await p9.goto(`http://127.0.0.1:${PORT + 1}/send.html`, { waitUntil: 'load' });
      const s0 = await p9.evaluate(() => ({ body: document.body.className, changed: !document.getElementById('changed').hidden, msg: document.getElementById('msg').value,
        hint: document.getElementById('phoneHint').textContent }));
      const wa = async (v) => { await p9.fill('#phone', v); return p9.evaluate(() => ({ href: document.getElementById('wa').getAttribute('href'), bad: !document.getElementById('phoneBad').hidden })); };
      const a = await wa('98765 43210'), b = await wa('+91-98765-43210'), c = await wa('098765 43210'), d = await wa('+971 50 123 4567'),
        e = await wa('0091 98765 43210'), f = await wa('12345'), g = await wa('');
      const nums = [a, b, c, d, e, f, g].map(x => (x.href.match(/^https:\/\/wa\.me\/(\d*)\?/) || [])[1] + (x.bad ? '!' : ''));
      check('send page: body class wcm-send; numbers typed the Indian way become 91… ; +/00 kept; a wrong number is flagged and not used',
        /\bwcm-send\b/.test(s0.body) && JSON.stringify(nums) === JSON.stringify(['919876543210', '919876543210', '919876543210', '971501234567', '919876543210', '!', '']) &&
        /10-digit/.test(s0.hint), JSON.stringify({ nums, hint: s0.hint }));
      check('send page offers the new card message when the saved wording was based on an older one',
        s0.changed && s0.msg === 'My own words {name}', JSON.stringify(s0));
      await p9.click('#useNew');
      const s1 = await p9.evaluate(() => ({ changed: !document.getElementById('changed').hidden, msg: document.getElementById('msg').value,
        out: document.getElementById('out').textContent, saved: localStorage.getItem('wcm-message:/') }));
      await p9.fill('#msg', 'Short note without the link');
      const s2 = await p9.evaluate(() => ({ out: document.getElementById('out').textContent, saved: JSON.parse(localStorage.getItem('wcm-message:/') || 'null') }));
      check('"Use the new message" restores the card\'s message; a message without {link} still ends with the link; edits are stored with their base',
        !s1.changed && s1.msg === cfg.whatsappMessage && s1.saved === null && /Please come\.\nhttp:\/\/127\.0\.0\.1:\d+\/$/.test(s1.out) &&
        /^Short note without the link\n\nhttp:\/\/127\.0\.0\.1:\d+\/$/.test(s2.out) && s2.saved && s2.saved.base === cfg.whatsappMessage,
        JSON.stringify({ s1, s2 }));
      await c9.close();
    } finally {
      srv2.close();
      fs.rmSync(site, { recursive: true, force: true });
    }

    check('no script errors, failed requests, CSP violations or pop-ups', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close();
    srv.close();
  }
  let failed = 0;
  for (const r of results) { if (!r.ok) failed++; console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '\n       ' + String(r.detail).slice(0, 900))); }
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
