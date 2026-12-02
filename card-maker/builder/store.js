/* Wedding Card Maker — the device store (CORE-2, SPEC §9.2).
   Every card made on this phone lives in IndexedDB "wedding-card-maker" (v1):
     cards     card id → {id, state, title, updatedAt}
     media     "<cardId>/<mediaKey>" → Blob, {type, buf} (ArrayBuffer copy) or {remote: url}
     publish   card id → publish info (edit key, slug, links …) — kept when a card is removed
     settings  key → any value ('currentCard', 'publishCode', 'lastBackup:<id>' …)
   Robustness: a 1-byte Blob is stored and read back when the store opens; when that fails,
   media are stored as ArrayBuffer records instead. InvalidStateError / UnknownError make the
   store reopen the database once and retry; if that fails too, it carries on in memory
   (`persistent` becomes false — nothing survives a reload, the UI asks for a backup).
   Writes resolve false instead of throwing (quota included). */

import { normalizeState, reconcile, deriveTitle } from './state.js';
import { sniffImage, sniffAudio, AUDIO_OK, AUDIO_TYPE } from './sniff.js';

const DB_NAME = 'wedding-card-maker';
const DB_VERSION = 1;
const STORE_NAMES = ['cards', 'media', 'publish', 'settings'];
const OPEN_TIMEOUT_MS = 6000;
const FETCH_TIMEOUT_MS = 60000;
const PROBE_KEY = '~probe';
const CARD_ID_RE = /^c[0-9a-z]{12}$/;
const MEDIA_KEY_RE = /^[a-z]{1,16}:[A-Za-z0-9_.:-]{1,64}$/;
const SLUG_RE = /^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/;
const KEY_RE = /^[A-Za-z0-9_-]{43}$/;
const RETRYABLE = new Set(['InvalidStateError', 'UnknownError']);
const MB = 1024 * 1024;
const REMOTE_MAX_BYTES = { photo: 4 * MB, music: 15 * MB, other: 16 * MB };
const ID_CHARS = '0123456789abcdefghijklmnopqrstuvwxyz';

const QUOTA_MESSAGE = 'Your phone is out of space for these photos. Free some space or remove photos — your typed details are still saved.';
const COPY_MESSAGE = 'This card could not be copied on this phone. Please save a backup copy, then try again.';

/** A store problem with a friendly `message` (shown as is) and a `code`: 'quota' | 'failed'. */
export class StoreError extends Error {
  /**
   * @param {'quota'|'failed'} code
   * @param {string} message friendly sentence
   */
  constructor(code, message) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

// the IndexedDB connection is unusable even after reopening it once: carry on in memory
class BrokenStore extends Error {
  constructor(cause) {
    super('The storage of this browser stopped working.');
    this.name = 'BrokenStore';
    this.cause = cause;
  }
}

const noop = () => {};
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function isQuota(e) {
  return !!e && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED' || e.code === 22);
}

function copyValue(v) {
  return typeof structuredClone === 'function' ? structuredClone(v) : JSON.parse(JSON.stringify(v));
}

/* ------------------------------------------------------------------ IndexedDB plumbing */

// runs body(objectStores, setResult) inside one transaction; resolves with the result once it commits
function txRun(db, names, mode, body) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(names, mode);
    } catch (e) {
      reject(e);
      return;
    }
    let result;
    let failure = null;
    tx.oncomplete = () => resolve(result);
    tx.onerror = (ev) => { if (!failure) failure = (ev && ev.target && ev.target.error) || tx.error; };
    tx.onabort = () => reject(tx.error || failure || new DOMException('Saving was interrupted.', 'AbortError'));
    try {
      body(names.map((n) => tx.objectStore(n)), (v) => { result = v; });
    } catch (e) {
      failure = e;
      try { tx.abort(); } catch (e2) { /* the transaction already ended */ }
      reject(e);
    }
  });
}

function openDb() {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (err, db) => {
      if (settled) {
        if (db) try { db.close(); } catch (e) { /* ignore */ }
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(db);
    };
    timer = setTimeout(() => finish(new DOMException('Opening the storage took too long.', 'TimeoutError')), OPEN_TIMEOUT_MS);
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (e) {
      finish(e);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const n of STORE_NAMES) if (!db.objectStoreNames.contains(n)) db.createObjectStore(n);
    };
    req.onsuccess = () => {
      const db = req.result;
      if (!STORE_NAMES.every((n) => db.objectStoreNames.contains(n))) {
        try { db.close(); } catch (e) { /* ignore */ }
        finish(new DOMException('The storage of this browser is damaged.', 'NotFoundError'));
        return;
      }
      finish(null, db);
    };
    req.onerror = () => finish(req.error || new DOMException('The storage could not be opened.', 'UnknownError'));
  });
}

