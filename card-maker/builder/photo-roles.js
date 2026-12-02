/* Wedding Card Maker — where each photo goes on the card (UI-2A, SPEC §5, §5.4, §10.5).
   Small functions that read or change the photo choices of a card state:
     • the cover slideshow (state.cover, ≤ 6, in the order they were chosen; "Show it first"),
     • the bride's and the groom's portrait (bride.photo, groom.photo),
     • the big frame (invitePhoto),
     • the photo behind the blessing (quotePhoto) and the last photo (closingPhoto): each has a
       photo for phones (`tall`) and one for computers (`wide`); an empty side shows the other
       side's photo on the card (toEngineConfig), so "how this photo is used" is read from what
       the card really shows,
     • the album (photos[].album; '' = not in the photo gallery), the focus point and the order,
     • removing a photo or an album with everything needed to bring it back (Undo).
   Every changing function mutates the given state: call it inside app.update(). Nothing here
   touches the DOM or the media store. */

import { LIMITS, newId } from './state.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');

/** The two places that have a photo for phones (tall) and one for computers (wide). */
export const PAIR_PLACES = Object.freeze(['quotePhoto', 'closingPhoto']);
/** The album layouts, in the order the Photos step offers them. */
export const LAYOUTS = Object.freeze(['grid', 'coverflow', 'ribbon']);

function photoList(state) {
  return Array.isArray(state.photos) ? state.photos : [];
}

/**
 * The photo entry with this id, or null.
 * @param {object} state
 * @param {string} id
 * @returns {object|null}
 */
export function photoById(state, id) {
  return photoList(state).find((p) => isObj(p) && p.id === id) || null;
}

/**
 * True for a landscape photo (wider than tall). On a tall place (the cover on phones, the frames)
 * only its middle shows.
 * @param {{w: number, h: number}} p
 * @returns {boolean}
 */
export function isLandscape(p) {
  return isObj(p) && Number(p.w) > Number(p.h);
}

function pairOf(state, place) {
  const v = isObj(state[place]) ? state[place] : {};
  return { tall: str(v.tall), wide: str(v.wide) };
}

/**
 * How a photo is used in a place with a phone and a computer photo, as the card shows it:
 * 'none', 'both', 'tall' (phones only) or 'wide' (computers only).
 * @param {object} state
 * @param {'quotePhoto'|'closingPhoto'} place
 * @param {string} id photo id
 * @returns {'none'|'both'|'tall'|'wide'}
 */
export function pairUse(state, place, id) {
  const p = pairOf(state, place);
  const tall = p.tall || p.wide;
  const wide = p.wide || p.tall;
  const onTall = !!id && tall === id;
  const onWide = !!id && wide === id;
  if (onTall && onWide) return 'both';
  if (onTall) return 'tall';
  return onWide ? 'wide' : 'none';
}

/**
 * Sets how a photo is used in a pair place. 'tall' / 'wide' keep the other side's photo; when
 * there is none, the card shows this photo on both (pairUse then reads 'both').
 * @param {object} state mutated
 * @param {'quotePhoto'|'closingPhoto'} place
 * @param {string} id photo id
 * @param {'none'|'both'|'tall'|'wide'} mode
 */
export function setPairUse(state, place, id, mode) {
  if (!PAIR_PLACES.includes(place) || !id) return;
  const p = pairOf(state, place);
  let tall = p.tall || p.wide;
  let wide = p.wide || p.tall;
  if (mode === 'both') {
    tall = id;
    wide = id;
  } else if (mode === 'tall') {
    tall = id;
    if (wide === id) wide = '';
  } else if (mode === 'wide') {
    wide = id;
    if (tall === id) tall = '';
  } else {
    if (tall === id) tall = '';
    if (wide === id) wide = '';
  }
  state[place] = { tall, wide };
}

/**
 * Position of a photo in the cover slideshow (0 = shown first), or -1.
 * @param {object} state
 * @param {string} id
 * @returns {number}
 */
export function coverIndex(state, id) {
  return Array.isArray(state.cover) ? state.cover.indexOf(id) : -1;
}

/**
 * Puts a photo on the cover slideshow (at the end) or takes it off.
 * @param {object} state mutated
 * @param {string} id
 * @param {boolean} on
 * @returns {boolean} false when the slideshow is full (6 photos) — nothing changed then
 */
