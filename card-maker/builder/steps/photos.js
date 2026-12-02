/* Wedding Card Maker — step 4, the photos (UI-2A, SPEC §10.5).
   "Add up to 60 photos — pick your favourites." The picker takes many photos at once; on a
   computer they can also be dropped anywhere on the step. Photos are prepared one at a time in
   the background (photo-queue.js) while the family carries on: the progress shows here and, on
   every other screen, as a banner; the Share step waits until they are ready.
   The grid shows each photo (240 px thumbnail, cut around its focus point) with its places on the
   card in words ("Cover", "Big frame", "Blessing (phones)", …). Tapping one opens the photo sheet
   (photo-sheet.js): places, "Tap on the faces", album, order, Remove (Undo bar: its files are
   deleted only when the bar closes). Albums: title, layout (Photo wall / Swipe one by one / Moving
   strip), short note; add, rename, remove (its photos move to the first album; Undo).
   Fields (data-field, for "Fix this"): photos (the add section: the first control is "Add
   photos"), cover (the cover line), albums.<i>.title, albums.<i>.layout (fieldset),
   albums.<i>.note, albums (the album list).
   Exported hooks: cardOpened — banners about another card's photos go, and a batch a closed page
   left unfinished is reported once; cardClosed — a card closed (removed) while its photos were
   prepared: they stop, with a note, and its banners go (photo-queue.js). */

import { h } from '../util.js';
import { LIMITS, usedPhotoIds } from '../state.js';
import { ensureThumbs } from '../media.js';
import { S } from '../strings.js';
import {
  addPhotos, queueStatus, onQueueChange, lastSummary, clearSummary, backupOffer, dismissBackupOffer,
  setPhotosOnScreen, photosCardOpened, photosCardClosed,
} from '../photo-queue.js';
import { rolesOf, removePhoto, restorePhoto, addAlbum, removeAlbum, restoreAlbum, LAYOUTS } from '../photo-roles.js';
import { openPhotoSheet, syncPhotoSheet, albumName } from '../photo-sheet.js';

/** Step id (SPEC §4.2). */
export const id = 'photos';
/** Name in the step list. */
export const title = S.steps.photos;
/** Heading above the form. */
export const heading = S.photos.heading;
/** One line under the heading (SPEC §10.5). */
export const intro = S.photos.intro;

const SIZES = ['t', 's', 'l'];
const thumbJobs = new Set();     // cards whose missing thumbnails are being made
let shown = null;                // {cardId, syncGrid} of the Photos step on screen

/**
 * Hook for the shell (called after any card opens): see photo-queue.js photosCardOpened.
 * @param {object} app
 * @param {{id: string}} card
 */
export function cardOpened(app, card) {
  photosCardOpened(app, card).catch((e) => setTimeout(() => { throw e; }));
}

/**
 * Hook for the shell (called after the open card was closed, e.g. removed on "My cards"): its photos
 * stop being prepared and banners about it go (photo-queue.js photosCardClosed).
 * @param {object} app
 * @param {string} cardId
 */
export function cardClosed(app, cardId) {
  photosCardClosed(app, cardId);
}

/**
 * Renders the step.
 * @param {object} ctx step context (see app.js)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  const { app } = ctx;
  const cardId = ctx.cardId;
  setPhotosOnScreen(app, cardId);
  const view = {};
  const root = h('div', { class: 'step step--photos' },
    addSection(ctx, view),
    gridSection(ctx, view),
    albumsSection(ctx, view));
  const syncAll = () => {
    syncAdd(ctx, view);
    syncGrid(ctx, view);
    syncAlbums(ctx, view);
    syncPhotoSheet();
  };
  ctx.watch(syncAll);
  const off = onQueueChange(() => syncQueue(ctx, view));
  syncAll();
  syncQueue(ctx, view);
  const me = { cardId, syncGrid: () => syncGrid(ctx, view) };
  shown = me;
  const stopDrop = wireDrop(ctx, view);
  makeThumbs(ctx);
  ctx.onLeave(() => {
    off();
    stopDrop();
    if (shown === me) shown = null;
    const c = app.card;
    const stays = app.view === 'step' && app.step === id && !!c && c.id === cardId;
    if (!stays) setPhotosOnScreen(app, null);
  });
  return root;
}

/* ------------------------------------------------------------------ adding photos */

