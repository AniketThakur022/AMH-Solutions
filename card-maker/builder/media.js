/* Wedding Card Maker — photos and songs on the phone (CORE-2, SPEC §9.2, §10.5, §10.6).
   processPhoto() turns a picked photo into the three stored sizes (240 / 800 / 1600 px long
   edge, JPEG, upright, never upscaled). Photos are decoded strictly one at a time and every
   bitmap and canvas is released at once — a 50-megapixel photo must not crash a phone.
   inspectAudio() checks a song (type by its bytes, size, length); wakeLock() keeps the screen
   on while long work runs. */

import { sniffImage, sniffAudio, AUDIO_OK, AUDIO_TYPE } from './sniff.js';
import { LIMITS } from './state.js';

const MB = 1024 * 1024;
const EDGE = { l: 1600, s: 800, t: 240 };
const QUALITY = 0.85;
const LOWER_QUALITIES = [0.75, 0.65, 0.55, 0.45, 0.35];
// the server takes -1600.jpg ≤ 4 MB and -800.jpg ≤ 1.5 MB; stay well below either way of counting a MB
const MAX_BYTES = { l: 3.5 * MB, s: 1.2 * MB, t: 256 * 1024 };
const MAX_PIXELS = 120e6;            // bigger photos need more memory to open than a phone can spare
const HEAD_BYTES = 512 * 1024;       // enough for the JPEG headers (EXIF with its own thumbnail, ICC …)
const AUDIO_HEAD_BYTES = 4096;
const METADATA_TIMEOUT_MS = 8000;

const PHOTO_MSG = {
  heic: "This photo is in the iPhone HEIC format, which can't be opened here. Send it to yourself on WhatsApp as a photo, then add it again.",
  unsupported: 'This file is not a photo that can be used. Please choose a JPEG or PNG photo.',
  decode: 'This photo could not be opened — it may be damaged. Please choose another photo.',
  tooBig: 'This photo is too large to prepare on this phone. Send it to yourself on WhatsApp as a photo (that makes it smaller), then add it again.',
};
const SONG_MSG = {
  iphone: 'This type of song file does not play on many iPhones. Please choose an MP3.',
  notSong: 'This file is not a song that can be used. Please choose an MP3.',
  unreadable: 'This song file could not be read. Please choose it again.',
};

/** A photo that cannot be used: `code` 'heic' | 'unsupported' | 'decode', `message` friendly (shown as is). */
export class PhotoError extends Error {
  /**
   * @param {'heic'|'unsupported'|'decode'} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'PhotoError';
    this.code = code;
  }
}

const noop = () => {};

/* ------------------------------------------------------------------ one photo at a time */

let photoQueue = Promise.resolve();

function enqueue(job) {
  const run = photoQueue.then(job, job);
  photoQueue = run.then(noop, noop);
  return run;
}

/* ------------------------------------------------------------------ reading image headers */

const u16be = (b, o) => (b[o] << 8) | b[o + 1];
const u16le = (b, o) => b[o] | (b[o + 1] << 8);
const u24le = (b, o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16);
const u32be = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;

function ascii(b, at, text) {
  if (b.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

// EXIF orientation (1–8) from a TIFF header starting at `tiff`; 1 when absent or unreadable
function exifOrientation(b, tiff, end) {
  if (tiff + 8 > end) return 1;
  const little = b[tiff] === 0x49 && b[tiff + 1] === 0x49;
  if (!little && !(b[tiff] === 0x4d && b[tiff + 1] === 0x4d)) return 1;
  const r16 = (o) => (little ? u16le(b, o) : u16be(b, o));
  const r32 = (o) => (little ? (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0 : u32be(b, o));
  if (r16(tiff + 2) !== 42) return 1;
  const ifd = tiff + r32(tiff + 4);
  if (ifd + 2 > end) return 1;
  const count = r16(ifd);
  for (let k = 0; k < count && k < 512; k++) {
    const e = ifd + 2 + k * 12;
    if (e + 12 > end) break;
    if (r16(e) === 0x0112) {
      const v = r16(e + 8);
      return v >= 1 && v <= 8 ? v : 1;
    }
  }
  return 1;
}

const isSof = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

// {w, h, orientation} of a JPEG from its markers (stored size, before orientation)
function jpegInfo(b) {
  let i = 2;
  let orientation = 1;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xd9 || marker === 0xda) return null;
    const len = u16be(b, i + 2);
    if (len < 2) return null;
    const seg = i + 4;
    const end = Math.min(b.length, seg + len - 2);
    if (marker === 0xe1 && orientation === 1 && ascii(b, seg, 'Exif\u0000\u0000')) orientation = exifOrientation(b, seg + 6, end);
    if (isSof(marker)) {
      if (seg + 5 > b.length) return null;
      const h = u16be(b, seg + 1);
      const w = u16be(b, seg + 3);
      return w && h ? { w, h, orientation } : null;
    }
    i = seg + len - 2;
  }
  return null;
}

function webpInfo(b) {
  if (ascii(b, 12, 'VP8X') && b.length >= 30) return { w: 1 + u24le(b, 24), h: 1 + u24le(b, 27), orientation: 1 };
  if (ascii(b, 12, 'VP8L') && b.length >= 25 && b[20] === 0x2f) {
    const w = 1 + (b[21] | ((b[22] & 0x3f) << 8));
    const h = 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10));
    return { w, h, orientation: 1 };
  }
  if (ascii(b, 12, 'VP8 ') && b.length >= 30) return { w: u16le(b, 26) & 0x3fff, h: u16le(b, 28) & 0x3fff, orientation: 1 };
  return null;
}

