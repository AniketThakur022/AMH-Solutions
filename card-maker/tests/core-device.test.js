// CORE-2 tests: builder/store.js, media.js, api.js and tests/fixtures/mock-api.js, in headless Chromium with
// generated media only (no real photos or songs).
// Run:  node card-maker/tests/core-device.test.js          (needs Playwright + Chromium)
// Env:  PORT (default 8823). Serves card-maker/ on PORT (app at /, no API = a static host), the mock publish
//       server (tests/fixtures/mock-api.js) on PORT+1, and the repository root on PORT+2 (app at /card-maker/).
// Fails on page errors, console errors, failed requests, dialogs and CSP violations — except the requests to
// /api/… and /c/… that the tests provoke on purpose (and blob: URLs they revoke on purpose).
'use strict';
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { chromium } = require('playwright');
const { serve } = require('./serve');
const { startMockApi } = require('./fixtures/mock-api.js');

const PORT = +(process.env.PORT || 8823);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65533) {
  console.error('PORT must be a port number (got ' + process.env.PORT + ')');
  process.exit(1);
}
const ROOT = path.resolve(__dirname, '..');              // card-maker/
const REPO = path.resolve(ROOT, '..');
const STATIC = `http://127.0.0.1:${PORT}`;
const MOCK = `http://127.0.0.1:${PORT + 1}`;
const NESTED = `http://127.0.0.1:${PORT + 2}`;
const PAGE = '/tests/core-device.html';
const REGISTRY = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'templates.json'), 'utf8'));

const results = [];
let currentGroup = 'start';
const check = (name, ok, detail) => results.push({ name, ok: !!ok, detail });
const merge = (prefix, list) => list.forEach(([name, ok, detail]) => check(prefix + name, ok, detail));

async function group(label, fn) {
  currentGroup = label;
  const t0 = Date.now();
  try {
    merge(label + ': ', await fn());
  } catch (e) {
    check(label + ': runs to the end', false, String((e && e.stack) || e).slice(0, 1500));
  }
  console.log('  [' + label + '] ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
}

function pageCspHashOk() {
  const html = fs.readFileSync(path.join(__dirname, 'core-device.html'), 'utf8');
  const m = /<script type="module">([\s\S]*?)<\/script>/.exec(html);
  const hash = m ? crypto.createHash('sha256').update(m[1], 'utf8').digest('base64') : '';
  return { ok: !!m && html.includes("'sha256-" + hash + "'"), hash };
}

/* ------------------------------------------------------------------ Node-side: the mock's protocol (SPEC §8.1) */

function req(method, url, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request(url, { method, headers: { ...(data ? { 'Content-Length': data.length } : {}), ...headers } }, (res) => {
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
    if (data) r.write(data);
    r.end();
  });
}

const W = { 'X-WCM': '1' };
const jpegBytes = (n) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(Math.max(0, n - 4), 7)]);
const mp3Bytes = (n) => Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(Math.max(0, n - 4))]);
const aacBytes = (n) => Buffer.concat([Buffer.from([0xff, 0xf1, 0x50, 0x80]), Buffer.alloc(Math.max(0, n - 4))]);
const newKey = () => crypto.randomBytes(32).toString('base64url');
const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const eqJ = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const CARD_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";

// a request whose path is sent exactly as given (no URL normalisation of %2e%2e or ..)
function rawReq(method, rawPath, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    const r = http.request({ host: '127.0.0.1', port: PORT + 1, method, path: rawPath, headers: { ...(data ? { 'Content-Length': data.length } : {}), ...headers } }, (res) => {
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
    if (data) r.write(data);
    r.end();
  });
}

async function mockProtocolGroup() {
  const out = [];
  const t = (name, ok, detail) => out.push([name, !!ok, ok ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail)]);
  const S = await import(pathToFileURL(path.join(ROOT, 'builder', 'state.js')).href);
  await req('POST', MOCK + '/__mock/reset');

  const h = await req('GET', MOCK + '/api/health');
  t('health: {ok, publish, needsCode, version 1, maxFileMb, expireDays}', h.status === 200 &&
    JSON.stringify(h.json) === JSON.stringify({ ok: true, publish: true, needsCode: false, version: 1, maxFileMb: { photo: 4, music: 15 }, expireDays: 120 }), h.json);
  t('/api/* headers: no-store, nosniff, noindex, Referrer-Policy, never CORS', h.headers['cache-control'] === 'no-store' &&
    h.headers['x-content-type-options'] === 'nosniff' && h.headers['x-robots-tag'] === 'noindex, nofollow' &&
    h.headers['referrer-policy'] === 'strict-origin-when-cross-origin' && !Object.keys(h.headers).some((k) => k.startsWith('access-control-')), h.headers);

  const key = newKey();
  const names = { first: 'Aditi', second: 'Vikas' };
  const noWcm = await req('POST', MOCK + '/api/cards', { headers: { 'X-Edit-Key': key, 'Content-Type': 'application/json' }, body: names });
  const cross = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': key, 'Sec-Fetch-Site': 'cross-site' }, body: names });
  t('a write without X-WCM: 1, or from another site, is refused (403)', noWcm.status === 403 && cross.status === 403 && (await req('GET', MOCK + '/__mock/state')).json.cards.length === 0, [noWcm.status, cross.status]);
  const badKey = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': 'short' }, body: names });
  t('create with a malformed key → 400 invalid', badKey.status === 400 && badKey.json.code === 'invalid', badKey.json);
  const c1 = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': key, 'Sec-Fetch-Site': 'same-origin' }, body: names });
  const c2 = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': key }, body: { first: 'Other', second: 'Names' } });
  const slug = c1.json && c1.json.slug;
  t('create → 201 {slug, url, sendUrl}; slug = names + 8 chars of the safe alphabet', c1.status === 201 && /^aditi-vikas-[a-km-np-z2-9]{8}$/.test(slug) &&
    c1.json.url === MOCK + '/c/' + slug + '/' && c1.json.sendUrl === c1.json.url + 'send.html', c1.json);
  t('the same key again → 200 with the same slug (safe retry)', c2.status === 200 && c2.json.slug === slug, c2.json);
  const deva = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': newKey() }, body: { first: 'अदिति', second: 'विकास' } });
  const half = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': newKey() }, body: { first: 'José María Fernández-López Junior', second: 'विकास' } });
  t('slugs: "card-…" without ascii letters; accents folded, parts ≤ 20', /^card-[a-z2-9]{8}$/.test(deva.json.slug) && /^jose-maria-fernandez-[a-z2-9]{8}$/.test(half.json.slug), [deva.json, half.json]);

  const wrong = await req('GET', MOCK + '/api/cards/' + slug, { headers: { 'X-Edit-Key': newKey() } });
  const unknown = await req('GET', MOCK + '/api/cards/nobody-here-abcd2345', { headers: { 'X-Edit-Key': key } });
  const badSlug = await req('GET', MOCK + '/api/cards/..%2F..%2Fetc', { headers: { 'X-Edit-Key': key } });
  t('wrong key, unknown slug and a bad slug give the same 404 not_found', wrong.status === 404 && unknown.status === 404 && badSlug.status === 404 &&
    wrong.text === unknown.text && wrong.json.code === 'not_found', [wrong.text, unknown.text, badSlug.status]);
  const g0 = await req('GET', MOCK + '/api/cards/' + slug, { headers: { 'X-Edit-Key': key } });
  t('GET card (not committed yet): rev 0, committed false, state null, stored [], expiresAt = created + 48 h', g0.status === 200 && g0.json.rev === 0 &&
    g0.json.committed === false && g0.json.state === null && JSON.stringify(g0.json.stored) === '[]' && g0.json.updatedAt === null &&
    Math.abs(Date.parse(g0.json.expiresAt) - Date.now() - 48 * 3600e3) < 60e3 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(g0.json.expiresAt), g0.json);

  const put = (name, body, k = key, extra = {}) => req('PUT', MOCK + '/api/cards/' + slug + '/files/' + name, { headers: { ...W, 'X-Edit-Key': k, 'Content-Type': 'application/octet-stream', ...extra }, body });
  const badNames = await Promise.all(['index.html', 'photos/p1-900.jpg', 'photos/../config.json', 'music/m1.ogg', 'photos/x1-800.jpg'].map((n) => put(n, jpegBytes(100))));
  t('only §8.1 file names are accepted (400 invalid otherwise)', badNames.every((r) => r.status === 400), badNames.map((r) => r.status));
  const notJpeg = await put('photos/p3-800.jpg', Buffer.from('<html>not a photo</html>'));
  const tooBig = await put('photos/p3-800.jpg', jpegBytes(1.5 * 1048576 + 1));
  const wrongMagic = await put('music/m9.mp3', aacBytes(2000));
  const good = [['music/m9.mp3', mp3Bytes(5000)], ['music/m8.aac', aacBytes(3000)], ['photos/p3-800.jpg', jpegBytes(2000)], ['photos/p3-1600.jpg', jpegBytes(3 * 1048576)]];
  const goodAnswers = [];
  for (const [name, bytes] of good) goodAnswers.push(await put(name, bytes));
  const ogTooBig = await put('og.jpg', jpegBytes(300 * 1024 + 1));
  const noKey = await put('photos/p4-800.jpg', jpegBytes(100), newKey());
  t('uploads: JPEG/music magic bytes checked (400), sizes checked (413), wrong key 404; good files → 200 {sha256, size} of the bytes received',
    notJpeg.status === 400 && tooBig.status === 413 && tooBig.json.code === 'too_large' && wrongMagic.status === 400 && ogTooBig.status === 413 && noKey.status === 404 &&
    goodAnswers.every((r, i) => r.status === 200 && eqJ(r.json, { sha256: sha256Hex(good[i][1]), size: good[i][1].length })),
    [notJpeg.status, tooBig.status, wrongMagic.status, ogTooBig.status, noKey.status, goodAnswers.map((r) => [r.status, r.json])]);
  t('upload errors carry the real server\'s sentence and no `field` (a "Fix this" would send people to the wrong step)',
    [...badNames, notJpeg, wrongMagic].every((r) => r.json && r.json.code === 'invalid' && !('field' in r.json)) && badNames[0].json.error === 'This file name is not allowed.' &&
    notJpeg.json.error === 'This file is not a JPEG photo.' && wrongMagic.json.error === 'This song file does not match its type (MP3, M4A or AAC).' &&
    !('field' in badKey.json), [badNames[0].json, notJpeg.json, wrongMagic.json, badKey.json]);
  const dotted = await rawReq('PUT', '/api/cards/' + slug + '/files/photos/%2e%2e/og.jpg', { headers: { ...W, 'X-Edit-Key': key }, body: jpegBytes(100) });
  t('a file name with %2e%2e is refused as a name (400 invalid), not read as another path — as on the real server', dotted.status === 400 &&
    dotted.json.code === 'invalid', [dotted.status, dotted.json]);

  const st = S.newState(REGISTRY);
  st.bride.name = 'Aditi';
  st.groom.name = 'Vikas';
  st.wedding.date = '2027-02-14';
  const p = S.addPhotoEntry(st, { w: 800, h: 1000, sig: '1-1' });
  const p2 = S.addPhotoEntry(st, { w: 1000, h: 800, sig: '2-2' });
  S.autoAssignPhotos(st);
  const config = S.toEngineConfig(st, { registry: REGISTRY, mode: 'site' });
  const commit = (body, k = key) => req('PUT', MOCK + '/api/cards/' + slug, { headers: { ...W, 'X-Edit-Key': k, 'Content-Type': 'application/json' }, body });
  const noConsent = await commit({ config, state: st, baseRev: 0 });
  const stale = await commit({ config, state: st, baseRev: 5, consent: true });
  const badConfig = await commit({ config: { ...config, couple: { ...config.couple, first: { ...config.couple.first, name: '' } } }, state: st, baseRev: 0, consent: true });
  const missing = await commit({ config, state: st, baseRev: 0, consent: true });
  const hugeState = await commit({ config, state: { ...st, pad: 'x'.repeat(300 * 1024) }, baseRev: 0, consent: true });
  const hugeBody = await commit({ config, state: st, baseRev: 0, consent: true, pad: 'x'.repeat(401 * 1024) });
  t('commit: first time without consent → 400 consent', noConsent.status === 400 && noConsent.json.code === 'consent', noConsent.json);
  t('commit: baseRev ≠ rev → 409 {code: changed, rev, updatedAt}', stale.status === 409 && stale.json.code === 'changed' && stale.json.rev === 0 && 'updatedAt' in stale.json, stale.json);
  t('commit: an invalid config → 400 invalid with field', badConfig.status === 400 && badConfig.json.code === 'invalid' && badConfig.json.field === 'couple.first.name', badConfig.json);
  t('commit: files not stored → 409 {code: missing, missing}', missing.status === 409 && missing.json.code === 'missing' &&
    JSON.stringify(missing.json.missing) === JSON.stringify(['photos/' + p2.id + '-800.jpg', 'photos/' + p2.id + '-1600.jpg']), missing.json);
  t('commit: state over 300 KB or request over 400 KB → 413', hugeState.status === 413 && hugeBody.status === 413, [hugeState.status, hugeBody.status]);
  await put('photos/' + p2.id + '-800.jpg', jpegBytes(1500));
  await put('photos/' + p2.id + '-1600.jpg', jpegBytes(2500));
  await put('photos/p77-800.jpg', jpegBytes(900));
  await put('og.jpg', jpegBytes(9000));
  const pre = await req('GET', MOCK + '/c/' + slug + '/');
  const ok = await commit({ config, state: st, baseRev: 0, consent: true });
  t('/c/<slug>/ is 404 until the first commit', pre.status === 404, pre.status);
  t('commit → 200 {slug, url, sendUrl, rev 1, updatedAt, expiresAt (wedding day + 120 days)}', ok.status === 200 && ok.json.rev === 1 && ok.json.slug === slug &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(ok.json.updatedAt) && ok.json.expiresAt === '2027-06-14T00:00:00Z', ok.json);
  const g1 = await req('GET', MOCK + '/api/cards/' + slug, { headers: { 'X-Edit-Key': key } });
  t('after the commit: files the config does not use are deleted (og.jpg kept), the state is returned to the key holder',
    JSON.stringify(g1.json.stored) === JSON.stringify(['og.jpg', 'photos/' + p.id + '-1600.jpg', 'photos/' + p.id + '-800.jpg', 'photos/' + p2.id + '-1600.jpg', 'photos/' + p2.id + '-800.jpg'].sort()) &&
    g1.json.committed === true && g1.json.state.bride.name === 'Aditi', g1.json);
  const again = await commit({ config, state: st, baseRev: 1 });
  t('later commits need no consent (rev 2)', again.status === 200 && again.json.rev === 2, again.json);
  const noBase = await commit({ config, state: st });
  t('a commit without baseRev after the first one → 409 changed', noBase.status === 409 && noBase.json.code === 'changed' && noBase.json.rev === 2, noBase.json);
  const ogOff = await commit({ config, state: st, baseRev: 2, og: false });
  const afterOff = await req('GET', MOCK + '/api/cards/' + slug, { headers: { 'X-Edit-Key': key } });
  const ogOn = await commit({ config, state: st, baseRev: 3, og: true });
  const ogBytes = jpegBytes(7000);
  const ogPut = await put('og.jpg', ogBytes);
  const ogWaits = await req('GET', MOCK + '/c/' + slug + '/og.jpg');
  const ogNoSha = await commit({ config, state: st, baseRev: 3, og: true });
  const ogOn2 = await commit({ config, state: st, baseRev: 3, og: true, files: { 'og.jpg': ogPut.json.sha256 } });
  const ogLive = await req('GET', MOCK + '/c/' + slug + '/og.jpg');
  const badOg = await commit({ config, state: st, baseRev: 4, og: 'yes' });
  t('og flag: false deletes a stored og.jpg; true makes it required (409 missing); og.jpg of a published card waits until a commit names its sha256; ' +
    'not a boolean → 400', ogOff.status === 200 && !afterOff.json.stored.includes('og.jpg') && ogOn.status === 409 && eqJ(ogOn.json.missing, ['og.jpg']) &&
    ogPut.status === 200 && ogWaits.status === 404 && ogNoSha.status === 409 && ogOn2.status === 200 && ogLive.buf.equals(ogBytes) && badOg.status === 400,
    [ogOff.status, afterOff.json.stored, ogOn.json, ogPut.status, ogWaits.status, ogNoSha.status, ogOn2.status, badOg.status]);
  const nextOg = jpegBytes(7100);
  const nextPut = await put('og.jpg', nextOg);
  const live1 = await req('GET', MOCK + '/c/' + slug + '/og.jpg');
  const stWait = (await req('GET', MOCK + '/__mock/state')).json.cards.find((c) => c.slug === slug);
  const stale1 = await commit({ config, state: st, baseRev: 1, og: true, files: { 'og.jpg': nextPut.json.sha256 } });
  const live2 = await req('GET', MOCK + '/c/' + slug + '/og.jpg');
  t('another og.jpg upload does not change the live picture (it waits, listed in waitingOg) — not even when its commit is refused',
    live1.buf.equals(ogBytes) && eqJ(stWait.waitingOg, [nextPut.json.sha256]) && stale1.status === 409 && live2.buf.equals(ogBytes), [stWait.waitingOg, stale1.status]);
  const sameBytes = await put('photos/' + p2.id + '-800.jpg', jpegBytes(1500));
  const otherBytes = await put('photos/' + p2.id + '-800.jpg', jpegBytes(1600));
  const forced = await put('photos/' + p2.id + '-800.jpg', jpegBytes(1600), key, { 'X-WCM-Force': '1' });
  t('re-uploading a photo the live card shows: same bytes → 200, different bytes → 409 changed (no header changes that)', sameBytes.status === 200 &&
    otherBytes.status === 409 && otherBytes.json.code === 'changed' && forced.status === 409, [sameBytes.status, otherBytes.json, forced.status]);
  // the commit checks the bytes it names (another phone's unfinished upload under the same name must not go live)
  const st3 = JSON.parse(JSON.stringify(st));
  const p3 = S.addPhotoEntry(st3, { w: 900, h: 1200, sig: '3-3' });
  const config3 = S.toEngineConfig(st3, { registry: REGISTRY, mode: 'site' });
  const mine = { s: jpegBytes(1700), l: jpegBytes(2700) };
  const putS = await put('photos/' + p3.id + '-800.jpg', mine.s);
  const putL = await put('photos/' + p3.id + '-1600.jpg', mine.l);
  await put('photos/' + p3.id + '-800.jpg', jpegBytes(1701));                   // the other phone's bytes, same name
  const files3 = { ['photos/' + p3.id + '-800.jpg']: putS.json.sha256, ['photos/' + p3.id + '-1600.jpg']: putL.json.sha256 };
  const checked = await commit({ config: config3, state: st3, baseRev: 4, files: files3 });
  const notLive = await req('GET', MOCK + '/c/' + slug + '/photos/' + p3.id + '-800.jpg');
  await put('photos/' + p3.id + '-800.jpg', mine.s);
  const checked2 = await commit({ config: config3, state: st3, baseRev: 4, files: files3 });
  const live3 = await req('GET', MOCK + '/c/' + slug + '/photos/' + p3.id + '-800.jpg');
  const badFiles = await Promise.all([{ x: 1 }, [], { ['photos/' + p3.id + '-800.jpg']: 'ABC' }, { 'config.json': 'a'.repeat(64) }]
    .map((files) => commit({ config: config3, state: st3, baseRev: 5, files })));
  t('commit names the sha256 of its uploads: other bytes stored under such a name → 409 missing [that name], nothing goes live; after sending ' +
    'it again → 200 with those bytes; a malformed `files` → 400 (no field)', checked.status === 409 && eqJ(checked.json.missing, ['photos/' + p3.id + '-800.jpg']) &&
    notLive.status === 404 && checked2.status === 200 && live3.buf.equals(mine.s) && badFiles.every((r) => r.status === 400 && !('field' in r.json)),
    [checked.json, notLive.status, checked2.json, badFiles.map((r) => r.status)]);
  // /c/ answers carry the card headers, as on the real server; config.js revalidates with its ETag
  const cfgA = await req('GET', MOCK + '/c/' + slug + '/config.js');
  const cfgB = await req('GET', MOCK + '/c/' + slug + '/config.js', { headers: { 'If-None-Match': cfgA.headers.etag || 'none' } });
  const page404 = await req('GET', MOCK + '/c/' + slug + '/photos/p999-800.jpg');
  const robots = await req('GET', MOCK + '/robots.txt');
  const cardHeaders = (r) => r.headers['content-security-policy'] === CARD_CSP && r.headers['x-robots-tag'] === 'noindex, nofollow, noarchive, noimageindex';
  t('/c/ answers: card CSP and X-Robots-Tag on every answer (also 404, with no-cache and the "could not be found" page); config.js ETag → 304; ' +
    'robots.txt 200', cardHeaders(cfgA) && cfgA.headers['cache-control'] === 'no-cache' && /^"[0-9a-f]{32}"$/.test(cfgA.headers.etag) && cfgB.status === 304 &&
    page404.status === 404 && cardHeaders(page404) && page404.headers['cache-control'] === 'no-cache' && page404.text.includes('This invitation could not be found.') &&
    robots.status === 200 && robots.text === 'User-agent: *\nDisallow:\n',
    [cfgA.headers, cfgB.status, page404.status, page404.headers, robots.status]);
  const old = await commit({ config: { ...config, date: '2020-01-10' }, state: st, baseRev: 4 });
  t('a wedding date whose 120 days are already over → 400 invalid, field date', old.status === 400 && old.json.code === 'invalid' && old.json.field === 'date', old.json);

  const redirect = await req('GET', MOCK + '/c/' + slug + '?guest=Ravi%20Ji');
  const index = await req('GET', MOCK + '/c/' + slug + '/');
  const cfgJs = await req('GET', MOCK + '/c/' + slug + '/config.js');
  const photo = await req('GET', MOCK + '/c/' + slug + '/photos/' + p.id + '-800.jpg');
  const notInConfig = await req('GET', MOCK + '/c/' + slug + '/photos/p77-800.jpg');
  const traversal = await req('GET', MOCK + '/c/' + slug + '/..%2F..%2Fserver%2Fapp.py');
  const ranged = await req('GET', MOCK + '/c/' + slug + '/photos/' + p.id + '-800.jpg', { headers: { Range: 'bytes=0-9' } });
  t('/c/<slug> → 308 to /c/<slug>/ keeping the query', redirect.status === 308 && redirect.headers.location === '/c/' + slug + '/?guest=Ravi%20Ji', [redirect.status, redirect.headers.location]);
  t('/c/<slug>/: the card page, config.js with the stored config, photos with CORP and Range', index.status === 200 && /class="wcm-card"/.test(index.text) &&
    cfgJs.text.startsWith('window.WEDDING = {') && cfgJs.text.includes('"Aditi"') && photo.status === 200 && photo.headers['cross-origin-resource-policy'] === 'same-origin' &&
    photo.headers['x-robots-tag'] === 'noindex, nofollow, noarchive, noimageindex' && ranged.status === 206 && ranged.buf.length === 10,
    [index.status, cfgJs.text.slice(0, 40), photo.status, ranged.status]);
  t('/c/<slug>/: files outside the allowlist and the config → 404', notInConfig.status === 404 && traversal.status === 404, [notInConfig.status, traversal.status]);

  const rotNew = newKey();
  const rot = await req('POST', MOCK + '/api/cards/' + slug + '/key', { headers: { ...W, 'X-Edit-Key': key }, body: { newKey: rotNew } });
  const oldKey = await req('GET', MOCK + '/api/cards/' + slug, { headers: { 'X-Edit-Key': key } });
  const newOk = await req('GET', MOCK + '/api/cards/' + slug, { headers: { 'X-Edit-Key': rotNew } });
  t('key rotation: 204, the old key stops working', rot.status === 204 && oldKey.status === 404 && newOk.status === 200, [rot.status, oldKey.status, newOk.status]);
  const del = await req('DELETE', MOCK + '/api/cards/' + slug, { headers: { ...W, 'X-Edit-Key': rotNew } });
  const after = await req('GET', MOCK + '/api/cards/' + slug, { headers: { 'X-Edit-Key': rotNew } });
  const site = await req('GET', MOCK + '/c/' + slug + '/');
  t('DELETE → 204; the card and its site are gone', del.status === 204 && after.status === 404 && site.status === 404, [del.status, after.status, site.status]);

  await req('POST', MOCK + '/__mock/config', { body: { failNext: { path: '/api/cards/*/files/**', status: 429, retryAfter: 120 } } });
  const k2 = newKey();
  const s2 = (await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': k2 }, body: names })).json.slug;
  const limited = await req('PUT', MOCK + '/api/cards/' + s2 + '/files/og.jpg', { headers: { ...W, 'X-Edit-Key': k2 }, body: jpegBytes(500) });
  const okNext = await req('PUT', MOCK + '/api/cards/' + s2 + '/files/og.jpg', { headers: { ...W, 'X-Edit-Key': k2 }, body: jpegBytes(500) });
  t('knob failNext: 429 with retryAfter + Retry-After, once; the next request is processed', limited.status === 429 && limited.json.code === 'rate_limited' &&
    limited.json.retryAfter === 120 && limited.headers['retry-after'] === '120' && okNext.status === 200, [limited.status, limited.json, okNext.status]);
  const fresh = newKey();
  const s3 = (await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': fresh }, body: names })).json.slug;
  const plain = S.newState(REGISTRY);
  plain.bride.name = 'Aditi';
  plain.groom.name = 'Vikas';
  plain.wedding.date = '2027-02-14';
  const firstNoBase = await req('PUT', MOCK + '/api/cards/' + s3, { headers: { ...W, 'X-Edit-Key': fresh },
    body: { config: S.toEngineConfig(plain, { registry: REGISTRY, mode: 'site' }), state: plain, consent: true } });
  t('the first commit may leave out baseRev', firstNoBase.status === 200 && firstNoBase.json.rev === 1, firstNoBase.json);
  await req('POST', MOCK + '/__mock/config', { body: { publish: false } });
  const off = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': newKey() }, body: names });
  const offHealth = await req('GET', MOCK + '/api/health');
  await req('POST', MOCK + '/__mock/config', { body: { publish: true } });
  t('knob publish: false → health {publish: false, reason}; create → 503 server', off.status === 503 && off.json.code === 'server' && offHealth.json.publish === false &&
    offHealth.json.reason === 'PUBLIC_BASE_URL not set', [off.status, offHealth.json]);
  await req('POST', MOCK + '/__mock/config', { body: { mode: 'static' } });
  const stat = await req('GET', MOCK + '/api/health');
  await req('POST', MOCK + '/__mock/config', { body: { mode: 'server', needsCode: true, publishCode: 'Shubh-2026' } });
  const noCode = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': newKey() }, body: names });
  const badCode = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': newKey(), 'X-Publish-Code': 'nope' }, body: names });
  const goodCode = await req('POST', MOCK + '/api/cards', { headers: { ...W, 'X-Edit-Key': newKey(), 'X-Publish-Code': 'Shubh-2026' }, body: names });
  t('knobs: mode static → 404 HTML; needsCode → 403 code_required / code_wrong, the right code → 201', stat.status === 404 && /html/.test(stat.headers['content-type']) &&
    noCode.status === 403 && noCode.json.code === 'code_required' && badCode.json.code === 'code_wrong' && goodCode.status === 201,
    [stat.status, noCode.json, badCode.json, goodCode.status]);
  const state = (await req('GET', MOCK + '/__mock/state')).json;
  t('GET /__mock/state: cards (key hashes only) and the request log', Array.isArray(state.cards) && state.cards.every((c) => /^[0-9a-f]{12}$/.test(c.keyHash)) &&
    !JSON.stringify(state).includes(k2) && state.log.some((e) => e.failed && e.status === 429), state.log.slice(-3));
  await req('POST', MOCK + '/__mock/reset');
  return out;
}

/* ------------------------------------------------------------------ in-page helpers */

function installHelpers(registry) {
  window.REG = registry;
  window.T = () => {
    const out = [];
    const t = (name, ok, detail) => {
      out.push([name, !!ok, ok ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail)]);
    };
    t.out = out;
    return t;
  };
  window.eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const canon = (v) => (Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : v && typeof v === 'object'
    ? '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v));
  window.same = (a, b) => canon(a) === canon(b);          // equal, whatever the key order
  window.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  window.bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
  window.sameBytes = (a, b) => {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  window.sha = async (blob) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
  window.errOf = async (fn) => {
    try {
      await fn();
      return null;
    } catch (e) {
      const o = {};
      for (const k of ['name', 'code', 'status', 'message', 'field', 'rev', 'updatedAt', 'retryAfter', 'missing', 'renamed']) if (e && e[k] !== undefined) o[k] = e[k];
      return o;
    }
  };
  window.deleteDb = () => new Promise((res) => {
    const r = indexedDB.deleteDatabase('wedding-card-maker');
    r.onsuccess = r.onerror = r.onblocked = () => res();
  });
  window.rawRecord = (store, key) => new Promise((res, rej) => {
    const o = indexedDB.open('wedding-card-maker');
    o.onsuccess = () => {
      const db = o.result;
      const g = db.transaction(store).objectStore(store).get(key);
      g.onsuccess = () => { db.close(); res(g.result); };
      g.onerror = () => { db.close(); rej(g.error); };
    };
    o.onerror = () => rej(o.error);
  });
  window.decodeImg = async (blob) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.src = url;
    await img.decode();
    return { img, url };
  };
  window.dims = async (blob) => {
    const { img, url } = await decodeImg(blob);
    URL.revokeObjectURL(url);
    return [img.naturalWidth, img.naturalHeight];
  };
  window.rgbAt = async (blob, points) => {
    const { img, url } = await decodeImg(blob);
    const c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0);
    const out = points.map(([x, y]) => [...g.getImageData(x, y, 1, 1).data.slice(0, 3)]);
    c.width = c.height = 0;
    URL.revokeObjectURL(url);
    return out;
  };
  window.luma = (p) => Math.round(0.299 * p[0] + 0.587 * p[1] + 0.114 * p[2]);
  // colour of the middle of a JPEG: hue 10–70 photos are red/olive (r > b), hue 200–260 photos are blue (b > r)
  window.middleRgb = async (blob) => {
    const [w, h] = await dims(blob);
    return (await rgbAt(blob, [[Math.floor(w / 2), Math.floor(h / 2)]]))[0];
  };
  window.photoFile = async (w, h, o = {}) => new File([await WCMGen.jpeg(w, h, { label: o.label || '', hue: o.hue || 20, exifOrientation: o.exif })],
    o.name || 'photo.jpg', { type: 'image/jpeg', lastModified: o.lastModified || 1700000000000 });
  window.sampleState = (o = {}) => {
    const st = DEV.state.newState(REG);
    st.bride.name = o.bride || 'Aditi';
    st.groom.name = o.groom || 'Vikas';
    if (o.sender) st.sender = o.sender;
    st.wedding.date = o.date || '2027-02-14';
    st.wedding.time = '19:30';
    st.venue.name = 'Chawla Greens';
    st.venue.address = 'Mopka Road, Bilaspur';
    return st;
  };
  window.addPhotos = async (st, media, specs) => {
    const ids = [];
    for (const sp of specs) {
      const r = await DEV.media.processPhoto(await photoFile(sp.w, sp.h, sp));
      const e = DEV.state.addPhotoEntry(st, { w: r.w, h: r.h, sig: r.sig });
      for (const v of ['t', 's', 'l']) if (!(await media.set('photo:' + e.id + ':' + v, r[v]))) throw new Error('media.set failed');
      ids.push(e.id);
    }
    DEV.state.autoAssignPhotos(st);
    return ids;
  };
  window.addSong = async (st, media, seconds = 20) => {
    const file = new File([WCMGen.silentMp3(seconds)], 'song.mp3', { type: 'audio/mpeg' });
    const a = await DEV.media.inspectAudio(file);
    const id = DEV.state.newId(st, 'm');
    st.music = { id, name: 'song.mp3', ext: a.ext, type: a.type, size: a.size, duration: a.duration, start: 0 };
    if (!(await media.set('music:' + id, new Blob([file], { type: a.type })))) throw new Error('media.set failed');
    return id;
  };
  window.newCard = async (o = {}) => {
    const store = o.store || (await DEV.store.openStore({ registry: REG }));
    const st = sampleState(o);
    const id = await store.createCard(st);
    const m = store.media(id);
    const ids = await addPhotos(st, m, o.photos || [{ w: 800, h: 1000, hue: 30, lastModified: 11 }, { w: 1000, h: 800, hue: 90, lastModified: 12 }]);
    if (o.song) await addSong(st, m, 10);
    await store.saveCard(id, st);
    return { store, id, st, m, ids };
  };
  window.pub = (c, extra = {}) => DEV.api.publishCard({ store: c.store, cardId: c.id, state: c.st, media: c.m, registry: REG, consent: true, ...extra });
  window.mock = async (cfg) => (await fetch('/__mock/config', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg) })).json();
  window.mockState = async () => (await fetch('/__mock/state')).json();
  window.filePuts = (log) => log.filter((e) => e.method === 'PUT' && e.path.includes('/files/')).map((e) => e.path.split('/files/')[1]);
  // knob: every try of the next commit of this card breaks off (4G drops, the app is switched away)
  window.COMMIT_STOPS = (slug) => ({ path: '/api/cards/' + slug, method: 'PUT', status: 0, times: 3 });
  // the live card as the mock has it: its config and the sha256 of every file that config uses (+ og.jpg)
  window.liveCard = async () => {
    const card = (await mockState()).cards[0];
    const names = Object.keys(card.config.photos).flatMap((id) => ['photos/' + id + '-800.jpg', 'photos/' + id + '-1600.jpg'])
      .concat(card.config.music ? [card.config.music] : [], card.files['og.jpg'] ? ['og.jpg'] : []);
    return { rev: card.rev, config: JSON.stringify(card.config), files: Object.fromEntries(names.map((n) => [n, card.files[n] && card.files[n].sha256])), card };
  };
  window.MSG = {
    offline: 'No internet right now — your card is safe on this phone. Try again.',
    tooLarge: 'This file is too big for the server.',
    full: 'The card service is full right now. Please try again later.',
    server: 'The card service has a problem right now. Please try again in a few minutes.',
    consent: 'Please tick the box to confirm that these photos and details are yours to share.',
    notFound: 'This card was not found on the server. It may have been removed, or a new private link was made.',
  };
}

