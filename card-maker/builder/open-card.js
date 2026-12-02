/* Wedding Card Maker — opening a card that is not on this phone yet (UI-2B, SPEC §10.1, §6, §9.2).
   • homeActions (shown on "My cards" under "Other ways to start"):
       "Open a backup (.zip)" — the file picker opens inside the tap; site.importZip reads the backup
       (never trusting it: card.json goes through normalizeState, only the card's own photos and song
       are read); it becomes a NEW card on this phone with its media, thumbnails are made, the card
       opens, and dropped items and problems are reported.
       "Change a card I already published" — paste the private link (a whole WhatsApp message is
       fine); api.parseEditLink finds it; then the same flow as below.
   • startup(app): the page was opened with a private link ?edit=<slug>#key=<key>. The link is read,
     then AT ONCE history.replaceState(null, '', location.pathname), so the key never stays in the
     address bar or the history. The card is opened with api.openPublishedCard and visible progress
     ("Opening your card — getting 12 of 40 photos") in the page itself (no history entries), then the
     app shows its Share step. If this phone already has the card with changes guests can't see yet,
     the family is asked first. On failure (no internet, an old or wrong key) the problem is said
     plainly with "Try again" (slug and key are kept in memory only), "Paste the private link again"
     and "Continue without it". Nothing is written to the server.
     boot.js has already taken the link out of the address bar (window.wcmEditLink, memory only)
     before the modules and designs loaded; this hook takes it from there and clears it. When the
     designs (templates.json) could not be loaded on a patchy start, "Try again" loads them again
     (app.loadRegistry) — a reload would lose the link, whose key is no longer in the address.
   • A backup that is already on this phone (the same couple, side and date) is not opened twice
     without asking: "Open the one on this phone" or "Make a second copy".
   • A card's photos that are only on this phone (not used on the card, so never online) count as
     changes: opening the online version asks first, because it would remove them. */

import { h } from './util.js';
import { STEPS, deriveTitle } from './state.js';
import { importZip } from './site.js';
import { openPublishedCard, checkLatest, parseEditLink, ApiError } from './api.js';
import { ensureThumbs, wakeLock } from './media.js';
import { S } from './strings.js';
import { APP_ROOT, hasChanges, rememberInfo, serverKnown } from './share-util.js';
import { unusedPhotoCount } from './backup.js';
import { queueStatus } from './photo-queue.js';

const ZIP_TYPES = '.zip,application/zip,application/x-zip-compressed';
const opened = new Map();               // card id → what to tell the family once that card is on screen

class OpenProblem extends Error {
  constructor(message) {
    super(message);
    this.name = 'OpenProblem';
  }
}

// the same couple, side and wedding date (what tells two cards apart on "My cards")
function sameCard(a, b) {
  const pick = (s) => [s && s.sender, s && s.bride && s.bride.name, s && s.groom && s.groom.name, s && s.wedding && s.wedding.date]
    .map((v) => (typeof v === 'string' ? v.trim().toLowerCase() : ''));
  const x = pick(a);
  const y = pick(b);
  return x.every((v, i) => v === y[i]);
}

// a card on this phone that is the same card as `state` (e.g. this backup was opened before): {id, title} or null
async function twinOf(app, state) {
  let title = '';
  try { title = deriveTitle(state); } catch (e) { return null; }
  let list = [];
  try { list = await app.store.listCards(); } catch (e) { return null; }
  const candidates = (Array.isArray(list) ? list : []).filter((c) => c && typeof c.id === 'string' && c.title === title).slice(0, 12);
  for (const c of candidates) {
    let loaded = null;
    try { loaded = await app.store.loadCard(c.id, { registry: app.registry }); } catch (e) { loaded = null; }
    if (loaded && sameCard(loaded.state, state)) return { id: c.id, title: c.title };
  }
  return null;
}

/* ------------------------------------------------------------------ a small "flow" view */