// stored size and orientation from the first bytes, or null when unknown
function imageInfo(b, kind) {
  let info = null;
  if (kind === 'jpeg') info = jpegInfo(b);
  else if (kind === 'png' && b.length >= 24 && ascii(b, 12, 'IHDR')) info = { w: u32be(b, 16), h: u32be(b, 20), orientation: 1 };
  else if (kind === 'gif' && b.length >= 10) info = { w: u16le(b, 6), h: u16le(b, 8), orientation: 1 };
  else if (kind === 'webp') info = webpInfo(b);
  return info && info.w > 0 && info.h > 0 ? info : null;
}

/* ------------------------------------------------------------------ canvases */

function shrink(canvas) {
  if (canvas) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

function newCanvas(w, h, readBack = false) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', readBack ? { willReadFrequently: true } : undefined);
  if (!ctx) {
    shrink(c);
    throw new Error('canvas unavailable');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return { c, ctx };
}

// canvas transform that turns an image drawn at (0, 0, w, h) in stored orientation upright
function orientTransform(ctx, o, w, h) {
  const m = {
    2: [-1, 0, 0, 1, w, 0], 3: [-1, 0, 0, -1, w, h], 4: [1, 0, 0, -1, 0, h],
    5: [0, 1, 1, 0, 0, 0], 6: [0, 1, -1, 0, h, 0], 7: [0, -1, -1, 0, h, w], 8: [0, -1, 1, 0, 0, w],
  }[o] || [1, 0, 0, 1, 0, 0];
  ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5]);
}

// draws a decoded picture upright, scaled to fit maxEdge (never upscaled), on a white canvas
function drawUpright(pic, o, maxEdge) {
  if (!(pic.w > 0 && pic.h > 0)) throw new Error('empty image');
  const swap = o >= 5;
  const uw = swap ? pic.h : pic.w;
  const uh = swap ? pic.w : pic.h;
  const scale = Math.min(1, maxEdge / Math.max(uw, uh));
  const cw = Math.max(1, Math.round(uw * scale));
  const ch = Math.max(1, Math.round(uh * scale));
  const { c, ctx } = newCanvas(cw, ch);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, cw, ch);
  orientTransform(ctx, o, swap ? ch : cw, swap ? cw : ch);
  ctx.drawImage(pic.source, 0, 0, swap ? ch : cw, swap ? cw : ch);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  return c;
}

function scaledCopy(src, maxEdge) {
  return drawUpright({ source: src, w: src.width, h: src.height }, 1, maxEdge);
}

