/* Wedding Card Maker — talking to the publish server (CORE-2, SPEC §8.1, §8.2, §9.2, §10.8).
   Every URL is relative to the app folder (api/…, c/<slug>/…), so the builder works under any
   base path; on a static host api/health is simply missing and the app runs in helper mode.
   Publishing is resumable: the private edit key is made on the phone and saved before the
   first request, every file is its own upload (3 tries with backoff), and running
   publishCard() again after a failure sends only what the server does not have yet. */

import { randomKey, sleep } from './util.js';
import { toEngineConfig, validateConfig, stripUnusedPhotos, configHash, normalizeState, reconcile, LIMITS } from './state.js';
import { siteFileList } from './site.js';
import { makeOgImage } from './og.js';
import { sniffImage, sniffAudio, AUDIO_OK, AUDIO_TYPE } from './sniff.js';
import { ensureThumbs } from './media.js';

const APP_ROOT = new URL('../', import.meta.url).href;
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const HEALTH_TIMEOUT_MS = 8000;
const JSON_TIMEOUT_MS = 30000;
const LATEST_TIMEOUT_MS = 15000;
const UPLOAD_IDLE_MS = 45000;
const DOWNLOAD_TIMEOUT_MS = 60000;
const TRIES = 3;
const RETRY_DELAYS = [1000, 3000, 8000];
const MAX_REQUEST_JSON = 400 * 1024;
const MB = 1024 * 1024;
const OG_MAX_BYTES = 300 * 1024;
const SHA_RE = /^[0-9a-f]{64}$/;
const PHOTO_ID_RE = /^p[0-9]{1,4}$/;
const MUSIC_ID_RE = /^m[0-9]{1,4}$/;

const MSG = {
  offline: 'No internet right now — your card is safe on this phone. Try again.',
  tooLarge: 'This file is too big for the server.',
  full: 'The card service is full right now. Please try again later.',
  changed: 'This card was changed on another phone.',
  consent: 'Please tick the box to confirm that these photos and details are yours to share.',
  codeRequired: 'Please type the invitation code you were given.',
  codeWrong: 'This invitation code is not right. Please check it and try again.',
  notFound: 'This card was not found on the server. It may have been removed, or a new private link was made.',
  gone: 'This invitation is no longer available online.',
  invalid: 'Something on the card needs to be fixed before it can be sent.',
  server: 'The card service has a problem right now. Please try again in a few minutes.',
  missing: 'Some photos did not reach the server. Please try again.',
  storage: 'This phone could not save your private key, so nothing was sent. Free some space on the phone and try again.',
  phoneFull: 'Your phone is out of space for these photos. Free some space and try again.',
  stateTooBig: 'The card details are too long to send. Please shorten some of the wording.',
  badLink: 'This private link is not complete. Please copy the whole link and try again.',
  notPublished: 'This card has not been published yet.',
  photoMissing: 'A photo is missing on this phone. Please add it again in the Photos step.',
  songMissing: 'The song is missing on this phone. Please add it again in the Song step.',
  noLink: 'This card does not have a link yet.',
  noMoreIds: 'This card cannot take any more photos or functions. Please make a new card.',
  generic: 'Something went wrong. Please try again.',
};

/**
 * A failed server call. `status` is the HTTP status (0 = no internet or timed out), `code` the
 * server's code (invalid, missing, changed, consent, code_required, code_wrong, too_large,
 * rate_limited, full, not_found, gone, server — plus 'offline' and 'storage' from the phone),
 * `message` a friendly sentence shown as is. Optional: `field` (config path, for "Fix this"),
 * `retryAfter` (seconds), `missing` (file names), `rev` and `updatedAt` (409 changed).
 */
export class ApiError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {{field?: string, retryAfter?: number, missing?: string[], rev?: number, updatedAt?: *}} [extra]
   */
  constructor(status, code, message, extra) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    if (extra) {
      for (const k of ['field', 'retryAfter', 'missing', 'rev', 'updatedAt']) if (extra[k] !== undefined) this[k] = extra[k];
    }
  }
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const noop = () => {};
const validSlug = (s) => typeof s === 'string' && SLUG_RE.test(s);
const validKey = (k) => typeof k === 'string' && KEY_RE.test(k);
const byteLength = (s) => new TextEncoder().encode(s).length;

function httpUrl(v) {
  return typeof v === 'string' && v.length <= 2000 && /^https?:\/\/[^\s<>"'`\\]+$/i.test(v) ? v : '';
}

function apiUrl(path) {
  return APP_ROOT + 'api/' + path;
}

// a photo, the song or template.css of a published card on the builder's own address: with CARD_BASE_URL
// the server serves only these there (everything else of a card lives on the card address, which the
// builder's CSP — 'self' only — could not load anyway)
function publishedFileUrl(slug, name) {
  return APP_ROOT + 'c/' + slug + '/' + name;
}

function editUrlFor(slug, key) {
  return APP_ROOT + '?edit=' + slug + '#key=' + key;
}

/* ------------------------------------------------------------------ errors */

function retryAfterSeconds(body, header) {
  const v = isObj(body) ? body.retryAfter : undefined;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return Math.ceil(v);
  const h = typeof header === 'string' ? header.trim() : '';
  if (/^[0-9]{1,7}$/.test(h)) return +h;
  if (h) {
    const t = Date.parse(h);
    if (Number.isFinite(t)) return Math.max(0, Math.ceil((t - Date.now()) / 1000));
  }
  return undefined;
}

function tooManyMessage(seconds) {
  if (!(seconds > 0)) return 'Too many tries — please wait a few minutes and try again.';
  const n = Math.max(1, Math.ceil(seconds / 60));
  return 'Too many tries — please wait ' + n + (n === 1 ? ' minute' : ' minutes') + ' and try again.';
}

function codeForStatus(status) {
  if (status === 0) return 'offline';
  return { 400: 'invalid', 404: 'not_found', 410: 'gone', 413: 'too_large', 429: 'rate_limited', 507: 'full' }[status] || 'server';
}

function serverSentence(d) {
  const e = isObj(d) && typeof d.error === 'string' ? d.error.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim() : '';
  return e && e.length <= 300 ? e : '';
}

function messageFor(status, code, d, retryAfter) {
  if (status === 0) return MSG.offline;
  if (status === 413 || code === 'too_large') return MSG.tooLarge;
  if (status === 429 || code === 'rate_limited') return tooManyMessage(retryAfter);
  if (status === 507 || code === 'full') return MSG.full;
  const fixed = { changed: MSG.changed, missing: MSG.missing, consent: MSG.consent, code_required: MSG.codeRequired, code_wrong: MSG.codeWrong, not_found: MSG.notFound, gone: MSG.gone };
  if (Object.hasOwn(fixed, code)) return fixed[code];
  if (status >= 500) return MSG.server;
  return serverSentence(d) || (code === 'invalid' ? MSG.invalid : MSG.generic);
}

// an ApiError from a response {status, data, retryAfter}
function errorFrom(r) {
  const status = Number.isInteger(r.status) ? r.status : 0;
  const d = isObj(r.data) ? r.data : {};
  const code = typeof d.code === 'string' && /^[a-z_]{1,32}$/.test(d.code) ? d.code : codeForStatus(status);
  const extra = {};
  if (typeof d.field === 'string') extra.field = d.field.slice(0, 200);
  const ra = retryAfterSeconds(d, r.retryAfter);
  if (ra !== undefined && (status === 429 || code === 'rate_limited')) extra.retryAfter = ra;
  if (Array.isArray(d.missing)) extra.missing = d.missing.filter((n) => typeof n === 'string').slice(0, 500);
  if (Number.isInteger(d.rev)) extra.rev = d.rev;
  if (typeof d.updatedAt === 'string' || typeof d.updatedAt === 'number') extra.updatedAt = d.updatedAt;
  return new ApiError(status, status === 0 ? 'offline' : code, messageFor(status, code, d, extra.retryAfter), extra);
}

function storageFull() {
  return new ApiError(0, 'storage', MSG.phoneFull);
}

/* ------------------------------------------------------------------ requests */

function parseJson(text) {
  if (!text) return null;
  try {
    const v = JSON.parse(text);
    return isObj(v) ? v : null;
  } catch (e) {
    return null;
  }
}

// one JSON request → {status (0 = no answer), data, retryAfter}; never throws
async function call(method, path, opts = {}) {
  const headers = { 'X-WCM': '1' };
  if (opts.key) headers['X-Edit-Key'] = opts.key;
  if (opts.code) headers['X-Publish-Code'] = opts.code;
  let body;
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), opts.timeout || JSON_TIMEOUT_MS);
  try {
    const res = await fetch(apiUrl(path), { method, headers, body, signal: ctl.signal, cache: 'no-store', credentials: 'same-origin' });
    const text = await res.text();
    return { status: res.status, data: parseJson(text), retryAfter: res.headers.get('Retry-After') };
  } catch (e) {
    return { status: 0, data: null, retryAfter: null };
  } finally {
    clearTimeout(timer);
  }
}

