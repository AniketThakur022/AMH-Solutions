/* Wedding Card Maker — getting and keeping the invitation link (UI-2B, SPEC §0a, §8.1, §8.8, §9.2, §10.8).
   The Share step draws what this module knows; this module does the work:
   • publish(app, {force}) — "Get my invitation link", "Save changes to my link", "Try again" and
     "Replace it with mine". It always passes the app's OWN state object (app.card.state) to
     api.publishCard: "Replace it with mine" may give photo/song ids fresh ids in that object and save
     the card, so after every force attempt the step is drawn again, the change saved (app.update) and
     the preview refreshed. While sending: a wake lock, the other steps and leaving the page are blocked
     (app.block), and the progress says "Sending 18 of 52 — keep this screen open".
   • per-card job state (busy, progress, error, conflict, result) that survives the step being drawn
     again; listeners (onJob) let the step redraw when it changes.
   • loadLatest(app) ("Load the latest version": api.openPublishedCard replaces this phone's copy —
     asked first, with a backup offered, when the phone has changes guests can't see), rotate(app)
     ("Make a new private link"), openRemoveSheet(app) ("Remove my card from the internet", typing the
     bride's first name), forgetLink(app) ("Get a new link" after the old private link stopped working).
   • banners on every step: 'unpublished' ("You have changes guests can't see yet — Save changes to my
     link", only for a card with a link), 'newer-version' (the quiet checkLatest when a card with a link
     is opened; while it shows, 'unpublished' waits — the two choices exclude each other) and
     'link-problem' (the private link no longer works, or the card is no longer online).
   • "Get my invitation link" shows "Checking the card service…" at once (a second tap does nothing);
     the consent tick is kept per card (setting 'consent:<id>') until the card is online, so sending
     that stopped (a closed page) goes on with the same button — the step says it stopped.
   • "Replace it with mine" and "Load the latest version" ask first; the latter also when this phone
     has photos that are not used on the card (they were never online, and would be removed).
   • While photos are being added to the card, "Load the latest version" waits (it would arrive in
     the middle of them). */

import { h, cleanText, debounce } from './util.js';
import { STEPS, stepForField, toEngineConfig } from './state.js';
import { publishCard, openPublishedCard, checkLatest, deleteCard, rotateKey, ApiError } from './api.js';
import { wakeLock, ensureThumbs } from './media.js';
import { S } from './strings.js';
import { infoOf, rememberInfo, refreshInfo, hasLink, hasChanges, whenText, serverKnown, onShare, publicState } from './share-util.js';
import { runBackup, unusedPhotoCount } from './backup.js';
import { openPasteSheet } from './open-card.js';
import { queueStatus } from './photo-queue.js';

/** Banner ids of this module. */
export const BANNERS = Object.freeze({ changes: 'unpublished', newer: 'newer-version', problem: 'link-problem' });
const BLOCK_ID = 'sending';
const CONSENT = 'consent:';               // setting: the consent box of a card is ticked (until it is online)

/* ------------------------------------------------------------------ per-card job state */

const jobs = new Map();
const jobListeners = new Set();
const progressViews = new Map();          // card id → the ui.progress() on screen
const consents = new Map();               // card id → the consent box is ticked (this page session)
const privateOpen = new Map();            // card id → "Show my private link" is open
const checking = new Set();               // card ids with a checkLatest running
let codeDraft = null;                     // the invitation code as typed (this page session)
let savedCode = '';                       // the code that worked last time (setting 'publishCode')
let codeLoaded = false;
let listening = false;
let appRef = null;                        // the app (for the store), once a card was opened
const bannerShown = new Set();

function blankJob() {
  return { busy: '', fraction: 0, text: '', error: null, conflict: null, done: '', force: false, linkProblem: '' };
}

/**
 * The job state of a card: {busy: ''|'check'|'publish'|'update'|'force'|'latest'|'rotate'|'remove', fraction, text,
 * error: {kind, message, field?, retry?}|null, conflict: {rev, updatedAt}|null, done: ''|'published'|'updated'|'removed',
 * force, linkProblem: ''|'key'|'gone'}. Read it; change it only through this module.
 * @param {string} cardId
 * @returns {object}
 */
export function jobOf(cardId) {
  if (!jobs.has(cardId)) jobs.set(cardId, blankJob());
  return jobs.get(cardId);
}

function setJob(cardId, patch, { quiet = false } = {}) {
  Object.assign(jobOf(cardId), patch);
  if (!quiet) notify(cardId);
}

function notify(cardId) {
  for (const fn of [...jobListeners]) {
    try { fn(cardId); } catch (e) { setTimeout(() => { throw e; }); }
  }
}

/**
 * Calls fn(cardId) whenever a card's job state changes.
 * @param {(cardId: string) => void} fn
 * @returns {() => void} unsubscribe
 */