// The steps of an opening (progress, a question, a problem, the paste box) drawn inside `box`:
// the page itself at start-up, or a sheet's body. Every question resolves with the value of the
// button tapped; `stop()` resolves a pending one with 'stop' (the sheet was closed).
function flowView(app, box, { stopLabel }) {
  const { ui } = app;
  let prog = null;
  let pending = null;
  const settle = (v) => {
    const p = pending;
    pending = null;
    if (p) p(v);
  };
  const place = (...nodes) => {
    prog = null;
    box.replaceChildren(...nodes.flat().filter(Boolean));
  };
  const focusFirst = (sel) => requestAnimationFrame(() => {
    const el = box.querySelector(sel);
    if (el) el.focus({ preventScroll: false });
  });
  return {
    stopLabel,
    progress(fraction, text) {
      if (!prog || !prog.el.isConnected) {
        prog = ui.progress({ label: text });
        box.replaceChildren(prog.el);
      }
      prog.set(fraction, text);
    },
    /**
     * @param {string} message
     * @param {'error'|'warn'|'info'} tone
     * @param {{value: string, label: string, kind?: string, now?: Function}[]} choices
     * @param {string} [title]
     */
    choose(message, tone, choices, title) {
      return new Promise((resolve) => {
        pending = resolve;
        const buttons = choices.map((c) => {
          const b = ui.button(c.label, { kind: c.kind || 'secondary', attrs: { 'data-choice': c.value } });
          b.addEventListener('click', () => {
            if (typeof c.now === 'function') c.now();      // still inside the tap (e.g. a file picker)
            settle(c.value);
          });
          return b;
        });
        place(title ? h('p', { class: 'op-question' }, title) : null, ui.note(message, { tone, live: true }), h('div', { class: 'op-actions' }, buttons));
        ui.announce(message);
        focusFirst('[data-choice]');
      });
    },
    /** @param {string} [message] shown above the box (e.g. "This private link is not complete…") */
    paste(message) {
      return new Promise((resolve) => {
        pending = resolve;
        const f = ui.field({
          label: S.open.pasteLabel, hint: S.open.pasteHint, multiline: true, rows: 3, field: 'privateLink',
          autocomplete: 'off', autocapitalize: 'none', spellcheck: false, hardMax: 20000, inputClass: 'op-paste',
        });
        f.input.setAttribute('autocorrect', 'off');
        const go = ui.button(S.open.openMine, { kind: 'primary', size: 'big', attrs: { 'data-action': 'open-link' } });
        const stop = ui.button(stopLabel, { kind: 'secondary', attrs: { 'data-choice': 'stop' } });
        go.addEventListener('click', () => {
          const link = parseEditLink(f.value);
          if (!link) {
            f.setMessage(S.open.pasteBad, 'error');
            f.input.focus();
            return;
          }
          settle(link);
        });
        stop.addEventListener('click', () => settle(null));
        place(h('p', { class: 'op-intro' }, S.open.pasteIntro), message ? ui.note(message, { tone: 'warn', live: true }) : null, f.el,
          h('div', { class: 'op-actions' }, go, stop));
        focusFirst('textarea');
      });
    },
    stop() {
      settle(pending ? 'stop' : null);
    },
  };
}

/* ------------------------------------------------------------------ opening from a private link */

// a card on this phone that already has this link: its id, publish info, whether it has changes
// guests can't see yet, and how many of its photos are only on this phone (not used on the card)
async function localCopy(app, slug) {
  let infos = [];
  try { infos = await app.store.listPublishInfo(); } catch (e) { infos = []; }
  for (const info of infos) {
    if (info.slug !== slug) continue;
    let loaded = null;
    try { loaded = await app.store.loadCard(info.id, { registry: app.registry }); } catch (e) { loaded = null; }
    if (loaded) return { id: info.id, info, changed: hasChanges(loaded.state, app.registry, info), unused: unusedPhotoCount(loaded.state) };
  }
  return null;
}

// the family keeps this phone's version: if the pasted link holds a newer key (a new private link was
// made on another phone), this phone takes it over — once the server says it works
async function adoptKey(app, local, link) {
  if (!local.info || local.info.editKey === link.key) return;
  try {
    await checkLatest({ slug: link.slug, editKey: link.key });
  } catch (e) {
    return;
  }
  const next = { ...local.info, editKey: link.key, editUrl: APP_ROOT + '?edit=' + link.slug + '#key=' + link.key, savedAt: Date.now() };
  delete next.nextKey;
  delete next.id;
  if (await app.store.savePublishInfo(local.id, next)) rememberInfo(local.id, next);
}