function prefixRange(prefix) {
  return IDBKeyRange.bound(prefix, prefix + '￿');
}

class IdbBackend {
  constructor(db) {
    this.persistent = true;
    this.blobs = true;              // false: media are written as {type, buf} records
    this.db = null;
    this._attach(db);
  }

  static async open() {
    if (typeof indexedDB === 'undefined' || !indexedDB) throw new Error('IndexedDB is not available');
    let db;
    try {
      db = await openDb();
    } catch (e) {
      if (!RETRYABLE.has(e && e.name)) throw e;
      db = await openDb();          // once more (Safari / private windows sometimes fail the first time)
    }
    const backend = new IdbBackend(db);
    backend.blobs = await backend._probeBlobs();
    return backend;
  }

  _attach(db) {
    this.db = db;
    db.onversionchange = () => {
      try { db.close(); } catch (e) { /* ignore */ }
      if (this.db === db) this.db = null;
    };
    db.onclose = () => { if (this.db === db) this.db = null; };
  }

  async _reopen() {
    const old = this.db;
    this.db = null;
    if (old) try { old.close(); } catch (e) { /* ignore */ }
    try {
      this._attach(await openDb());
    } catch (e) {
      throw new BrokenStore(e);
    }
  }

  // one transaction; on InvalidStateError/UnknownError the database is reopened once and the work retried
  async run(names, mode, body, { retry = true } = {}) {
    if (!this.db) await this._reopen();
    try {
      return await txRun(this.db, names, mode, body);
    } catch (e) {
      if (!retry || !RETRYABLE.has(e && e.name)) throw e;
      await this._reopen();
      try {
        return await txRun(this.db, names, mode, body);
      } catch (e2) {
        throw RETRYABLE.has(e2 && e2.name) ? new BrokenStore(e2) : e2;
      }
    }
  }

  async _probeBlobs() {
    let ok = false;
    try {
      const blob = new Blob([new Uint8Array([0x57])], { type: 'application/octet-stream' });
      await this.run(['media'], 'readwrite', ([s]) => { s.put(blob, PROBE_KEY); }, { retry: false });
      const back = await this.get('media', PROBE_KEY, { retry: false });
      if (back instanceof Blob && back.size === 1) ok = new Uint8Array(await back.arrayBuffer())[0] === 0x57;
    } catch (e) {
      ok = false;
    }
    try {
      await this.run(['media'], 'readwrite', ([s]) => { s.delete(PROBE_KEY); }, { retry: false });
    } catch (e) { /* ignore */ }
    return ok;
  }

  get(store, key, opts) {
    return this.run([store], 'readonly', ([s], set) => {
      const r = s.get(key);
      r.onsuccess = () => set(r.result);
    }, opts);
  }

  put(store, key, value, opts) {
    return this.run([store], 'readwrite', ([s]) => { s.put(value, key); }, opts);
  }

  del(store, key) {
    return this.run([store], 'readwrite', ([s]) => { s.delete(key); });
  }

  delPrefix(store, prefix) {
    return this.run([store], 'readwrite', ([s]) => { s.delete(prefixRange(prefix)); });
  }

  // every {key, value} of a store (cards, publish), read with a cursor
  all(store) {
    return this.run([store], 'readonly', ([s], set) => {
      const rows = [];
      set(rows);
      const r = s.openCursor();
      r.onsuccess = () => {
        const c = r.result;
        if (!c) return;
        if (typeof c.key === 'string' && c.key !== PROBE_KEY) rows.push({ key: c.key, value: c.value });
        c.continue();
      };
    });
  }

  // calls fn(key, value) for each record whose key starts with prefix (one value at a time)
  each(store, prefix, fn) {
    return this.run([store], 'readonly', ([s]) => {
      const r = s.openCursor(prefixRange(prefix));
      r.onsuccess = () => {
        const c = r.result;
        if (!c) return;
        fn(c.key, c.value);
        c.continue();
      };
    });
  }

