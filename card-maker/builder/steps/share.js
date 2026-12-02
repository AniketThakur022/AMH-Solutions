/* Wedding Card Maker — step 7, Share (UI-2B, SPEC §10.8, §5.5, §8.8, §10.9, §10.10).
   What the family sees, top to bottom:
   • a card that has a link: "For guests" (the link — copy / open; big "Send on WhatsApp" with one
     message for everyone; "Send personal invitations (with each guest's name)"), and under it whether
     guests see the newest version ("Save changes to my link"; progress; "This card was changed on
     another phone on 3 Dec at 6:42 PM. [Load the latest version] [Replace it with mine]");
   • "Before you send": errors with "Fix this" (app.problemList), the other notes with "Fix this"
     (ui.problemList, tone warn), and "Please check what the card says": who sends it with its words
     ("Bride's family — “…the wedding of our daughter”"), the blessing at the top and the line on the
     cover, each with its meaning and "Change";
   • no link yet — by the card service's state: 'checking' → "Checking the card service…";
     'server' → "Get your invitation link" (the §8.8 consent with the expiry date, the invitation code
     when the server asks for one, the big button, progress, problems); 'offline' → the same with
     "No internet right now — Try again"; 'static' → helper mode ("Your invitation is ready — it needs
     a web address before you can send it": Save a backup copy, Send this file to the person who will
     put it online, "Do not send this file to guests", "Already have a web address for this card?");
   • a card that has a link: "Private — only for you" (Show my private link, Save my links on WhatsApp,
     Continue on another phone, Make a new private link, Remove my card from the internet). Once its
     private link is known not to work any more (a new one was made on another phone), none of these
     is offered — the dead link is never shown, copied or sent — only how to paste the new one.
     "Show my private link" closes again when the step is left;
   • "Your WhatsApp message" ({name}/{link} shown as [Guest's name] / [Invitation link], "Signed by");
   • "Link preview picture" (made here with og.makeOgImage from the first cover photo — never fetched);
   • "Backup copy" (server mode; helper mode has it at the top); "The other family's card".
   Hooks for app.js (see its header): homeActions, startup (open-card.js), cardOpened, cardClosed,
   backup (backup.js). Fields (data-field): consent, publishCode, message.text, message.signedBy,
   siteUrl. Parts drawn again while the family types are updated in place (ctx.watch), never by
   drawing the whole step, so typing (and Hindi keyboards) is never interrupted. */

import { h, cleanText, codePoints } from '../util.js';
import { BLESSINGS, COVER_LINES, LIMITS, defaultMessage, messageText, fillMessage, formatDateLong, toEngineConfig, otherFamilyCard, deriveTitle } from '../state.js';
import { siteBaseUrl } from '../site.js';
import { makeOgImage } from '../og.js';
import { S } from '../strings.js';
import { infoOf, refreshInfo, hasLink, hasChanges, copyText, openExternal, whatsappUrl, whenText, isIos, lockIcon, onShare } from '../share-util.js';
import {
  jobOf, onJob, bindProgress, publish, replaceMine, loadLatest, rotate, openRemoveSheet, forgetLink, fixError, consentGiven, setConsent,
  publishCodeValue, setCodeDraft, privateShown, setPrivateShown, publishOpened, publishClosed, problemText,
} from '../publish-ui.js';
import {
  backup as backupNow, runBackup, canShareFiles, backupOpened, leftShare, lastBackupText, unusedPhotoCount, titleOf,
  persistOfferNeeded,
} from '../backup.js';
import { homeActions as openActions, startup as openFromLink, openedNote, openPasteSheet } from '../open-card.js';
import { shareShown } from '../photo-queue.js';

/** Step id (SPEC §4.2). */
export const id = 'share';
/** Name in the step list. */
export const title = S.steps.share;
/** Heading above the form. */
export const heading = S.share.heading;
/** One line under the heading. */
export const intro = S.share.intro;

/** "Open a backup (.zip)" and "Change a card I already published" on My cards (open-card.js). */
export const homeActions = openActions;
/** Start-up hook: a private link in the address (?edit=<slug>#key=<key>) (open-card.js). */
export const startup = openFromLink;
/** "Save a backup copy" from the header, the not-saved banner and the reminders (backup.js). */
export const backup = backupNow;