function canvasBlob(canvas, quality) {
  return new Promise((resolve) => {
    try {
      canvas.toBlob((b) => resolve(b), 'image/jpeg', quality);
    } catch (e) {
      resolve(null);
    }
  });
}

// JPEG at quality 0.85, lower in steps while it is bigger than maxBytes
async function toJpeg(canvas, maxBytes) {
  let blob = null;
  for (const q of [QUALITY, ...LOWER_QUALITIES]) {
    blob = await canvasBlob(canvas, q);
    if (!blob || blob.size <= maxBytes) break;
  }
  if (!blob || blob.type !== 'image/jpeg') throw new Error('JPEG encoding failed');
  return blob;
}

/* ------------------------------------------------------------------ decoding (feature-detected once) */

// 32×16 JPEG, left half red, right half blue, with EXIF orientation 6 (shown upright as 16×32, red on top)
const EXIF_ROTATE_90 = new Uint8Array([
  0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
  0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

async function orientationSample() {
  const { c, ctx } = newCanvas(32, 16);
  ctx.fillStyle = '#ff0000';
  ctx.fillRect(0, 0, 16, 16);
  ctx.fillStyle = '#0000ff';
  ctx.fillRect(16, 0, 16, 16);
  const jpeg = await canvasBlob(c, 0.95);
  shrink(c);
  if (!jpeg) return null;
  const bytes = new Uint8Array(await jpeg.arrayBuffer());
  return new Blob([bytes.subarray(0, 2), EXIF_ROTATE_90, bytes.subarray(2)], { type: 'image/jpeg' });
}

// 'upright' (red above blue), 'stored' (red left of blue) or '' for a decoded probe picture
function probeLayout(source, w, h) {
  const { c, ctx } = newCanvas(w, h, true);
  try {
    ctx.drawImage(source, 0, 0, w, h);
    const px = (x, y) => ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data;
    const red = (p) => p[0] > 150 && p[1] < 100 && p[2] < 100;
    const blue = (p) => p[2] > 150 && p[0] < 100 && p[1] < 100;
    if (h > w && red(px(w / 2, h / 4)) && blue(px(w / 2, (3 * h) / 4))) return 'upright';
    if (w > h && red(px(w / 4, h / 2)) && blue(px((3 * w) / 4, h / 2))) return 'stored';
    return '';
  } catch (e) {
    return '';
  } finally {
    shrink(c);
  }
}

async function bitmapLayout(sample, opts) {
  const bmp = await createImageBitmap(sample, opts);
  try {
    return { w: bmp.width, h: bmp.height, layout: probeLayout(bmp, bmp.width, bmp.height) };
  } finally {
    bmp.close();
  }
}

async function loadImg(blob) {
  const url = URL.createObjectURL(blob);
  const img = new Image();
  img.decoding = 'async';
  const done = () => {
    img.removeAttribute('src');
    URL.revokeObjectURL(url);
  };
  try {
    img.src = url;
    await img.decode();
  } catch (e) {
    done();
    throw e;
  }
  return { source: img, w: img.naturalWidth, h: img.naturalHeight, done };
}

async function probeCaps() {
  const caps = { bitmap: typeof createImageBitmap === 'function', bitmapUpright: true, resizeUpright: false, resizeStored: false, imgUpright: true };
  let sample = null;
  try { sample = await orientationSample(); } catch (e) { sample = null; }
  if (!sample) return caps;
  if (caps.bitmap) {
    try {
      const full = await bitmapLayout(sample);
      caps.bitmap = full.layout !== '';
      caps.bitmapUpright = full.layout === 'upright';
    } catch (e) {
      caps.bitmap = false;
    }
  }
  if (caps.bitmap) {
    const want = caps.bitmapUpright ? [8, 16, 'upright'] : [16, 8, 'stored'];
    try {
      const r = await bitmapLayout(sample, { resizeWidth: want[0], resizeHeight: want[1], resizeQuality: 'high' });
      const ok = r.w === want[0] && r.h === want[1] && r.layout === want[2];
      if (caps.bitmapUpright) caps.resizeUpright = ok;
      else caps.resizeStored = ok;
    } catch (e) { /* resize options not supported */ }
  }
  try {
    const img = await loadImg(sample);
    caps.imgUpright = !(img.w === 32 && img.h === 16);
    img.done();
  } catch (e) { /* keep the default */ }
  return caps;
}

let capsJob = null;
function capabilities() {
  if (!capsJob) capsJob = probeCaps();
  return capsJob;
}

// decodes straight to the target size (JPEG only, where the orientation is known from EXIF)
async function resizedDecode(file, info, maxEdge, caps) {
  const o = info.orientation;
  const swap = o >= 5;
  const uw = swap ? info.h : info.w;
  const uh = swap ? info.w : info.h;
  const scale = Math.min(1, maxEdge / Math.max(uw, uh));
  const tw = Math.max(1, Math.round(uw * scale));
  const th = Math.max(1, Math.round(uh * scale));
  const upright = caps.resizeUpright;
  const rw = upright || !swap ? tw : th;
  const rh = upright || !swap ? th : tw;
  const bmp = await createImageBitmap(file, { resizeWidth: rw, resizeHeight: rh, resizeQuality: 'high' });
  try {
    if (bmp.width !== rw || bmp.height !== rh) throw new Error('unexpected bitmap size');
    return drawUpright({ source: bmp, w: rw, h: rh }, upright ? 1 : o, maxEdge);
  } finally {
    bmp.close();
  }
}

async function fullDecode(file, caps) {
  if (caps.bitmap) {
    try {
      const bmp = await createImageBitmap(file);
      return { source: bmp, w: bmp.width, h: bmp.height, upright: caps.bitmapUpright, done: () => bmp.close() };
    } catch (e) { /* try an <img> */ }
  }
  const img = await loadImg(file);
  return { ...img, upright: caps.imgUpright };
}

// the photo upright on a canvas, scaled to fit maxEdge; throws when it cannot be decoded
async function renderUpright(file, kind, info, maxEdge) {
  const caps = await capabilities();
  if (kind === 'jpeg' && info && caps.bitmap && (caps.resizeUpright || caps.resizeStored)) {
    try {
      return await resizedDecode(file, info, maxEdge, caps);
    } catch (e) { /* fall back to a full decode */ }
  }
  const pic = await fullDecode(file, caps);
  try {
    return drawUpright(pic, pic.upright ? 1 : (info ? info.orientation : 1), maxEdge);
  } finally {
    pic.done();
  }
}

// checks a picked file and reads its header; throws PhotoError for files that cannot be used
async function openPhoto(file) {
  if (!(file instanceof Blob) || !file.size) throw new PhotoError('unsupported', PHOTO_MSG.unsupported);
  let head;
  try {
    head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  } catch (e) {
    throw new PhotoError('decode', PHOTO_MSG.decode);
  }
  const kind = sniffImage(head);
  if (!kind) throw new PhotoError('unsupported', PHOTO_MSG.unsupported);
  const info = imageInfo(head, kind);
  if (info && info.w * info.h > MAX_PIXELS) throw new PhotoError('decode', PHOTO_MSG.tooBig);
  return { kind, info };
}

async function decodeTo(file, maxEdge) {
  const { kind, info } = await openPhoto(file);
  try {
    return await renderUpright(file, kind, info, maxEdge);
  } catch (e) {
    throw kind === 'heic' ? new PhotoError('heic', PHOTO_MSG.heic) : new PhotoError('decode', PHOTO_MSG.decode);
  }
}

function sigOf(file) {
  const size = Math.max(0, Math.floor(file.size));
  const lm = typeof file.lastModified === 'number' && Number.isFinite(file.lastModified) && file.lastModified > 0 ? Math.floor(file.lastModified) : 0;
  return size + '-' + lm;
}

async function preparePhoto(file) {
  const l = await decodeTo(file, EDGE.l);
  const canvases = [l];
  try {
    const s = scaledCopy(l, EDGE.s);
    canvases.push(s);
    const t = scaledCopy(s, EDGE.t);
    canvases.push(t);
    const large = await toJpeg(l, MAX_BYTES.l);
    const small = await toJpeg(s, MAX_BYTES.s);
    const thumb = await toJpeg(t, MAX_BYTES.t);
    return { w: l.width, h: l.height, t: thumb, s: small, l: large, sig: sigOf(file) };
  } catch (e) {
    throw e instanceof PhotoError ? e : new PhotoError('decode', PHOTO_MSG.decode);
  } finally {
    for (const c of canvases) shrink(c);
  }
}

/**
 * Prepares a picked photo: three upright JPEG versions (quality ≈ 0.85) — `t` 240 px, `s` 800 px
 * and `l` 1600 px on the long edge, each never larger than the original — plus `w`/`h` (size
 * of `l`) and `sig` ("<size>-<lastModified>" of the file, for spotting duplicates).
 * EXIF orientation is respected; transparent parts become white. Calls are queued: only one
 * photo is decoded at a time, and every bitmap and canvas is released right after use.
 * Throws PhotoError 'heic' (iPhone format this browser cannot open), 'unsupported' (not a
 * photo) or 'decode' (damaged, or too large to open on a phone).
 * @param {Blob|File} file
 * @returns {Promise<{w: number, h: number, t: Blob, s: Blob, l: Blob, sig: string}>}
 */
export function processPhoto(file) {
  return enqueue(() => preparePhoto(file));
}

/**
 * A 240 px (long edge) JPEG thumbnail of a photo (queued like processPhoto).
 * Throws PhotoError when the picture cannot be opened.
 * @param {Blob} blob
 * @returns {Promise<Blob>} image/jpeg
 */
export function makeThumb(blob) {
  return enqueue(async () => {
    const c = await decodeTo(blob, EDGE.t);
    try {
      return await toJpeg(c, MAX_BYTES.t);
    } catch (e) {
      throw new PhotoError('decode', PHOTO_MSG.decode);
    } finally {
      shrink(c);
    }
  });
}

/**
 * Creates the missing thumbnails (`photo:<id>:t`) of a card from its 800 px versions, one at a
 * time (after importing a backup or opening a published card). Photos without a `:s` version
 * are skipped. `onEach(id, done, total)` is called after each photo.
 * @param {object} state card state (its `photos`)
 * @param {{has: Function, get: Function, set: Function}} media the card's MediaStore
 * @param {(id: string, done: number, total: number) => void} [onEach]
 * @returns {Promise<{made: number, failed: number, total: number}>}
 */
export async function ensureThumbs(state, media, onEach) {
  const photos = state && Array.isArray(state.photos) ? state.photos : [];
  const todo = photos.filter((p) => p && typeof p.id === 'string' && media.has('photo:' + p.id + ':s') && !media.has('photo:' + p.id + ':t'));
  let made = 0;
  let failed = 0;
  for (let i = 0; i < todo.length; i++) {
    const id = todo[i].id;
    try {
      const small = await media.get('photo:' + id + ':s');
      if (!small) throw new Error('missing');
      if (await media.set('photo:' + id + ':t', await makeThumb(small))) made++;
      else failed++;
    } catch (e) {
      failed++;
    }
    if (typeof onEach === 'function') {
      try { onEach(id, i + 1, todo.length); } catch (e) { /* a broken callback never stops the work */ }
    }
  }
  return { made, failed, total: todo.length };
}

/* ------------------------------------------------------------------ songs */

function songSizeText(size) {
  const mb = size / MB;
  return String(mb >= 100 ? Math.ceil(mb) : Math.ceil(mb * 10) / 10);
}

// the song's length from an <audio> element; null when it cannot be read within 8 s
function audioDuration(file, type) {
  return new Promise((resolve) => {
    let audio = null;
    let url = '';
    let timer = null;
    let settled = false;
    const finish = (d) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (audio) {
        try {
          audio.removeAttribute('src');
          audio.load();
        } catch (e) { /* ignore */ }
      }
      if (url) URL.revokeObjectURL(url);
      resolve(typeof d === 'number' && Number.isFinite(d) && d > 0 ? d : null);
    };
    try {
      audio = document.createElement('audio');
      audio.preload = 'metadata';
      audio.muted = true;
      // some MP3s report Infinity first and the real length in a later durationchange
      const known = () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) finish(audio.duration);
      };
      audio.addEventListener('loadedmetadata', known);
      audio.addEventListener('durationchange', known);
      audio.addEventListener('error', () => finish(null));
      timer = setTimeout(() => finish(null), METADATA_TIMEOUT_MS);
      url = URL.createObjectURL(file.type === type ? file : new Blob([file], { type }));
      audio.src = url;
    } catch (e) {
      finish(null);
    }
  });
}