function add(ctx, files) {
  const list = Array.from(files || []);
  if (!list.length) return;
  if (ctx.state.photos.length >= LIMITS.photos && !queueStatus(ctx.cardId)) {
    ctx.ui.toast(S.photos.full, { tone: 'warn' });
    return;
  }
  addPhotos(ctx.app, list);
}

function addSection(ctx, view) {
  const { ui } = ctx;
  const picker = ui.filePicker({
    label: S.photos.add, accept: 'image/*', multiple: true, icon: 'plus', size: 'big',
    onFiles: (files) => add(ctx, files),
  });
  picker.button.setAttribute('data-action', 'add-photos');
  picker.input.setAttribute('data-action', 'add-photos-input');
  view.addBtn = picker.button;
  view.count = h('p', { class: 'ph-count' });
  view.full = ui.note(S.photos.full, { tone: 'info' });
  view.drop = h('p', { class: 'ph-drop__hint' }, ui.icon('cloud', { size: 20 }), h('span', S.photos.dropHint));
  view.progress = ui.progress({ label: S.photos.preparingLabel });
  view.progress.el.classList.add('ph-progress');
  view.summary = h('div', { class: 'ph-summary' });
  view.offer = h('div', { class: 'ph-offer' });
  return h('section', { class: 'card ph-add', 'data-field': 'photos', 'aria-label': S.photos.addLabel },
    h('div', { class: 'ph-add__row' }, picker.el, view.count),
    view.drop,
    view.progress.el,
    view.summary,
    view.offer,
    view.full);
}

function syncAdd(ctx, view) {
  const n = ctx.state.photos.length;
  view.count.textContent = n ? S.photos.count(n, LIMITS.photos) : S.photos.countNone;
  const full = n >= LIMITS.photos;
  view.full.hidden = !full;
  view.addBtn.disabled = full;
}

// the progress of the batch for this card, and the summary of its last one
function syncQueue(ctx, view) {
  const st = queueStatus(ctx.cardId);
  view.progress.el.hidden = !st;
  if (st) view.progress.set(st.total ? (st.current - 1) / st.total : 0, st.text);
  const sum = st ? null : lastSummary(ctx.cardId);
  const key = sum ? sum.tone + '|' + sum.text : '';
  if (view.summaryKey !== key) {
    view.summaryKey = key;
    if (!sum) {
      view.summary.replaceChildren();
    } else {
      const ok = ctx.ui.button(S.photos.ok, { kind: 'quiet', size: 'small', attrs: { 'data-action': 'summary-ok' } });
      ok.addEventListener('click', () => {
        clearSummary(ctx.cardId);
        syncQueue(ctx, view);
        view.addBtn.focus({ preventScroll: true });
      });
      // what was added first, then each problem on its own line (easier to read than one paragraph)
      const tone = ['error', 'warn', 'info'].includes(sum.tone) ? sum.tone : 'ok';
      const parts = Array.isArray(sum.parts) && sum.parts.length ? sum.parts : [sum.text];
      view.summary.replaceChildren(h('div', { class: ['note', 'note--' + tone, 'ph-summary__note'] },
        ctx.ui.icon(tone === 'ok' ? 'check' : tone === 'info' ? 'info' : 'warn', { size: 18 }),
        h('div', { class: 'ph-summary__body' },
          h('p', { class: 'note__text' }, parts[0]),
          parts.length > 1 ? h('ul', { class: 'ph-summary__list' }, parts.slice(1).map((t) => h('li', t))) : null,
          h('div', { class: 'ph-summary__foot' }, ok))));
    }
  }
  syncOffer(ctx, view, st ? null : backupOffer(ctx.cardId));
}

