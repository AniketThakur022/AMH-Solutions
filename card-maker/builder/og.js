/* Wedding Card Maker — link-preview picture and ornament tint (CORE-1, SPEC §6, §9.1).
   makeOgImage makes the 1200×630 og.jpg that WhatsApp shows when the link is sent. */

const OG_W = 1200;
const OG_H = 630;
const OG_MAX_BYTES = 250 * 1024;
const QUALITIES = [0.8, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2];

// decodes a photo: createImageBitmap where available, else an <img> (both respect EXIF orientation)
async function decode(blob) {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      return { source: bmp, w: bmp.width, h: bmp.height, done: () => bmp.close() };
    } catch (e) { /* fall back to <img> */ }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    await img.decode();
    return { source: img, w: img.naturalWidth, h: img.naturalHeight, done: () => {} };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function toJpeg(canvas, quality) {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', quality));
}

function clampFocus(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(100, Math.max(0, v)) : fallback;
}

// draws `pic` to cover the canvas, keeping the focus point (in % of the photo) as central as possible
function coverDraw(ctx, pic, focus) {
  const scale = Math.max(OG_W / pic.w, OG_H / pic.h);
  const dw = pic.w * scale;
  const dh = pic.h * scale;
  const fx = clampFocus(Array.isArray(focus) ? focus[0] : undefined, 50) / 100;
  const fy = clampFocus(Array.isArray(focus) ? focus[1] : undefined, 40) / 100;
  const x = Math.min(0, Math.max(OG_W - dw, OG_W / 2 - fx * dw));
  const y = Math.min(0, Math.max(OG_H - dh, OG_H / 2 - fy * dh));
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(pic.source, x, y, dw, dh);
}

async function smallestUnder(canvas, max) {
  for (const q of QUALITIES) {
    const b = await toJpeg(canvas, q);
    if (b && b.size <= max) return b;
  }
  return null;
}

/**
 * Makes the 1200×630 JPEG link-preview picture (og.jpg): a cover crop around `focus`
 * (percent [x, y], default [50, 40]), saved with JPEG quality 0.8, then lower in steps until
 * it is at most 250 KB. A very busy photo is softened before giving up; the result is always
 * ≤ 250 KB. Throws a friendly Error when the photo cannot be opened.
 * @param {Blob} blob a JPEG/PNG/WebP photo
 * @param {[number, number]|null} [focus]
 * @returns {Promise<Blob>} image/jpeg
 */
export async function makeOgImage(blob, focus) {
  let pic;
  try {
    pic = await decode(blob);
  } catch (e) {
    throw new Error('The photo for the link preview could not be opened.');
  }
  const canvas = document.createElement('canvas');
  canvas.width = OG_W;
  canvas.height = OG_H;
  const ctx = canvas.getContext('2d');
  try {
    ctx.fillStyle = '#4E1016';
    ctx.fillRect(0, 0, OG_W, OG_H);
    coverDraw(ctx, pic, focus);
    let out = await smallestUnder(canvas, OG_MAX_BYTES);
    if (!out) {
      // soften: draw at half size and scale back up (removes fine noise, keeps the picture)
      const half = document.createElement('canvas');
      half.width = OG_W / 2;
      half.height = OG_H / 2;
      half.getContext('2d').drawImage(canvas, 0, 0, half.width, half.height);
      ctx.drawImage(half, 0, 0, OG_W, OG_H);
      half.width = half.height = 0;
      out = await smallestUnder(canvas, OG_MAX_BYTES);
    }
    if (!out) {
      ctx.fillRect(0, 0, OG_W, OG_H);                   // last resort: a plain card colour
      out = await toJpeg(canvas, 0.8);
    }
    if (!out) throw new Error('The link preview picture could not be made.');
    return out.type === 'image/jpeg' ? out : new Blob([out], { type: 'image/jpeg' });
  } finally {
    pic.done();
    canvas.width = canvas.height = 0;
  }
}

/**
 * Recolours the ink mandala: every "#8A2A24" (any letter case) becomes `color`.
 * An invalid colour (not #rrggbb) leaves the SVG unchanged.
 * @param {string} svgText contents of engine/ornaments/mandala-ink.svg
 * @param {string} color '#rrggbb' (the template's `ink`)
 * @returns {string}
 */
export function tintInk(svgText, color) {
  const text = String(svgText == null ? '' : svgText);
  if (typeof color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(color)) return text;
  return text.replace(/#8a2a24/gi, color);
}