const SITE_RE = /^https:\/\/[^\s<>"'`\\]+$/;
const siteDrafts = new Map();            // card id → a web address typed but not valid yet (this page session)
const ogPictures = new Map();            // card id → {sig, url} of the link-preview picture made here
const ogMaking = new Map();              // card id → sig being made

function report(e) {
  setTimeout(() => { throw e; });
}

/**
 * app.js hook: a card was opened — publish info, banners and the quiet check (publish-ui.js), the last
 * backup and the storage reminder (backup.js), and a note about a card just opened from a backup or a
 * private link (open-card.js).
 * @param {object} app
 * @param {{id: string, state: object, media: object}} card
 */
export function cardOpened(app, card) {
  publishOpened(app, card).catch(report);
  backupOpened(app, card).catch(report);
  openedNote(app, card);
}

/**
 * app.js hook: the open card was closed (e.g. removed on My cards) — its banners go.
 * @param {object} app
 * @param {string} cardId
 */
export function cardClosed(app, cardId) {
  publishClosed(app);
  const pic = ogPictures.get(cardId);
  if (pic && pic.url) URL.revokeObjectURL(pic.url);
  ogPictures.delete(cardId);
}

/**
 * Renders the Share step.
 * @param {object} ctx step context (see app.js)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  const { app, cardId } = ctx;
  let info = infoOf(cardId);
  const known = info === undefined ? undefined : JSON.stringify(info);
  if (info === undefined) info = null;
  // read again in the background (another tab may have published or changed it): drawn again when it differs
  refreshInfo(app.store, cardId).then((now) => {
    if (JSON.stringify(now) !== known && (known !== undefined || now) && onShare(app, cardId)) ctx.rerender();
  }).catch(report);
  const linked = hasLink(info);
  const mode = ctx.server.mode;
  const needsCode = !!ctx.server.needsCode;
  // the step is drawn again when its card's job changes or the card service's answer changes
  const offJob = onJob((changed) => { if (changed === cardId && onShare(app, cardId)) ctx.rerender(); });
  const offServer = app.onServerChange((s) => {
    if ((s.mode !== mode || !!s.needsCode !== needsCode) && onShare(app, cardId)) ctx.rerender();
  });
  ctx.onLeave(() => {
    offJob();
    offServer();
    bindProgress(cardId, null);
    if (!onShare(app, cardId)) {
      setPrivateShown(cardId, false);           // shown once is not shown for good (a screenshot later…)
      leftShare(app, cardId);
    }
  });
  shareShown(app, cardId);                      // "Photos are ready — Go to Share" has done its job

  const problem = jobOf(cardId).linkProblem;
  const offline = problem === 'removed' || problem === 'gone';
  const deadKey = problem === 'moved' || problem === 'key';
  let parts;
  if (linked && offline) parts = [linkGoneSection(ctx, problem), checklistSection(ctx)];
  else if (linked) parts = [guestsSection(ctx, info), checklistSection(ctx), deadKey ? privateDeadSection(ctx) : privateSection(ctx, info)];
  else parts = [checklistSection(ctx), linkSection(ctx, info)];
  parts.push(messageSection(ctx), pictureSection(ctx));
  if (linked || mode !== 'static') parts.push(backupSection(ctx));
  parts.push(otherSection(ctx));
  return h('div', { class: 'sh' }, parts);
}

/* ------------------------------------------------------------------ small pieces */

function titledSection(cls, titleText, children, { titleAttrs = {}, icon = null } = {}) {
  const tid = 'wcm-' + cls + '-' + Math.random().toString(36).slice(2, 8);
  return h('section', { class: ['card', cls], 'aria-labelledby': tid },
    h('h2', { class: 'card__title', id: tid, ...titleAttrs }, icon, icon ? h('span', titleText) : titleText),
    children);
}

function actions(...buttons) {
  return h('div', { class: 'sh-actions' }, buttons.filter(Boolean));
}

function working(text) {
  return h('p', { class: 'sh-working', role: 'status' }, h('span', { class: 'loading__spin', 'aria-hidden': 'true' }), text);
}

const waHref = (state, url) => whatsappUrl(fillMessage(messageText(state), '', url));

function meaningOf(list, value) {
  const row = list.find((r) => r.value === value);
  return row ? row.meaning : S.share.ownWords;
}

// the day the card goes offline: the wedding day (00:00 UTC, as the server counts) + `days`
function expiryText(state, days) {
  const d = state && state.wedding ? cleanText(state.wedding.date) : '';
  const m = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(d);
  if (!m) return '';
  const t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) + days * 86400000);
  if (isNaN(t.getTime())) return '';
  const iso = t.getUTCFullYear() + '-' + String(t.getUTCMonth() + 1).padStart(2, '0') + '-' + String(t.getUTCDate()).padStart(2, '0');
  return formatDateLong(iso);
}

async function copyAndSay(ui, text, okText) {
  const ok = await copyText(text);
  ui.toast(ok ? okText : S.share.copyFailed, { tone: ok ? 'ok' : 'warn', ms: ok ? 4200 : 7000 });
}

/* ------------------------------------------------------------------ "Before you send" */

function checklistSection(ctx) {
  const { app } = ctx;
  const box = h('div', { class: 'sh-check' });
  let sig = '';
  let timer = 0;
  const paint = () => {
    if (!ctx.state) return;
    const p = app.problems();
    const s = ctx.state;
    const next = JSON.stringify([p.errors.map((e) => e.field + '|' + e.message), p.warnings.map((w) => w.field + '|' + w.message), s.sender, s.invocation, s.blessing]);
    if (next === sig) return;
    sig = next;
    box.replaceChildren(...checklistParts(ctx, p).filter(Boolean));
  };
  paint();
  ctx.watch(() => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (box.isConnected) paint(); }, 350);
  });
  ctx.onLeave(() => clearTimeout(timer));
  return titledSection('sh-checklist', S.share.checkTitle, box);
}

function checklistParts(ctx, p) {
  const { ui, app } = ctx;
  const notes = p.warnings.filter((w) => w.field !== 'invocation' && w.field !== 'blessing');
  const where = (step) => S.fix.where(app.stepNumber(step), app.stepTitle(step));
  return [
    p.errors.length
      ? h('div', { class: 'sh-check__errors' }, h('p', { class: 'sh-check__lead is-error' }, S.share.fixFirst(p.errors.length)), app.problemList(p.errors))
      : ui.note(S.share.allSet, { tone: 'ok' }),
    notes.length
      ? h('div', { class: 'sh-check__notes' }, h('p', { class: 'sh-check__lead' }, S.share.notesLead),
        ui.problemList(notes, { tone: 'warn', onFix: (item) => app.fix(item), where }))
      : null,
    saysBlock(ctx),
  ];
}

