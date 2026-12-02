/* Wedding Card Maker — small helpers shared by the Share step, backups and private links (UI-2B).
   • the publish info of each card as this tab last read or wrote it (infoOf / rememberInfo /
     refreshInfo), whether a card has a working link (hasLink) and whether it has changes guests
     cannot see yet (hasChanges: configHash of the site config ≠ the hash saved when it was published);
   • copying text, opening an outside address (WhatsApp) in a new tab without a referrer, the
     WhatsApp share address, "3 Dec at 6:42 PM", the iPhone check, a lock picture.
   Nothing here touches the card's state; the edit key only ever lives in the publish info. */

import { h } from './util.js';
import { toEngineConfig, configHash } from './state.js';
import { S } from './strings.js';

/** The app folder (where index.html is), the base of every private link (as api.js builds them). */
export const APP_ROOT = new URL('../', import.meta.url).href;

// card id → publish info (null = none) as last read from the store or returned by api.js
const infos = new Map();

/**
 * The publish info of a card as this tab knows it: an object, null (no link), or undefined
 * (not read yet — call refreshInfo).
 * @param {string} cardId
 * @returns {object|null|undefined}
 */
export function infoOf(cardId) {
  return infos.has(cardId) ? infos.get(cardId) : undefined;
}

/**
 * Remembers a card's publish info (e.g. the result of publishCard, which may carry `unsaved`).
 * @param {string} cardId
 * @param {object|null} info
 */
export function rememberInfo(cardId, info) {
  if (typeof cardId !== 'string' || !cardId) return;
  infos.set(cardId, info && typeof info === 'object' ? { ...info } : null);
}

// the stored info is older than an info this tab could not save (publishCard's `unsaved` result)
function olderThan(info, known) {
  if (!info || !hasLink(info) || info.editKey !== known.editKey) return true;
  return (Number.isInteger(info.rev) ? info.rev : 0) < (Number.isInteger(known.rev) ? known.rev : 0);
}

/**
 * Reads a card's publish info from the store again. An info this tab could not save (`unsaved`:
 * the card went online but the phone was too full to keep its link) is kept while the store holds
 * an older one, so the link and the private link stay on screen; saving it is tried again each time.
 * @param {object} store from openStore()
 * @param {string} cardId
 * @returns {Promise<object|null>}
 */
export async function refreshInfo(store, cardId) {
  let info = null;
  try { info = store ? await store.loadPublishInfo(cardId) : null; } catch (e) { info = null; }
  const known = infos.get(cardId);
  if (known && known.unsaved && olderThan(info, known)) {
    const keep = { ...known };
    delete keep.unsaved;
    delete keep.id;
    let saved = false;
    try { saved = !!store && (await store.savePublishInfo(cardId, keep)) === true; } catch (e) { saved = false; }
    if (!saved) return infos.get(cardId);
    rememberInfo(cardId, keep);                 // saved at last: an ordinary info from now on
    return infos.get(cardId);
  }
  rememberInfo(cardId, info);
  return infos.get(cardId);
}

/**
 * True when the card has a working link: created on the server, sent at least once.
 * @param {object|null|undefined} info
 * @returns {boolean}
 */
export function hasLink(info) {
  return !!info && typeof info.slug === 'string' && !!info.slug && !info.pending
    && Number.isInteger(info.rev) && info.rev >= 1 && typeof info.editKey === 'string';
}

/**
 * The hash api.js saves after publishing: configHash of the site-mode engine config.
 * @param {object} state
 * @param {object} registry
 * @returns {string} '' when the config cannot be made
 */
export function publishedHash(state, registry) {
  try {
    return configHash(toEngineConfig(state, { registry, mode: 'site' }));
  } catch (e) {
    return '';
  }
}

/**
 * True when the card has a link and guests do not see its current version yet.
 * @param {object} state
 * @param {object} registry
 * @param {object|null|undefined} info
 * @returns {boolean}
 */
export function hasChanges(state, registry, info) {
  if (!hasLink(info) || typeof info.hash !== 'string' || !info.hash) return false;
  const now = publishedHash(state, registry);
  return !!now && now !== info.hash;
}

/**
 * Resolves with the server status once the first check has an answer (or after `ms`).
 * @param {object} app
 * @param {number} [ms=9000]
 * @returns {Promise<object>}
 */