/* ------------------------------------------------------------------ store */

async function storeBasicsGroup() {
  const t = T();
  const S = DEV.state;
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  t('openStore: IndexedDB works → persistent', store.persistent === true);
  t('a new store lists no cards', eq(await store.listCards(), []));
  const a = sampleState({ bride: 'Aditi', groom: 'Vikas' });
  const b = sampleState({ bride: 'Meera', groom: 'Arjun', sender: 'groom' });
  const c = S.newState(REG);
  const idA = await store.createCard(a);
  const idB = await store.createCard(b);
  const idC = await store.createCard(c);
  t('createCard: ids are "c" + 12 base36 characters, all different', [idA, idB, idC].every((id) => /^c[0-9a-z]{12}$/.test(id)) && new Set([idA, idB, idC]).size === 3, [idA, idB, idC]);
  let list = await store.listCards();
  t('listCards: newest first, with titles, not published', eq(list.map((x) => x.id), [idC, idB, idA]) && list[2].title === S.deriveTitle(a) &&
    list[1].title === S.deriveTitle(b) && list[0].title === S.deriveTitle(c) && /^New wedding card/.test(list[0].title) && list.every((x) => x.published === false && x.updatedAt > 0), list);
  a.wedding.city = 'Bilaspur';
  t('saveCard → true; the saved card becomes the newest', (await store.saveCard(idA, a)) === true && (await store.listCards())[0].id === idA);
  t('saveCard refuses bad ids and non-objects (false)', (await store.saveCard('../x', a)) === false && (await store.saveCard(idA, null)) === false &&
    (await store.saveCard('cAAAAAAAAAAAA', a)) === false);
  const loadedA = await store.loadCard(idA);
  t('loadCard → {state (normalised), media, dropped}', loadedA && eq(loadedA.state, S.normalizeState(a, { registry: REG }).state) &&
    loadedA.state.wedding.city === 'Bilaspur' && eq(loadedA.dropped, { photos: 0, music: false }) && loadedA.media === store.media(idA), loadedA && loadedA.dropped);
  t('loadCard of an unknown or malformed id → null', (await store.loadCard('c000000000000')) === null && (await store.loadCard('../../x')) === null && (await store.loadCard(42)) === null);
  const hostile = JSON.parse('{"__proto__": {"polluted": 1}, "app": "wedding-card-maker", "template": "no-such-design", "bride": {"name": "<img src=x onerror=alert(1)>"},' +
    '"photos": "lots", "music": {"id": "m1", "ext": "mp3", "type": "text/html<script>"}, "texts": {"constructor": "x", "quote": "Q"}}');
  await store.saveCard(idC, hostile);
  const loadedC = await store.loadCard(idC);
  t('loadCard normalises a hostile saved state (prototype keys, unknown design, wrong types)', ({}).polluted === undefined && loadedC.state.template === REG.default &&
    loadedC.state.bride.name === '<img src=x onerror=alert(1)>' && eq(loadedC.state.photos, []) && eq(loadedC.state.texts, { quote: 'Q' }) && loadedC.state.music === null,
    loadedC && loadedC.state);

  const mA = store.media(idA);
  const mB = store.media(idB);
  const blob = new Blob([new Uint8Array([1, 2, 3, 4, 5, 6])], { type: 'image/jpeg' });
  t('media(id) gives one MediaStore per card; a bad id throws', store.media(idA) === mA && mA !== mB && mA.persistent === true &&
    (() => { try { store.media('x'); return false; } catch (e) { return e instanceof TypeError; } })());
  t('set → true; has / isLocal / keys', (await mA.set('photo:p3:s', blob)) === true && mA.has('photo:p3:s') && mA.isLocal('photo:p3:s') && eq(mA.keys(), ['photo:p3:s']));
  t('media of one card are not visible to another', !mB.has('photo:p3:s') && eq(mB.keys(), []) && (await mB.get('photo:p3:s')) === null);
  const got = await mA.get('photo:p3:s');
  t('get → the Blob (type and bytes)', got instanceof Blob && got.type === 'image/jpeg' && sameBytes(await bytesOf(got), [1, 2, 3, 4, 5, 6]));
  const u1 = mA.url('photo:p3:s');
  const fetched = await (await fetch(u1)).arrayBuffer();
  t('url → one cached blob: URL of the local Blob', u1.startsWith('blob:') && mA.url('photo:p3:s') === u1 && sameBytes(new Uint8Array(fetched), [1, 2, 3, 4, 5, 6]) && mA.url('photo:p9:s') === '');
  t('set refuses bad keys and non-Blobs (false)', (await mA.set('a/b:c', blob)) === false && (await mA.set('photo p3', blob)) === false && (await mA.set('', blob)) === false &&
    (await mA.set('photo:p3:t', 'not a blob')) === false && (await mA.set('photo:' + 'x'.repeat(80), blob)) === false);
  const remoteUrl = location.origin + '/c/aditi-vikas-abcd2345/photos/p3-1600.jpg';
  t('setRemote: a same-site http(s) address → a remote entry', (await mA.setRemote('photo:p3:l', remoteUrl)) === true && mA.has('photo:p3:l') && !mA.isLocal('photo:p3:l') &&
    mA.url('photo:p3:l') === remoteUrl);
  t('setRemote refuses other sites and other schemes', (await mA.setRemote('photo:p4:l', 'https://evil.example/x.jpg')) === false &&
    (await mA.setRemote('photo:p4:l', 'javascript:alert(1)')) === false && (await mA.setRemote('photo:p4:l', 'data:image/jpeg;base64,AAAA')) === false && !mA.has('photo:p4:l'));
  t('delete → gone; its object URL is revoked', (await mA.delete('photo:p3:s')) === true && !mA.has('photo:p3:s') && mA.url('photo:p3:s') === '' &&
    (await fetch(u1).then(() => false, () => true)));
  const map = new Map([['photo:p5:s', blob], ['photo:p5:l', blob], ['bad key', blob], ['photo:p5:t', 'nope']]);
  t('replaceAll → exactly the given (valid) entries', (await mA.replaceAll(map)) === true && eq(mA.keys().sort(), ['photo:p5:l', 'photo:p5:s']));
  t('clear → no entries', (await mA.clear()) === true && eq(mA.keys(), []));
  const raw = await rawRecord('media', idA + '/photo:p5:s');
  t('… and nothing left in IndexedDB', raw === undefined, raw);

  const key43 = 'A'.repeat(20) + '_-' + 'b'.repeat(21);
  const info = { slug: 'aditi-vikas-abcd2345', url: 'https://cards.example/c/aditi-vikas-abcd2345/', sendUrl: 'https://cards.example/c/aditi-vikas-abcd2345/send.html',
    editUrl: 'javascript:alert(1)', editKey: key43, rev: 2, hash: '0123abcd', savedAt: 5, junk: '<x>', pending: false, og: 'p3', expiresAt: '2027-06-14' };
  t('savePublishInfo keeps only known, well-formed fields', (await store.savePublishInfo(idA, info)) === true &&
    eq(await store.loadPublishInfo(idA), { slug: info.slug, url: info.url, sendUrl: info.sendUrl, editKey: key43, rev: 2, hash: '0123abcd', savedAt: 5, expiresAt: '2027-06-14', og: 'p3' }),
    await store.loadPublishInfo(idA));
  await store.savePublishInfo(idB, { editKey: key43, pending: true, savedAt: 1 });
  list = await store.listCards();
  t('listCards: published only for a committed link (not for a pending one)', list.find((x) => x.id === idA).published === true && list.find((x) => x.id === idB).published === false);
  const infos = await store.listPublishInfo();
  t('listPublishInfo → every info with its card id', infos.length === 2 && infos.some((i) => i.id === idA && i.slug === info.slug) && infos.some((i) => i.id === idB && i.pending === true));
  t('removePublishInfo', (await store.removePublishInfo(idB)) === true && (await store.loadPublishInfo(idB)) === null && (await store.savePublishInfo('bad', info)) === false);

  t('settings: set / get any value, undefined removes, missing → null', (await store.setSetting('currentCard', idA)) === true && (await store.getSetting('currentCard')) === idA &&
    (await store.setSetting('lastBackup:' + idA, { at: 5, name: 'a.zip' })) === true && eq(await store.getSetting('lastBackup:' + idA), { at: 5, name: 'a.zip' }) &&
    (await store.setSetting('currentCard', undefined)) === true && (await store.getSetting('currentCard')) === null && (await store.getSetting('nothing')) === null);
  t('settings refuse bad keys', (await store.setSetting('', 1)) === false && (await store.setSetting('~probe', 1)) === false && (await store.getSetting({})) === null);

  // copyCard: media are copied, the copy is independent
  const src = await newCard({ store, bride: 'Sita', groom: 'Ram', song: true });
  const other = S.otherFamilyCard(src.st);
  const copyId = await store.copyCard(src.id, other);
  const copy = await store.loadCard(copyId);
  const wanted = src.ids.flatMap((id) => ['t', 's', 'l'].map((v) => 'photo:' + id + ':' + v)).concat('music:' + src.st.music.id);
  let same = true;
  for (const k of wanted) same = same && copy.media.has(k) && (await sha(await copy.media.get(k))) === (await sha(await src.m.get(k)));
  t('copyCard → a new card with newState and copies of the media it uses', copyId !== src.id && copy.state.sender === 'groom' && eq(copy.dropped, { photos: 0, music: false }) &&
    eq(copy.media.keys().sort(), wanted.sort()) && same, copy && copy.media.keys());
  await copy.media.delete('photo:' + src.ids[0] + ':s');
  t('… deleting from the copy leaves the original alone', src.m.has('photo:' + src.ids[0] + ':s') && (await src.m.get('photo:' + src.ids[0] + ':s')) instanceof Blob);
  let copyErr = null;
  try { await store.copyCard('nonsense', other); } catch (e) { copyErr = e; }
  t('copyCard with a bad id rejects with a friendly StoreError', copyErr instanceof DEV.store.StoreError && copyErr.code === 'failed' && /copied/.test(copyErr.message));

  await store.removeCard(idA);
  const fresh = await DEV.store.openStore({ registry: REG });
  t('removeCard: state and media are gone, the publish info stays', (await fresh.loadCard(idA)) === null && !(await fresh.listCards()).some((x) => x.id === idA) &&
    eq(fresh.media(idA).keys(), []) && (await fresh.loadPublishInfo(idA)).slug === info.slug);

  const plain = await DEV.store.openStore();        // no registry given: templates/templates.json is fetched
  const em = sampleState();
  em.template = 'emerald';
  const emId = await plain.createCard(em);
  t('loadCard without a registry fetches templates.json, so another design is kept', REG.templates.some((x) => x.id === 'emerald') &&
    (await plain.loadCard(emId)).state.template === 'emerald');
  await plain.removeCard(emId);

  let persistCalls = 0;
  navigator.storage.persisted = async () => false;
  navigator.storage.persist = async () => { persistCalls++; return true; };
  const p1 = await store.requestPersist();
  const p2 = await fresh.requestPersist();
  t('requestPersist → navigator.storage.persist() once per session', p1 === true && p2 === true && persistCalls === 1, persistCalls);
  return t.out;
}