function saysBlock(ctx) {
  const { ui, app, cardId } = ctx;
  const s = ctx.state;
  const sender = s.sender === 'groom' ? 'groom' : s.sender === 'couple' ? 'couple' : 'bride';
  const who = {
    bride: [S.couple.senderBride, S.couple.senderBrideHint],
    groom: [S.couple.senderGroom, S.couple.senderGroomHint],
    couple: [S.couple.senderCouple, S.couple.senderCoupleHint],
  }[sender];
  const inv = cleanText(s.invocation);
  const cover = cleanText(s.blessing);
  const row = (key, label, value, meaning, fix, ask) => {
    const change = ui.button(S.share.change, { kind: 'quiet', size: 'small', icon: 'edit', attrs: { 'data-action': 'says-' + key, 'aria-label': S.share.changeLabel(label) } });
    change.addEventListener('click', () => app.fix(fix));
    return h('li', { class: ['sh-says__row', ask ? 'is-ask' : ''], 'data-says': key },
      h('div', { class: 'sh-says__text' },
        h('span', { class: 'sh-says__label' }, label),
        h('span', { class: 'sh-says__value', dir: 'auto' }, value),
        meaning ? h('span', { class: 'sh-says__meaning' }, meaning) : null,
        ask ? h('span', { class: 'sh-says__ask' }, S.share.sentByAsk) : null),
      change);
  };
  return h('div', { class: 'sh-says' },
    h('p', { class: 'sh-check__lead' }, S.share.saysTitle),
    h('ul', { class: 'sh-says__list' },
      row('sender', S.share.sentBy, who[0] + ' — ' + who[1], '', { step: 'couple', field: 'sender' }, app.isNewCard(cardId)),
      row('blessing', S.share.blessingTop, inv || S.share.none, inv ? meaningOf(BLESSINGS, inv) : '', { step: 'couple', field: 'invocation' }),
      row('cover', S.share.coverLine, cover || S.share.none, cover ? meaningOf(COVER_LINES, cover) : '', { step: 'design', field: 'blessing' })));
}

/* ------------------------------------------------------------------ getting the link (no link yet) */

function linkSection(ctx, info) {
  const mode = ctx.server.mode;
  if (mode === 'static') return helperSection(ctx);
  if (mode === 'checking') return titledSection('sh-get', S.share.getTitle, working(S.share.checking));
  return publishSection(ctx, info);
}

function publishSection(ctx, info) {
  const { ui, app, cardId } = ctx;
  const j = jobOf(cardId);
  const busy = !!j.busy;
  const go = ui.button(S.share.getButton, { kind: 'primary', size: 'big', icon: 'spark', attrs: { class: 'sh-wide', 'data-action': 'publish' } });
  go.addEventListener('click', () => publish(app));
  go.hidden = busy;
  return titledSection('sh-get', S.share.getTitle, [
    h('p', { class: 'card__hint sh-get__intro' }, S.share.getIntro),
    ctx.server.mode === 'offline' && !busy ? offlineNote(ctx) : null,
    consentBox(ctx, busy),
    ctx.server.needsCode ? codeField(ctx, busy) : null,
    go,
    statusArea(ctx, info),
  ]);
}

function offlineNote(ctx) {
  const { ui, app } = ctx;
  const again = ui.button(S.common.tryAgain, { kind: 'secondary', size: 'small', attrs: { 'data-action': 'recheck' } });
  again.addEventListener('click', async () => {
    again.disabled = true;
    again.querySelector('.btn__label').textContent = S.share.checkingShort;
    const s = await app.recheckServer();
    if (!again.isConnected) return;
    again.disabled = false;
    again.querySelector('.btn__label').textContent = S.common.tryAgain;
    if (s.mode === 'offline') ui.toast(S.share.stillOffline, { tone: 'warn' });
  });
  return h('div', { class: 'sh-offline', 'data-sh': 'offline' }, ui.note(S.share.noInternet, { tone: 'warn' }), again);
}

function consentBox(ctx, busy) {
  const { ui, cardId } = ctx;
  const days = Number.isFinite(ctx.server.expireDays) && ctx.server.expireDays > 0 ? ctx.server.expireDays : 120;
  const until = expiryText(ctx.state, days);
  const boxId = ui.uid('consent');
  const box = h('input', {
    type: 'checkbox', id: boxId, class: 'sh-consent__box', 'data-field': 'consent',
    checked: consentGiven(cardId), disabled: busy, 'aria-describedby': boxId + '-msg',
  });
  const el = h('div', { class: 'field sh-consent' },
    h('label', { class: 'sh-consent__row', for: boxId }, box, h('span', { class: 'sh-consent__text' }, until ? S.share.consent(until) : S.share.consentNoDate(days))),
    h('div', { class: 'field__foot' }, h('p', { class: 'field__msg', id: boxId + '-msg', 'aria-live': 'polite' })));
  box.addEventListener('change', () => {
    setConsent(cardId, box.checked);
    if (box.checked) ui.clearFieldMessage(box);
  });
  const j = jobOf(cardId);
  if (j.error && j.error.kind === 'consent') ui.showFieldMessage(box, j.error.message, 'error');
  return el;
}

function codeField(ctx, busy) {
  const { ui, cardId } = ctx;
  const f = ui.field({
    label: S.share.code, hint: S.share.codeHint, field: 'publishCode', value: publishCodeValue(),
    autocomplete: 'off', autocapitalize: 'none', spellcheck: false, hardMax: 200, enterkeyhint: 'done',
    onInput: (v) => setCodeDraft(v),
  });
  f.input.setAttribute('autocorrect', 'off');
  f.input.disabled = busy;
  const j = jobOf(cardId);
  if (j.error && j.error.kind === 'code') f.setMessage(j.error.message, 'error');
  return f.el;
}

/* ------------------------------------------------------------------ the status under the button */