function retryable(status) {
  return status === 0 || status === 408 || status === 500 || status === 502 || status === 503 || status === 504;
}

// up to 3 tries for answers that may succeed later (no internet, timeouts, 5xx), waiting 1 s then 3 s
async function withRetries(attempt) {
  let r = await attempt();
  for (let i = 1; i < TRIES && retryable(r.status); i++) {
    await sleep(RETRY_DELAYS[i - 1]);
    r = await attempt();
  }
  return r;
}

// PUT of raw bytes with XMLHttpRequest (upload progress); aborted after 45 s without progress.
// The server answers 200 {sha256, size} (older servers 204 without a body).
function upload(path, blob, { key, type, onBytes }) {
  return new Promise((resolve) => {
    let timer = null;
    let xhr = null;
    let settled = false;
    const done = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = status && xhr ? xhr.responseText : '';
      resolve({ status, data: parseJson(text), retryAfter: status && xhr ? xhr.getResponseHeader('Retry-After') : null });
    };
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        try { xhr.abort(); } catch (e) { /* ignore */ }
        done(0);
      }, UPLOAD_IDLE_MS);
    };
    try {
      xhr = new XMLHttpRequest();
      xhr.open('PUT', apiUrl(path), true);
      xhr.setRequestHeader('X-WCM', '1');
      xhr.setRequestHeader('X-Edit-Key', key);
      xhr.setRequestHeader('Content-Type', type);
      xhr.upload.onprogress = (e) => {
        arm();
        if (e.lengthComputable && typeof onBytes === 'function') onBytes(e.loaded);
      };
      xhr.onload = () => done(xhr.status);
      xhr.onerror = () => done(0);
      xhr.onabort = () => done(0);
      xhr.ontimeout = () => done(0);
      arm();
      xhr.send(blob);
    } catch (e) {
      done(0);
    }
  });
}

function mediaType(name) {
  if (/\.jpg$/.test(name)) return 'image/jpeg';
  const m = /\.(mp3|m4a|aac)$/.exec(name);
  return m ? AUDIO_TYPE[m[1]] : 'application/octet-stream';
}

// downloads a published file and checks it: {blob} | {gone: true} (not on the server) | {status} (failed)
async function downloadMedia(url, key) {
  const attempt = async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctl.signal, cache: 'no-store', credentials: 'same-origin' });
      return res.ok ? { status: res.status, blob: await res.blob() } : { status: res.status };
    } catch (e) {
      return { status: 0 };
    } finally {
      clearTimeout(timer);
    }
  };
  const r = await withRetries(attempt);
  if (r.status === 404 || r.status === 410) return { gone: true };
  if (!r.blob) return { status: r.status };
  const head = new Uint8Array(await r.blob.slice(0, 4096).arrayBuffer());
  if (key.startsWith('music:')) {
    const ext = sniffAudio(head);
    return AUDIO_OK.includes(ext) && r.blob.size <= LIMITS.musicBytes ? { blob: new Blob([r.blob], { type: AUDIO_TYPE[ext] }) } : { gone: true };
  }
  return sniffImage(head) === 'jpeg' && r.blob.size <= 4 * MB ? { blob: new Blob([r.blob], { type: 'image/jpeg' }) } : { gone: true };
}

/* ------------------------------------------------------------------ small helpers */

const running = new Map();             // card id → the end of its queue of server operations

// publish / rotate / delete of one card run one after another (a double tap never makes two cards)
function oneAtATime(cardId, job) {
  const key = String(cardId);
  const run = (running.get(key) || Promise.resolve()).then(job, job);
  const tail = run.then(noop, noop);
  running.set(key, tail);
  tail.then(() => { if (running.get(key) === tail) running.delete(key); });
  return run;
}

function reporter(onProgress) {
  let last = 0;
  return (fraction, label, detail) => {
    if (typeof onProgress !== 'function') return;
    last = Math.min(1, Math.max(last, fraction));
    try { onProgress(last, label, detail); } catch (e) { /* a broken callback never stops publishing */ }
  };
}

function requireStore(store) {
  if (!store || typeof store.loadPublishInfo !== 'function' || typeof store.savePublishInfo !== 'function') {
    throw new TypeError('A store from openStore() is needed.');
  }
}