  close() {
    if (this.db) try { this.db.close(); } catch (e) { /* ignore */ }
    this.db = null;
  }
}

class MemoryBackend {
  constructor() {
    this.persistent = false;
    this.blobs = true;
    this.maps = new Map(STORE_NAMES.map((n) => [n, new Map()]));
  }

  async get(store, key) {
    const v = this.maps.get(store).get(key);
    return v === undefined ? undefined : copyValue(v);
  }

  async put(store, key, value) {
    this.maps.get(store).set(key, copyValue(value));
  }

  async del(store, key) {
    this.maps.get(store).delete(key);
  }

  async delPrefix(store, prefix) {
    const m = this.maps.get(store);
    for (const k of [...m.keys()]) if (k.startsWith(prefix)) m.delete(k);
  }

  async all(store) {
    return [...this.maps.get(store)].map(([key, value]) => ({ key, value: copyValue(value) }));
  }

  async each(store, prefix, fn) {
    for (const [k, v] of [...this.maps.get(store)]) if (k.startsWith(prefix)) fn(k, v);
  }

  close() {}
}

/* ------------------------------------------------------------------ media records */

// a stored media value → {blob, remote} (null when unreadable)
function decodeMedia(value) {
  if (value instanceof Blob) return { blob: value, remote: null };
  if (!isObj(value)) return null;
  if (value.buf instanceof ArrayBuffer) {
    return { blob: new Blob([value.buf], { type: typeof value.type === 'string' ? value.type : '' }), remote: null };
  }
  if (typeof value.remote === 'string' && value.remote) return { blob: null, remote: value.remote };
  return null;
}

function validMediaKey(key) {
  return typeof key === 'string' && MEDIA_KEY_RE.test(key);
}