function openText(d) {
  if (d && d.phase === 'download' && Number.isInteger(d.total) && d.total > 0) return S.open.gettingPhotos(Math.min(d.total, (d.done || 0) + 1), d.total);
  if (d && d.phase === 'thumbs' && Number.isInteger(d.total) && d.total > 0) return S.open.preparingPhotos(d.done || 0, d.total);
  return S.open.opening;
}

async function openOnce(app, view, link) {
  view.progress(0.02, S.open.opening);
  // the designs did not load on a patchy start: try once more (a reload would lose the link)
  if (!app.registry && typeof app.loadRegistry === 'function') await app.loadRegistry();
  if (!app.registry) throw new OpenProblem(S.open.designsFailed);
  const local = await localCopy(app, link.slug);
  // the open card is getting photos added right now: the online version would arrive in the middle
  if (local && app.card && app.card.id === local.id && queueStatus(local.id)) throw new OpenProblem(S.open.photosBusy);
  if (local && (local.changed || local.unused > 0)) {
    const text = [local.changed ? S.open.localText : '', local.unused > 0 ? S.open.localUnused(local.unused) : ''].filter(Boolean).join(' ');
    // the choice that loses nothing comes first
    const choice = await view.choose(text, 'warn', [
      { value: 'local', label: S.open.keepLocal, kind: 'primary' },
      { value: 'online', label: S.open.useOnline, kind: 'secondary' },
    ], S.open.localTitle);
    if (choice === 'stop') return null;
    if (choice === 'local') {
      await adoptKey(app, local, link);
      return { cardId: local.id, dropped: null, kept: true };
    }
    view.progress(0.02, S.open.opening);
  }
  const release = wakeLock();
  try {
    const r = await openPublishedCard({
      store: app.store, slug: link.slug, editKey: link.key, registry: app.registry,
      onProgress: (fraction, label, detail) => view.progress(fraction, openText(detail)),
    });
    rememberInfo(r.cardId, await app.store.loadPublishInfo(r.cardId));
    return { cardId: r.cardId, dropped: r.dropped, kept: false };
  } finally {
    release();
  }
}

async function failureOf(app, e) {
  if (e instanceof ApiError) {
    if (e.code === 'offline') return { message: S.open.offline, retry: true };
    if (e.code === 'not_found' || e.status === 404) {
      const server = await serverKnown(app);
      return { message: server && server.mode === 'static' ? S.open.staticHost : S.open.notFound, retry: false };
    }
    if (e.code === 'gone' || e.status === 410) return { message: S.open.gone, retry: false };
    if (e.status === 400) return { message: S.open.pasteBad, retry: false };
    return { message: e.message || S.open.failed, retry: true };
  }
  if (e && e.name === 'OpenProblem' && typeof e.message === 'string' && e.message) return { message: e.message, retry: true };
  if (!app.registry) return { message: S.open.designsFailed, retry: true };
  return { message: S.open.failed, retry: true };
}

// paste (when there is no link yet) → open → on failure: Try again / paste again / stop
async function openFlow(app, view, first, firstNote) {
  let link = first;
  let note = firstNote || '';
  for (;;) {
    if (!link) {
      link = await view.paste(note);
      if (!link || link === 'stop') return null;
    }
    note = '';
    try {
      const r = await openOnce(app, view, link);
      return r;
    } catch (e) {
      const why = await failureOf(app, e);
      app.ui.clearToasts();                         // the same words as a toast would only repeat it
      const choice = await view.choose(why.message, 'error', [
        why.retry ? { value: 'retry', label: S.common.tryAgain, kind: 'primary' } : null,
        { value: 'paste', label: S.open.pasteAgain, kind: why.retry ? 'secondary' : 'primary' },
        { value: 'stop', label: view.stopLabel, kind: 'quiet' },
      ].filter(Boolean));
      if (choice === 'retry') continue;
      if (choice === 'paste') {
        link = null;
        continue;
      }
      return null;
    }
  }
}

