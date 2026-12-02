/* Wedding Card Maker — reusable UI pieces (UI-1; UI-2 adds to it).
   Every element is built with util.h(); user text is always set as text, never as HTML.
   No inline event handlers: listeners are added in code.

   API (all exported; steps reach them as ctx.ui):
   ── basics
     icon(name, {size}) → <svg>          names: ICON_NAMES (back, next, close, check, eye, cards,
                                         plus, up, down, arrowUp, arrowDown, trash, map, phone, edit,
                                         undo, warn, info, chev, copy, play, star, cloud, spark)
     eventIcon(id, {size}) → <svg>       the card's own function pictures (haldi, mehndi, …, lotus)
     button(label, {kind, icon, iconEnd, onClick, disabled, size, attrs}) → <button>
                                         kind: 'primary' | 'secondary' | 'quiet' | 'danger' | 'link'
     linkButton(label, href, {kind, icon, newTab}) → <a class="btn"> (http(s)/relative only)
     section({title, hint, children, field, className, level}) → <section class="card">
     note(text, {tone}) → <p class="note">  tone: 'info' | 'ok' | 'warn' | 'error'
   ── form fields (each returns {el, input…, setMessage(text, tone), clearMessage()})
     field({label, hint, value, field, type, multiline, rows, max, counter, required, optional,
            inputmode, autocomplete, autocapitalize, spellcheck, enterkeyhint, min, max…,
            onInput(value, ev), onChange(value, ev)})
                                         `field` = the state path (data-field, see focusField);
                                         `max` = limit in code points, shown as "12 / 40" when near.
                                         onChange runs through afterPress (below), so a message it
                                         shows never moves a button away from under the finger.
     textarea(opts)                      field() with multiline: true
     select({label, hint, options:[{value,label}], value, field, onChange}) → {el, select, …}
     choices({legend, hint, options:[{value,label,hint,picture,lang}], value, field, onChange,
              variant: 'cards'|'grid'|'pills'|'list', columns}) → {el, set(value), value}
     toggle({label, hint, checked, field, onChange}) → {el, input}
     chips({label, items:[{value,label,disabled}], onPick(value)}) → <div class="chips">
     disclosure({label, open, content, onToggle, className, key}) → {el, panel, setOpen(bool)}
                                         a panel opens itself on the bubbling 'wcm:reveal' event;
                                         with a `key` (include the card id) the family's open/closed
                                         choice is remembered when the step is drawn again; a panel
                                         opened by its button is scrolled into view
     filePicker({label, accept, multiple, onFiles(files), kind, icon}) → {el, input, open()}
     progress({label}) → {el, set(fraction, text), done()}   (aria-live text + role=progressbar)
   ── layers
     openSheet({title, body, footer, kind, onClose, initialFocus, className, closeLabel})
                                         → sheet {el, panel, body, close(opts), closed}
                                         kind: 'sheet' (bottom sheet on phones, centred dialog on
                                         desktop) | 'dialog' (always centred) | 'full' (full screen)
                                         Each open sheet gets its own history entry through the hooks
                                         set with configureSheets(); Escape and Back close the top one;
                                         focus stays inside and returns to the opener.
     configureSheets({opened(sheet), closed(sheet)}) · sheetDepth() · topSheet() ·
     closeTopSheet({fromHistory}) · closeAllSheets({fromHistory})
     confirm({title, message, confirmLabel, cancelLabel, danger, extra}) → Promise<boolean>
     alert(message, {title}) → Promise<void>
     toast(message, {tone, ms}) — short note at the bottom (role=status) · clearToasts() (the app
                                         calls it when the screen changes, so a note never outlives it)
     announce(text) — screen-reader-only live message
     undoBar({message, onUndo, onCommit, ms = 8000, kind, many(n)}) → {commit(), undo()}
                                         a removal is committed only when the bar closes. Removals made
                                         while the bar shows join it ("2 functions removed" with
                                         many(n) when all have the same `kind`) and every one keeps its
                                         Undo: "Undo all" brings them back newest first; the bar closes
                                         ~8 s after the newest one and then commits them oldest first.
                                         The returned handle commits or undoes only its own removal.
   ── taps
     afterPress(fn)                      runs fn once the tap or click in progress has ended (its
                                         click delivered), else on the next turn: for work started by a
                                         blur or change that would re-draw or move the page under the
                                         finger (a swallowed tap)
     quietTap(key, ms = 700) → boolean   false for a second tap of the same kind within `ms` (a shaky
                                         double tap on Remove or Next must act once)
   ── "Fix this"
     focusField(root, path, message) → boolean
                                         THE CONVENTION: every control carries data-field="<state
                                         path>" ('bride.name', 'wedding.date', 'events.3.mapUrl',
                                         'albums.0.title' …). Radio groups carry it on their
                                         <fieldset>. Lookup tries the exact path, then drops the last
                                         segment until something matches ('music.start' → 'music').
                                         Before focusing, 'wcm:reveal' is dispatched on the element
                                         (closed disclosures open), then the inline message is shown.
     showFieldMessage(control, text, tone) · clearFieldMessage(control)
     problemList(items, {onFix(item), where(step) → label}) → <ul class="problems">
*/

import { h, codePoints } from './util.js';
import { S } from './strings.js';

let seq = 0;
/** A new unique DOM id with a prefix ('wcm-f-12'). */
export function uid(prefix = 'x') {
  seq += 1;
  return 'wcm-' + prefix + '-' + seq;
}

/* =====================================================================
   Taps: "after this tap" and the double-tap guard
   ===================================================================== */

// A tap runs pointerdown → (focus leaves a field: blur, change) → pointerup → click. Work that a blur
// or change starts (drawing the step again, a message that pushes the page down) must wait for the
// click, or the button under the finger moves away and the tap is lost. On touch screens the click
// comes from a separate "tap" after pointerup, so a press ends at the click (or soon after the last
// pointerup/mouseup when no click follows: a scroll, a drag).
let pressing = false;
let pressTimer = 0;
let pressBound = false;
const afterPressQueue = [];
const PRESS_SAFETY_MS = 1500;      // a press never holds work back longer than this
const PRESS_NO_CLICK_MS = 400;     // after the finger lifts, a click normally follows at once

function runAfterPress() {
  if (pressing) return;
  while (afterPressQueue.length) {
    const fn = afterPressQueue.shift();
    try { fn(); } catch (e) { setTimeout(() => { throw e; }); }
  }
}

function endPress() {
  clearTimeout(pressTimer);
  pressing = false;
  if (afterPressQueue.length) setTimeout(runAfterPress, 0);      // after the click's own handlers
}