// an http(s) URL on this site (remote entries are only ever our own server's published files)
function remoteUrl(url) {
  if (typeof url !== 'string' || !url || url.length > 2000) return '';
  let u;
  try {
    u = typeof location !== 'undefined' ? new URL(url, location.href) : new URL(url);
  } catch (e) {
    return '';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
  if (typeof location !== 'undefined' && u.origin !== location.origin) return '';
  return u.href;
}

function mediaKind(key) {
  if (key.startsWith('photo:')) return 'photo';
  if (key.startsWith('music:')) return 'music';
  return 'other';
}

// downloads a remote entry; photos must be JPEG, songs mp3/m4a/aac (typed by their bytes)
async function fetchRemote(url, key) {
  const kind = mediaKind(key);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: ctl.signal, credentials: 'same-origin' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.size || blob.size > REMOTE_MAX_BYTES[kind]) return null;
    const head = new Uint8Array(await blob.slice(0, 4096).arrayBuffer());
    if (kind === 'photo') return sniffImage(head) === 'jpeg' ? new Blob([blob], { type: 'image/jpeg' }) : null;
    if (kind === 'music') {
      const ext = sniffAudio(head);
      return AUDIO_OK.includes(ext) ? new Blob([blob], { type: AUDIO_TYPE[ext] }) : null;
    }
    return blob;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function toEntries(map) {
  let list = [];
  if (map instanceof Map) list = [...map];
  else if (Array.isArray(map)) list = map.filter((x) => Array.isArray(x) && x.length === 2);
  else if (isObj(map)) list = Object.keys(map).map((k) => [k, map[k]]);
  return list.filter(([k, v]) => validMediaKey(k) && v instanceof Blob);
}

/* ------------------------------------------------------------------ MediaStore */

/**
 * The photos and song of one card (keys like 'photo:p4:t|s|l' and 'music:m9').
 * Made by `store.media(id)` / `store.loadCard(id)`; never constructed directly.
 * Local entries are Blobs kept on the phone; remote entries are files of the published
 * card that are downloaded (and then kept) only when `get()` needs them.
 * `has`, `isLocal`, `url` and `keys` answer from an index that is complete once `ready`
 * has resolved (loadCard waits for it). Writes run one after another and resolve false on failure.
 */
class MediaStore {
  constructor(store, cardId) {
    this._store = store;
    this._prefix = cardId + '/';
    this._index = new Map();       // key → {blob: Blob|null, remote: string|null}
    this._urls = new Map();        // key → object URL of the local Blob
    this._fetching = new Map();    // key → Promise<Blob|null>
    this._chain = Promise.resolve();
    this._loadedFrom = null;
    this.lastError = null;
    /** Resolves (never rejects) once the index of stored media has been read. */
    this.ready = this._load();
  }

  /** false when nothing written here survives a reload (memory-only store). */
  get persistent() {
    return this._store.persistent;
  }

  async _load() {
    try {
      await this._store._do((b) => {
        this._index.clear();
        this._loadedFrom = b;
        return b.each('media', this._prefix, (key, value) => {
          const entry = decodeMedia(value);
          const k = key.slice(this._prefix.length);
          if (entry && validMediaKey(k)) this._index.set(k, entry);
        });
      });
    } catch (e) {
      this._loadedFrom = null;
    }
  }

  _serial(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.then(noop, noop);
    return run;
  }

  _revoke(key) {
    const u = this._urls.get(key);
    if (u) {
      try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ }
      this._urls.delete(key);
    }
  }

  _replace(key, entry) {
    this._revoke(key);
    if (entry) this._index.set(key, entry);
    else this._index.delete(key);
  }

  _releaseAll() {
    for (const k of [...this._urls.keys()]) this._revoke(k);
    this._index.clear();
  }

  /**
   * The Blob for a key: a local one at once; a remote one is downloaded, checked (photos must
   * be JPEG, songs mp3/m4a/aac), kept on the phone and returned. null when missing or when
   * the download fails.
   * @param {string} key
   * @returns {Promise<Blob|null>}
   */
  async get(key) {
    await this.ready;
    const entry = this._index.get(key);
    if (!entry) return null;
    if (entry.blob) return entry.blob;
    if (!entry.remote) return null;
    if (!this._fetching.has(key)) {
      const job = this._download(key, entry.remote).finally(() => this._fetching.delete(key));
      this._fetching.set(key, job);
    }
    return this._fetching.get(key);
  }

  async _download(key, url) {
    const blob = await fetchRemote(url, key);
    if (!blob) return null;
    const now = this._index.get(key);
    if (now && !now.blob && now.remote === url) await this.set(key, blob);   // if this fails it simply stays remote
    return blob;
  }

  /**
   * Stores a Blob under a key (replacing what was there). Resolves false when it could not be
   * saved (the phone is full, …); the previous entry is then kept.
   * @param {string} key e.g. 'photo:p4:s'
   * @param {Blob} blob
   * @returns {Promise<boolean>}
   */
  set(key, blob) {
    return this._serial(async () => {
      await this.ready;
      if (!validMediaKey(key) || !(blob instanceof Blob)) return false;
      try {
        await this._store._putMedia(this._prefix + key, blob);
      } catch (e) {
        this.lastError = e;
        return false;
      }
      this._replace(key, { blob, remote: null });
      return true;
    });
  }

  /**
   * Registers a file of the published card as a remote entry (http(s), this site only).
   * `has(key)` is then true, `isLocal(key)` false, `url(key)` the address.
   * @param {string} key
   * @param {string} url
   * @returns {Promise<boolean>}
   */
  setRemote(key, url) {
    return this._serial(async () => {
      await this.ready;
      const href = remoteUrl(url);
      if (!validMediaKey(key) || !href) return false;
      try {
        await this._store._do((b) => b.put('media', this._prefix + key, { remote: href }));
      } catch (e) {
        this.lastError = e;
        return false;
      }
      this._replace(key, { blob: null, remote: href });
      return true;
    });
  }

  /**
   * True when the key's Blob is on this phone (not only on the server).
   * @param {string} key
   * @returns {boolean}
   */
  isLocal(key) {
    const e = this._index.get(key);
    return !!(e && e.blob);
  }

  /**
   * True when the key exists, on the phone or as a remote entry.
   * @param {string} key
   * @returns {boolean}
   */
  has(key) {
    return this._index.has(key);
  }

  /**
   * Removes an entry (and its object URL).
   * @param {string} key
   * @returns {Promise<boolean>}
   */
  delete(key) {
    return this._serial(async () => {
      await this.ready;
      if (typeof key !== 'string') return false;
      try {
        await this._store._do((b) => b.del('media', this._prefix + key));
      } catch (e) {
        this.lastError = e;
        return false;
      }
      this._replace(key, null);
      return true;
    });
  }

  /**
   * A URL to show the entry: a cached object URL of the local Blob, else the remote address,
   * else ''. The object URL stays the same until the entry changes or is deleted.
   * @param {string} key
   * @returns {string}
   */
  url(key) {
    const e = this._index.get(key);
    if (!e) return '';
    if (!e.blob) return e.remote || '';
    let u = this._urls.get(key);
    if (!u) {
      try {
        u = URL.createObjectURL(e.blob);
      } catch (err) {
        return '';
      }
      this._urls.set(key, u);
    }
    return u;
  }

  /**
   * Every key of this card (local and remote).
   * @returns {string[]}
   */
  keys() {
    return [...this._index.keys()];
  }

  /**
   * Replaces all media of this card with the given Blobs (e.g. importZip's `media` Map).
   * Resolves false when some could not be saved.
   * @param {Map<string, Blob>|Object<string, Blob>|Array<[string, Blob]>} map
   * @returns {Promise<boolean>}
   */
  replaceAll(map) {
    return this._serial(async () => {
      await this.ready;
      const entries = toEntries(map);
      try {
        await this._store._do((b) => b.delPrefix('media', this._prefix));
      } catch (e) {
        this.lastError = e;
        return false;
      }
      this._releaseAll();
      let ok = true;
      for (const [key, blob] of entries) {
        try {
          await this._store._putMedia(this._prefix + key, blob);
          this._index.set(key, { blob, remote: null });
        } catch (e) {
          this.lastError = e;
          ok = false;
        }
      }
      return ok;
    });
  }

  /**
   * Removes every entry of this card.
   * @returns {Promise<boolean>}
   */
  clear() {
    return this._serial(async () => {
      await this.ready;
      try {
        await this._store._do((b) => b.delPrefix('media', this._prefix));
      } catch (e) {
        this.lastError = e;
        return false;
      }
      this._releaseAll();
      return true;
    });
  }
}

