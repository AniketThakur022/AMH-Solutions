// Wedding Card Maker — in-memory mock of the publish server, for tests (CORE-2, SPEC §8.1, §8.2, §9.2).
//
// It serves a folder statically (default: card-maker/, so the app is at /; HTTP Range works,
// via tests/serve.js) AND implements the §8.1 protocol in memory: client-made edit keys
// (only sha256 is kept), idempotent create, per-file uploads with the §8.1 name/size/magic
// rules, commit with missing / changed / consent, delete, key rotation, health, and a minimal
// published site at /c/<slug>/. Config validation uses builder/state.js validateConfig, the
// same rules the real server mirrors. Nothing is written to disk.
//
// START
//   node card-maker/tests/fixtures/mock-api.js <port> [root]          (root default: card-maker/)
//   — or from a Node test —
//   const { startMockApi } = require('./fixtures/mock-api.js');
//   const mock = await startMockApi({ port: 8824 });     // { url, server, state(), configure(v), close() }
//   …  await mock.close();
// The API lives at /api/… and cards at /c/<slug>/ (like the Flask app). With root = the repository
// root the app is at /card-maker/ and its api/health (/card-maker/api/health) is a plain 404, as
// on a static host.
//
// TEST KNOBS
//   POST /__mock/config  JSON, every field optional, merged into the current settings; answers {settings}
//     mode: 'server' (default) | 'static' (every /api/ and /c/ request → 404 HTML, like GitHub Pages)
//           | 'down' (every /api/ and /c/ connection is closed without an answer)
//     publish: false          health says {publish: false, reason: 'PUBLIC_BASE_URL not set'}
//     needsCode: true         POST /api/cards needs X-Publish-Code (403 code_required / code_wrong)
//     publishCode: 'letmein'  the code expected when needsCode is on (default 'letmein')
//     slowMs: 9000            every /api/ and /c/ answer waits this long first
//     failNext: {path, method?, status, times = 1, body?, retryAfter?} (or an array; null clears)
//           the next `times` matching /api/ requests are answered with `status` and a JSON error
//           (`body` replaces the default {error, code}; 429 adds retryAfter (default 600 s) and
//           Retry-After) WITHOUT being processed. status 0 = the answer breaks off (network error).
//     dropResponseNext: true | {path, method?, times = 1, silent?} (or an array; null clears)
//           the next matching /api/ request IS processed, but its answer breaks off after the
//           headers (the page sees a network error, e.g. a create whose 201 was lost).
//           silent: true closes the connection without sending a single byte instead — a browser
//           may then resend the request by itself (as Chrome does on a reused connection).
//     removeCard: '<slug>'    deletes a card now (as the 48-hour cleanup of unpublished cards would)
//     disableCard: '<slug>'   switches a card off (as the admin's "disable" would): its /c/ files answer 410,
//                             the API 410 {code:'gone'} — except DELETE, which still works for the key holder
//     expireCard: '<slug>'    the card is past its expiry date (cleanup already removed its files): the same
//                             answers as a switched-off card (410; DELETE 204)
//     forgetFile: {slug, name} deletes one stored file (storage loss)
//     cardBase: 'http://localhost:<port>' | null
//           cards on their own address, like CARD_BASE_URL on the real server: card links use it; on any
//           other host only a card's photos, song and template.css are served (the card maker needs those on
//           its own address); its pages and every other name under /c/ answer 308 to the card address
//           (query kept); on the card host only /c/… and /robots.txt are answered (everything else 404,
//           /__mock/ aside)
//     clearLog: true          empties the request log
//     reset: true             forgets all cards, the log and every knob
//   `path` is matched against the request path: '*' = any characters except '/', '**' = anything,
//   e.g. '/api/cards', '/api/cards/*', '/api/cards/*/files/**', '/api/cards/*/files/photos/p1-800.jpg'.
//   GET /__mock/state   {settings, cards: [{slug, committed, disabled, expired, rev, updatedAt, expiresAt, created,
//                        first, second, keyHash (12 hex), files: {name: {size, type, sha256}}, waitingOg: [sha256…],
//                        config, state}], log: [{method, path, host, status, failed?, dropped?, t}] (the last 2000
//                        /api/ and /c/ requests)}
//   POST /__mock/reset  same as {reset: true}
//
// WHERE §8.1 IS SILENT (chosen like card-maker/server/app.py, which was written from the same spec)
//   • A mutating request without "X-WCM: 1", or with Sec-Fetch-Site other than same-origin/none
//     → 403 {code: 'invalid'}. A missing/malformed X-Edit-Key on create → 400 {code: 'invalid'}.
//     With publish: false, create / upload / commit answer 503 {code: 'server'}.
//   • code_required / code_wrong → 403. Bad file name → 400 invalid; wrong magic bytes → 400 invalid.
//     Errors carry `field` only for config validation (and 'date' for a wedding too long ago), as app.py.
//   • An upload answers 200 {sha256, size} (hex SHA-256 of the bytes received). Different bytes over a file
//     the live card shows → 409 changed (ids are never reused, so a live file never changes). og.jpg of a
//     published card waits (not served, not in `stored`; the 4 newest are kept) until a commit names its
//     sha256 in `files`; before the first commit og.jpg is stored at once.
//   • A disabled or expired card: GET / uploads / commit / key change → 410 gone (after the key check); DELETE → 204.
//   • Commit checks, in order: JSON ≤ 400 KB (413), validateConfig (400 invalid + field), state is an
//     object ≤ 300 KB (413), baseRev a whole number ≥ 0 if given, og a boolean if given and files
//     {upload name: 64 lower-case hex} (≤ 250) if given (400), wedding date + 120 days already past
//     (400 invalid, field 'date'), consent on the first commit (400), baseRev === rev unless force —
//     a missing baseRev is fine only before the first commit (409 changed), referenced files stored,
//     with the bytes `files` names (409 missing). "og.jpg when the client says so": og: true makes og.jpg
//     a referenced file (a waiting og.jpg named in `files` becomes the card's), og: false deletes a stored
//     og.jpg, no og keeps it. Other stored files the new config does not use, and waiting og.jpg, are deleted.
//   • Slug: non-empty ascii parts of both names (≤ 20 each) joined with '-', + '-' + 8 chars; 'card-…'
//     when neither name has ascii letters. Times are ISO 8601 UTC without milliseconds; expiresAt =
//     wedding day 00:00 UTC + 120 days (an unpublished card: created + 48 h); updatedAt null until
//     the first commit. 1 MB = 1048576 bytes. url = http://<Host header>/c/<slug>/.
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { staticHandler } = require('../serve');

