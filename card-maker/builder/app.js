/* Wedding Card Maker — the builder app shell (UI-1; UI-2 extends it).

   START-UP  templates/templates.json → openStore({registry}) → startup hooks (below) → open the
   card named by the history entry (reload), else setting 'currentCard', else "My cards".
   api.checkServer() runs in the background; the first screen never waits for it.

   ROUTER  One history entry per step and per open sheet/dialog. Entries are
   {wcm: 1, v: 'home'|'step', card, step, sheet: <open sheets>, back: <the entry below>}.
   The phone's Back closes the top sheet, otherwise goes to the previous entry (the previous
   step). The in-app Back button uses history.back() when the entry below is the previous step,
   so both Backs agree. popstate re-syncs the screen to whatever entry the browser lands on
   (closing sheets, switching steps or cards); a removed card falls back to "My cards".
   Preview frames are navigated with location.replace(), so they never add entries.

   STEP MODULES  steps/*.js export {id, title, render(ctx)} and optionally `heading` and `intro`
   (shown above the form by the shell). render(ctx) returns a Node; it is called again after
   ctx.update(…, {render: true}) with the focus and scroll kept. The ctx (SPEC §9.3):
     ctx.state            the card's state (§5) — change it only inside ctx.update()
     ctx.update(mutator, {render = true, preview = true, save = true})
                          runs mutator(state); return false from it for "nothing changed".
                          Then: autosave ≈ 700 ms later (store.saveCard), live preview ≈ 600 ms
                          after the last change, header title, "things to fix", and — with
                          render: true — the step is rendered again. Text fields use
                          {render: false} so typing (and Hindi keyboards) is never interrupted.
     ctx.media ctx.store ctx.cardId ctx.registry
     ctx.server           the latest api.checkServer() result; {mode: 'checking', …} until known
     ctx.go(stepId)       next screen (one history entry); blocked steps show their message
     ctx.fix(item)        "Fix this" for a validateState item {step, field, message}
     ctx.ui ctx.S         ui.js and strings.js
     ctx.app              the extension API below
     ctx.step             this step's id
     ctx.watch(fn)        fn(state) after every update that did not re-render this step
     ctx.onLeave(fn)      cleanup when the step is left or rendered again
     ctx.rerender()       render this step again now

   "FIX THIS"  fix(item) goes to item.step and focuses the control whose data-field equals
   item.field (a state path: 'bride.name', 'wedding.date', 'events.3.mapUrl', 'albums.0.title').
   Radio groups carry data-field on their <fieldset>. When nothing matches, the last segment is
   dropped and the lookup repeats ('music.start' → 'music'); closed disclosures open themselves
   (ui.focusField and the 'wcm:reveal' event). UI-2 marks its controls the same way.

   EXTENSION POINTS FOR UI-2 (no edits to UI-1 files needed)
   1. Optional named exports of any step module (collected once at start):
        homeActions: [{id, label, hint?, icon?, order?, run(app)}]
                     buttons on "My cards" under "Other ways to start" (run is called inside the
                     click, so it may open a file picker); e.g. "Open a backup (.zip)",
                     "Change a card I already published".
        startup(app) → Promise<{cardId?: string, step?: string}|void>
                     runs before the first card opens (?edit=<slug>#key=…: read it,
                     history.replaceState(null, '', location.pathname), openPublishedCard, then
                     return {cardId}). The first hook that returns a cardId wins.
        cardOpened(app, {id, state, media})
                     after any card opens (e.g. the quiet background checkLatest).
        backup(app)  "Save a backup copy" (header and save sheet); default: go to Share.
   2. The `app` object (also ctx.app) — see the `app` definition near the end of this file:
        app.showBanner(id, {message, actions: [{label, run, kind}], tone}) / app.hideBanner(id)
                     a sticky banner under the header (e.g. "You have changes guests can't
                     see yet — Save changes to my link")
        app.block(id, {message, steps = ['share'], leave = true}) / app.unblock(id) / app.isBlocked(step)
                     while photos are being prepared: going to those steps shows the message,
                     and leaving the page asks first (beforeunload)
        app.server / app.recheckServer() → Promise<server> / app.onServerChange(fn) → unsubscribe
        app.onStateChange(fn) → unsubscribe     fn(state, card) after every update and card open
        app.addHomeAction(action)                the same as homeActions, at run time
        app.openCard(id, {step}) · app.newCard() · app.showHome() · app.closeCard() ·
        app.reloadCard() · app.go(step) · app.back() · app.fix(item) · app.update(…) ·
        app.noteBackup(ms) (after a backup copy was saved: the header shows "Last backup: …") ·
        app.saveNow() · app.flushSave() · app.problems() · app.problemList(items) ·
        app.openPreview({guest}) · app.previewConfig() · app.refreshPreview() · app.refresh()
        (render the current screen again) · app.relTime(ms) · app.stepTitle(id) ·
        app.stepNumber(id) · app.card · app.view · app.step · app.layout · app.registry · app.store
*/

import { h, debounce } from './util.js';
import { STEPS, newState, toEngineConfig, deriveTitle, validateState, stepForField } from './state.js';
import { openStore } from './store.js';
import { checkServer } from './api.js';
import { createPreview } from './preview.js';
import * as ui from './ui.js';
import { S } from './strings.js';
import * as homeStep from './steps/home.js';
import * as coupleStep from './steps/couple.js';
import * as weddingStep from './steps/wedding.js';
import * as eventsStep from './steps/functions.js';
import * as photosStep from './steps/photos.js';
import * as musicStep from './steps/song.js';
import * as designStep from './steps/design.js';
import * as shareStep from './steps/share.js';

const SAVE_DELAY_MS = 700;
const PREVIEW_DELAY_MS = 600;
const DESKTOP_QUERY = '(min-width: 900px) and (min-height: 600px)';
const ENGINE_URL = 'engine/card.html';
/** Preview section per step: a section id, 'top', or null (keep the scroll position). */
const ANCHOR_FOR = { couple: 'invite', wedding: 'date', events: 'events', photos: 'moments', music: null, design: 'top', share: 'rsvp' };

const STEP_MODULES = [coupleStep, weddingStep, eventsStep, photosStep, musicStep, designStep, shareStep];
const STEP_BY_ID = new Map(STEP_MODULES.map((m) => [m.id, m]));
const ALL_MODULES = [homeStep, ...STEP_MODULES];

/* =====================================================================
   App state (module level)
   ===================================================================== */