function remember(result) {
  if (result && result.cardId) opened.set(result.cardId, { kind: 'link', kept: !!result.kept, dropped: result.dropped || null });
}

// the address boot.js took out of the address bar (a private link), once; '' when there is none
function takeStartLink() {
  let href = '';
  try {
    if (typeof window.wcmEditLink === 'string') href = window.wcmEditLink;
    if ('wcmEditLink' in window) window.wcmEditLink = '';
  } catch (e) {
    href = '';
  }
  return href;
}

/**
 * Start-up hook (app.js): opens the card of a private link in the address (?edit=<slug>#key=<key>).
 * The key is taken out of the address and the history at once.
 * @param {object} app
 * @returns {Promise<{cardId: string, step: string}|undefined>}
 */
export async function startup(app) {
  const href = takeStartLink() || location.href;
  let search = '';
  let hash = '';
  try {
    const u = new URL(href, location.href);
    search = u.search || '';
    hash = u.hash || '';
  } catch (e) { /* not an address: nothing to open */ }
  if (!/[?&]edit=/.test(search) && !/key(?:=|%3[Dd])/.test(hash) && !/[?&]key=/.test(search)) return undefined;
  const link = parseEditLink(href);
  if (location.search || location.hash) {
    try { history.replaceState(null, '', location.pathname); } catch (e) { /* the app still works */ }
  }
  const form = document.getElementById('form');
  if (!form) return undefined;
  const body = h('div', { class: 'op-start__body' });
  const heading = h('h1', { class: 'op-start__title', tabindex: '-1' }, S.open.startTitle);
  form.replaceChildren(h('section', { class: 'card op-start', 'data-sh': 'start' }, heading, body));
  heading.focus({ preventScroll: true });
  const view = flowView(app, body, { stopLabel: S.open.continueWithout });
  const result = await openFlow(app, view, link, link ? '' : S.open.pasteBad);
  if (!result) return undefined;
  remember(result);
  return { cardId: result.cardId, step: 'share' };
}

/**
 * "Change a card I already published": a sheet to paste the private link, then the card opens on
 * its Share step.
 * @param {object} app
 * @param {{note?: string}} [opts]
 * @returns {Promise<boolean>}
 */
export async function openPasteSheet(app, { note = '' } = {}) {
  const { ui } = app;
  await app.flushSave();
  ui.clearToasts();
  const box = h('div', { class: 'op-sheet' });
  let view = null;
  let closed = false;
  const sheet = ui.openSheet({
    title: S.open.linkTitle, body: box, className: 'sheet--op',
    onClose: () => {
      closed = true;
      if (view) view.stop();
    },
  });
  view = flowView(app, box, { stopLabel: S.common.cancel });
  const result = await openFlow(app, view, null, note);
  if (!result) {
    if (!closed) sheet.close({ reason: 'cancel' });
    return false;
  }
  if (!closed) sheet.close({ reason: 'done', noFocus: true });
  remember(result);
  return app.openCard(result.cardId, { step: 'share' });
}

/* ------------------------------------------------------------------ opening a backup (.zip) */

let pickerInput = null;

/**
 * Opens the file picker for a backup (call it inside a tap), then opens the chosen file.
 * @param {object} app
 */
export function pickBackup(app) {
  if (pickerInput) pickerInput.remove();
  const input = h('input', { type: 'file', accept: ZIP_TYPES, class: 'sr-only', tabindex: '-1', 'aria-hidden': 'true' });
  pickerInput = input;
  const done = () => {
    if (pickerInput === input) pickerInput = null;
    input.remove();
  };
  input.addEventListener('change', () => {
    const file = input.files && input.files[0];
    done();
    if (file) openBackup(app, file);
  });
  input.addEventListener('cancel', done);
  document.body.append(input);
  input.click();
}


/**
 * Opens a backup .zip as a new card on this phone (progress in a sheet), then shows it.
 * @param {object} app
 * @param {Blob} file
 * @returns {Promise<boolean>}
 */
