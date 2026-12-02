/* Wedding Card Maker — "Save a backup copy" (UI-2B, SPEC §6, §10.8, §10.9).
   backup(app) — the header's "Save a backup copy", the not-saved banner and the reminders — opens
   the Share step (where backups live) and saves the open card as a .zip in a sheet:
     1. photos and the song this phone has only as links to the published card (a card opened from
        its private link) are downloaded first, with progress; no connection → a plain message;
     2. site.buildSite → zip.createZip → saved as <name>.zip (a[download] with an object URL,
        revoked when the sheet closes): "Your phone is saving <name>.zip — usually in Downloads.",
        plus the left-out-photos notice and, on iPhone, "the backup copy is the safe copy";
     3. the time is kept as setting 'lastBackup:<card id>' and shown in the header (app.noteBackup).
   A card that is not finished yet (buildSite says 'invalid') still gets a backup copy: README.txt,
   card.json and its photos and song in the usual folders — "Open a backup (.zip)" opens it again.
   runBackup(app, {send: true}) makes the same file and offers navigator.share (helper mode:
   "Send this file to the person who will put it online").
   Reminders — never a sticky banner that pushes the form away (the Photos step's offer works the
   same way): the Share step shows a reminder ("Keep your card safe", next to its own "Save a backup
   copy (.zip)" button) when the browser refuses to keep this site's storage (store.requestPersist(), asked once per page
   session) while the card has no link and no recent backup; and leaving the Share step with no link
   and no recent backup gives one note (a toast) saying where "Save a backup copy" is. */

import { h, cleanText, fnv1a, debounce } from './util.js';
import { toEngineConfig, zipBaseName, deriveTitle, formatDateLong, usedPhotoIds } from './state.js';
import { buildSite, siteFileList } from './site.js';
import { createZip } from './zip.js';
import { S } from './strings.js';
import { isIos, hasLink, infoOf, refreshInfo, onShare } from './share-util.js';

const RECENT_MS = 7 * 86400000;           // without changes seen in this session, a backup this young counts
const URL_KEEP_MS = 10 * 60000;           // a saved file's object URL lives at most this long

const lastBackups = new Map();            // card id → ms of the last backup (0 = never)
const changedAt = new Map();              // card id → ms of the last change seen in this page session
const shapes = new Map();                 // card id → fingerprint of the state last seen
const running = new Set();                // card ids whose backup is being made
const reminded = new Set();               // card ids reminded (leaving Share) in this page session
let listening = false;

/* ------------------------------------------------------------------ last backup, recent changes */

/**
 * Reads when the card's last backup copy was saved (setting 'lastBackup:<id>').
 * @param {object} app
 * @param {string} cardId
 * @returns {Promise<number>} ms, 0 = never
 */
export async function readLastBackup(app, cardId) {
  let v = null;
  try { v = await app.store.getSetting('lastBackup:' + cardId); } catch (e) { v = null; }
  const ms = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
  lastBackups.set(cardId, Math.max(ms, lastBackups.get(cardId) || 0));
  return lastBackups.get(cardId);
}

/**
 * When the card's last backup copy was saved, as known in this tab.
 * @param {string} cardId
 * @returns {number} ms, 0 = never
 */
export function lastBackupOf(cardId) {
  return lastBackups.get(cardId) || 0;
}

/**
 * True when the card's backup copy is recent: saved after the last change made in this page
 * session, or — with no change seen yet — less than 7 days ago.
 * @param {string} cardId
 * @returns {boolean}
 */
export function backupIsRecent(cardId) {
  const b = lastBackupOf(cardId);
  if (!b) return false;
  const c = changedAt.get(cardId) || 0;
  return c ? b >= c : Date.now() - b < RECENT_MS;
}

function shapeOf(state) {
  try { return fnv1a(JSON.stringify(state)); } catch (e) { return ''; }
}

function listen(app) {
  if (listening) return;
  listening = true;
  // opening a card also tells the listeners; only a real difference counts as a change
  const look = debounce(() => {
    const c = app.card;
    if (!c) return;
    const now = shapeOf(c.state);
    const before = shapes.get(c.id);
    if (before !== undefined && now !== before) changedAt.set(c.id, Date.now());
    shapes.set(c.id, now);
  }, 500);
  app.onStateChange(() => look());
}