function requireCard(cardId, media) {
  if (typeof cardId !== 'string' || !/^c[0-9a-z]{12}$/.test(cardId)) throw new TypeError('A card id from the store is needed.');
  if (!media || typeof media.get !== 'function') throw new TypeError("The card's media (store.media(cardId)) are needed.");
}

// without the registry every design but the default would silently be replaced by it
function requireRegistry(registry) {
  if (!isObj(registry) || !Array.isArray(registry.templates)) throw new TypeError('The template registry (templates.json) is needed.');
}

async function localBlob(media, key) {
  try {
    const b = media && typeof media.get === 'function' ? await media.get(key) : null;
    return b instanceof Blob ? b : null;
  } catch (e) {
    return null;
  }
}

function canon(v) {
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  if (isObj(v)) return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}';
  return JSON.stringify(v === undefined ? null : v);
}

function cleanCode(code) {
  if (code === undefined || code === null) return '';
  const c = String(code).trim();
  if (!c) return '';
  if (c.length > 200 || !/^[\x20-\x7e]+$/.test(c)) throw new ApiError(403, 'code_wrong', MSG.codeWrong);
  return c;
}

// the server's view of a card (GET /api/cards/<slug>), with sane types
function readCard(d) {
  return {
    slug: typeof d.slug === 'string' ? d.slug : '',
    url: httpUrl(d.url),
    sendUrl: httpUrl(d.sendUrl),
    rev: Number.isInteger(d.rev) && d.rev >= 0 ? d.rev : 0,
    updatedAt: typeof d.updatedAt === 'string' || typeof d.updatedAt === 'number' ? d.updatedAt : null,
    committed: d.committed === true,
    expiresAt: typeof d.expiresAt === 'string' || typeof d.expiresAt === 'number' ? d.expiresAt : null,
    state: isObj(d.state) ? d.state : null,
    stored: Array.isArray(d.stored) ? d.stored.filter((n) => typeof n === 'string') : [],
  };
}

// the config to publish and the state to send (unused photos left out); throws ApiError 400/413
function prepareCard(state, registry) {
  if (!isObj(state)) throw new ApiError(400, 'invalid', MSG.invalid);
  const check = validateConfig(toEngineConfig(state, { registry, mode: 'site' }), { registry, mode: 'site' });
  if (!check.ok) {
    const first = check.errors[0] || {};
    throw new ApiError(400, 'invalid', first.message || MSG.invalid, { field: typeof first.field === 'string' ? first.field : '' });
  }
  const sendState = stripUnusedPhotos(state);
  const stateBytes = byteLength(JSON.stringify(sendState));
  if (stateBytes > LIMITS.cardJsonBytes || stateBytes + byteLength(JSON.stringify(check.config)) > MAX_REQUEST_JSON - 1024) {
    throw new ApiError(413, 'too_large', MSG.stateTooBig);
  }
  return { config: check.config, sendState };
}

// the link-preview picture: made from the first cover photo and its focus point
function ogTarget(config) {
  const hero = config && Array.isArray(config.heroPhotos) ? config.heroPhotos[0] : '';
  const photo = hero && isObj(config.photos) ? config.photos[hero] : null;
  if (!photo) return null;
  const f = Array.isArray(photo.f) && photo.f.length === 2 ? photo.f : null;
  return { hero, focus: f, sig: hero + (f ? '@' + f[0] + ',' + f[1] : '') };
}

async function makeOg(media, og) {
  const pic = (await localBlob(media, 'photo:' + og.hero + ':l')) || (await localBlob(media, 'photo:' + og.hero + ':s'));
  if (!pic) return null;
  try {
    const b = await makeOgImage(pic, og.focus);
    return b instanceof Blob && b.size <= OG_MAX_BYTES ? b : null;
  } catch (e) {
    return null;                                   // the card works without a link-preview picture
  }
}

function promoteKey(info, key) {
  const next = { ...info, editKey: key, editUrl: info.slug ? editUrlFor(info.slug, key) : info.editUrl, savedAt: Date.now() };
  delete next.nextKey;
  return next;
}

// a key change whose answer was lost: find out which key works and remember that one
async function settleRotation(store, cardId, info) {
  if (!info || !info.nextKey || !info.slug) return info;
  const tryNew = await call('GET', 'cards/' + info.slug, { key: info.nextKey });
  if (tryNew.status === 200) {
    const next = promoteKey(info, info.nextKey);
    await store.savePublishInfo(cardId, next);
    return next;
  }
  if (tryNew.status === 404) {
    const tryOld = await call('GET', 'cards/' + info.slug, { key: info.editKey });
    if (tryOld.status === 200) {
      const next = { ...info };
      delete next.nextKey;
      await store.savePublishInfo(cardId, next);
      return next;
    }
  }
  return info;
}

/* ------------------------------------------------------------------ checkServer */

function positive(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fallback;
}

/**
 * Finds out how this copy of the app is hosted (GET api/health, 8 s timeout). Never rejects.
 * 'server': JSON {ok: true, publish: true} — "Get my invitation link" works.
 * 'static': no API (404, not JSON, or publish: false — then `reason` may say why) — helper mode.
 * 'offline': no answer, a timeout, or a 5xx error — say "No internet right now" and check again.
 * @returns {Promise<{mode: 'server'|'static'|'offline', needsCode: boolean, expireDays: number|null, maxFileMb: {photo: number, music: number}|null, reason?: string}>}
 */
export async function checkServer() {
  const r = await call('GET', 'health', { timeout: HEALTH_TIMEOUT_MS });
  const none = { needsCode: false, expireDays: null, maxFileMb: null };
  if (r.status === 0 || r.status >= 500) return { mode: 'offline', ...none };
  const d = r.data;
  if (r.status === 200 && d && d.ok === true && d.publish === true) {
    const mf = isObj(d.maxFileMb) ? d.maxFileMb : {};
    return {
      mode: 'server',
      needsCode: d.needsCode === true,
      expireDays: positive(d.expireDays, 120),
      maxFileMb: { photo: positive(mf.photo, 4), music: positive(mf.music, 15) },
    };
  }
  const out = { mode: 'static', ...none };
  if (d && typeof d.reason === 'string' && d.reason) out.reason = d.reason.slice(0, 200);
  return out;
}

/* ------------------------------------------------------------------ publishCard */