let registry = null;
let store = null;
let server = { mode: 'checking', needsCode: false, expireDays: null, maxFileMb: null };
let card = null;              // {id, state, media}
let view = 'loading';         // 'loading' | 'home' | 'step'
let stepId = STEPS[0];
let layout = 'phone';
let saveState = 'saved';      // 'saved' | 'saving' | 'failed' | 'memory'
let navToken = 0;
let sidePreview = null;
let anchorPending;            // undefined = keep scroll; else ANCHOR_FOR value for the next render
let current = null;           // {ctx, local} of the rendered step or home
let saveChain = Promise.resolve(true);
let dirty = false;
let saveFailNoted = false;
let lastBackup = 0;            // when the open card's last backup copy was saved (0 = never)

const dom = {};
const stateListeners = new Set();
const serverListeners = new Set();
const blockers = new Map();
const banners = new Map();
const homeActions = [];
const startupHooks = [];
const openedHooks = [];
let backupHook = null;

/* =====================================================================
   Small helpers
   ===================================================================== */

const stepIndex = (id) => STEPS.indexOf(id);
const stepTitle = (id) => (Object.hasOwn(S.steps, id) ? S.steps[id] : String(id));
const stepNumber = (id) => stepIndex(id) + 1;
const whereLabel = (id) => (stepIndex(id) >= 0 ? S.fix.where(stepNumber(id), stepTitle(id)) : '');
const isDesktop = () => layout === 'desktop';

function report(e) {
  // a bug in one part must not stop the app; keep it visible to developers
  setTimeout(() => { throw e; });
}

function previewConfig() {
  if (!card) return null;
  const media = card.media;
  return toEngineConfig(card.state, {
    registry,
    mode: 'preview',
    photoUrl: (id) => media.url('photo:' + id + ':s'),
    musicUrl: (mid) => media.url('music:' + mid),
  });
}

function cardTitle() {
  if (!card) return S.app.name;
  try { return deriveTitle(card.state); } catch (e) { return S.header.untitled; }
}

/* =====================================================================
   Extension hooks from the step modules
   ===================================================================== */

function addHomeAction(action) {
  if (!action || typeof action !== 'object' || typeof action.id !== 'string' || typeof action.run !== 'function') return false;
  const i = homeActions.findIndex((a) => a.id === action.id);
  if (i >= 0) homeActions.splice(i, 1);
  homeActions.push({ order: 100, ...action });
  homeActions.sort((a, b) => (a.order || 0) - (b.order || 0));
  if (view === 'home') renderView();
  return true;
}

function collectExtensions() {
  for (const m of ALL_MODULES) {
    if (Array.isArray(m.homeActions)) m.homeActions.forEach((a) => addHomeAction(a));
    if (typeof m.startup === 'function') startupHooks.push(m.startup);
    if (typeof m.cardOpened === 'function') openedHooks.push(m.cardOpened);
    if (!backupHook && typeof m.backup === 'function') backupHook = m.backup;
  }
}

/* =====================================================================
   History (router)
   ===================================================================== */

let pendingBacks = 0;
let backTimer = 0;
const afterBack = [];

function entryFor(extra = {}) {
  return {
    wcm: 1, v: view === 'home' ? 'home' : 'step', card: card ? card.id : null,
    step: view === 'step' ? stepId : null, sheet: ui.sheetDepth(), back: null, ...extra,
  };
}

function baseOf(entry) {
  return entry ? { v: entry.v, card: entry.card, step: entry.step } : null;
}

function writeHistory(mode, entry) {
  try {
    if (mode === 'push') history.pushState(entry, '');
    else if (mode === 'replace') history.replaceState(entry, '');
  } catch (e) { /* history full or blocked: the app still works */ }
}

// runs fn once the history.back() calls we made have landed (pushing earlier would race them)
function whenSettled(fn) {
  if (pendingBacks > 0) afterBack.push(fn);
  else fn();
}

function flushAfterBack() {
  while (!pendingBacks && afterBack.length) {
    try { afterBack.shift()(); } catch (e) { report(e); }
  }
}

function historyBack() {
  pendingBacks += 1;
  clearTimeout(backTimer);
  backTimer = setTimeout(() => { pendingBacks = 0; flushAfterBack(); }, 1200);
  history.back();
}

function currentEntry() {
  const st = history.state;
  return st && st.wcm === 1 ? st : null;
}

async function onPopState(ev) {
  if (pendingBacks > 0) pendingBacks -= 1;
  if (!pendingBacks) clearTimeout(backTimer);
  const st = ev.state && ev.state.wcm === 1 ? ev.state : null;
  try {
    await syncTo(st);
  } catch (e) {
    report(e);
  }
  flushAfterBack();
}

async function syncTo(st) {
  if (!st) {
    // an entry we did not make: keep the screen, drop the sheets
    ui.closeAllSheets({ fromHistory: true, noFocus: true });
    writeHistory('replace', entryFor({ sheet: 0 }));
    return;
  }
  const depth = Number.isInteger(st.sheet) && st.sheet > 0 ? st.sheet : 0;
  while (ui.sheetDepth() > depth) ui.closeTopSheet({ fromHistory: true });
  if (ui.sheetDepth() < depth) writeHistory('replace', { ...st, sheet: ui.sheetDepth() });   // a closed sheet cannot come back
  if (st.v === 'home') {
    if (view !== 'home') await showHome({ history: 'none' });
    return;
  }
  const target = STEPS.includes(st.step) ? st.step : STEPS[0];
  if (st.card && (!card || card.id !== st.card)) {
    const ok = await openCard(st.card, { step: target, history: 'none' });
    if (!ok) await showHome({ history: 'replace' });
    return;
  }
  if (!card) {
    await showHome({ history: 'replace' });
    return;
  }
  if (view === 'step' && stepId === target) return;
  const why = blockedMessage(target);
  if (why) {
    ui.toast(why, { tone: 'warn' });
    writeHistory('replace', entryFor({ back: st.back || null }));
    return;
  }
  showStep(target, { history: 'none' });
}

/* =====================================================================
   Navigation
   ===================================================================== */

function blockedMessage(step) {
  for (const b of blockers.values()) if (b.steps.has(step)) return b.message || S.nav.blocked;
  return '';
}

/**
 * Goes to a step (one history entry). Closes open sheets first (their entry is replaced).
 * @param {string} target step id
 * @param {{history?: 'push'|'replace'|'none'}} [opts]
 * @returns {Promise<boolean>} false when the step is unknown, blocked or no card is open
 */