async function storeReloadSetup() {
  await deleteDb();
  const c = await newCard({ bride: 'Radha', groom: 'Krishna', song: true });
  const shas = {};
  for (const k of c.m.keys()) shas[k] = await sha(await c.m.get(k));
  await c.store.setSetting('currentCard', c.id);
  return { id: c.id, shas, state: c.st };
}

async function storeReloadCheck({ id, shas, state }) {
  const t = T();
  const store = await DEV.store.openStore({ registry: REG });
  const current = await store.getSetting('currentCard');
  const loaded = await store.loadCard(current);
  let same = !!loaded;
  if (loaded) for (const k of Object.keys(shas)) same = same && loaded.media.isLocal(k) && (await sha(await loaded.media.get(k))) === shas[k];
  t('after a reload: the current card, its state and every media file are back', current === id && loaded && eq(loaded.state, DEV.state.normalizeState(state, { registry: REG }).state) &&
    eq(loaded.media.keys().sort(), Object.keys(shas).sort()) && same && store.persistent, loaded && loaded.media.keys());
  return t.out;
}

async function reconcileGroup() {
  const t = T();
  await deleteDb();
  const c = await newCard({ photos: [{ w: 600, h: 800, hue: 10, lastModified: 21 }, { w: 800, h: 600, hue: 70, lastModified: 22 }, { w: 700, h: 700, hue: 140, lastModified: 23 }], song: true });
  const gone = c.ids[1];
  await c.m.delete('photo:' + gone + ':l');
  await c.m.delete('music:' + c.st.music.id);
  const tiny = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], { type: 'image/jpeg' });
  await c.m.set('photo:p2:t', tiny);           // below seq, not in the state: a leftover
  await c.m.set('photo:p60:s', tiny);          // above seq: may be a photo being added right now — kept
  const used = (st) => JSON.stringify([st.cover, st.invitePhoto, st.quotePhoto, st.closingPhoto, st.bride.photo, st.groom.photo]);
  const store2 = await DEV.store.openStore({ registry: REG });   // a fresh instance reads everything from IndexedDB
  const r = await store2.loadCard(c.id);
  t('a photo without its 1600 px version is dropped (dropped.photos = 1)', r.dropped.photos === 1 && r.state.photos.length === 2 && !r.state.photos.some((p) => p.id === gone), r.dropped);
  t('… and every reference to it is cleared', !used(r.state).includes('"' + gone + '"'), used(r.state));
  t('a song without its file is dropped (dropped.music = true)', r.dropped.music === true && r.state.music === null);
  const again = await store2.loadCard(c.id);
  t('the reconciled state was saved: the loss is reported only once', eq(again.dropped, { photos: 0, music: false }) && again.state.photos.length === 2);
  t('leftover media are deleted (ids below seq only)', !r.media.has('photo:p2:t') && !r.media.has('photo:' + gone + ':s') && !r.media.has('photo:' + gone + ':t') &&
    r.media.has('photo:p60:s') && r.media.has('photo:' + c.ids[0] + ':t'), r.media.keys());
  return t.out;
}

async function blobProbeGroup() {
  const t = T();
  await deleteDb();
  const origPut = IDBObjectStore.prototype.put;
  let refused = 0;
  IDBObjectStore.prototype.put = function (value, key) {
    if (value instanceof Blob) {
      refused++;
      throw new DOMException('Error preparing Blob/File data to be stored in object store', 'UnknownError');
    }
    return origPut.apply(this, arguments);
  };
  const bytes = new Uint8Array([9, 8, 7, 6, 5]);
  let id;
  try {
    const store = await DEV.store.openStore({ registry: REG });
    t('the 1-byte Blob probe fails (Safari-style error) → the store still opens, persistent', store.persistent === true && refused >= 1, refused);
    id = await store.createCard(sampleState());
    const m = store.media(id);
    const before = refused;
    t('set() works: media are stored without Blobs', (await m.set('photo:p3:s', new Blob([bytes], { type: 'image/jpeg' }))) === true && refused === before);
    const raw = await rawRecord('media', id + '/photo:p3:s');
    t('the record is {type, buf: ArrayBuffer}, not a Blob', raw && !(raw instanceof Blob) && raw.buf instanceof ArrayBuffer && raw.type === 'image/jpeg' &&
      sameBytes(new Uint8Array(raw.buf), bytes), raw && Object.keys(raw));
    const back = await m.get('photo:p3:s');
    t('get() returns a Blob again (type and bytes)', back instanceof Blob && back.type === 'image/jpeg' && sameBytes(await bytesOf(back), bytes));
  } finally {
    IDBObjectStore.prototype.put = origPut;
  }
  const later = await DEV.store.openStore({ registry: REG });
  const loaded = await later.loadCard(id);
  const back2 = loaded && (await loaded.media.get('photo:p3:s'));
  t('a later session (Blobs work again) reads the ArrayBuffer records', back2 instanceof Blob && back2.type === 'image/jpeg' && sameBytes(await bytesOf(back2), bytes));
  await loaded.media.set('photo:p3:t', new Blob([bytes], { type: 'image/jpeg' }));
  t('… and stores new media as Blobs again', (await rawRecord('media', id + '/photo:p3:t')) instanceof Blob);

  // Blobs worked when the store opened, then a Blob write fails: that write (and later ones) use ArrayBuffer records
  const m2 = loaded.media;
  IDBObjectStore.prototype.put = function (value, key) {
    if (value instanceof Blob) throw new DOMException('Error preparing Blob/File data to be stored in object store', 'UnknownError');
    return origPut.apply(this, arguments);
  };
  try {
    const ok = await m2.set('photo:p3:l', new Blob([bytes], { type: 'image/jpeg' }));
    const raw = await rawRecord('media', id + '/photo:p3:l');
    t('a Blob write failing later → falls back to an ArrayBuffer record (true, still persistent)', ok === true && raw && raw.buf instanceof ArrayBuffer && later.persistent === true);
  } finally {
    IDBObjectStore.prototype.put = origPut;
  }
  return t.out;
}

async function quotaSimulatedGroup() {
  const t = T();
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  const st = sampleState();
  const id = await store.createCard(st);
  const m = store.media(id);
  const first = new Blob([new Uint8Array([1, 1, 1])], { type: 'image/jpeg' });
  await m.set('photo:p3:s', first);
  const origPut = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function () {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  };
  try {
    t('QuotaExceededError → set() resolves false', (await m.set('photo:p3:s', new Blob([new Uint8Array([2, 2])], { type: 'image/jpeg' }))) === false);
    t('… and the earlier entry is kept', sameBytes(await bytesOf(await m.get('photo:p3:s')), [1, 1, 1]) && m.lastError && m.lastError.name === 'QuotaExceededError');
    st.wedding.city = 'Raipur';
    t('QuotaExceededError → saveCard / savePublishInfo / setSetting resolve false', (await store.saveCard(id, st)) === false &&
      (await store.savePublishInfo(id, { editKey: 'k'.repeat(43), pending: true })) === false && (await store.setSetting('x', 1)) === false);
    t('a full phone is not a broken store: still persistent', store.persistent === true);
  } finally {
    IDBObjectStore.prototype.put = origPut;
  }
  t('space again → saving works', (await store.saveCard(id, st)) === true && (await store.loadCard(id)).state.wedding.city === 'Raipur');
  return t.out;
}

async function quotaRealSetup() {
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  const st = sampleState();
  const id = await store.createCard(st);
  window.Q = { store, id, st };
  return id;
}

async function quotaRealCheck() {
  const t = T();
  const { store, id, st } = window.Q;
  const m = store.media(id);
  const big = new Blob([new Uint8Array(900 * 1024).fill(7)], { type: 'image/jpeg' });
  t('real quota (CDP override): storing a 900 KB photo → false', (await m.set('photo:p3:l', big)) === false && m.lastError && m.lastError.name === 'QuotaExceededError',
    m.lastError && m.lastError.name);
  st.texts.quote = 'x'.repeat(380 * 1024);
  t('real quota: saving a 380 KB state → false', (await store.saveCard(id, st)) === false);
  const est = await navigator.storage.estimate();
  t('a full phone is not a broken store: still persistent; the photo that did not fit is not listed', store.persistent === true && !m.has('photo:p3:l') &&
    (await store.loadCard(id)).state.texts.quote === undefined, { persistent: store.persistent, keys: m.keys(), usage: est.usage });
  return t.out;
}

async function reopenGroup() {
  const t = T();
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  const st = sampleState();
  const id = await store.createCard(st);
  const m = store.media(id);
  const origTx = IDBDatabase.prototype.transaction;
  const origOpen = IDBFactory.prototype.open;
  let opens = 0;
  let fails = 0;
  let errName = 'InvalidStateError';
  IDBFactory.prototype.open = function () { opens++; return origOpen.apply(this, arguments); };
  IDBDatabase.prototype.transaction = function () {
    if (fails > 0) {
      fails--;
      throw new DOMException('The database connection is closing.', errName);
    }
    return origTx.apply(this, arguments);
  };
  try {
    fails = 1;
    st.wedding.city = 'Durg';
    t('InvalidStateError once → the database is reopened and the save succeeds', (await store.saveCard(id, st)) === true && opens === 1 && store.persistent === true, opens);
    fails = 1;
    errName = 'UnknownError';
    t('UnknownError once → reopened, the media write succeeds', (await m.set('photo:p3:s', new Blob([new Uint8Array([4])]))) === true && opens === 2 && store.persistent === true, opens);
    t('… and media are still stored as Blobs (a passing hiccup is not a Blob problem)', (await rawRecord('media', id + '/photo:p3:s')) instanceof Blob);
    t('… the data really is in IndexedDB', (await rawRecord('cards', id)).state.wedding.city === 'Durg');
    IDBDatabase.prototype.transaction = function () {
      throw new DOMException('Connection to Indexed Database server lost. Refresh the page to try again', 'UnknownError');
    };
    st.wedding.city = 'Korba';
    const ok = await store.saveCard(id, st);
    t('failing again after reopening → memory only: persistent false, the save still succeeds', ok === true && store.persistent === false && m.persistent === false);
    t('memory store: the card can be listed and loaded in this session', (await store.listCards()).some((x) => x.id === id) && (await store.loadCard(id)).state.wedding.city === 'Korba');
    t('the card\'s media keep working in memory', (await m.set('photo:p3:t', new Blob([new Uint8Array([5])]))) === true && m.isLocal('photo:p3:t') && m.isLocal('photo:p3:s') &&
      m.url('photo:p3:t').startsWith('blob:'));
    t('requestPersist → false for a memory-only store', (await store.requestPersist()) === false);
  } finally {
    IDBDatabase.prototype.transaction = origTx;
    IDBFactory.prototype.open = origOpen;
  }
  return t.out;
}

async function openFailGroup() {
  const t = T();
  await deleteDb();
  const origOpen = IDBFactory.prototype.open;
  let n = 0;
  try {
    IDBFactory.prototype.open = function () {
      if (n++ === 0) throw new DOMException('A mutation operation was attempted on a database that did not allow mutations.', 'InvalidStateError');
      return origOpen.apply(this, arguments);
    };
    const s1 = await DEV.store.openStore({ registry: REG });
    t('open throws InvalidStateError once → retried once, persistent', s1.persistent === true && n === 2, n);
    IDBFactory.prototype.open = function () { throw new DOMException('The operation failed for reasons unrelated to the database itself.', 'UnknownError'); };
    const s2 = await DEV.store.openStore({ registry: REG });
    t('open keeps failing → memory-only store (persistent false)', s2.persistent === false);
    const st = sampleState();
    const id = await s2.createCard(st);
    const m = s2.media(id);
    t('a memory store works for this session: cards, media, publish info, settings', (await s2.saveCard(id, st)) === true && (await s2.listCards()).length === 1 &&
      (await s2.loadCard(id)).state.bride.name === 'Aditi' && (await m.set('photo:p3:s', new Blob([new Uint8Array([3])]))) === true && m.persistent === false &&
      (await s2.savePublishInfo(id, { editKey: 'k'.repeat(43), pending: true })) === true && (await s2.setSetting('a', 1)) === true && (await s2.getSetting('a')) === 1);
    IDBFactory.prototype.open = function () { return {}; };          // an open request that never answers
    const t0 = performance.now();
    const s3 = await DEV.store.openStore({ registry: REG });
    const ms = performance.now() - t0;
    t('an open that never answers → memory-only after about 6 s', s3.persistent === false && ms > 5500 && ms < 9000, Math.round(ms));
  } finally {
    IDBFactory.prototype.open = origOpen;
  }
  const desc = Object.getOwnPropertyDescriptor(window, 'indexedDB');
  Object.defineProperty(window, 'indexedDB', { value: undefined, configurable: true, writable: true });
  try {
    const s4 = await DEV.store.openStore({ registry: REG });
    t('no IndexedDB at all → memory-only store', s4.persistent === false && /^c[0-9a-z]{12}$/.test(await s4.createCard(sampleState())));
  } finally {
    if (desc) Object.defineProperty(window, 'indexedDB', desc);
    else delete window.indexedDB;
  }
  return t.out;
}

/* ------------------------------------------------------------------ media */