// after a card's first photos: an offer to save a backup copy (never forced)
function syncOffer(ctx, view, offer) {
  const key = offer ? (offer.kept ? 'kept' : 'ask') : '';
  if (view.offerKey === key) return;
  view.offerKey = key;
  if (!offer) {
    view.offer.replaceChildren();
    return;
  }
  const { ui, app } = ctx;
  const cardId = ctx.cardId;
  const save = ui.button(S.photos.saveBackup, { kind: 'primary', size: 'small', icon: 'cloud', attrs: { 'data-action': 'photos-backup' } });
  const later = ui.button(S.photos.notNow, { kind: 'secondary', size: 'small', attrs: { 'data-action': 'photos-backup-later' } });
  save.addEventListener('click', () => {
    dismissBackupOffer(cardId);
    app.backup();
  });
  later.addEventListener('click', () => {
    dismissBackupOffer(cardId);
    view.addBtn.focus({ preventScroll: true });
  });
  view.offer.replaceChildren(h('div', { class: 'offer', role: 'status' },
    h('p', { class: 'offer__title' }, S.photos.backupTitle),
    h('p', { class: 'offer__line' }, S.photos.backupNudge),
    h('div', { class: 'offer__actions' }, save, later)));
}

// a computer: photos dropped anywhere on the step are added (never opened by the browser)
function wireDrop(ctx, view) {
  const hasFiles = (ev) => !!ev.dataTransfer && Array.from(ev.dataTransfer.types || []).includes('Files');
  let depth = 0;
  const mark = (on) => document.documentElement.classList.toggle('ph-dropping', on);
  const onEnter = (ev) => {
    if (!hasFiles(ev)) return;
    depth += 1;
    mark(true);
  };
  const onLeave = (ev) => {
    if (!hasFiles(ev)) return;
    depth = Math.max(0, depth - 1);
    if (!depth) mark(false);
  };
  const onOver = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = 'copy';
  };
  const onDrop = (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    depth = 0;
    mark(false);
    add(ctx, ev.dataTransfer.files);
  };
  document.addEventListener('dragenter', onEnter);
  document.addEventListener('dragleave', onLeave);
  document.addEventListener('dragover', onOver);
  document.addEventListener('drop', onDrop);
  return () => {
    mark(false);
    document.removeEventListener('dragenter', onEnter);
    document.removeEventListener('dragleave', onLeave);
    document.removeEventListener('dragover', onOver);
    document.removeEventListener('drop', onDrop);
  };
}

/* ------------------------------------------------------------------ the grid */

function gridSection(ctx, view) {
  const { ui } = ctx;
  view.grid = h('ul', { class: 'ph-grid', 'aria-label': S.photos.gridLabel });
  view.empty = ui.note(S.photos.empty, { tone: 'info' });
  view.cover = h('p', { class: 'ph-coverline', 'data-field': 'cover', tabindex: '-1' });
  return ui.section({
    title: S.photos.gridTitle, hint: S.photos.gridHint, className: 'ph-photos',
    children: [view.cover, view.empty, view.grid],
  });
}

function badgesOf(state, p, used) {
  const r = rolesOf(state, p.id);
  const B = S.photos.badges;
  const out = [];
  if (r.cover >= 0) out.push(['cover', r.cover === 0 && state.cover.length > 1 ? B.coverFirst : B.cover]);
  if (r.bride) out.push(['person', B.bride]);
  if (r.groom) out.push(['person', B.groom]);
  if (r.invite) out.push(['place', B.invite]);
  const pair = { both: '', tall: 'Tall', wide: 'Wide' };
  if (r.quote !== 'none') out.push(['place', B['quote' + pair[r.quote]]]);
  if (r.closing !== 'none') out.push(['place', B['closing' + pair[r.closing]]]);
  if (!used.has(p.id)) out.push(['unused', B.unused]);
  else if (!r.inGallery) out.push(['off', B.noGallery]);
  else if (state.albums.length > 1) {
    const i = state.albums.findIndex((a) => a.id === r.album);
    if (i >= 0) out.push(['album', albumName(state.albums[i], i)]);
  }
  return out;
}