export function setCover(state, id, on) {
  const cover = (Array.isArray(state.cover) ? state.cover : []).filter((x) => typeof x === 'string');
  const at = cover.indexOf(id);
  if (on) {
    if (at >= 0) return true;
    if (cover.length >= LIMITS.heroPhotos) return false;
    cover.push(id);
  } else if (at >= 0) {
    cover.splice(at, 1);
  }
  state.cover = cover;
  return true;
}

/**
 * Makes a cover photo the first slide (it is also the picture of the link on WhatsApp).
 * @param {object} state mutated
 * @param {string} id
 * @returns {boolean} false when the photo is not on the cover
 */
export function coverFirst(state, id) {
  const at = coverIndex(state, id);
  if (at < 0) return false;
  state.cover.splice(at, 1);
  state.cover.unshift(id);
  return true;
}

/**
 * Makes a photo the bride's or the groom's portrait (replacing another), or clears it.
 * @param {object} state mutated
 * @param {'bride'|'groom'} who
 * @param {string} id
 * @param {boolean} on
 */
export function setPerson(state, who, id, on) {
  if (who !== 'bride' && who !== 'groom') return;
  if (!isObj(state[who])) state[who] = { name: '', father: '', mother: '', parentsLine: '', photo: '' };
  if (on) state[who].photo = id;
  else if (state[who].photo === id) state[who].photo = '';
}

/**
 * Puts a photo in the big frame (replacing another), or takes it out.
 * @param {object} state mutated
 * @param {string} id
 * @param {boolean} on
 */
export function setInvite(state, id, on) {
  if (on) state.invitePhoto = id;
  else if (state.invitePhoto === id) state.invitePhoto = '';
}

/**
 * Moves a photo into an album, or out of the photo gallery ('').
 * @param {object} state mutated
 * @param {string} id
 * @param {string} albumId an album id or ''
 * @returns {boolean} false when the photo or the album does not exist
 */
export function setAlbum(state, id, albumId) {
  const p = photoById(state, id);
  const albums = Array.isArray(state.albums) ? state.albums : [];
  if (!p || (albumId !== '' && !albums.some((a) => isObj(a) && a.id === albumId))) return false;
  p.album = albumId;
  return true;
}

/**
 * The focus point of a photo: [x, y] in % (the part that stays in view when it is cut to fit a
 * frame), or null for the middle.
 * @param {object} state mutated
 * @param {string} id
 * @param {number[]|null} focus
 * @returns {boolean}
 */
export function setFocus(state, id, focus) {
  const p = photoById(state, id);
  if (!p) return false;
  if (!Array.isArray(focus) || focus.length !== 2 || !focus.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    p.focus = null;
    return true;
  }
  const c = (n) => Math.min(100, Math.max(0, Math.round(n)));
  p.focus = [c(focus[0]), c(focus[1])];
  return true;
}

/**
 * Moves a photo one place earlier (-1) or later (+1) in the photo order (the gallery order).
 * @param {object} state mutated
 * @param {string} id
 * @param {-1|1} dir
 * @returns {boolean} false at either end
 */
export function movePhoto(state, id, dir) {
  const list = photoList(state);
  const at = list.findIndex((p) => isObj(p) && p.id === id);
  const to = at + (dir < 0 ? -1 : 1);
  if (at < 0 || to < 0 || to >= list.length) return false;
  const [p] = list.splice(at, 1);
  list.splice(to, 0, p);
  return true;
}

/**
 * Every place a photo is used, as plain flags (for badges and the photo sheet).
 * @param {object} state
 * @param {string} id
 * @returns {{cover: number, bride: boolean, groom: boolean, invite: boolean,
 *            quote: string, closing: string, album: string, inGallery: boolean}}
 */
export function rolesOf(state, id) {
  const p = photoById(state, id);
  const albums = Array.isArray(state.albums) ? state.albums : [];
  const album = p ? str(p.album) : '';
  return {
    cover: coverIndex(state, id),
    bride: !!id && isObj(state.bride) && state.bride.photo === id,
    groom: !!id && isObj(state.groom) && state.groom.photo === id,
    invite: !!id && state.invitePhoto === id,
    quote: pairUse(state, 'quotePhoto', id),
    closing: pairUse(state, 'closingPhoto', id),
    album,
    inGallery: !!album && albums.some((a) => isObj(a) && a.id === album),
  };
}