async function go(target, { history: mode = 'push' } = {}) {
  if (!card || !STEPS.includes(target)) return false;
  const why = blockedMessage(target);
  if (why) {
    ui.toast(why, { tone: 'warn' });
    return false;
  }
  if (view === 'step' && stepId === target) {
    if (ui.sheetDepth() > 0) ui.closeAllSheets({ noFocus: true });     // their entries go with history.back()
    return true;
  }
  if (ui.sheetDepth() > 0) {
    // from a sheet to another step: the sheet's entry becomes the step's entry
    ui.closeAllSheets({ fromHistory: true, noFocus: true });
    if (mode === 'push') mode = 'replace';
  }
  return new Promise((resolve) => {
    whenSettled(() => {
      showStep(target, { history: mode });
      resolve(true);
    });
  });
}

/** The in-app Back: the previous step (or "My cards" from step 1), agreeing with the phone's Back. */
function goBack() {
  if (view !== 'step') return;
  const i = stepIndex(stepId);
  const want = i <= 0 ? { v: 'home', card: card ? card.id : null, step: null } : { v: 'step', card: card ? card.id : null, step: STEPS[i - 1] };
  const st = currentEntry();
  const below = st && st.back;
  if (below && below.v === want.v && below.step === want.step && (want.v === 'home' || below.card === want.card) && !ui.sheetDepth()) {
    historyBack();
    return;
  }
  if (want.v === 'home') showHome();
  else go(want.step);
}

function goNext() {
  const i = stepIndex(stepId);
  if (i >= 0 && i < STEPS.length - 1) go(STEPS[i + 1]);
}

function showStep(target, { history: mode = 'push' } = {}) {
  const leaving = currentEntry();
  const before = view === 'step' ? stepId : null;
  view = 'step';
  stepId = target;
  if (mode !== 'none') writeHistory(mode, entryFor({ back: mode === 'push' ? baseOf(leaving) : (leaving && leaving.back) || null }));
  if (card) store.setSetting('lastStep:' + card.id, target);
  anchorPending = ANCHOR_FOR[target] === null ? undefined : ANCHOR_FOR[target];
  renderView({ focusHeading: before !== target });
  scrollToTop();
  refreshPreviewNow();
}

function scrollToTop() {
  if (dom.main) dom.main.scrollTop = 0;
  window.scrollTo(0, 0);
}

/* =====================================================================
   Cards
   ===================================================================== */

function setCard(next) {
  card = next;
  saveState = store && !store.persistent ? 'memory' : 'saved';
  dirty = false;
  lastBackup = 0;
  renderSaveState();
  updateMemoryBanner();
  if (card) readLastBackup();
}

/**
 * Opens a card from the store and shows a step.
 * @param {string} id card id
 * @param {{step?: string, history?: 'push'|'replace'|'none'}} [opts]
 * @returns {Promise<boolean>} false when the card is not on this phone
 */
async function openCard(id, { step, history: mode = 'push' } = {}) {
  const token = ++navToken;
  await flushSave();
  let loaded = null;
  try { loaded = await store.loadCard(id, { registry }); } catch (e) { loaded = null; }
  if (token !== navToken) return false;
  if (!loaded) {
    ui.toast(S.app.cardMissing, { tone: 'warn' });
    return false;
  }
  ui.closeAllSheets({ fromHistory: mode !== 'push', noFocus: true });
  setCard({ id, state: loaded.state, media: loaded.media });
  store.setSetting('currentCard', id);
  let target = STEPS.includes(step) ? step : null;
  if (!target) {
    const last = await store.getSetting('lastStep:' + id);
    target = STEPS.includes(last) && !blockedMessage(last) ? last : STEPS[0];
  }
  if (token !== navToken) return false;
  reportDropped(loaded.dropped);
  await new Promise((resolve) => whenSettled(resolve));
  showStep(target, { history: mode });
  notifyState();
  for (const fn of openedHooks) {
    try { fn(app, { id, state: card.state, media: card.media }); } catch (e) { report(e); }
  }
  return true;
}

function reportDropped(dropped) {
  if (!dropped) return;
  const parts = [];
  if (dropped.photos > 0) parts.push(S.save.droppedPhotos(dropped.photos));
  if (dropped.music) parts.push(S.save.droppedSong);
  if (parts.length) ui.toast(parts.join(' '), { tone: 'warn', ms: 9000 });
}

/** Makes a new card from the default design and opens step 1. @returns {Promise<boolean>} */
async function newCard() {
  await flushSave();
  const state = newState(registry);
  const id = await store.createCard(state);
  return openCard(id, { step: STEPS[0] });
}

/** Closes the open card (it stays saved) and forgets it as the current card. */
async function closeCard({ forget = true } = {}) {
  await flushSave();
  card = null;
  destroySidePreview();
  if (forget && store) await store.setSetting('currentCard', undefined);
  if (view === 'step') await showHome({ history: 'replace' });
  else renderChrome();
}

/** Reloads the open card from the store (after another part replaced its state or media). */
async function reloadCard({ step } = {}) {
  if (!card) return false;
  return openCard(card.id, { step: step || (view === 'step' ? stepId : undefined), history: 'replace' });
}

/**
 * Shows "My cards".
 * @param {{history?: 'push'|'replace'|'none'}} [opts]
 */
async function showHome({ history: mode = 'push' } = {}) {
  navToken += 1;
  await flushSave();
  if (ui.sheetDepth() > 0) {
    ui.closeAllSheets({ fromHistory: mode !== 'push', noFocus: true });
    await new Promise((resolve) => whenSettled(resolve));
  }
  const leaving = currentEntry();
  view = 'home';
  if (mode !== 'none') writeHistory(mode, entryFor({ back: mode === 'push' ? baseOf(leaving) : null }));
  destroySidePreview();
  renderView({ focusHeading: true });
  scrollToTop();
}

/* =====================================================================
   Updating, saving
   ===================================================================== */

/**
 * Changes the card: runs mutator(state), then saves, refreshes the preview and (by default)
 * renders the step again with the focus kept. Return false from the mutator for "no change".
 * @param {(state: object) => (boolean|void)} mutator
 * @param {{render?: boolean, preview?: boolean, save?: boolean}} [opts]
 * @returns {boolean} true when something changed
 */
function update(mutator, { render = true, preview = true, save = true } = {}) {
  if (!card || typeof mutator !== 'function') return false;
  let result;
  try {
    result = mutator(card.state);
  } catch (e) {
    report(e);
    return false;
  }
  if (result === false) return false;
  if (save) scheduleSave();
  if (preview) previewSoon();
  renderTitle();
  problemsSoon();
  if (render && view === 'step') renderView({ keepFocus: true });
  else runWatchers();
  notifyState();
  return true;
}

function runWatchers() {
  if (!current || !card) return;
  for (const fn of current.local.watchers) {
    try { fn(card.state); } catch (e) { report(e); }
  }
}