function bindPress() {
  if (pressBound || typeof document === 'undefined') return;
  pressBound = true;
  const start = () => {
    clearTimeout(pressTimer);
    pressing = true;
    pressTimer = setTimeout(endPress, PRESS_SAFETY_MS);
  };
  const lifted = () => {
    if (!pressing) return;
    clearTimeout(pressTimer);
    pressTimer = setTimeout(endPress, PRESS_NO_CLICK_MS);
  };
  document.addEventListener('pointerdown', start, true);
  document.addEventListener('mousedown', start, true);
  document.addEventListener('pointerup', lifted, true);
  document.addEventListener('pointercancel', lifted, true);
  document.addEventListener('mouseup', lifted, true);
  document.addEventListener('click', () => { if (pressing) endPress(); }, true);
}
if (typeof document !== 'undefined') bindPress();

/**
 * Runs `fn` once the tap or click in progress has ended (after its click was delivered), or on
 * the next turn of the event loop when no tap is in progress. Use it for work started by a blur or
 * change that would draw the step again or move things on the page.
 * @param {Function} fn
 */
export function afterPress(fn) {
  if (typeof fn !== 'function') return;
  bindPress();
  afterPressQueue.push(fn);
  if (!pressing) setTimeout(runAfterPress, 0);
}

const quietUntil = new Map();
/**
 * The double-tap guard: true when an action of this kind may run now, false when one ran less
 * than `ms` ago (a shaky double tap on "Remove" or "Next" must act once, even when the list has
 * moved and another button is now under the finger).
 * @param {string} key the kind of action, e.g. 'remove', 'nav'
 * @param {number} [ms=700]
 * @returns {boolean}
 */
export function quietTap(key, ms = 700) {
  const now = Date.now();
  if ((quietUntil.get(key) || 0) > now) return false;
  quietUntil.set(key, now + Math.max(0, +ms || 0));
  return true;
}

/* =====================================================================
   Icons (static drawings — never user data)
   ===================================================================== */

const P = (d) => ['path', { d }];
const ICONS = {
  back: [P('M15 18l-6-6 6-6')],
  next: [P('M9 6l6 6-6 6')],
  chev: [P('M6 9l6 6 6-6')],
  up: [P('M6 15l6-6 6 6')],
  down: [P('M6 9l6 6 6-6')],
  arrowUp: [P('M12 19V5'), P('M6 11l6-6 6 6')],
  arrowDown: [P('M12 5v14'), P('M6 13l6 6 6-6')],
  close: [P('M6 6l12 12M18 6L6 18')],
  check: [P('M5 12.5l4.5 4.5L19 7.5')],
  plus: [P('M12 5v14M5 12h14')],
  eye: [P('M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z'), ['circle', { cx: 12, cy: 12, r: 3 }]],
  cards: [P('M4 6h12a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z'), P('M7 3h12a2 2 0 0 1 2 2v11')],
  trash: [P('M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3')],
  map: [P('M12 21s7-6.2 7-11.5a7 7 0 0 0-14 0C5 14.8 12 21 12 21z'), ['circle', { cx: 12, cy: 9.5, r: 2.5 }]],
  phone: [P('M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2z')],
  edit: [P('M4 20h4L19 9l-4-4L4 16v4z'), P('M14 6l4 4')],
  undo: [P('M9 14L4 9l5-5'), P('M4 9h10a6 6 0 0 1 0 12h-3')],
  warn: [P('M12 3l10 18H2L12 3z'), P('M12 10v5M12 18v.5')],
  info: [['circle', { cx: 12, cy: 12, r: 9 }], P('M12 11v6M12 7.5v.5')],
  copy: [P('M9 9h11v11H9z'), P('M5 15H4V4h11v1')],
  play: [P('M8 5l11 7-11 7V5z')],
  star: [P('M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1L3.2 9.5l6.1-.9L12 3z')],
  cloud: [P('M7 18h10a4 4 0 0 0 .5-8A6 6 0 0 0 6 9.5 4.3 4.3 0 0 0 7 18z')],
  spark: [P('M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5L18 18M18 6l-2.5 2.5M8.5 15.5L6 18')],
  dot: [['circle', { cx: 12, cy: 12, r: 4 }]],
};
/** Names accepted by icon(). */
export const ICON_NAMES = Object.freeze(Object.keys(ICONS));

/**
 * A small line icon (decorative: aria-hidden).
 * @param {string} name one of ICON_NAMES
 * @param {{size?: number, className?: string}} [opts]
 * @returns {SVGElement}
 */
export function icon(name, { size = 20, className = '' } = {}) {
  const parts = Object.hasOwn(ICONS, name) ? ICONS[name] : ICONS.dot;
  return h('svg:svg', {
    viewBox: '0 0 24 24', width: size, height: size, class: ['icon', className], 'aria-hidden': 'true', focusable: 'false',
  }, parts.map(([tag, attrs]) => h('svg:' + tag, attrs)));
}

// the card's function pictures (same drawings as engine/card.js, 48×48)
const EVENT_ICONS = {
  haldi: [P('M7 25h34c0 9-7.5 15-17 15S7 34 7 25z'), P('M17 44h14M24 40v4'), P('M13 25c1-5 5.5-8 11-8s10 3 11 8'),
    P('M25 13c0-4 2.5-7 6-8 .5 4-1.5 7-6 8zM23 12c-1-3-3.5-5-7-5 0 3.5 3 5.5 7 5z')],
  mehndi: [P('M27 6c9 3 14 12 11 21-3 9-12 14-20 11-7-3-10-11-6-17 3-5 10-6 13-2 3 4 0 9-4 9-3 0-4-3-3-5'),
    P('M34 4l1 3M40 8l-2 2.5M43 14l-3 1'), P('M11 41c2.5 2 5.5 3 9 3')],
  sangeet: [['ellipse', { cx: 11, cy: 25, rx: 5, ry: 12 }], ['ellipse', { cx: 37, cy: 25, rx: 5, ry: 12 }],
    P('M11 13h26M11 37h26'), P('M16.5 14l5 22 5-22 5 22'), P('M19 8l10-3')],
  wedding: [P('M16 21c-5 3-8 8-6 14 2 5 7 8 14 8s12-3 14-8c2-6-1-11-6-14'), P('M15 18h18v3H15z'),
    P('M24 4c3 2.5 4.5 5 4.5 8 0 3-2 5-4.5 5s-4.5-2-4.5-5c0-3 1.5-5.5 4.5-8z'),
    P('M19 16c-4-1-7-4-8-8 4 0 7 3 8 8zM29 16c4-1 7-4 8-8-4 0-7 3-8 8z'), P('M10.5 30c4 2 8.5 3 13.5 3s9.5-1 13.5-3')],
  carnival: [['circle', { cx: 24, cy: 20, r: 13 }], ['circle', { cx: 24, cy: 20, r: 2.5 }],
    P('M24 7v10.5M24 22.5V33M11 20h10.5M26.5 20H37M14.8 10.8l7.4 7.4M25.8 21.8l7.4 7.4M33.2 10.8l-7.4 7.4M22.2 21.8l-7.4 7.4'),
    P('M22.5 22l-7 22M25.5 22l7 22M11 44h26')],
  reception: [['circle', { cx: 18, cy: 31, r: 10 }], ['circle', { cx: 30, cy: 31, r: 10 }], P('M18 21l-3.5-4.5L18 12l3.5 4.5z'),
    P('M34 5v6M31 8h6M41 13v4M39 15h4')],
  engagement: [['circle', { cx: 24, cy: 30, r: 12 }], P('M17 12h14l4 5-11 9-11-9z'), P('M13 17h22M21 12l3 14M27 12l-3 14')],
  lotus: [P('M24 10c4.5 5 6.5 10 6.5 15S28 35 24 37c-4-2-6.5-7-6.5-12S19.5 15 24 10z'),
    P('M17.5 27c-5-1.5-9-5.5-10-11 5 0 9 2 11.5 6M30.5 27c5-1.5 9-5.5 10-11-5 0-9 2-11.5 6'), P('M6 33c5 5 11 8 18 8s13-3 18-8')],
};