const APP_DIR = path.resolve(__dirname, '..', '..');            // card-maker/
const MB = 1024 * 1024;
const LIMIT = { json: 400 * 1024, state: 300 * 1024, card: 150 * MB, files: 200, control: 1 * MB };
const EXPIRE_DAYS = 120;
const UNCOMMITTED_TTL_MS = 48 * 3600 * 1000;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;
const SLUG_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789';
const MUTATING = new Set(['POST', 'PUT', 'DELETE', 'PATCH']);
const AUDIO_TYPE = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac' };
const ENGINE_FILES = {
  'index.html': 'card.html', 'send.html': 'send.html', 'card.css': 'card.css', 'card.js': 'card.js',
  'send.css': 'send.css', 'send.js': 'send.js', 'ornaments/mandala.svg': 'ornaments/mandala.svg',
};
const TYPES = { html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', svg: 'image/svg+xml', jpg: 'image/jpeg' };
const CARD_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
  "font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
// the files of a published card the builder loads from its own address (the real server's SITE_ASSET_PATH):
// with a separate card address only these are served on the builder's address; everything else is redirected
const SITE_ASSET_RE = new RegExp('^/c/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?/' +
  '(?:template\\.css|photos/p[0-9]{1,4}-(?:800|1600)\\.jpg|music/m[0-9]{1,4}\\.(?:mp3|m4a|aac))$');
// the real server's policy for everything that is not a page (API answers, robots.txt)
const OTHER_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SHA256_RE = /^[0-9a-f]{64}$/;
const COMMIT_FILES_MAX = 250;
const WAITING_OG_KEEP = 4;
// sentences of card-maker/server/app.py where the builder may show them as they are (400 invalid without a field)
const MSG = {
  badKey: 'The private key of this card is missing or broken. Please reload the page and try again.',
  json: 'The card details could not be read. Please try again.',
  fileName: 'This file name is not allowed.',
  notJpeg: 'This file is not a JPEG photo.',
  notSong: 'This song file does not match its type (MP3, M4A or AAC).',
  newKey: 'The new private key is not valid. Please try again.',
  expiredDate: 'This wedding date is too long ago — the card would already have expired. Please check the date.',
};
const PAGE_404 = '<!DOCTYPE html><meta charset="UTF-8"><title>This invitation could not be found.</title>' +
  '<h1>This invitation could not be found.</h1><p>Please check the link you were sent.</p>';
const PAGE_410 = '<!DOCTYPE html><meta charset="UTF-8"><title>This invitation is no longer available.</title>' +
  '<h1>This invitation is no longer available.</h1>';

const ERRORS = {
  invalid: [400, 'Something on the card is not right.'],
  forbidden: [403, 'This request was refused.'],
  code_required: [403, 'An invitation code is needed to publish cards here.'],
  code_wrong: [403, 'This invitation code is not right.'],
  consent: [400, 'Please confirm that these photos and details may be shared.'],
  not_found: [404, 'This card was not found.'],
  changed: [409, 'This card was changed on another device.'],
  missing: [409, 'Some files of this card have not been uploaded yet.'],
  gone: [410, 'This invitation is no longer available.'],
  too_large: [413, 'This is too big for the server.'],
  rate_limited: [429, 'Too many requests. Please wait and try again.'],
  server: [500, 'The server had a problem.'],
  full: [507, 'The card service is full right now.'],
};
const CODE_FOR_STATUS = { 400: 'invalid', 403: 'code_wrong', 404: 'not_found', 409: 'changed', 410: 'gone', 413: 'too_large', 429: 'rate_limited', 507: 'full' };

let core = null;                       // validateConfig and the sniffers, from the builder's own modules

/**
 * Loads builder/state.js (validateConfig) and builder/sniff.js once; the API handlers need them.
 * @returns {Promise<{validateConfig: Function, sniffAudio: Function, sniffImage: Function}>}
 */
async function loadCore() {
  if (!core) {
    const state = await import(pathToFileURL(path.join(APP_DIR, 'builder', 'state.js')).href);
    const sniff = await import(pathToFileURL(path.join(APP_DIR, 'builder', 'sniff.js')).href);
    core = { validateConfig: state.validateConfig, sniffAudio: sniff.sniffAudio, sniffImage: sniff.sniffImage };
  }
  return core;
}

function readRegistry() {
  return JSON.parse(fs.readFileSync(path.join(APP_DIR, 'templates', 'templates.json'), 'utf8'));
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ settings and rules */

function freshSettings() {
  return { mode: 'server', publish: true, needsCode: false, publishCode: 'letmein', slowMs: 0, failNext: [], dropResponseNext: [], cardBase: null };
}

// 'http://host[:port]' (lower-cased) or null
function cardBaseOf(v) {
  return typeof v === 'string' && /^http:\/\/[A-Za-z0-9.-]{1,100}(:[0-9]{1,5})?$/.test(v) ? v.toLowerCase() : null;
}

function globRe(glob) {
  const src = String(glob).split('**').map((part) => part.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*');
  return new RegExp('^' + src + '$');
}

function toRules(v, withStatus) {
  if (v === null || v === false || v === undefined) return [];
  const list = Array.isArray(v) ? v : [v === true ? {} : v];
  return list.filter(isObj).map((r) => ({
    path: typeof r.path === 'string' ? r.path : null,
    re: typeof r.path === 'string' ? globRe(r.path) : null,
    method: typeof r.method === 'string' ? r.method.toUpperCase() : null,
    status: withStatus ? (Number.isInteger(r.status) ? r.status : 500) : null,
    times: Number.isInteger(r.times) && r.times > 0 ? r.times : 1,
    body: isObj(r.body) ? r.body : null,
    silent: r.silent === true,
    retryAfter: typeof r.retryAfter === 'number' && r.retryAfter >= 0 ? r.retryAfter : 600,
  }));
}

function takeRule(list, method, p) {
  const i = list.findIndex((r) => (!r.method || r.method === method) && (!r.re || r.re.test(p)));
  if (i < 0) return null;
  const rule = list[i];
  rule.times--;
  if (rule.times <= 0) list.splice(i, 1);
  return rule;
}

function applySettings(m, v) {
  if (!isObj(v)) return;
  if (v.reset === true) {
    m.settings = freshSettings();
    m.cards.clear();
    m.log = [];
    m.registry = readRegistry();
  }
  const s = m.settings;
  if (['server', 'static', 'down'].includes(v.mode)) s.mode = v.mode;
  if (typeof v.publish === 'boolean') s.publish = v.publish;
  if (typeof v.needsCode === 'boolean') s.needsCode = v.needsCode;
  if (typeof v.publishCode === 'string') s.publishCode = v.publishCode;
  if (typeof v.slowMs === 'number' && v.slowMs >= 0) s.slowMs = Math.min(60000, v.slowMs);
  if ('failNext' in v) s.failNext = toRules(v.failNext, true);
  if ('dropResponseNext' in v) s.dropResponseNext = toRules(v.dropResponseNext, false);
  if ('cardBase' in v) s.cardBase = cardBaseOf(v.cardBase);
  if (typeof v.removeCard === 'string') m.cards.delete(v.removeCard);
  if (typeof v.disableCard === 'string' && m.cards.has(v.disableCard)) m.cards.get(v.disableCard).disabled = true;
  if (typeof v.expireCard === 'string' && m.cards.has(v.expireCard)) {
    const card = m.cards.get(v.expireCard);
    card.expired = true;                                   // as after `python app.py cleanup`: files gone, row kept
    card.files.clear();
    card.ogWaiting.clear();
  }
  if (isObj(v.forgetFile) && m.cards.has(v.forgetFile.slug)) m.cards.get(v.forgetFile.slug).files.delete(v.forgetFile.name);
  if (v.clearLog === true) m.log = [];
}

function publicSettings(s) {
  const rule = (r) => ({ path: r.path, method: r.method, status: r.status, times: r.times });
  return { ...s, failNext: s.failNext.map(rule), dropResponseNext: s.dropResponseNext.map(rule) };
}

function snapshot(m) {
  return {
    settings: publicSettings(m.settings),
    cards: [...m.cards.values()].map((c) => ({
      slug: c.slug, committed: c.committed, disabled: !!c.disabled, expired: !!c.expired, rev: c.rev, updatedAt: c.updatedAt,
      expiresAt: c.expiresAt, created: c.created, first: c.first, second: c.second, keyHash: c.keyHash.slice(0, 12),
      files: Object.fromEntries([...c.files].map(([n, f]) => [n, { size: f.buf.length, type: f.type, sha256: f.sha }])),
      waitingOg: [...c.ogWaiting.keys()],
      config: c.config, state: c.state,
    })),
    log: m.log,
  };
}

/* ------------------------------------------------------------------ HTTP helpers */

function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        over = true;
        chunks.length = 0;
      } else if (!over) chunks.push(c);
    });
    req.on('end', () => resolve(over ? { tooLarge: true, size } : { buf: Buffer.concat(chunks), size }));
    req.on('error', () => resolve({ error: true }));
  });
}

