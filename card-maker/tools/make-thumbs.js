// Makes the design thumbnails shown in the builder's Design step: each template's COVER (no photos, the
// placeholder couple "Ananya & Rohan") rendered in headless Chromium through tests/engine-harness.html and the
// preview protocol, saved as templates/thumbs/<id>.jpg — 480×640, JPEG ≤ 60 KB (quality lowered until it fits).
// Reduced motion is on so the cover is captured in its final, still state (same picture on every run).
// Generated and commit-safe: no real photos are used.
//
// Run:  PORT=8811 node card-maker/tools/make-thumbs.js [id …]        (all registry designs when no id is given)
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { serve } = require('../tests/serve');

const PORT = +(process.env.PORT || 8811);
const ROOT = path.resolve(__dirname, '..');            // card-maker/
const TPL = path.join(ROOT, 'templates');
const W = 480, H = 640, MAX_BYTES = 60 * 1024;

(async () => {
  const registry = JSON.parse(fs.readFileSync(path.join(TPL, 'templates.json'), 'utf8'));
  const want = process.argv.slice(2);
  const unknown = want.filter(id => !registry.templates.some(t => t.id === id));
  if (unknown.length) throw new Error('not in templates.json: ' + unknown.join(', '));
  const list = registry.templates.filter(t => !want.length || want.includes(t.id));

  const srv = await serve(ROOT, PORT);
  const browser = await chromium.launch();
  let failed = 0;
  try {
    for (const t of list) {
      const ctx = await browser.newContext({ viewport: { width: W, height: H }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
      await ctx.addInitScript(() => {
        document.addEventListener('securitypolicyviolation', e => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));
      });
      const page = await ctx.newPage();
      const problems = [];
      page.on('pageerror', e => problems.push('pageerror: ' + e.message));
      page.on('console', m => { if (m.type() === 'error') problems.push('console: ' + m.text()); });
      page.on('response', r => { if (r.status() >= 400) problems.push('http ' + r.status() + ' ' + r.url()); });

      await page.goto(`http://127.0.0.1:${PORT}/tests/engine-harness.html`, { waitUntil: 'load' });
      await page.evaluate(([w, h]) => { const f = document.getElementById('card'); f.style.width = w + 'px'; f.style.height = h + 'px'; }, [W, H]);
      await page.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:ready'), null, { timeout: 15000 });
      await page.evaluate((t) => window.render({
        template: t.id, photos: {}, heroPhotos: [], invitePhoto: '', quotePhoto: '', closingPhoto: '', widePhotos: [], gallery: [], music: '',
        couple: { first: { name: 'Ananya', role: 'The Bride', parents: '', photo: '' }, second: { name: 'Rohan', role: 'The Groom', parents: '', photo: '' } },
        shubh: '॥ शुभ विवाह ॥', texts: {}, effects: t.effects, petals: t.petals || []
      }, { templateHref: new URL('../templates/' + t.id + '.css', location.href).href, cover: true, animate: true, music: false }), t);
      await page.waitForFunction(() => window.log.some(m => m && m.type === 'wcm:rendered'), null, { timeout: 15000 });
      const frame = page.frame({ url: /card\.html\?preview/ });
      await frame.evaluate(() => document.fonts.ready);
      // reduced motion skips the movement but keeps the entrance delays (the tap hint appears at 1.5 s)
      await page.waitForTimeout(2200);
      const fontsOk = await frame.evaluate(() => [...document.fonts].some(f => f.status === 'loaded'));

      let quality = 88, buf;
      for (;;) {
        buf = await page.screenshot({ type: 'jpeg', quality, clip: { x: 0, y: 0, width: W, height: H } });
        if (buf.length <= MAX_BYTES || quality <= 40) break;
        quality -= 4;
      }
      await ctx.close();
      if (problems.length || buf.length > MAX_BYTES || !fontsOk) {
        failed++;
        console.error(`FAIL ${t.id}: ${problems.join(' | ') || (fontsOk ? '' : 'web fonts did not load ')}${buf.length > MAX_BYTES ? ' still ' + buf.length + ' bytes' : ''}`);
        continue;
      }
      const out = path.join(TPL, t.thumb || ('thumbs/' + t.id + '.jpg'));
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, buf);
      console.log(`${t.id}: ${path.relative(ROOT, out)} ${W}×${H} q${quality} ${(buf.length / 1024).toFixed(1)} KB`);
    }
  } finally {
    await browser.close();
    srv.close();
  }
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