/**
 * Checks a picked song: its type by the first bytes (sniff.js — only mp3, m4a and aac play
 * everywhere), its size (≤ 15 MB) and its length. The length comes from an <audio> element;
 * if that takes longer than 8 s or fails, `duration` is null and the song is still ok.
 * Not ok → `message` says what to do (SPEC §10.6 wording).
 * @param {Blob|File} file
 * @returns {Promise<{ok: boolean, ext: string, type: string, size: number, duration: number|null, message?: string}>}
 */
export async function inspectAudio(file) {
  const fail = (message, ext = '', size = 0) => ({ ok: false, ext, type: AUDIO_TYPE[ext] || '', size, duration: null, message });
  if (!(file instanceof Blob)) return fail(SONG_MSG.notSong);
  const size = file.size;
  if (!size) return fail(SONG_MSG.notSong, '', 0);
  let head;
  try {
    head = new Uint8Array(await file.slice(0, AUDIO_HEAD_BYTES).arrayBuffer());
  } catch (e) {
    return fail(SONG_MSG.unreadable, '', size);
  }
  const ext = sniffAudio(head, typeof file.name === 'string' ? file.name : '');
  if (!ext) return fail(SONG_MSG.notSong, '', size);
  if (!AUDIO_OK.includes(ext)) return fail(SONG_MSG.iphone, ext, size);
  if (size > LIMITS.musicBytes) {
    return fail('This song is ' + songSizeText(size) + ' MB. It must be under 15 MB — an MP3 of a 4-minute song is usually 4–8 MB.', ext, size);
  }
  const type = AUDIO_TYPE[ext];
  return { ok: true, ext, type, size, duration: await audioDuration(file, type) };
}