/**
 * Card opened: remembers how it looks (changes are counted from here) and reads its last backup.
 * @param {object} app
 * @param {{id: string, state: object, media: object}} card
 * @returns {Promise<void>}
 */
export async function backupOpened(app, card) {
  listen(app);
  if (!shapes.has(card.id)) shapes.set(card.id, shapeOf(card.state));
  await readLastBackup(app, card.id);
}

/**
 * Should the Share step show "Keep your card safe"? Yes when this browser refuses to keep the site's
 * storage (store.requestPersist(): asked once per page session) and the card — with something worth
 * keeping — has no link and no recent backup.
 * @param {object} app
 * @param {string} cardId
 * @returns {Promise<boolean>}
 */
export async function persistOfferNeeded(app, cardId) {
  const store = app.store;
  const c = app.card;
  if (!store || !store.persistent || !c || c.id !== cardId) return false;
  const s = c.state;
  const worth = (s && Array.isArray(s.photos) && s.photos.length > 0) || !!(s && s.music);
  if (!worth) return false;
  const info = infoOf(cardId) === undefined ? await refreshInfo(store, cardId) : infoOf(cardId);
  if (hasLink(info) || backupIsRecent(cardId)) return false;
  let kept = true;
  try { kept = await store.requestPersist(); } catch (e) { kept = false; }
  return !kept && !backupIsRecent(cardId);
}

/**
 * Leaving the Share step: a card with no link and no recent backup copy gets one note saying where
 * "Save a backup copy" is (once per card and page session).
 * @param {object} app
 * @param {string} cardId the card whose Share step was left
 */
export function leftShare(app, cardId) {
  const c = app.card;
  if (!c || c.id !== cardId || reminded.has(cardId)) return;
  if (hasLink(infoOf(cardId)) || backupIsRecent(cardId) || running.has(cardId)) return;
  reminded.add(cardId);
  app.ui.toast(S.backup.remind + (isIos() ? ' ' + S.header.iphoneNote : ''), { tone: 'info', ms: 10000 });
}

/* ------------------------------------------------------------------ saving a backup */

/** True when this browser can hand a .zip file to another app (navigator.share with files). @returns {boolean} */
export function canShareFiles() {
  try {
    if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function' || typeof File !== 'function') return false;
    return navigator.canShare({ files: [new File(['x'], 'card.zip', { type: 'application/zip' })] });
  } catch (e) {
    return false;
  }
}

/**
 * Number of the card's photos that are not shown anywhere (left out of the backup and the link).
 * @param {object} state
 * @returns {number}
 */
export function unusedPhotoCount(state) {
  const all = state && Array.isArray(state.photos) ? state.photos.length : 0;
  try { return Math.max(0, all - usedPhotoIds(state).size); } catch (e) { return 0; }
}

/**
 * "Save a backup copy" (header, not-saved banner, reminders): opens the Share step, then saves.
 * @param {object} app
 * @returns {Promise<boolean>} true when a file was saved
 */
export async function backup(app) {
  if (!app.card) return false;
  if (!(app.view === 'step' && app.step === 'share')) {
    if (!(await app.go('share'))) return false;
  }
  return runBackup(app);
}

class BackupProblem extends Error {
  constructor(message) {
    super(message);
    this.name = 'BackupProblem';
  }
}

// the media keys a backup reads (site files; for an unfinished card every photo and the song)
function keysFor(state, registry, everything) {
  if (everything) {
    const keys = [];
    for (const p of Array.isArray(state.photos) ? state.photos : []) keys.push('photo:' + p.id + ':s', 'photo:' + p.id + ':l');
    if (state.music && state.music.id) keys.push('music:' + state.music.id);
    return keys;
  }
  try {
    return siteFileList(toEngineConfig(state, { registry, mode: 'site' })).map((f) => f.key);
  } catch (e) {
    return [];
  }
}

// downloads what this phone has only as a link to the published card
async function bringHome(media, keys, report) {
  const todo = keys.filter((k) => media.has(k) && !media.isLocal(k));
  for (let i = 0; i < todo.length; i++) {
    report(i, todo.length);
    const blob = await media.get(todo[i]);
    if (!(blob instanceof Blob)) throw new BackupProblem(S.backup.offline);
  }
  if (todo.length) report(todo.length, todo.length);
}