export function onJob(fn) {
  if (typeof fn !== 'function') return () => {};
  jobListeners.add(fn);
  return () => jobListeners.delete(fn);
}

/**
 * The step tells which progress bar shows this card's sending (it is updated in place).
 * @param {string} cardId
 * @param {{el: Element, set: Function}|null} view
 */
export function bindProgress(cardId, view) {
  if (view) progressViews.set(cardId, view);
  else progressViews.delete(cardId);
}

/**
 * Forgets a finished message ("Done…") or an error once the family moves on.
 * @param {string} cardId
 */
export function clearOutcome(cardId) {
  const j = jobOf(cardId);
  if (j.busy) return;
  j.done = '';
  if (j.error && j.error.kind !== 'key' && j.error.kind !== 'gone') j.error = null;
}

/** @param {string} cardId @returns {boolean} the consent box is ticked */
export function consentGiven(cardId) {
  return consents.get(cardId) === true;
}

/**
 * Ticks or clears the consent box of a card. It is kept (setting 'consent:<id>') until the card is
 * online, so sending that stopped half-way (a closed page) can go on without asking again.
 * @param {string} cardId
 * @param {boolean} on
 */
export function setConsent(cardId, on) {
  if (typeof cardId !== 'string' || !cardId) return;
  consents.set(cardId, !!on);
  keepConsent(cardId, !!on);
  const j = jobOf(cardId);
  if (on && j.error && j.error.kind === 'consent') j.error = null;
}

function keepConsent(cardId, on) {
  const store = appRef && appRef.store;
  if (!store) return;
  store.setSetting(CONSENT + cardId, on ? true : undefined).catch(() => { /* remembered for this session */ });
}

// the consent tick of a card from an earlier page (sending stopped before the card was online)
async function loadConsent(app, cardId) {
  if (consents.has(cardId) || !app.store) return;
  let v = null;
  try { v = await app.store.getSetting(CONSENT + cardId); } catch (e) { v = null; }
  if (v === true && !consents.has(cardId)) {
    consents.set(cardId, true);
    notify(cardId);
  }
}

/** @returns {string} the invitation code to show in its field */
export function publishCodeValue() {
  return codeDraft !== null ? codeDraft : savedCode;
}

/**
 * The invitation code as typed.
 * @param {string} v
 */
export function setCodeDraft(v) {
  codeDraft = String(v == null ? '' : v);
  for (const j of jobs.values()) if (j.error && j.error.kind === 'code') j.error = null;
}

/** @param {string} cardId @returns {boolean} "Show my private link" is open */
export function privateShown(cardId) {
  return privateOpen.get(cardId) === true;
}

/**
 * Opens or closes "Show my private link".
 * @param {string} cardId
 * @param {boolean} on
 */
export function setPrivateShown(cardId, on) {
  privateOpen.set(cardId, !!on);
}

async function loadSavedCode(store) {
  if (codeLoaded || !store) return;
  codeLoaded = true;
  try {
    const v = await store.getSetting('publishCode');
    if (typeof v === 'string' && v.length <= 200) savedCode = v;
  } catch (e) { /* none */ }
}

/* ------------------------------------------------------------------ errors */

// a config path (from validation or the server) → the state path of the field to show
function statePath(field, state) {
  const f = String(field || '');
  const parts = f.split('.');
  switch (parts[0]) {
    case 'couple': {
      if (parts.length < 2) return 'bride.name';
      const brideFirst = !state || state.order !== 'groom-first';
      const who = (parts[1] === 'first') === brideFirst ? 'bride' : 'groom';
      return who + '.' + (parts[2] === 'parents' ? 'parentsLine' : 'name');
    }
    case 'side': return 'sender';
    case 'date': return 'wedding.date';
    case 'timeText': case 'city': return 'wedding.' + parts[0];
    case 'timeZone': case 'utcOffset': return 'wedding.timeZone';
    case 'phoneCode': return 'rsvp.code';
    case 'shubh': return 'blessing';
    case 'whatsappMessage': case 'guestLabel': return 'message.text';
    case 'heroPhotos': return 'cover';
    case 'photos': case 'widePhotos': case 'invitePhoto': case 'quotePhoto': case 'closingPhoto': case 'gallery': return 'photos';
    case 'musicStart': return 'music.start';
    case 'events': return 'events';
    default: return f;
  }
}

/**
 * "Fix this" for an error the server or the publishing check found in a field.
 * @param {object} app
 * @param {{field?: string, message?: string}} error
 * @returns {Promise<boolean>}
 */
export function fixError(app, error) {
  const c = app.card;
  const field = error && typeof error.field === 'string' ? error.field : '';
  return app.fix({ step: stepForField(field), field: statePath(field, c && c.state) || 'bride.name', message: error && error.message });
}