async function photoSizesGroup() {
  const t = T();
  const M = DEV.media;
  const isJpeg = async (b) => { const x = await bytesOf(b.slice(0, 3)); return b.type === 'image/jpeg' && x[0] === 0xff && x[1] === 0xd8 && x[2] === 0xff; };
  const big = await photoFile(4000, 3000, { label: 'L', lastModified: 1700000000123 });
  const r = await M.processPhoto(big);
  t('4000×3000 → l 1600×1200, s 800×600, t 240×180; w/h = l', r.w === 1600 && r.h === 1200 && eq(await dims(r.l), [1600, 1200]) && eq(await dims(r.s), [800, 600]) &&
    eq(await dims(r.t), [240, 180]), [r.w, r.h]);
  t('all three are JPEG Blobs within the server limits', (await isJpeg(r.l)) && (await isJpeg(r.s)) && (await isJpeg(r.t)) && r.l.size <= 4 * 1048576 && r.s.size <= 1.5 * 1048576,
    [r.l.size, r.s.size, r.t.size]);
  t('sig = "<size>-<lastModified>" (matches the state pattern)', r.sig === big.size + '-1700000000123' && /^[0-9]{1,15}-[0-9]{1,16}$/.test(r.sig), r.sig);
  const plainBlob = await M.processPhoto(new Blob([await WCMGen.jpeg(100, 80)], { type: 'image/jpeg' }));
  t('a Blob without lastModified → sig "<size>-0"', /^[0-9]+-0$/.test(plainBlob.sig), plainBlob.sig);
  const r2 = await M.processPhoto(await photoFile(1280, 960));
  t('never upscaled: a 1280 px photo stays 1280 (s 800, t 240)', r2.w === 1280 && r2.h === 960 && eq(await dims(r2.l), [1280, 960]) && eq(await dims(r2.s), [800, 600]));
  const r3 = await M.processPhoto(await photoFile(300, 200));
  t('a small 300×200 photo: l and s stay 300×200, t 240×160', r3.w === 300 && r3.h === 200 && eq(await dims(r3.s), [300, 200]) && eq(await dims(r3.t), [240, 160]));
  const r4 = await M.processPhoto(await photoFile(900, 1600));
  t('portrait 900×1600 → l 900×1600, s 450×800, t 135×240', r4.w === 900 && r4.h === 1600 && eq(await dims(r4.s), [450, 800]) && eq(await dims(r4.t), [135, 240]));

  const c = document.createElement('canvas');
  c.width = 120;
  c.height = 90;
  const g = c.getContext('2d');
  g.fillStyle = 'rgba(200, 0, 0, 1)';
  g.fillRect(0, 0, 60, 90);                      // right half stays transparent
  const png = await new Promise((res) => c.toBlob(res, 'image/png'));
  c.width = c.height = 0;
  const r5 = await M.processPhoto(new File([png], 'shot.png', { type: 'image/png' }));
  const [left, right] = await rgbAt(r5.l, [[20, 45], [100, 45]]);
  t('PNG → JPEG; transparent parts become white', r5.w === 120 && r5.h === 90 && left[0] > 150 && left[1] < 80 && right.every((v) => v > 235), [left, right]);
  const webpCanvas = document.createElement('canvas');
  webpCanvas.width = 64;
  webpCanvas.height = 48;
  webpCanvas.getContext('2d').fillRect(0, 0, 64, 48);
  const webp = await new Promise((res) => webpCanvas.toBlob(res, 'image/webp'));
  const r6 = await M.processPhoto(new File([webp], 'x.webp'));
  t('WebP photos are accepted', r6.w === 64 && r6.h === 48 && r6.l.type === 'image/jpeg');

  // EXIF orientation: the gradient is light at the stored top-left and dark at the stored bottom-right
  // corners TL, TR, BL, BR → luma; returns [index of the lightest, index of the darkest]
  const corner = async (res, w, h) => {
    const l = (await rgbAt(res.l, [[8, 8], [w - 9, 8], [8, h - 9], [w - 9, h - 9]])).map(luma);
    return [l.indexOf(Math.max(...l)), l.indexOf(Math.min(...l)), l];
  };
  const o6 = await M.processPhoto(await photoFile(1200, 900, { exif: 6 }));
  const l6 = await corner(o6, o6.w, o6.h);
  t('EXIF orientation 6 (iPhone portrait): stored upright, w/h swapped (900×1200)', o6.w === 900 && o6.h === 1200 && eq(await dims(o6.l), [900, 1200]) &&
    eq(await dims(o6.t), [180, 240]), [o6.w, o6.h]);
  t('… turned the right way (lightest corner top-right, darkest bottom-left)', l6[0] === 1 && l6[1] === 2, l6);
  const o8 = await M.processPhoto(await photoFile(1200, 900, { exif: 8 }));
  const l8 = await corner(o8, o8.w, o8.h);
  t('EXIF orientation 8: 900×1200, lightest corner bottom-left, darkest top-right', o8.w === 900 && o8.h === 1200 && l8[0] === 2 && l8[1] === 1, l8);
  const o3 = await M.processPhoto(await photoFile(1200, 900, { exif: 3 }));
  const l3 = await corner(o3, o3.w, o3.h);
  t('EXIF orientation 3: 1200×900, lightest corner bottom-right, darkest top-left', o3.w === 1200 && o3.h === 900 && l3[0] === 3 && l3[1] === 0, l3);
  const o1 = await M.processPhoto(await photoFile(1200, 900, { exif: 1 }));
  const l1 = await corner(o1, o1.w, o1.h);
  t('EXIF orientation 1: unchanged (lightest top-left, darkest bottom-right)', o1.w === 1200 && o1.h === 900 && l1[0] === 0 && l1[1] === 3, l1);
  const big6 = await M.processPhoto(await photoFile(4000, 3000, { exif: 6 }));
  t('a large rotated photo is scaled in its upright shape (1200×1600)', big6.w === 1200 && big6.h === 1600);

  const errHeic = await errOf(() => M.processPhoto(new File([WCMGen.heicHeader()], 'IMG_0001.HEIC', { type: 'image/heic' })));
  t('HEIC → PhotoError "heic" with the WhatsApp advice', errHeic && errHeic.name === 'PhotoError' && errHeic.code === 'heic' && /HEIC/.test(errHeic.message) && /WhatsApp/.test(errHeic.message), errHeic);
  const errText = await errOf(() => M.processPhoto(new File(['just some text'], 'notes.jpg', { type: 'image/jpeg' })));
  const errEmpty = await errOf(() => M.processPhoto(new File([], 'empty.jpg')));
  const errNot = await errOf(() => M.processPhoto('photo.jpg'));
  t('not a photo / empty / not a file → PhotoError "unsupported"', errText && errText.code === 'unsupported' && errEmpty.code === 'unsupported' && errNot.code === 'unsupported' &&
    /JPEG or PNG/.test(errText.message), [errText, errEmpty, errNot]);
  const junk = new Uint8Array(4000);
  for (let i = 0; i < junk.length; i++) junk[i] = (i * 7919) & 0xff;
  junk.set([0xff, 0xd8, 0xff, 0xe0]);
  const errBad = await errOf(() => M.processPhoto(new File([junk], 'broken.jpg', { type: 'image/jpeg' })));
  t('a damaged JPEG → PhotoError "decode"', errBad && errBad.code === 'decode' && /could not be opened/.test(errBad.message), errBad);
  // a header that claims 20000×20000 pixels is refused before decoding
  const smallJ = await bytesOf(await WCMGen.jpeg(16, 16));
  let sof = -1;
  for (let i = 2; i < smallJ.length - 9; i++) if (smallJ[i] === 0xff && smallJ[i + 1] === 0xc0) { sof = i; break; }
  const claimed = smallJ.slice();
  claimed.set([0x4e, 0x20, 0x4e, 0x20], sof + 5);
  const t0 = performance.now();
  const errHuge = await errOf(() => M.processPhoto(new File([claimed], 'claims-400mp.jpg')));
  t('a photo over 120 megapixels is refused before decoding (friendly "too large" message)', sof > 0 && errHuge && errHuge.code === 'decode' && /too large/.test(errHuge.message) &&
    performance.now() - t0 < 500, errHuge);

  const thumb = await M.makeThumb(r.l);
  t('makeThumb → 240 px JPEG', thumb.type === 'image/jpeg' && eq(await dims(thumb), [240, 180]));
  const thumbErr = await errOf(() => M.makeThumb(new Blob(['x'])));
  t('makeThumb of a non-photo → PhotoError', thumbErr && thumbErr.name === 'PhotoError');
  return t.out;
}

async function photoQueueGroup() {
  const t = T();
  const M = DEV.media;
  const files = [];
  for (let i = 0; i < 4; i++) files.push(await photoFile(2400 + i * 100, 1800, { hue: i * 60, lastModified: 1000 + i }));
  const origCreate = window.createImageBitmap;
  const origClose = ImageBitmap.prototype.close;
  const origEl = document.createElement;
  const canvases = [];
  let active = 0;
  let maxActive = 0;
  let made = 0;
  let closed = 0;
  const order = [];
  window.createImageBitmap = function (src, ...rest) {
    active++;
    maxActive = Math.max(maxActive, active);
    order.push(src && src.size);
    return origCreate.call(window, src, ...rest).then((bmp) => { active--; made++; return bmp; }, (e) => { active--; throw e; });
  };
  ImageBitmap.prototype.close = function () { closed++; return origClose.call(this); };
  document.createElement = function (tag, ...rest) {
    const el = origEl.call(document, tag, ...rest);
    if (String(tag).toLowerCase() === 'canvas') canvases.push(el);
    return el;
  };
  let results;
  let doneOrder = [];
  try {
    results = await Promise.all(files.map((f, i) => M.processPhoto(f).then((r) => { doneOrder.push(i); return r; })));
  } finally {
    window.createImageBitmap = origCreate;
    ImageBitmap.prototype.close = origClose;
    document.createElement = origEl;
  }
  const firstSeen = files.map((f) => order.indexOf(f.size));
  const lastSeen = files.map((f) => order.lastIndexOf(f.size));
  const notInterleaved = files.every((f, i) => i === 0 || firstSeen[i] > lastSeen[i - 1]);
  t('4 photos started at once are decoded one at a time (never two decodes in flight)', maxActive === 1 && notInterleaved, { maxActive, order });
  t('… finished in the order they were given, all correct', eq(doneOrder, [0, 1, 2, 3]) && results.every((r, i) => r.w === 1600 && r.h === Math.round(1800 * 1600 / (2400 + i * 100))),
    results.map((r) => [r.w, r.h]));
  t('every ImageBitmap was closed', made > 0 && closed === made, { made, closed });
  t('every canvas was shrunk to 0×0 after use', canvases.length > 0 && canvases.every((c) => c.width === 0 && c.height === 0), canvases.map((c) => c.width + 'x' + c.height));
  return t.out;
}

async function photo50mpGroup() {
  const t = T();
  const t0 = performance.now();
  const file = new File([await WCMGen.jpeg(8160, 6120, { label: '50 MP' })], 'IMG_50MP.jpg', { type: 'image/jpeg' });
  const genMs = performance.now() - t0;
  const t1 = performance.now();
  const r = await DEV.media.processPhoto(file);
  const ms = performance.now() - t1;
  t('a 50-megapixel photo (8160×6120) is prepared without crashing: 1600×1200', r.w === 1600 && r.h === 1200 && eq(await dims(r.l), [1600, 1200]) && eq(await dims(r.t), [240, 180]),
    { w: r.w, h: r.h });
  t('… in reasonable time', ms < 15000, Math.round(ms) + ' ms');
  return { out: t.out, info: { fileBytes: file.size, generateMs: Math.round(genMs), processMs: Math.round(ms), sizes: [r.t.size, r.s.size, r.l.size] } };
}

async function manualOrientationGroup({ mode }) {
  const t = T();
  const orig = window.createImageBitmap;
  // a decoder that ignores EXIF: hand createImageBitmap the JPEG without its EXIF segment
  const stripExif = (b) => {
    const parts = [b.subarray(0, 2)];
    let i = 2;
    while (i + 4 <= b.length && b[i] === 0xff && b[i + 1] !== 0xda) {
      const len = (b[i + 2] << 8) | b[i + 3];
      const isExif = b[i + 1] === 0xe1 && b[i + 4] === 0x45 && b[i + 5] === 0x78 && b[i + 6] === 0x69 && b[i + 7] === 0x66;
      if (!isExif) parts.push(b.subarray(i, i + 2 + len));
      i += 2 + len;
    }
    parts.push(b.subarray(i));
    return new Blob(parts, { type: 'image/jpeg' });
  };
  if (mode === 'ignores-exif') {
    window.createImageBitmap = async function (src, ...rest) {
      const plain = src instanceof Blob ? stripExif(new Uint8Array(await src.arrayBuffer())) : src;
      return orig.call(window, plain, ...rest);
    };
  } else {
    window.createImageBitmap = undefined;      // older browsers: <img> + drawImage
  }
  try {
    const corner = async (res) => {
      const l = (await rgbAt(res.l, [[8, 8], [res.w - 9, 8], [8, res.h - 9], [res.w - 9, res.h - 9]])).map(luma);
      return [l.indexOf(Math.max(...l)), l.indexOf(Math.min(...l)), l];
    };
    const o6 = await DEV.media.processPhoto(await photoFile(1200, 900, { exif: 6 }));
    const l6 = await corner(o6);
    t(mode + ': EXIF 6 → 900×1200, lightest corner top-right, darkest bottom-left', o6.w === 900 && o6.h === 1200 && l6[0] === 1 && l6[1] === 2, [o6.w, o6.h, l6]);
    const o8 = await DEV.media.processPhoto(await photoFile(1200, 900, { exif: 8 }));
    const l8 = await corner(o8);
    t(mode + ': EXIF 8 → 900×1200, lightest corner bottom-left, darkest top-right', o8.w === 900 && o8.h === 1200 && l8[0] === 2 && l8[1] === 1, [o8.w, o8.h, l8]);
    const o2 = await DEV.media.processPhoto(await photoFile(1200, 900, { exif: 2 }));
    const l2 = await corner(o2);
    t(mode + ': EXIF 2 (mirrored) → lightest corner top-right, darkest bottom-left', o2.w === 1200 && o2.h === 900 && l2[0] === 1 && l2[1] === 2, l2);
    const o3 = await DEV.media.processPhoto(await photoFile(1200, 900, { exif: 3 }));
    const l3 = await corner(o3);
    t(mode + ': EXIF 3 → lightest corner bottom-right', o3.w === 1200 && o3.h === 900 && l3[0] === 3 && l3[1] === 0, l3);
    const o5 = await DEV.media.processPhoto(await photoFile(1200, 900, { exif: 5 }));
    const l5 = await corner(o5);
    t(mode + ': EXIF 5 (transposed) → 900×1200, lightest top-left, darkest bottom-right', o5.w === 900 && o5.h === 1200 && l5[0] === 0 && l5[1] === 3, l5);
    const o7 = await DEV.media.processPhoto(await photoFile(1200, 900, { exif: 7 }));
    const l7 = await corner(o7);
    t(mode + ': EXIF 7 (transverse) → 900×1200, lightest bottom-right, darkest top-left', o7.w === 900 && o7.h === 1200 && l7[0] === 3 && l7[1] === 0, l7);
    const big = await DEV.media.processPhoto(await photoFile(3200, 2400, { exif: 6 }));
    t(mode + ': a large EXIF 6 photo → 1200×1600', big.w === 1200 && big.h === 1600 && eq(await dims(big.l), [1200, 1600]));
  } finally {
    window.createImageBitmap = orig;
  }
  return t.out;
}

async function thumbsGroup() {
  const t = T();
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  const st = sampleState();
  const id = await store.createCard(st);
  const m = store.media(id);
  for (const [w, h] of [[1000, 800], [600, 900], [500, 500]]) {
    const r = await DEV.media.processPhoto(await photoFile(w, h));
    const e = DEV.state.addPhotoEntry(st, { w: r.w, h: r.h, sig: r.sig });
    await m.set('photo:' + e.id + ':s', r.s);
    await m.set('photo:' + e.id + ':l', r.l);
  }
  const seen = [];
  const res = await DEV.media.ensureThumbs(st, m, (pid, done, total) => seen.push([pid, done, total]));
  const ids = st.photos.map((p) => p.id);
  const sizes = [];
  for (const pid of ids) sizes.push(await dims(await m.get('photo:' + pid + ':t')));
  t('ensureThumbs makes the missing 240 px thumbnails from the 800 px versions', res.made === 3 && res.failed === 0 && ids.every((pid) => m.isLocal('photo:' + pid + ':t')) &&
    eq(sizes, [[240, 192], [160, 240], [240, 240]]), { res, sizes });
  t('… calling onEach(id, done, total) after each photo, in order', eq(seen, ids.map((pid, i) => [pid, i + 1, 3])), seen);
  const again = await DEV.media.ensureThumbs(st, m);
  t('… and does nothing when every thumbnail exists', again.made === 0 && again.total === 0);
  return t.out;
}

async function audioGroup() {
  const t = T();
  const M = DEV.media;
  const MB = 1048576;
  const a = await M.inspectAudio(new File([WCMGen.silentMp3(40)], 'Shubh Mangal.mp3', { type: 'audio/mpeg' }));
  t('a silent MP3 (40 s) → ok, mp3, audio/mpeg, size, about 39.9 s', a.ok === true && a.ext === 'mp3' && a.type === 'audio/mpeg' && a.size === WCMGen.silentMp3(40).length &&
    Math.abs(a.duration - 39.9) < 0.6 && !('message' in a), a);
  const id3 = await M.inspectAudio(new File([WCMGen.id3Mp3(5)], 'tagged.mp3'));
  t('an MP3 with an ID3 tag → ok mp3', id3.ok && id3.ext === 'mp3' && id3.duration > 4 && id3.duration < 6, id3);
  const aac = await M.inspectAudio(new File([WCMGen.adtsAac(431)], 'song.aac'));
  t('AAC (ADTS) → ok aac, audio/aac, about 10 s', aac.ok && aac.ext === 'aac' && aac.type === 'audio/aac' && Math.abs(aac.duration - 10) < 0.6, aac);
  const ftyp = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0, 0, 0, 0, 0x4d, 0x34, 0x41, 0x20, 0x69, 0x73, 0x6f, 0x6d]);
  const m4a = await M.inspectAudio(new File([ftyp], 'voice note'));
  t('an M4A that cannot be decoded here → still ok (m4a, audio/mp4), duration null', m4a.ok && m4a.ext === 'm4a' && m4a.type === 'audio/mp4' && m4a.duration === null, m4a);
  const iphone = 'This type of song file does not play on many iPhones. Please choose an MP3.';
  const wav = await M.inspectAudio(new File([WCMGen.wav(1)], 'song.wav'));
  const ogg = await M.inspectAudio(new File([WCMGen.oggHeader()], 'song.ogg'));
  const opus = await M.inspectAudio(new File([WCMGen.oggHeader({ opus: true })], 'voice.ogg'));
  const webm = await M.inspectAudio(new File([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4])], 'clip'));
  t('wav / ogg / opus / webm → not ok, with the iPhone message', [wav, ogg, opus, webm].every((x) => x.ok === false && x.message === iphone && x.duration === null) &&
    eq([wav.ext, ogg.ext, opus.ext, webm.ext], ['wav', 'ogg', 'opus', 'webm']), [wav, ogg, opus, webm]);
  const id3Head = new Uint8Array(16 * MB);
  id3Head.set([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 0]);
  const big = await M.inspectAudio(new File([id3Head], 'long.mp3'));
  t('16 MB → not ok: "This song is 16 MB. It must be under 15 MB — …"', big.ok === false && big.ext === 'mp3' && big.size === 16 * MB &&
    big.message === 'This song is 16 MB. It must be under 15 MB — an MP3 of a 4-minute song is usually 4–8 MB.', big.message);
  const edge = await M.inspectAudio(new File([id3Head.subarray(0, 15 * MB + 1)], 'edge.mp3'));
  const exact = await M.inspectAudio(new File([id3Head.subarray(0, 15 * MB)], 'exact.mp3'));
  t('just over 15 MB says 15.1 MB; exactly 15 MB is allowed', edge.ok === false && /This song is 15\.1 MB\./.test(edge.message) && exact.ok === true, [edge.message, exact.ok]);
  const text = await M.inspectAudio(new File(['hello'], 'notes.txt'));
  const named = await M.inspectAudio(new File(['not really a song but named like one'], 'fake.mp3'));
  const empty = await M.inspectAudio(new File([], 'empty.mp3'));
  const notFile = await M.inspectAudio({ name: 'x.mp3' });
  t('unknown bytes: not ok, unless the file name says mp3/m4a/aac (then ok, duration null)', text.ok === false && /not a song/.test(text.message) && named.ok === true &&
    named.ext === 'mp3' && named.duration === null && empty.ok === false && notFile.ok === false, [text, named, empty, notFile]);
  return t.out;
}

async function audioTimeoutGroup() {
  const t = T();
  const desc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'src');
  Object.defineProperty(HTMLMediaElement.prototype, 'src', { configurable: true, get() { return ''; }, set() { /* never loads: no metadata ever arrives */ } });
  try {
    const t0 = performance.now();
    const a = await DEV.media.inspectAudio(new File([WCMGen.silentMp3(30)], 'slow.mp3'));
    const ms = performance.now() - t0;
    t('no metadata within 8 s → ok with duration null (not a failure)', a.ok === true && a.ext === 'mp3' && a.duration === null && ms >= 7900 && ms < 9500, { a, ms: Math.round(ms) });
  } finally {
    Object.defineProperty(HTMLMediaElement.prototype, 'src', desc);
  }
  return t.out;
}