/* ------------------------------------------------------------------ publish info, ids, registry */

const INFO_URLS = ['url', 'sendUrl', 'editUrl'];
const INFO_TEXTS = ['updatedAt', 'expiresAt', 'og'];
const SENT_NAME_RE = /^(?:photos\/p[0-9]{1,4}-(?:800|1600)\.jpg|music\/m[0-9]{1,4}\.(?:mp3|m4a|aac))$/;
const SENT_MAX = 250;

// keeps only the known publish-info fields, each with a sane type
function cleanInfo(info) {
  if (!isObj(info)) return null;
  const out = {};
  if (typeof info.slug === 'string' && SLUG_RE.test(info.slug)) out.slug = info.slug;
  for (const k of INFO_URLS) {
    if (typeof info[k] === 'string' && info[k].length <= 2000 && /^https?:\/\//i.test(info[k])) out[k] = info[k];
  }
  for (const k of ['editKey', 'nextKey']) if (typeof info[k] === 'string' && KEY_RE.test(info[k])) out[k] = info[k];
  if (Number.isInteger(info.rev) && info.rev >= 0) out.rev = info.rev;
  if (typeof info.hash === 'string' && /^[0-9a-f]{8}$/.test(info.hash)) out.hash = info.hash;
  if (typeof info.savedAt === 'number' && Number.isFinite(info.savedAt)) out.savedAt = info.savedAt;
  if (info.pending === true) out.pending = true;
  for (const k of INFO_TEXTS) {
    const v = info[k];
    if ((typeof v === 'string' && v.length <= 200) || (typeof v === 'number' && Number.isFinite(v))) out[k] = v;
  }
  // `sent`: files this phone uploaded since its last commit ({upload name: sha256 the server answered}, api.js),
  // so a save that stopped half-way does not send them again
  if (isObj(info.sent)) {
    const sent = {};
    let n = 0;
    for (const name of Object.keys(info.sent)) {
      const sha = info.sent[name];
      if (n < SENT_MAX && SENT_NAME_RE.test(name) && typeof sha === 'string' && /^[0-9a-f]{64}$/.test(sha)) {
        sent[name] = sha;
        n++;
      }
    }
    if (n) out.sent = sent;
  }
  return out;
}

function newCardId() {
  let id = 'c';
  while (id.length < 13) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    for (const b of bytes) {
      if (b < 252 && id.length < 13) id += ID_CHARS[b % 36];     // 252 = 7 × 36: no bias
    }
  }
  return id;
}

function cleanTitle(t) {
  return typeof t === 'string' && t.trim() ? t.slice(0, 200) : 'Wedding card';
}