// creates the card on the server if needed: the new edit key is saved (pending) BEFORE the first POST
async function ensureRemoteCard(store, cardId, info, config, code) {
  if (info && info.slug && info.editKey) return info;
  let next = info && info.editKey ? { ...info, pending: true } : { editKey: randomKey(), pending: true, savedAt: Date.now() };
  delete next.slug;
  delete next.sent;                                // uploads to a card that no longer exists
  if (!(await store.savePublishInfo(cardId, next))) throw new ApiError(0, 'storage', MSG.storage);
  const body = { first: config.couple.first.name, second: config.couple.second.name };
  const r = await withRetries(() => call('POST', 'cards', { key: next.editKey, code, body }));
  if (r.status !== 201 && r.status !== 200) throw errorFrom(r);
  const d = r.data || {};
  if (!validSlug(d.slug)) throw new ApiError(r.status, 'server', MSG.server);
  next = {
    ...next, slug: d.slug, url: httpUrl(d.url), sendUrl: httpUrl(d.sendUrl),
    editUrl: editUrlFor(d.slug, next.editKey), pending: true, savedAt: Date.now(),
  };
  await store.savePublishInfo(cardId, next);       // if this fails, the same key gives the same slug next time
  return next;
}

// GET /api/cards/<slug>; null when a never-committed card was removed by the server (after 48 h)
async function fetchRemote(info) {
  const r = await withRetries(() => call('GET', 'cards/' + info.slug, { key: info.editKey }));
  if (r.status === 404 && info.pending) return null;
  if (r.status !== 200 || !r.data) throw errorFrom(r);
  return readCard(r.data);
}

/**
 * Uploads `items` ({name, key, blob?}) one at a time, 3 tries each. The server answers each with the SHA-256
 * of what it stored: kept in `ctx.sums` (named in the commit, so the server checks that exactly these bytes
 * go live) and — photos and song — in the publish info's `sent` (a later attempt then trusts the stored
 * copy instead of sending it again). `ctx.ogSent` records that og.jpg went up.
 * @param {{store: object, cardId: string, info: object, media: object, report: Function, sums: object}} ctx
 */
async function uploadAll(ctx, items, from, to) {
  const n = items.length;
  for (let i = 0; i < n; i++) {
    const item = items[i];
    const blob = item.blob || (await localBlob(ctx.media, item.key));
    if (!blob) {
      const song = item.key.startsWith('music:');
      throw new ApiError(400, 'invalid', song ? MSG.songMissing : MSG.photoMissing, { field: song ? 'music' : 'photos' });
    }
    const label = 'Sending ' + (i + 1) + ' of ' + n;
    const at = (bytes) => ctx.report(from + (to - from) * ((i + Math.min(1, bytes / Math.max(1, blob.size))) / n), label, { phase: 'upload', done: i, total: n });
    at(0);
    const r = await withRetries(() => upload('cards/' + ctx.info.slug + '/files/' + item.name, blob, { key: ctx.info.editKey, type: mediaType(item.name), onBytes: at }));
    if (r.status < 200 || r.status > 299) throw errorFrom(r);
    const sha = r.data && typeof r.data.sha256 === 'string' && SHA_RE.test(r.data.sha256) ? r.data.sha256 : '';
    if (item.name === 'og.jpg') ctx.ogSent = true;
    if (sha) ctx.sums[item.name] = sha;
    else delete ctx.sums[item.name];                       // a server that does not say: nothing to check
    if (sha && item.name !== 'og.jpg') await remember(ctx, item.name, sha);
    ctx.report(from + (to - from) * ((i + 1) / n), label, { phase: 'upload', done: i + 1, total: n });
  }
}

// notes in the publish info that this upload went through (`sent`: name → sha256, until the next commit)
async function remember(ctx, name, sha) {
  ctx.info = { ...ctx.info, sent: { ...(isObj(ctx.info.sent) ? ctx.info.sent : {}), [name]: sha } };
  await ctx.store.savePublishInfo(ctx.cardId, ctx.info);   // false (phone full): the next attempt sends it again
}

const idNumber = (id) => +String(id).slice(1);

// a state's well-formed photo entries by id
function photosById(st) {
  const out = new Map();
  for (const p of isObj(st) && Array.isArray(st.photos) ? st.photos : []) {
    if (isObj(p) && typeof p.id === 'string' && PHOTO_ID_RE.test(p.id) && !out.has(p.id)) out.set(p.id, p);
  }
  return out;
}

// a state's song entry, or null
function songOf(st) {
  const m = isObj(st) && isObj(st.music) ? st.music : null;
  return m && typeof m.id === 'string' && MUSIC_ID_RE.test(m.id) && typeof m.ext === 'string' ? m : null;
}

const samePhoto = (a, b) => a.sig === b.sig && a.w === b.w && a.h === b.h;
const sameSong = (a, b) => a.id === b.id && a.ext === b.ext && a.size === b.size && a.name === b.name;

/**
 * Names of the online card's files that already hold this phone's photos and song: the online version
 * (GET's committed state) has the same photo (id, sig, w, h) or song (id, ext, size, name). A file the live
 * card uses never changes on the server, so these need no upload and no check.
 * @returns {Set<string>}
 */
function liveSameFiles(state, remote) {
  const out = new Set();
  if (!remote.committed || !isObj(remote.state)) return out;
  const theirs = photosById(remote.state);
  for (const [id, p] of photosById(state)) {
    const t = theirs.get(id);
    if (t && samePhoto(p, t)) out.add('photos/' + id + '-800.jpg').add('photos/' + id + '-1600.jpg');
  }
  const a = songOf(state);
  const b = songOf(remote.state);
  if (a && b && sameSong(a, b)) out.add('music/' + a.id + '.' + a.ext);
  return out;
}

const mediaKeysOfId = (id) => (id[0] === 'p' ? ['photo:' + id + ':t', 'photo:' + id + ':s', 'photo:' + id + ':l'] : ['music:' + id]);

// every reference to a renamed photo or song id in a state, changed in place
function renameInState(state, map) {
  const ren = (id) => (typeof id === 'string' && Object.hasOwn(map, id) ? map[id] : id);
  if (Array.isArray(state.photos)) for (const p of state.photos) if (isObj(p)) p.id = ren(p.id);
  if (Array.isArray(state.cover)) for (let i = 0; i < state.cover.length; i++) state.cover[i] = ren(state.cover[i]);
  if (typeof state.invitePhoto === 'string') state.invitePhoto = ren(state.invitePhoto);
  for (const k of ['quotePhoto', 'closingPhoto']) {
    if (isObj(state[k])) for (const side of ['tall', 'wide']) if (typeof state[k][side] === 'string') state[k][side] = ren(state[k][side]);
  }
  for (const k of ['bride', 'groom']) if (isObj(state[k]) && typeof state[k].photo === 'string') state[k].photo = ren(state[k].photo);
  if (isObj(state.music)) state.music.id = ren(state.music.id);
}

