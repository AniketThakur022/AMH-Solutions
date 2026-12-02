/* Wedding Card Maker — preparing picked photos in the background (UI-2A, SPEC §10.5, §10.9).
   One queue for the whole page: photos picked on the Photos step are prepared one at a time
   (media.processPhoto decodes one photo at a time anyway; this queue hands it one file at a time,
   so a stop really stops) while the family carries on with other steps.
   • Progress "Preparing photos 12 of 50 — you can carry on with other steps": the Photos step
     shows its own progress bar; on every other screen a banner says it (app.showBanner).
   • While photos are prepared: the Share step waits and leaving the page asks first
     (app.block('photos')), and the screen stays on (media.wakeLock()). When the family tried to
     open Share meanwhile, the end of the batch says the photos are ready with "Go to Share" (a
     banner that goes as soon as Share is shown: shareShown).
   • Each photo is saved as soon as it is ready, in an order that never leaves half a photo
     behind: (1) a photo id is reserved (newId: the id counter moves on) and the card is saved,
     (2) the three sizes are stored under that id (photo:<id>:t|s|l), (3) only then the photo is
     added to the card (attachPhoto, through app.update) and the card is saved again. A reload in
     between leaves at most files under a reserved id, which the store's clean-up removes when the
     card is opened again (ids below the counter that the card does not use).
   • Never into the wrong card: the photos belong to the card that was open when they were
     picked. When another card is opened (or the card is closed), the queue stops after the photo
     in hand, which is then not added either; a banner says how many were added and that the rest
     must be added again ("Open <card>" button).
   • Duplicates (same "<size>-<lastModified>" as a photo on the card or earlier in the batch) are
     skipped and counted; failures (HEIC, damaged, not a photo) never stop the batch; more than
     60 photos: the first ones that fit are added. One summary at the end, e.g. "47 added. 3 could
     not be opened (iPhone HEIC format) — …". Skipped duplicates alone are not a problem: the end
     is then an ordinary "8 photos added — 1 was already on the card" note, never a warning.
   • After a batch: autoAssignPhotos (empty roles only), store.requestPersist(), and after a
     card's first photos a backup reminder: an offer on the Photos step ("Save a backup copy" /
     "Not now", backupOffer / dismissBackupOffer), never a sticky banner that pushes the form away.
   • A page closed in the middle (an Android phone switching apps can do that) is noticed the next
     time the card opens: "Adding photos stopped before it was finished …" (setting photoBatch:<id>),
     and the empty places are filled then (autoAssignPhotos), as the batch would have at its end.
   API (the Photos step uses it; `app` is the shell's extension API, ctx.app):
     photoSig(file) · addPhotos(app, files) · queueStatus(cardId) · onQueueChange(fn) ·
     lastSummary(cardId) · clearSummary(cardId) · backupOffer(cardId) · dismissBackupOffer(cardId) ·
     setPhotosOnScreen(app, cardId) · photosCardOpened(app, card) · photosCardClosed(app, cardId) ·
     shareShown(app, cardId) */

import { LIMITS, newId, autoAssignPhotos, deriveTitle } from './state.js';
import { processPhoto, wakeLock } from './media.js';
import { attachPhoto } from './photo-roles.js';
import { S } from './strings.js';

const BLOCK = 'photos';
const PROGRESS = 'photos';                 // banner ids
const DONE = 'photos-done';
const STOPPED = 'photos-stopped';
const INTERRUPTED = 'photos-interrupted';
const READY = 'photos-ready';              // "Your photos are ready — Go to Share" (Share was asked for meanwhile)
const SETTING = 'photoBatch:';
const BANNER_EVERY_MS = 1500;              // the progress banner is redrawn at most this often
const SIZES = ['t', 's', 'l'];