// the media keys a state refers to (orphans are everything else)
function mediaKeysOf(state) {
  const keys = new Set();
  const photos = isObj(state) && Array.isArray(state.photos) ? state.photos : [];
  for (const p of photos) {
    if (isObj(p) && typeof p.id === 'string') for (const v of ['t', 's', 'l']) keys.add('photo:' + p.id + ':' + v);
  }
  if (isObj(state) && isObj(state.music) && typeof state.music.id === 'string') keys.add('music:' + state.music.id);
  return keys;
}

let registryJob = null;
// templates/templates.json next to the app (used when loadCard is given no registry)
function defaultRegistry() {
  if (!registryJob) {
    registryJob = (async () => {
      try {
        const res = await fetch(new URL('../templates/templates.json', import.meta.url).href, { cache: 'no-cache' });
        const json = res.ok ? await res.json() : null;
        return isObj(json) && Array.isArray(json.templates) ? json : null;
      } catch (e) {
        return null;
      }
    })().then((reg) => {
      if (!reg) registryJob = null;          // try again next time
      return reg;
    });
  }
  return registryJob;
}

let persistJob = null;

/* ------------------------------------------------------------------ Store */

/**
 * The multi-card store of this phone. Get one with `openStore()`.
 * `persistent` is false when IndexedDB is unusable and everything lives in memory only.
 */
class Store {
  constructor(backend, registry) {
    this._backend = backend;
    /** Template registry used by loadCard when none is passed (set by openStore({registry})). */
    this.registry = registry || null;
    this._media = new Map();
    this._lastStamp = 0;
  }

  /** true when cards survive a reload (IndexedDB works); false = memory only. */
  get persistent() {
    return !!this._backend.persistent;
  }

  // runs fn(backend); when IndexedDB broke for good, switches to memory and runs it there
  async _do(fn) {
    const b = this._backend;
    try {
      return await fn(b);
    } catch (e) {
      if (!(e instanceof BrokenStore)) throw e;
      if (this._backend === b) {
        b.close();
        this._backend = new MemoryBackend();
      }
      return fn(this._backend);
    }
  }

  // writes one media record: a Blob, or {type, buf} where this browser cannot store Blobs.
  // A Blob write gets the usual reopen-once retry; only if it still fails (e.g. Safari's "Error
  // preparing Blob/File data to be stored", an UnknownError like a lost connection) is the same
  // media written as an ArrayBuffer record — and then for the rest of this session.
  _putMedia(fullKey, blob) {
    return this._do(async (b) => {
      if (!b.persistent) return b.put('media', fullKey, blob);
      if (b.blobs) {
        try {
          return await b.put('media', fullKey, blob);
        } catch (e) {
          if (isQuota(e)) throw e;
        }
      }
      const record = { type: blob.type || '', buf: await blob.arrayBuffer() };
      await b.put('media', fullKey, record);
      b.blobs = false;
      return undefined;
    });
  }

  _stamp() {
    this._lastStamp = Math.max(Date.now(), this._lastStamp + 1);
    return this._lastStamp;
  }

  async _freshId() {
    for (let i = 0; i < 8; i++) {
      const id = newCardId();
      let taken;
      try {
        taken = await this._do((b) => b.get('cards', id));
      } catch (e) {
        taken = undefined;
      }
      if (!taken && !this._media.has(id)) return id;
    }
    return newCardId();
  }