function notifyState() {
  if (!card) return;
  for (const fn of stateListeners) {
    try { fn(card.state, { id: card.id, media: card.media }); } catch (e) { report(e); }
  }
}

const saveSoon = debounce(() => saveNow(), SAVE_DELAY_MS);

function scheduleSave() {
  dirty = true;
  if (saveState !== 'failed' && saveState !== 'memory') setSaveState('saving');
  saveSoon();
}

function saveNow() {
  if (!card || !store) return saveChain;
  const target = card;
  dirty = false;
  saveChain = saveChain.then(async () => {
    let ok = false;
    try { ok = await store.saveCard(target.id, target.state); } catch (e) { ok = false; }
    if (target !== card) return ok;
    if (!ok) {
      setSaveState('failed');
      if (!saveFailNoted) {
        saveFailNoted = true;
        ui.toast(S.header.saveFailedToast, { tone: 'error', ms: 8000 });
      }
    } else if (!store.persistent) {
      setSaveState('memory');
    } else if (!dirty) {
      setSaveState('saved');
    }
    return ok;
  });
  return saveChain;
}

/** Saves a pending change right away. @returns {Promise<boolean>} */
function flushSave() {
  if (saveSoon.pending()) saveSoon.flush();
  return saveChain;
}

function setSaveState(next) {
  if (saveState === next) return;
  saveState = next;
  renderSaveState();
  updateMemoryBanner();
}

function updateMemoryBanner() {
  const bad = !!card && (saveState === 'failed' || saveState === 'memory');
  if (bad) {
    showBanner('not-saved', {
      tone: 'error',
      message: S.header.notSaved,
      actions: [{ label: S.header.saveBackup, kind: 'primary', run: () => backup() }],
    });
  } else {
    hideBanner('not-saved');
  }
}

/** "Save a backup copy": UI-2's handler when it exports `backup`, else the Share step. */
function backup() {
  if (backupHook) {
    try { return backupHook(app); } catch (e) { report(e); }
  }
  return go('share');
}

/* =====================================================================
   Live preview
   ===================================================================== */

const previewSoon = debounce(() => refreshPreview(), PREVIEW_DELAY_MS);

function refreshPreview() {
  if (!sidePreview || !card || view !== 'step') return;
  const config = previewConfig();
  if (!config) return;
  const opts = { cover: false, animate: false, music: false };
  if (anchorPending !== undefined) {
    opts.anchor = anchorPending;
    anchorPending = undefined;
  }
  sidePreview.render(config, opts);
}

function refreshPreviewNow() {
  previewSoon.cancel();
  ensureSidePreview();
  refreshPreview();
}

function ensureSidePreview() {
  if (!isDesktop() || view !== 'step' || !card || !dom.screen) {
    destroySidePreview();
    return;
  }
  if (!sidePreview) {
    sidePreview = createPreview(dom.screen, { engineUrl: ENGINE_URL, double: true, registry });
    anchorPending = anchorPending === undefined ? (ANCHOR_FOR[stepId] || 'top') : anchorPending;
  }
}

function destroySidePreview() {
  previewSoon.cancel();
  if (sidePreview) {
    sidePreview.destroy();
    sidePreview = null;
  }
}

/**
 * The full-screen preview (phones) or the "Watch it like a guest" dialog (desktop): one frame,
 * created when the sheet opens and removed when it closes.
 * @param {{guest?: boolean}} [opts]
 * @returns {object|null} the sheet
 */
function openPreview({ guest = false } = {}) {
  if (!card) return null;
  const screen = h('div', { class: 'pvsheet__screen' });
  let guestMode = !!guest;
  const toggleBtn = ui.button(guestMode ? S.preview.still : S.preview.guest, { kind: 'secondary', size: 'small', icon: guestMode ? 'eye' : 'play' });
  let pv = null;
  const sheet = ui.openSheet({
    title: guest && isDesktop() ? S.preview.guestTitle : S.preview.title,
    kind: isDesktop() ? 'dialog' : 'full',
    className: 'sheet--preview',
    headExtra: isDesktop() ? null : toggleBtn,
    body: screen,
    onClose: () => { if (pv) pv.destroy(); },
  });
  pv = createPreview(screen, { engineUrl: ENGINE_URL, double: false, registry });
  const show = () => {
    const cfg = previewConfig();
    if (!cfg) return;
    pv.render(cfg, guestMode
      ? { cover: true, animate: true, music: true, anchor: 'top' }
      : { cover: false, animate: false, music: false, anchor: ANCHOR_FOR[stepId] || 'top' });
  };
  toggleBtn.addEventListener('click', () => {
    guestMode = !guestMode;
    toggleBtn.querySelector('.btn__label').textContent = guestMode ? S.preview.still : S.preview.guest;
    show();
  });
  show();
  return sheet;
}

/**
 * Large text (or a narrow phone): when Back · Preview · Next do not fit on one row, the bar shows
 * Back · Next with Preview below; when the header has no room for the card's name, it wraps onto
 * two rows and scrolls away with the page. The bar's real height feeds --bar-h (content padding,
 * toasts and the Undo bar stay above it).
 */
function fitChrome() {
  if (!dom.bar || !dom.top) return;
  const html = document.documentElement;
  dom.top.classList.remove('top--wrap');
  const names = view === 'step' && card ? dom.cardNames : dom.homeNames;
  const em = parseFloat(getComputedStyle(dom.title).fontSize) || 20;
  if (!dom.cardsBtn.hidden && names.getBoundingClientRect().width < em * 9) dom.top.classList.add('top--wrap');
  if (dom.bar.hidden) {
    html.style.removeProperty('--bar-h');
    return;
  }
  if (html.classList.contains('is-typing')) return;     // the bar is away while the keyboard is open
  dom.bar.classList.remove('bar--stack');
  dom.bar.classList.add('bar--measure');
  const buttons = [dom.barBack, dom.barPreview, dom.barNext].filter((b) => !b.hidden);
  const gap = parseFloat(getComputedStyle(dom.bar).columnGap) || 8;
  const need = buttons.reduce((n, b) => n + b.getBoundingClientRect().width, 0) + gap * (buttons.length - 1);
  const cs = getComputedStyle(dom.bar);
  const room = dom.bar.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  dom.bar.classList.remove('bar--measure');
  if (need > room + 0.5) dom.bar.classList.add('bar--stack');
  html.style.setProperty('--bar-h', Math.ceil(dom.bar.getBoundingClientRect().height) + 'px');
}