async function wakeLockGroup() {
  const t = T();
  const M = DEV.media;
  const calls = { req: 0, rel: 0 };
  const sentinels = [];
  const fake = {
    request: async (type) => {
      calls.req++;
      const s = new EventTarget();
      s.type = type;
      s.release = async () => { calls.rel++; s.dispatchEvent(new Event('release')); };
      sentinels.push(s);
      return s;
    },
  };
  Object.defineProperty(navigator, 'wakeLock', { value: fake, configurable: true });
  try {
    const r1 = M.wakeLock();
    const r2 = M.wakeLock();
    await sleep(30);
    t('two holders share one screen lock', calls.req === 1 && sentinels[0].type === 'screen', calls);
    r1();
    await sleep(10);
    t('the lock stays while someone still holds it', calls.rel === 0);
    sentinels[0].dispatchEvent(new Event('release'));       // the browser drops it when the page is hidden …
    document.dispatchEvent(new Event('visibilitychange'));    // … and the page is visible again
    await sleep(30);
    t('it is taken again when the page becomes visible', calls.req === 2, calls);
    r2.release();
    r2();
    await sleep(10);
    t('released once when the last holder lets go (release twice is harmless)', calls.rel === 1, calls);
    Object.defineProperty(navigator, 'wakeLock', { value: { request: () => Promise.reject(new DOMException('not allowed', 'NotAllowedError')) }, configurable: true });
    const r3 = M.wakeLock();
    await sleep(10);
    r3();
    Object.defineProperty(navigator, 'wakeLock', { value: undefined, configurable: true });
    const r4 = M.wakeLock();
    t('refused or unsupported → a harmless release function (also as .release)', typeof r4 === 'function' && typeof r4.release === 'function' && r4() === undefined);
  } finally {
    delete navigator.wakeLock;
  }
  return t.out;
}

async function staticServerGroup() {
  const t = T();
  const s = await DEV.api.checkServer();
  t('checkServer on a static host (api/health is a 404) → static', s.mode === 'static' && s.needsCode === false && s.expireDays === null && s.maxFileMb === null, s);
  return t.out;
}

async function nestedGroup() {
  const t = T();
  await deleteDb();
  const s = await DEV.api.checkServer();
  t('/card-maker/: api/health is looked up next to the app (404 → static)', s.mode === 'static', s);
  const c = await newCard({ photos: [{ w: 640, h: 480 }] });
  const loaded = await c.store.loadCard(c.id);
  t('/card-maker/: store + photos work under a sub-path', c.store.persistent && loaded.state.photos.length === 1 && loaded.media.isLocal('photo:' + c.ids[0] + ':l'));
  return t.out;
}

/* ------------------------------------------------------------------ api against the mock */

async function checkServerGroup() {
  const t = T();
  const api = DEV.api;
  await mock({ reset: true });
  let s = await api.checkServer();
  t('server mode: {mode: server, needsCode false, expireDays 120, maxFileMb}', eq(s, { mode: 'server', needsCode: false, expireDays: 120, maxFileMb: { photo: 4, music: 15 } }), s);
  await mock({ needsCode: true });
  s = await api.checkServer();
  t('needsCode is passed on', s.mode === 'server' && s.needsCode === true, s);
  await mock({ needsCode: false, publish: false });
  s = await api.checkServer();
  t('publish: false → static (with the reason)', s.mode === 'static' && s.reason === 'PUBLIC_BASE_URL not set', s);
  await mock({ publish: true, mode: 'static' });
  t('404 → static', (await api.checkServer()).mode === 'static');
  await mock({ mode: 'server', failNext: { path: '/api/health', status: 200, body: { hello: 'not the health answer' } } });
  t('JSON without ok/publish → static', (await api.checkServer()).mode === 'static');
  await mock({ mode: 'down' });
  t('no answer → offline', (await api.checkServer()).mode === 'offline');
  await mock({ mode: 'server', failNext: { path: '/api/health', status: 503 } });
  t('5xx → offline (try again), not helper mode', (await api.checkServer()).mode === 'offline');
  await mock({ slowMs: 9000 });
  const t0 = Date.now();
  s = await api.checkServer();
  const ms = Date.now() - t0;
  await mock({ slowMs: 0 });
  t('no answer within 8 s → offline (never rejects)', s.mode === 'offline' && ms >= 7900 && ms < 8900, { s, ms });
  return t.out;
}

async function publishGroup() {
  const t = T();
  const { api, state: S } = DEV;
  await mock({ reset: true });
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  const st = sampleState();
  const id = await store.createCard(st);
  const m = store.media(id);
  const shown = await addPhotos(st, m, [{ w: 1200, h: 1600, hue: 10, lastModified: 1 }, { w: 1600, h: 1200, hue: 120, lastModified: 2 }, { w: 1000, h: 1000, hue: 220, lastModified: 3 }]);
  const r = await DEV.media.processPhoto(await photoFile(640, 480, { hue: 300, lastModified: 4 }));
  const unused = S.addPhotoEntry(st, { w: r.w, h: r.h, sig: r.sig });
  unused.album = '';
  for (const v of ['t', 's', 'l']) await m.set('photo:' + unused.id + ':' + v, r[v]);
  const mid = await addSong(st, m, 20);
  await store.saveCard(id, st);
  t('(setup) one photo is not used on the card', !S.usedPhotoIds(st).has(unused.id) && shown.every((p) => S.usedPhotoIds(st).has(p)));

  const origFetch = window.fetch;
  let atPost = null;
  window.fetch = async function (url, opts) {
    if (!atPost && /\/api\/cards$/.test(String(url)) && opts && opts.method === 'POST') atPost = { info: await store.loadPublishInfo(id), key: opts.headers['X-Edit-Key'] };
    return origFetch.apply(this, arguments);
  };
  const progress = [];
  let info;
  try {
    info = await api.publishCard({ store, cardId: id, state: st, media: m, registry: REG, consent: true, onProgress: (f, l, d) => progress.push([f, l, d && d.phase]) });
  } finally {
    window.fetch = origFetch;
  }
  t('the new edit key was saved on the phone (pending) BEFORE the first POST', atPost && atPost.info && atPost.info.pending === true && atPost.info.editKey === atPost.key &&
    /^[A-Za-z0-9_-]{43}$/.test(atPost.key) && !atPost.info.slug, atPost);
  t('publishCard → {slug, url, sendUrl, editUrl, editKey, rev 1, hash, savedAt}', /^aditi-vikas-[a-z2-9]{8}$/.test(info.slug) && info.url === location.origin + '/c/' + info.slug + '/' &&
    info.sendUrl === info.url + 'send.html' && info.rev === 1 && info.editKey === atPost.key && info.editUrl === location.origin + '/?edit=' + info.slug + '#key=' + info.editKey &&
    !info.pending && info.savedAt > 0 && info.expiresAt === '2027-06-14T00:00:00Z', info);
  t('… saved on the phone too (the same fields, in the same order)', eq(await store.loadPublishInfo(id), info), await store.loadPublishInfo(id));
  const config = S.toEngineConfig(st, { registry: REG, mode: 'site' });
  t('hash = configHash(toEngineConfig(state, site)) — what the UI compares for "changes guests can\'t see yet"', info.hash === S.configHash(config) &&
    info.hash === S.configHash(S.validateConfig(config, { registry: REG }).config));
  let ms = await mockState();
  const card = ms.cards.find((c) => c.slug === info.slug);
  const expected = shown.flatMap((p) => ['photos/' + p + '-800.jpg', 'photos/' + p + '-1600.jpg']).concat('music/' + mid + '.mp3', 'og.jpg').sort();
  t('the server has both sizes of the shown photos, the song and og.jpg — not the unused photo', eq(Object.keys(card.files).sort(), expected), Object.keys(card.files));
  let same = true;
  for (const p of shown) {
    same = same && card.files['photos/' + p + '-800.jpg'].sha256 === (await sha(await m.get('photo:' + p + ':s'))) &&
      card.files['photos/' + p + '-1600.jpg'].sha256 === (await sha(await m.get('photo:' + p + ':l')));
  }
  same = same && card.files['music/' + mid + '.mp3'].sha256 === (await sha(await m.get('music:' + mid))) && card.files['music/' + mid + '.mp3'].type === 'audio/mpeg';
  t('uploaded bytes are exactly the phone\'s (and typed)', same);
  t('the sent state leaves the unused photo out', card.state.photos.length === 3 && !card.state.photos.some((p) => p.id === unused.id) && card.committed);
  const log = ms.log.map((e) => e.method + ' ' + e.path.replace(info.slug, 'S'));
  t('requests: one create, one GET of the stored files, 8 uploads, one commit', log.filter((x) => x === 'POST /api/cards').length === 1 &&
    log.filter((x) => x === 'GET /api/cards/S').length === 1 && filePuts(ms.log).length === 8 && log.filter((x) => x === 'PUT /api/cards/S').length === 1, log);
  const og = await (await fetch(info.url + 'og.jpg')).blob();
  t('og.jpg: 1200×630, ≤ 250 KB', eq(await dims(og), [1200, 630]) && og.size <= 250 * 1024, og.size);
  const cfgJs = await (await fetch(info.url + 'config.js')).text();
  const page = await fetch(info.url);
  t('the card is live at its url (config.js carries the names)', page.status === 200 && cfgJs.includes('"name":"Aditi"') && cfgJs.includes('"name":"Vikas"'));
  const ups = progress.filter((x) => x[2] === 'upload');
  t('progress: 0 → 1, never backwards, "Sending i of 8" during the uploads', progress.length > 10 && progress.every((x, i) => i === 0 || x[0] >= progress[i - 1][0]) &&
    progress[progress.length - 1][0] === 1 && ups.some((x) => x[1] === 'Sending 8 of 8') && ups.every((x) => x[0] >= 0.05 && x[0] <= 0.92), progress.slice(0, 6));

  await mock({ clearLog: true });
  const info2 = await api.publishCard({ store, cardId: id, state: st, media: m, registry: REG });
  ms = await mockState();
  t('saving again without changes: no uploads (og.jpg included), no consent needed, rev 2', info2.rev === 2 && filePuts(ms.log).length === 0 && info2.slug === info.slug, filePuts(ms.log));
  const hero = config.heroPhotos[0];
  st.photos.find((p) => p.id === hero).focus = [20, 30];
  await mock({ clearLog: true });
  const info3 = await api.publishCard({ store, cardId: id, state: st, media: m, registry: REG });
  ms = await mockState();
  t('a new focus point of the first cover photo: only og.jpg is sent again', eq(filePuts(ms.log), ['og.jpg']) && info3.og === hero + '@20,30' && info3.rev === 3, filePuts(ms.log));
  const drop = shown[2];
  const st2 = S.reconcile(st, (k) => !k.startsWith('photo:' + drop + ':')).state;
  await mock({ clearLog: true });
  const info4 = await api.publishCard({ store, cardId: id, state: st2, media: m, registry: REG });
  ms = await mockState();
  const files4 = Object.keys(ms.cards[0].files);
  t('a photo taken off the card: nothing uploaded; the server deletes its files', info4.rev === 4 && filePuts(ms.log).length === 0 && !files4.some((n) => n.includes(drop + '-')) &&
    files4.length === expected.length - 2, files4);
  const gone = await fetch(info.url + 'photos/' + drop + '-800.jpg');
  t('… and no longer serves it', gone.status === 404);
  const bare = S.reconcile(st2, (k) => !k.startsWith('photo:')).state;           // every photo taken off the card
  const info5 = await api.publishCard({ store, cardId: id, state: bare, media: m, registry: REG });
  ms = await mockState();
  t('without photos the card says og: false, so the server deletes the old link-preview picture', info5.rev === 5 && info5.og === '' &&
    !Object.keys(ms.cards[0].files).includes('og.jpg') && (await fetch(info.url + 'og.jpg')).status === 404, Object.keys(ms.cards[0].files));
  window.PUB = { id, info: info4 };
  return t.out;
}