function statusArea(ctx, info) {
  const { cardId } = ctx;
  const box = h('div', { class: 'sh-status', 'data-sh': 'status' });
  let sig = null;
  const paint = () => {
    if (!ctx.state) return;
    const j = jobOf(cardId);
    const linked = hasLink(info);
    const changed = linked && hasChanges(ctx.state, ctx.registry, info);
    const next = [j.busy, j.error ? j.error.kind + '|' + j.error.message : '', j.conflict ? JSON.stringify(j.conflict) : '', j.done, changed, linked, j.linkProblem].join('/');
    if (next === sig) return;
    sig = next;
    box.replaceChildren(...statusParts(ctx, info, j, linked, changed));
  };
  paint();
  ctx.watch(() => paint());
  return box;
}

function statusParts(ctx, info, j, linked, changed) {
  const { ui, app, cardId } = ctx;
  if (j.busy === 'check') return [working(S.share.checking)];
  if (j.busy === 'publish' || j.busy === 'update' || j.busy === 'force') {
    const prog = ui.progress({ label: j.text || S.share.prepare });
    prog.set(j.fraction || 0, j.text || S.share.prepare);
    bindProgress(cardId, prog);
    return [prog.el];
  }
  if (j.busy === 'latest') return [working(S.share.gettingLatest)];
  if (j.busy === 'remove') return [working(S.share.removing)];
  const out = [];
  const problem = j.linkProblem;
  if (j.conflict) out.push(conflictBox(ctx, j.conflict));
  else if (problem) out.push(linkProblemBox(ctx, problem));
  else if (j.error && j.error.kind !== 'consent' && j.error.kind !== 'code') out.push(errorBox(ctx, j.error));
  if (!linked || j.conflict || problem) return out;
  if (changed) {
    const save = ui.button(S.share.saveChanges, { kind: 'primary', size: 'big', icon: 'cloud', attrs: { class: 'sh-wide', 'data-action': 'save-changes' } });
    save.addEventListener('click', () => publish(app));
    if (!j.error) out.push(ui.note(S.share.changesNote, { tone: 'warn' }));
    out.push(save);
  } else if (!j.error) {
    out.push(ui.note(j.done === 'updated' ? S.share.updated : S.share.upToDate, { tone: 'ok', live: j.done === 'updated' }));
  }
  return out;
}

function errorBox(ctx, err) {
  const { ui, app, cardId } = ctx;
  let fix = null;
  let again = null;
  if (err.kind === 'invalid') {
    fix = ui.button(S.fix.fixThis, { kind: 'secondary', iconEnd: 'next', attrs: { 'data-action': 'fix-error' } });
    fix.addEventListener('click', () => fixError(app, err));
  }
  if (err.retry) {
    again = ui.button(S.common.tryAgain, { kind: 'primary', attrs: { 'data-action': 'try-again' } });
    again.addEventListener('click', () => publish(app, { force: jobOf(cardId).force }));
  }
  const tone = err.kind === 'errors' || err.kind === 'stopped' ? 'warn' : 'error';
  return h('div', { class: 'sh-problem' }, ui.note(err.message, { tone, live: true }), fix || again ? actions(fix, again) : null);
}

function conflictBox(ctx, conflict) {
  const { ui, app } = ctx;
  const when = whenText(conflict.updatedAt);
  const load = ui.button(S.share.loadLatest, { kind: 'primary', attrs: { 'data-action': 'load-latest' } });
  const mine = ui.button(S.share.replaceMine, { kind: 'secondary', attrs: { 'data-action': 'replace-mine' } });
  load.addEventListener('click', () => loadLatest(app));
  mine.addEventListener('click', () => replaceMine(app));
  return h('div', { class: 'sh-conflict', 'data-sh': 'conflict' },
    ui.note(when ? S.share.changedOn(when) : S.share.changedElsewhere, { tone: 'warn', live: true }),
    h('p', { class: 'sh-conflict__hint' }, S.share.conflictHint),
    actions(load, mine));
}

// the private link stopped working: 'moved' (a new one was made on another phone; guests still see the
// card), 'removed' / 'gone' (the card is not online; drawn by linkGoneSection), 'key' (it is not known which)
function linkProblemBox(ctx, kind) {
  const { ui, app } = ctx;
  if (kind === 'removed' || kind === 'gone') return h('div', { class: 'sh-problem', 'data-sh': kind }, ui.note(problemText(kind), { tone: 'error', live: true }));
  const paste = ui.button(S.share.pasteNew, { kind: 'primary', attrs: { 'data-action': 'paste-new' } });
  paste.addEventListener('click', () => openPasteSheet(app));
  let fresh = null;
  if (kind !== 'moved') {
    fresh = ui.button(S.share.getNewLink, { kind: 'secondary', attrs: { 'data-action': 'get-new-link' } });
    fresh.addEventListener('click', () => forgetLink(app));
  }
  return h('div', { class: 'sh-problem', 'data-sh': kind === 'moved' ? 'key-moved' : 'key-gone' },
    ui.note(problemText(kind), { tone: 'error', live: true }),
    h('p', { class: 'sh-conflict__hint' }, kind === 'moved' ? S.share.keyMovedWhat : S.share.keyGoneWhat),
    actions(paste, fresh));
}

// the card is no longer online ('removed' on another phone, or switched off / expired: 'gone'): its old
// link is not offered for sending any more
function linkGoneSection(ctx, kind) {
  const { ui, app } = ctx;
  const parts = [ui.note(problemText(kind), { tone: 'error', live: true })];
  if (kind === 'removed') {
    const fresh = ui.button(S.share.getNewLink, { kind: 'primary', attrs: { 'data-action': 'get-new-link' } });
    fresh.addEventListener('click', () => forgetLink(app));
    parts.push(h('p', { class: 'sh-conflict__hint' }, S.share.removedWhat), actions(fresh));
  }
  return titledSection('sh-linkgone', S.share.linkTitle, h('div', { class: 'sh-problem', 'data-sh': kind }, parts));
}