async function readJson(req, limit) {
  const declared = Number(req.headers['content-length']);
  const b = await readBody(req, Number.isFinite(declared) && declared > limit ? 0 : limit);
  if (b.tooLarge) return { tooLarge: true };
  if (b.error) return { bad: true };
  try {
    return { value: JSON.parse(b.buf.toString('utf8') || 'null') };
  } catch (e) {
    return { bad: true };
  }
}

function drain(req) {
  return readBody(req, 0);
}

function errorBody(code, extra) {
  const [status, error] = ERRORS[code] || ERRORS.server;
  return { status, json: { error, code, ...(extra || {}) } };
}

function hostBase(req, port) {
  const host = String(req.headers.host || '');
  return 'http://' + (/^[A-Za-z0-9.:[\]-]{1,100}$/.test(host) ? host : '127.0.0.1:' + port);
}

function cardLinks(card, base) {
  const url = base + '/c/' + card.slug + '/';
  return { slug: card.slug, url, sendUrl: url + 'send.html' };
}

function slugPart(s) {
  let out = String(typeof s === 'string' ? s : '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (out.length > 20) out = out.slice(0, 20).replace(/-+$/g, '');
  return out;
}

function makeSlug(m, first, second) {
  const head = [slugPart(first), slugPart(second)].filter(Boolean).join('-') || 'card';
  for (;;) {
    let tail = '';
    for (const b of crypto.randomBytes(8)) tail += SLUG_CHARS[b % SLUG_CHARS.length];
    const slug = head + '-' + tail;
    if (!m.cards.has(slug)) return slug;
  }
}

function keyMatches(card, key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) return false;
  const a = Buffer.from(card.keyHash, 'hex');
  const b = Buffer.from(sha256(key), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function auth(m, slug, req) {
  if (!SLUG_RE.test(slug)) return null;
  const card = m.cards.get(slug);
  return card && keyMatches(card, req.headers['x-edit-key']) ? card : null;
}

function sameOriginWrite(req) {
  const site = req.headers['sec-fetch-site'];
  return req.headers['x-wcm'] === '1' && (site === undefined || site === 'same-origin' || site === 'none');
}

function cardBytes(card) {
  let n = 0;
  for (const f of card.files.values()) n += f.buf.length;
  for (const f of card.ogWaiting.values()) n += f.buf.length;
  return n;
}

const isoTime = (ms) => new Date(ms).toISOString().replace(/\.[0-9]{3}Z$/, 'Z');

// wedding day 00:00 UTC + 120 days, in ms
function expiryOf(date) {
  const d = /^([0-9]{4})-([0-9]{2})-([0-9]{2})/.exec(String(date || ''));
  return d ? Date.UTC(+d[1], +d[2] - 1, +d[3] + EXPIRE_DAYS) : null;
}

// the stored files a config needs; og.jpg only when the client says so (og: true)
function referencedFiles(config, og) {
  const names = [];
  for (const id of Object.keys(config.photos || {})) names.push('photos/' + id + '-800.jpg', 'photos/' + id + '-1600.jpg');
  if (config.music) names.push(config.music);
  if (og === true) names.push('og.jpg');
  return names;
}

const isJpeg = (buf) => buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;

function fileRule(name) {
  if (/^photos\/p[0-9]{1,4}-800\.jpg$/.test(name)) return { max: 1.5 * MB, ok: isJpeg, type: 'image/jpeg' };
  if (/^photos\/p[0-9]{1,4}-1600\.jpg$/.test(name)) return { max: 4 * MB, ok: isJpeg, type: 'image/jpeg' };
  if (name === 'og.jpg') return { max: 300 * 1024, ok: isJpeg, type: 'image/jpeg' };
  const m = /^music\/m[0-9]{1,4}\.(mp3|m4a|aac)$/.exec(name);
  if (m) return { max: 15 * MB, ok: (buf) => core.sniffAudio(new Uint8Array(buf.buffer, buf.byteOffset, buf.length)) === m[1], type: AUDIO_TYPE[m[1]] };
  return null;
}

/* ------------------------------------------------------------------ API */

function health(m) {
  const s = m.settings;
  const out = { ok: true, publish: s.publish !== false, needsCode: !!s.needsCode, version: 1, maxFileMb: { photo: 4, music: 15 }, expireDays: EXPIRE_DAYS };
  if (!out.publish) out.reason = 'PUBLIC_BASE_URL not set';
  return { status: 200, json: out };
}

async function createCard(m, req, base) {
  const body = await readJson(req, LIMIT.json);
  if (body.tooLarge) return errorBody('too_large');
  const key = req.headers['x-edit-key'];
  if (typeof key !== 'string' || !KEY_RE.test(key)) return errorBody('invalid', { error: MSG.badKey });
  if (m.settings.needsCode) {
    const code = String(req.headers['x-publish-code'] || '').trim();
    if (!code) return errorBody('code_required');
    if (code !== m.settings.publishCode) return errorBody('code_wrong');
  }
  if (body.bad || !isObj(body.value)) return errorBody('invalid', { error: MSG.json });
  const hash = sha256(key);
  for (const card of m.cards.values()) if (card.keyHash === hash) return { status: 200, json: cardLinks(card, base) };
  const first = typeof body.value.first === 'string' ? body.value.first.slice(0, 200) : '';
  const second = typeof body.value.second === 'string' ? body.value.second.slice(0, 200) : '';
  const created = Date.now();
  const card = {
    slug: makeSlug(m, first, second), keyHash: hash, created: isoTime(created), updatedAt: null, committed: false,
    rev: 0, files: new Map(), ogWaiting: new Map(), config: null, state: null, expiresAt: isoTime(created + UNCOMMITTED_TTL_MS),
    first, second,
  };
  m.cards.set(card.slug, card);
  return { status: 201, json: cardLinks(card, base) };
}

function cardInfo(card, base) {
  return {
    ...cardLinks(card, base), rev: card.rev, updatedAt: card.updatedAt, committed: card.committed, expiresAt: card.expiresAt,
    state: card.state, stored: [...card.files.keys()].sort(),
  };
}

async function commitCard(m, card, req, base) {
  const body = await readJson(req, LIMIT.json);
  if (body.tooLarge) return errorBody('too_large');
  if (body.bad || !isObj(body.value)) return errorBody('invalid', { error: MSG.json });
  const { config, state, baseRev, consent, force, og, files } = body.value;
  const check = core.validateConfig(config, { registry: m.registry, mode: 'site' });
  if (!check.ok) return { status: 400, json: { error: check.errors[0].message, code: 'invalid', field: check.errors[0].field } };
  const cfg = check.config;
  const tpl = (m.registry.templates || []).find((t) => t.id === cfg.template);
  cfg.petals = tpl && Array.isArray(tpl.petals) ? tpl.petals : [];          // the server's registry, never the client's
  if (!isObj(state)) return errorBody('invalid', { error: MSG.json });
  if (Buffer.byteLength(JSON.stringify(state), 'utf8') > LIMIT.state) return errorBody('too_large');
  if (baseRev !== undefined && baseRev !== null && !(Number.isInteger(baseRev) && baseRev >= 0)) return errorBody('invalid', { error: MSG.json });
  if (og !== undefined && og !== null && typeof og !== 'boolean') return errorBody('invalid', { error: MSG.json });
  // files: {name: sha256} of what this phone uploaded for this version — those bytes must be the stored ones
  const named = files === undefined || files === null ? {} : files;
  if (!isObj(named) || Object.keys(named).length > COMMIT_FILES_MAX ||
      !Object.entries(named).every(([k, v]) => fileRule(k) && typeof v === 'string' && SHA256_RE.test(v))) {
    return errorBody('invalid', { error: MSG.json });
  }
  const expires = expiryOf(cfg.date);
  if (expires <= Date.now()) return errorBody('invalid', { field: 'date', error: MSG.expiredDate });
  if (!card.committed && consent !== true) return errorBody('consent');
  const noBase = baseRev === undefined || baseRev === null;
  if (force !== true && ((noBase && card.committed) || (!noBase && baseRev !== card.rev))) {
    return errorBody('changed', { rev: card.rev, updatedAt: card.updatedAt });
  }
  const refs = referencedFiles(cfg, og);
  const missing = [];
  let ogWaiting = null;                                    // a waiting og.jpg that goes live now
  for (const n of refs) {
    const want = Object.hasOwn(named, n) ? named[n] : undefined;
    const have = card.files.get(n);
    if (n === 'og.jpg' && want !== undefined) {
      if (card.ogWaiting.has(want)) ogWaiting = card.ogWaiting.get(want);
      else if (!have || have.sha !== want) missing.push(n);
    } else if (!have || (want !== undefined && have.sha !== want)) missing.push(n);
  }
  if (missing.length) return errorBody('missing', { missing });
  if (ogWaiting) card.files.set('og.jpg', ogWaiting);
  card.config = cfg;
  card.state = JSON.parse(JSON.stringify(state));
  card.rev += 1;
  card.updatedAt = isoTime(Date.now());
  card.committed = true;
  card.expiresAt = isoTime(expires);
  const keep = new Set(refs);
  for (const name of [...card.files.keys()]) {
    if (!keep.has(name) && !(name === 'og.jpg' && og !== false)) card.files.delete(name);
  }
  card.ogWaiting.clear();
  return { status: 200, json: { ...cardLinks(card, base), rev: card.rev, updatedAt: card.updatedAt, expiresAt: card.expiresAt } };
}

/**
 * PUT /api/cards/<slug>/files/<name> → 200 {sha256, size}. A live file never changes (other bytes → 409 changed);
 * og.jpg of a published card waits until a commit names its sha256.
 */
async function putFile(card, req, rawName) {
  let name;
  try {
    name = decodeURIComponent(rawName);
  } catch (e) {
    name = '';
  }
  const rule = fileRule(name);
  if (!rule) {
    await drain(req);
    return errorBody('invalid', { error: MSG.fileName });
  }
  const declared = Number(req.headers['content-length']);
  const waits = name === 'og.jpg' && card.committed;
  const prev = card.files.get(name);
  const replaced = !waits && prev ? prev.buf.length : 0;
  const tooMany = !waits && !prev && card.files.size >= LIMIT.files;
  const tooBig = Number.isFinite(declared) && (declared > rule.max || cardBytes(card) - replaced + declared > LIMIT.card);
  if (tooMany || tooBig) {
    await drain(req);
    return errorBody('too_large');
  }
  const body = await readBody(req, rule.max);
  if (body.tooLarge) return errorBody('too_large');
  if (body.error || !body.buf.length || !rule.ok(body.buf)) return errorBody('invalid', { error: rule.type === 'image/jpeg' ? MSG.notJpeg : MSG.notSong });
  const sha = sha256(body.buf);
  const file = { buf: body.buf, type: rule.type, sha };
  // ids are never reused: different bytes for a file the live card shows mean another phone used the same id
  if (card.committed && prev && name !== 'og.jpg' && referencedFiles(card.config).includes(name) && prev.sha !== sha) {
    return errorBody('changed', { rev: card.rev, updatedAt: card.updatedAt });
  }
  if (!waits) card.files.set(name, file);
  else if (!(prev && prev.sha === sha)) {                  // the live picture already: nothing waits
    card.ogWaiting.delete(sha);
    card.ogWaiting.set(sha, file);                         // newest last
    while (card.ogWaiting.size > WAITING_OG_KEEP) card.ogWaiting.delete(card.ogWaiting.keys().next().value);
  }
  return { status: 200, json: { sha256: sha, size: body.buf.length } };
}

async function rotate(m, card, req) {
  const body = await readJson(req, LIMIT.json);
  const newKey = body.value && body.value.newKey;
  if (typeof newKey !== 'string' || !KEY_RE.test(newKey)) return errorBody('invalid', { error: MSG.newKey });
  const hash = sha256(newKey);
  for (const other of m.cards.values()) if (other !== card && other.keyHash === hash) return errorBody('invalid', { error: MSG.newKey });
  card.keyHash = hash;
  return { status: 204 };
}

async function api(m, req, p, port) {
  const method = req.method;
  const base = m.settings.cardBase || hostBase(req, port);
  if (MUTATING.has(method) && !sameOriginWrite(req)) {
    await drain(req);
    return errorBody('forbidden', { code: 'invalid' });
  }
  const publishing = (method === 'POST' && p === '/api/cards') || (method === 'PUT' && /^\/api\/cards\/[^/]+(\/files\/.+)?$/.test(p));
  if (publishing && m.settings.publish === false) {
    await drain(req);
    return { status: 503, json: { error: 'Publishing is not set up on this server yet.', code: 'server' } };
  }
  if (p === '/api/health') return method === 'GET' || method === 'HEAD' ? health(m) : errorBody('not_found');
  if (p === '/api/cards' && method === 'POST') return createCard(m, req, base);
  let r = /^\/api\/cards\/([^/]+)(\/key|\/files\/(.+))?$/.exec(p);
  if (!r) {
    await drain(req);
    return errorBody('not_found');
  }
  const card = auth(m, r[1], req);
  if (!card) {
    await drain(req);
    return errorBody('not_found');                                // unknown slug and wrong key look the same
  }
  if ((card.disabled || card.expired) && !(!r[2] && method === 'DELETE')) {   // switched off or expired: only removing it works
    await drain(req);
    return errorBody('gone');
  }
  if (r[2] === '/key' && method === 'POST') return rotate(m, card, req);
  if (r[3] && method === 'PUT') return putFile(card, req, r[3]);
  if (!r[2] && method === 'GET') return { status: 200, json: cardInfo(card, base) };
  if (!r[2] && method === 'PUT') return commitCard(m, card, req, base);
  if (!r[2] && method === 'DELETE') {
    m.cards.delete(card.slug);
    return { status: 204 };
  }
  await drain(req);
  return errorBody('not_found');
}

/* ------------------------------------------------------------------ the published card /c/<slug>/ */

function configJs(config) {
  const json = JSON.stringify(config).replace(/[<>&\u2028\u2029]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return 'window.WEDDING = ' + json + ';\n';
}

function siteFile(m, card, file) {
  const engine = (rel) => fs.readFileSync(path.join(APP_DIR, 'engine', rel));
  const ext = file.split('.').pop();
  if (Object.hasOwn(ENGINE_FILES, file)) return { body: engine(ENGINE_FILES[file]), type: TYPES[ext], cache: 'no-cache' };
  if (file === 'config.js') return { body: Buffer.from(configJs(card.config)), type: TYPES.js, cache: 'no-cache' };
  if (file === 'template.css') {
    return { body: fs.readFileSync(path.join(APP_DIR, 'templates', card.config.template + '.css')), type: TYPES.css, cache: 'no-cache' };
  }
  if (file === 'ornaments/mandala-ink.svg') {
    const tpl = (m.registry.templates || []).find((t) => t.id === card.config.template);
    const ink = tpl && /^#[0-9a-fA-F]{6}$/.test(tpl.ink) ? tpl.ink : '#8A2A24';
    return { body: Buffer.from(engine(file).toString('utf8').replace(/#8a2a24/gi, ink)), type: TYPES.svg, cache: 'no-cache' };
  }
  const ph = /^photos\/(p[0-9]{1,4})-(800|1600)\.jpg$/.exec(file);
  const music = /^music\/m[0-9]{1,4}\.(mp3|m4a|aac)$/.exec(file);
  const allowed = file === 'og.jpg' || (ph && Object.hasOwn(card.config.photos || {}, ph[1])) || (music && card.config.music === file);
  const stored = allowed ? card.files.get(file) : null;
  if (!stored) return null;
  return { body: stored.buf, type: stored.type, cache: file === 'og.jpg' ? 'no-cache' : 'public, max-age=86400', media: true };
}

const HTML = { 'Content-Type': 'text/html; charset=utf-8' };

/**
 * A request under /c/ (`p` = the path as sent, `search` = '?…' or ''): {status, body|text, headers, range?, etag?}.
 * 404 and 410 are the server's pages; every answer gets the card headers in handle().
 */
function siteAnswer(m, req, p, search) {
  if (req.method !== 'GET' && req.method !== 'HEAD') return { status: 405, text: '<!DOCTYPE html><title>Something went wrong</title><h1>Something went wrong</h1>', headers: HTML };
  let r = /^\/c\/([^/]+)$/.exec(p);
  if (r && SLUG_RE.test(r[1])) return { status: 308, headers: { Location: '/c/' + r[1] + '/' + search } };
  r = /^\/c\/([^/]+)\/(.*)$/.exec(p);
  const card = r && SLUG_RE.test(r[1]) ? m.cards.get(r[1]) : null;
  if (!card || !card.committed) return { status: 404, text: PAGE_404, headers: HTML };
  if (card.disabled || card.expired) return { status: 410, text: PAGE_410, headers: HTML };
  let file;
  try {
    file = decodeURIComponent(r[2]) || 'index.html';
  } catch (e) {
    return { status: 404, text: PAGE_404, headers: HTML };
  }
  const f = siteFile(m, card, file);
  if (!f) return { status: 404, text: PAGE_404, headers: HTML };
  const headers = { 'Content-Type': f.type, 'Cache-Control': f.cache };
  if (f.media) headers['Cross-Origin-Resource-Policy'] = 'same-origin';
  return { status: 200, body: f.body, headers, range: !!f.media, etag: true };
}

// what the real server adds to every answer under /c/ (§8.6, §8.9)
function withCardHeaders(out) {
  const headers = { ...(out.headers || {}), 'X-Robots-Tag': 'noindex, nofollow, noarchive, noimageindex', 'Content-Security-Policy': CARD_CSP };
  if (!headers['Cache-Control'] || out.status >= 400 || (out.status >= 300 && out.status < 304)) headers['Cache-Control'] = 'no-cache';
  return { ...out, headers };
}

/* ------------------------------------------------------------------ responding */

const COMMON = { 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'strict-origin-when-cross-origin' };

function sendOut(req, res, out, api) {
  const headers = { ...COMMON, ...(out.headers || {}) };
  if (api) Object.assign(headers, { 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Content-Security-Policy': OTHER_CSP });
  let body = null;
  if (out.json !== undefined) {
    body = Buffer.from(JSON.stringify(out.json));
    headers['Content-Type'] = 'application/json';
  } else if (out.body) body = out.body;
  else if (out.text) {
    body = Buffer.from(out.text);
    headers['Content-Type'] = headers['Content-Type'] || 'text/plain; charset=utf-8';
  }
  let status = out.status;
  if (body && out.etag && status === 200) {
    const tag = '"' + sha256(body).slice(0, 32) + '"';
    headers.ETag = tag;
    if (req.headers['if-none-match'] === tag) {
      delete headers['Content-Type'];
      res.writeHead(304, headers);
      return res.end();
    }
  }
  if (body && out.range) {
    headers['Accept-Ranges'] = 'bytes';
    const rg = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (rg && (rg[1] || rg[2])) {
      const size = body.length;
      const start = rg[1] ? +rg[1] : Math.max(0, size - +rg[2]);
      const end = rg[1] && rg[2] ? Math.min(+rg[2], size - 1) : size - 1;
      if (start >= size || start > end) {
        res.writeHead(416, { ...headers, 'Content-Range': 'bytes */' + size });
        return res.end();
      }
      headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
      body = body.subarray(start, end + 1);
      status = 206;
    }
  }
  if (body) headers['Content-Length'] = body.length;
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body || undefined);
}

// the answer starts (status line and headers) and then breaks off: the page sees a network error
function breakOff(res) {
  res.writeHead(200, { ...COMMON, 'Content-Type': 'application/json', 'Content-Length': '4096', 'Cache-Control': 'no-store' });
  res.write('{"', () => res.socket && res.socket.destroy());
}

function remember(m, entry) {
  m.log.push(entry);
  if (m.log.length > 2000) m.log.splice(0, m.log.length - 2000);
}

async function control(m, req, res, p) {
  if (p === '/__mock/state' && req.method === 'GET') return sendOut(req, res, { status: 200, json: snapshot(m) }, true);
  if ((p === '/__mock/config' || p === '/__mock/reset') && req.method === 'POST') {
    const body = p === '/__mock/reset' ? { value: { reset: true } } : await readJson(req, LIMIT.control);
    applySettings(m, body.value);
    return sendOut(req, res, { status: 200, json: { settings: publicSettings(m.settings) } }, true);
  }
  await drain(req);
  return sendOut(req, res, { status: 404, json: { error: 'unknown mock control', code: 'not_found' } }, true);
}

/**
 * With a separate card address (knob cardBase), like the real server's CARD_BASE_URL:
 * {redirect: url} for a card page asked on another host, {notFound: true} for anything but /c/… asked on
 * the card host, null when the request is answered as usual.
 */
function splitRoute(m, req, p, search) {
  const base = m.settings.cardBase;
  if (!base || m.settings.mode !== 'server') return null;
  const onCardHost = String(req.headers.host || '').toLowerCase() === new URL(base).host;
  if (p === '/c' || p.startsWith('/c/')) return !onCardHost && !SITE_ASSET_RE.test(p) ? { redirect: base + p + search } : null;
  return onCardHost && p !== '/robots.txt' ? { notFound: true } : null;
}

async function handle(m, serveStatic, port, req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://mock.invalid');
  } catch (e) {
    res.writeHead(400);
    return res.end();
  }
  // the path as sent, like the real server's PATH_INFO: no dot-segment folding, so a "%2e%2e" in a file name
  // reaches the name check (400) instead of turning into another path
  const raw = String(req.url).split(/[?#]/)[0];
  const p = raw.startsWith('/') ? raw : url.pathname;
  if (p.startsWith('/__mock/')) return control(m, req, res, p);
  const isApi = p === '/api' || p.startsWith('/api/');
  const isCard = p === '/c' || p.startsWith('/c/');
  const split = splitRoute(m, req, p, url.search);
  if (p === '/robots.txt' && m.settings.mode === 'server' && (req.method === 'GET' || req.method === 'HEAD')) {
    return sendOut(req, res, { status: 200, text: 'User-agent: *\nDisallow:\n', headers: { 'Cache-Control': 'no-cache', 'Content-Security-Policy': OTHER_CSP } }, false);
  }
  if (!isApi && !isCard) {
    if (!split) return serveStatic(req, res);
    await drain(req);
    return sendOut(req, res, { status: 404, text: 'not found' }, false);
  }
  await loadCore();
  const entry = { method: req.method, path: p, host: String(req.headers.host || ''), status: null, t: Date.now() };
  remember(m, entry);
  if (split && split.notFound) {
    await drain(req);
    entry.status = 404;
    return sendOut(req, res, errorBody('not_found'), true);
  }
  const s = m.settings;
  if (s.mode === 'down') {
    entry.status = 0;
    req.socket.destroy();
    return undefined;
  }
  if (s.mode === 'static') {
    await drain(req);
    entry.status = 404;
    return sendOut(req, res, { status: 404, text: '<!DOCTYPE html><title>Not Found</title><h1>404</h1>', headers: { 'Content-Type': 'text/html; charset=utf-8' } }, false);
  }
  if (s.slowMs > 0) await sleep(s.slowMs);
  if (split && split.redirect) {
    await drain(req);
    entry.status = 308;
    return sendOut(req, res, withCardHeaders({ status: 308, headers: { Location: split.redirect } }), false);
  }
  if (!isApi) {
    const out = withCardHeaders(siteAnswer(m, req, p, url.search));
    entry.status = out.status;
    return sendOut(req, res, out, false);
  }
  const fail = takeRule(s.failNext, req.method, p);
  if (fail) {
    await drain(req);
    entry.status = fail.status;
    entry.failed = true;
    if (fail.status === 0) return breakOff(res);
    const code = CODE_FOR_STATUS[fail.status] || 'server';
    const json = fail.body || { error: (ERRORS[code] || ERRORS.server)[1], code };
    const headers = {};
    if (fail.status === 429 && !fail.body) {
      json.retryAfter = fail.retryAfter;
      headers['Retry-After'] = String(fail.retryAfter);
    }
    return sendOut(req, res, { status: fail.status, json, headers }, true);
  }
  const drop = takeRule(s.dropResponseNext, req.method, p);
  const out = await api(m, req, p, port);
  entry.status = out.status;
  if (drop) {
    entry.dropped = true;
    if (drop.silent) return req.socket.destroy();
    return breakOff(res);
  }
  return sendOut(req, res, out, true);
}

/**
 * Creates the mock's request handler and its in-memory state (no server is started).
 * @param {{root?: string, port?: number}} [opts] root: folder served statically (default card-maker/)
 * @returns {{handler: Function, m: object}}
 */
function createMock(opts = {}) {
  const serveStatic = staticHandler(path.resolve(opts.root || APP_DIR));
  const m = { settings: freshSettings(), cards: new Map(), log: [], registry: readRegistry() };
  const handler = (req, res) => {
    handle(m, serveStatic, opts.port || 0, req, res).catch((e) => {
      try {
        sendOut(req, res, { status: 500, json: { error: 'The mock server failed: ' + e.message, code: 'server' } }, true);
      } catch (e2) {
        if (res.socket) res.socket.destroy();
      }
    });
  };
  return { handler, m };
}

/**
 * Starts the mock publish server.
 * @param {{port?: number, root?: string, host?: string}} [opts]
 * @returns {Promise<{server: http.Server, url: string, state: Function, configure: Function, close: Function}>}
 */
async function startMockApi(opts = {}) {
  await loadCore();
  const port = Number.isInteger(opts.port) ? opts.port : 8824;
  const host = opts.host || '127.0.0.1';
  const { handler, m } = createMock({ root: opts.root, port });
  const server = http.createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
  return {
    server,
    url: 'http://' + host + ':' + port + '/',
    state: () => snapshot(m),
    configure: (v) => applySettings(m, v),
    close: () => new Promise((resolve) => {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

module.exports = { startMockApi, createMock, loadCore };

if (require.main === module) {
  const [port, root] = process.argv.slice(2);
  startMockApi({ port: port ? +port : 8824, root }).then((mock) => {
    console.log('mock publish server on ' + mock.url + ' (static files from ' + path.resolve(root || APP_DIR) + ')');
  }, (e) => {
    console.error(e);
    process.exit(1);
  });
}