function makeTile(ctx, photoId) {
  const img = h('img', { class: 'ph-tile__img', alt: '', decoding: 'async', draggable: 'false' });
  const badges = h('span', { class: 'ph-tile__badges' });
  const btn = h('button', { type: 'button', class: 'ph-tile', 'data-photo': photoId },
    h('span', { class: 'ph-tile__pic' }, img, h('span', { class: 'ph-tile__wait', 'aria-hidden': 'true' })),
    badges);
  btn.addEventListener('click', () => openPhotoSheet(ctx.app, photoId, { onRemove: (pid) => remove(ctx, pid) }));
  return h('li', { class: 'ph-grid__item', 'data-photo': photoId }, btn);
}

function updateTile(li, state, media, p, i, n, used) {
  const btn = li.firstChild;
  const img = btn.querySelector('.ph-tile__img');
  const url = media.url('photo:' + p.id + ':t');
  if ((img.getAttribute('src') || '') !== url) {
    if (url) img.setAttribute('src', url);
    else img.removeAttribute('src');
  }
  li.classList.toggle('is-waiting', !url);
  const pos = Array.isArray(p.focus) ? p.focus[0] + '% ' + p.focus[1] + '%' : '';
  if (img.style.objectPosition !== pos) img.style.objectPosition = pos;
  const words = badgesOf(state, p, used);
  const key = words.map((w) => w.join(':')).join('|');
  if (li.getAttribute('data-badges') !== key) {
    li.setAttribute('data-badges', key);
    btn.lastChild.replaceChildren(...words.map(([kind, text]) => h('span', { class: ['ph-badge', 'ph-badge--' + kind] }, text)));
  }
  btn.setAttribute('aria-label', S.photos.tileLabel(i + 1, n, words.map((w) => w[1]).join(', ')));
}

// keeps one tile per photo, in the photo order, without rebuilding tiles that stay
function syncGrid(ctx, view) {
  const s = ctx.state;
  const media = ctx.media;
  if (!s || !media) return;
  const photos = s.photos;
  const used = usedPhotoIds(s);
  const grid = view.grid;
  const had = new Map(Array.from(grid.children).map((li) => [li.getAttribute('data-photo'), li]));
  const active = document.activeElement;
  const focusedId = active && grid.contains(active) ? active.getAttribute('data-photo') : null;
  const want = new Set(photos.map((p) => p.id));
  for (const [pid, li] of had) if (!want.has(pid)) li.remove();
  let prev = null;
  photos.forEach((p, i) => {
    let li = had.get(p.id);
    if (!li) li = makeTile(ctx, p.id);
    updateTile(li, s, media, p, i, photos.length, used);
    const at = prev ? prev.nextSibling : grid.firstChild;
    if (li !== at) grid.insertBefore(li, at);
    prev = li;
  });
  if (focusedId && document.activeElement !== active) {
    const again = grid.querySelector('.ph-tile[data-photo="' + focusedId + '"]');
    if (again) again.focus({ preventScroll: true });
  }
  view.empty.hidden = photos.length > 0;
  grid.hidden = !photos.length;
  const cover = Array.isArray(s.cover) ? s.cover.length : 0;
  view.cover.hidden = !photos.length;
  view.cover.textContent = cover ? S.photos.coverLine(cover, LIMITS.heroPhotos) : S.photos.coverNone;
}

// thumbnails missing after a backup was opened or a card came from its private link
function makeThumbs(ctx) {
  const s = ctx.state;
  const media = ctx.media;
  const cardId = ctx.cardId;
  if (!s || !media || thumbJobs.has(cardId)) return;
  if (!s.photos.some((p) => !media.has('photo:' + p.id + ':t') && media.has('photo:' + p.id + ':s'))) return;
  thumbJobs.add(cardId);
  const refresh = () => { if (shown && shown.cardId === cardId) shown.syncGrid(); };
  ensureThumbs(s, media, refresh)
    .catch(() => null)
    .then(() => {
      thumbJobs.delete(cardId);
      refresh();
    });
}