/* ------------------------------------------------------------------ a card that has a link */

function guestsSection(ctx, info) {
  const { ui, state } = ctx;
  const url = info.url || '';
  const sendUrl = info.sendUrl || (url ? url + 'send.html' : '');
  const copy = ui.button(S.share.copyLink, { kind: 'secondary', size: 'small', icon: 'copy', attrs: { 'data-action': 'copy-link' } });
  copy.addEventListener('click', () => copyAndSay(ui, url, S.share.linkCopied));
  const open = ui.linkButton(S.share.openCard, url, { kind: 'secondary', icon: 'eye', attrs: { class: 'btn--small', 'data-action': 'open-card' } });
  const wa = ui.linkButton(S.share.sendWhatsApp, waHref(state, url), { kind: 'primary', icon: 'phone', attrs: { class: ['btn--big', 'sh-wide'], 'data-action': 'send-whatsapp' } });
  ctx.watch((s) => wa.setAttribute('href', waHref(s, url)));
  const personal = ui.linkButton(S.share.sendPersonal, sendUrl, { kind: 'secondary', icon: 'cards', attrs: { class: 'sh-wide', 'data-action': 'send-personal' } });
  return titledSection('sh-guests', S.share.guestsTitle, [
    h('p', { class: 'card__hint' }, S.share.guestsHint),
    h('p', { class: 'sh-link', dir: 'ltr', 'data-sh': 'guest-link' }, url),
    actions(copy, open),
    h('div', { class: 'sh-send' },
      wa, h('p', { class: 'sh-hint' }, S.share.sendWhatsAppHint),
      personal, h('p', { class: 'sh-hint' }, S.share.sendPersonalHint)),
    statusArea(ctx, info),
  ], { titleAttrs: { tabindex: '-1', 'data-sh': 'guests-title' } });
}

function privateSection(ctx, info) {
  const { ui, app, cardId } = ctx;
  const j = jobOf(cardId);
  const busy = !!j.busy;
  const panelId = ui.uid('private');
  const panel = h('div', { id: panelId, class: 'sh-private__panel' });
  const toggle = ui.button(S.share.showPrivate, { kind: 'secondary', icon: 'eye', attrs: { 'aria-controls': panelId, 'aria-expanded': 'false', 'data-action': 'show-private' } });
  // the private link is put on the page only while it is shown
  const paintPanel = (open) => {
    toggle.setAttribute('aria-expanded', String(open));
    toggle.querySelector('.btn__label').textContent = open ? S.share.hidePrivate : S.share.showPrivate;
    panel.hidden = !open;
    if (!open) {
      panel.replaceChildren();
      return;
    }
    const copy = ui.button(S.share.copyPrivate, { kind: 'secondary', size: 'small', icon: 'copy', attrs: { 'data-action': 'copy-private' } });
    copy.addEventListener('click', () => copyAndSay(ui, info.editUrl, S.share.privateCopied));
    panel.replaceChildren(
      h('p', { class: 'sh-private__label' }, lockIcon(18), h('span', S.share.privateLabel)),
      h('p', { class: 'sh-link sh-link--private', dir: 'ltr', 'data-sh': 'private-link' }, info.editUrl || ''),
      copy);
  };
  paintPanel(privateShown(cardId) || !!info.unsaved);
  toggle.addEventListener('click', () => {
    const open = panel.hidden;
    setPrivateShown(cardId, open);
    paintPanel(open);
  });
  const saveLinks = ui.button(S.share.saveLinks, { kind: 'primary', icon: 'phone', attrs: { class: 'sh-wide', 'data-action': 'save-links' } });
  saveLinks.addEventListener('click', () => openExternal(whatsappUrl(S.share.linksMessage(titleOf(ctx.state), info.url || '', info.sendUrl || '', info.editUrl || ''))));
  const another = ui.button(S.share.anotherPhone, { kind: 'secondary', icon: 'copy', attrs: { 'data-action': 'another-phone' } });
  another.addEventListener('click', () => continueElsewhere(ctx, info));
  const rot = ui.button(j.busy === 'rotate' ? S.share.rotating : S.share.rotate, { kind: 'secondary', icon: 'undo', disabled: busy, attrs: { 'data-action': 'rotate' } });
  rot.addEventListener('click', () => rotate(app));
  const remove = ui.button(S.share.remove, { kind: 'quiet', icon: 'trash', disabled: busy, attrs: { class: 'sh-remove', 'data-action': 'remove-online' } });
  remove.addEventListener('click', () => openRemoveSheet(app));
  return titledSection('sh-private', S.share.privateTitle, [
    j.done === 'published' ? ui.note(S.share.published, { tone: 'ok', live: true }) : null,
    info.unsaved ? ui.note(S.share.unsavedLink, { tone: 'error', live: true }) : null,
    h('p', { class: 'card__hint' }, S.share.privateIntro),
    toggle, panel,
    h('div', { class: 'sh-private__item' }, saveLinks, h('p', { class: 'sh-hint' }, S.share.saveLinksHint)),
    h('div', { class: 'sh-private__item' }, another, h('p', { class: 'sh-hint' }, S.share.anotherPhoneHint)),
    h('div', { class: 'sh-private__item' }, rot, h('p', { class: 'sh-hint' }, S.share.rotateHint)),
    h('div', { class: 'sh-private__item sh-private__item--end' }, remove, h('p', { class: 'sh-hint' }, S.share.removeHint)),
  ], { icon: lockIcon(22) });
}