// an unfinished card: card.json with its photos and song, so "Open a backup (.zip)" opens it again
async function draftEntries(state, media) {
  const top = zipBaseName(state) + '/';
  const today = new Date();
  const iso = today.getFullYear() + '-' + String(today.getMonth() + 1).padStart(2, '0') + '-' + String(today.getDate()).padStart(2, '0');
  const entries = [
    { name: top + 'README.txt', data: S.backup.draftReadme(deriveTitle(state), formatDateLong(iso)) },
    { name: top + 'card.json', data: JSON.stringify(state, null, 2) + '\n' },
  ];
  for (const p of Array.isArray(state.photos) ? state.photos : []) {
    for (const [size, v] of [['800', 's'], ['1600', 'l']]) {
      const blob = await media.get('photo:' + p.id + ':' + v);
      if (blob instanceof Blob) entries.push({ name: top + 'website/photos/' + p.id + '-' + size + '.jpg', data: blob });
    }
  }
  const m = state.music;
  if (m && m.id) {
    const blob = await media.get('music:' + m.id);
    if (blob instanceof Blob) entries.push({ name: top + 'website/music/' + m.id + '.' + m.ext, data: blob });
  }
  return { name: zipBaseName(state) + '.zip', entries, skipped: { unusedPhotos: 0 } };
}