async function failuresGroup() {
  const t = T();
  const api = DEV.api;
  await mock({ reset: true });
  await deleteDb();

  // resume: one file fails 3 times → the publish stops; running it again sends only what is missing
  const c = await newCard({ photos: [{ w: 900, h: 1200, hue: 5, lastModified: 31 }, { w: 1200, h: 900, hue: 65, lastModified: 32 }, { w: 1000, h: 1000, hue: 125, lastModified: 33 }], song: true });
  const p2 = c.ids[1];
  await mock({ failNext: { path: '/api/cards/*/files/photos/' + p2 + '-1600.jpg', status: 503, times: 3 } });
  const e1 = await errOf(() => pub(c));
  const pending = await c.store.loadPublishInfo(c.id);
  let ms = await mockState();
  const before = Object.keys(ms.cards[0].files).sort();
  t('one file failing 3 times → ApiError 503 with a friendly message', e1 && e1.status === 503 && e1.code === 'server' && e1.message === MSG.server, e1);
  t('… it was tried exactly 3 times', ms.log.filter((x) => x.path.endsWith('/' + p2 + '-1600.jpg')).length === 3);
  t('… the card stays pending (slug + key on the phone, nothing public)', pending && pending.pending === true && pending.slug === ms.cards[0].slug && !ms.cards[0].committed && before.length === 3,
    { pending, before });
  await mock({ clearLog: true });
  const done = await pub(c);
  ms = await mockState();
  const all = Object.keys(ms.cards[0].files).sort();
  t('running publishCard again uploads only what was missing', eq(filePuts(ms.log).sort(), all.filter((n) => !before.includes(n)).sort()) && all.length === 8,
    { sent: filePuts(ms.log), before });
  t('… with the same slug and key; now live (rev 1)', done.slug === pending.slug && done.editKey === pending.editKey && done.rev === 1 && ms.cards[0].committed);

  // the server lost a file: the next save sends it again; a 409 missing is answered by uploading and retrying once
  const name = 'photos/' + c.ids[0] + '-1600.jpg';
  await mock({ forgetFile: { slug: done.slug, name }, clearLog: true });
  c.st.venue.name = 'Hotel Grand';
  const d2 = await pub(c);
  ms = await mockState();
  t('a file the server lost is uploaded again with the next save', d2.rev === 2 && eq(filePuts(ms.log), [name]), filePuts(ms.log));
  c.st.venue.name = 'Hotel Grand Palace';
  await mock({ clearLog: true, failNext: { path: '/api/cards/' + done.slug, method: 'PUT', status: 409, body: { error: 'Some files are missing.', code: 'missing', missing: [name] } } });
  const d3 = await pub(c);
  ms = await mockState();
  const seq = ms.log.filter((x) => x.method === 'PUT').map((x) => (x.path.includes('/files/') ? 'file' : 'commit:' + x.status));
  t('409 missing → those files are uploaded and the commit is retried once', d3.rev === 3 && eq(seq, ['commit:409', 'file', 'commit:200']) && eq(filePuts(ms.log), [name]), seq);
  c.st.venue.name = 'Hotel Grand Palace 2';
  await mock({ failNext: { path: '/api/cards/' + done.slug, method: 'PUT', status: 409, times: 2, body: { error: 'Some files are missing.', code: 'missing', missing: [name] } } });
  const e409 = await errOf(() => pub(c));
  t('409 missing twice → ApiError 409 missing (with the names)', e409 && e409.status === 409 && e409.code === 'missing' && eq(e409.missing, [name]), e409);

  // a commit whose answer was lost: no false "changed on another phone"
  c.st.venue.address = 'Ring Road';
  await mock({ clearLog: true, dropResponseNext: { path: '/api/cards/' + done.slug, method: 'PUT' } });
  const d4 = await pub(c);
  ms = await mockState();
  t('a commit whose answer was lost is recognised as done (one commit, no 409)', d4.rev === 4 && ms.cards[0].rev === 4 &&
    ms.log.filter((x) => x.method === 'PUT' && !x.path.includes('/files/')).length === 1 && ms.log.some((x) => x.dropped), ms.log.map((x) => x.method + ' ' + x.status));

  // the connection closes without a single byte after the commit was saved (a browser may resend it by itself)
  c.st.venue.address = 'Link Road';
  await mock({ clearLog: true, dropResponseNext: { path: '/api/cards/' + done.slug, method: 'PUT', silent: true } });
  const d5 = await pub(c);
  ms = await mockState();
  const commits5 = ms.log.filter((x) => x.method === 'PUT' && !x.path.includes('/files/'));
  t('a commit answered by a closed connection (even if resent by the browser and refused as "changed") is recognised as done',
    d5.rev === 5 && ms.cards[0].rev === 5 && commits5[0].dropped && commits5.slice(1).every((x) => x.status === 409), commits5);

  // a double tap: two publishCard calls for one new card at once → one card on the server
  await mock({ reset: true });
  const cd = await newCard({ photos: [{ w: 700, h: 900, hue: 85, lastModified: 48 }] });
  const both = await Promise.all([pub(cd), pub(cd)]);
  const msd = await mockState();
  t('two publishCard calls at once (a double tap) → one card on the server, the second one simply saves again', msd.cards.length === 1 &&
    both[0].slug === both[1].slug && both[0].rev === 1 && both[1].rev === 2 && msd.log.filter((x) => x.method === 'POST').length === 1, [both, msd.cards.length]);

  // create: a lost answer is retried with the same key → the same card
  await mock({ reset: true });
  const c2 = await newCard({ photos: [{ w: 700, h: 900, hue: 15, lastModified: 41 }] });
  await mock({ dropResponseNext: { path: '/api/cards', method: 'POST' } });
  const i2 = await pub(c2);
  ms = await mockState();
  const posts = ms.log.filter((x) => x.method === 'POST' && x.path === '/api/cards');
  t('the lost answer to "create" is retried with the same key → one card, same slug', ms.cards.length === 1 && ms.cards[0].slug === i2.slug && posts.length === 2 && posts[0].dropped &&
    posts[0].status === 201 && posts[1].status === 200 && i2.rev === 1, posts);

  // offline
  await mock({ reset: true });
  const c3 = await newCard({ photos: [{ w: 700, h: 900, hue: 25, lastModified: 42 }] });
  await mock({ mode: 'down' });
  const t0 = Date.now();
  const off = await errOf(() => pub(c3));
  const waited = Date.now() - t0;
  const kept = await c3.store.loadPublishInfo(c3.id);
  t('no connection → ApiError status 0, code offline, "No internet right now …"', off && off.status === 0 && off.code === 'offline' && off.message === MSG.offline, off);
  t('… after 3 tries (1 s + 3 s of waiting)', waited >= 3900 && waited < 9000, waited);
  t('… the new key was kept (pending, no slug yet)', kept && kept.pending === true && /^[A-Za-z0-9_-]{43}$/.test(kept.editKey) && !kept.slug, kept);
  await mock({ mode: 'server' });
  const i3 = await pub(c3);
  t('back online → published with that same key', i3.editKey === kept.editKey && i3.rev === 1);

  // 413 / 429 / 507: not retried, friendly messages
  await mock({ reset: true });
  const c4 = await newCard({ photos: [{ w: 700, h: 900, hue: 35, lastModified: 43 }] });
  const tries = async (status, extra = {}) => {
    await mock({ clearLog: true, failNext: { path: '/api/cards/*/files/**', status, ...extra } });
    const e = await errOf(() => pub(c4));
    const n = filePuts((await mockState()).log).length;
    return { e, n };
  };
  const x413 = await tries(413);
  t('413 → "This file is too big for the server." (no retry)', x413.e.status === 413 && x413.e.code === 'too_large' && x413.e.message === MSG.tooLarge && x413.n === 1, x413);
  const x429 = await tries(429, { retryAfter: 600 });
  t('429 → "Too many tries — please wait 10 minutes and try again." (retryAfter 600, no retry)', x429.e.status === 429 && x429.e.code === 'rate_limited' &&
    x429.e.message === 'Too many tries — please wait 10 minutes and try again.' && x429.e.retryAfter === 600 && x429.n === 1, x429);
  const x429b = await tries(429, { retryAfter: 45 });
  t('429 with 45 s → "please wait 1 minute"', x429b.e.message === 'Too many tries — please wait 1 minute and try again.', x429b.e);
  const x507 = await tries(507);
  t('507 → "The card service is full right now. Please try again later." (no retry)', x507.e.status === 507 && x507.e.code === 'full' && x507.e.message === MSG.full && x507.n === 1, x507);
  const ok4 = await pub(c4);
  t('… and the same card publishes once the server is fine again', ok4.rev === 1);

  // consent and validation happen before anything is sent
  await mock({ reset: true });
  const c5 = await newCard({ photos: [{ w: 700, h: 900, hue: 45, lastModified: 44 }] });
  const noConsent = await errOf(() => pub(c5, { consent: false }));
  ms = await mockState();
  t('first publish without consent → ApiError 400 consent; nothing sent, no key made', noConsent && noConsent.status === 400 && noConsent.code === 'consent' &&
    noConsent.message === MSG.consent && ms.log.length === 0 && (await c5.store.loadPublishInfo(c5.id)) === null, noConsent);
  const st0 = DEV.state.newState(REG);
  const id0 = await c5.store.createCard(st0);
  const bad = await errOf(() => DEV.api.publishCard({ store: c5.store, cardId: id0, state: st0, media: c5.store.media(id0), registry: REG, consent: true }));
  const expectMsg = DEV.state.validateConfig(DEV.state.toEngineConfig(st0, { registry: REG, mode: 'site' }), { registry: REG }).errors[0].message;
  t('an incomplete card → ApiError 400 invalid with field and message; nothing sent', bad && bad.status === 400 && bad.code === 'invalid' && bad.field === 'couple.first.name' &&
    bad.message === expectMsg && (await mockState()).log.length === 0, bad);

  // the phone cannot keep the key → nothing is sent
  const c6 = await newCard({ photos: [{ w: 700, h: 900, hue: 55, lastModified: 45 }] });
  const origSave = c6.store.savePublishInfo;
  c6.store.savePublishInfo = async () => false;
  const noRoom = await errOf(() => pub(c6));
  c6.store.savePublishInfo = origSave;
  t('the key cannot be saved on the phone → ApiError (storage); no request was made', noRoom && noRoom.status === 0 && noRoom.code === 'storage' && /private key/.test(noRoom.message) &&
    (await mockState()).log.length === 0, noRoom);

  // an invitation code
  await mock({ reset: true, needsCode: true, publishCode: 'Shubh-2026' });
  const c7 = await newCard({ photos: [{ w: 700, h: 900, hue: 65, lastModified: 46 }] });
  const needCode = await errOf(() => pub(c7));
  const wrongCode = await errOf(() => pub(c7, { publishCode: 'wrong' }));
  const postsBefore = (await mockState()).log.filter((x) => x.method === 'POST').length;
  const oddCode = await errOf(() => pub(c7, { publishCode: 'शुभ' }));
  const postsAfter = (await mockState()).log.filter((x) => x.method === 'POST').length;
  const withCode = await pub(c7, { publishCode: '  Shubh-2026 ' });
  t('needs a code → 403 code_required, then code_wrong; a non-ASCII code is refused without a request', needCode && needCode.code === 'code_required' && needCode.status === 403 &&
    /invitation code/.test(needCode.message) && wrongCode.code === 'code_wrong' && oddCode.code === 'code_wrong' && postsAfter === postsBefore, [needCode, wrongCode, oddCode]);
  t('… the right code (spaces trimmed) publishes', withCode.rev === 1);

  // a never-committed card removed by the server (48 h) → made again with the same key
  await mock({ reset: true });
  const c8 = await newCard({ photos: [{ w: 700, h: 900, hue: 75, lastModified: 47 }] });
  await mock({ failNext: { path: '/api/cards/*/files/**', status: 503, times: 3 } });
  await errOf(() => pub(c8));
  const p8 = await c8.store.loadPublishInfo(c8.id);
  await mock({ removeCard: p8.slug });
  const i8 = await pub(c8);
  t('a pending card the server removed is created again (same key, new slug)', i8.rev === 1 && i8.editKey === p8.editKey && i8.slug !== p8.slug, [p8.slug, i8.slug]);

  // rotate the key
  const beforeRot = await c8.store.loadPublishInfo(c8.id);
  const rot = await api.rotateKey({ store: c8.store, cardId: c8.id });
  const oldKeyErr = await errOf(() => api.checkLatest({ slug: rot.slug, editKey: beforeRot.editKey }));
  const latest = await api.checkLatest({ slug: rot.slug, editKey: rot.editKey });
  t('rotateKey → a new key and private link; saved without nextKey', rot.editKey !== beforeRot.editKey && rot.editUrl === location.origin + '/?edit=' + rot.slug + '#key=' + rot.editKey &&
    eq(await c8.store.loadPublishInfo(c8.id), rot) && !('nextKey' in rot), rot);
  t('… the old key stops working (404), the new one works (checkLatest → {rev, updatedAt})', oldKeyErr && oldKeyErr.status === 404 && oldKeyErr.code === 'not_found' &&
    oldKeyErr.message === MSG.notFound && latest.rev === 1 && typeof latest.updatedAt === 'string', [oldKeyErr, latest]);
  await mock({ dropResponseNext: { path: '/api/cards/*/key', method: 'POST' } });
  const rot2 = await api.rotateKey({ store: c8.store, cardId: c8.id });
  t('a key change whose answer was lost is sorted out: the new key works and is saved', rot2.editKey !== rot.editKey && (await api.checkLatest({ slug: rot2.slug, editKey: rot2.editKey })).rev === 1 &&
    (await c8.store.loadPublishInfo(c8.id)).editKey === rot2.editKey && !('nextKey' in (await c8.store.loadPublishInfo(c8.id))));
  await mock({ clearLog: true, dropResponseNext: { path: '/api/cards/*/key', method: 'POST', silent: true } });
  const rot3 = await api.rotateKey({ store: c8.store, cardId: c8.id });
  const keyPosts = (await mockState()).log.filter((x) => x.path.endsWith('/key'));
  t('a key change answered by a closed connection (the browser resends it; the copy gets 404) still ends with the new key',
    rot3.editKey !== rot2.editKey && (await api.checkLatest({ slug: rot3.slug, editKey: rot3.editKey })).rev === 1 &&
    (await c8.store.loadPublishInfo(c8.id)).editKey === rot3.editKey && keyPosts[0].dropped, keyPosts);
  c8.st.venue.name = 'After rotation';
  t('publishing after a key change uses the new key', (await pub(c8)).rev === 2);
  // a phone that still has an outdated key cannot remove the card: the card is still live → not_found, info kept
  const oldPhone = await DEV.store.openStore({ registry: REG });
  const oldId = await oldPhone.createCard(c8.st);
  await oldPhone.savePublishInfo(oldId, { ...beforeRot });
  const outdated = await errOf(() => api.deleteCard({ store: oldPhone, cardId: oldId }));
  t('deleteCard with an outdated key (the card is still live) → ApiError 404 not_found; the info is kept', outdated && outdated.status === 404 &&
    outdated.code === 'not_found' && (await oldPhone.loadPublishInfo(oldId)) !== null && (await fetch(rot3.url)).status === 200, outdated);
  await oldPhone.removeCard(oldId);
  await oldPhone.removePublishInfo(oldId);
  // a DELETE answered by a closed connection: the browser resends it, the copy gets 404, the public page is gone → done
  await mock({ clearLog: true, dropResponseNext: { path: '/api/cards/*', method: 'DELETE', silent: true } });
  const delSilent = await errOf(() => api.deleteCard({ store: c8.store, cardId: c8.id }));
  const dels = (await mockState()).log.filter((x) => x.method === 'DELETE');
  t('a DELETE answered by a closed connection is recognised as done (the public page is gone)', delSilent === null &&
    (await c8.store.loadPublishInfo(c8.id)) === null && dels[0].dropped && (await fetch(rot3.url)).status === 404, { delSilent, dels });
  const noLink = await errOf(() => api.rotateKey({ store: c8.store, cardId: c5.id }));
  t('rotateKey / deleteCard without a link: friendly not_found / nothing to do', noLink && noLink.code === 'not_found' && (await api.deleteCard({ store: c8.store, cardId: c5.id })) === undefined);
  return t.out;
}

async function phoneAPublish() {
  await mock({ reset: true });
  await deleteDb();
  const c = await newCard({ photos: [{ w: 1200, h: 1600, hue: 10, lastModified: 51 }, { w: 1600, h: 1200, hue: 120, lastModified: 52 }, { w: 1000, h: 1000, hue: 220, lastModified: 53 }], song: true });
  const info = await pub(c);
  const shas = {};
  for (const k of c.m.keys()) shas[k] = await sha(await c.m.get(k));
  window.A = c;
  return { slug: info.slug, editKey: info.editKey, shas, ids: c.ids, mid: c.st.music.id };
}

async function phoneBOpen({ slug, editKey, shas, ids, mid }) {
  const t = T();
  const { api, state: S } = DEV;
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  await mock({ clearLog: true });
  const prog = [];
  const r = await api.openPublishedCard({ store, slug, editKey, registry: REG, onProgress: (f) => prog.push(f) });
  const loaded = await store.loadCard(r.cardId);
  const st = loaded.state;
  const m = loaded.media;
  t('openPublishedCard → a new local card, nothing dropped', /^c[0-9a-z]{12}$/.test(r.cardId) && eq(r.dropped, { photos: 0, music: false }), r);
  t('its state is the published one', st.bride.name === 'Aditi' && eq(st.photos.map((p) => p.id), ids) && st.music && st.music.id === mid && st.venue.name === 'Chawla Greens');
  t('every photo\'s -800.jpg is on the phone (same bytes)', (await Promise.all(ids.map(async (id) => m.isLocal('photo:' + id + ':s') &&
    (await sha(await m.get('photo:' + id + ':s'))) === shas['photo:' + id + ':s']))).every(Boolean));
  const tdims = await Promise.all(ids.map(async (id) => dims(await m.get('photo:' + id + ':t'))));
  t('thumbnails were made from them (ensureThumbs)', ids.every((id) => m.isLocal('photo:' + id + ':t')) && tdims.every((d) => Math.max(d[0], d[1]) === 240), tdims);
  t('-1600.jpg and the song are remote entries with the published addresses', ids.every((id) => m.has('photo:' + id + ':l') && !m.isLocal('photo:' + id + ':l') &&
    m.url('photo:' + id + ':l') === location.origin + '/c/' + slug + '/photos/' + id + '-1600.jpg') && m.has('music:' + mid) && !m.isLocal('music:' + mid) &&
    m.url('music:' + mid) === location.origin + '/c/' + slug + '/music/' + mid + '.mp3');
  let log = (await mockState()).log;
  const downloads = log.filter((x) => x.path.startsWith('/c/')).map((x) => x.path);
  t('only the -800.jpg files were downloaded', downloads.length === ids.length && downloads.every((p) => /-800\.jpg$/.test(p)), downloads);
  const info = await store.loadPublishInfo(r.cardId);
  t('publish info saved (slug, key, rev, private link) with the hash of this state — no "changes" banner', info.slug === slug && info.editKey === editKey && info.rev === 1 &&
    info.editUrl === location.origin + '/?edit=' + slug + '#key=' + editKey && info.hash === S.configHash(S.toEngineConfig(st, { registry: REG, mode: 'site' })) && info.og === st.cover[0], info);
  t('progress went up to 1', prog.length > 3 && prog[prog.length - 1] === 1 && prog.every((f, i) => i === 0 || f >= prog[i - 1]));
  await mock({ clearLog: true });
  const big = await m.get('photo:' + ids[0] + ':l');
  const big2 = await m.get('photo:' + ids[0] + ':l');
  log = (await mockState()).log;
  t('get() of a remote -1600.jpg downloads it once, checks it and keeps it on the phone', big instanceof Blob && big.type === 'image/jpeg' && big2 === big &&
    (await sha(big)) === shas['photo:' + ids[0] + ':l'] && m.isLocal('photo:' + ids[0] + ':l') && log.filter((x) => x.path.startsWith('/c/')).length === 1, log);
  const again = await api.openPublishedCard({ store, slug, editKey, registry: REG });
  t('opening the same link again reuses this phone\'s card', again.cardId === r.cardId && (await store.listCards()).length === 1);
  const reread = await (await DEV.store.openStore({ registry: REG })).loadCard(r.cardId);
  t('remote entries are kept in IndexedDB: after a reload nothing is dropped and they are still remote', reread && eq(reread.dropped, { photos: 0, music: false }) &&
    reread.state.photos.length === ids.length && ids.slice(1).every((id) => reread.media.has('photo:' + id + ':l') && !reread.media.isLocal('photo:' + id + ':l')) &&
    reread.media.has('music:' + mid) && !reread.media.isLocal('music:' + mid), reread && reread.media.keys());
  const noReg = await errOf(() => api.publishCard({ store, cardId: r.cardId, state: st, media: m, consent: true }));
  const noReg2 = await errOf(() => api.openPublishedCard({ store, slug, editKey }));
  t('publishCard / openPublishedCard without the template registry → TypeError (never a silent design change)', noReg && noReg.name === 'TypeError' &&
    noReg2 && noReg2.name === 'TypeError', [noReg, noReg2]);
  const noMedia = await errOf(() => api.publishCard({ store, cardId: r.cardId, state: st, registry: REG, consent: true }));
  const badId = await errOf(() => api.publishCard({ store, cardId: 'nope', state: st, media: m, registry: REG, consent: true }));
  t('publishCard without media or with a malformed card id → TypeError', noMedia && noMedia.name === 'TypeError' && badId && badId.name === 'TypeError', [noMedia, badId]);

  // phone B edits and saves
  st.venue.name = 'Hotel B';
  await mock({ clearLog: true });
  const saved = await api.publishCard({ store, cardId: r.cardId, state: st, media: m, registry: REG });
  t('phone B saves an edit: no uploads needed (rev 2)', saved.rev === 2 && filePuts((await mockState()).log).length === 0);
  window.B = { store, id: r.cardId, st, m };
  return t.out;
}

async function phoneAConflict() {
  const t = T();
  const api = DEV.api;
  const c = window.A;
  c.st.venue.name = 'Hotel A';
  const e = await errOf(() => pub(c));
  t('phone A saves an older version → ApiError 409 changed with rev and updatedAt (nothing uploaded)', e && e.status === 409 && e.code === 'changed' && e.rev === 2 &&
    typeof e.updatedAt === 'string' && !isNaN(Date.parse(e.updatedAt)), e);
  const forced = await pub(c, { force: true });
  t('"Replace it with mine" (force) → rev 3', forced.rev === 3);
  const info = await c.store.loadPublishInfo(c.id);
  const latest = await api.checkLatest({ slug: info.slug, editKey: info.editKey });
  t('checkLatest → {rev 3, updatedAt}', latest.rev === 3 && typeof latest.updatedAt === 'string' && eq(Object.keys(latest), ['rev', 'updatedAt']), latest);
  return t.out;
}