function remove(ctx, photoId) {
  const { ui, app } = ctx;
  if (!ui.quietTap('remove')) return;
  const card = app.card;
  if (!card) return;
  const cardId = card.id;
  const media = card.media;
  const at = card.state.photos.findIndex((p) => p.id === photoId);
  let snap = null;
  app.update((s) => {
    snap = removePhoto(s, photoId);
    return !!snap;
  }, { render: false });
  if (!snap) return;
  // the focus goes to the photo that took its place (or the one before, or "Add photos")
  const tiles = document.querySelectorAll('.ph-grid .ph-tile');
  const next = tiles[Math.min(at, tiles.length - 1)] || document.querySelector('[data-action="add-photos"]');
  if (next) next.focus({ preventScroll: false });
  ui.undoBar({
    message: S.photos.removed,
    kind: 'photo',
    many: S.photos.removedMany,
    onUndo: () => {
      const open = app.card;
      if (!open || open.id !== cardId) return;           // another card is open now: nothing to undo here
      let back = false;
      app.update((s) => (back = restorePhoto(s, snap)), { render: false });
      if (!back) ui.toast(S.photos.undoFull, { tone: 'warn' });
    },
    onCommit: () => {
      const open = app.card;
      if (open && open.id === cardId && open.state.photos.some((p) => p.id === photoId)) return;
      for (const k of SIZES) media.delete('photo:' + photoId + ':' + k);
    },
  });
}

/* ------------------------------------------------------------------ albums */

function albumsSection(ctx, view) {
  const { ui, state } = ctx;
  view.albums = new Map();
  const list = h('div', { class: 'ph-albums__list', 'data-field': 'albums' },
    state.albums.map((a, i) => albumCard(ctx, view, a, i)));
  const full = state.albums.length >= LIMITS.albums;
  const addBtn = ui.button(S.photos.addAlbum, { kind: 'secondary', icon: 'plus', disabled: full, attrs: { 'data-action': 'add-album' } });
  addBtn.addEventListener('click', () => addAnAlbum(ctx));
  return ui.section({
    title: S.photos.albumsTitle, hint: S.photos.albumsHint, className: 'ph-albums',
    children: [
      state.albums.length ? null : ui.note(S.photos.noAlbums, { tone: 'info' }),
      list,
      h('div', { class: 'ph-albums__add' }, addBtn, full ? h('p', { class: 'ph-albums__full' }, S.photos.albumsFull) : null),
    ],
  });
}

// changes one album of the card, found by its id inside the update (render: false)
function changeAlbum(ctx, albumId, fn) {
  return ctx.update((s) => {
    const a = s.albums.find((x) => x.id === albumId);
    return a ? fn(a) !== false : false;
  }, { render: false });
}