// the private link on this phone no longer works ('moved': a new one was made on another phone; 'key':
// not known why): nothing here shows, copies or sends it — the problem box above says what to do
function privateDeadSection(ctx) {
  const { ui } = ctx;
  return titledSection('sh-private', S.share.privateTitle, h('div', { 'data-sh': 'private-dead' },
    ui.note(S.share.privateDead, { tone: 'warn' }),
    h('p', { class: 'card__hint' }, S.share.privateDeadWhat)), { icon: lockIcon(22) });
}

// "Continue on another phone": the phone's share sheet with the private link, else copied
function continueElsewhere(ctx, info) {
  const { ui } = ctx;
  const url = info.editUrl || '';
  if (!url) return;
  if (typeof navigator.share === 'function') {
    navigator.share({ title: S.share.anotherPhoneTitle, text: S.share.anotherPhoneText, url }).catch((e) => {
      if (e && e.name === 'AbortError') return;
      copyAndSay(ui, url, S.share.anotherCopied);
    });
    return;
  }
  copyAndSay(ui, url, S.share.anotherCopied);
}

/* ------------------------------------------------------------------ helper mode (static hosting) */

function helperSection(ctx) {
  const { ui, app, cardId } = ctx;
  const save = ui.button(S.backup.button, { kind: 'primary', size: 'big', icon: 'cloud', attrs: { class: 'sh-wide', 'data-action': 'backup' } });
  save.addEventListener('click', () => runBackup(app));
  let send = null;
  if (canShareFiles()) {
    send = ui.button(S.share.helperSend, { kind: 'secondary', icon: 'phone', attrs: { class: 'sh-wide', 'data-action': 'send-file' } });
    send.addEventListener('click', () => runBackup(app, { send: true }));
  }
  const unused = unusedPhotoCount(ctx.state);
  return titledSection('sh-helper', S.share.helperTitle, [
    h('p', { class: 'card__hint' }, S.share.helperText),
    persistOffer(ctx),
    save,
    send || h('p', { class: 'sh-hint' }, S.share.helperNoShare),
    h('p', { class: 'sh-warn', 'data-sh': 'helper-warn' }, h('strong', S.share.helperWarn)),
    h('p', { class: 'sh-meta', 'data-sh': 'last-backup' }, lastBackupText(app, cardId)),
    unused ? ui.note(S.backup.unused(unused), { tone: 'info' }) : null,
    isIos() ? ui.note(S.header.iphoneNote, { tone: 'info' }) : null,
    siteBlock(ctx),
  ]);
}

function siteBlock(ctx) {
  const { ui, app, cardId } = ctx;
  const draft = siteDrafts.get(cardId);
  const out = h('div', { class: 'sh-site__send' });
  const f = ui.field({
    label: S.share.siteLabel, hint: S.share.siteHint, field: 'siteUrl', type: 'url', inputmode: 'url',
    value: draft !== undefined ? draft : ctx.state.siteUrl, autocomplete: 'off', autocapitalize: 'none', spellcheck: false,
    hardMax: 2000, inputClass: 'field__input--url',
    onInput: (v) => read(v, false),
    onChange: (v) => read(v, true),
  });
  f.input.setAttribute('autocorrect', 'off');
  const set = (url) => ctx.update((s) => {
    if (s.siteUrl === url) return false;
    s.siteUrl = url;
    return true;
  }, { render: false });
  function read(v, final) {
    const t = cleanText(v);
    if (!t) {
      siteDrafts.delete(cardId);
      set('');
      f.clearMessage();
    } else if (SITE_RE.test(t) && codePoints(t) <= LIMITS.siteUrl) {
      siteDrafts.delete(cardId);
      set(t);
      if (final) f.setMessage(S.share.siteOk, 'ok');
      else f.clearMessage();
    } else {
      siteDrafts.set(cardId, v);
      set('');
      if (final) f.setMessage(S.share.siteBad, 'error');
    }
    paintSend();
  }
  function paintSend() {
    const base = siteBaseUrl(ctx.state.siteUrl);
    if (!base) {
      out.replaceChildren();
      return;
    }
    const wa = ui.linkButton(S.share.sendWhatsApp, waHref(ctx.state, base), { kind: 'primary', icon: 'phone', attrs: { class: 'sh-wide', 'data-action': 'site-whatsapp' } });
    const personal = ui.linkButton(S.share.sendPersonal, base + 'send.html', { kind: 'secondary', icon: 'cards', attrs: { class: 'sh-wide', 'data-action': 'site-personal' } });
    out.replaceChildren(h('p', { class: 'sh-meta' }, S.share.siteSend), h('p', { class: 'sh-link', dir: 'ltr' }, base), wa, personal);
  }
  if (draft !== undefined) f.setMessage(S.share.siteBad, 'error');
  paintSend();
  ctx.watch(() => { if (out.childElementCount) paintSend(); });
  ctx.onLeave(() => {
    const d = siteDrafts.get(cardId);
    if (!onShare(app, cardId) && d !== undefined && cleanText(d)) ui.toast(S.share.siteNotSaved, { tone: 'warn', ms: 8000 });
  });
  return h('div', { class: 'sh-site' }, h('h3', { class: 'sh-sub' }, S.share.siteTitle), f.el, out);
}