let batch = null;            // the batch being prepared (or finishing)
let nextBatch = null;        // a batch for another card, started once the current one has stopped
let running = false;
let onScreen = null;         // the card whose Photos step is on screen (it shows its own progress)
let bannerAt = 0;
let bannerShown = false;
let bannerTimer = 0;
const summaries = new Map(); // card id → {text, parts, tone} of its last batch (shown on the Photos step)
const offers = new Map();    // card id → {kept}: the backup reminder after the card's first photos
const owners = new Map();    // banner id → the card it is about
const closed = new Set();    // cards closed while their photos were prepared (e.g. removed on "My cards")
const listeners = new Set();

/**
 * The duplicate check of SPEC §5: "<size>-<lastModified>" of the picked file (the same formula as
 * media.processPhoto's `sig`; '' for something that is not a file).
 * @param {Blob|File} file
 * @returns {string}
 */
export function photoSig(file) {
  if (!(file instanceof Blob)) return '';
  const size = Math.max(0, Math.floor(file.size));
  const lm = typeof file.lastModified === 'number' && Number.isFinite(file.lastModified) && file.lastModified > 0 ? Math.floor(file.lastModified) : 0;
  return size + '-' + lm;
}

function report(e) {
  setTimeout(() => { throw e; });
}

function isOpen(app, cardId) {
  const c = app.card;
  return !!c && c.id === cardId;
}

function photosOf(app) {
  const c = app.card;
  return c && c.state && Array.isArray(c.state.photos) ? c.state.photos : [];
}

function titleOf(state) {
  try { return deriveTitle(state); } catch (e) { return S.header.untitled; }
}

function newBatch(card) {
  return {
    cardId: card.id,
    title: titleOf(card.state),
    hadPhotos: Array.isArray(card.state.photos) && card.state.photos.length > 0,
    before: Array.isArray(card.state.photos) ? card.state.photos.length : 0,
    files: [],
    sigs: new Set(),
    queued: 0,
    done: 0,
    added: 0,
    dupes: 0,
    over: 0,
    notAdded: 0,
    failed: { heic: 0, decode: 0, unsupported: 0 },
    inFlight: false,
    stopped: '',             // '' | 'card' | 'storage' | 'ids'
    closing: false,
    shareWanted: false,      // the family tried to open Share while these photos were prepared
  };
}

// photos still to try, and how many of them can fit on the card
function totals(app, b) {
  const remaining = b.files.length + (b.inFlight ? 1 : 0);
  const room = Math.max(0, LIMITS.photos - photosOf(app).length);
  const total = b.done + Math.min(remaining, room);
  return { current: Math.min(b.done + 1, Math.max(total, 1)), total: Math.max(total, 1) };
}

/**
 * What the queue is doing for a card: null when nothing is being prepared for it.
 * @param {string} cardId
 * @returns {{cardId: string, current: number, total: number, done: number, added: number, text: string}|null}
 */
export function queueStatus(cardId) {
  const b = batch;
  if (!b || b.cardId !== cardId || b.closing) return null;
  return { cardId, current: b.current || 1, total: b.total || 1, done: b.done, added: b.added, text: S.photos.preparing(b.current || 1, b.total || 1) };
}

/**
 * Calls fn() whenever the queue moves on (a photo is done, a batch starts or ends).
 * @param {Function} fn
 * @returns {Function} unsubscribe
 */