  /**
   * The cards on this phone, newest first. `published` = the card has a working link.
   * @returns {Promise<{id: string, title: string, updatedAt: number, published: boolean}[]>}
   */
  async listCards() {
    let rows = [];
    let infos = [];
    try { rows = await this._do((b) => b.all('cards')); } catch (e) { rows = []; }
    try { infos = await this._do((b) => b.all('publish')); } catch (e) { infos = []; }
    const linked = new Set();
    for (const { key, value } of infos) {
      const info = cleanInfo(value);
      if (info && info.slug && !info.pending && info.rev >= 1) linked.add(key);
    }
    return rows
      .filter(({ key, value }) => CARD_ID_RE.test(key) && isObj(value))
      .map(({ key, value }) => ({
        id: key,
        title: cleanTitle(value.title),
        updatedAt: typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0,
        published: linked.has(key),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
  }

  /**
   * Saves a new card and returns its id ('c' + 12 random base36 characters). Always resolves:
   * if the phone cannot save it, the next saveCard() reports false.
   * @param {object} state
   * @returns {Promise<string>}
   */
  async createCard(state) {
    const id = await this._freshId();
    await this.saveCard(id, state);
    return id;
  }

  /**
   * Opens a card: the saved state goes through normalizeState, then reconcile() against the
   * media actually stored (photos without both sizes and a song without its file are dropped
   * and the result saved back, so the loss is reported once). Leftover media of photos removed
   * earlier are deleted. Returns null when there is no such card.
   * @param {string} id
   * @param {{registry?: object}} [opts] the template registry (default: the store's, else templates/templates.json)
   * @returns {Promise<{state: object, media: MediaStore, dropped: {photos: number, music: boolean}, problems: string[]}|null>}
   */
  async loadCard(id, opts = {}) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id)) return null;
    const from = this._backend;
    let rec;
    try {
      rec = await this._do((b) => b.get('cards', id));
    } catch (e) {
      rec = undefined;
    }
    if (!isObj(rec)) return null;
    const given = isObj(opts) && isObj(opts.registry) ? opts.registry : null;
    const registry = given || this.registry || (await defaultRegistry());
    const { state, problems } = normalizeState(rec.state, { registry });
    const media = this.media(id);
    await media.ready;
    if (media._loadedFrom !== from || this._backend !== from) {
      return { state, media, dropped: { photos: 0, music: false }, problems };   // storage failed meanwhile: change nothing
    }
    const result = reconcile(state, (key) => media.has(key));
    await this._removeOrphans(media, result.state);
    if ((result.dropped.photos || result.dropped.music) && registry) await this.saveCard(id, result.state);
    return { state: result.state, media, dropped: result.dropped, problems };
  }

  // deletes media of photos/songs the state no longer has (only ids below `seq`, so a photo
  // being added in another tab right now is never touched)
  async _removeOrphans(media, state) {
    const keep = mediaKeysOf(state);
    const seq = Number.isInteger(state.seq) ? state.seq : 0;
    for (const key of media.keys()) {
      const m = /^(?:photo:p([0-9]{1,4}):[tsl]|music:m([0-9]{1,4}))$/.exec(key);
      if (!m || keep.has(key)) continue;
      if (+(m[1] || m[2]) < seq) await media.delete(key);
    }
  }

