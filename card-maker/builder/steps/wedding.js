/* Wedding Card Maker — step 2, the wedding (UI-1, SPEC §10.3).
   Date (with the date in words and gentle warnings), one Time field with "Shown on the card as"
   and its wording, venue name and address, a map link that accepts a whole pasted Maps message
   (SPEC §5.7), city, "Wedding outside India?" (time zone) and the WhatsApp number for replies
   with its country code (SPEC §5.6), "Test this number" and the visibility note.
   Fields (data-field): wedding.date|time|timeText|city|timeZone, venue.name|address|mapUrl,
   rsvp.code|whatsapp.
   What the family typed but the card cannot use yet (a WhatsApp number with a digit missing,
   words in the map-link field) is kept as a draft for this page session: it stays in the field
   with its message when the step is drawn again, and leaving the step with a wrong number says so.
   A Maps share message pasted into the venue name or address goes to the map link instead. */

import { h, cleanText, clampText } from '../util.js';
import {
  formatDateLong, formatTime, daysFromToday, mapLinkFrom, isMapUrl, mapSearchUrl, normalizePhone,
  TIME_ZONES, PHONE_CODES, LIMITS,
} from '../state.js';
import { S } from '../strings.js';

// card id → {rsvp?: string, map?: string}: typed text that is not on the card (yet)
const drafts = new Map();
function draftOf(cardId) {
  if (!drafts.has(cardId)) drafts.set(cardId, {});
  return drafts.get(cardId);
}

// the text of a paste that holds a map link (a Maps share message), or '' for any other paste
function pastedMapText(ev) {
  const text = ev && ev.clipboardData ? ev.clipboardData.getData('text/plain') : '';
  if (!text) return '';
  const { url } = mapLinkFrom(text);
  return url && isMapUrl(url) ? text : '';
}

// keeps keyboard focus on a rebuilt row of chips (the chip with the same value, else the first)
function refocusChip(row, value) {
  if (value === null) return;
  const chip = Array.from(row.querySelectorAll('.chip, .btn')).find((b) => (b.getAttribute('data-value') || '') === value)
    || row.querySelector('.chip');
  if (chip) chip.focus({ preventScroll: true });
}

/** Step id (SPEC §4.2). */
export const id = 'wedding';
/** Name in the step list. */
export const title = S.steps.wedding;
/** Heading above the form. */
export const heading = S.wedding.heading;
/** One line under the heading. */
export const intro = S.wedding.intro;

const pad2 = (n) => (n < 10 ? '0' : '') + n;

