/* Wedding Card Maker — the photo sheet (UI-2A, SPEC §10.5).
   Tapping a photo on the Photos step opens this sheet (ui.openSheet: its own history entry, so
   the phone's Back closes it). A small picture of the photo sits next to its title; then:
     • where it goes: Use on the cover slideshow (with "Show it first") · Bride's photo ·
       Groom's photo · Photo in the big frame · Photo behind the blessing and Last photo, at the end
       (each: Not here / Phones and computers / Only on phones / Only on computers);
       "On phones only the middle of this photo shows." when a landscape photo is in a tall place;
     • "Tap on the faces": a tap on the photo (or the arrow keys) sets the focus point, the part
       that stays in view when the photo is cut to fit; two small frames show the crop as it will
       appear on phones (tall) and on computers (wide); "Back to the middle" clears it;
     • the album (or "Not in the photo gallery");
     • Move earlier / later (the gallery order);
     • Remove this photo, at the end of the sheet (the Photos step removes it with an Undo bar).
   The footer holds only "Done", so with large text the choices keep most of the screen.
   Every change goes through app.update(…, {render: false}); the sheet then reads the state again
   (sync), and so does the step behind it (its watcher). The sheet closes itself when its photo is
   gone or another card is opened. API: openPhotoSheet(app, id, {onRemove}) · syncPhotoSheet() */

import { h } from './util.js';
import { LIMITS } from './state.js';
import { S } from './strings.js';
import {
  photoById, rolesOf, setCover, coverFirst, setPerson, setInvite, setPairUse, setAlbum, setFocus,
  movePhoto, tallPlaces, isLandscape,
} from './photo-roles.js';

const FOCUS_STEP = 5;          // % per arrow key press
let current = null;            // {sync, close} of the open photo sheet

/** Reads the state again into the open photo sheet (the Photos step calls it after every change). */
export function syncPhotoSheet() {
  if (current) current.sync();
}

/**
 * The name of an album as the family sees it: its title, else "Album 2".
 * @param {object} album
 * @param {number} index
 * @returns {string}
 */
export function albumName(album, index) {
  const t = album && typeof album.title === 'string' ? album.title.trim() : '';
  return t || S.photos.albumName(index + 1);
}

function focusText(f) {
  return Array.isArray(f) ? f[0] + '% ' + f[1] + '%' : '50% 50%';
}

/**
 * Opens the sheet of one photo of the open card.
 * @param {object} app the shell's extension API (ctx.app)
 * @param {string} id photo id
 * @param {{onRemove?: (id: string) => void}} [opts] onRemove: "Remove this photo" (after the sheet closed)
 * @returns {object|null} the sheet (ui.openSheet), or null when the photo is not on the open card
 */