function classify(e) {
  if (!(e instanceof ApiError)) return { error: { kind: 'other', message: S.share.failed, retry: true } };
  switch (e.code) {
    case 'offline': return { error: { kind: 'offline', message: S.share.stopped, retry: true } };
    case 'changed': return { error: null, conflict: { rev: e.rev, updatedAt: e.updatedAt } };
    case 'consent': return { error: { kind: 'consent', message: S.share.consentNeeded } };
    case 'code_required': case 'code_wrong': return { error: { kind: 'code', message: e.message } };
    case 'invalid': return { error: { kind: 'invalid', message: e.message, field: e.field || '' } };
    case 'not_found': return { error: null, linkProblem: 'key' };
    case 'gone': return { error: null, linkProblem: 'gone' };
    default: return { error: { kind: 'other', message: e.message || S.share.failed, retry: true } };
  }
}

/**
 * The private link stopped working (404 — the server cannot say why): the card's public file tells
 * whether the card is still online for guests ('moved': a new private link was made on another phone)
 * or not ('removed'); without an answer it stays 'key' (either).
 * @param {string} kind 'key' | 'gone'
 * @param {string} slug
 * @returns {Promise<string>} 'moved' | 'removed' | 'key' | 'gone'
 */
async function refineProblem(kind, slug) {
  if (kind !== 'key') return kind;
  const where = await publicState(slug);
  return where === 'live' ? 'moved' : where === 'gone' ? 'removed' : 'key';
}

// what a send holds: the photos shown on the card (two sizes each), the song, the link picture
function planOf(state, registry) {
  try {
    const c = toEngineConfig(state, { registry, mode: 'site' });
    const hero = Array.isArray(c.heroPhotos) ? c.heroPhotos[0] : '';
    return { photos: Object.keys(c.photos || {}).length, song: c.music ? 1 : 0, og: hero && c.photos && c.photos[hero] ? 1 : 0 };
  } catch (e) {
    return null;
  }
}

// "Sending photo 4 of 23 — …" while the whole card goes up (photos first, then the song, then the
// link picture); a send of only some files (changes, or going on after a stop) shows how far it is
function progressText(fraction, detail, plan) {
  const d = detail && typeof detail === 'object' ? detail : {};
  if (d.phase === 'upload' && Number.isInteger(d.total) && d.total > 0) {
    const i = Math.min(d.total - 1, Math.max(0, Number.isInteger(d.done) ? d.done : 0));
    const whole = plan && plan.photos >= 0 ? plan.photos * 2 + plan.song : -1;
    if (plan && (d.total === whole || d.total === whole + plan.og)) {
      if (i < plan.photos * 2) return S.share.sendingPhoto(Math.floor(i / 2) + 1, plan.photos);
      if (plan.song && i === plan.photos * 2) return S.share.sendingSong;
      return S.share.sendingPicture;
    }
    return S.share.sendingPart(Math.max(1, Math.min(99, Math.round((+fraction || 0) * 100))));
  }
  if (d.phase === 'commit') return S.share.savingOnline;
  if (d.phase === 'done') return S.share.doneShort;
  return S.share.prepare;
}

/* ------------------------------------------------------------------ publish / save changes / replace */

/**
 * "Get my invitation link", "Save changes to my link", "Try again" and (force) "Replace it with mine".
 * Checks first (things to fix, consent, the invitation code, the server), then sends with progress.
 * @param {object} app
 * @param {{force?: boolean}} [opts]
 * @returns {Promise<boolean>} true when the card is online in this version
 */