  /**
   * Saves a card's state (and its title for "My cards"). Resolves false on any failure,
   * the phone being full included.
   * @param {string} id
   * @param {object} state
   * @returns {Promise<boolean>}
   */
  async saveCard(id, state) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id) || !isObj(state)) return false;
    let title = '';
    try { title = deriveTitle(state); } catch (e) { title = ''; }
    const record = { id, state, title: cleanTitle(title), updatedAt: this._stamp() };
    try {
      await this._do((b) => b.put('cards', id, record));
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Removes a card's state and all its media from this phone. Its publish info (private key
   * of the online card) is kept.
   * @param {string} id
   * @returns {Promise<void>}
   */
  async removeCard(id) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id)) return;
    const media = this._media.get(id);
    if (media) {
      await media.clear();
      media._releaseAll();
      this._media.delete(id);
    } else {
      try { await this._do((b) => b.delPrefix('media', id + '/')); } catch (e) { /* best effort */ }
    }
    try { await this._do((b) => b.del('cards', id)); } catch (e) { /* best effort */ }
  }

  /**
   * Makes a new card from `newState` (e.g. otherFamilyCard(state)) and copies the media it
   * uses from card `id`. Rejects with a StoreError (and leaves nothing behind) when the phone
   * cannot hold the copy.
   * @param {string} id
   * @param {object} newState
   * @returns {Promise<string>} the new card's id
   */
  async copyCard(id, newState) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id) || !isObj(newState)) throw new StoreError('failed', COPY_MESSAGE);
    const src = this.media(id);
    await src.ready;
    const newId = await this._freshId();
    const dst = this.media(newId);
    for (const key of mediaKeysOf(newState)) {
      const entry = src._index.get(key);
      if (!entry) continue;
      const ok = entry.blob ? await dst.set(key, entry.blob) : await dst.setRemote(key, entry.remote);
      if (!ok) {
        const quota = isQuota(dst.lastError);
        await this.removeCard(newId);
        throw new StoreError(quota ? 'quota' : 'failed', quota ? QUOTA_MESSAGE : COPY_MESSAGE);
      }
    }
    if (!(await this.saveCard(newId, newState))) {
      await this.removeCard(newId);
      throw new StoreError('failed', COPY_MESSAGE);
    }
    return newId;
  }

  /**
   * The media of a card (one shared instance per card).
   * @param {string} id
   * @returns {MediaStore}
   */
  media(id) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id)) throw new TypeError('media(): "' + String(id).slice(0, 40) + '" is not a card id');
    let m = this._media.get(id);
    if (!m) {
      m = new MediaStore(this, id);
      this._media.set(id, m);
    }
    return m;
  }

  /**
   * Saves what the phone knows about the card's online copy. Only known fields are kept:
   * slug, url, sendUrl, editUrl, editKey, nextKey, rev, hash, savedAt, pending, updatedAt,
   * expiresAt, og. Never part of the card state, card.json or the README.
   * @param {string} id
   * @param {object} info
   * @returns {Promise<boolean>}
   */
  async savePublishInfo(id, info) {
    const clean = cleanInfo(info);
    if (typeof id !== 'string' || !CARD_ID_RE.test(id) || !clean) return false;
    try {
      await this._do((b) => b.put('publish', id, clean));
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * The publish info of a card, or null.
   * @param {string} id
   * @returns {Promise<object|null>}
   */
  async loadPublishInfo(id) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id)) return null;
    try {
      return cleanInfo(await this._do((b) => b.get('publish', id)));
    } catch (e) {
      return null;
    }
  }

  /**
   * Forgets the publish info of a card.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async removePublishInfo(id) {
    if (typeof id !== 'string' || !CARD_ID_RE.test(id)) return false;
    try {
      await this._do((b) => b.del('publish', id));
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Every publish info on this phone (also of cards removed from the phone), with its card id.
   * @returns {Promise<object[]>}
   */
  async listPublishInfo() {
    let rows = [];
    try { rows = await this._do((b) => b.all('publish')); } catch (e) { rows = []; }
    const out = [];
    for (const { key, value } of rows) {
      const info = CARD_ID_RE.test(key) ? cleanInfo(value) : null;
      if (info) out.push({ ...info, id: key });
    }
    return out;
  }

  /**
   * A saved setting, or null.
   * @param {string} key e.g. 'currentCard', 'publishCode', 'lastBackup:<id>'
   * @returns {Promise<*>}
   */
  async getSetting(key) {
    if (typeof key !== 'string' || !key || key.length > 200 || key === PROBE_KEY) return null;
    try {
      const v = await this._do((b) => b.get('settings', key));
      return v === undefined ? null : v;
    } catch (e) {
      return null;
    }
  }

  /**
   * Saves a setting (any structured-cloneable value; undefined removes it).
   * @param {string} key
   * @param {*} value
   * @returns {Promise<boolean>}
   */
  async setSetting(key, value) {
    if (typeof key !== 'string' || !key || key.length > 200 || key === PROBE_KEY) return false;
    try {
      await this._do((b) => (value === undefined ? b.del('settings', key) : b.put('settings', key, value)));
      return true;
    } catch (e) {
      return false;
    }
  }

  /**
   * Asks the browser to keep this site's storage (navigator.storage.persist()) — once per
   * page session; later calls return the same answer. false when unsupported or refused, and
   * always false for a memory-only store.
   * @returns {Promise<boolean>}
   */
  requestPersist() {
    if (!this.persistent) return Promise.resolve(false);
    if (!persistJob) {
      persistJob = (async () => {
        try {
          const s = typeof navigator !== 'undefined' ? navigator.storage : null;
          if (!s || typeof s.persist !== 'function') return false;
          if (typeof s.persisted === 'function' && (await s.persisted())) return true;
          return !!(await s.persist());
        } catch (e) {
          return false;
        }
      })();
    }
    return persistJob;
  }
}

/**
 * Opens the device store. Always resolves: when IndexedDB is missing or broken the store
 * keeps everything in memory and `persistent` is false.
 * @param {{registry?: object}} [opts] template registry for loadCard (else fetched once)
 * @returns {Promise<Store>}
 */
export async function openStore(opts) {
  const registry = isObj(opts) && isObj(opts.registry) ? opts.registry : null;
  let backend;
  try {
    backend = await IdbBackend.open();
  } catch (e) {
    backend = new MemoryBackend();
  }
  return new Store(backend, registry);
}