function albumCard(ctx, view, album, i) {
  const { ui } = ctx;
  const f = 'albums.' + i + '.';
  const nameEl = h('h3', { class: 'ph-album__name', id: 'ph-album-' + album.id }, albumName(album, i));
  const countEl = h('p', { class: 'ph-album__count' });
  view.albums.set(album.id, { nameEl, countEl, index: i });
  const titleField = ui.field({
    label: S.photos.albumTitle, hint: S.photos.albumTitleHint, value: album.title, field: f + 'title', max: LIMITS.albumTitle,
    autocapitalize: 'words',
    onInput: (v) => {
      changeAlbum(ctx, album.id, (a) => { a.title = v; });
      nameEl.textContent = albumName({ title: v }, i);
    },
  });
  const layout = ui.choices({
    legend: S.photos.layout, field: f + 'layout', value: LAYOUTS.includes(album.layout) ? album.layout : 'grid',
    variant: 'cards', name: 'layout-' + album.id,
    options: LAYOUTS.map((x) => ({ value: x, label: S.photos.layouts[x], hint: S.photos.layoutHints[x] })),
    onChange: (v) => changeAlbum(ctx, album.id, (a) => {
      if (a.layout === v) return false;
      a.layout = v;
      return true;
    }),
  });
  const note = ui.field({
    label: S.photos.albumNote, hint: S.photos.albumNoteHint, value: album.note, field: f + 'note', max: LIMITS.albumNote,
    optional: true,
    onInput: (v) => changeAlbum(ctx, album.id, (a) => { a.note = v; }),
  });
  const removeBtn = h('button', {
    type: 'button', class: 'btn btn--quiet btn--small ph-album__remove', 'data-action': 'remove-album', 'aria-label': S.photos.removeAlbumLabel(albumName(album, i)),
  }, ui.icon('trash'), h('span', { class: 'btn__label' }, S.photos.removeAlbum));
  removeBtn.addEventListener('click', () => removeAnAlbum(ctx, album.id));
  return h('section', { class: 'ph-album', 'data-album': album.id, 'aria-labelledby': 'ph-album-' + album.id },
    h('div', { class: 'ph-album__head' }, h('div', { class: 'ph-album__heading' }, nameEl, countEl), removeBtn),
    titleField.el, layout.el, note.el);
}

function syncAlbums(ctx, view) {
  const s = ctx.state;
  const counts = new Map();
  for (const p of s.photos) counts.set(p.album, (counts.get(p.album) || 0) + 1);
  const ids = s.albums.map((a) => a.id).join(',');
  const drawn = [...view.albums.keys()].join(',');
  if (ids !== drawn) {
    // albums were added or removed by someone else (Undo, another tab): draw the step again
    ctx.ui.afterPress(() => ctx.rerender());
    return;
  }
  s.albums.forEach((a, i) => {
    const v = view.albums.get(a.id);
    if (!v) return;
    const n = counts.get(a.id) || 0;
    v.countEl.textContent = n ? S.photos.albumCount(n) : S.photos.albumEmpty;
    const name = albumName(a, i);
    if (v.nameEl.textContent !== name) v.nameEl.textContent = name;
  });
}

function addAnAlbum(ctx) {
  let added = null;
  ctx.update((s) => {
    added = addAlbum(s);
    return !!added;
  });
  if (!added) return;
  const i = ctx.state.albums.findIndex((a) => a.id === added.id);
  const input = document.querySelector('[data-field="albums.' + i + '.title"]');
  const box = document.querySelector('.ph-album[data-album="' + added.id + '"]');
  if (box) box.scrollIntoView({ block: 'start', behavior: 'auto' });
  if (input) input.focus({ preventScroll: true });
  ctx.ui.announce(S.photos.albumAdded);
}

function removeAnAlbum(ctx, albumId) {
  const { ui, app } = ctx;
  if (!ui.quietTap('remove')) return;
  const cardId = ctx.cardId;
  const at = ctx.state.albums.findIndex((a) => a.id === albumId);
  if (at < 0) return;
  const name = albumName(ctx.state.albums[at], at);
  let snap = null;
  ctx.update((s) => {
    snap = removeAlbum(s, albumId);
    return !!snap;
  });
  if (!snap) return;
  const addBtn = document.querySelector('[data-action="add-album"]');
  if (addBtn) addBtn.focus({ preventScroll: false });
  const to = snap.to ? ctx.state.albums.find((a) => a.id === snap.to) : null;
  ui.undoBar({
    message: snap.moved.length && to ? S.photos.albumRemovedMoved(name, albumName(to, 0)) : S.photos.albumRemoved(name),
    kind: 'album',
    many: S.photos.albumsRemoved,
    onUndo: () => {
      const open = app.card;
      if (!open || open.id !== cardId) return;
      app.update((s) => restoreAlbum(s, snap));
    },
    onCommit: () => {},
  });
}
