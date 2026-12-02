/* Wedding Card Maker — step 3, the functions (UI-1, SPEC §10.4).
   The list is shown in card order (sortedEvents). Quick-add chips insert a function at its usual
   place (insertEventPreset). Each function: name, picture (shown in its header; "Change the
   picture" opens the pictures + words), date with the wedding day beside it, time with one-tap
   chips, "Where?" (nothing chosen at first; "Another place" shows a place and a map link), a short
   note. The linked Wedding shows "Same as the wedding details · Change" (unlinkWedding).
   "Move up" / "Move down" work only within the same day. Remove shows an Undo bar (a shaky double
   tap removes one function; quick removals share one bar with "Undo all").
   The header of each function shows its own date ("Date not fixed yet" when it has none — the card
   then says "Date & time to be announced"); the day an undated function is listed under is used
   only for sorting and moving.
   A date is saved as it is typed or picked, but the list is sorted again only when the date field
   is left (typing a date with the keyboard is never interrupted).
   Fields (data-field): events (the list), events.<i>.name|icon|date|time|where|venue|mapUrl|note,
   where <i> is the index in state.events. */

import { h, cleanText } from '../util.js';
import {
  sortedEvents, insertEventPreset, unlinkWedding, EVENT_PRESETS, ICONS, LIMITS, formatTime,
  mapLinkFrom, isMapUrl,
} from '../state.js';
import { S } from '../strings.js';

/** Step id (SPEC §4.2). */
export const id = 'events';
/** Name in the step list. */
export const title = S.steps.events;
/** Heading above the form. */
export const heading = S.events.heading;
/** One line under the heading. */
export const intro = S.events.intro;

const CHIP_ORDER = ['engagement', 'haldi', 'mehndi', 'sangeet', 'reception', 'other'];

// '<card id>/<function id>' → words typed in a function's map-link field that hold no link
const mapDrafts = new Map();

/**
 * 'Wed 9 Dec' for '2026-12-09' ('' when not a date).
 * @param {string} iso
 * @returns {string}
 */
export function shortDate(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
  if (!m) return '';
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1) return '';
  return S.time.weekdaysShort[d.getUTCDay()] + ' ' + d.getUTCDate() + ' ' + S.time.monthsShort[d.getUTCMonth()];
}

// the day each function is listed under: its own date, the wedding date when linked, else the
// day of the function before it in the list (the same carry rule as sortedEvents) — for sorting
// and for "move within the same day" only, never shown as the function's date
function dayKeys(s) {
  const keys = new Map();
  let carry = '';
  for (const ev of s.events) {
    const d = ownDate(s, ev);
    if (d) carry = d;
    keys.set(ev, d || carry);
  }
  return keys;
}

// the function's own date: the wedding date when it is linked to the wedding details
function ownDate(s, ev) {
  return ev.linked ? cleanText(s.wedding.date) : cleanText(ev.date);
}

function venueLine(s) {
  return [cleanText(s.venue.name), cleanText(s.venue.address)].filter(Boolean).join(', ');
}

function nameOf(ev) {
  return cleanText(ev.name) || S.events.newName;
}