/**
 * "Replace it with mine" (publishCard with force): photo and song ids are counted on each phone, so the
 * online version (saved by another phone) may use one of this phone's ids for another picture or song —
 * now, or in an earlier version whose files guests' browsers still keep (a day) and other phones still
 * point to. A live file never changes on the server, so such a photo or song gets a fresh id here, BEFORE
 * anything is sent: the online card stays exactly as it is until the commit, even if this attempt stops.
 * Renamed: a photo/song whose id the online state has with other content, or (not in the online state)
 * whose id is below the server's bound — the online `seq`, the online ids, and stored uploads this phone did
 * not make — unless the stored files of that id are this phone's own earlier upload (`sent`).
 * New ids start at max(seq, bound); `seq` is raised to that bound even when nothing is renamed, so later
 * ids never repeat one either. Media are copied to the new keys, then the caller's state object is changed in
 * place (the app keeps saving that object) and saved. The old keys are left for loadCard, which removes media
 * of ids the saved state no longer has: nothing on screen loses its picture, and a caller that still holds
 * the old ids loses nothing.
 * The bytes must be on this phone (a remote entry of the old name may hold another phone's file now): a
 * photo on the card or the song without them → ApiError 400 (photoMissing / songMissing); a photo not on
 * the card is then left as it is (it is not sent now).
 * @param {{store: object, cardId: string, state: object, media: object, config: object}} card
 * @returns {Promise<object|null>} {oldId: newId} ({} when only seq changed), or null when nothing changed
 */
async function freshIds({ store, cardId, state, media, config }, info, remote) {
  if (!remote.committed || !isObj(remote.state)) return null;         // nothing was ever online
  const theirs = photosById(remote.state);
  const theirSong = songOf(remote.state);
  const sent = isObj(info.sent) ? info.sent : {};
  const stored = new Set(remote.stored);
  let bound = Number.isInteger(remote.state.seq) && remote.state.seq > 0 ? remote.state.seq : 1;
  for (const id of theirs.keys()) bound = Math.max(bound, idNumber(id) + 1);
  if (theirSong) bound = Math.max(bound, idNumber(theirSong.id) + 1);
  for (const n of stored) {
    const m = /^(?:photos\/p([0-9]{1,4})-(?:800|1600)\.jpg|music\/m([0-9]{1,4})\.(?:mp3|m4a|aac))$/.exec(n);
    if (m && !SHA_RE.test(sent[n] || '')) bound = Math.max(bound, +(m[1] || m[2]) + 1);
  }
  const ownUpload = (names) => names.some((n) => stored.has(n) && SHA_RE.test(sent[n] || ''));
  const onCard = new Set(Object.keys(isObj(config.photos) ? config.photos : {}));
  const plan = [];
  for (const [id, p] of photosById(state)) {
    const t = theirs.get(id);
    if (!(t ? !samePhoto(p, t) : idNumber(id) < bound && !ownUpload(['photos/' + id + '-800.jpg', 'photos/' + id + '-1600.jpg']))) continue;
    if (media.isLocal('photo:' + id + ':s') && media.isLocal('photo:' + id + ':l')) plan.push(id);
    else if (onCard.has(id)) throw new ApiError(400, 'invalid', MSG.photoMissing, { field: 'photos' });
  }
  const song = songOf(state);
  if (song) {
    const same = theirSong && theirSong.id === song.id;
    if (same ? !sameSong(song, theirSong) : idNumber(song.id) < bound && !ownUpload(['music/' + song.id + '.' + song.ext])) {
      if (!media.isLocal('music:' + song.id)) throw new ApiError(400, 'invalid', MSG.songMissing, { field: 'music' });
      plan.push(song.id);
    }
  }
  const seq = Number.isInteger(state.seq) && state.seq > 0 ? state.seq : 1;
  let next = Math.max(seq, bound);
  if (!plan.length && next === seq) return null;
  if (next + plan.length > LIMITS.seq + 1) throw new ApiError(400, 'invalid', MSG.noMoreIds, { field: 'photos' });
  const renamed = {};
  for (const id of plan) renamed[id] = id[0] + next++;
  // 1. copy the media to the new keys (if that fails nothing else has changed)
  const made = [];
  for (const [from, to] of Object.entries(renamed)) {
    const a = mediaKeysOfId(from);
    const b = mediaKeysOfId(to);
    for (let i = 0; i < a.length; i++) {
      if (!media.isLocal(a[i])) continue;                                // a missing thumbnail is made again later
      const blob = await media.get(a[i]);
      if (!blob || !(await media.set(b[i], blob))) {
        for (const k of made) await media.delete(k);
        throw storageFull();
      }
      made.push(b[i]);
    }
  }
  // 2. the state, in place, then saved (if saving fails now, the app's next autosave of this object saves it)
  renameInState(state, renamed);
  state.seq = next;
  await store.saveCard(cardId, state);
  return renamed;
}

// a commit whose answer was lost may have gone through: the server then has our state at knownRev + 1.
// (A browser may also resend a commit by itself when a kept-alive connection closes without an
// answer; the resent copy then gets 409 'changed' although the first one was ours.)
async function committedAlready(info, body, knownRev) {
  const g = await call('GET', 'cards/' + info.slug, { key: info.editKey });
  if (g.status !== 200 || !g.data) return null;
  const c = readCard(g.data);
  if (!c.committed || c.rev !== knownRev + 1 || canon(c.state) !== canon(body.state)) return null;
  return { status: 200, data: { slug: c.slug, url: c.url, sendUrl: c.sendUrl, rev: c.rev, updatedAt: c.updatedAt, expiresAt: c.expiresAt } };
}

async function commit(info, body, knownRev) {
  const attempt = () => call('PUT', 'cards/' + info.slug, { key: info.editKey, body });
  let r = await attempt();
  let unsure = false;
  for (let i = 1; i < TRIES && retryable(r.status); i++) {
    unsure = true;
    await sleep(RETRY_DELAYS[i - 1]);
    const done = await committedAlready(info, body, knownRev);
    if (done) return done;
    r = await attempt();
  }
  const changed = r.status === 409 && r.data && r.data.code === 'changed';
  if (changed || (unsure && retryable(r.status))) {
    const done = await committedAlready(info, body, knownRev);
    if (done) return done;
  }
  return r;
}

// uploads what the server asked for in a 409 {code: 'missing'} (not stored, or stored with other bytes than
// the commit names); the new hashes go into ctx.sums, which the commit body shares. false when it asks for
// something unknown
async function uploadMissing(r, ctx) {
  const names = r.data && Array.isArray(r.data.missing) ? r.data.missing.filter((n) => typeof n === 'string') : [];
  const lookup = new Map(ctx.files.map((f) => [f.name, f]));
  const items = [];
  for (const name of names) {
    if (lookup.has(name)) items.push(lookup.get(name));
    else if (name === 'og.jpg' && ctx.og) {
      const blob = ctx.ogBlob || (await makeOg(ctx.media, ctx.og));
      if (!blob) return false;
      ctx.ogBlob = blob;
      items.push({ name, key: 'og', blob });
    } else return false;
  }
  if (!items.length) return false;
  await uploadAll(ctx, items, 0.93, 0.96);
  return true;
}