export async function publish(app, { force = false } = {}) {
  const card = app.card;
  if (!card || !app.store) return false;
  const id = card.id;
  const j = jobOf(id);
  if (j.busy) return false;
  const { errors } = app.problems();
  if (errors.length) {
    setJob(id, { error: { kind: 'errors', message: S.share.fixBeforeSending }, done: '' });
    if (onShare(app, id)) focusSoon(focusTargets(jobOf(id)));
    return false;
  }
  // at once, before anything is awaited: the button gives way to "Checking the card service…", and
  // a second tap (or a slow answer from the service) never starts a second send
  setJob(id, { busy: 'check', error: null, done: '' });
  const stop = (error) => {
    setJob(id, { busy: '', error, done: '' });
    if (error && onShare(app, id)) focusSoon(focusTargets(jobOf(id)));
    return false;
  };
  let info;
  let server;
  try {
    info = await refreshInfo(app.store, id);      // fresh: another tab may have published meanwhile
    server = app.server;
    if (server.mode === 'checking') server = await serverKnown(app);
    if (server.mode !== 'server') server = await app.recheckServer();
  } catch (e) {
    return stop({ kind: 'other', message: S.share.failed, retry: true });
  }
  const first = !hasLink(info);
  if (first && !consentGiven(id)) return stop({ kind: 'consent', message: S.share.consentNeeded });
  if (server.mode === 'offline') return stop({ kind: 'offline', message: S.share.noInternet, retry: true });
  if (server.mode !== 'server') return stop({ kind: 'other', message: S.share.noService });
  const code = first ? cleanText(publishCodeValue()) : '';
  if (first && server.needsCode && !code) return stop({ kind: 'code', message: S.share.codeNeeded });
  if (!app.card || app.card.id !== id) return stop(null);

  const plan = planOf(card.state, app.registry);
  setJob(id, { busy: force ? 'force' : first ? 'publish' : 'update', fraction: 0.02, text: S.share.prepare, error: null, conflict: null, done: '', force: !!force });
  hideBanner(app, BANNERS.changes);
  const release = wakeLock();
  app.block(BLOCK_ID, { message: S.share.blocked, steps: STEPS.filter((s) => s !== 'share'), leave: true });
  let result = null;
  let failure = null;
  try {
    await app.flushSave();
    result = await publishCard({
      store: app.store, cardId: id, state: card.state, media: card.media, registry: app.registry,
      publishCode: code || undefined, consent: consentGiven(id), force: !!force,
      onProgress: (fraction, label, detail) => {
        const text = progressText(fraction, detail, plan);
        setJob(id, { fraction, text }, { quiet: true });
        const v = progressViews.get(id);
        if (v && v.el.isConnected) v.set(fraction, text);
      },
    });
  } catch (e) {
    failure = e;
  } finally {
    release();
    app.unblock(BLOCK_ID);
  }
  const renamed = (result && result.renamed) || (failure && failure.renamed) || null;
  if (result) {
    const saved = { ...result };
    delete saved.renamed;
    rememberInfo(id, saved);
    if (first && code) {
      savedCode = code;
      codeDraft = null;
      try { await app.store.setSetting('publishCode', code); } catch (e) { /* remembered for this session */ }
    }
    if (first) {
      privateOpen.set(id, !!result.unsaved);
      keepConsent(id, false);                         // online now: a new link later asks again
    }
    setJob(id, { busy: '', fraction: 1, error: null, conflict: null, linkProblem: '', done: first ? 'published' : 'updated' }, { quiet: true });
    hideBanner(app, BANNERS.newer);
    hideBanner(app, BANNERS.problem);
  } else {
    const c = classify(failure);
    const problem = c.linkProblem ? await refineProblem(c.linkProblem, info && info.slug) : '';
    setJob(id, { busy: '', fraction: 0, done: '', error: c.error, conflict: c.conflict || null, linkProblem: problem || jobOf(id).linkProblem }, { quiet: true });
    if (problem) showLinkProblem(app, id, problem);
  }
  // "Replace it with mine" may have changed photo/song ids (and seq) in this very state object
  if (force || renamed) await afterForce(app, card, renamed);
  notify(id);
  syncBanners(app);
  if (result && app.card && app.card.id === id) {
    // the step says it ("Your card is now safe online…" / "Done. Everyone…"); a toast would cover
    // "Send on WhatsApp", the very next thing to tap
    if (onShare(app, id)) {
      app.ui.announce(first ? S.share.published : S.share.updated);
      focusSoon(['[data-sh="guests-title"]']);
    } else {
      app.ui.toast(first ? S.share.published : S.share.updated, { tone: 'ok', ms: 7000 });
    }
  } else if (!result && onShare(app, id)) {
    focusSoon(focusTargets(jobOf(id)));
  }
  return !!result;
}

// where the family's eyes (and the keyboard focus) go after a failed attempt
function focusTargets(j) {
  if (j.conflict) return ['[data-action="load-latest"]'];
  const kind = j.error ? j.error.kind : '';
  if (kind === 'consent') return ['[data-field="consent"]'];
  if (kind === 'code') return ['[data-field="publishCode"]'];
  if (kind === 'errors') return ['.sh-checklist .problems .btn'];
  return ['[data-sh="status"] .btn', '[data-sh="status"] .note'];
}

let quietUpdate = false;           // an update made by this module: it is not a change by the family

async function afterForce(app, card, renamed) {
  const now = app.card;
  if (!now || now.id !== card.id || now.state !== card.state) return;
  if (renamed && Object.keys(renamed).length) {
    try { await ensureThumbs(card.state, card.media); } catch (e) { /* the photos step makes them later */ }
  }
  quietUpdate = true;
  try {
    app.update(() => true);       // saved again (other tabs learn the new ids) and drawn again
  } finally {
    quietUpdate = false;
  }
  app.refreshPreview();
}