/**
 * Renders the step.
 * @param {object} ctx step context (see app.js)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  const s = ctx.state;
  const sorted = sortedEvents(s);
  const keys = dayKeys(s);
  return h('div', { class: 'step step--events' },
    addSection(ctx),
    sorted.length > 1 ? h('p', { class: 'step__note' }, ctx.ui.icon('info', { size: 18 }), h('span', S.events.sameDay)) : null,
    h('div', { class: 'eventlist', 'data-field': 'events' },
      sorted.length
        ? sorted.map((ev, pos) => eventCard(ctx, ev, pos, sorted, keys))
        : ctx.ui.note(S.events.empty, { tone: 'info' })));
}

function addSection(ctx) {
  const { ui, state } = ctx;
  const full = state.events.length >= LIMITS.events;
  const hasWedding = state.events.some((e) => e.linked || e.icon === 'wedding');
  const ids = hasWedding ? CHIP_ORDER : ['wedding', ...CHIP_ORDER];
  const chipRow = ui.chips({
    label: S.events.addTitle,
    className: 'chips--add',
    items: ids.filter((x) => Object.hasOwn(EVENT_PRESETS, x)).map((x) => ({
      value: x, label: S.events.presets[x] || EVENT_PRESETS[x].name, disabled: full, icon: ui.icon('plus', { size: 16 }),
    })),
    onPick: (preset) => add(ctx, preset),
  });
  return ui.section({
    title: S.events.addTitle,
    className: 'card--add',
    children: [chipRow, full ? ui.note(S.events.full, { tone: 'info' }) : null],
  });
}

function add(ctx, preset) {
  let added = null;
  ctx.update((s) => {
    added = insertEventPreset(s, preset);
    return !!added;
  });
  if (!added) return;
  ctx.ui.announce(S.events.added(nameOf(added)));
  const i = ctx.state.events.indexOf(added);
  const target = document.querySelector('[data-field="events.' + i + (cleanText(added.name) ? '.date' : '.name') + '"]');
  const box = document.querySelector('[data-event="' + added.id + '"]');
  // the page keeps room for the sticky header (scroll-padding in app.css), so the new function's
  // title is not hidden under it
  if (box) box.scrollIntoView({ block: 'start', behavior: 'auto' });
  if (target) target.focus({ preventScroll: true });
}

function eventCard(ctx, ev, pos, sorted, keys) {
  const { ui, state } = ctx;
  const i = state.events.indexOf(ev);
  const f = 'events.' + i + '.';
  const key = keys.get(ev);
  const canUp = pos > 0 && keys.get(sorted[pos - 1]) === key;
  const canDown = pos < sorted.length - 1 && keys.get(sorted[pos + 1]) === key;

  const titleEl = h('h2', { class: 'event__title', id: 'ev-' + ev.id + '-title' }, nameOf(ev));
  const iconBox = h('span', { class: 'event__pic', 'aria-hidden': 'true' }, ui.eventIcon(ev.icon, { size: 30 }));
  const whenEl = h('p', { class: 'event__when' });
  const showWhen = () => { whenEl.textContent = whenText(ev, ctx.state); };
  showWhen();
  const tools = h('div', { class: 'event__tools' },
    canUp ? toolButton(ctx, 'arrowUp', S.events.moveUp(nameOf(ev)), 'ev-' + ev.id + '-up', () => move(ctx, ev, -1), S.common.moveUp) : null,
    canDown ? toolButton(ctx, 'arrowDown', S.events.moveDown(nameOf(ev)), 'ev-' + ev.id + '-down', () => move(ctx, ev, 1), S.common.moveDown) : null,
    toolButton(ctx, 'trash', S.events.remove(nameOf(ev)), 'ev-' + ev.id + '-remove', () => remove(ctx, ev), S.common.remove));

  const name = ui.field({
    label: S.events.name, hint: S.events.nameHint, value: ev.name, field: f + 'name', max: LIMITS.eventName,
    autocapitalize: 'words',
    onInput: (v) => {
      ctx.update(() => { ev.name = v; }, { render: false });
      titleEl.textContent = nameOf(ev);
    },
  });
  // the picture is in the header already (chosen by the quick-add button): the 8 pictures open
  // only on "Change the picture" — they stay in the page, so "Fix this" can still reach them
  const pictures = ui.choices({
    legend: S.events.icon, field: f + 'icon', value: ev.icon, variant: 'icons', name: 'icon-' + ev.id,
    options: ICONS.map((x) => ({ value: x, label: S.events.icons[x] || x, picture: ui.eventIcon(x, { size: 28 }) })),
    onChange: (v) => ctx.update(() => {
      if (ev.icon === v) return false;
      ev.icon = v;
      return true;
    }, { render: false }),
  });
  pictures.el.addEventListener('change', () => iconBox.replaceChildren(ui.eventIcon(ev.icon, { size: 30 })));
  const pictureBox = ui.disclosure({
    label: S.events.changePicture, content: pictures.el, icon: 'edit', className: 'disclosure--picture',
    key: ctx.cardId + '/events/' + ev.id + '/icon',
  });

  const note = ui.field({
    label: S.events.note, hint: S.events.noteHint, value: ev.note, field: f + 'note', max: LIMITS.eventNote,
    onInput: (v) => ctx.update(() => { ev.note = v; }, { render: false }),
  });

  return h('section', { class: ['card', 'event', ev.linked ? 'event--linked' : ''], 'data-event': ev.id, 'aria-labelledby': 'ev-' + ev.id + '-title' },
    h('div', { class: 'event__head' }, iconBox, h('div', { class: 'event__heading' }, titleEl, whenEl), tools),
    name.el,
    pictureBox.el,
    ev.linked ? linkedBox(ctx, ev) : whenWhere(ctx, ev, f, showWhen),
    note.el);
}

// the header line: the function's own date (never the day it is listed under) and its time
function whenText(ev, s) {
  const t = ev.linked ? (cleanText(s.wedding.timeText) || formatTime(cleanText(s.wedding.time))) : cleanText(ev.time);
  const own = ownDate(s, ev);
  const day = own ? shortDate(own) : S.events.noDate;
  return [day, t].filter(Boolean).join(' · ');
}

function toolButton(ctx, iconName, label, domId, onClick, text) {
  const b = h('button', { type: 'button', class: ['btn', 'btn--quiet', 'btn--icon', text ? 'btn--withtext' : ''], id: domId, 'aria-label': label },
    ctx.ui.icon(iconName), text ? h('span', { class: 'btn__label' }, text) : null);
  b.addEventListener('click', onClick);
  return b;
}

function linkedBox(ctx, ev) {
  const { ui, state } = ctx;
  const w = state.wedding;
  const parts = [shortDate(cleanText(w.date)), cleanText(w.timeText) || formatTime(cleanText(w.time)), venueLine(state)].filter(Boolean);
  const change = ui.button(S.events.change, { kind: 'secondary', size: 'small', icon: 'edit', attrs: { id: 'ev-' + ev.id + '-unlink' } });
  change.addEventListener('click', () => ctx.update((s) => !!unlinkWedding(s)));
  return h('div', { class: 'linked' },
    h('div', { class: 'linked__text' },
      h('p', { class: 'linked__title' }, ui.icon('check', { size: 18 }), S.events.linked),
      h('p', { class: 'linked__summary' }, parts.length ? parts.join(' · ') : S.events.linkedHint)),
    change);
}

function whenWhere(ctx, ev, f, showWhen) {
  const { ui, state } = ctx;
  const weddingDay = shortDate(cleanText(state.wedding.date));
  let dateChanged = false;
  const date = ui.field({
    label: S.events.date, hint: S.events.dateHint, type: 'date', value: ev.date, field: f + 'date',
    min: '2020-01-01', maxValue: '2100-12-31', optional: true, inputClass: 'field__input--date',
    // saved as it is typed or picked, without drawing the step again: re-drawing while the date is
    // typed with the keyboard would move the cursor back to the first part of the date
    onInput: (v) => {
      ctx.update(() => { ev.date = v; }, { render: false });
      dateChanged = true;
      showWhen();
    },
  });
  // the list is sorted again (and the move buttons follow) once the date field is left — after
  // the tap that left it has landed
  date.input.addEventListener('blur', () => {
    if (!dateChanged) return;
    dateChanged = false;
    ui.afterPress(() => ctx.rerender());
  });
  if (weddingDay) date.el.insertBefore(h('p', { class: 'shownas shownas--aside' }, S.events.weddingIs(weddingDay)), date.el.querySelector('.field__foot'));

  const time = ui.field({
    label: S.events.time, hint: S.events.timeHint, value: ev.time, field: f + 'time', max: LIMITS.eventTime, optional: true,
    onInput: (v) => {
      ctx.update(() => { ev.time = v; }, { render: false });
      showWhen();
    },
  });
  // one tap fills the time; the focus stays on the chip (in the text field it would open the
  // phone's keyboard over half the screen)
  const timeChips = ui.chips({
    label: S.events.time,
    items: S.events.timeChips.map((x) => ({ value: x, label: x })),
    onPick: (value) => {
      time.setValue(value);
      ctx.update(() => { ev.time = value; }, { render: false });
      showWhen();
      ui.announce(S.events.timeChosen(value));
    },
  });

  const where = ui.choices({
    legend: S.events.where, field: f + 'where', value: ev.where, variant: 'pills', name: 'where-' + ev.id,
    options: [
      { value: 'venue', label: S.events.whereVenue },
      { value: 'home', label: S.events.whereHome },
      { value: 'other', label: S.events.whereOther },
    ],
    onChange: (v) => ctx.update(() => {
      if (ev.where === v) return false;
      ev.where = v;
      return true;
    }),
  });

  let place = null;
  if (ev.where === 'other') place = otherPlace(ctx, ev, f);
  else if (ev.where === 'home') place = h('p', { class: 'shownas' }, S.events.whereHomeNote);
  else if (ev.where === 'venue') {
    const line = venueLine(state);
    place = h('p', { class: 'shownas' }, line ? S.events.whereVenueNote(line) : S.events.whereVenueEmpty);
  }

  const relink = !state.events.some((e) => e.linked) && ev.icon === 'wedding'
    ? ui.button(S.events.relink, { kind: 'quiet', size: 'small', icon: 'undo', attrs: { id: 'ev-' + ev.id + '-relink' } })
    : null;
  if (relink) {
    relink.addEventListener('click', () => ctx.update((s) => {
      if (s.events.some((e) => e.linked)) return false;
      ev.linked = true;
      ev.where = 'venue';
      return true;
    }));
  }

  return h('div', { class: 'event__when-where' }, date.el, time.el, timeChips, where.el, place, relink);
}

function otherPlace(ctx, ev, f) {
  const { ui } = ctx;
  const draftKey = ctx.cardId + '/' + ev.id;
  const venue = ui.field({
    label: S.events.place, hint: S.events.placeHint, value: ev.venue, field: f + 'venue', max: LIMITS.eventVenue,
    autocapitalize: 'words',
    onInput: (v) => {
      // a Maps share message typed in by a keyboard's clipboard suggestion (no paste event)
      const found = cleanText(ev.venue) ? null : mapLinkFrom(String(v || ''));
      if (found && found.url && isMapUrl(found.url)) {
        venue.setValue('');
        map.setValue(v);
        onMap(v, true);
        return;
      }
      ctx.update(() => { ev.venue = v; }, { render: false });
    },
  });
  const map = ui.textarea({
    label: S.events.map, hint: S.wedding.mapHint, value: mapDrafts.has(draftKey) ? mapDrafts.get(draftKey) : ev.mapUrl,
    field: f + 'mapUrl', rows: 2,
    autocapitalize: 'none', spellcheck: false, inputClass: 'field__input--url', hardMax: 4000,
    onInput: (text, e) => onMap(text, e && e.inputType === 'insertFromPaste'),
    onChange: (text) => onMap(text, true),
  });
  function onMap(text, final) {
    const raw = String(text || '');
    if (!cleanText(raw, true)) {
      mapDrafts.delete(draftKey);
      ctx.update(() => { ev.mapUrl = ''; }, { render: false });
      map.clearMessage();
      return;
    }
    const { url, rest } = mapLinkFrom(raw);
    // words with no link in them stay in the field (not on the card) until they are replaced
    if (url) mapDrafts.delete(draftKey);
    else mapDrafts.set(draftKey, raw);
    ctx.update(() => { ev.mapUrl = url; }, { render: false });
    if (url && rest) {
      map.setValue(url);
      if (!cleanText(ev.venue)) {
        const line = rest.split('\n').map((l) => cleanText(l)).filter(Boolean).join(', ');
        if (line) {
          venue.setValue(line.slice(0, LIMITS.eventVenue));
          ctx.update(() => { ev.venue = venue.input.value; }, { render: false });
        }
      }
    }
    if (url && isMapUrl(url)) map.setMessage(S.wedding.mapOk, 'ok');
    else if (url && (final || rest)) map.setMessage(S.wedding.mapNotMap, 'error');
    else if (!url && final) map.setMessage(S.wedding.mapNoLink, 'warn');
    else map.clearMessage();
  }
  // a Maps share message pasted into "Place": the link goes to the map link, the words to the place
  venue.input.addEventListener('paste', (e) => {
    const text = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    const found = text ? mapLinkFrom(text) : null;
    if (!found || !found.url || !isMapUrl(found.url)) return;
    e.preventDefault();
    map.setValue(text);
    onMap(text, true);
  });
  if (mapDrafts.has(draftKey)) map.setMessage(S.wedding.mapNoLink, 'warn');
  else if (cleanText(ev.mapUrl)) {
    if (isMapUrl(ev.mapUrl)) map.setMessage(S.wedding.mapOk, 'ok');
    else map.setMessage(S.wedding.mapNotMap, 'error');
  }
  return h('div', { class: 'event__place' }, venue.el, map.el);
}

function move(ctx, ev, dir) {
  ctx.update((s) => {
    const sorted = sortedEvents(s);
    const keys = dayKeys(s);
    const pos = sorted.indexOf(ev);
    const other = sorted[pos + dir];
    if (pos < 0 || !other || keys.get(other) !== keys.get(ev)) return false;
    const list = s.events;
    list.splice(list.indexOf(ev), 1);
    const at = list.indexOf(other);
    list.splice(dir < 0 ? at : at + 1, 0, ev);
    return true;
  });
  // keep the focus on a move button of the same function (it may be gone at the end of its day)
  const same = document.getElementById('ev-' + ev.id + (dir < 0 ? '-up' : '-down'))
    || document.getElementById('ev-' + ev.id + (dir < 0 ? '-down' : '-up'))
    || document.getElementById('ev-' + ev.id + '-remove');
  if (same) same.focus({ preventScroll: false });
}

function remove(ctx, ev) {
  // a shaky double tap: the list moves up at once, and the next function's Remove is under the finger
  if (!ctx.ui.quietTap('remove')) return;
  const at = ctx.state.events.indexOf(ev);
  if (at < 0) return;
  const label = nameOf(ev);
  const cardId = ctx.cardId;
  ctx.update((s) => { s.events.splice(s.events.indexOf(ev), 1); });
  ctx.ui.undoBar({
    message: S.events.removed(label),
    kind: 'event',
    many: S.events.removedMany,
    onUndo: () => {
      const open = ctx.app.card;
      if (!open || open.id !== cardId) return;           // another card is open now: nothing to undo here
      ctx.app.update((s) => {
        if (s.events.includes(ev)) return false;
        if (s.events.length >= LIMITS.events) {
          ctx.ui.toast(S.events.full, { tone: 'warn' });
          return false;
        }
        if (ev.linked && s.events.some((e) => e.linked)) {
          // a new Wedding was linked meanwhile: bring this one back with its own copy of the details
          ev.linked = false;
          ev.date = cleanText(s.wedding.date);
          ev.time = cleanText(s.wedding.timeText) || formatTime(cleanText(s.wedding.time));
          ev.where = 'venue';
        }
        s.events.splice(Math.min(at, s.events.length), 0, ev);
        return true;
      });
    },
    onCommit: () => {},
  });
}