function fitPhone() {
  if (!dom.phone || !dom.phoneWrap || !isDesktop() || view !== 'step') return;
  const W = 375;
  const BEZEL = 12;
  const r = dom.phoneWrap.getBoundingClientRect();
  if (r.width < 50 || r.height < 50) return;
  const scale = Math.min(1, r.width / (W + 2 * BEZEL));
  const screenH = Math.round(Math.min(812, Math.max(460, r.height / scale - 2 * BEZEL)));
  dom.phone.style.width = (W + 2 * BEZEL) + 'px';
  dom.phone.style.height = (screenH + 2 * BEZEL) + 'px';
  dom.phone.style.transform = 'scale(' + scale.toFixed(4) + ')';
  dom.phoneHolder.style.width = Math.round((W + 2 * BEZEL) * scale) + 'px';
  dom.phoneHolder.style.height = Math.round((screenH + 2 * BEZEL) * scale) + 'px';
}

/* =====================================================================
   "Things to fix" and Fix this
   ===================================================================== */

function problems() {
  if (!card) return { errors: [], warnings: [] };
  try { return validateState(card.state, { registry }); } catch (e) { report(e); return { errors: [], warnings: [] }; }
}

function passedErrors() {
  const idx = stepIndex(stepId);
  return problems().errors.filter((e) => stepIndex(e.step) < idx);
}

const problemsSoon = debounce(() => renderFixButton(), 300);

function renderFixButton() {
  if (!dom.fixBtn) return;
  const list = view === 'step' && card ? passedErrors() : [];
  dom.fixBtn.hidden = list.length === 0;
  dom.fixLabel.textContent = S.nav.toFix(list.length);
}

function openProblems() {
  const list = passedErrors();
  ui.openSheet({
    title: S.fix.title,
    kind: 'sheet',
    className: 'sheet--problems',
    body: list.length
      ? [h('p', { class: 'sheet__intro' }, S.fix.intro), problemList(list)]
      : ui.note(S.fix.none, { tone: 'ok' }),
  });
}

function problemList(items) {
  return ui.problemList(items, { onFix: (item) => fix(item), where: whereLabel });
}

/**
 * "Fix this": goes to the item's step and focuses its field (see the convention at the top).
 * @param {{step?: string, field: string, message?: string}} item
 * @returns {Promise<boolean>}
 */
async function fix(item) {
  if (!card || !item || typeof item.field !== 'string') return false;
  const step = STEPS.includes(item.step) ? item.step : stepForField(item.field);
  if (view === 'step' && stepId === step) {
    if (ui.sheetDepth()) ui.closeAllSheets({ noFocus: true });
  } else if (!(await go(step))) {
    return false;
  }
  await new Promise((r) => requestAnimationFrame(() => r()));
  const ok = ui.focusField(dom.form, item.field, item.message);
  if (!ok) focusHeading();
  return ok;
}

/* =====================================================================
   Banners and blockers (extension points)
   ===================================================================== */

/**
 * A sticky banner under the header (one per id; showing the same id again replaces it).
 * @param {string} id
 * @param {{message: string, actions?: {label: string, run: Function, kind?: string}[], tone?: string}} o
 */
function showBanner(id, { message, actions = [], tone = 'info' } = {}) {
  if (typeof id !== 'string' || !id) return;
  banners.set(id, { message: String(message || ''), actions: Array.isArray(actions) ? actions : [], tone });
  renderBanners();
}

/** Removes a banner. @param {string} id */
function hideBanner(id) {
  if (banners.delete(id)) renderBanners();
}

function renderBanners() {
  if (!dom.banners) return;
  dom.banners.replaceChildren(...[...banners.entries()].map(([id, b]) => h('div', {
    class: ['banner', 'banner--' + b.tone], 'data-banner': id, role: 'status',
  }, ui.icon(b.tone === 'error' || b.tone === 'warn' ? 'warn' : 'info', { size: 20 }),
  h('p', { class: 'banner__text' }, b.message),
  b.actions.length ? h('div', { class: 'banner__actions' }, b.actions.map((a) => ui.button(a.label, {
    kind: a.kind || 'secondary', size: 'small', onClick: () => { try { a.run(app); } catch (e) { report(e); } },
  }))) : null)));
}

/**
 * Blocks steps (and leaving the page) while something is being prepared.
 * @param {string} id
 * @param {{message?: string, steps?: string[], leave?: boolean}} [o]
 */
function block(id, { message = '', steps = ['share'], leave = true } = {}) {
  if (typeof id !== 'string' || !id) return;
  blockers.set(id, { message: String(message || ''), steps: new Set(Array.isArray(steps) ? steps : []), leave: !!leave });
}

/** Ends a block. @param {string} id */
function unblock(id) {
  blockers.delete(id);
}

function onBeforeUnload(ev) {
  flushSave();
  for (const b of blockers.values()) {
    if (b.leave) {
      ev.preventDefault();
      ev.returnValue = '';
      return '';
    }
  }
  return undefined;
}

/* =====================================================================
   Server status (extension point)
   ===================================================================== */

/** Checks the publish server again. @returns {Promise<object>} */
async function recheckServer() {
  let r;
  try { r = await checkServer(); } catch (e) { r = { mode: 'offline', needsCode: false, expireDays: null, maxFileMb: null }; }
  server = r && typeof r === 'object' ? { ...r } : { mode: 'offline', needsCode: false, expireDays: null, maxFileMb: null };
  document.documentElement.setAttribute('data-server', server.mode);
  for (const fn of serverListeners) {
    try { fn(server); } catch (e) { report(e); }
  }
  return server;
}

/* =====================================================================
   Rendering: shell, header, navigation
   ===================================================================== */