async function phoneBLatestAndDelete() {
  const t = T();
  const api = DEV.api;
  const { store, id } = window.B;
  const info = await store.loadPublishInfo(id);
  const latest = await api.checkLatest({ slug: info.slug, editKey: info.editKey });
  t('phone B sees that a newer version exists', latest.rev === 3 && info.rev === 2);
  await mock({ clearLog: true });
  const r = await api.openPublishedCard({ store, slug: info.slug, editKey: info.editKey, registry: REG });
  const loaded = await store.loadCard(r.cardId);
  const log = (await mockState()).log;
  t('"Load the latest version": the same local card, the new state, unchanged photos not downloaded again', r.cardId === id && loaded.state.venue.name === 'Hotel A' &&
    log.filter((x) => x.path.startsWith('/c/')).length === 0 && (await store.loadPublishInfo(id)).rev === 3, log);

  await mock({ clearLog: true });
  const remoteBefore = loaded.media.keys().filter((k) => !loaded.media.isLocal(k));
  await api.deleteCard({ store, cardId: id });
  const ms = await mockState();
  const fetched = ms.log.filter((x) => x.path.startsWith('/c/')).length;
  t('deleteCard: the remote files are downloaded first, then DELETE; the card is gone from the server', remoteBefore.length === 3 && fetched === 3 && ms.cards.length === 0 &&
    ms.log.some((x) => x.method === 'DELETE' && x.status === 204), { remoteBefore, log: ms.log.map((x) => x.method + ' ' + x.path) });
  const after = await store.loadCard(id);
  t('… the card stays complete on this phone, its publish info is forgotten', after && after.media.keys().every((k) => after.media.isLocal(k)) && eq(after.dropped, { photos: 0, music: false }) &&
    (await store.loadPublishInfo(id)) === null && !(await store.listCards())[0].published);
  const built = await DEV.site.buildSite(after.state, after.media, { registry: REG });
  t('… and a backup copy can still be made from it (all photos and the song)', built.entries.filter((e) => /website\/photos\//.test(e.name)).length === after.state.photos.length * 2 &&
    built.entries.some((e) => /website\/music\/m[0-9]+\.mp3$/.test(e.name)));
  return t.out;
}

async function phoneAAfterDelete() {
  const t = T();
  const c = window.A;
  const slug = (await c.store.loadPublishInfo(c.id)).slug;
  await mock({ clearLog: true });
  const e = await errOf(() => DEV.api.deleteCard({ store: c.store, cardId: c.id }));
  const raw = (await mockState()).log;
  const log = raw.map((x) => x.method + ' ' + x.path.split('/').slice(0, 3).join('/') + ' ' + x.status);
  t('removing it on the other phone afterwards: 404, the public page is gone too → done, the info is forgotten', e === null &&
    (await c.store.loadPublishInfo(c.id)) === null && log.includes('DELETE /api/cards 404') && log.some((l) => /^HEAD \/c\/[a-z0-9-]+ 404$/.test(l)), { e, log });
  t('… the check asks for the card\'s template.css (served on the builder\'s own address in every deployment)', raw.filter((x) => x.path.startsWith('/c/')).map((x) => x.method + ' ' + x.path + ' ' + x.status).join() ===
    'HEAD /c/' + slug + '/template.css 404' && raw.every((x) => x.host === location.host), raw);
  const pending = await DEV.store.openStore({ registry: REG });
  const id = await pending.createCard(sampleState());
  await pending.savePublishInfo(id, { editKey: 'k'.repeat(43), pending: true });
  t('deleteCard of a card that never got a slug just forgets the info', (await DEV.api.deleteCard({ store: pending, cardId: id })) === undefined && (await pending.loadPublishInfo(id)) === null);
  return t.out;
}

/* "Replace it with mine" when both phones made the same new photo and song ids (ids are counted per phone and
   both continue from the published `seq`). A live file never changes on the server, so the forcing phone gives
   its colliding photo and song fresh ids before anything is sent: the online card stays as it is until the commit
   (also when the force is interrupted), and names are never reused (guests' browsers keep photos for a day). */

async function collideP1() {
  await mock({ reset: true });
  await deleteDb();
  const c = await newCard({ photos: [{ w: 1200, h: 1600, hue: 10, lastModified: 61 }, { w: 1600, h: 1200, hue: 40, lastModified: 62 }], song: true });
  const info = await pub(c);
  window.P = c;
  return { slug: info.slug, editKey: info.editKey, seq: c.st.seq, hero: c.st.cover[0] };
}

async function collideQ({ slug, editKey, seq, hero }) {
  const t = T();
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  const r = await DEV.api.openPublishedCard({ store, slug, editKey, registry: REG });
  const { state: st, media: m } = await store.loadCard(r.cardId);
  t('(setup) phone Q continues from the published id counter', st.seq === seq, [st.seq, seq]);
  const [pid] = await addPhotos(st, m, [{ w: 1000, h: 1500, hue: 200, lastModified: 71 }]);
  const mid = await addSong(st, m, 14);
  st.cover = [pid, ...st.cover.filter((id) => id !== pid)];        // Q's new photo opens the card (and makes og.jpg)
  st.venue.name = 'Hotel Q';
  const info = await DEV.api.publishCard({ store, cardId: r.cardId, state: st, media: m, registry: REG });
  const card = (await mockState()).cards[0];
  t('phone Q publishes its new photo ' + pid + ' and song ' + mid + ' (rev 2)', info.rev === 2 && !info.renamed &&
    card.files['photos/' + pid + '-800.jpg'].sha256 === (await sha(await m.get('photo:' + pid + ':s'))) &&
    card.files['music/' + mid + '.mp3'].sha256 === (await sha(await m.get('music:' + mid))), info);
  const rgb = await middleRgb(await (await fetch('/c/' + slug + '/og.jpg')).blob());
  t('(setup) og.jpg is now made from Q\'s photo (blue)', rgb[2] > rgb[0] + 40, rgb);
  window.Q = { store, id: r.cardId, st, m };
  return { out: t.out, slug, pid, mid, hero };
}

async function collideP2({ slug, pid, mid, hero }) {
  const t = T();
  const c = window.P;
  const [mine] = await addPhotos(c.st, c.m, [{ w: 1000, h: 1500, hue: 300, lastModified: 81 }]);
  const song = await addSong(c.st, c.m, 16);
  c.st.venue.name = 'Hotel P';
  t('(setup) phone P made the same new ids for a different photo and song', mine === pid && song === mid && c.st.cover[0] === hero, [mine, song, c.st.cover]);
  const myBytes = { s: await sha(await c.m.get('photo:' + pid + ':s')), l: await sha(await c.m.get('photo:' + pid + ':l')), song: await sha(await c.m.get('music:' + mid)) };
  await mock({ clearLog: true });
  const e = await errOf(() => pub(c));
  let ms = await mockState();
  t('saving without force → 409 changed, nothing uploaded, nothing renamed', e && e.status === 409 && e.code === 'changed' && filePuts(ms.log).length === 0 &&
    c.st.photos.some((p) => p.id === pid), { e, log: ms.log });

  // "Replace it with mine", but every try of the commit breaks off (4G drops, the app is switched away)
  const before = await liveCard();
  await mock({ clearLog: true, failNext: COMMIT_STOPS(slug) });
  const stopped = await errOf(() => pub(c, { force: true }));
  ms = await mockState();
  const after = await liveCard();
  const newPid = c.st.photos[c.st.photos.length - 1].id;
  const newMid = c.st.music.id;
  t('an interrupted "Replace it with mine" → ApiError offline, which says what was renamed', stopped && stopped.status === 0 && stopped.code === 'offline' &&
    eq(stopped.renamed, { [pid]: newPid, [mid]: newMid }), stopped);
  t('… the online card is exactly as it was: same version, same config, the same bytes in every file it uses, the same og.jpg',
    after.rev === 2 && after.config === before.config && eq(after.files, before.files), { before: before.files, after: after.files });
  t('… because P\'s colliding photo and song got fresh ids first (' + pid + ' → ' + newPid + ', ' + mid + ' → ' + newMid + ') and went up under those',
    newPid !== pid && newMid !== mid && !JSON.stringify(c.st).includes('"' + pid + '"') && !JSON.stringify(c.st).includes('"' + mid + '"') &&
    eq(filePuts(ms.log).sort(), ['music/' + newMid + '.mp3', 'og.jpg', 'photos/' + newPid + '-1600.jpg', 'photos/' + newPid + '-800.jpg']) &&
    c.st.cover[0] === hero && ms.cards[0].waitingOg.length === 1, { ids: [newPid, newMid], puts: filePuts(ms.log), cover: c.st.cover });
  const oldKept = c.m.isLocal('photo:' + pid + ':s') && c.m.isLocal('photo:' + pid + ':l') && c.m.isLocal('music:' + mid);
  const saved = await c.store.loadCard(c.id);
  t('… the new ids are saved on the phone (media copied to the new keys; the old ones stay until the card is opened again, then go; ' +
    'nothing dropped)', oldKept && saved.state.photos.some((p) => p.id === newPid) &&
    saved.state.music.id === newMid && eq(saved.dropped, { photos: 0, music: false }) && saved.media.isLocal('photo:' + newPid + ':l') &&
    !saved.media.has('photo:' + pid + ':s') && !saved.media.has('music:' + mid) && (await sha(await saved.media.get('photo:' + newPid + ':l'))) === myBytes.l &&
    saved.state.seq > Math.max(+newPid.slice(1), +newMid.slice(1)), { keys: saved.media.keys(), seq: saved.state.seq });
  t('… P\'s next normal save is still refused (409 changed): the online card stays Q\'s until P replaces it', (await errOf(() => pub(c))).code === 'changed');

  // trying again: the photo and song that already went up are not sent again (the commit names their hashes)
  await mock({ clearLog: true });
  const info = await pub(c, { force: true });
  ms = await mockState();
  const card = ms.cards[0];
  t('"Replace it with mine" again → rev 3; only og.jpg is sent again (the photo and song are known to be there)', info.rev === 3 &&
    eq(filePuts(ms.log), ['og.jpg']) && eq(info.renamed, undefined), { rev: info.rev, puts: filePuts(ms.log), renamed: info.renamed });
  t('… the card shows P\'s photo and song under the fresh ids; Q\'s ' + pid + ' and ' + mid + ' are gone from the server',
    card.files['photos/' + newPid + '-800.jpg'].sha256 === myBytes.s && card.files['photos/' + newPid + '-1600.jpg'].sha256 === myBytes.l &&
    card.files['music/' + newMid + '.mp3'].sha256 === myBytes.song && !card.files['photos/' + pid + '-800.jpg'] && !card.files['music/' + mid + '.mp3'] &&
    card.config.heroPhotos[0] === hero && newPid in card.config.photos && !(pid in card.config.photos) && card.config.music === 'music/' + newMid + '.mp3' &&
    card.state.venue.name === 'Hotel P', { files: Object.keys(card.files), hero: card.config.heroPhotos, photos: Object.keys(card.config.photos) });
  const served = await Promise.all(['-800.jpg', '-1600.jpg'].map(async (v) => sha(await (await fetch('/c/' + slug + '/photos/' + newPid + v)).blob())));
  const oldName = await fetch('/c/' + slug + '/photos/' + pid + '-800.jpg');
  t('… guests get P\'s photo at its new address; the old address answers 404 (never other bytes)', served[0] === myBytes.s && served[1] === myBytes.l &&
    oldName.status === 404, [served, oldName.status]);
  const rgb = await middleRgb(await (await fetch('/c/' + slug + '/og.jpg')).blob());
  t('… og.jpg is made from P\'s own cover photo (red, not Q\'s blue)', rgb[0] > rgb[2] + 40 && card.waitingOg.length === 0, rgb);
  t('… the upload record is cleared once the version is online', !('sent' in (await c.store.loadPublishInfo(c.id))));

  // the first, successful try: the result names what was renamed (UI-2 can say so)
  const d = await newCard({ photos: [{ w: 900, h: 1200, hue: 0, lastModified: 83 }] });
  const dInfo = await pub(d);
  const remoteSeq = d.st.seq;
  const other = await DEV.store.openStore({ registry: REG });
  const oid = await other.createCard(JSON.parse(JSON.stringify(d.st)));
  await other.savePublishInfo(oid, { ...dInfo });
  const om = other.media(oid);
  for (const k of d.m.keys()) await om.set(k, await d.m.get(k));
  const ost = (await other.loadCard(oid)).state;
  const [x] = await addPhotos(d.st, d.m, [{ w: 1000, h: 1500, hue: 120, lastModified: 84 }]);
  await pub(d);                                                       // "phone D" saves p<x>
  const [y] = await addPhotos(ost, om, [{ w: 1500, h: 1000, hue: 250, lastModified: 85 }]);
  const res = await DEV.api.publishCard({ store: other, cardId: oid, state: ost, media: om, registry: REG, force: true });
  t('a successful "Replace it with mine" returns renamed {old: new} and changes the state it was given, in place (new id = the online seq)',
    x === y && res.rev === 3 && res.renamed && Object.keys(res.renamed).length === 1 && res.renamed[y] === ost.photos[ost.photos.length - 1].id &&
    res.renamed[y] === 'p' + (remoteSeq + 1) && ost.seq === remoteSeq + 2, { x, y, renamed: res.renamed, ids: ost.photos.map((p) => p.id), seq: ost.seq });
  window.P.info = info;
  return t.out;
}

async function collideQLatest({ pid, mid }) {
  const t = T();
  const { store, id, m } = window.Q;
  const e = await errOf(() => DEV.api.publishCard({ store, cardId: id, state: window.Q.st, media: m, registry: REG }));
  t('phone Q is told the card changed (409)', e && e.code === 'changed' && e.rev === 3, e);
  const info = await store.loadPublishInfo(id);
  await mock({ clearLog: true });
  await DEV.api.openPublishedCard({ store, slug: info.slug, editKey: info.editKey, registry: REG });
  const { state: st, media } = await store.loadCard(id);
  const card = (await mockState()).cards.find((c) => c.slug === info.slug);
  const fresh = st.photos[st.photos.length - 1].id;
  const small = await media.get('photo:' + fresh + ':s');
  const large = await media.get('photo:' + fresh + ':l');
  const song = await media.get('music:' + st.music.id);
  t('"Load the latest version" on Q: P\'s photo and song (under their new ids) with P\'s bytes; Q\'s own ' + pid + ' and ' + mid + ' are gone',
    fresh !== pid && st.music.id !== mid && (await sha(small)) === card.files['photos/' + fresh + '-800.jpg'].sha256 &&
    (await sha(large)) === card.files['photos/' + fresh + '-1600.jpg'].sha256 && (await sha(song)) === card.files['music/' + st.music.id + '.mp3'].sha256 &&
    !media.has('photo:' + pid + ':s') && !media.has('music:' + mid) && st.venue.name === 'Hotel P', { keys: media.keys() });
  return t.out;
}

/* Another phone's unfinished upload under the same id (its save stopped after the uploads): the stored file is
   not this phone's, so it is sent again — the card must never show the other phone's picture. */

async function unfinishedP1() {
  await mock({ reset: true });
  await deleteDb();
  const c = await newCard({ photos: [{ w: 1200, h: 1600, hue: 10, lastModified: 161 }] });
  const info = await pub(c);
  window.U = c;
  return { slug: info.slug, editKey: info.editKey };
}

async function unfinishedQ({ slug, editKey }) {
  const t = T();
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  const r = await DEV.api.openPublishedCard({ store, slug, editKey, registry: REG });
  const { state: st, media: m } = await store.loadCard(r.cardId);
  const [qid] = await addPhotos(st, m, [{ w: 1000, h: 1500, hue: 200, lastModified: 171 }]);
  await mock({ clearLog: true, failNext: COMMIT_STOPS(slug) });
  const e = await errOf(() => DEV.api.publishCard({ store, cardId: r.cardId, state: st, media: m, registry: REG }));
  const card = (await mockState()).cards[0];
  const qsha = await sha(await m.get('photo:' + qid + ':s'));
  t('phone Q\'s save stops after its uploads: ' + qid + ' is stored (Q\'s bytes) but not on the card', e && e.code === 'offline' &&
    card.files['photos/' + qid + '-800.jpg'].sha256 === qsha && !(qid in card.config.photos), { e, files: Object.keys(card.files) });
  const sent = (await store.loadPublishInfo(r.cardId)).sent || {};
  t('… phone Q noted what it sent (publish info `sent`: name → sha256)', sent['photos/' + qid + '-800.jpg'] === qsha && /^[0-9a-f]{64}$/.test(sent['photos/' + qid + '-1600.jpg'] || ''), sent);
  window.UQ = { store, id: r.cardId, st, m };
  return { out: t.out, slug, qid, qsha };
}

async function unfinishedP2({ slug, qid, qsha }) {
  const t = T();
  const c = window.U;
  const [pid] = await addPhotos(c.st, c.m, [{ w: 1600, h: 1000, hue: 0, lastModified: 172 }]);
  t('(setup) phone P made the same id for its own photo', pid === qid, [pid, qid]);
  await mock({ clearLog: true });
  const info = await pub(c);
  const ms = await mockState();
  const mine = { s: await sha(await c.m.get('photo:' + pid + ':s')), l: await sha(await c.m.get('photo:' + pid + ':l')) };
  const files = ms.cards[0].files;
  t('P saves normally (rev 2): the stored ' + pid + ' is not P\'s upload, so it is sent again and the card shows P\'s photo', info.rev === 2 &&
    files['photos/' + pid + '-800.jpg'].sha256 === mine.s && files['photos/' + pid + '-1600.jpg'].sha256 === mine.l && mine.s !== qsha &&
    filePuts(ms.log).includes('photos/' + pid + '-800.jpg') && filePuts(ms.log).includes('photos/' + pid + '-1600.jpg'), { puts: filePuts(ms.log) });
  const served = await sha(await (await fetch('/c/' + slug + '/photos/' + pid + '-800.jpg')).blob());
  t('… guests get P\'s photo', served === mine.s);
  return t.out;
}

// both phones' saves stop half-way, with the same new id; the phone that tries again first wins, with its own bytes
async function doubleQ1() {
  const t = T();
  const { store, id } = window.UQ;
  const r = await DEV.api.openPublishedCard({ store, slug: (await store.loadPublishInfo(id)).slug, editKey: (await store.loadPublishInfo(id)).editKey, registry: REG });
  const loaded = await store.loadCard(r.cardId);
  Object.assign(window.UQ, { st: loaded.state, m: loaded.media });
  const [yid] = await addPhotos(loaded.state, loaded.media, [{ w: 1000, h: 1500, hue: 160, lastModified: 181 }]);
  const slug = (await store.loadPublishInfo(id)).slug;
  await mock({ clearLog: true, failNext: COMMIT_STOPS(slug) });
  const e = await errOf(() => DEV.api.publishCard({ store, cardId: id, state: loaded.state, media: loaded.media, registry: REG }));
  t('(setup) Q loads the latest, adds ' + yid + '; its save stops after the uploads', e && e.code === 'offline' && r.cardId === id, e);
  return { out: t.out, slug, yid, ysha: await sha(await loaded.media.get('photo:' + yid + ':s')) };
}

async function doubleP({ slug, yid, ysha }) {
  const t = T();
  const c = window.U;
  const [pid] = await addPhotos(c.st, c.m, [{ w: 1600, h: 1000, hue: 60, lastModified: 182 }]);
  t('(setup) phone P made the same id ' + pid + ' for another photo', pid === yid, [pid, yid]);
  await mock({ clearLog: true, failNext: COMMIT_STOPS(slug) });
  const e = await errOf(() => pub(c));
  const card = (await mockState()).cards[0];
  t('(setup) P\'s save also stops after its uploads, which replaced Q\'s stored ' + pid, e && e.code === 'offline' &&
    card.files['photos/' + pid + '-800.jpg'].sha256 !== ysha, e);
  return t.out;
}

async function doubleQ2({ slug, yid, ysha }) {
  const t = T();
  const { store, id, st, m } = window.UQ;
  await mock({ clearLog: true });
  const info = await DEV.api.publishCard({ store, cardId: id, state: st, media: m, registry: REG });
  const ms = await mockState();
  const files = ms.cards[0].files;
  const puts = filePuts(ms.log);
  t('Q tries again: the commit names the hashes Q noted → 409 missing for ' + yid + ' (P\'s bytes are stored there) → sent again → rev 3 with Q\'s photo',
    info.rev === 3 && files['photos/' + yid + '-800.jpg'].sha256 === ysha && ms.log.some((x) => x.method === 'PUT' && x.path === '/api/cards/' + slug && x.status === 409) &&
    puts.filter((n) => n === 'photos/' + yid + '-800.jpg').length === 1, { rev: info.rev, puts, log: ms.log.map((x) => x.method + ' ' + x.path + ' ' + x.status) });
  t('… guests get Q\'s photo', (await sha(await (await fetch('/c/' + slug + '/photos/' + yid + '-800.jpg')).blob())) === ysha);
  return t.out;
}

async function doubleP3({ slug, yid, ysha }) {
  const t = T();
  const c = window.U;
  const e = await errOf(() => pub(c));
  t('P tries again: 409 changed (Q\'s version went online first)', e && e.code === 'changed', e);
  const before = await liveCard();
  const info = await pub(c, { force: true });
  const card = (await mockState()).cards[0];
  const renamedTo = info.renamed && info.renamed[yid];
  t('P replaces it: its photo gets a fresh id (Q\'s ' + yid + ' was online), so no name ever shows two pictures', info.rev === 4 && renamedTo &&
    card.files['photos/' + renamedTo + '-800.jpg'].sha256 === (await sha(await c.m.get('photo:' + renamedTo + ':s'))) &&
    before.files['photos/' + yid + '-800.jpg'] === ysha && !card.files['photos/' + yid + '-800.jpg'], { renamed: info.renamed, files: Object.keys(card.files) });
  return t.out;
}

/* A separate card address (CARD_BASE_URL on the real server; knob cardBase here): the card's pages live on
   http://localhost:<port>, the builder stays on 127.0.0.1. The builder (CSP 'self') must get every file it needs
   from its own address, and the "is it gone?" check after a DELETE 404 must work there. */

async function splitA() {
  const t = T();
  await mock({ reset: true, cardBase: 'http://localhost:' + location.port });
  await deleteDb();
  const c = await newCard({ photos: [{ w: 1200, h: 1600, hue: 10, lastModified: 91 }, { w: 1600, h: 1200, hue: 120, lastModified: 92 }], song: true });
  const info = await pub(c);
  const cards = 'http://localhost:' + location.port;
  t('publish: the card\'s links are on the card address, the private link stays on the builder', info.url === cards + '/c/' + info.slug + '/' &&
    info.sendUrl === info.url + 'send.html' && info.editUrl === location.origin + '/?edit=' + info.slug + '#key=' + info.editKey && info.rev === 1, info);
  const shas = {};
  for (const k of c.m.keys()) shas[k] = await sha(await c.m.get(k));
  window.SA = c;
  return { out: t.out, slug: info.slug, editKey: info.editKey, ids: c.ids, mid: c.st.music.id, shas };
}

async function splitB({ slug, editKey, ids, mid, shas }) {
  const t = T();
  await deleteDb();
  const store = await DEV.store.openStore({ registry: REG });
  await mock({ clearLog: true });
  const r = await DEV.api.openPublishedCard({ store, slug, editKey, registry: REG });
  const { state: st, media: m } = await store.loadCard(r.cardId);
  const local = await Promise.all(ids.map(async (id) => m.isLocal('photo:' + id + ':s') && (await sha(await m.get('photo:' + id + ':s'))) === shas['photo:' + id + ':s']));
  t('opening the private link downloads every -800.jpg from the builder\'s own address', eq(r.dropped, { photos: 0, music: false }) && local.every(Boolean) &&
    st.photos.length === ids.length, { dropped: r.dropped, local });
  t('… the -1600.jpg and song entries point there too (same origin, as the CSP needs)', ids.every((id) => m.url('photo:' + id + ':l') === location.origin + '/c/' + slug + '/photos/' + id + '-1600.jpg') &&
    m.url('music:' + mid) === location.origin + '/c/' + slug + '/music/' + mid + '.mp3');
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
  t('the preview can show the published -1600.jpg and play the published song (img-src / media-src \'self\')', img.naturalWidth === 1600 && songOk && audio.duration > 9,
    [img.naturalWidth, songOk, audio.duration]);
  audio.removeAttribute('src');
  audio.load();
  const big = await m.get('photo:' + ids[0] + ':l');
  t('get() of a remote -1600.jpg downloads it from the builder address', big && (await sha(big)) === shas['photo:' + ids[0] + ':l'] && m.isLocal('photo:' + ids[0] + ':l'));
  const log = (await mockState()).log.filter((x) => x.path.startsWith('/c/'));
  t('every one of those requests was answered on the builder address (200/206, never a redirect)', log.length >= ids.length + 2 &&
    log.every((x) => x.host === location.host && (x.status === 200 || x.status === 206)), log.map((x) => x.host + ' ' + x.path + ' ' + x.status));
  await mock({ clearLog: true });
  await DEV.api.deleteCard({ store, cardId: r.cardId });
  t('phone B (current key) removes the card: DELETE 204, its link is forgotten', (await store.loadPublishInfo(r.cardId)) === null &&
    (await mockState()).cards.length === 0);
  return t.out;
}

async function splitAAfterDelete() {
  const t = T();
  const c = window.SA;
  const slug = (await c.store.loadPublishInfo(c.id)).slug;
  await mock({ clearLog: true });
  const e = await errOf(() => DEV.api.deleteCard({ store: c.store, cardId: c.id }));
  const log = (await mockState()).log.map((x) => x.method + ' ' + x.host + ' ' + x.path + ' ' + x.status);
  t('phone A removes it afterwards: DELETE 404, then HEAD c/<slug>/template.css on the builder address → 404 → done (no redirect, no CSP block)', e === null &&
    (await c.store.loadPublishInfo(c.id)) === null && eq(log, ['DELETE ' + location.host + ' /api/cards/' + slug + ' 404', 'HEAD ' + location.host + ' /c/' + slug + '/template.css 404']), { e, log });

  // switched off by the service while this phone's key is outdated → DELETE 404, template.css 410 → treated as gone
  const c2 = await newCard({ photos: [{ w: 900, h: 1200, hue: 30, lastModified: 93 }] });
  const first = await pub(c2);
  const rot = await DEV.api.rotateKey({ store: c2.store, cardId: c2.id });
  const oldPhone = await DEV.store.openStore({ registry: REG });
  const oldId = await oldPhone.createCard(c2.st);
  await oldPhone.savePublishInfo(oldId, { ...first });
  await mock({ disableCard: first.slug, clearLog: true });
  const e2 = await errOf(() => DEV.api.deleteCard({ store: oldPhone, cardId: oldId }));
  const log2 = (await mockState()).log.map((x) => x.method + ' ' + x.path.replace(first.slug, 'S') + ' ' + x.status);
  t('a card switched off by the service, removed with an outdated key: DELETE 404, template.css 410 → treated as gone', e2 === null &&
    (await oldPhone.loadPublishInfo(oldId)) === null && eq(log2, ['DELETE /api/cards/S 404', 'HEAD /c/S/template.css 410']), { e2, log2 });
  const latest = await errOf(() => DEV.api.checkLatest({ slug: rot.slug, editKey: rot.editKey }));
  await DEV.api.deleteCard({ store: c2.store, cardId: c2.id });
  t('… the holder of the current key gets 410 gone from the API but can still remove it (DELETE 204)', latest && latest.status === 410 && latest.code === 'gone' &&
    (await c2.store.loadPublishInfo(c2.id)) === null && (await mockState()).cards.length === 0, latest);
  await oldPhone.removeCard(oldId);

  // expired (knob expireCard: past its date, files already removed by the cleanup) → the same answers
  const c3 = await newCard({ photos: [{ w: 900, h: 1200, hue: 50, lastModified: 94 }] });
  const first3 = await pub(c3);
  await DEV.api.rotateKey({ store: c3.store, cardId: c3.id });
  const oldId3 = await oldPhone.createCard(c3.st);
  await oldPhone.savePublishInfo(oldId3, { ...first3 });
  await mock({ expireCard: first3.slug, clearLog: true });
  const page3 = await fetch('/c/' + first3.slug + '/photos/' + c3.ids[0] + '-800.jpg');
  const e3 = await errOf(() => DEV.api.deleteCard({ store: oldPhone, cardId: oldId3 }));
  const log3 = (await mockState()).log.map((x) => x.method + ' ' + x.path.replace(first3.slug, 'S') + ' ' + x.status);
  const key3 = (await c3.store.loadPublishInfo(c3.id)).editKey;
  const latest3 = await errOf(() => DEV.api.checkLatest({ slug: first3.slug, editKey: key3 }));
  await DEV.api.deleteCard({ store: c3.store, cardId: c3.id });
  t('an expired card: its photos answer 410; an outdated key\'s DELETE 404 + template.css 410 → gone; the current key gets 410, then DELETE 204',
    page3.status === 410 && e3 === null && eq(log3.slice(-2), ['DELETE /api/cards/S 404', 'HEAD /c/S/template.css 410']) && latest3 && latest3.code === 'gone' &&
    (await c3.store.loadPublishInfo(c3.id)) === null && (await mockState()).cards.length === 0, { page: page3.status, log3, latest3 });
  await oldPhone.removeCard(oldId3);
  await mock({ reset: true });
  return t.out;
}

async function openErrorsGroup() {
  const t = T();
  const api = DEV.api;
  const store = await DEV.store.openStore({ registry: REG });
  const k = 'Q'.repeat(43);
  const bad = await errOf(() => api.openPublishedCard({ store, slug: '../etc', editKey: k, registry: REG }));
  const short = await errOf(() => api.openPublishedCard({ store, slug: 'aditi-vikas-abcd2345', editKey: 'short', registry: REG }));
  const unknown = await errOf(() => api.openPublishedCard({ store, slug: 'aditi-vikas-abcd2345', editKey: k, registry: REG }));
  t('openPublishedCard: a broken link → 400 (no request); unknown card or wrong key → 404 not_found', bad.status === 400 && /private link/.test(bad.message) && short.status === 400 &&
    unknown.status === 404 && unknown.code === 'not_found', [bad, short, unknown]);
  const before = (await store.listCards()).length;
  await mock({ reset: true });
  const key = 'R'.repeat(43);
  const created = await (await fetch('/api/cards', { method: 'POST', headers: { 'X-WCM': '1', 'X-Edit-Key': key, 'Content-Type': 'application/json' }, body: '{"first":"A","second":"B"}' })).json();
  const pendingCard = await errOf(() => api.openPublishedCard({ store, slug: created.slug, editKey: key, registry: REG }));
  t('a card that was never published → friendly not_found, no local card made', pendingCard && pendingCard.code === 'not_found' && /not been published/.test(pendingCard.message) &&
    (await store.listCards()).length === before, pendingCard);
  const badLatest = await errOf(() => api.checkLatest({ slug: 'nope', editKey: 'x' }));
  t('checkLatest with a broken link → 400', badLatest && badLatest.status === 400);
  return t.out;
}

async function parseLinkGroup() {
  const t = T();
  const P = DEV.api.parseEditLink;
  const k = 'A'.repeat(20) + '_-' + 'b'.repeat(21);
  const ok = { slug: 'aditi-vikas-abcd2345', key: k };
  t('a plain private link', eq(P('https://cards.example/?edit=aditi-vikas-abcd2345#key=' + k), ok));
  const msg = 'Our invitation: https://cards.example/c/aditi-vikas-abcd2345/\nSend page: https://cards.example/c/aditi-vikas-abcd2345/send.html\n' +
    'PRIVATE — do not forward. Use it to change your card later.\nhttps://cards.example/?edit=Aditi-Vikas-abcd2345#key=' + k + '.';
  t('inside a forwarded WhatsApp message (other links first, capitalised slug, a full stop after it)', eq(P(msg), ok), P(msg));
  t('%23key / &key variants', eq(P('https://x.example/app/?edit=aditi-vikas-abcd2345%23key%3D' + k), ok) && eq(P('https://x.example/?edit=aditi-vikas-abcd2345&key=' + k), ok));
  t('incomplete or wrong links → null', [
    'https://cards.example/?edit=aditi-vikas-abcd2345#key=' + k.slice(1),
    'https://cards.example/?edit=aditi-vikas-abcd2345#key=' + k + 'X',
    'https://cards.example/?edit=-bad-#key=' + k,
    'https://cards.example/?edit=aditi-vikas-abcd2345',
    'https://cards.example/c/aditi-vikas-abcd2345/#key=' + k,
    '', null, undefined, 42, {},
  ].every((x) => P(x) === null));
  const t0 = performance.now();
  t('a huge paste is handled quickly', P('x'.repeat(1000000) + ' https://a.example/?edit=s1#key=' + k) === null && performance.now() - t0 < 500);
  return t.out;
}

// Node side, while the split-address card is live: what the builder address and the card address answer
async function splitNodeChecks(sa) {
  const out = [];
  const t = (name, ok, detail) => out.push([name, !!ok, ok ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail)]);
  const cards = 'http://localhost:' + (PORT + 1);
  const base = '/c/' + sa.slug;
  const elsewhere = [base + '/?to=Sharma%20Family', base + '/index.html', base + '/send.html?to=A', base, base + '/README.md', base + '/config.js',
    base + '/card.css', base + '/card.js', base + '/send.js', base + '/ornaments/mandala-ink.svg', base + '/og.jpg?v=1'];
  const pages = await Promise.all(elsewhere.map(async (p) => [p, await req('GET', MOCK + p)]));
  t('on the builder address the card\'s pages, config.js, scripts, og.jpg and unknown names answer 308 to the card address, query kept',
    pages.every(([p, r]) => r.status === 308 && r.headers.location === cards + p && r.headers['content-security-policy'] === CARD_CSP),
    pages.map(([p, r]) => [p, r.status, r.headers.location]));
  const names = ['template.css', 'photos/' + sa.ids[0] + '-800.jpg', 'photos/' + sa.ids[1] + '-1600.jpg', 'music/' + sa.mid + '.mp3'];
  const files = await Promise.all(names.map((n) => req('GET', MOCK + base + '/' + n)));
  const head = await req('HEAD', MOCK + base + '/template.css');
  t('… only what the builder loads itself is served there (200): the photos, the song and template.css (HEAD too)', files.every((r) => r.status === 200) &&
    head.status === 200, files.map((r, i) => names[i] + ' ' + r.status));
  const onCards = (p, method = 'GET') => req(method, MOCK + p, { headers: { Host: 'localhost:' + (PORT + 1) } });
  const page = await onCards(base + '/?to=Sharma%20Family');
  const others = await Promise.all(['/tests/core-device.html', '/builder/api.js', '/api/health', '/'].map((p) => onCards(p)));
  t('the card address shows the card and answers nothing outside /c/', page.status === 200 && /text\/html/.test(page.headers['content-type']) &&
    others.every((r) => r.status === 404), [page.status, others.map((r) => r.status)]);
  return out;
}