/* ------------------------------------------------------------------ the WhatsApp message */

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
// "[Guest's name]" also with a curly apostrophe (phone keyboards); "[Invitation link]"
const NAME_TOKEN = new RegExp(escapeRe(S.share.tokenName).replace(/'|’/g, "['’]"), 'g');
const LINK_TOKEN = new RegExp(escapeRe(S.share.tokenLink), 'g');
const toShown = (text) => String(text || '').replace(/\{name\}/g, S.share.tokenName).replace(/\{link\}/g, S.share.tokenLink);
const toStored = (text) => String(text || '').replace(NAME_TOKEN, '{name}').replace(LINK_TOKEN, '{link}');
const isCustom = (s) => !!cleanText(s.message && s.message.text, true);

// the name at the end of the usual message when "Signed by" is empty
function usualSignature(state) {
  try {
    const lines = defaultMessage({ ...state, message: { ...(state.message || {}), signedBy: '' } }).split('\n');
    return (lines[lines.length - 1] || '').replace(/^\*|\*$/g, '');
  } catch (e) {
    return '';
  }
}

function messageSection(ctx) {
  const { ui } = ctx;
  const s0 = ctx.state;
  let touched = false;
  const area = ui.field({
    label: S.share.msgLabel, hint: S.share.msgHint, multiline: true, rows: 12, field: 'message.text',
    value: toShown(isCustom(s0) ? s0.message.text : defaultMessage(s0)), hardMax: 8000, inputClass: 'sh-msg__input',
    onInput: (v) => keep(v),
  });
  area.input.addEventListener('focus', () => { touched = true; });
  area.input.addEventListener('blur', () => {
    // emptied and left: the usual message comes back (it follows the card again)
    if (!cleanText(area.input.value, true)) ui.afterPress(() => area.setValue(toShown(defaultMessage(ctx.state))));
  });
  function keep(shown) {
    const stored = toStored(shown);
    ctx.update((s) => {
      const usual = defaultMessage(s);
      const t = cleanText(stored, true);
      if (!t || t === cleanText(usual, true)) {
        if (!s.message.text && !s.message.basedOn) return false;
        s.message.text = '';
        s.message.basedOn = '';
        return true;
      }
      if (!isCustom(s)) s.message.basedOn = usual;
      if (s.message.text === stored) return false;
      s.message.text = stored;
      return true;
    }, { render: false });
    const over = codePoints(cleanText(stored, true)) > LIMITS.message;
    if (over) area.setMessage(S.common.tooLong(LIMITS.message), 'error');
  }
  const chips = ui.chips({
    label: S.share.addToMessage,
    className: 'sh-msg__chips',
    items: [{ value: 'name', label: S.share.tokenName }, { value: 'link', label: S.share.tokenLink }],
    onPick: (v) => insertToken(area.input, v === 'name' ? S.share.tokenName : S.share.tokenLink, touched),
  });
  const noLink = ui.note(S.share.msgNoLink, { tone: 'info' });
  const usual = ui.button(S.share.msgUsual, { kind: 'link', attrs: { 'data-action': 'message-usual' } });
  usual.addEventListener('click', () => {
    ctx.update((s) => { s.message.text = ''; s.message.basedOn = ''; });
    ui.toast(S.share.msgUsualDone, { tone: 'ok' });
  });
  const useNew = ui.button(S.share.useNew, { kind: 'primary', size: 'small', attrs: { 'data-action': 'message-new' } });
  const keepMine = ui.button(S.share.keepMine, { kind: 'secondary', size: 'small', attrs: { 'data-action': 'message-keep' } });
  useNew.addEventListener('click', () => ctx.update((s) => { s.message.text = ''; s.message.basedOn = ''; }));
  keepMine.addEventListener('click', () => ctx.update((s) => { s.message.basedOn = defaultMessage(s); }));
  const offer = h('div', { class: 'offer sh-msg__offer', 'data-sh': 'message-changed' },
    h('p', { class: 'offer__title' }, S.share.msgChanged), h('div', { class: 'offer__actions' }, useNew, keepMine));

  const signed = ui.field({
    label: S.share.signedBy, hint: S.share.signedByHint(usualSignature(s0)), field: 'message.signedBy',
    value: s0.message.signedBy, max: LIMITS.signedBy, optional: true,
    onInput: (v) => ctx.update((s) => {
      if (s.message.signedBy === v) return false;
      s.message.signedBy = v;
      return true;
    }, { render: false }),
  });
  const signedHint = signed.el.querySelector('.field__hint');

  const paint = (s) => {
    const custom = isCustom(s);
    if (!custom && document.activeElement !== area.input) {
      const shown = toShown(defaultMessage(s));
      if (area.input.value !== shown) area.setValue(shown);
    }
    noLink.hidden = !(custom && !String(s.message.text).includes('{link}'));
    usual.hidden = !custom;
    offer.hidden = !(custom && !!s.message.basedOn && s.message.basedOn !== defaultMessage(s));
    if (signedHint) signedHint.textContent = S.share.signedByHint(usualSignature(s));
  };
  paint(s0);
  ctx.watch((s) => paint(s));
  return titledSection('sh-message', S.share.msgTitle, [
    offer,
    area.el,
    h('div', { class: 'sh-msg__add' }, h('span', { class: 'sh-msg__addlabel', 'aria-hidden': 'true' }, S.share.addToMessage + ':'), chips),
    noLink,
    h('p', { class: 'sh-msg__usual' }, usual),
    signed.el,
  ]);
}

// puts "[Guest's name]" / "[Invitation link]" where the cursor was (at the end when it never was in the box)
function insertToken(input, token, touched) {
  const len = input.value.length;
  let start = touched && Number.isInteger(input.selectionStart) ? input.selectionStart : len;
  let end = touched && Number.isInteger(input.selectionEnd) ? input.selectionEnd : len;
  let text = token;
  if (!touched) text = (len && !/\s$/.test(input.value) ? ' ' : '') + token;
  start = Math.min(start, len);
  end = Math.min(Math.max(end, start), len);
  input.setRangeText(text, start, end, 'end');
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus({ preventScroll: true });
}

/* ------------------------------------------------------------------ the link-preview picture */

function pictureSection(ctx) {
  const { ui, cardId, media } = ctx;
  let config = null;
  try { config = toEngineConfig(ctx.state, { registry: ctx.registry, mode: 'site' }); } catch (e) { config = null; }
  const hero = config && Array.isArray(config.heroPhotos) ? config.heroPhotos[0] : '';
  const children = [h('p', { class: 'card__hint' }, S.share.ogText)];
  if (!hero || !config.photos[hero]) {
    children.push(ui.note(S.share.ogNone, { tone: 'info' }));
    return titledSection('sh-picture', S.share.ogTitle, children);
  }
  const f = Array.isArray(config.photos[hero].f) ? config.photos[hero].f : null;
  const key = media.isLocal('photo:' + hero + ':l') ? 'photo:' + hero + ':l' : 'photo:' + hero + ':s';
  const sig = key + '|' + (f ? f.join(',') : '');
  const frame = h('div', { class: 'sh-og__frame', 'data-sh': 'og', 'data-card': cardId, 'data-sig': sig });
  const have = ogPictures.get(cardId);
  if (have && have.sig === sig && have.url) frame.append(ogImage(have.url));
  else {
    frame.append(h('p', { class: 'sh-og__wait' }, S.share.ogMaking));
    setTimeout(() => makePicture(ctx, cardId, key, f, sig), 120);
  }
  children.push(frame, h('p', { class: 'sh-hint' }, S.share.ogHint));
  return titledSection('sh-picture', S.share.ogTitle, children);
}

function ogImage(url) {
  return h('img', { class: 'sh-og__img', src: url, alt: S.share.ogAlt, width: '1200', height: '630', decoding: 'async' });
}

// the frames on screen waiting for this picture (the step may have been drawn again meanwhile)
function waitingFrames(cardId, sig) {
  return [...document.querySelectorAll('.sh-og__frame')].filter((f) => f.getAttribute('data-card') === cardId && f.getAttribute('data-sig') === sig);
}

async function makePicture(ctx, cardId, key, focus, sig) {
  if (!waitingFrames(cardId, sig).length || ogMaking.get(cardId) === sig) return;
  ogMaking.set(cardId, sig);
  let url = '';
  try {
    const blob = ctx.media ? await ctx.media.get(key) : null;
    if (blob) url = URL.createObjectURL(await makeOgImage(blob, focus));
  } catch (e) {
    url = '';
  } finally {
    if (ogMaking.get(cardId) === sig) ogMaking.delete(cardId);
  }
  if (url) {
    const old = ogPictures.get(cardId);
    if (old && old.url && old.url !== url) URL.revokeObjectURL(old.url);
    ogPictures.set(cardId, { sig, url });
  }
  for (const frame of waitingFrames(cardId, sig)) {
    frame.replaceChildren(url ? ogImage(url) : ctx.ui.note(S.share.ogFailed, { tone: 'warn' }));
  }
}

/* ------------------------------------------------------------------ backup, the other family's card */

// "Keep your card safe": shown when the browser refuses to keep this site's storage (asked once per
// page session) and the card has no link and no recent backup — a reminder in the page, never a banner.
// It sits next to the section's own "Save a backup copy (.zip)" button, so it has no buttons itself.
function persistOffer(ctx) {
  const { app, cardId } = ctx;
  const box = h('div', { class: 'bk-offer', 'data-sh': 'persist-offer' });
  persistOfferNeeded(app, cardId).then((need) => {
    if (!need || !box.isConnected) return;
    box.replaceChildren(h('div', { class: 'offer', role: 'status' },
      h('p', { class: 'offer__title' }, S.backup.offerTitle),
      h('p', { class: 'offer__line' }, S.backup.remindPersist + (isIos() ? ' ' + S.header.iphoneNote : ''))));
  }).catch(report);
  return box;
}

function backupSection(ctx) {
  const { ui, app, cardId } = ctx;
  const unused = unusedPhotoCount(ctx.state);
  const btn = ui.button(S.backup.button, { kind: 'secondary', icon: 'cloud', attrs: { 'data-action': 'backup' } });
  btn.addEventListener('click', () => runBackup(app));
  return titledSection('sh-backup', S.backup.sectionTitle, [
    h('p', { class: 'card__hint' }, S.backup.sectionText),
    h('p', { class: 'sh-meta', 'data-sh': 'last-backup' }, lastBackupText(app, cardId)),
    unused ? ui.note(S.backup.unused(unused), { tone: 'info' }) : null,
    isIos() ? ui.note(S.header.iphoneNote, { tone: 'info' }) : null,
    persistOffer(ctx),
    btn,
  ]);
}

function otherSection(ctx) {
  const { ui, app, store } = ctx;
  const sender = ctx.state && ctx.state.sender;
  const text = sender === 'bride' ? S.home.otherFromBride : sender === 'groom' ? S.home.otherFromGroom : S.home.otherFromCouple;
  const btn = ui.button(S.home.otherButton, { kind: 'secondary', icon: 'copy', attrs: { 'data-action': 'share-other-family' } });
  btn.addEventListener('click', async () => {
    const c = app.card;
    if (!c) return;
    btn.disabled = true;
    try {
      await app.flushSave();
      const oldTitle = deriveTitle(c.state);
      const newId = await store.copyCard(c.id, otherFamilyCard(c.state));
      await app.openCard(newId, { step: 'couple' });
      ui.toast(S.home.otherDone(oldTitle), { tone: 'ok', ms: 7000 });
    } catch (e) {
      ui.alert(e && e.name === 'StoreError' && typeof e.message === 'string' ? e.message : S.home.copyFailed);
    } finally {
      btn.disabled = false;
    }
  });
  return titledSection('sh-other', S.home.otherTitle, [h('p', { class: 'card__hint' }, text), btn]);
}