// focuses the first of the selectors (in this order) that matches inside the step, once it is drawn
function focusSoon(selectors) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    let el = null;
    for (const s of selectors) {
      el = document.querySelector('#form ' + s);
      if (el) break;
    }
    if (!el) return;
    if (!el.matches('button, a[href], input, textarea, select') && !el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    try { el.scrollIntoView({ block: 'center' }); } catch (e) { /* old browser */ }
    el.focus({ preventScroll: true });
  }));
}

/**
 * "Replace it with mine" (after "This card was changed on another phone"): asks first — the other
 * phone's changes would no longer be seen by guests — then puts this phone's card online.
 * @param {object} app
 * @returns {Promise<boolean>}
 */
export async function replaceMine(app) {
  const card = app.card;
  if (!card) return false;
  const id = card.id;
  const j = jobOf(id);
  if (j.busy) return false;
  const when = j.conflict ? whenText(j.conflict.updatedAt) : '';
  app.ui.clearToasts();
  const ok = await app.ui.confirm({
    title: S.share.replaceTitle, message: when ? S.share.replaceText(when) : S.share.replaceTextNoDate,
    confirmLabel: S.share.replaceMine, cancelLabel: S.common.cancel, danger: true,
  });
  if (!ok || !app.card || app.card.id !== id) return false;
  return publish(app, { force: true });
}

/**
 * The banner's "Save changes to my link": goes to the Share step and sends the changes.
 * @param {object} app
 * @returns {Promise<boolean>}
 */
export async function saveChanges(app) {
  if (!app.card) {
    hideAllBanners(app);
    return false;
  }
  if (!onShare(app, app.card.id) && !(await app.go('share'))) return false;
  return publish(app);
}

/* ------------------------------------------------------------------ the latest version */

function confirmReplace(app, { changed, unused }) {
  const { ui } = app;
  const backupBtn = changed ? ui.button(S.share.backupFirst, { kind: 'secondary', icon: 'cloud', attrs: { 'data-action': 'backup-first' } }) : null;
  if (backupBtn) backupBtn.addEventListener('click', () => runBackup(app));
  ui.clearToasts();                                   // an earlier note never covers the question
  const message = [changed ? S.share.loadLatestText : S.share.loadLatestOnly, unused > 0 ? S.share.loadLatestUnused(unused) : ''].filter(Boolean).join(' ');
  return ui.confirm({
    title: S.share.loadLatestTitle, message,
    confirmLabel: S.share.loadLatest, cancelLabel: S.share.keepThis, danger: true, extra: backupBtn,
  });
}

/**
 * "Load the latest version": the online version replaces this phone's copy of the card
 * (api.openPublishedCard), then the card is opened again. Asks first — with "Save a backup copy
 * first" — when this phone has changes guests can't see yet.
 * @param {object} app
 * @returns {Promise<boolean>}
 */
export async function loadLatest(app) {
  const card = app.card;
  if (!card) return false;
  const id = card.id;
  if (jobOf(id).busy) return false;
  if (queueStatus(id)) {
    // photos are being added to this very card: the online version would arrive in the middle of them
    app.ui.toast(S.share.waitForPhotos, { tone: 'warn', ms: 7000 });
    return false;
  }
  const info = await refreshInfo(app.store, id);
  if (!hasLink(info)) return false;
  // photos not used on the card were never online: the online version would remove them from this phone
  const changed = hasChanges(card.state, app.registry, info) || !!jobOf(id).conflict;
  const unused = unusedPhotoCount(card.state);
  if (changed || unused > 0) {
    if (!(await confirmReplace(app, { changed, unused }))) return false;
  }
  if (queueStatus(id)) {
    app.ui.toast(S.share.waitForPhotos, { tone: 'warn', ms: 7000 });
    return false;
  }
  if (!app.card || app.card.id !== id) return false;
  await app.flushSave();
  const { ui } = app;
  ui.clearToasts();
  const prog = ui.progress({ label: S.share.gettingLatest });
  const result = h('div', { class: 'sh-sheetmsg' });
  const sheet = ui.openSheet({ title: S.share.loadLatestTitle, body: [prog.el, result], dismissable: false, className: 'sheet--sh-progress' });
  setJob(id, { busy: 'latest' });
  const release = wakeLock();
  try {
    await openPublishedCard({
      store: app.store, slug: info.slug, editKey: info.editKey, registry: app.registry,
      onProgress: (fraction, label, d) => prog.set(fraction, latestText(d)),
    });
    rememberInfo(id, await app.store.loadPublishInfo(id));
    setJob(id, { busy: '', conflict: null, error: null, done: '', linkProblem: '' }, { quiet: true });
    hideBanner(app, BANNERS.newer);
    hideBanner(app, BANNERS.problem);
    sheet.close({ noFocus: true });
    if (app.card && app.card.id === id) await app.reloadCard();
    ui.toast(S.share.latestLoaded, { tone: 'ok', ms: 7000 });
    return true;
  } catch (e) {
    const c = classify(e);
    const problem = c.linkProblem ? await refineProblem(c.linkProblem, info.slug) : '';
    setJob(id, { busy: '', linkProblem: problem || jobOf(id).linkProblem }, { quiet: true });
    if (problem) showLinkProblem(app, id, problem);
    prog.el.hidden = true;
    const close = ui.button(S.common.close, { kind: 'secondary' });
    const again = ui.button(S.common.tryAgain, { kind: 'primary' });
    close.addEventListener('click', () => sheet.close());
    again.addEventListener('click', () => { sheet.close(); setTimeout(() => loadLatest(app), 0); });
    const msg = c.error ? c.error.message : problem ? problemText(problem) : S.share.failed;
    result.replaceChildren(ui.note(msg, { tone: 'error', live: true }), h('div', { class: 'sh-actions' }, c.error && c.error.retry ? again : null, close));
    (c.error && c.error.retry ? again : close).focus({ preventScroll: true });
    return false;
  } finally {
    release();
    notify(id);
  }
}