export function openPhotoSheet(app, id, { onRemove } = {}) {
  const card = app.card;
  if (!card || !photoById(card.state, id)) return null;
  if (current) current.close();
  const ui = app.ui;
  const cardId = card.id;
  const media = card.media;
  const stateNow = () => (app.card && app.card.id === cardId ? app.card.state : null);
  let sheet = null;
  let snapNote = null;          // {place, text}: why a pair choice shows "Phones and computers"

  const change = (fn) => {
    const ok = app.update((s) => fn(s), { render: false });
    sync();
    return ok;
  };

  /* ---------------------------------------------------------------- the photo and its focus */
  const url = media.url('photo:' + id + ':s') || media.url('photo:' + id + ':t');
  const img = h('img', { class: 'ph-focus__img', alt: '', src: url || null, draggable: 'false' });
  const thumb = h('img', { class: 'ph-sheet__thumb', alt: '', src: media.url('photo:' + id + ':t') || url || null, draggable: 'false' });
  const dot = h('span', { class: 'ph-focus__dot', 'aria-hidden': 'true' });
  const hintId = ui.uid('fh');
  const pick = h('button', { type: 'button', class: 'ph-focus__pick', 'aria-describedby': hintId },
    h('span', { class: 'ph-focus__frame' }, img, dot));
  const cropTall = h('img', { class: 'ph-crop__img', alt: '', src: url || null, draggable: 'false' });
  const cropWide = h('img', { class: 'ph-crop__img', alt: '', src: url || null, draggable: 'false' });
  const crops = h('div', { class: 'ph-crops', 'aria-hidden': 'true' },
    h('figure', { class: 'ph-crop ph-crop--tall' }, h('span', { class: 'ph-crop__box' }, cropTall), h('figcaption', { class: 'ph-crop__cap' }, S.photos.cropPhone)),
    h('figure', { class: 'ph-crop ph-crop--wide' }, h('span', { class: 'ph-crop__box' }, cropWide), h('figcaption', { class: 'ph-crop__cap' }, S.photos.cropComputer)));
  const resetFocus = ui.button(S.photos.focusReset, { kind: 'quiet', size: 'small', icon: 'undo', attrs: { 'data-action': 'focus-reset' } });
  const focusMsg = h('p', { class: 'ph-focus__msg', 'aria-live': 'polite' });
  const setPoint = (x, y) => {
    change((s) => setFocus(s, id, [x, y]));
    focusMsg.textContent = S.photos.focusSaved;
  };
  // a tap or a click on the photo sets the point; Enter / Space (a click without a pointer) do not —
  // there the arrow keys move it. A finger that scrolls the sheet gives no click at all.
  let press = null;
  pick.addEventListener('pointerdown', (ev) => { press = { x: ev.clientX, y: ev.clientY, t: Date.now() }; });
  pick.addEventListener('click', (ev) => {
    const pointer = !!press && Date.now() - press.t < 2000;
    const at = ev.detail > 0 || (ev.clientX || ev.clientY) ? { x: ev.clientX, y: ev.clientY } : press;
    press = null;
    if (!pointer && ev.detail === 0) return;
    const r = img.getBoundingClientRect();
    if (!at || !(r.width > 0 && r.height > 0)) return;
    setPoint(((at.x - r.left) / r.width) * 100, ((at.y - r.top) / r.height) * 100);
  });
  pick.addEventListener('keydown', (ev) => {
    const moves = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const m = Object.hasOwn(moves, ev.key) ? moves[ev.key] : null;
    if (!m) return;
    ev.preventDefault();
    const s = stateNow();
    const p = s && photoById(s, id);
    if (!p) return;
    const f = Array.isArray(p.focus) ? p.focus : [50, 50];
    setPoint(f[0] + m[0] * FOCUS_STEP, f[1] + m[1] * FOCUS_STEP);
  });
  resetFocus.addEventListener('click', () => {
    change((s) => setFocus(s, id, null));
    focusMsg.textContent = '';
    ui.announce(S.photos.focusMiddle);
  });
  const focusSection = h('section', { class: 'ph-sheet__part ph-focus', 'aria-labelledby': hintId + '-t' },
    h('h3', { class: 'ph-sheet__head', id: hintId + '-t' }, S.photos.focusTitle),
    h('p', { class: 'ph-sheet__hint', id: hintId }, S.photos.focusHint),
    pick, focusMsg, crops, resetFocus);

  /* ---------------------------------------------------------------- where it goes */
  const toggleRow = (label, hint, key, onChange) => {
    const t = ui.toggle({ label, hint, onChange });
    t.el.setAttribute('data-role', key);
    t.hint = t.el.querySelector('.toggle__hint');
    return t;
  };
  const cover = toggleRow(S.photos.cover, S.photos.coverHint, 'cover', (on) => {
    change((s) => setCover(s, id, on));
    const s = stateNow();
    if (on && s && rolesOf(s, id).cover < 0) ui.announce(S.photos.coverFull(LIMITS.heroPhotos));
  });
  const first = ui.button(S.photos.coverFirst, { kind: 'secondary', size: 'small', attrs: { 'data-action': 'cover-first' } });
  const firstRow = h('div', { class: 'ph-first' }, first);
  first.addEventListener('click', () => {
    change((s) => coverFirst(s, id));
    ui.announce(S.photos.coverIsFirst);
    const t = cover.input;
    if (t) t.focus({ preventScroll: true });
  });
  const bride = toggleRow(S.photos.bride, S.photos.personHint, 'bride', (on) => change((s) => setPerson(s, 'bride', id, on)));
  const groom = toggleRow(S.photos.groom, S.photos.personHint, 'groom', (on) => change((s) => setPerson(s, 'groom', id, on)));
  const invite = toggleRow(S.photos.invite, S.photos.inviteHint, 'invite', (on) => change((s) => setInvite(s, id, on)));

  const pairOptions = [
    { value: 'none', label: S.photos.pairNone },
    { value: 'both', label: S.photos.pairBoth },
    { value: 'tall', label: S.photos.pairTall },
    { value: 'wide', label: S.photos.pairWide },
  ];
  const pairGroup = (place, legend) => {
    const g = ui.choices({
      legend, hint: S.photos.pairHint, options: pairOptions, variant: 'pills', name: 'ph-' + place + '-' + id,
      onChange: (mode) => {
        change((s) => setPairUse(s, place, id, mode));
        const s = stateNow();
        const now = s ? rolesOf(s, id)[place === 'quotePhoto' ? 'quote' : 'closing'] : 'none';
        // "Only on phones" with no other photo for computers: the card shows this one there too
        snapNote = (mode === 'tall' || mode === 'wide') && now === 'both'
          ? { place, text: S.photos.pairSnap(mode === 'tall' ? S.photos.computers : S.photos.phones) }
          : null;
        sync();
      },
    });
    g.el.setAttribute('data-role', place);
    return g;
  };
  const quote = pairGroup('quotePhoto', S.photos.quote);
  const closing = pairGroup('closingPhoto', S.photos.closing);
  const tallWarn = ui.note(S.photos.tallWarn + ' ' + S.photos.tallWarnTip, { tone: 'warn' });
  tallWarn.classList.add('ph-tallwarn');
  const whereSection = h('section', { class: 'ph-sheet__part', 'aria-labelledby': hintId + '-w' },
    h('h3', { class: 'ph-sheet__head', id: hintId + '-w' }, S.photos.whereTitle),
    tallWarn,
    h('div', { class: 'toggles' }, cover.el, firstRow, bride.el, groom.el, invite.el),
    quote.el, closing.el);

  /* ---------------------------------------------------------------- album and order */
  const albumSel = ui.select({
    label: S.photos.album, hint: S.photos.albumHint, options: [], className: 'ph-albumsel',
    onChange: (v) => change((s) => setAlbum(s, id, v)),
  });
  const earlier = ui.button(S.photos.earlier, { kind: 'secondary', size: 'small', icon: 'arrowUp', attrs: { 'data-action': 'photo-earlier' } });
  const later = ui.button(S.photos.later, { kind: 'secondary', size: 'small', icon: 'arrowDown', attrs: { 'data-action': 'photo-later' } });
  const move = (dir, btn) => {
    change((s) => movePhoto(s, id, dir));
    ui.announce(S.photos.moved(positionOf()));
    if (btn.disabled) (dir < 0 ? later : earlier).focus({ preventScroll: true });
  };
  earlier.addEventListener('click', () => move(-1, earlier));
  later.addEventListener('click', () => move(1, later));
  const galleryPart = h('section', { class: 'ph-sheet__part', 'aria-labelledby': hintId + '-g' },
    h('h3', { class: 'ph-sheet__head', id: hintId + '-g' }, S.photos.galleryTitle),
    albumSel.el,
    h('p', { class: 'ph-sheet__hint' }, S.photos.orderHint),
    h('div', { class: 'ph-order' }, earlier, later));

  /* ---------------------------------------------------------------- remove (end of the sheet), Done (footer) */
  const removeBtn = ui.button(S.photos.remove, { kind: 'secondary', icon: 'trash', attrs: { class: 'ph-remove', 'data-action': 'photo-remove' } });
  const removePart = h('section', { class: 'ph-sheet__part ph-sheet__end', 'aria-label': S.photos.remove }, removeBtn);
  const doneBtn = ui.button(S.photos.done, { kind: 'primary', attrs: { 'data-action': 'photo-done' } });
  removeBtn.addEventListener('click', () => {
    if (sheet) sheet.close({ reason: 'remove', noFocus: true });
    if (typeof onRemove === 'function') onRemove(id);
  });
  doneBtn.addEventListener('click', () => { if (sheet) sheet.close({ reason: 'done' }); });

  function positionOf() {
    const s = stateNow();
    const list = s && Array.isArray(s.photos) ? s.photos : [];
    return { at: list.findIndex((p) => p && p.id === id) + 1, total: list.length };
  }

  function syncAlbums(s, roles) {
    const albums = Array.isArray(s.albums) ? s.albums : [];
    const opts = albums.map((a, i) => [a.id, albumName(a, i)]).concat([['', S.photos.noGallery]]);
    const sel = albumSel.select;
    const same = sel.options.length === opts.length && opts.every(([v, l], i) => sel.options[i].value === v && sel.options[i].textContent === l);
    if (!same) sel.replaceChildren(...opts.map(([v, l]) => h('option', { value: v }, l)));
    const want = roles.inGallery ? roles.album : '';
    if (sel.value !== want) sel.value = want;
  }

  function syncToggle(t, on, hint, disabled) {
    t.input.checked = !!on;
    t.input.disabled = !!disabled;
    if (t.hint && t.hint.textContent !== hint) t.hint.textContent = hint;
  }

  function sync() {
    const s = stateNow();
    const p = s && photoById(s, id);
    if (!p) {
      if (sheet) sheet.close({ reason: 'gone', noFocus: true });
      return;
    }
    const roles = rolesOf(s, id);
    const pos = positionOf();
    const titleEl = sheet && sheet.panel.querySelector('.sheet__title');
    if (titleEl) titleEl.textContent = S.photos.sheetTitle(pos.at, pos.total);
    // focus point
    const f = Array.isArray(p.focus) ? p.focus : null;
    dot.hidden = !f;
    if (f) {
      dot.style.left = f[0] + '%';
      dot.style.top = f[1] + '%';
    }
    cropTall.style.objectPosition = focusText(f);
    cropWide.style.objectPosition = focusText(f);
    thumb.style.objectPosition = focusText(f);
    pick.setAttribute('aria-label', f ? S.photos.focusLabel(f[0], f[1]) : S.photos.focusLabelMiddle);
    resetFocus.hidden = !f;
    // places
    const cover0 = Array.isArray(s.cover) ? s.cover.length : 0;
    const coverFull = roles.cover < 0 && cover0 >= LIMITS.heroPhotos;
    syncToggle(cover, roles.cover >= 0,
      roles.cover === 0 ? S.photos.coverIsFirst
        : roles.cover > 0 ? S.photos.coverPlace(roles.cover + 1, cover0)
          : coverFull ? S.photos.coverFull(LIMITS.heroPhotos) : S.photos.coverHint,
      coverFull);
    firstRow.hidden = !(roles.cover > 0);
    const other = (who) => !!(s[who] && s[who].photo) && s[who].photo !== id;
    syncToggle(bride, roles.bride, other('bride') ? S.photos.personOther(S.photos.brideWord) : S.photos.personHint, false);
    syncToggle(groom, roles.groom, other('groom') ? S.photos.personOther(S.photos.groomWord) : S.photos.personHint, false);
    syncToggle(invite, roles.invite, s.invitePhoto && s.invitePhoto !== id ? S.photos.inviteOther : S.photos.inviteHint, false);
    for (const [g, place, key] of [[quote, 'quotePhoto', 'quote'], [closing, 'closingPhoto', 'closing']]) {
      g.set(roles[key]);
      const msg = snapNote && snapNote.place === place && roles[key] === 'both' ? snapNote.text : '';
      ui.showFieldMessage(g.el, msg, 'info');
    }
    tallWarn.hidden = !(isLandscape(p) && tallPlaces(s, id).length > 0);
    syncAlbums(s, roles);
    earlier.disabled = pos.at <= 1;
    later.disabled = pos.at >= pos.total;
  }

  const pos = positionOf();
  ui.clearToasts();                  // an earlier note (toasts sit above sheets) never covers "Done"
  sheet = ui.openSheet({
    title: S.photos.sheetTitle(pos.at, pos.total),
    className: 'ph-sheet',
    headExtra: thumb,
    body: [whereSection, focusSection, galleryPart, removePart],
    footer: [doneBtn],
    onClose: () => {
      if (current && current.sheet === sheet) current = null;
    },
  });
  sheet.el.setAttribute('data-photo', id);
  current = {
    sheet,
    sync,
    close: () => sheet.close({ reason: 'replaced', noFocus: true }),
  };
  sync();
  return sheet;
}