/**
 * One of the card's function pictures (decorative).
 * @param {string} id 'haldi' | 'mehndi' | 'sangeet' | 'wedding' | 'reception' | 'carnival' | 'engagement' | 'lotus'
 * @param {{size?: number}} [opts]
 * @returns {SVGElement}
 */
export function eventIcon(id, { size = 32 } = {}) {
  const parts = Object.hasOwn(EVENT_ICONS, id) ? EVENT_ICONS[id] : EVENT_ICONS.lotus;
  return h('svg:svg', { viewBox: '0 0 48 48', width: size, height: size, class: 'event-icon', 'aria-hidden': 'true', focusable: 'false' },
    parts.map(([tag, attrs]) => h('svg:' + tag, attrs)));
}

/* =====================================================================
   Buttons, sections, notes
   ===================================================================== */

function mergeAttrs(base, extra) {
  const out = { ...base };
  if (extra && typeof extra === 'object') {
    for (const k of Object.keys(extra)) {
      if (k === 'class') out.class = [].concat(base.class || [], extra.class || []);
      else out[k] = extra[k];
    }
  }
  return out;
}

/**
 * A button with a label (and optional icons). Listeners are added in code, never inline.
 * @param {string} label
 * @param {{kind?: string, icon?: string, iconEnd?: string, onClick?: Function, disabled?: boolean,
 *          size?: 'big'|'small', type?: string, attrs?: object}} [opts]
 * @returns {HTMLButtonElement}
 */
export function button(label, { kind = 'secondary', icon: ic, iconEnd, onClick, disabled = false, size, type = 'button', attrs } = {}) {
  const el = h('button', mergeAttrs({
    type, class: ['btn', 'btn--' + kind, size ? 'btn--' + size : ''], disabled: !!disabled,
  }, attrs), ic ? icon(ic) : null, h('span', { class: 'btn__label' }, label), iconEnd ? icon(iconEnd) : null);
  if (typeof onClick === 'function') el.addEventListener('click', onClick);
  return el;
}

/**
 * A link styled as a button. Only http(s) and relative URLs are used (anything else becomes '#'
 * and the link is disabled).
 * @param {string} label
 * @param {string} href
 * @param {{kind?: string, icon?: string, newTab?: boolean, attrs?: object}} [opts]
 * @returns {HTMLAnchorElement}
 */