export async function openBackup(app, file) {
  const { ui, store } = app;
  await app.flushSave();
  ui.clearToasts();
  const box = h('div', { class: 'op-sheet' });
  let view = null;
  let closed = false;
  const sheet = ui.openSheet({
    title: S.open.backupTitle, body: box, className: 'sheet--op',
    onClose: () => {
      closed = true;
      if (view) view.stop();
    },
  });
  view = flowView(app, box, { stopLabel: S.common.close });
  const release = wakeLock();
  let id = null;
  try {
    view.progress(0.05, S.open.openingBackup);
    const r = await importZip(file, { registry: app.registry });
    // the same card is already on this phone (opened from this backup before?): ask first
    const twin = await twinOf(app, r.state);
    if (twin) {
      const choice = await view.choose(S.open.twinText(twin.title), 'warn', [
        { value: 'open', label: S.open.openTwin, kind: 'primary' },
        { value: 'copy', label: S.open.secondCopy, kind: 'secondary' },
      ], S.open.twinTitle);
      if (choice === 'stop' || closed) return false;
      if (choice === 'open') {
        sheet.close({ reason: 'done', noFocus: true });
        return app.openCard(twin.id);
      }
    }
    view.progress(0.4, S.open.savingBackup);
    id = await store.createCard(r.state);
    const media = store.media(id);
    await media.ready;
    if (!(await media.replaceAll(r.media))) throw new OpenProblem(S.open.quota);
    await ensureThumbs(r.state, media, (pid, done, total) => view.progress(0.5 + 0.5 * (done / Math.max(1, total)), S.open.preparing(done, total)));
    opened.set(id, {
      kind: 'backup', title: deriveTitle(r.state), dropped: r.dropped || null,
      problems: Array.isArray(r.problems) ? r.problems.length : 0,
    });
    if (!closed) sheet.close({ reason: 'done', noFocus: true });
    const shown = await app.openCard(id, { step: STEPS[0] });
    id = null;
    return shown;
  } catch (e) {
    if (id) {
      try { await store.removeCard(id); } catch (e2) { /* best effort */ }
      opened.delete(id);
    }
    const message = e && ['SiteError', 'ZipError', 'OpenProblem'].includes(e.name) && typeof e.message === 'string' && e.message
      ? e.message : S.open.backupFailed;
    if (closed) {
      ui.toast(message, { tone: 'error', ms: 8000 });
      return false;
    }
    const choice = await view.choose(message, 'error', [
      { value: 'again', label: S.open.chooseAgain, kind: 'primary', now: () => pickBackup(app) },
      { value: 'stop', label: S.common.close, kind: 'secondary' },
    ]);
    if (!closed) sheet.close({ reason: choice === 'again' ? 'again' : 'close', noFocus: choice === 'again' });
    return false;
  } finally {
    release();
  }
}

/** Home actions (app.js shows them on "My cards" under "Other ways to start"). */
export const homeActions = [
  { id: 'open-backup', label: S.open.backup, hint: S.open.backupHint, icon: 'cloud', order: 10, run: (app) => pickBackup(app) },
  { id: 'edit-link', label: S.open.link, hint: S.open.linkHint, icon: 'edit', order: 20, run: (app) => { openPasteSheet(app); } },
];

/**
 * After a card from a backup or a private link is on screen (cardOpened): one note about it.
 * @param {object} app
 * @param {{id: string}} card
 */
export function openedNote(app, card) {
  const what = opened.get(card.id);
  if (!what) return;
  opened.delete(card.id);
  const parts = [];
  if (what.kind === 'backup') parts.push(S.open.openedBackup(what.title));
  else parts.push(what.kept ? S.open.keptLocalNote : S.open.openedNote);
  const d = what.dropped;
  if (d && d.photos > 0) parts.push(S.save.droppedPhotos(d.photos));
  if (d && d.music) parts.push(S.save.droppedSong);
  if (what.problems > 0) parts.push(S.open.someLeftOut);
  const bad = !!(d && (d.photos > 0 || d.music)) || what.problems > 0;
  app.ui.toast(parts.join(' '), { tone: bad ? 'warn' : 'ok', ms: bad ? 10000 : 7000 });
}