function latestText(d) {
  if (d && d.phase === 'download' && Number.isInteger(d.total) && d.total > 0) return S.share.latestPhotos(Math.min(d.total, (d.done || 0) + 1), d.total);
  if (d && d.phase === 'thumbs' && Number.isInteger(d.total) && d.total > 0) return S.share.latestPreparing(d.done || 0, d.total);
  return S.share.gettingLatest;
}

/* ------------------------------------------------------------------ private link */

/**
 * "Make a new private link": the old one stops working (asked first).
 * @param {object} app
 * @returns {Promise<boolean>}
 */
export async function rotate(app) {
  const card = app.card;
  if (!card) return false;
  const id = card.id;
  if (jobOf(id).busy) return false;
  app.ui.clearToasts();
  const ok = await app.ui.confirm({ title: S.share.rotateTitle, message: S.share.rotateText, confirmLabel: S.share.rotate, cancelLabel: S.common.cancel });
  if (!ok || !app.card || app.card.id !== id) return false;
  setJob(id, { busy: 'rotate', error: null, done: '' });
  let done = false;
  try {
    const next = await rotateKey({ store: app.store, cardId: id });
    rememberInfo(id, next);
    privateOpen.set(id, true);
    setJob(id, { busy: '' }, { quiet: true });
    app.ui.toast(S.share.rotateDone, { tone: 'ok', ms: 9000 });
    done = true;
    return true;
  } catch (e) {
    const c = classify(e);
    const info = infoOf(id);
    const problem = c.linkProblem ? await refineProblem(c.linkProblem, info && info.slug) : '';
    setJob(id, { busy: '', linkProblem: problem || jobOf(id).linkProblem }, { quiet: true });
    if (problem) showLinkProblem(app, id, problem);
    // said plainly either way: the family tapped and waits for an answer
    app.ui.alert(problem ? problemText(problem) : c.error ? c.error.message : S.share.failed, { title: S.share.rotateTitle });
    return false;
  } finally {
    notify(id);
    // the step was drawn again: the keyboard focus goes to the new private link (not lost on the page)
    if (done && onShare(app, id)) focusSoon(['[data-action="copy-private"]', '[data-sh="private-link"]']);
  }
}

const sameName = (a, b) => cleanText(a).normalize('NFC').toLowerCase() === cleanText(b).normalize('NFC').toLowerCase();

/**
 * "Remove my card from the internet": a sheet where the bride's first name is typed to confirm.
 * The card stays on this phone (photos it had only online are downloaded first by api.deleteCard).
 * @param {object} app
 */