export function linkButton(label, href, { kind = 'secondary', icon: ic, newTab = true, attrs } = {}) {
  const ok = typeof href === 'string' && (/^https?:\/\//i.test(href) || /^[a-z0-9_./?=&#-]+$/i.test(href)) && !/^\s*javascript:/i.test(href);
  const el = h('a', mergeAttrs({
    class: ['btn', 'btn--' + kind], href: ok ? href : '#',
    target: newTab ? '_blank' : null, rel: newTab ? 'noopener noreferrer' : null, 'aria-disabled': ok ? null : 'true',
  }, attrs), ic ? icon(ic) : null, h('span', { class: 'btn__label' }, label));
  if (!ok) el.addEventListener('click', (e) => e.preventDefault());
  return el;
}

/**
 * A titled group of fields on a step (a paper card).
 * @param {{title?: string, hint?: string, children?: *, field?: string, className?: string, level?: number}} opts
 * @returns {HTMLElement}
 */
export function section({ title, hint, children, field, className, level = 2 } = {}) {
  const headId = title ? uid('s') : null;
  return h('section', { class: ['card', className], 'data-field': field || null, 'aria-labelledby': headId },
    title ? h('h' + level, { class: 'card__title', id: headId }, title) : null,
    hint ? h('p', { class: 'card__hint' }, hint) : null,
    children);
}

/**
 * A short note (info / ok / warn / error) with a matching icon.
 * @param {string} text
 * @param {{tone?: 'info'|'ok'|'warn'|'error', live?: boolean}} [opts]
 * @returns {HTMLElement}
 */
export function note(text, { tone = 'info', live = false } = {}) {
  const map = { info: 'info', ok: 'check', warn: 'warn', error: 'warn' };
  return h('p', { class: ['note', 'note--' + tone], role: live ? 'status' : null },
    icon(map[tone] || 'info', { size: 18 }), h('span', { class: 'note__text' }, text));
}

/* =====================================================================
   Field messages and the "Fix this" convention
   ===================================================================== */

function msgHolder(control) {
  const box = control && control.closest ? control.closest('.field, .group') : null;
  return box ? { box, msg: box.querySelector(':scope > .field__msg, :scope > .group__msg, :scope > .field__foot > .field__msg') } : null;
}

/**
 * Shows a message under a field or radio group (error / warn / ok / info). Errors also set
 * aria-invalid on the control. An empty text clears the message.
 * @param {Element} control the input, select, textarea or fieldset
 * @param {string} text
 * @param {'error'|'warn'|'ok'|'info'} [tone='error']
 */
export function showFieldMessage(control, text, tone = 'error') {
  const m = msgHolder(control);
  if (!m || !m.msg) return;
  const t = String(text || '');
  m.msg.textContent = t;
  m.msg.className = (m.msg.classList.contains('group__msg') ? 'group__msg' : 'field__msg') + (t ? ' is-' + tone : '');
  m.box.classList.toggle('is-invalid', !!t && tone === 'error');
  const target = control.matches('fieldset') ? control.querySelector('input') : control;
  if (target) {
    if (t && tone === 'error') target.setAttribute('aria-invalid', 'true');
    else target.removeAttribute('aria-invalid');
  }
}

/**
 * Clears the message under a field or radio group.
 * @param {Element} control
 */
export function clearFieldMessage(control) {
  showFieldMessage(control, '', 'info');
}

const FOCUSABLE = 'input:not([type=hidden]):not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function cssPath(path) {
  return String(path).replace(/["\\]/g, '\\$&');
}

/**
 * "Fix this": finds the control for a state path inside `root`, opens any closed disclosure
 * around it, shows `message` under it, scrolls it into view and focuses it.
 * Convention: controls carry data-field="<state path>"; radio groups carry it on their fieldset.
 * When nothing matches the exact path, the last segment is dropped and the lookup repeats
 * ('events.3.mapUrl' → 'events.3' → 'events'). Returns false when nothing matched.
 * @param {ParentNode} root
 * @param {string} path e.g. 'bride.name', 'wedding.date', 'events.3.mapUrl', 'albums.0.title'
 * @param {string} [message]
 * @returns {boolean}
 */
export function focusField(root, path, message) {
  if (!root || typeof path !== 'string' || !path) return false;
  let p = path;
  let el = null;
  while (p) {
    el = root.querySelector('[data-field="' + cssPath(p) + '"]');
    if (el) break;
    const cut = p.lastIndexOf('.');
    p = cut > 0 ? p.slice(0, cut) : '';
  }
  if (!el) return false;
  el.dispatchEvent(new CustomEvent('wcm:reveal', { bubbles: true }));
  const exact = p === path;
  let target = el;
  if (!target.matches('input, select, textarea, button, a[href]')) {
    const checked = target.querySelector('input[type=radio]:checked');
    target = checked || target.querySelector(FOCUSABLE) || target;
  }
  if (message && exact) showFieldMessage(el.matches('fieldset') ? el : target, message, 'error');
  if (!target.matches(FOCUSABLE) && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
  try { target.scrollIntoView({ block: 'center', behavior: 'auto' }); } catch (e) { target.scrollIntoView(); }
  target.focus({ preventScroll: true });
  return true;
}

/**
 * A list of validation items with "Fix this" buttons.
 * @param {{step: string, field: string, message: string}[]} items
 * @param {{onFix?: (item) => void, where?: (step: string) => string, tone?: 'error'|'warn'}} [opts]
 * @returns {HTMLUListElement}
 */
export function problemList(items, { onFix, where, tone = 'error' } = {}) {
  return h('ul', { class: ['problems', 'problems--' + tone] }, (items || []).map((item) => {
    const fix = onFix ? button(S.fix.fixThis, { kind: 'secondary', size: 'small', iconEnd: 'next' }) : null;
    if (fix) fix.addEventListener('click', () => onFix(item));
    return h('li', { class: 'problems__item', 'data-step': item.step, 'data-problem': item.field },
      icon(tone === 'error' ? 'warn' : 'info', { size: 18, className: 'problems__icon' }),
      h('div', { class: 'problems__text' },
        where ? h('span', { class: 'problems__where' }, where(item.step)) : null,
        h('span', { class: 'problems__msg' }, item.message)),
      fix);
  }));
}

/* =====================================================================
   Form fields
   ===================================================================== */

function labelEl(forId, text, { optional, required } = {}) {
  return h('label', { class: 'field__label', for: forId }, text,
    optional ? h('span', { class: 'field__opt' }, ' ' + S.common.optional) : null,
    required ? h('span', { class: 'field__opt' }, ' ' + S.common.needed) : null);
}

/**
 * A labelled text field (or textarea): label, hint with an example, the input, an inline
 * message and an optional character counter in code points.
 * @param {object} o see the API list at the top of this file
 * @returns {{el: HTMLElement, input: HTMLInputElement|HTMLTextAreaElement, setMessage: Function,
 *            clearMessage: Function, setValue: Function, value: string}}
 */
export function field(o = {}) {
  const id = o.id || uid('f');
  const hintId = id + '-hint';
  const msgId = id + '-msg';
  const max = Number.isInteger(o.max) && o.max > 0 ? o.max : 0;
  const attrs = {
    id,
    class: ['field__input', o.multiline ? 'field__input--area' : '', o.inputClass],
    'data-field': o.field || null,
    'aria-describedby': (o.hint ? hintId + ' ' : '') + msgId,
    autocomplete: o.autocomplete || 'off',
    autocapitalize: o.autocapitalize || null,
    spellcheck: o.spellcheck === undefined ? null : String(!!o.spellcheck),
    inputmode: o.inputmode || null,
    enterkeyhint: o.enterkeyhint || null,
    min: o.min != null ? String(o.min) : null,
    max: o.maxValue != null ? String(o.maxValue) : null,
    lang: o.lang || null,
    dir: 'auto',
    // a hard cap far above the limit, so a pasted novel cannot freeze the phone
    maxlength: max ? String(Math.max(max * 4, 200)) : (o.hardMax ? String(o.hardMax) : null),
    required: o.required ? true : null,
  };
  const input = o.multiline
    ? h('textarea', { ...attrs, rows: String(o.rows || 3) })
    : h('input', { ...attrs, type: o.type || 'text' });
  input.value = o.value == null ? '' : String(o.value);

  const msg = h('p', { class: 'field__msg', id: msgId, 'aria-live': 'polite' });
  const count = max && o.counter !== false ? h('span', { class: 'field__count', 'aria-hidden': 'true' }) : null;
  const el = h('div', { class: ['field', o.className] },
    labelEl(id, o.label, o),
    o.hint ? h('p', { class: 'field__hint', id: hintId }, o.hint) : null,
    input,
    h('div', { class: 'field__foot' }, msg, count));

  const updateCount = () => {
    if (!count) return;
    const n = codePoints(input.value);
    count.textContent = S.common.count(n, max);
    count.hidden = n < Math.ceil(max * 0.6);
    count.classList.toggle('is-over', n > max);
    if (n > max) showFieldMessage(input, S.common.tooLong(max), 'error');
    else if (msg.classList.contains('is-error') && msg.textContent === S.common.tooLong(max)) clearFieldMessage(input);
  };
  updateCount();

  input.addEventListener('input', (ev) => {
    // an error (from Fix this or a check) goes once the family edits the field; onInput may set a new one
    if (input.getAttribute('aria-invalid') === 'true' && !(max && codePoints(input.value) > max)) clearFieldMessage(input);
    updateCount();
    if (typeof o.onInput === 'function') o.onInput(input.value, ev);
  });
  // a change is reported when the field is left — often by the tap that is about to press a button
  // below it: anything onChange shows or draws waits until that tap has landed
  if (typeof o.onChange === 'function') {
    input.addEventListener('change', (ev) => {
      const value = input.value;
      // the field was given another value meanwhile (by the app, e.g. a Maps message moved into it):
      // a late change with the old value must not undo that — a new change comes when it is left again
      afterPress(() => { if (input.value === value) o.onChange(value, ev); });
    });
  }

  return {
    el,
    input,
    setMessage(text, tone = 'error') { showFieldMessage(input, text, tone); },
    clearMessage() { clearFieldMessage(input); },
    setValue(v) { input.value = v == null ? '' : String(v); updateCount(); },
    get value() { return input.value; },
  };
}

/**
 * A labelled textarea (multi-line text; Enter makes a new line).
 * @param {object} o same options as field()
 * @returns {ReturnType<typeof field>}
 */
export function textarea(o = {}) {
  return field({ ...o, multiline: true });
}

/**
 * A labelled <select>.
 * @param {{label: string, hint?: string, options: ({value: string, label: string}|[string, string])[],
 *          value?: string, field?: string, onChange?: Function, id?: string, className?: string}} o
 * @returns {{el: HTMLElement, select: HTMLSelectElement, setMessage: Function, value: string}}
 */
export function select(o = {}) {
  const id = o.id || uid('sel');
  const hintId = id + '-hint';
  const msgId = id + '-msg';
  const sel = h('select', {
    id, class: 'field__input field__select', 'data-field': o.field || null,
    'aria-describedby': (o.hint ? hintId + ' ' : '') + msgId,
  }, (o.options || []).map((opt) => {
    const [value, label] = Array.isArray(opt) ? opt : [opt.value, opt.label];
    return h('option', { value: String(value) }, String(label));
  }));
  sel.value = o.value == null ? '' : String(o.value);
  if (typeof o.onChange === 'function') sel.addEventListener('change', (ev) => o.onChange(sel.value, ev));
  const el = h('div', { class: ['field', o.className] },
    labelEl(id, o.label, o),
    o.hint ? h('p', { class: 'field__hint', id: hintId }, o.hint) : null,
    h('div', { class: 'field__selectwrap' }, sel, icon('chev', { className: 'field__selecticon' })),
    h('p', { class: 'field__msg', id: msgId, 'aria-live': 'polite' }));
  return {
    el, select: sel,
    setMessage(text, tone = 'error') { showFieldMessage(sel, text, tone); },
    get value() { return sel.value; },
  };
}

/**
 * Big choice buttons (a radio group). Native radios keep arrow-key moves and screen-reader
 * semantics; they are drawn as cards / pills.
 * @param {{legend: string, hint?: string, options: {value: string, label: string, hint?: string,
 *          picture?: Node, lang?: string, dir?: string}[], value?: string, field?: string,
 *          onChange?: Function, variant?: 'cards'|'grid'|'pills'|'list', columns?: number,
 *          name?: string, className?: string, legendHidden?: boolean}} o
 * @returns {{el: HTMLFieldSetElement, set: Function, value: string}}
 */
export function choices(o = {}) {
  const name = o.name || uid('r');
  const hintId = uid('h');
  const msgId = uid('m');
  const inputs = [];
  const items = (o.options || []).map((opt) => {
    const id = uid('c');
    const input = h('input', {
      type: 'radio', class: 'choice__input', name, id, value: String(opt.value),
      checked: String(opt.value) === String(o.value == null ? '' : o.value),
    });
    inputs.push(input);
    return h('label', { class: 'choice', for: id },
      input,
      h('span', { class: 'choice__box' },
        opt.picture ? h('span', { class: 'choice__pic' }, opt.picture) : null,
        h('span', { class: 'choice__text' },
          h('span', { class: 'choice__label', lang: opt.lang || null, dir: opt.dir || null }, opt.label),
          opt.hint ? h('span', { class: 'choice__hint' }, opt.hint) : null),
        h('span', { class: 'choice__mark', 'aria-hidden': 'true' }, icon('check', { size: 16 }))));
  });
  const el = h('fieldset', {
    class: ['group', 'group--' + (o.variant || 'cards'), o.className],
    'data-field': o.field || null,
    'aria-describedby': (o.hint ? hintId + ' ' : '') + msgId,
    style: o.columns ? { '--cols': String(o.columns) } : null,
  },
  h('legend', { class: ['group__legend', o.legendHidden ? 'sr-only' : ''] }, o.legend),
  o.hint ? h('p', { class: 'group__hint', id: hintId }, o.hint) : null,
  h('div', { class: 'choices' }, items),
  h('p', { class: 'group__msg', id: msgId, 'aria-live': 'polite' }));
  el.addEventListener('change', (ev) => {
    const t = ev.target;
    if (!t || !inputs.includes(t) || !t.checked) return;
    clearFieldMessage(el);
    if (typeof o.onChange === 'function') o.onChange(t.value, ev);
  });
  return {
    el,
    set(value) { for (const i of inputs) i.checked = i.value === String(value); },
    get value() { const c = inputs.find((i) => i.checked); return c ? c.value : null; },
  };
}

/**
 * An on/off switch (a checkbox with role=switch).
 * @param {{label: string, hint?: string, checked?: boolean, field?: string, onChange?: Function}} o
 * @returns {{el: HTMLElement, input: HTMLInputElement}}
 */
export function toggle(o = {}) {
  const id = uid('t');
  const hintId = id + '-hint';
  const input = h('input', {
    type: 'checkbox', role: 'switch', id, class: 'toggle__input', checked: !!o.checked,
    'data-field': o.field || null, 'aria-describedby': o.hint ? hintId : null,
  });
  if (typeof o.onChange === 'function') input.addEventListener('change', (ev) => o.onChange(input.checked, ev));
  const el = h('div', { class: 'toggle' },
    h('label', { class: 'toggle__row', for: id },
      h('span', { class: 'toggle__text' },
        h('span', { class: 'toggle__label' }, o.label),
        o.hint ? h('span', { class: 'toggle__hint', id: hintId }, o.hint) : null),
      input,
      h('span', { class: 'toggle__track', 'aria-hidden': 'true' }, h('span', { class: 'toggle__thumb' }))));
  return { el, input };
}

/**
 * A row of one-tap chips (buttons).
 * @param {{label?: string, items: {value: string, label: string, disabled?: boolean, icon?: Node}[],
 *          onPick?: Function, className?: string}} o
 * @returns {HTMLElement}
 */
export function chips(o = {}) {
  const el = h('div', { class: ['chips', o.className], role: 'group', 'aria-label': o.label || null },
    (o.items || []).map((it) => {
      const b = h('button', { type: 'button', class: 'chip', disabled: !!it.disabled, 'data-value': String(it.value) },
        it.icon || null, h('span', it.label));
      b.addEventListener('click', () => { if (typeof o.onPick === 'function') o.onPick(it.value, b); });
      return b;
    }));
  return el;
}

// open/closed choices the family made, by disclosure key, for this page session
const disclosureMemory = new Map();

/**
 * A button that shows or hides a panel ("Add city", "Write the parents line myself"…).
 * The content is built at once (so "Fix this" can find fields inside); the panel opens itself
 * when a 'wcm:reveal' event bubbles up from inside it.
 * With a `key` (make it unique per card, e.g. cardId + '/bride.parentsLine'), the family's own
 * open/closed choice wins over `open` when the step is drawn again (a change elsewhere on the
 * step never folds away a panel they opened). A panel opened with its button is scrolled into
 * view, so opening one near the bottom of the screen visibly does something.
 * @param {{label: string, open?: boolean, content?: Node|Node[], onToggle?: Function, className?: string,
 *          icon?: string, key?: string}} o
 * @returns {{el: HTMLElement, panel: HTMLElement, button: HTMLButtonElement, setOpen: Function, open: boolean}}
 */
export function disclosure(o = {}) {
  const key = typeof o.key === 'string' && o.key ? o.key : null;
  const startOpen = key && disclosureMemory.has(key) ? disclosureMemory.get(key) : !!o.open;
  const panelId = uid('d');
  const btn = h('button', { type: 'button', class: 'disclosure__btn', 'aria-expanded': String(startOpen), 'aria-controls': panelId },
    icon(o.icon || 'chev', { className: 'disclosure__chev' }), h('span', o.label));
  const panel = h('div', { id: panelId, class: 'disclosure__panel', hidden: !startOpen }, o.content || null);
  const el = h('div', { class: ['disclosure', startOpen ? 'is-open' : '', o.className] }, btn, panel);
  const setOpen = (v) => {
    const open = !!v;
    if (open === !panel.hidden) return;
    panel.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    el.classList.toggle('is-open', open);
    if (key) disclosureMemory.set(key, open);
    if (typeof o.onToggle === 'function') o.onToggle(open);
  };
  btn.addEventListener('click', () => {
    setOpen(panel.hidden);
    if (panel.hidden) return;
    // nearest: nothing moves when it is already in sight; otherwise as little as needed
    requestAnimationFrame(() => {
      if (!el.isConnected || panel.hidden) return;
      try { el.scrollIntoView({ block: 'nearest', behavior: 'auto' }); } catch (e) { el.scrollIntoView(false); }
    });
  });
  panel.addEventListener('wcm:reveal', () => setOpen(true));
  return { el, panel, button: btn, setOpen, get open() { return !panel.hidden; } };
}

/**
 * A button that opens the file picker.
 * @param {{label: string, accept?: string, multiple?: boolean, onFiles?: (files: File[]) => void,
 *          kind?: string, icon?: string, size?: string}} o
 * @returns {{el: HTMLElement, input: HTMLInputElement, open: Function}}
 */
export function filePicker(o = {}) {
  const input = h('input', { type: 'file', class: 'sr-only', tabindex: '-1', accept: o.accept || null, multiple: !!o.multiple, 'aria-hidden': 'true' });
  const btn = button(o.label, { kind: o.kind || 'primary', icon: o.icon || 'plus', size: o.size });
  const open = () => input.click();
  btn.addEventListener('click', open);
  input.addEventListener('change', () => {
    const files = input.files ? Array.from(input.files) : [];
    input.value = '';
    if (files.length && typeof o.onFiles === 'function') o.onFiles(files);
  });
  return { el: h('span', { class: 'filepick' }, btn, input), input, button: btn, open };
}

/**
 * A progress bar with a spoken status line.
 * @param {{label?: string}} [o]
 * @returns {{el: HTMLElement, set: (fraction: number, text?: string) => void, done: Function}}
 */
export function progress(o = {}) {
  const fill = h('span', { class: 'progress__fill' });
  const bar = h('div', {
    class: 'progress__bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0',
    'aria-label': o.label || null,
  }, fill);
  const text = h('p', { class: 'progress__text', 'aria-live': 'polite' }, o.label || '');
  const el = h('div', { class: 'progress' }, text, bar);
  return {
    el,
    set(fraction, label) {
      const pct = Math.max(0, Math.min(100, Math.round((+fraction || 0) * 100)));
      fill.style.width = pct + '%';
      bar.setAttribute('aria-valuenow', String(pct));
      if (typeof label === 'string') text.textContent = label;
    },
    done() { el.classList.add('is-done'); },
  };
}

/* =====================================================================
   Layers: sheets, dialogs, toasts, undo bar
   ===================================================================== */

let layerEl = null;
function layer() {
  if (!layerEl || !layerEl.isConnected) {
    layerEl = document.getElementById('layers') || h('div', { id: 'layers', class: 'layers' });
    if (!layerEl.isConnected) document.body.append(layerEl);
  }
  return layerEl;
}

// toasts and the Undo bar share one stack at the bottom of the screen (they never overlap)
let bottomEl = null;
function bottomStack() {
  if (!bottomEl || !bottomEl.isConnected) {
    bottomEl = h('div', { class: 'bottomstack' });
    layer().append(bottomEl);
  }
  return bottomEl;
}

let toastBox = null;
function toastRegion() {
  if (!toastBox || !toastBox.isConnected) {
    toastBox = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
    bottomStack().append(toastBox);
  }
  return toastBox;
}

const sheetStack = [];
let sheetHooks = { opened() {}, closed() {} };

/**
 * Lets the app add history entries for sheets: `opened(sheet)` runs after a sheet opens,
 * `closed(sheet)` after the user closes one (not when history closed it).
 * @param {{opened?: Function, closed?: Function}} hooks
 */
export function configureSheets(hooks = {}) {
  sheetHooks = { ...sheetHooks, ...hooks };
}

/** Number of open sheets. @returns {number} */
export function sheetDepth() {
  return sheetStack.length;
}

/** The top open sheet, or null. @returns {object|null} */
export function topSheet() {
  return sheetStack.length ? sheetStack[sheetStack.length - 1] : null;
}

/**
 * Closes the top sheet.
 * @param {{fromHistory?: boolean}} [opts] fromHistory: the history entry is already gone
 */
export function closeTopSheet(opts) {
  const s = topSheet();
  if (s) s.close(opts);
}

/**
 * Closes every open sheet (top first).
 * @param {{fromHistory?: boolean}} [opts]
 */
export function closeAllSheets(opts) {
  while (sheetStack.length) sheetStack[sheetStack.length - 1].close(opts);
}

function setInert(el, on) {
  if (!el) return;
  if (on) {
    el.setAttribute('inert', '');
    el.setAttribute('aria-hidden', 'true');
  } else {
    el.removeAttribute('inert');
    el.removeAttribute('aria-hidden');
  }
}

function updateInert() {
  const app = document.getElementById('app');
  setInert(app, sheetStack.length > 0);
  sheetStack.forEach((s, i) => setInert(s.el, i < sheetStack.length - 1));
  document.documentElement.classList.toggle('has-sheet', sheetStack.length > 0);
}

function focusables(root) {
  return Array.from(root.querySelectorAll(FOCUSABLE)).filter((e) => e.offsetParent !== null || e === document.activeElement);
}

let keysBound = false;
function bindKeys() {
  if (keysBound) return;
  keysBound = true;
  document.addEventListener('keydown', (ev) => {
    const top = topSheet();
    if (!top) return;
    if (ev.key === 'Escape' && top.dismissable) {
      ev.preventDefault();
      top.close({ reason: 'escape' });
      return;
    }
    if (ev.key === 'Tab') {
      const list = focusables(top.panel);
      if (!list.length) { ev.preventDefault(); top.panel.focus(); return; }
      const first = list[0];
      const last = list[list.length - 1];
      if (!top.panel.contains(document.activeElement)) { ev.preventDefault(); first.focus(); }
      else if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
      else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
    }
  });
  document.addEventListener('focusin', (ev) => {
    const top = topSheet();
    if (top && !top.el.contains(ev.target) && !(toastBox && toastBox.contains(ev.target)) && !(undoEl && undoEl.contains(ev.target))) {
      const list = focusables(top.panel);
      (list[0] || top.panel).focus({ preventScroll: true });
    }
  });
}

/**
 * Opens a sheet: a bottom sheet on phones, a centred dialog on wide screens ('sheet'),
 * always centred ('dialog') or full screen ('full'). The app gives each sheet its own history
 * entry (see configureSheets), so the phone's Back button closes it. Escape, the close button
 * and a tap on the backdrop close it too (unless dismissable is false); focus stays inside and
 * returns to the button that opened it.
 * @param {{title: string, body?: Node|Node[], footer?: Node|Node[], kind?: 'sheet'|'dialog'|'full',
 *          onClose?: (reason) => void, initialFocus?: Element, className?: string,
 *          closeLabel?: string, dismissable?: boolean, headExtra?: Node, id?: string}} o
 * @returns {{el: HTMLElement, panel: HTMLElement, body: HTMLElement, close: Function, closed: Promise, depth: number}}
 */
export function openSheet(o = {}) {
  bindKeys();
  const opener = document.activeElement;
  const titleId = uid('st');
  const kind = o.kind || 'sheet';
  const dismissable = o.dismissable !== false;
  const closeBtn = dismissable
    ? h('button', { type: 'button', class: 'sheet__close', 'aria-label': o.closeLabel || S.common.close }, icon('close', { size: 22 }))
    : null;
  const body = h('div', { class: 'sheet__body' }, o.body || null);
  const panel = h('div', {
    class: 'sheet__panel', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId, tabindex: '-1',
  },
  h('div', { class: 'sheet__head' }, h('h2', { class: 'sheet__title', id: titleId }, o.title || ''), o.headExtra || null, closeBtn),
  body,
  o.footer ? h('div', { class: 'sheet__foot' }, o.footer) : null);
  const backdrop = h('div', { class: 'sheet__backdrop' });
  const el = h('div', { class: ['sheet', 'sheet--' + kind, o.className], id: o.id || null, 'data-sheet': kind }, backdrop, panel);
  let resolveClosed;
  const closed = new Promise((r) => { resolveClosed = r; });
  const sheet = {
    el, panel, body, closed, dismissable, depth: sheetStack.length + 1, isClosed: false,
    close(opts = {}) {
      if (sheet.isClosed) return;
      sheet.isClosed = true;
      const i = sheetStack.indexOf(sheet);
      if (i >= 0) sheetStack.splice(i, 1);
      el.remove();
      updateInert();
      if (opener && opener.isConnected && typeof opener.focus === 'function' && !opts.noFocus) {
        try { opener.focus({ preventScroll: true }); } catch (e) { /* gone */ }
      }
      if (typeof o.onClose === 'function') {
        try { o.onClose(opts.reason); } catch (e) { setTimeout(() => { throw e; }); }
      }
      resolveClosed(opts.reason);
      if (!opts.fromHistory) sheetHooks.closed(sheet);
    },
  };
  if (closeBtn) closeBtn.addEventListener('click', () => sheet.close({ reason: 'close' }));
  if (dismissable) backdrop.addEventListener('click', () => sheet.close({ reason: 'backdrop' }));
  sheetStack.push(sheet);
  layer().append(el);
  updateInert();
  sheetHooks.opened(sheet);
  const first = o.initialFocus || panel;
  requestAnimationFrame(() => {
    if (!sheet.isClosed && !panel.contains(document.activeElement)) first.focus({ preventScroll: true });
  });
  return sheet;
}

/**
 * Asks a yes/no question in a small dialog.
 * @param {{title: string, message?: string, confirmLabel?: string, cancelLabel?: string,
 *          danger?: boolean, extra?: Node}} o
 * @returns {Promise<boolean>} true when confirmed
 */
export function confirm(o = {}) {
  return new Promise((resolve) => {
    let answer = false;
    const yes = button(o.confirmLabel || S.common.ok, { kind: o.danger ? 'danger' : 'primary' });
    const no = button(o.cancelLabel || S.common.cancel, { kind: 'secondary' });
    const sheet = openSheet({
      title: o.title || '',
      kind: 'dialog',
      className: 'sheet--confirm',
      body: [o.message ? h('p', { class: 'dialog__text' }, o.message) : null, o.extra || null],
      footer: [no, yes],
      initialFocus: no,
      onClose: () => resolve(answer),
    });
    yes.addEventListener('click', () => { answer = true; sheet.close({ reason: 'confirm' }); });
    no.addEventListener('click', () => { answer = false; sheet.close({ reason: 'cancel' }); });
  });
}

/**
 * Shows a message in a small dialog with one OK button.
 * @param {string} message
 * @param {{title?: string}} [o]
 * @returns {Promise<void>}
 */
export function alert(message, o = {}) {
  return new Promise((resolve) => {
    const ok = button(S.common.ok, { kind: 'primary' });
    const sheet = openSheet({
      title: o.title || '', kind: 'dialog', className: 'sheet--confirm',
      body: h('p', { class: 'dialog__text' }, message), footer: ok, initialFocus: ok, onClose: () => resolve(),
    });
    ok.addEventListener('click', () => sheet.close({ reason: 'ok' }));
  });
}

/**
 * A short message at the bottom of the screen.
 * @param {string} message
 * @param {{tone?: 'info'|'ok'|'warn'|'error', ms?: number}} [o]
 * @returns {{close: Function}}
 */
export function toast(message, { tone = 'info', ms = 4200 } = {}) {
  const box = toastRegion();
  const el = h('div', { class: ['toast', 'toast--' + tone] }, h('span', { class: 'toast__text' }, message));
  box.append(el);
  while (box.children.length > 3) box.firstElementChild.remove();
  let t = 0;
  const close = () => {
    clearTimeout(t);
    el.classList.add('is-leaving');
    setTimeout(() => el.remove(), 220);
  };
  t = setTimeout(close, Math.max(1500, ms));
  el.addEventListener('click', close);
  return { close };
}

/**
 * Removes every toast at once. The app calls it when the screen changes (another step, another
 * card, "My cards"), so a note never outlives the screen it was about. The Undo bar stays.
 */
export function clearToasts() {
  if (toastBox) toastBox.replaceChildren();
}

let announcer = null;
/**
 * Says something to screen-reader users without showing it.
 * @param {string} text
 */
export function announce(text) {
  if (!announcer || !announcer.isConnected) {
    announcer = h('div', { class: 'sr-only', 'aria-live': 'polite', role: 'status' });
    layer().append(announcer);
  }
  announcer.textContent = '';
  setTimeout(() => { announcer.textContent = String(text || ''); }, 60);
}

let undoEl = null;
// the removals the bar is showing: {entries: [{message, kind, many, onUndo, onCommit, done}], timer, bar, text, label}
let undoGroup = null;

function runSafely(fn) {
  if (typeof fn !== 'function') return;
  try { fn(); } catch (e) { setTimeout(() => { throw e; }); }
}

function liveEntries() {
  return undoGroup ? undoGroup.entries.filter((e) => !e.done) : [];
}

// one removal: its own message; several of one kind: that kind's "N … removed"; mixed: "N things removed"
function undoText(list) {
  if (list.length === 1) return list[0].message;
  const last = list[list.length - 1];
  const sameKind = !!last.kind && list.every((e) => e.kind === last.kind);
  return sameKind && last.many ? String(last.many(list.length)) : S.common.removedMany(list.length);
}

function paintUndo() {
  const list = liveEntries();
  if (!undoGroup) return;
  if (!list.length) {
    clearTimeout(undoGroup.timer);
    if (undoGroup.bar.isConnected) undoGroup.bar.remove();
    if (undoEl) undoEl.classList.remove('is-on');
    undoGroup = null;
    return;
  }
  undoGroup.text.textContent = undoText(list);
  undoGroup.label.textContent = list.length > 1 ? S.common.undoAll : S.common.undo;
}

// "Undo (all)": newest first, so every removal goes back where it was
function undoAllEntries() {
  for (const entry of liveEntries().reverse()) {
    entry.done = true;
    runSafely(entry.onUndo);
  }
  paintUndo();
}

// the bar closes (time is up, or it was dismissed): oldest first
function commitAllEntries() {
  for (const entry of liveEntries()) {
    entry.done = true;
    runSafely(entry.onCommit);
  }
  paintUndo();
}

function makeUndoGroup() {
  if (!undoEl || !undoEl.isConnected) {
    undoEl = h('div', { class: 'undo', role: 'status', 'aria-live': 'polite' });
    bottomStack().append(undoEl);
  }
  const undoBtn = button(S.common.undo, { kind: 'quiet', icon: 'undo', attrs: { class: 'undo__btn' } });
  const closeBtn = h('button', { type: 'button', class: 'undo__close', 'aria-label': S.common.dismiss }, icon('close', { size: 18 }));
  const text = h('span', { class: 'undo__text' });
  const bar = h('div', { class: 'undo__bar' }, text, undoBtn, closeBtn);
  undoBtn.addEventListener('click', undoAllEntries);
  closeBtn.addEventListener('click', commitAllEntries);
  undoEl.replaceChildren(bar);
  undoEl.classList.add('is-on');
  return { entries: [], timer: 0, bar, text, label: undoBtn.querySelector('.btn__label') };
}

/**
 * The "Undo" bar after a removal (~8 s). A removal is committed (onCommit) only when the bar
 * closes by itself or is dismissed; "Undo" calls onUndo instead. Removals made while the bar is
 * showing join it — a shaky double tap or two quick removals never lose the first one's Undo:
 * the bar then says how many ("2 functions removed." via `many(n)` when every removal has the same
 * `kind`), "Undo all" brings them back newest first, and the bar stays ~8 s after the newest one.
 * Nothing is committed if the page is closed while the bar is showing (nothing is lost).
 * @param {{message: string, onUndo?: Function, onCommit?: Function, ms?: number, kind?: string,
 *          many?: (n: number) => string}} o
 * @returns {{commit: Function, undo: Function}} this removal only (the bar updates or closes)
 */
export function undoBar({ message, onUndo, onCommit, ms = 8000, kind = '', many } = {}) {
  if (!undoGroup) undoGroup = makeUndoGroup();
  const entry = {
    message: String(message || ''), kind: typeof kind === 'string' ? kind : '', many: typeof many === 'function' ? many : null,
    onUndo, onCommit, done: false,
  };
  undoGroup.entries.push(entry);
  clearTimeout(undoGroup.timer);
  undoGroup.timer = setTimeout(commitAllEntries, Math.max(2000, +ms || 0));
  paintUndo();
  const finish = (fn) => {
    if (entry.done) return;
    entry.done = true;
    runSafely(fn);
    paintUndo();
  };
  return {
    commit() { finish(onCommit); },
    undo() { finish(onUndo); },
  };
}