function todayIso() {
  const d = new Date();
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

// 'YYYY-MM-DD' + n months (day clamped to the month's length)
function addMonths(iso, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return '';
  const total = +m[1] * 12 + (+m[2] - 1) + n;
  const y = Math.floor(total / 12);
  const mo = (total % 12) + 1;
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return y + '-' + pad2(mo) + '-' + pad2(Math.min(+m[3], days));
}

/**
 * "8 PM onwards" from '20:00', "7:30 PM onwards" from '19:30'.
 * @param {string} time 'HH:MM'
 * @returns {string}
 */
export function onwardsText(time) {
  const t = formatTime(time);
  return t ? S.wedding.onwards(t.replace(':00 ', ' ')) : S.wedding.onwards('8 PM');
}

/**
 * A stored international number shown for typing: national part when it starts with `code`
 * ("98765 43210"), else "+<digits>".
 * @param {string} digits
 * @param {string} code
 * @returns {string}
 */
export function phoneForInput(digits, code) {
  const d = String(digits || '').replace(/[^0-9]/g, '');
  if (!d) return '';
  if (code && d.startsWith(code) && d.length > code.length + 5) {
    const n = d.slice(code.length);
    const cut = Math.ceil(n.length / 2);
    return n.slice(0, cut) + ' ' + n.slice(cut);
  }
  return '+' + d;
}

function prettyPhone(digits, code) {
  const d = String(digits || '');
  if (code && d.startsWith(code)) return '+' + code + ' ' + phoneForInput(d, code);
  return '+' + d;
}

/**
 * Renders the step.
 * @param {object} ctx step context (see app.js)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  return h('div', { class: 'step step--wedding' },
    whenSection(ctx),
    venueSection(ctx),
    rsvpSection(ctx));
}

/* ---------------------------------------------------------------- date and time */

function whenSection(ctx) {
  const { ui, state } = ctx;
  const w = state.wedding;

  const date = ui.field({
    label: S.wedding.date, hint: S.wedding.dateHint, type: 'date', value: w.date, field: 'wedding.date',
    min: '2020-01-01', maxValue: '2100-12-31', inputClass: 'field__input--date',
    onInput: (v) => {
      ctx.update((s) => { s.wedding.date = v; }, { render: false });
      showDate();
    },
  });
  const inWords = h('p', { class: 'shownas shownas--date', 'aria-live': 'polite' });
  date.el.insertBefore(inWords, date.el.querySelector('.field__foot'));
  const showDate = () => {
    const d = cleanText(ctx.state.wedding.date);
    const long = formatDateLong(d);
    if (!long) {
      inWords.textContent = '';
      inWords.hidden = true;
      if (date.el.querySelector('.field__msg.is-warn')) date.clearMessage();
      return;
    }
    const n = daysFromToday(d);
    const rel = n === 0 ? S.wedding.today : n === 1 ? S.wedding.tomorrow : n > 1 ? S.wedding.inDays(n)
      : n === -1 ? S.wedding.yesterday : S.wedding.daysAgo(-n);
    inWords.textContent = S.wedding.dateWords(long, rel);
    inWords.hidden = false;
    if (n < 0) date.setMessage(S.wedding.datePast, 'warn');
    else if (d > addMonths(todayIso(), 18)) date.setMessage(S.wedding.dateFar, 'warn');
    else if (date.el.querySelector('.field__msg.is-warn')) date.clearMessage();
  };
  showDate();

  const time = ui.field({
    label: S.wedding.time, hint: S.wedding.timeHint, type: 'time', value: w.time, field: 'wedding.time',
    optional: true, inputClass: 'field__input--time',
    onInput: (v) => {
      ctx.update((s) => { s.wedding.time = v; }, { render: false });
      showTime();
    },
  });
  const shown = h('p', { class: 'shownas', 'aria-live': 'polite' });
  const midnight = ui.note(S.wedding.midnight, { tone: 'warn' });

  const timeText = ui.field({
    label: S.wedding.timeText, hint: S.wedding.timeTextHint, value: w.timeText, field: 'wedding.timeText',
    max: LIMITS.timeText, optional: true,
    onInput: (v) => {
      ctx.update((s) => { s.wedding.timeText = v; }, { render: false });
      showTime();
    },
  });
  // a one-tap suggestion fills the field but leaves the focus where it is: moving it into the text
  // field would open the phone's keyboard over half the screen
  const setWording = (text) => {
    timeText.setValue(text);
    ctx.update((s) => { s.wedding.timeText = text; }, { render: false });
    showTime();
    const words = text || formatTime(cleanText(ctx.state.wedding.time));
    ui.announce(words ? S.wedding.shownAs(words) : S.wedding.noTime);
  };
  const suggest = h('div', { class: 'suggest' });
  const fillSuggestions = () => {
    const t = cleanText(ctx.state.wedding.time);
    const active = document.activeElement;
    const focused = active && suggest.contains(active) ? (active.getAttribute('data-value') || '') : null;
    suggest.replaceChildren(ui.chips({
      label: S.wedding.timeText,
      items: [onwardsText(t), S.wedding.evening, S.wedding.night].map((x) => ({ value: x, label: x })),
      onPick: (value) => setWording(value),
    }));
    if (cleanText(ctx.state.wedding.timeText)) {
      const clock = ui.button(S.wedding.useClock, { kind: 'quiet', size: 'small', icon: 'undo' });
      clock.addEventListener('click', () => setWording(''));
      suggest.append(clock);
    }
    refocusChip(suggest, focused);
  };
  const wording = ui.disclosure({
    label: S.wedding.changeWording, open: !!cleanText(w.timeText), icon: 'edit', className: 'disclosure--inline',
    content: [timeText.el, suggest], key: ctx.cardId + '/wedding.timeText',
  });
  const showTime = () => {
    const s = ctx.state.wedding;
    const words = cleanText(s.timeText) || formatTime(cleanText(s.time));
    shown.textContent = words ? S.wedding.shownAs(words) : S.wedding.noTime;
    const hh = /^([0-9]{2}):/.exec(cleanText(s.time));
    midnight.hidden = !(hh && +hh[1] < 5);
    fillSuggestions();
  };
  showTime();

  const city = ui.field({
    label: S.wedding.city, hint: S.wedding.cityHint, value: w.city, field: 'wedding.city', max: LIMITS.city,
    optional: true, autocapitalize: 'words',
    onInput: (v) => ctx.update((s) => { s.wedding.city = v; }, { render: false }),
  });
  const cityBox = ui.disclosure({ label: S.wedding.cityToggle, open: !!cleanText(w.city), content: city.el, icon: 'plus', key: ctx.cardId + '/wedding.city' });

  const zone = ui.select({
    label: S.wedding.zone, hint: S.wedding.zoneHint, field: 'wedding.timeZone', value: w.timeZone,
    options: TIME_ZONES.map((z) => ({ value: z[0], label: z[2] })),
    onChange: (value) => ctx.update((s) => {
      const before = TIME_ZONES.find((z) => z[0] === s.wedding.timeZone);
      const after = TIME_ZONES.find((z) => z[0] === value);
      if (!after || s.wedding.timeZone === value) return false;
      s.wedding.timeZone = value;
      // the country code for replies follows the place until a number is typed (even one that is
      // not right yet: its country code must not change under it)
      const typed = s.rsvp.whatsapp || cleanText(draftOf(ctx.cardId).rsvp || '');
      if (before && s.rsvp.code === before[3] && !typed) s.rsvp.code = after[3];
      return true;
    }),
  });
  const zoneBox = ui.disclosure({
    label: S.wedding.zoneToggle, open: w.timeZone !== TIME_ZONES[0][0], content: zone.el, icon: 'map', key: ctx.cardId + '/wedding.timeZone',
  });

  return ui.section({
    title: S.wedding.whenTitle,
    className: 'card--when',
    children: [date.el, time.el, h('div', { class: 'timeline-words' }, shown, wording.el), midnight, cityBox.el, zoneBox.el],
  });
}

/* ---------------------------------------------------------------- venue and map link */

function venueSection(ctx) {
  const { ui, state } = ctx;
  const v = state.venue;
  const draft = draftOf(ctx.cardId);
  const name = ui.field({
    label: S.wedding.venueName, hint: S.wedding.venueNameHint, value: v.name, field: 'venue.name',
    max: LIMITS.venueName, autocapitalize: 'words',
    onInput: (x) => {
      if (arrivedMapText(name, 'name', x)) return;
      ctx.update((s) => { s.venue.name = x; }, { render: false });
      showCheck();
    },
  });
  const address = ui.field({
    label: S.wedding.address, hint: S.wedding.addressHint, value: v.address, field: 'venue.address',
    max: LIMITS.venueAddress, autocapitalize: 'words',
    onInput: (x) => {
      if (arrivedMapText(address, 'address', x)) return;
      ctx.update((s) => { s.venue.address = x; }, { render: false });
      showCheck();
    },
  });
  const offer = h('div', { class: 'offer', hidden: true, role: 'group' });
  const map = ui.textarea({
    label: S.wedding.map, hint: S.wedding.mapHint, value: typeof draft.map === 'string' ? draft.map : v.mapUrl,
    field: 'venue.mapUrl', rows: 2,
    autocapitalize: 'none', spellcheck: false, inputClass: 'field__input--url', hardMax: 4000,
    onInput: (text, ev) => onMap(text, ev && ev.inputType === 'insertFromPaste'),
    onChange: (text) => onMap(text, true),
  });
  const check = ui.linkButton(S.wedding.checkMap, '#', { kind: 'quiet', icon: 'map', attrs: { 'data-action': 'check-map' } });

  // the whole Maps share message pasted into the venue name or address (the first box people see):
  // it goes where it belongs — the link into "Map link", the words offered for the empty boxes
  function moveToMap(box, text) {
    map.setValue(text);
    onMap(text, true);
    box.setMessage(S.wedding.mapMoved, 'info');
    const clearNote = () => { box.clearMessage(); box.input.removeEventListener('input', clearNote); };
    setTimeout(() => box.input.addEventListener('input', clearNote), 0);
    requestAnimationFrame(() => {
      const target = offer.hidden ? map.el : offer;
      try { target.scrollIntoView({ block: 'nearest' }); } catch (e) { /* old browser */ }
    });
  }
  for (const box of [name, address]) {
    box.input.addEventListener('paste', (ev) => {
      const text = pastedMapText(ev);
      if (!text) return;
      ev.preventDefault();
      moveToMap(box, text);
    });
  }
  // the same when the text arrives in an empty box without a paste event (a phone keyboard's
  // clipboard suggestion types it in): the box is emptied again and the text goes to "Map link"
  function arrivedMapText(box, key, value) {
    if (cleanText(ctx.state.venue[key])) return false;
    const { url } = mapLinkFrom(String(value || ''));
    if (!url || !isMapUrl(url)) return false;
    box.setValue('');
    moveToMap(box, value);
    return true;
  }

  function onMap(text, final) {
    const raw = String(text || '');
    if (!cleanText(raw, true)) {
      delete draft.map;
      ctx.update((s) => { s.venue.mapUrl = ''; }, { render: false });
      map.clearMessage();
      offer.hidden = true;
      showCheck();
      return;
    }
    const { url, rest } = mapLinkFrom(raw);
    // words with no link in them are kept in the field (not on the card) until they are replaced
    if (url) delete draft.map;
    else draft.map = raw;
    ctx.update((s) => { s.venue.mapUrl = url; }, { render: false });
    if (url && rest) {
      map.setValue(url);                     // a whole pasted message: keep only the link here…
      offerFill(rest);                        // …and offer the rest for the venue name/address
    }
    if (url && isMapUrl(url)) map.setMessage(S.wedding.mapOk, 'ok');
    else if (url && (final || rest)) map.setMessage(S.wedding.mapNotMap, 'error');
    else if (!url && final) map.setMessage(S.wedding.mapNoLink, 'warn');
    else map.clearMessage();
    showCheck();
  }

  function offerFill(rest) {
    const s = ctx.state;
    const lines = rest.split('\n').map((l) => cleanText(l)).filter(Boolean);
    const haveName = !!cleanText(s.venue.name);
    const haveAddress = !!cleanText(s.venue.address);
    let nameText = '';
    let addressText = '';
    if (!haveName) {
      nameText = lines[0] || '';
      if (!haveAddress) addressText = lines.slice(1).join(', ');
    } else if (!haveAddress) {
      addressText = lines.filter((l) => l !== cleanText(s.venue.name)).join(', ');
    }
    nameText = clampText(nameText, LIMITS.venueName);
    addressText = clampText(addressText, LIMITS.venueAddress);
    if (!nameText && !addressText) {
      offer.hidden = true;
      return;
    }
    const yes = ui.button(S.wedding.mapFill, { kind: 'primary', size: 'small', icon: 'check', attrs: { 'data-action': 'fill-venue' } });
    const no = ui.button(S.wedding.mapFillNo, { kind: 'quiet', size: 'small' });
    yes.addEventListener('click', () => {
      ctx.update((st) => {
        if (nameText && !cleanText(st.venue.name)) st.venue.name = nameText;
        if (addressText && !cleanText(st.venue.address)) st.venue.address = addressText;
      });
    });
    no.addEventListener('click', () => { offer.hidden = true; map.input.focus(); });
    offer.replaceChildren(
      h('p', { class: 'offer__title' }, S.wedding.mapFillTitle),
      nameText ? h('p', { class: 'offer__line' }, S.wedding.mapFillName(nameText)) : null,
      addressText ? h('p', { class: 'offer__line' }, S.wedding.mapFillAddress(addressText)) : null,
      h('div', { class: 'offer__actions' }, yes, no));
    offer.hidden = false;
  }

  const noMap = h('p', { class: 'shownas', 'aria-live': 'polite' });
  function showCheck() {
    const s = ctx.state.venue;
    const typed = cleanText(s.mapUrl);
    const href = typed && isMapUrl(typed) ? typed : mapSearchUrl(s.name, s.address);
    check.hidden = !href;
    if (href) check.setAttribute('href', href);
    noMap.textContent = !typed && cleanText(s.name) ? S.wedding.noMapYet : '';
    noMap.hidden = !noMap.textContent;
  }
  if (typeof draft.map === 'string') map.setMessage(S.wedding.mapNoLink, 'warn');
  else if (cleanText(v.mapUrl)) {
    if (isMapUrl(v.mapUrl)) map.setMessage(S.wedding.mapOk, 'ok');
    else map.setMessage(S.wedding.mapNotMap, 'error');
  }
  showCheck();

  return ui.section({
    title: S.wedding.venueTitle,
    className: 'card--venue',
    children: [name.el, address.el, map.el, offer, h('div', { class: 'maprow' }, check, noMap)],
  });
}

/* ---------------------------------------------------------------- WhatsApp number for replies */

function rsvpSection(ctx) {
  const { ui, state } = ctx;
  const r = state.rsvp;
  const cardId = ctx.cardId;
  const draft = draftOf(cardId);
  const codes = PHONE_CODES.map(([c, label]) => ({ value: c, label: S.wedding.codeOption(label, c) }));
  if (!codes.some((c) => c.value === r.code)) codes.push({ value: r.code, label: '+' + r.code });

  const code = ui.select({
    label: S.wedding.code, field: 'rsvp.code', value: r.code, options: codes, className: 'field--code',
    onChange: (c) => {
      ctx.update((s) => { s.rsvp.code = c; }, { render: false });
      readNumber(true);
    },
  });
  const number = ui.field({
    label: S.wedding.rsvp, hint: S.wedding.rsvpHint, type: 'tel', inputmode: 'tel', autocomplete: 'off',
    value: typeof draft.rsvp === 'string' ? draft.rsvp : phoneForInput(r.whatsapp, r.code),
    field: 'rsvp.whatsapp', optional: true, hardMax: 40,
    className: 'field--phone',
    onInput: () => readNumber(false),
    onChange: () => readNumber(true),
  });
  const test = ui.linkButton(S.wedding.testNumber, 'https://wa.me/', { kind: 'secondary', icon: 'phone', attrs: { 'data-action': 'test-number' } });

  function readNumber(final) {
    const text = number.input.value;
    const cc = code.select.value;
    if (!cleanText(text)) {
      delete draft.rsvp;
      ctx.update((s) => { s.rsvp.whatsapp = ''; }, { render: false });
      number.setMessage(S.wedding.rsvpNone, 'info');
      test.hidden = true;
      return;
    }
    const res = normalizePhone(text, cc);
    if (res.ok) {
      delete draft.rsvp;
      ctx.update((s) => { s.rsvp.whatsapp = res.digits; }, { render: false });
      number.setMessage(S.wedding.rsvpOk(prettyPhone(res.digits, cc)), 'ok');
      test.setAttribute('href', 'https://wa.me/' + res.digits);
      test.hidden = false;
    } else {
      // never keep a wrong number on the card: no RSVP button until the number is right — but the
      // typed text stays in the field (a draft), with its message, until it is put right
      draft.rsvp = text;
      ctx.update((s) => { s.rsvp.whatsapp = ''; }, { render: false });
      if (final) number.setMessage(res.message, 'error');
      else number.clearMessage();
      test.hidden = true;
    }
  }
  if (typeof draft.rsvp === 'string') {
    number.setMessage(normalizePhone(draft.rsvp, r.code).message, 'error');
    test.hidden = true;
  } else if (r.whatsapp) {
    number.setMessage(S.wedding.rsvpOk(prettyPhone(r.whatsapp, r.code)), 'ok');
    test.setAttribute('href', 'https://wa.me/' + r.whatsapp);
  } else {
    test.hidden = true;
  }
  // leaving the step with a number that is not right yet: say so (it is not on the card)
  ctx.onLeave(() => {
    const now = ctx.app && ctx.app.card;
    const stays = ctx.app && ctx.app.view === 'step' && ctx.app.step === id && now && now.id === cardId;
    if (!stays && typeof draft.rsvp === 'string' && cleanText(draft.rsvp)) ui.toast(S.wedding.rsvpNotSaved, { tone: 'warn', ms: 8000 });
  });

  return ui.section({
    title: S.wedding.rsvpTitle,
    className: 'card--rsvp',
    children: [
      h('div', { class: 'phone-row' }, code.el, number.el),
      h('div', { class: 'rsvp-actions' }, test),
      ui.note(S.wedding.visible, { tone: 'info' }),
    ],
  });
}