/**
 * Publishes a card, or saves changes to its link (SPEC §9.2 steps 1–5):
 * 1. validates (ApiError 400 'invalid' with `field` before anything is sent);
 * 2. first time: a new edit key is saved on the phone (pending) BEFORE POST /api/cards, so a
 *    retry with the same key gets the same slug;
 * 3. uploads, one at a time with 3 tries each (1 s, 3 s), the photos, song and og.jpg the online card
 *    does not already hold. Files the online version uses for the same photo/song are skipped (a live
 *    file never changes). A stored file this phone sent in an earlier attempt (publish info `sent`) is
 *    not sent again — the commit names its hash; any other stored file (e.g. another phone's unfinished
 *    upload under the same id) is sent again;
 * 4. commits {config, state (unused photos left out), baseRev, consent, og, files, force}; `og` says
 *    whether og.jpg belongs to this version (false lets the server delete an outdated one); `files` names
 *    the SHA-256 of every file this phone sent for it, so only exactly those bytes go live. A 409 'missing'
 *    uploads those files and retries once; a 409 'changed' throws ApiError;
 * 5. saves and returns the publish info.
 * `force: true` ("Replace it with mine", after a 409 'changed') commits over another phone's version.
 * Photo and song ids are counted per phone, so that version may use one of this phone's ids for another
 * picture or song: before anything is sent, those photos/songs get fresh ids (see freshIds) — the CALLER'S
 * STATE OBJECT IS CHANGED IN PLACE AND SAVED, and the result lists them as `renamed: {old: new}` (an ApiError
 * thrown after that carries `renamed` too). og.jpg is made again. Nothing online changes until the commit, so
 * an interrupted force leaves the online card as it was; trying again sends only what is still missing.
 * `onProgress(fraction 0–1, label, {phase, done?, total?})`. If the info cannot be saved on the
 * phone, the returned info has `unsaved: true` (show the private link at once).
 * Calls for the same card (also rotateKey / deleteCard) run one after another.
 * @param {{store: object, cardId: string, state: object, media: object, registry: object, publishCode?: string, consent?: boolean, force?: boolean, onProgress?: Function}} opts
 * @returns {Promise<{slug: string, url: string, sendUrl: string, editUrl: string, editKey: string, rev: number, hash: string, savedAt: number, updatedAt?: *, expiresAt?: *, og?: string, unsaved?: boolean, renamed?: object}>}
 */
export async function publishCard(opts = {}) {
  requireStore(opts.store);
  requireRegistry(opts.registry);
  requireCard(opts.cardId, opts.media);
  return oneAtATime(opts.cardId, () => publishNow(opts));
}

async function publishNow(opts) {
  const { store, cardId, state, media, registry, publishCode, consent, force, onProgress } = opts;
  const report = reporter(onProgress);
  let { config, sendState } = prepareCard(state, registry);
  const code = cleanCode(publishCode);
  let info = await settleRotation(store, cardId, await store.loadPublishInfo(cardId));
  const committedBefore = !!(info && info.slug && !info.pending && info.rev >= 1);
  if (!committedBefore && consent !== true) throw new ApiError(400, 'consent', MSG.consent);
  report(0.02, 'Getting ready', { phase: 'prepare' });

  info = await ensureRemoteCard(store, cardId, info, config, code);
  let remote = await fetchRemote(info);
  if (!remote) {
    info = await ensureRemoteCard(store, cardId, { ...info, slug: undefined }, config, code);
    remote = await fetchRemote(info);
    if (!remote) throw new ApiError(404, 'not_found', MSG.notFound);
  }
  if (!force && !info.pending && remote.rev !== info.rev) {
    throw new ApiError(409, 'changed', MSG.changed, { rev: remote.rev, updatedAt: remote.updatedAt === null ? undefined : remote.updatedAt });
  }
  const baseRev = info.pending ? remote.rev : info.rev;
  const forcing = force === true;
  // "Replace it with mine": this phone's ids that another phone may have used get fresh ones first
  const renamed = forcing ? await freshIds({ store, cardId, state, media, config }, info, remote) : null;
  if (renamed) ({ config, sendState } = prepareCard(state, registry));
  try {
    return await sendAndCommit({ store, cardId, state, media, consent, force, report, config, sendState, info, remote, baseRev, renamed });
  } catch (e) {
    // the state was changed in place before the error: the caller should show the new ids (and save them)
    if (renamed && Object.keys(renamed).length && e && typeof e === 'object') e.renamed = renamed;
    throw e;
  }
}

// steps 3–5 of publishCard: upload what the server lacks, commit (with `files`), save the publish info
async function sendAndCommit({ store, cardId, state, media, consent, force, report, config, sendState, info, remote, baseRev, renamed }) {
  const forcing = force === true;
  const ctx = { store, cardId, info, media, report, files: siteFileList(config), og: ogTarget(config), ogBlob: null, ogSent: false, sums: {} };
  const stored = new Set(remote.stored);
  const live = liveSameFiles(state, remote);
  const sent = isObj(info.sent) ? info.sent : {};
  const items = [];
  for (const f of ctx.files) {
    if (live.has(f.name) && stored.has(f.name)) continue;            // online for this very photo/song already
    if (stored.has(f.name) && SHA_RE.test(sent[f.name] || '')) ctx.sums[f.name] = sent[f.name];   // ours: checked at commit
    else items.push(f);
  }
  const og = ctx.og;
  // after another phone's save the stored og.jpg may be made from that phone's cover photo
  const ogUnsure = forcing && !info.pending && remote.rev !== info.rev;
  if (og && (!stored.has('og.jpg') || info.og !== og.sig || ogUnsure)) ctx.ogBlob = await makeOg(media, og);
  if (ctx.ogBlob) items.push({ name: 'og.jpg', key: 'og', blob: ctx.ogBlob });
  await uploadAll(ctx, items, 0.05, 0.92);

  report(0.93, 'Saving your card', { phase: 'commit' });
  // "og.jpg when the client says so": og true = og.jpg belongs to this version (the one just sent, named in
  // files, or the stored one); false = there is no current link-preview picture, so the server deletes it
  const ogCurrent = !!(og && (ctx.ogSent || (stored.has('og.jpg') && info.og === og.sig && !ogUnsure)));
  const body = { config, state: sendState, baseRev, consent: consent === true, og: ogCurrent, files: ctx.sums };
  if (forcing) body.force = true;
  let r = await commit(info, body, remote.rev);
  if (r.status === 409 && r.data && r.data.code === 'missing') {
    if (!(await uploadMissing(r, ctx))) throw errorFrom(r);
    r = await commit(info, body, remote.rev);
  }
  if (r.status !== 200 || !r.data) throw errorFrom(r);

  const d = r.data;
  const ogNow = body.og ? og.sig : '';
  const done = {
    slug: info.slug,
    url: httpUrl(d.url) || info.url || '',
    sendUrl: httpUrl(d.sendUrl) || info.sendUrl || '',
    editUrl: editUrlFor(info.slug, info.editKey),
    editKey: info.editKey,
    rev: Number.isInteger(d.rev) ? d.rev : baseRev + 1,
    hash: configHash(config),
    savedAt: Date.now(),
  };
  if (typeof d.updatedAt === 'string' || typeof d.updatedAt === 'number') done.updatedAt = d.updatedAt;
  if (typeof d.expiresAt === 'string' || typeof d.expiresAt === 'number') done.expiresAt = d.expiresAt;
  done.og = ogNow;                                  // same field order as the copy saved on the phone
  if (!(await store.savePublishInfo(cardId, done))) done.unsaved = true;
  if (renamed && Object.keys(renamed).length) done.renamed = renamed;
  report(1, 'Done', { phase: 'done' });
  return done;
}