/* ------------------------------------------------------------------ runner */

const DELIBERATE = /^\/(card-maker\/)?(api|c)(\/|$)/;
function deliberate(url) {
  if (!url) return false;
  if (url.startsWith('blob:')) return true;
  try {
    return DELIBERATE.test(new URL(url).pathname);
  } catch (e) {
    return false;
  }
}

function watch(page, errors, label) {
  const where = () => '[' + label + ' / ' + currentGroup + '] ';
  page.on('pageerror', (e) => errors.push(where() + 'pageerror: ' + e.message));
  page.on('console', (m) => {
    if (m.type() !== 'error') return;
    const loc = m.location() || {};
    if (/^Failed to load resource/.test(m.text()) && deliberate(loc.url)) return;
    errors.push(where() + 'console: ' + m.text() + ' @ ' + (loc.url || ''));
  });
  page.on('response', (r) => { if (r.status() >= 400 && !deliberate(r.url())) errors.push(where() + 'http ' + r.status() + ' ' + r.url()); });
  page.on('requestfailed', (r) => {
    if (!deliberate(r.url())) errors.push(where() + 'request failed ' + r.url() + ' ' + ((r.failure() || {}).errorText || ''));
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
  return ctx;
}

async function openPage(ctx, base, errors, label) {
  const page = await ctx.newPage();
  watch(page, errors, label);
  await page.goto(base + PAGE, { waitUntil: 'load' });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-ready') === '1' && window.DEV && window.WCMGen, null, { timeout: 15000 });
  await page.evaluate(installHelpers, REGISTRY);
  return page;
}

async function freshPage(browser, base, errors, label) {
  const ctx = await newContext(browser);
  const page = await openPage(ctx, base, errors, label);
  return { ctx, page };
}

(async () => {
  const hash = pageCspHashOk();
  check('core-device.html: the CSP hash matches its inline module script', hash.ok, "expected 'sha256-" + hash.hash + "'");
  const srv = await serve(ROOT, PORT);
  const mock = await startMockApi({ port: PORT + 1 });
  const nested = await serve(REPO, PORT + 2);
  const browser = await chromium.launch();
  const errors = [];
  let mpInfo = null;
  try {
    await group('mock protocol (Node)', mockProtocolGroup);

    let { ctx, page } = await freshPage(browser, STATIC, errors, 'static host');
    await group('store', () => page.evaluate(storeBasicsGroup));
    await group('store reload', async () => {
      const setup = await page.evaluate(storeReloadSetup);
      await page.reload({ waitUntil: 'load' });
      await page.waitForFunction(() => window.DEV && window.WCMGen, null, { timeout: 15000 });
      await page.evaluate(installHelpers, REGISTRY);
      return page.evaluate(storeReloadCheck, setup);
    });
    await group('store reconcile', () => page.evaluate(reconcileGroup));
    await group('store quota (simulated)', () => page.evaluate(quotaSimulatedGroup));
    await group('store reopen', () => page.evaluate(reopenGroup));
    await group('static host', () => page.evaluate(staticServerGroup));
    await ctx.close();

    // Chrome applies a quota override only to IndexedDB opened after it: a fresh context, override first
    ({ ctx, page } = await freshPage(browser, STATIC, errors, 'real quota'));
    await group('store quota (real)', async () => {
      const cdp = await ctx.newCDPSession(page);
      await cdp.send('Storage.overrideQuotaForOrigin', { origin: STATIC, quotaSize: 400 * 1024 });
      try {
        await page.evaluate(quotaRealSetup);
        return await page.evaluate(quotaRealCheck);
      } finally {
        await cdp.send('Storage.overrideQuotaForOrigin', { origin: STATIC });
      }
    });
    await ctx.close();

    ({ ctx, page } = await freshPage(browser, STATIC, errors, 'blob probe'));
    await group('store Blob probe', () => page.evaluate(blobProbeGroup));
    await ctx.close();
    ({ ctx, page } = await freshPage(browser, STATIC, errors, 'open failures'));
    await group('store open failures', () => page.evaluate(openFailGroup));
    await ctx.close();

    ({ ctx, page } = await freshPage(browser, STATIC, errors, 'media'));
    await group('photos', () => page.evaluate(photoSizesGroup));
    await group('photo queue', () => page.evaluate(photoQueueGroup));
    await group('50 MP photo', async () => {
      const r = await page.evaluate(photo50mpGroup);
      mpInfo = r.info;
      return r.out;
    });
    await group('thumbnails', () => page.evaluate(thumbsGroup));
    await group('songs', () => page.evaluate(audioGroup));
    await group('wake lock', () => page.evaluate(wakeLockGroup));
    await ctx.close();

    for (const mode of ['ignores-exif', 'no-createImageBitmap']) {
      ({ ctx, page } = await freshPage(browser, STATIC, errors, mode));
      await group('photo orientation (' + mode + ')', () => page.evaluate(manualOrientationGroup, { mode }));
      await ctx.close();
    }
    ({ ctx, page } = await freshPage(browser, STATIC, errors, 'song timeout'));
    await group('song metadata timeout', () => page.evaluate(audioTimeoutGroup));
    await ctx.close();

    ({ ctx, page } = await freshPage(browser, MOCK, errors, 'mock'));
    await group('checkServer', () => page.evaluate(checkServerGroup));
    await group('publish', () => page.evaluate(publishGroup));
    await group('publish failures, resume, code, rotate', () => page.evaluate(failuresGroup));
    await group('openPublishedCard errors', () => page.evaluate(openErrorsGroup));
    await group('parseEditLink', () => page.evaluate(parseLinkGroup));
    await group('offline (browser offline)', async () => {
      await ctx.setOffline(true);
      try {
        return await page.evaluate(async () => {
          const t = T();
          const s = await DEV.api.checkServer();
          const e = await errOf(() => DEV.api.checkLatest({ slug: 'aditi-vikas-abcd2345', editKey: 'Z'.repeat(43) }));
          t('the browser is offline → checkServer offline, calls fail with status 0 and the offline message', s.mode === 'offline' && e && e.status === 0 && e.code === 'offline' &&
            e.message === MSG.offline, [s, e]);
          return t.out;
        });
      } finally {
        await ctx.setOffline(false);
      }
    });
    await ctx.close();

    const A = await freshPage(browser, MOCK, errors, 'phone A');
    const B = await freshPage(browser, MOCK, errors, 'phone B');
    let published = null;
    await group('two phones: A publishes', async () => {
      published = await A.page.evaluate(phoneAPublish);
      return [['phone A published', !!published.slug, published]];
    });
    await group('two phones: B opens the private link', () => B.page.evaluate(phoneBOpen, published));
    await group('two phones: conflict', () => A.page.evaluate(phoneAConflict));
    await group('two phones: B loads the latest, then removes the card', () => B.page.evaluate(phoneBLatestAndDelete));
    await group('two phones: A afterwards', () => A.page.evaluate(phoneAAfterDelete));
    await A.ctx.close();
    await B.ctx.close();

    const P = await freshPage(browser, MOCK, errors, 'phone P');
    const Q = await freshPage(browser, MOCK, errors, 'phone Q');
    let q1 = null;
    await group('same new ids on two phones: P publishes, Q opens, adds and saves', async () => {
      const p1 = await P.page.evaluate(collideP1);
      q1 = await Q.page.evaluate(collideQ, p1);
      return q1.out;
    });
    await group('same new ids on two phones: P replaces it with its own version', () => P.page.evaluate(collideP2, q1));
    await group('same new ids on two phones: Q loads the latest', () => Q.page.evaluate(collideQLatest, q1));
    let u1 = null;
    let d1 = null;
    await group('another phone\'s unfinished upload: Q\'s save stops after its uploads', async () => {
      const p1 = await P.page.evaluate(unfinishedP1);
      u1 = await Q.page.evaluate(unfinishedQ, p1);
      return u1.out;
    });
    await group('another phone\'s unfinished upload: P saves the same id normally', () => P.page.evaluate(unfinishedP2, u1));
    await group('both saves stop half-way: Q, then P', async () => {
      d1 = await Q.page.evaluate(doubleQ1);
      return d1.out.concat(await P.page.evaluate(doubleP, d1));
    });
    await group('both saves stop half-way: Q tries again first', () => Q.page.evaluate(doubleQ2, d1));
    await group('both saves stop half-way: then P', () => P.page.evaluate(doubleP3, d1));
    await P.ctx.close();
    await Q.ctx.close();

    const SA = await freshPage(browser, MOCK, errors, 'split A');
    const SB = await freshPage(browser, MOCK, errors, 'split B');
    let sa = null;
    try {
      await group('separate card address: A publishes', async () => {
        sa = await SA.page.evaluate(splitA);
        return sa.out;
      });
      await group('separate card address: what each address answers (Node)', () => splitNodeChecks(sa));
      await group('separate card address: B opens the private link, previews, removes the card', () => SB.page.evaluate(splitB, sa));
      await group('separate card address: A afterwards; a switched-off card', () => SA.page.evaluate(splitAAfterDelete));
    } finally {
      await req('POST', MOCK + '/__mock/reset');
    }
    await SA.ctx.close();
    await SB.ctx.close();

    ({ ctx, page } = await freshPage(browser, NESTED + '/card-maker', errors, 'app at /card-maker/'));
    await group('app at /card-maker/', () => page.evaluate(nestedGroup));
    await ctx.close();

    check('no page errors, console errors, failed requests, dialogs or CSP violations', errors.length === 0, errors.join(' | '));
  } finally {
    await browser.close();
    srv.close();
    nested.close();
    await mock.close();
  }
  if (mpInfo) console.log('50 MP photo: ' + JSON.stringify(mpInfo));
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    console.log((r.ok ? 'PASS ' : 'FAIL ') + r.name + (r.ok ? '' : '\n       ' + String(r.detail).slice(0, 1500)));
  }
  console.log(`\n${results.length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