/* ------------------------------------------------------------------ screen wake lock */

const lock = { holders: 0, sentinel: null, pending: false, listening: false };

function acquireLock() {
  const wl = typeof navigator !== 'undefined' ? navigator.wakeLock : null;
  if (!wl || typeof wl.request !== 'function' || lock.sentinel || lock.pending) return;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
  lock.pending = true;
  let req;
  try {
    req = Promise.resolve(wl.request('screen'));
  } catch (e) {
    lock.pending = false;
    return;
  }
  req.then((s) => {
    lock.pending = false;
    if (!s) return;
    if (lock.holders === 0) {
      Promise.resolve(s.release()).catch(noop);
      return;
    }
    lock.sentinel = s;
    if (typeof s.addEventListener === 'function') s.addEventListener('release', () => { if (lock.sentinel === s) lock.sentinel = null; });
  }, () => { lock.pending = false; });
}

function dropLock() {
  const s = lock.sentinel;
  lock.sentinel = null;
  if (s) {
    try { Promise.resolve(s.release()).catch(noop); } catch (e) { /* ignore */ }
  }
}

/**
 * Keeps the screen on while long work runs (preparing photos, sending a card). Returns the
 * function that ends it — also reachable as `.release()`; calling it twice is harmless.
 * Several holders share one lock; it is taken again when the page becomes visible again.
 * Does nothing where the Screen Wake Lock API is missing or refused.
 * @returns {Function & {release: Function}}
 */
export function wakeLock() {
  let released = false;
  lock.holders++;
  if (!lock.listening && typeof document !== 'undefined') {
    lock.listening = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && lock.holders > 0) acquireLock();
    });
  }
  acquireLock();
  const release = () => {
    if (released) return;
    released = true;
    lock.holders = Math.max(0, lock.holders - 1);
    if (lock.holders === 0) dropLock();
  };
  release.release = release;
  return release;
}