export function serverKnown(app, ms = 9000) {
  if (!app.server || app.server.mode !== 'checking') return Promise.resolve(app.server);
  return new Promise((resolve) => {
    let off = null;
    const timer = setTimeout(() => { if (off) off(); resolve(app.server); }, ms);
    off = app.onServerChange((s) => {
      clearTimeout(timer);
      if (off) off();
      resolve(s);
    });
  });
}

/**
 * Is a published card still online for guests? Asks for its template.css on this app's own address
 * (the one file of a card — besides photos and the song — the server also serves there, as api.js's
 * deleteCard check does; never a page, config.js or og.jpg). 404/410 → 'gone', 2xx/3xx → 'live',
 * no answer → 'unknown'.
 * @param {string} slug
 * @returns {Promise<'live'|'gone'|'unknown'>}
 */
export async function publicState(slug) {
  if (typeof slug !== 'string' || !/^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/.test(slug)) return 'unknown';
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(APP_ROOT + 'c/' + slug + '/template.css', { method: 'HEAD', cache: 'no-store', credentials: 'same-origin', signal: ctl.signal });
    if (res.status === 404 || res.status === 410) return 'gone';
    return res.status < 400 ? 'live' : 'unknown';
  } catch (e) {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/** True on an iPhone or iPad (where the backup copy is the safe copy). @returns {boolean} */
export function isIos() {
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  if (/iPhone|iPad|iPod/.test(ua)) return true;
  return /Macintosh/.test(ua) && typeof navigator.maxTouchPoints === 'number' && navigator.maxTouchPoints > 1;
}

/**
 * Copies text to the clipboard (the clipboard API, else a hidden text box and the copy command).
 * @param {string} text
 * @returns {Promise<boolean>} false when the browser refused
 */
export async function copyText(text) {
  const t = String(text == null ? '' : text);
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(t);
      return true;
    }
  } catch (e) { /* not allowed here: try the old way */ }
  const box = h('textarea', { class: 'sr-only', readonly: true, 'aria-hidden': 'true', tabindex: '-1' });
  box.value = t;
  document.body.append(box);
  let ok = false;
  try {
    box.select();
    box.setSelectionRange(0, t.length);
    ok = document.execCommand('copy');
  } catch (e) {
    ok = false;
  }
  box.remove();
  return ok;
}

/**
 * Opens an outside https address (e.g. WhatsApp) in a new tab: no opener, no referrer.
 * Call it inside a tap.
 * @param {string} url
 * @returns {boolean}
 */
export function openExternal(url) {
  if (typeof url !== 'string' || !/^https:\/\//i.test(url)) return false;
  const a = h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', hidden: true });
  document.body.append(a);
  a.click();
  a.remove();
  return true;
}

/**
 * WhatsApp's "share this text" address (the family picks the chat in WhatsApp).
 * @param {string} text
 * @returns {string}
 */
export function whatsappUrl(text) {
  return 'https://wa.me/?text=' + encodeURIComponent(String(text == null ? '' : text));
}

/**
 * A moment for people, in this phone's time: '3 Dec at 6:42 PM' ('' when unknown).
 * @param {string|number} value ISO time ('2026-12-03T13:12:00Z') or milliseconds
 * @returns {string}
 */
export function whenText(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const d = new Date(value);
  if (isNaN(d.getTime())) return '';
  const hh = d.getHours();
  const time = (hh % 12 || 12) + ':' + String(d.getMinutes()).padStart(2, '0') + (hh < 12 ? ' AM' : ' PM');
  return S.share.when(d.getDate(), S.time.monthsShort[d.getMonth()], time);
}

/**
 * A small padlock (decorative), for "Private — only for you".
 * @param {number} [size=20]
 * @returns {SVGElement}
 */
export function lockIcon(size = 20) {
  return h('svg:svg', {
    viewBox: '0 0 24 24', width: size, height: size, class: 'icon', 'aria-hidden': 'true', focusable: 'false',
  }, h('svg:rect', { x: 5, y: 11, width: 14, height: 10, rx: 2 }), h('svg:path', { d: 'M8 11V8a4 4 0 0 1 8 0v3' }), h('svg:path', { d: 'M12 15v2' }));
}

/**
 * True while the given card's Share step is the screen on show.
 * @param {object} app
 * @param {string} cardId
 * @returns {boolean}
 */
export function onShare(app, cardId) {
  const c = app.card;
  return app.view === 'step' && app.step === 'share' && !!c && c.id === cardId;
}