/* ------------------------------------------------------------------ openPublishedCard */

async function localCopy(store, slug, fresh, registry) {
  const infos = await store.listPublishInfo();
  for (const info of infos) {
    if (info.slug !== slug) continue;
    const loaded = await store.loadCard(info.id, { registry });
    if (loaded) return { cardId: info.id, old: loaded.state, created: false };
  }
  return { cardId: await store.createCard(fresh), old: null, created: true };
}

async function needOk(promise) {
  if (!(await promise)) throw storageFull();
}

// photos: -800.jpg downloaded now, -1600.jpg registered as remote; the song is remote too
async function bringMedia(media, slug, fresh, old, report) {
  const oldPhotos = new Map((old && Array.isArray(old.photos) ? old.photos : []).map((p) => [p.id, p]));
  const freshIds = new Set(fresh.photos.map((p) => p.id));
  for (const id of oldPhotos.keys()) {
    if (!freshIds.has(id)) for (const v of ['t', 's', 'l']) await media.delete('photo:' + id + ':' + v);
  }
  const n = fresh.photos.length;
  for (let i = 0; i < n; i++) {
    const p = fresh.photos[i];
    const key = (v) => 'photo:' + p.id + ':' + v;
    const large = publishedFileUrl(slug, 'photos/' + p.id + '-1600.jpg');
    report(0.05 + 0.75 * (i / Math.max(1, n)), 'Downloading photo ' + (i + 1) + ' of ' + n, { phase: 'download', done: i, total: n });
    const o = oldPhotos.get(p.id);
    if (o && o.sig === p.sig && o.w === p.w && o.h === p.h && media.isLocal(key('s'))) {
      if (!media.has(key('l'))) await needOk(media.setRemote(key('l'), large));
      continue;                                    // the same photo is already on this phone
    }
    const got = await downloadMedia(publishedFileUrl(slug, 'photos/' + p.id + '-800.jpg'), key('s'));
    if (got.gone) {
      for (const v of ['t', 's', 'l']) await media.delete(key(v));   // reconcile() drops it below
      continue;
    }
    if (!got.blob) throw errorFrom({ status: got.status });
    await needOk(media.set(key('s'), got.blob));
    await media.delete(key('t'));
    await needOk(media.setRemote(key('l'), large));
  }
  const om = old && old.music;
  const m = fresh.music;
  if (om && (!m || om.id !== m.id)) await media.delete('music:' + om.id);
  if (m) {
    const same = om && om.id === m.id && om.ext === m.ext && om.size === m.size && media.has('music:' + m.id);
    if (!same) await needOk(media.setRemote('music:' + m.id, publishedFileUrl(slug, 'music/' + m.id + '.' + m.ext)));
  }
}

/**
 * Opens a published card from its private link on this phone: GET the saved state, then make
 * a new local card — or update the local card that already has this slug (its state is
 * replaced by the published one). Every photo's -800.jpg is downloaded (thumbnails made with
 * ensureThumbs); -1600.jpg and the song are registered as remote entries, downloaded only
 * when a backup needs them. Nothing is written to the server. Saves the publish info.
 * @param {{store: object, slug: string, editKey: string, registry: object, onProgress?: Function}} opts
 * @returns {Promise<{cardId: string, dropped: {photos: number, music: boolean}}>}
 */
export async function openPublishedCard(opts = {}) {
  const { store, slug, editKey, registry, onProgress } = opts;
  requireStore(store);
  requireRegistry(registry);
  if (!validSlug(slug) || !validKey(editKey)) throw new ApiError(400, 'invalid', MSG.badLink);
  const report = reporter(onProgress);
  report(0.02, 'Opening your card', { phase: 'open' });
  const r = await withRetries(() => call('GET', 'cards/' + slug, { key: editKey }));
  if (r.status !== 200 || !r.data) throw errorFrom(r);
  const remote = readCard(r.data);
  if (!remote.committed || !remote.state) throw new ApiError(404, 'not_found', MSG.notPublished);
  const fresh = normalizeState(remote.state, { registry }).state;

  const { cardId, old, created } = await localCopy(store, slug, fresh, registry);
  const media = store.media(cardId);
  await media.ready;
  try {
    await bringMedia(media, slug, fresh, old, report);
  } catch (e) {
    if (created) await store.removeCard(cardId);
    throw e;
  }
  const result = reconcile(fresh, (k) => media.has(k));
  await ensureThumbs(result.state, media, (id, done, total) =>
    report(0.82 + 0.16 * (done / Math.max(1, total)), 'Preparing photos ' + done + ' of ' + total, { phase: 'thumbs', done, total }));
  await store.saveCard(cardId, result.state);

  const config = validateConfig(toEngineConfig(result.state, { registry, mode: 'site' }), { registry, mode: 'site' }).config;
  const og = ogTarget(config);
  const info = {
    slug, url: remote.url, sendUrl: remote.sendUrl, editUrl: editUrlFor(slug, editKey), editKey,
    rev: remote.rev, hash: configHash(config), savedAt: Date.now(),
    og: og && remote.stored.includes('og.jpg') ? og.sig : '',
  };
  if (remote.updatedAt !== null) info.updatedAt = remote.updatedAt;
  if (remote.expiresAt !== null) info.expiresAt = remote.expiresAt;
  await store.savePublishInfo(cardId, info);
  report(1, 'Done', { phase: 'done' });
  return { cardId, dropped: result.dropped };
}

