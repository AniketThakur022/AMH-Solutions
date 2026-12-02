// Engine tests: the card renderer in preview mode, with generated photos and sound (no real media).
// Run:  node card-maker/tests/engine.test.js            (needs Playwright + Chromium)
// Env:  PORT (default 8871)
'use strict';
const path = require('path');
const { chromium } = require('playwright');
const { serve } = require('./serve');

const PORT = +(process.env.PORT || 8871);
const ROOT = path.resolve(__dirname, '..');            // card-maker/
const HARNESS = `http://127.0.0.1:${PORT}/tests/engine-harness.html`;
const results = [];
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });

(async () => {
  const srv = await serve(ROOT, PORT);
  const browser = await chromium.launch();
  const errors = [];
  const watch = (page) => {
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
    page.on('response', r => { if (r.status() >= 400) errors.push('http ' + r.status() + ' ' + r.url()); });
    page.on('dialog', d => { errors.push('DIALOG ' + d.message()); d.dismiss(); });
  };
  const open = async (cfgOver, msgOver) => {
    const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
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
      ready: document.documentElement.getAttribute('data-ready'), d800: getComputedStyle(document.documentElement).getPropertyValue('--d800').trim() }));
    check('cover from config; empty wording override keeps the default; template css loaded before render',
      cover.names === 'Ananya & Rohan' && cover.mono === 'A&R' && cover.btn === 'Open Invitation' && cover.ready === '1' && cover.d800 === '17, 30, 66', JSON.stringify(cover));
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
      wideTiles: document.querySelectorAll('.pgrid__item--wide').length,
      portraits: document.querySelectorAll('.person .arch').length }));
    check('time zone: 7:30 PM Dubai time shown as Dubai time', body.date === '14 February 2027' && body.sub === 'Sunday · 7:30 PM · Dubai', JSON.stringify(body));
    check('missing slideshow id skipped; garland switched off by effects', body.slides === 1 && body.toranHidden, JSON.stringify(body));
    check('wording overrides keep line breaks and show markup as text', body.lead === 'Line one<br>Line &lt;two&gt;' && body.quote === 'Custom quote', body.lead);
    check('arch outline follows the template --arch-path', body.arch.startsWith('M0,150 V50 A50'), body.arch);
    check('javascript: links refused, https kept, markup in names shown as text', body.venueMapHidden &&
      JSON.stringify(body.evMaps) === JSON.stringify(['https://maps.app.goo.gl/x', null]) && body.evName2 === '<img src=x onerror=alert(1)>', JSON.stringify(body));
    check('RSVP number reduced to digits', /^https:\/\/wa\.me\/919876543210\?text=/.test(body.rsvp || ''), body.rsvp);
    check('empty album dropped; landscape photo gets a wide tile; both portraits shown', JSON.stringify(body.chapters) === JSON.stringify(['Album <b>1</b>']) &&
      body.wideTiles === 2 && body.portraits === 2, JSON.stringify(body));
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

    /* 3. preview protocol details */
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

    /* 4. bare engine page without data */
    const c4 = await browser.newContext();
    const p4 = await c4.newPage();
    await p4.goto(`http://127.0.0.1:${PORT}/engine/card.html`, { waitUntil: 'load' });
    const msg = await p4.evaluate(() => document.querySelector('.gate__inner').textContent.trim());
    check('engine page without data shows a friendly message', msg === 'This invitation could not be loaded.', msg);
    await c4.close();

    check('no script errors, failed requests or pop-ups', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close();
    srv.close();
  }
  let failed = 0;
  for (const r of results) { if (!r.ok) failed++; console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '\n       ' + String(r.detail).slice(0, 600))); }
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