function buildShell(root) {
  // home: the app's name and tagline; a card: its title with the save status under it, as one
  // button that opens "Where is my card saved?" (the whole block is the touch target)
  dom.appName = h('p', { class: 'top__title' }, S.app.name);
  dom.tagline = h('p', { class: 'top__sub' }, S.app.tagline);
  dom.homeNames = h('div', { class: 'top__names' }, dom.appName, dom.tagline);
  dom.title = h('span', { class: 'top__title' });
  dom.saveText = h('span', { class: 'save__text' });
  dom.backupText = h('span', { class: 'save__backup' });
  dom.save = h('span', { class: 'save' }, h('span', { class: 'save__dot', 'aria-hidden': 'true' }), dom.saveText, dom.backupText);
  dom.cardNames = h('button', { type: 'button', class: 'top__names top__names--card' }, dom.title, dom.save);
  dom.cardsBtn = ui.button(S.header.myCards, { kind: 'quiet', icon: 'cards', attrs: { class: 'top__cards' } });
  const header = dom.top = h('header', { class: 'top' },
    h('div', { class: 'top__brand' },
      h('span', { class: 'top__mark', 'aria-hidden': 'true' }, ui.icon('spark', { size: 22 })),
      dom.homeNames,
      dom.cardNames),
    dom.cardsBtn);

  dom.banners = h('div', { class: 'banners' });
  dom.stepList = h('ol', { class: 'steplist__list' });
  dom.stepNav = h('nav', { class: 'steplist', 'aria-label': S.nav.label }, dom.stepList);

  dom.eyebrow = h('p', { class: 'stephead__eyebrow' });
  dom.fixLabel = h('span', { class: 'btn__label' });
  dom.fixBtn = h('button', { type: 'button', class: 'btn btn--warn btn--small stephead__fix', hidden: true }, ui.icon('warn', { size: 18 }), dom.fixLabel);
  dom.progressFill = h('span', { class: 'stephead__fill' });
  dom.heading = h('h1', { class: 'stephead__title', tabindex: '-1' });
  dom.intro = h('p', { class: 'stephead__intro' });
  dom.stepHead = h('div', { class: 'stephead' },
    h('div', { class: 'stephead__row' }, dom.eyebrow, dom.fixBtn),
    h('div', { class: 'stephead__bar', 'aria-hidden': 'true' }, dom.progressFill),
    dom.heading, dom.intro);
  dom.form = h('div', { class: 'form', id: 'form' });
  dom.formBack = ui.button(S.nav.back, { kind: 'secondary', icon: 'back', attrs: { class: 'formnav__back' } });
  dom.formNext = ui.button(S.nav.next, { kind: 'primary', iconEnd: 'next', attrs: { class: 'formnav__next' } });
  dom.formNav = h('div', { class: 'formnav' }, dom.formBack, dom.formNext);
  dom.main = h('main', { class: 'main', id: 'main', tabindex: '-1' }, h('div', { class: 'main__inner' }, dom.stepHead, dom.form, dom.formNav));

  dom.screen = h('div', { class: 'phone__screen' });
  dom.phone = h('div', { class: 'phone' }, h('span', { class: 'phone__notch', 'aria-hidden': 'true' }), dom.screen);
  dom.phoneHolder = h('div', { class: 'phone__holder' }, dom.phone);
  dom.phoneWrap = h('div', { class: 'side__wrap' }, dom.phoneHolder);
  dom.guestBtn = ui.button(S.preview.guest, { kind: 'secondary', size: 'small', icon: 'play' });
  dom.side = h('aside', { class: 'side', 'aria-label': S.preview.live },
    h('div', { class: 'side__head' },
      h('div', h('p', { class: 'side__title' }, S.preview.live), h('p', { class: 'side__hint' }, S.preview.liveHint)),
      dom.guestBtn),
    dom.phoneWrap);

  dom.barBack = ui.button(S.nav.back, { kind: 'secondary', icon: 'back', attrs: { class: 'bar__back' } });
  dom.barPreview = ui.button(S.nav.preview, { kind: 'secondary', icon: 'eye', attrs: { class: 'bar__preview' } });
  dom.barNext = ui.button(S.nav.next, { kind: 'primary', iconEnd: 'next', attrs: { class: 'bar__next' } });
  dom.bar = h('nav', { class: 'bar', 'aria-label': S.nav.label }, dom.barBack, dom.barPreview, dom.barNext);

  dom.shell = h('div', { class: 'shell' }, dom.stepNav, dom.main, dom.side);
  const skip = h('a', { class: 'skip', href: '#main' }, S.app.skipToForm);
  skip.addEventListener('click', (e) => { e.preventDefault(); dom.main.focus(); });
  root.replaceChildren(skip, header, dom.banners, dom.shell, dom.bar);

  dom.cardsBtn.addEventListener('click', () => { if (view !== 'home') showHome(); });
  dom.cardNames.addEventListener('click', openSaveSheet);
  dom.fixBtn.addEventListener('click', openProblems);
  dom.formBack.addEventListener('click', goBack);
  dom.formNext.addEventListener('click', goNext);
  dom.barBack.addEventListener('click', goBack);
  dom.barNext.addEventListener('click', goNext);
  dom.barPreview.addEventListener('click', () => openPreview());
  dom.guestBtn.addEventListener('click', () => openPreview({ guest: true }));
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => fitPhone()).observe(dom.phoneWrap);
}

function renderTitle() {
  const onCard = view === 'step' && !!card;
  const title = onCard ? cardTitle() : S.app.name;
  dom.title.textContent = title;
  dom.homeNames.hidden = onCard;
  dom.cardNames.hidden = !onCard;
  document.title = onCard ? title + ' — ' + S.app.name : S.app.name;
}

function renderSaveState() {
  if (!dom.save) return;
  const map = { saved: S.header.saved, saving: S.header.saving, failed: S.header.notSaved, memory: S.header.notSaved };
  dom.saveText.textContent = map[saveState] || S.header.saved;
  dom.backupText.textContent = saveState === 'failed' || saveState === 'memory' ? ''
    : (lastBackup ? S.header.lastBackup(relTime(lastBackup)) : S.header.lastBackupNever);
  dom.save.setAttribute('data-state', saveState);
  document.documentElement.setAttribute('data-save', saveState);
}

async function readLastBackup() {
  const id = card ? card.id : null;
  let v = null;
  try { v = id ? await store.getSetting('lastBackup:' + id) : null; } catch (e) { v = null; }
  if (!card || card.id !== id) return;
  lastBackup = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
  renderSaveState();
}

/**
 * Tells the header that a backup copy was just saved (UI-2 calls it after "Save a backup copy";
 * it also stores the time as setting 'lastBackup:<card id>').
 * @param {number} [ms] when (default: now)
 */
function noteBackup(ms) {
  lastBackup = typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now();
  renderSaveState();
}

function renderStepList() {
  dom.stepList.replaceChildren(...STEPS.map((id, i) => {
    const b = h('button', { type: 'button', class: 'steplist__btn', 'aria-current': id === stepId && view === 'step' ? 'step' : null, 'data-step': id },
      h('span', { class: 'steplist__no', 'aria-hidden': 'true' }, String(i + 1)),
      h('span', { class: 'steplist__name' }, stepTitle(id)));
    b.addEventListener('click', () => go(id));
    return h('li', { class: 'steplist__item' }, b);
  }));
}