export function onQueueChange(fn) {
  if (typeof fn !== 'function') return () => {};
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit() {
  for (const fn of [...listeners]) {
    try { fn(); } catch (e) { report(e); }
  }
}

/**
 * The summary of the last finished batch of a card, or null: `text` (all of it), `parts` (its
 * sentences: what was added first, then each problem) and `tone` ('ok' | 'warn' | 'error').
 * @param {string} cardId
 * @returns {{text: string, parts: string[], tone: string}|null}
 */
export function lastSummary(cardId) {
  return summaries.get(cardId) || null;
}

/**
 * Forgets the summary of a card's last batch (the family dismissed it).
 * @param {string} cardId
 */
export function clearSummary(cardId) {
  summaries.delete(cardId);
}

/**
 * The backup reminder of a card (after its first photos), or null: {kept} — kept = the browser
 * promised to keep this site's data (store.requestPersist()).
 * @param {string} cardId
 * @returns {{kept: boolean}|null}
 */
export function backupOffer(cardId) {
  return offers.get(cardId) || null;
}

/**
 * Hides the backup reminder of a card ("Not now", or a backup was started).
 * @param {string} cardId
 */
export function dismissBackupOffer(cardId) {
  if (offers.delete(cardId)) emit();
}

/* ------------------------------------------------------------------ banners */

function banner(app, id, cardId, o) {
  owners.set(id, cardId);
  app.showBanner(id, o);
}

function hideBanner(app, id) {
  owners.delete(id);
  app.hideBanner(id);
}

// the progress banner: on every screen but the batch card's own Photos step (it has its own bar)
function showProgress(app, b, { force = false } = {}) {
  clearTimeout(bannerTimer);
  if (!b || b.closing || batch !== b) return;
  if (onScreen === b.cardId) {
    if (bannerShown) hideBanner(app, PROGRESS);
    bannerShown = false;
    return;
  }
  const wait = BANNER_EVERY_MS - (Date.now() - bannerAt);
  if (!force && bannerShown && wait > 0) {
    bannerTimer = setTimeout(() => showProgress(app, b, { force: true }), wait);
    return;
  }
  bannerAt = Date.now();
  bannerShown = true;
  banner(app, PROGRESS, b.cardId, { tone: 'info', message: S.photos.preparing(b.current || 1, b.total || 1) });
}

function hideProgress(app) {
  clearTimeout(bannerTimer);
  if (bannerShown) hideBanner(app, PROGRESS);
  bannerShown = false;
}

function progress(app, b) {
  const t = totals(app, b);
  b.current = t.current;
  b.total = t.total;
  showProgress(app, b);
  emit();
}

/**
 * The Photos step tells the queue which card's photos are on screen (null when it is left): there
 * the step's own progress replaces the banner.
 * @param {object} app
 * @param {string|null} cardId
 */
export function setPhotosOnScreen(app, cardId) {
  const was = onScreen;
  onScreen = typeof cardId === 'string' ? cardId : null;
  if (was !== onScreen && batch && !batch.closing) showProgress(app, batch, { force: true });
}

/* ------------------------------------------------------------------ adding photos */

/**
 * Queues picked photos for the open card and starts preparing them (one at a time). Duplicates of
 * photos on the card or earlier in the batch are skipped and counted.
 * @param {object} app the shell's extension API
 * @param {FileList|File[]} list
 * @returns {{queued: number, dupes: number}|null} null when no card is open or nothing was given
 */
export function addPhotos(app, list) {
  const card = app && app.card;
  const files = Array.from(list || []).filter((f) => f instanceof Blob);
  if (!card || !files.length) return null;
  let b = batch && batch.cardId === card.id && !batch.stopped && !batch.closing ? batch : null;
  if (!b) {
    b = nextBatch && nextBatch.cardId === card.id ? nextBatch : newBatch(card);
    if (!batch) batch = b;
    else if (b !== batch) nextBatch = b;        // the previous batch (another card) is still stopping
  }
  const known = new Set(photosOf(app).map((p) => p && p.sig).filter(Boolean));
  for (const sig of b.sigs) known.add(sig);
  let queued = 0;
  let dupes = 0;
  for (const f of files) {
    const sig = photoSig(f);
    if (sig && known.has(sig)) {
      dupes += 1;
      continue;
    }
    if (sig) {
      known.add(sig);
      b.sigs.add(sig);
    }
    b.files.push(f);
    queued += 1;
  }
  b.queued += queued;
  b.dupes += dupes;
  summaries.delete(card.id);
  hideBanner(app, DONE);
  hideBanner(app, READY);
  if (!running) drain(app);
  else if (b === batch) progress(app, b);
  return { queued, dupes };
}

async function drain(app) {
  running = true;
  try {
    while (batch) {
      const b = batch;
      try {
        await runBatch(app, b);
      } catch (e) {
        report(e);
      }
      try {
        await finishBatch(app, b);
      } catch (e) {
        report(e);
      }
      batch = nextBatch;
      nextBatch = null;
    }
  } finally {
    running = false;
    emit();
  }
}

function countFailure(b, e) {
  const code = e && typeof e.code === 'string' ? e.code : '';
  if (code === 'heic') b.failed.heic += 1;
  else if (code === 'unsupported') b.failed.unsupported += 1;
  else b.failed.decode += 1;
}

function stop(b, why, discarded) {
  b.stopped = why;
  b.notAdded += b.files.length + (discarded ? 1 : 0);
  b.files.length = 0;
}

async function runBatch(app, b) {
  const release = wakeLock();
  app.block(BLOCK, {
    message: S.photos.blocked, steps: ['share'], leave: true,
    onBlocked: () => { b.shareWanted = true; },
  });
  try {
    await mark(app, b);
    progress(app, b);
    while (b.files.length && !b.stopped) {
      if (!isOpen(app, b.cardId)) {
        stop(b, 'card', false);
        break;
      }
      if (photosOf(app).length >= LIMITS.photos) {
        b.over += b.files.length;
        b.files.length = 0;
        break;
      }
      const file = b.files.shift();
      b.inFlight = true;
      progress(app, b);
      let res = null;
      try {
        res = await processPhoto(file);
      } catch (e) {
        countFailure(b, e);
      }
      b.inFlight = false;
      if (!isOpen(app, b.cardId)) {
        // the photo in hand belongs to a card that is no longer open: it is not added either
        stop(b, 'card', !!res);
        break;
      }
      b.done += 1;
      if (res) {
        if (res.sig && photosOf(app).some((p) => p && p.sig === res.sig)) {
          b.dupes += 1;
        } else {
          const r = await savePhoto(app, b, res);
          if (r === 'added') b.added += 1;
          else if (r === 'full') {
            b.over += 1 + b.files.length;
            b.files.length = 0;
          } else {
            stop(b, r, true);
          }
        }
      }
      await mark(app, b);
      progress(app, b);
    }
  } finally {
    b.inFlight = false;
    release();
    app.unblock(BLOCK);
  }
}

// keeps a note of the batch in the store, so a page closed in the middle is noticed next time
async function mark(app, b) {
  const store = app.store;
  if (!store) return;
  try {
    await store.setSetting(SETTING + b.cardId, { queued: b.queued, added: b.added, before: b.before, at: Date.now() });
  } catch (e) { /* only a hint */ }
}

async function dropFiles(media, id) {
  for (const k of SIZES) {
    try { await media.delete('photo:' + id + ':' + k); } catch (e) { /* the store's clean-up gets it later */ }
  }
}

/**
 * Stores one prepared photo and adds it to the card (see the order in the header).
 * @returns {Promise<'added'|'full'|'card'|'storage'|'ids'>}
 */
async function savePhoto(app, b, res) {
  const card = app.card;
  if (!card || card.id !== b.cardId) return 'card';
  const media = card.media;
  let id = '';
  app.update((s) => {
    if (Array.isArray(s.photos) && s.photos.length >= LIMITS.photos) return false;
    id = newId(s, 'p');
    return true;
  }, { render: false, preview: false });
  if (!id) return photosOf(app).length >= LIMITS.photos ? 'full' : 'ids';
  await app.flushSave();
  for (const k of SIZES) {
    let ok = false;
    try { ok = await media.set('photo:' + id + ':' + k, res[k]); } catch (e) { ok = false; }
    if (!ok) {
      b.storageError = media.lastError || null;
      await dropFiles(media, id);
      return 'storage';
    }
  }
  if (!isOpen(app, b.cardId)) {
    await dropFiles(media, id);
    return 'card';
  }
  let entry = null;
  app.update((s) => {
    entry = attachPhoto(s, id, res, S.photos.defaultAlbum);
    return !!entry;
  }, { render: false });
  if (!entry) {
    await dropFiles(media, id);
    return photosOf(app).length >= LIMITS.photos ? 'full' : 'ids';
  }
  await app.flushSave();
  // the card may have been read again from the store meanwhile (another tab saved it): that read
  // cleans up files of ids the card did not use yet — store them again if they went
  for (const k of SIZES) {
    const key = 'photo:' + id + ':' + k;
    if (!media.has(key)) {
      try { await media.set(key, res[k]); } catch (e) { /* reported as "could not be restored" on the next load */ }
    }
  }
  return 'added';
}

/* ------------------------------------------------------------------ the end of a batch */

function summaryOf(b) {
  const f = b.failed;
  const failures = f.heic + f.decode + f.unsupported;
  // something the family should know or act on; photos that were already on the card are not
  const problems = failures + b.over + b.notAdded > 0 || !!b.stopped;
  const parts = [];
  if (b.stopped === 'card' && closed.has(b.cardId)) {
    parts.push(S.photos.stoppedClosed(b.title, b.added));
  } else if (b.stopped === 'card') {
    parts.push(S.photos.stoppedCard(b.title, b.added, b.notAdded));
  } else {
    if (b.over > 0) parts.push(b.added > 0 ? S.photos.tooMany(LIMITS.photos, b.added, b.over) : S.photos.fullNone(LIMITS.photos, b.over));
    else if (b.added > 0) parts.push(problems ? S.photos.addedShort(b.added) : S.photos.addedMany(b.added));
    else parts.push(S.photos.noneAdded);
    if (b.stopped === 'storage') {
      const quota = !!b.storageError && b.storageError.name === 'QuotaExceededError';
      parts.push(quota ? S.photos.stoppedFull : S.photos.stoppedSave);
      if (b.notAdded) parts.push(S.photos.restNotAdded(b.notAdded));
    } else if (b.stopped === 'ids') {
      parts.push(S.photos.stoppedIds);
    }
  }
  if (f.heic) parts.push(S.photos.failedHeic(f.heic));
  if (f.decode) parts.push(S.photos.failedDecode(f.decode));
  if (f.unsupported) parts.push(S.photos.notPhotos(f.unsupported));
  if (b.dupes) parts.push(S.photos.dupes(b.dupes));
  const tone = b.stopped === 'storage' || b.stopped === 'ids' ? 'error' : problems ? 'warn' : b.added > 0 ? 'ok' : 'info';
  return { text: parts.join(' '), parts, tone, problems };
}

async function finishBatch(app, b) {
  b.closing = true;
  hideProgress(app);
  const open = isOpen(app, b.cardId);
  if (open && b.added > 0) app.update((s) => { autoAssignPhotos(s); }, { render: false });
  if (open) await app.flushSave();
  if (app.store) {
    try { await app.store.setSetting(SETTING + b.cardId, undefined); } catch (e) { /* only a hint */ }
  }
  const sum = summaryOf(b);
  summaries.set(b.cardId, { text: sum.text, parts: sum.parts, tone: sum.tone });
  if (b.stopped === 'card' && closed.has(b.cardId)) {
    closed.delete(b.cardId);
    banner(app, STOPPED, b.cardId, {
      tone: 'warn', message: sum.text,
      actions: [{ label: S.photos.ok, kind: 'secondary', run: () => hideBanner(app, STOPPED) }],
    });
  } else if (b.stopped === 'card') {
    const cardId = b.cardId;
    banner(app, STOPPED, cardId, {
      tone: 'warn', message: sum.text,
      actions: [
        { label: S.photos.openCard(b.title), kind: 'primary', run: () => { hideBanner(app, STOPPED); app.openCard(cardId); } },
        { label: S.photos.ok, kind: 'secondary', run: () => hideBanner(app, STOPPED) },
      ],
    });
  } else if (b.shareWanted && open) {
    // the family tried to open Share meanwhile: it can open now (one banner, gone once Share shows)
    banner(app, READY, b.cardId, {
      tone: sum.tone === 'error' ? 'error' : sum.problems ? 'warn' : 'ok',
      message: sum.text + ' ' + S.photos.shareNow,
      actions: [
        { label: S.photos.goShare, kind: 'primary', run: () => { hideBanner(app, READY); app.go('share'); } },
        sum.problems ? { label: S.photos.seePhotos, kind: 'secondary', run: () => { hideBanner(app, READY); app.go('photos'); } } : null,
        { label: S.photos.ok, kind: 'secondary', run: () => hideBanner(app, READY) },
      ].filter(Boolean),
    });
  } else if (onScreen === b.cardId) {
    app.ui.announce(sum.text);                   // the Photos step shows the summary itself
  } else if (sum.problems) {
    banner(app, DONE, b.cardId, {
      tone: sum.tone === 'error' ? 'error' : 'warn', message: sum.text,
      actions: [
        { label: S.photos.seePhotos, kind: 'primary', run: () => { hideBanner(app, DONE); app.go('photos'); } },
        { label: S.photos.ok, kind: 'secondary', run: () => hideBanner(app, DONE) },
      ],
    });
  } else {
    app.ui.toast(sum.text, { tone: 'ok', ms: 6000 });
  }
  emit();
  if (open && b.added > 0 && app.store) {
    let kept = false;
    try { kept = await app.store.requestPersist(); } catch (e) { kept = false; }
    if (!b.hadPhotos) {
      offers.set(b.cardId, { kept: !!kept });
      emit();
    }
  }
}

/**
 * The Share step of a card is on screen: "Your photos are ready — Go to Share" has done its job.
 * @param {object} app
 * @param {string} cardId
 */
export function shareShown(app, cardId) {
  if (!app || owners.get(READY) !== cardId) return;
  hideBanner(app, READY);
}

/* ------------------------------------------------------------------ a card was opened or closed */

/**
 * After the open card was closed (the shell's `cardClosed` hook, e.g. it was removed on "My cards"):
 * its photos stop being prepared, and banners about it go.
 * @param {object} app
 * @param {string} cardId
 */
export function photosCardClosed(app, cardId) {
  if (!app || typeof cardId !== 'string') return;
  summaries.delete(cardId);
  offers.delete(cardId);
  for (const [id, owner] of [...owners]) if (owner === cardId && id !== PROGRESS) hideBanner(app, id);
  if (batch && batch.cardId === cardId && !batch.closing) closed.add(cardId);
}

/**
 * After any card opens (the Photos step's `cardOpened` hook): banners about another card's photos
 * go (except the "stopped" one, which is about that switch), and a batch that a closed page left
 * unfinished is reported once.
 * @param {object} app
 * @param {{id: string}} card
 * @returns {Promise<void>}
 */
export async function photosCardOpened(app, card) {
  if (!app || !card || typeof card.id !== 'string') return;
  for (const [id, owner] of [...owners]) {
    if (owner !== card.id && id !== STOPPED && id !== PROGRESS) hideBanner(app, id);
  }
  if (batch && batch.cardId === card.id) return;
  const store = app.store;
  if (!store) return;
  let note = null;
  try { note = await store.getSetting(SETTING + card.id); } catch (e) { note = null; }
  if (!note || typeof note !== 'object' || (batch && batch.cardId === card.id)) return;
  try { await store.setSetting(SETTING + card.id, undefined); } catch (e) { /* shown once anyway */ }
  if (!isOpen(app, card.id)) return;
  const int = (v) => (Number.isInteger(v) && v >= 0 && v <= 100000 ? v : 0);
  // the note is written after each photo, so a page closed right after a photo was saved can be one
  // behind: the photos on the card since the batch began tell the truth
  const now = photosOf(app).length;
  const queued = int(note.queued);
  const added = Math.min(queued || Infinity, Math.max(int(note.added), now - int(note.before)));
  if (!queued) return;
  // the batch never reached its end: fill the empty places now (the cover, the big frame …)
  if (added > 0) app.update((s) => { autoAssignPhotos(s); }, { render: false });
  banner(app, INTERRUPTED, card.id, {
    tone: 'warn', message: S.photos.interrupted(added, queued),
    actions: [{ label: S.photos.ok, kind: 'secondary', run: () => hideBanner(app, INTERRUPTED) }],
  });
}