export function openRemoveSheet(app) {
  const card = app.card;
  if (!card) return;
  const { ui } = app;
  const id = card.id;
  const st = card.state;
  const name = cleanText(st && st.bride && st.bride.name) || cleanText(st && st.groom && st.groom.name);
  ui.clearToasts();
  const typed = ui.field({ label: S.share.removeType(name), hint: S.share.removeTypeHint, field: 'removeName', autocomplete: 'off', spellcheck: false, hardMax: 200 });
  const go = ui.button(S.share.removeConfirm, { kind: 'danger', disabled: true, attrs: { 'data-action': 'remove-confirm' } });
  const cancel = ui.button(S.common.cancel, { kind: 'secondary' });
  const status = h('div', { class: 'sh-sheetmsg', 'aria-live': 'polite' });
  const sheet = ui.openSheet({
    title: S.share.removeTitle,
    body: [h('p', { class: 'sheet__intro' }, S.share.removeText), typed.el, status],
    footer: [cancel, go],
    className: 'sheet--sh-remove',
    initialFocus: typed.input,
  });
  const matches = () => !!name && sameName(typed.value, name);
  typed.input.addEventListener('input', () => { go.disabled = !matches(); });
  cancel.addEventListener('click', () => sheet.close({ reason: 'cancel' }));
  go.addEventListener('click', async () => {
    if (!matches() || jobOf(id).busy) return;
    let removedNow = false;
    go.disabled = true;
    cancel.disabled = true;
    typed.input.disabled = true;
    status.replaceChildren(h('p', { class: 'sh-working' }, h('span', { class: 'loading__spin', 'aria-hidden': 'true' }), S.share.removing));
    setJob(id, { busy: 'remove', error: null });
    try {
      await deleteCard({ store: app.store, cardId: id });
      rememberInfo(id, null);
      privateOpen.delete(id);
      consents.delete(id);
      keepConsent(id, false);
      setJob(id, { ...blankJob(), done: 'removed' }, { quiet: true });
      hideAllBanners(app);
      sheet.close({ reason: 'done', noFocus: true });
      app.ui.toast(S.share.removed, { tone: 'ok', ms: 8000 });
      removedNow = true;
    } catch (e) {
      setJob(id, { busy: '' }, { quiet: true });
      status.replaceChildren(ui.note(e instanceof ApiError ? e.message : S.share.failed, { tone: 'error', live: true }));
      cancel.disabled = false;
      typed.input.disabled = false;
      go.disabled = !matches();
    } finally {
      notify(id);
      syncBanners(app);
      // the step was drawn again (the first-publish screen): the focus goes to its button
      if (removedNow && onShare(app, id)) focusSoon(['[data-action="publish"]', '.sh-get .card__title']);
    }
  });
}

/**
 * "Get a new link": after the private link stopped working, this phone forgets it; the next
 * "Get my invitation link" makes a new link (asked first).
 * @param {object} app
 * @returns {Promise<boolean>}
 */
export async function forgetLink(app) {
  const card = app.card;
  if (!card) return false;
  app.ui.clearToasts();
  const ok = await app.ui.confirm({ title: S.share.getNewLinkTitle, message: S.share.getNewLinkText, confirmLabel: S.share.getNewLink, cancelLabel: S.common.cancel });
  if (!ok || !app.card || app.card.id !== card.id) return false;
  await app.store.removePublishInfo(card.id);
  rememberInfo(card.id, null);
  privateOpen.delete(card.id);
  consents.delete(card.id);
  keepConsent(card.id, false);
  setJob(card.id, blankJob(), { quiet: true });
  hideAllBanners(app);
  if (!onShare(app, card.id)) await app.go('share');
  notify(card.id);
  if (onShare(app, card.id)) focusSoon(['[data-action="publish"]', '.sh-get .card__title']);
  return true;
}

/* ------------------------------------------------------------------ banners and the quiet check */

function showBanner(app, bid, opts) {
  bannerShown.add(bid);
  app.showBanner(bid, opts);
}

function hideBanner(app, bid) {
  if (!bannerShown.has(bid)) return;
  bannerShown.delete(bid);
  app.hideBanner(bid);
}

/**
 * Hides every banner of this module (another card was opened, or none is open).
 * @param {object} app
 */
export function hideAllBanners(app) {
  for (const bid of Object.values(BANNERS)) hideBanner(app, bid);
}

/**
 * Shows or hides "You have changes guests can't see yet — Save changes to my link" for the open card.
 * @param {object} app
 */
export function syncBanners(app) {
  const card = app.card;
  if (!card) {
    hideAllBanners(app);
    return;
  }
  const info = infoOf(card.id);
  if (info === undefined) return;
  const j = jobOf(card.id);
  // while "A newer version … [Load the latest version]" shows, "Save changes to my link" waits: the two
  // choices exclude each other ("Not now" on the newer version brings it back)
  const show = hasLink(info) && !j.busy && !j.linkProblem && !j.conflict && !bannerShown.has(BANNERS.newer)
    && hasChanges(card.state, app.registry, info);
  if (show && !bannerShown.has(BANNERS.changes)) {
    showBanner(app, BANNERS.changes, {
      tone: 'warn',
      message: S.share.changesBanner,
      actions: [{ label: S.share.saveChanges, kind: 'primary', run: () => saveChanges(app) }],
    });
  } else if (!show) {
    hideBanner(app, BANNERS.changes);
  }
}

function showNewer(app, cardId, updatedAt) {
  const when = whenText(updatedAt);
  const c = app.card;
  const mine = !!c && c.id === cardId && hasChanges(c.state, app.registry, infoOf(cardId));
  hideBanner(app, BANNERS.changes);
  showBanner(app, BANNERS.newer, {
    tone: 'info',
    message: (when ? S.share.newerBanner(when) : S.share.newerBannerNoDate) + (mine ? ' ' + S.share.newerAlsoMine : ''),
    actions: [
      { label: S.share.loadLatest, kind: 'primary', run: () => loadLatest(app) },
      {
        label: S.share.notNow,
        kind: 'secondary',
        run: () => {
          hideBanner(app, BANNERS.newer);
          syncBanners(app);
        },
      },
    ],
  });
}