function renderChrome() {
  const html = document.documentElement;
  html.setAttribute('data-view', view);
  html.setAttribute('data-step', view === 'step' ? stepId : '');
  html.setAttribute('data-layout', layout);
  renderTitle();
  renderSaveState();
  const onStep = view === 'step' && !!card;
  dom.cardsBtn.hidden = view === 'home';
  dom.stepNav.hidden = !onStep || !isDesktop();
  dom.side.hidden = !onStep || !isDesktop();
  dom.bar.hidden = !onStep || isDesktop();
  dom.formNav.hidden = !onStep || !isDesktop();
  dom.stepHead.hidden = !onStep;
  if (onStep) {
    const i = stepIndex(stepId);
    renderStepList();
    dom.eyebrow.textContent = S.nav.stepOf(i + 1, STEPS.length);
    dom.progressFill.style.width = Math.round(((i + 1) / STEPS.length) * 100) + '%';
    const mod = STEP_BY_ID.get(stepId);
    dom.heading.textContent = (mod && (mod.heading || mod.title)) || stepTitle(stepId);
    dom.intro.textContent = (mod && mod.intro) || '';
    dom.intro.hidden = !(mod && mod.intro);
    const last = i >= STEPS.length - 1;
    dom.formNext.hidden = last;
    dom.barNext.hidden = last;
    if (!last) dom.formNext.querySelector('.btn__label').textContent = S.nav.nextTo(stepTitle(STEPS[i + 1]));
    dom.formBack.querySelector('.btn__label').textContent = i === 0 ? S.header.myCards : S.nav.back;
    dom.barBack.querySelector('.btn__label').textContent = S.nav.back;
    if (i === 0) dom.barBack.setAttribute('aria-label', S.nav.backToCards);
    else dom.barBack.removeAttribute('aria-label');
  }
  renderFixButton();
  if (onStep && isDesktop()) requestAnimationFrame(fitPhone);
  fitChrome();
}

function captureFocus() {
  const a = document.activeElement;
  if (!a || !dom.form.contains(a) || a === dom.form) return null;
  const holder = a.closest('[data-field]');
  const info = {
    field: a.getAttribute('data-field') || (holder ? holder.getAttribute('data-field') : null),
    radio: a.type === 'radio' ? a.value : null,
    id: a.id || null,
    sel: null,
  };
  try {
    if (typeof a.selectionStart === 'number') info.sel = [a.selectionStart, a.selectionEnd];
  } catch (e) { info.sel = null; }
  return info;
}

