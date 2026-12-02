/* Wedding Card Maker — file type detection from the first bytes (CORE-1).
   The server mirrors AUDIO_OK / AUDIO_TYPE and these magic-byte rules (SPEC §9.1). */

/** Song formats a card may use (they play on iPhones and Android phones). */
export const AUDIO_OK = Object.freeze(['mp3', 'm4a', 'aac']);

/** The only MIME types used for songs in the state, in Blobs and in uploads. */
export const AUDIO_TYPE = Object.freeze({ mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac' });

const AUDIO_NAMES = ['mp3', 'aac', 'm4a', 'ogg', 'wav', 'webm', 'opus'];
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);

function toBytes(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}

function ascii(b, at, text) {
  if (b.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

function fourCC(b, at) {
  return b.length >= at + 4 ? String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]) : '';
}

// HEIF family: 'mif1'/'msf1' files are HEIC unless a compatible brand says AVIF
function heifKind(b) {
  const major = fourCC(b, 8);
  if (HEIC_BRANDS.has(major)) return 'heic';
  if (major !== 'mif1' && major !== 'msf1') return null;
  const boxSize = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  const end = Math.min(b.length, boxSize || b.length, 64);
  for (let at = 16; at + 4 <= end; at += 4) {
    const brand = fourCC(b, at);
    if (brand === 'avif' || brand === 'avis') return null;
  }
  return 'heic';
}

/**
 * Detects an image format from its first bytes.
 * @param {Uint8Array|ArrayBuffer} bytes at least the first 32 bytes of the file
 * @returns {'jpeg'|'png'|'webp'|'gif'|'heic'|null}
 */
export function sniffImage(bytes) {
  const b = toBytes(bytes);
  if (!b || b.length < 4) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  if (b[0] === 0x89 && ascii(b, 1, 'PNG\r\n\x1a\n')) return 'png';
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return 'gif';
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'webp';
  if (ascii(b, 4, 'ftyp')) return heifKind(b);
  return null;
}

// "OpusHead" inside the first Ogg page means Opus, otherwise (usually) Vorbis
function oggIsOpus(b) {
  let end = Math.min(b.length, 512);
  if (b.length >= 27) {
    const segments = b[26];
    if (b.length >= 27 + segments) {
      let body = 0;
      for (let i = 0; i < segments; i++) body += b[27 + i];
      end = Math.min(b.length, 27 + segments + body);
    }
  }
  for (let i = 0; i + 8 <= end; i++) if (b[i] === 0x4f && ascii(b, i, 'OpusHead')) return true;
  return false;
}

/**
 * Detects a song's format from its first bytes (SPEC §9.1), falling back to the file-name
 * extension when the bytes are not recognised and the extension is one of these names.
 * Only 'mp3', 'm4a' and 'aac' are accepted for cards (see AUDIO_OK).
 * @param {Uint8Array|ArrayBuffer} bytes at least the first few KB of the file
 * @param {string} [fileName]
 * @returns {'mp3'|'aac'|'m4a'|'ogg'|'wav'|'webm'|'opus'|null}
 */
export function sniffAudio(bytes, fileName) {
  const b = toBytes(bytes);
  if (b && b.length >= 4) {
    if (ascii(b, 0, 'ID3')) return 'mp3';
    if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0 && ((b[1] >> 1) & 3) !== 0) return 'mp3';
    if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'aac';
    if (ascii(b, 4, 'ftyp')) return 'm4a';
    if (ascii(b, 0, 'OggS')) return oggIsOpus(b) ? 'opus' : 'ogg';
    if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return 'wav';
    if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  }
  const m = /\.([a-z0-9]{2,5})$/i.exec(String(fileName == null ? '' : fileName));
  const ext = m ? m[1].toLowerCase() : '';
  return AUDIO_NAMES.includes(ext) ? ext : null;
}