/**
 * What the family is told when the private link stopped working or the card is no longer online.
 * @param {string} kind 'moved' | 'removed' | 'gone' | 'key'
 * @returns {string}
 */
export function problemText(kind) {
  return { moved: S.share.keyMoved, removed: S.share.removedElsewhere, gone: S.share.goneText }[kind] || S.share.keyGone;
}

function showLinkProblem(app, cardId, kind) {
  if (!app.card || app.card.id !== cardId) return;
  if (jobOf(cardId).linkProblem !== kind) {
    jobOf(cardId).linkProblem = kind;
    notify(cardId);                                  // the Share step says it too
  }
  hideBanner(app, BANNERS.changes);
  hideBanner(app, BANNERS.newer);
  const paste = { label: S.share.pasteNew, kind: 'primary', run: () => openPasteSheet(app) };
  const fresh = { label: S.share.getNewLink, kind: kind === 'removed' ? 'primary' : 'secondary', run: () => forgetLink(app) };
  const later = { label: S.share.notNow, kind: 'secondary', run: () => hideBanner(app, BANNERS.problem) };
  const actions = { moved: [paste, later], removed: [fresh, later], gone: [later] }[kind] || [paste, fresh];
  showBanner(app, BANNERS.problem, { tone: 'error', message: problemText(kind), actions });
}

// the online version is newer than this phone's? Quiet: no internet or a busy server says nothing
async function quietCheck(app, cardId, info) {
  if (checking.has(cardId)) return;
  checking.add(cardId);
  try {
    const server = await serverKnown(app);
    if (!server || server.mode !== 'server') return;
    let latest;
    try {
      latest = await checkLatest({ slug: info.slug, editKey: info.editKey });
    } catch (e) {
      // a key change whose answer was lost: the new key may be the one that works
      if (!(e instanceof ApiError) || e.status !== 404 || !info.nextKey) throw e;
      latest = await checkLatest({ slug: info.slug, editKey: info.nextKey });
    }
    if (!app.card || app.card.id !== cardId) return;
    if (Number.isInteger(latest.rev) && latest.rev > info.rev && !jobOf(cardId).busy) showNewer(app, cardId, latest.updatedAt);
  } catch (e) {
    if (!app.card || app.card.id !== cardId || !(e instanceof ApiError)) return;
    if (e.status === 404 || e.code === 'not_found') {
      const kind = await refineProblem('key', info.slug);
      if (app.card && app.card.id === cardId) showLinkProblem(app, cardId, kind);
    } else if (e.status === 410 || e.code === 'gone') {
      showLinkProblem(app, cardId, 'gone');
    }
  } finally {
    checking.delete(cardId);
  }
}

function listen(app) {
  appRef = app;
  if (listening) return;
  listening = true;
  // a page put away (or kept in the back/forward cache) never comes back with the private link shown
  window.addEventListener('pagehide', () => {
    if (!privateOpen.size) return;
    privateOpen.clear();
    const c = app.card;
    if (c && onShare(app, c.id)) app.refresh();
  });
  const soon = debounce(() => syncBanners(app), 400);
  app.onStateChange(() => {
    const c = app.card;
    if (c && !quietUpdate) clearOutcome(c.id);
    soon();
  });
}

/**
 * A card was opened (app.js cardOpened hook): its publish info is read, the unpublished-changes banner
 * set, and — for a card with a link — the online version is checked quietly.
 * @param {object} app
 * @param {{id: string, state: object, media: object}} card
 * @returns {Promise<void>}
 */
export async function publishOpened(app, card) {
  listen(app);
  loadSavedCode(app.store);
  hideAllBanners(app);
  const info = await refreshInfo(app.store, card.id);
  if (!app.card || app.card.id !== card.id) return;
  const j = jobOf(card.id);
  if (j.linkProblem) {
    j.linkProblem = '';              // found again by the quiet check if it still holds (a new key may have come)
    notify(card.id);
  }
  if (!hasLink(info)) await loadConsent(app, card.id);
  // sending began on an earlier page but the card never got online (the page was closed half-way)
  if (info && !hasLink(info) && !j.busy && !j.error && !j.done) {
    setJob(card.id, { error: { kind: 'stopped', message: S.share.stoppedEarlier } });   // the big button goes on
  }
  syncBanners(app);
  if (hasLink(info) && !j.busy) quietCheck(app, card.id, info);
}

/**
 * The open card was closed (app.js cardClosed hook): its banners go.
 * @param {object} app
 */
export function publishClosed(app) {
  hideAllBanners(app);
}