function restoreFocus(info) {
  if (!info) return;
  let el = null;
  if (info.field) {
    const holder = dom.form.querySelector('[data-field="' + info.field.replace(/["\\]/g, '\\$&') + '"]');
    if (holder && info.radio !== null) {
      // the same choice again; or, when the list made way for a text field ("Write my own"), that field
      el = Array.from(holder.querySelectorAll('input[type=radio]')).find((r) => r.value === info.radio)
        || (holder.matches('input, select, textarea') ? holder : null);
    } else if (holder && holder.matches('input, select, textarea, button')) el = holder;
  }
  if (!el && info.id) el = document.getElementById(info.id);
  if (!el || !dom.form.contains(el)) return;
  el.focus({ preventScroll: true });
  if (info.sel) {
    try { el.setSelectionRange(info.sel[0], info.sel[1]); } catch (e) { /* not a text control */ }
  }
}

function focusHeading() {
  const target = view === 'step' ? dom.heading : dom.form.querySelector('h1, h2');
  if (target) {
    if (!target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
    target.focus({ preventScroll: true });
  }
}

function leaveCurrent() {
  if (!current) return;
  for (const fn of current.local.leaves) {
    try { fn(); } catch (e) { report(e); }
  }
  current = null;
}

function makeCtx(step) {
  const local = { watchers: [], leaves: [] };
  const ctx = {
    get state() { return card ? card.state : null; },
    update,
    get media() { return card ? card.media : null; },
    get store() { return store; },
    get cardId() { return card ? card.id : null; },
    get registry() { return registry; },
    get server() { return server; },
    go: (id) => go(id),
    fix: (item) => fix(item),
    ui,
    S,
    app,
    step,
    watch(fn) { if (typeof fn === 'function') local.watchers.push(fn); },
    onLeave(fn) { if (typeof fn === 'function') local.leaves.push(fn); },
    rerender() { if (current && current.ctx === ctx) renderView({ keepFocus: true }); },
  };
  return { ctx, local };
}

function renderView({ keepFocus = false, focusHeading: wantHeading = false } = {}) {
  if (!dom.form) return;
  const focusInfo = keepFocus ? captureFocus() : null;
  const keepScroll = keepFocus ? { main: dom.main.scrollTop, win: window.scrollY } : null;
  leaveCurrent();
  renderChrome();
  const mod = view === 'home' ? homeStep : STEP_BY_ID.get(stepId);
  const made = makeCtx(view === 'home' ? 'home' : stepId);
  current = made;
  let content = null;
  try {
    content = mod ? mod.render(made.ctx) : null;
  } catch (e) {
    report(e);
    content = ui.note(S.app.startFailed, { tone: 'error' });
  }
  dom.form.replaceChildren(...[].concat(content || []));
  dom.form.setAttribute('data-step', view === 'home' ? 'home' : stepId);
  if (keepScroll) {
    dom.main.scrollTop = keepScroll.main;
    if (Math.abs(window.scrollY - keepScroll.win) > 1) window.scrollTo(0, keepScroll.win);
  }
  if (focusInfo) restoreFocus(focusInfo);
  else if (wantHeading) focusHeading();
}

/* =====================================================================
   The save sheet ("Where is my card saved?")
   ===================================================================== */

async function openSaveSheet() {
  if (!card) return;
  const bad = saveState === 'failed' || saveState === 'memory';
  await readLastBackup();
  if (!card) return;
  const when = lastBackup ? relTime(lastBackup) : null;
  const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent || '');
  const btn = ui.button(S.header.saveBackup, { kind: 'primary', icon: 'cloud' });
  const sheet = ui.openSheet({
    title: S.header.savedTitle,
    body: [
      h('p', { class: 'sheet__intro' }, bad ? S.header.notSavedText : S.header.savedText),
      h('p', { class: 'sheet__meta' }, when ? S.header.lastBackup(when) : S.header.lastBackupNever),
      isIos ? ui.note(S.header.iphoneNote, { tone: 'info' }) : null,
    ],
    footer: btn,
  });
  btn.addEventListener('click', () => { sheet.close({ fromHistory: false, noFocus: true }); setTimeout(() => backup(), 0); });
}

/**
 * Words for a past moment: 'just now', '5 minutes ago', 'yesterday', 'on 3 Dec 2026'.
 * @param {number} ms timestamp
 * @returns {string}
 */
export function relTime(ms) {
  const diff = Date.now() - ms;
  if (!(diff >= 0)) return S.time.justNow;
  const min = Math.floor(diff / 60000);
  if (min < 1) return S.time.justNow;
  if (min < 60) return S.time.minutes(min);
  const hours = Math.floor(min / 60);
  const then = new Date(ms);
  const now = new Date();
  const dayDiff = Math.round((new Date(now.getFullYear(), now.getMonth(), now.getDate()) - new Date(then.getFullYear(), then.getMonth(), then.getDate())) / 86400000);
  if (dayDiff === 0) return S.time.hours(hours);
  if (dayDiff === 1) return S.time.yesterday;
  if (dayDiff < 30) return S.time.days(dayDiff);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return S.time.on(then.getDate() + ' ' + months[then.getMonth()] + ' ' + then.getFullYear());
}

/* =====================================================================
   Layout (desktop / phone) and the keyboard
   ===================================================================== */

function applyLayout(mq) {
  const next = mq.matches ? 'desktop' : 'phone';
  if (next === layout && document.documentElement.getAttribute('data-layout') === next) return;
  layout = next;
  if (view === 'loading') return;
  renderChrome();
  if (isDesktop() && view === 'step') {
    anchorPending = ANCHOR_FOR[stepId] || 'top';
    refreshPreviewNow();
  } else {
    destroySidePreview();
  }
}

const TEXT_TYPES = new Set(['text', 'search', 'email', 'tel', 'url', 'number', 'password', 'date', 'time', 'datetime-local', 'month', 'week']);
function isTextControl(el) {
  if (!el || !el.tagName) return false;
  if (el.tagName === 'TEXTAREA') return true;
  return el.tagName === 'INPUT' && TEXT_TYPES.has(String(el.type).toLowerCase());
}

function watchTyping() {
  const html = document.documentElement;
  document.addEventListener('focusin', (e) => { if (isTextControl(e.target)) html.classList.add('is-typing'); });
  document.addEventListener('focusout', () => {
    setTimeout(() => {
      if (isTextControl(document.activeElement) || !html.classList.contains('is-typing')) return;
      html.classList.remove('is-typing');
      fitChrome();
    }, 0);
  });
}

/* =====================================================================
   The extension API object
   ===================================================================== */

/** The app API handed to steps (ctx.app) and to UI-2's hooks. See the header of this file. */
export const app = {
  S,
  ui,
  steps: STEPS,
  get registry() { return registry; },
  get store() { return store; },
  get server() { return server; },
  get card() { return card ? { id: card.id, state: card.state, media: card.media } : null; },
  get view() { return view; },
  get step() { return view === 'step' ? stepId : null; },
  get layout() { return layout; },
  stepTitle,
  stepNumber,
  go,
  back: goBack,
  fix,
  update,
  openCard,
  newCard,
  closeCard,
  reloadCard,
  showHome,
  saveNow: () => { saveSoon.cancel(); return saveNow(); },
  flushSave,
  problems,
  problemList,
  showBanner,
  hideBanner,
  block,
  unblock,
  isBlocked: (step) => !!blockedMessage(step),
  recheckServer,
  onServerChange(fn) {
    if (typeof fn !== 'function') return () => {};
    serverListeners.add(fn);
    return () => serverListeners.delete(fn);
  },
  onStateChange(fn) {
    if (typeof fn !== 'function') return () => {};
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
  },
  addHomeAction,
  get homeActions() { return homeActions.slice(); },
  backup,
  noteBackup,
  previewConfig,
  openPreview,
  refreshPreview: refreshPreviewNow,
  refresh: () => { if (view === 'home' || view === 'step') renderView({ keepFocus: true }); },
  relTime,
};

/* =====================================================================
   Start-up
   ===================================================================== */

async function loadRegistry() {
  try {
    const r = await fetch(new URL('templates/templates.json', document.baseURI).href, { cache: 'no-cache', credentials: 'same-origin' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const j = await r.json();
    if (!j || typeof j !== 'object' || !Array.isArray(j.templates) || !j.templates.length) throw new Error('bad registry');
    return j;
  } catch (e) {
    return null;
  }
}

async function firstScreen() {
  let target = null;
  for (const hook of startupHooks) {
    try {
      const r = await hook(app);
      if (!target && r && typeof r === 'object' && typeof r.cardId === 'string') target = { id: r.cardId, step: r.step };
    } catch (e) {
      report(e);
    }
  }
  const st = currentEntry();
  if (!target && st) {
    if (st.v === 'home') { await showHome({ history: 'replace' }); return; }
    if (typeof st.card === 'string') target = { id: st.card, step: st.step };
  }
  if (!target) {
    const id = await store.getSetting('currentCard');
    if (typeof id === 'string') target = { id };
  }
  if (target && (await openCard(target.id, { step: target.step, history: 'replace' }))) return;
  await showHome({ history: 'replace' });
}

async function start() {
  const fail = document.getElementById('bootFail');
  const reason = fail ? fail.getAttribute('data-reason') : '';
  if (location.protocol === 'file:' || reason === 'file' || reason === 'old') return;
  if (fail && !reason) fail.hidden = true;
  const root = document.getElementById('app');
  if (!root) return;
  document.documentElement.classList.add('app-on');
  root.hidden = false;
  collectExtensions();
  buildShell(root);
  ui.configureSheets({
    opened(sheet) {
      whenSettled(() => {
        if (sheet.isClosed) return;
        writeHistory('push', entryFor({ sheet: sheet.depth, back: baseOf(currentEntry()) }));
        sheet.pushed = true;
      });
    },
    closed(sheet) {
      if (sheet.pushed) historyBack();
    },
  });
  const mq = window.matchMedia(DESKTOP_QUERY);
  layout = mq.matches ? 'desktop' : 'phone';
  if (typeof mq.addEventListener === 'function') mq.addEventListener('change', () => applyLayout(mq));
  else if (typeof mq.addListener === 'function') mq.addListener(() => applyLayout(mq));
  renderChrome();
  dom.form.replaceChildren(h('p', { class: 'loading' }, h('span', { class: 'loading__spin', 'aria-hidden': 'true' }), S.app.loading));
  watchTyping();
  window.addEventListener('resize', () => fitChrome());
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => fitChrome());
  window.addEventListener('popstate', onPopState);
  window.addEventListener('beforeunload', onBeforeUnload);
  window.addEventListener('pagehide', () => { flushSave(); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushSave(); });

  registry = await loadRegistry();
  if (!registry) ui.toast(S.app.designsFailed, { tone: 'warn', ms: 9000 });
  store = await openStore({ registry });
  recheckServer();
  await firstScreen();
}

start().catch((e) => {
  const fail = document.getElementById('bootFail');
  if (fail) {
    fail.hidden = false;
    fail.classList.add('is-on');
  }
  report(e);
});