// starts the download of a file (a hidden link with `download`); the URL is revoked later
function startDownload(url, name) {
  const a = h('a', { href: url, download: name, hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * Makes the open card's backup copy in a sheet (progress, then the result). With `send`, the file
 * is offered to navigator.share instead of being saved ("Send this file to the person who will put
 * it online"). A second call for the same card while one runs does nothing.
 * @param {object} app
 * @param {{send?: boolean}} [opts]
 * @returns {Promise<boolean>} true when the file was saved (or handed to the share sheet)
 */
export async function runBackup(app, { send = false } = {}) {
  const card = app.card;
  if (!card || running.has(card.id)) return false;
  const { ui } = app;
  const id = card.id;
  running.add(id);
  ui.clearToasts();                                   // an earlier note never covers the sheet's buttons
  let objectUrl = '';
  let revokeTimer = 0;
  const revoke = () => {
    clearTimeout(revokeTimer);
    if (objectUrl) {
      try { URL.revokeObjectURL(objectUrl); } catch (e) { /* gone */ }
      objectUrl = '';
    }
  };
  const prog = ui.progress({ label: S.backup.preparing });
  const result = h('div', { class: 'bk-result' });
  const body = h('div', { class: 'bk' }, prog.el, result);
  const doneBtn = ui.button(S.common.done, { kind: 'primary', attrs: { 'data-action': 'backup-done' } });
  let closed = false;
  const sheet = ui.openSheet({
    title: send ? S.backup.sendTitle : S.backup.title,
    body,
    footer: doneBtn,
    className: 'sheet--bk',
    onClose: () => {
      closed = true;
      revoke();
    },
  });
  doneBtn.addEventListener('click', () => sheet.close({ reason: 'done' }));
  try {
    await app.flushSave();
    const state = card.state;
    const media = card.media;
    const fetchReport = (i, n) => prog.set(0.05 + 0.35 * (i / Math.max(1, n)), S.backup.gettingPhotos(Math.min(n, i + 1), n));
    await bringHome(media, keysFor(state, app.registry, false), fetchReport);
    prog.set(0.45, S.backup.preparing);
    let built;
    let draft = false;
    try {
      built = await buildSite(state, media, { registry: app.registry });
    } catch (e) {
      if (!e || e.name !== 'SiteError' || e.code !== 'invalid') throw e;
      await bringHome(media, keysFor(state, app.registry, true), fetchReport);
      built = await draftEntries(state, media);
      draft = true;
    }
    prog.set(0.8, S.backup.packing);
    const blob = await createZip(built.entries);
    prog.set(1, S.backup.ready);
    prog.done();
    if (send) {
      prog.el.hidden = true;
      showSend(app, result, blob, built.name, state);
      return true;
    }
    objectUrl = URL.createObjectURL(blob);
    revokeTimer = setTimeout(revoke, URL_KEEP_MS);
    startDownload(objectUrl, built.name);
    const when = Date.now();
    lastBackups.set(id, when);
    try { await app.store.setSetting('lastBackup:' + id, when); } catch (e) { /* the header still shows it */ }
    if (app.card && app.card.id === id) app.noteBackup(when);
    if (onShare(app, id)) showBackupDone(app, id);   // "Last backup: just now" on the step
    const unused = built.skipped && built.skipped.unusedPhotos > 0 ? built.skipped.unusedPhotos : 0;
    const again = h('a', { href: objectUrl, download: built.name, class: 'btn btn--secondary btn--small bk-again', 'data-action': 'backup-again' },
      ui.icon('cloud'), h('span', { class: 'btn__label' }, S.backup.saveAgain));
    prog.el.hidden = true;
    result.replaceChildren(...[
      ui.note(S.backup.saving(built.name), { tone: 'ok', live: true }),
      h('p', { class: 'bk-text' }, S.backup.savedHint),
      draft ? ui.note(S.backup.draft, { tone: 'warn' }) : null,
      unused ? ui.note(S.backup.unused(unused), { tone: 'info' }) : null,
      isIos() ? ui.note(S.header.iphoneNote, { tone: 'info' }) : null,
      again,
    ].filter(Boolean));
    if (closed) ui.toast(S.backup.saving(built.name), { tone: 'ok', ms: 7000 });
    else doneBtn.focus({ preventScroll: true });
    return true;
  } catch (e) {
    const message = e && (e.name === 'BackupProblem' || e.name === 'SiteError' || e.name === 'ZipError') && typeof e.message === 'string' && e.message
      ? e.message : S.backup.failed;
    prog.el.hidden = true;
    doneBtn.querySelector('.btn__label').textContent = S.common.close;       // nothing was saved: not "Done"
    doneBtn.classList.replace('btn--primary', 'btn--secondary');
    const again = ui.button(S.common.tryAgain, { kind: 'primary', attrs: { 'data-action': 'backup-retry' } });
    again.addEventListener('click', () => {
      sheet.close({ reason: 'retry' });
      setTimeout(() => runBackup(app, { send }), 0);
    });
    result.replaceChildren(ui.note(message, { tone: 'error', live: true }), again);
    if (closed) ui.toast(message, { tone: 'error', ms: 8000 });
    else again.focus({ preventScroll: true });
    return false;
  } finally {
    running.delete(id);
  }
}

// the Share step after a backup, changed in place (not drawn again, so the button that opened the
// sheet is still there and gets the keyboard focus back): "Last backup: just now", no reminder
function showBackupDone(app, cardId) {
  const text = lastBackupText(app, cardId);
  for (const el of document.querySelectorAll('#form [data-sh="last-backup"]')) el.textContent = text;
  for (const el of document.querySelectorAll('#form [data-sh="persist-offer"]')) el.replaceChildren();
}

// helper mode: the finished file goes to the phone's share sheet (WhatsApp, email …) — inside a tap
function showSend(app, result, blob, name, state) {
  const { ui } = app;
  const sendBtn = ui.button(S.backup.sendNow, { kind: 'primary', size: 'big', icon: 'phone', attrs: { 'data-action': 'send-file-now' } });
  const status = h('p', { class: 'bk-text', 'aria-live': 'polite' });
  sendBtn.addEventListener('click', async () => {
    let file;
    try {
      file = new File([blob], name, { type: 'application/zip' });
    } catch (e) {
      status.textContent = S.backup.sendFailed;
      return;
    }
    try {
      await navigator.share({ files: [file], title: deriveTitle(state), text: S.backup.sendText });
      status.textContent = S.backup.sent;
    } catch (e) {
      if (!e || e.name !== 'AbortError') status.textContent = S.backup.sendFailed;
    }
  });
  result.replaceChildren(
    ui.note(S.backup.fileReady(name), { tone: 'ok', live: true }),
    h('p', { class: 'bk-warn' }, h('strong', S.share.helperWarn)),
    sendBtn,
    status);
  sendBtn.focus({ preventScroll: true });
}

/**
 * Text the backup section shows about the last backup ('Last backup: 2 days ago' / 'never').
 * @param {object} app
 * @param {string} cardId
 * @returns {string}
 */
export function lastBackupText(app, cardId) {
  const ms = lastBackupOf(cardId);
  return ms ? S.header.lastBackup(app.relTime(ms)) : S.header.lastBackupNever;
}

/**
 * The open card's title for messages ('Aditi & Vikas').
 * @param {object} state
 * @returns {string}
 */
export function titleOf(state) {
  try { return cleanText(deriveTitle(state)); } catch (e) { return ''; }
}