/**
 * The tall places where a photo is shown (the cover on phones, the portraits, the big frame, the
 * phone side of the blessing and of the last photo) — where a landscape photo loses its sides.
 * @param {object} state
 * @param {string} id
 * @returns {string[]} keys: cover, bride, groom, invite, quote, closing
 */
export function tallPlaces(state, id) {
  const r = rolesOf(state, id);
  const out = [];
  if (r.cover >= 0) out.push('cover');
  if (r.bride) out.push('bride');
  if (r.groom) out.push('groom');
  if (r.invite) out.push('invite');
  if (r.quote === 'both' || r.quote === 'tall') out.push('quote');
  if (r.closing === 'both' || r.closing === 'tall') out.push('closing');
  return out;
}

// the places a removal changes, as plain values (compared and restored by Undo)
function placesOf(state) {
  return {
    cover: Array.isArray(state.cover) ? state.cover.slice() : [],
    invitePhoto: str(state.invitePhoto),
    quotePhoto: pairOf(state, 'quotePhoto'),
    closingPhoto: pairOf(state, 'closingPhoto'),
    bride: isObj(state.bride) ? str(state.bride.photo) : '',
    groom: isObj(state.groom) ? str(state.groom.photo) : '',
  };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function applyPlace(state, key, value) {
  if (key === 'cover') state.cover = value.slice();
  else if (key === 'invitePhoto') state.invitePhoto = value;
  else if (key === 'quotePhoto' || key === 'closingPhoto') state[key] = { tall: value.tall, wide: value.wide };
  else if (isObj(state[key])) state[key].photo = value;
}

/**
 * Removes a photo and every use of it. Returns what Undo needs (or null when it is not there).
 * The media are not touched: delete them only when the removal is final.
 * @param {object} state mutated
 * @param {string} id
 * @returns {{entry: object, index: number, before: object, after: object}|null}
 */
export function removePhoto(state, id) {
  const list = photoList(state);
  const index = list.findIndex((p) => isObj(p) && p.id === id);
  if (index < 0) return null;
  const before = placesOf(state);
  const [entry] = list.splice(index, 1);
  setCover(state, id, false);
  setInvite(state, id, false);
  setPerson(state, 'bride', id, false);
  setPerson(state, 'groom', id, false);
  for (const place of PAIR_PLACES) if (pairUse(state, place, id) !== 'none') setPairUse(state, place, id, 'none');
  return { entry: { ...entry }, index, before, after: placesOf(state) };
}

/**
 * Brings back a removed photo at its place in the order, and its uses where nothing else was
 * chosen meanwhile (a place changed since keeps the new choice).
 * @param {object} state mutated
 * @param {{entry: object, index: number, before: object, after: object}} snap from removePhoto
 * @returns {boolean} false when it is back already, or the card is full
 */
export function restorePhoto(state, snap) {
  if (!snap || !isObj(snap.entry)) return false;
  const list = photoList(state);
  const id = snap.entry.id;
  if (list.some((p) => isObj(p) && p.id === id) || list.length >= LIMITS.photos) return false;
  if (!Array.isArray(state.photos)) state.photos = list;
  const entry = { ...snap.entry };
  const albums = Array.isArray(state.albums) ? state.albums : [];
  if (entry.album && !albums.some((a) => isObj(a) && a.id === entry.album)) entry.album = albums.length ? albums[0].id : '';
  state.photos.splice(Math.min(snap.index, state.photos.length), 0, entry);
  const now = placesOf(state);
  for (const key of Object.keys(snap.before)) {
    if (same(now[key], snap.after[key])) applyPlace(state, key, snap.before[key]);
    else if (key === 'cover' && snap.before.cover.includes(id) && coverIndex(state, id) < 0 && state.cover.length < LIMITS.heroPhotos) {
      state.cover.splice(Math.min(snap.before.cover.indexOf(id), state.cover.length), 0, id);
    }
  }
  // a photo in the restored places that is gone meanwhile is not brought back with it
  const ids = new Set(state.photos.map((p) => p.id));
  state.cover = state.cover.filter((x, i, a) => ids.has(x) && a.indexOf(x) === i).slice(0, LIMITS.heroPhotos);
  if (!ids.has(state.invitePhoto)) state.invitePhoto = '';
  for (const place of PAIR_PLACES) {
    const p = pairOf(state, place);
    state[place] = { tall: ids.has(p.tall) ? p.tall : '', wide: ids.has(p.wide) ? p.wide : '' };
  }
  for (const who of ['bride', 'groom']) if (isObj(state[who]) && !ids.has(state[who].photo)) state[who].photo = '';
  return true;
}

/**
 * Adds a prepared photo under an id that was reserved earlier with newId(state, 'p') (its files are
 * stored under that id before the entry exists, so a saved card never lists a photo whose files
 * are not on the phone). Same rules as state.js addPhotoEntry: the first album, and one album
 * named `firstAlbumTitle` is made when there is none.
 * @param {object} state mutated
 * @param {string} id the reserved photo id
 * @param {{w: number, h: number, sig?: string}} info size of the stored large version
 * @param {string} firstAlbumTitle
 * @returns {object|null} the new entry; null when the card is full or the id is taken
 */
export function attachPhoto(state, id, info, firstAlbumTitle) {
  if (!Array.isArray(state.photos)) state.photos = [];
  if (state.photos.length >= LIMITS.photos || !/^p[0-9]{1,4}$/.test(String(id)) || photoById(state, id)) return null;
  const w = Math.round(Number(info && info.w));
  const h = Math.round(Number(info && info.h));
  if (!(w >= 1 && w <= LIMITS.photoSide && h >= 1 && h <= LIMITS.photoSide)) return null;
  if (!Array.isArray(state.albums)) state.albums = [];
  if (!state.albums.length) state.albums.push({ id: newId(state, 'a'), title: String(firstAlbumTitle || ''), layout: 'grid', note: '' });
  const sig = info && typeof info.sig === 'string' && /^[0-9]{1,15}-[0-9]{1,16}$/.test(info.sig) ? info.sig : '';
  const entry = { id, w, h, album: state.albums[0].id, focus: null, sig };
  state.photos.push(entry);
  return entry;
}

/**
 * Adds an empty album at the end (a title is typed next).
 * @param {object} state mutated
 * @returns {object|null} the album, or null when 6 albums exist
 */
export function addAlbum(state) {
  if (!Array.isArray(state.albums)) state.albums = [];
  if (state.albums.length >= LIMITS.albums) return null;
  const album = { id: newId(state, 'a'), title: '', layout: 'grid', note: '' };
  state.albums.push(album);
  return album;
}

/**
 * Removes an album; its photos move to the first album left (or out of the gallery when none is
 * left). Returns what Undo needs, or null.
 * @param {object} state mutated
 * @param {string} albumId
 * @returns {{album: object, index: number, moved: string[], to: string}|null}
 */
export function removeAlbum(state, albumId) {
  const albums = Array.isArray(state.albums) ? state.albums : [];
  const index = albums.findIndex((a) => isObj(a) && a.id === albumId);
  if (index < 0) return null;
  const [album] = albums.splice(index, 1);
  const to = albums.length ? albums[0].id : '';
  const moved = [];
  for (const p of photoList(state)) {
    if (isObj(p) && p.album === albumId) {
      p.album = to;
      moved.push(p.id);
    }
  }
  return { album: { ...album }, index, moved, to };
}

/**
 * Brings a removed album back with the photos that moved out of it (those still where they went).
 * @param {object} state mutated
 * @param {{album: object, index: number, moved: string[], to: string}} snap from removeAlbum
 * @returns {boolean}
 */
export function restoreAlbum(state, snap) {
  if (!snap || !isObj(snap.album)) return false;
  if (!Array.isArray(state.albums)) state.albums = [];
  if (state.albums.some((a) => isObj(a) && a.id === snap.album.id) || state.albums.length >= LIMITS.albums) return false;
  state.albums.splice(Math.min(snap.index, state.albums.length), 0, { ...snap.album });
  const moved = new Set(snap.moved);
  for (const p of photoList(state)) if (isObj(p) && moved.has(p.id) && p.album === snap.to) p.album = snap.album.id;
  return true;
}