/* ------------------------------------------------------------------ checkLatest, deleteCard, rotateKey */

/**
 * The online card's revision and last change (to offer "Load the latest version").
 * @param {{slug: string, editKey: string}} opts
 * @returns {Promise<{rev: number, updatedAt: *}>}
 */
export async function checkLatest({ slug, editKey } = {}) {
  if (!validSlug(slug) || !validKey(editKey)) throw new ApiError(400, 'invalid', MSG.badLink);
  const r = await call('GET', 'cards/' + slug, { key: editKey, timeout: LATEST_TIMEOUT_MS });
  if (r.status !== 200 || !r.data) throw errorFrom(r);
  const c = readCard(r.data);
  return { rev: c.rev, updatedAt: c.updatedAt };
}

// downloads the remote entries (published -1600.jpg, song) so the phone keeps a complete card
async function keepMediaLocal(store, cardId) {
  let media;
  try {
    media = store.media(cardId);
  } catch (e) {
    return;
  }
  await media.ready;
  for (const key of media.keys()) {
    if (media.isLocal(key)) continue;
    const got = await downloadMedia(media.url(key), key);
    if (got.gone) continue;                        // the server no longer has it anyway
    if (!got.blob) throw errorFrom({ status: got.status });
    await needOk(media.set(key, got.blob));
  }
}

/**
 * Removes the card from the internet (DELETE) and forgets its publish info. The card stays on
 * this phone: published files it only had as remote entries are downloaded first.
 * A 404 means the card is already gone — or this phone's key is outdated (a new private link was
 * made on another phone): then the card's public page still answers, and ApiError 'not_found' is
 * thrown with the info kept.
 * @param {{store: object, cardId: string}} opts
 * @returns {Promise<void>}
 */
export async function deleteCard({ store, cardId } = {}) {
  requireStore(store);
  return oneAtATime(cardId, () => deleteNow(store, cardId));
}

async function deleteNow(store, cardId) {
  let info = await store.loadPublishInfo(cardId);
  if (!info) return;
  if (!info.slug || !info.editKey) {
    await store.removePublishInfo(cardId);
    return;
  }
  info = await settleRotation(store, cardId, info);
  await keepMediaLocal(store, cardId);
  let r = await call('DELETE', 'cards/' + info.slug, { key: info.editKey });
  let unsure = false;
  for (let i = 1; i < TRIES && retryable(r.status); i++) {
    unsure = true;
    await sleep(RETRY_DELAYS[i - 1]);
    r = await call('DELETE', 'cards/' + info.slug, { key: info.editKey });
  }
  let gone = r.status === 410 || (r.status === 404 && (unsure || info.pending));
  if (r.status === 404 && !gone) gone = await publicPageGone(info.slug);
  if (!(r.status >= 200 && r.status <= 299) && !gone) throw errorFrom(r);
  await store.removePublishInfo(cardId);
}

/**
 * After a DELETE answered 404 the key may be outdated (a new private link was made elsewhere) or the
 * card already deleted (e.g. a DELETE the browser resent after the first one went through): the
 * published card tells. Asks for c/<slug>/template.css — one of the few files of a card the server also
 * serves on the builder's own address when cards have their own (CARD_BASE_URL); the builder's CSP
 * (connect-src 'self') would block a redirect to the card address. It answers like every file of the card:
 * 404 (deleted, never published) or 410 (switched off, expired) → gone. No answer → ApiError offline.
 * @param {string} slug
 * @returns {Promise<boolean>}
 */
async function publicPageGone(slug) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), LATEST_TIMEOUT_MS);
  try {
    const res = await fetch(publishedFileUrl(slug, 'template.css'), { method: 'HEAD', signal: ctl.signal, cache: 'no-store', credentials: 'same-origin' });
    return res.status === 404 || res.status === 410;
  } catch (e) {
    throw new ApiError(0, 'offline', MSG.offline);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Makes a new private link: a new key from the phone replaces the old one on the server (the
 * old link stops working). The new key is saved (as `nextKey`) before the request, so a lost
 * answer can be sorted out later. Returns the new publish info (new `editKey`, `editUrl`).
 * @param {{store: object, cardId: string}} opts
 * @returns {Promise<object>}
 */
export async function rotateKey({ store, cardId } = {}) {
  requireStore(store);
  return oneAtATime(cardId, () => rotateNow(store, cardId));
}

async function rotateNow(store, cardId) {
  let info = await store.loadPublishInfo(cardId);
  if (!info || !info.slug || !info.editKey || info.pending) throw new ApiError(404, 'not_found', MSG.noLink);
  info = await settleRotation(store, cardId, info);
  const before = { ...info };
  delete before.nextKey;
  const newKey = randomKey();
  let r = { status: 0 };
  for (let i = 0; i < TRIES; i++) {
    if (i) await sleep(RETRY_DELAYS[i - 1]);
    if (!(await store.savePublishInfo(cardId, { ...before, nextKey: newKey }))) throw new ApiError(0, 'storage', MSG.storage);
    r = await call('POST', 'cards/' + before.slug + '/key', { key: before.editKey, body: { newKey } });
    if (r.status >= 200 && r.status <= 299) break;
    // any other answer may hide a change that did happen (a lost answer, or a copy of the request
    // resent by the browser that the server refused because the old key had already stopped working)
    const settled = await settleRotation(store, cardId, { ...before, nextKey: newKey });
    if (settled.editKey === newKey) return settled;
    if (!retryable(r.status)) break;
  }
  if (r.status >= 200 && r.status <= 299) {
    const next = promoteKey(before, newKey);
    if (!(await store.savePublishInfo(cardId, next))) next.unsaved = true;
    return next;
  }
  throw errorFrom(r);      // settleRotation forgot the new key only if the old one is known to still work
}

/* ------------------------------------------------------------------ parseEditLink */

/**
 * Finds the private link in pasted text (e.g. a forwarded WhatsApp message):
 * "…?edit=<slug>#key=<43-character key>" (also with "%23key=" or "&key="). The slug is
 * lower-cased and checked; null when no complete private link is found.
 * @param {string} text
 * @returns {{slug: string, key: string}|null}
 */
export function parseEditLink(text) {
  if (typeof text !== 'string' || !text) return null;
  for (const token of text.slice(0, 20000).split(/[\s<>"'`]+/)) {
    const e = /[?&]edit=([A-Za-z0-9-]{1,64})(?=[&#]|%23|$)/.exec(token);
    if (!e) continue;
    const k = /(?:#|%23|&)key(?:=|%3[Dd])([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/.exec(token.slice(e.index));
    const slug = e[1].toLowerCase();
    if (k && SLUG_RE.test(slug)) return { slug, key: k[1] };
  }
  return null;
}
