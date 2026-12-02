/* Wedding Card Maker — zip writer and reader (CORE-1, SPEC §6, §9.1).
   createZip writes STORE (uncompressed) archives with UTF-8 names; the Blob is built
   from parts, so photos and songs stay as Blobs (no giant byte array).
   openZip reads the central directory and decompresses entries lazily (STORE, or DEFLATE
   via DecompressionStream('deflate-raw')), with an output cap that aborts — declared sizes
   are never trusted. */

/** A zip problem with a friendly `message` and a `code`: not_zip, too_many, unsupported, repacked, too_large, damaged, not_found, bad_name. */
export class ZipError extends Error {
  /**
   * @param {string} code
   * @param {string} message friendly sentence, shown as is
   */
  constructor(code, message) {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

const NOT_ZIP = 'This file is not a backup copy (.zip) from the Wedding Card Maker. Please choose the .zip file you saved.';
const REPACKED = 'This backup was re-packed on another device. Please open the original .zip you downloaded.';
const DAMAGED = 'This backup copy is damaged. Please choose the original .zip file you saved.';
const MAX_ENTRIES = 500;
const MAX_WRITE_ENTRIES = 65535;
const DEFAULT_READ_CAP = 50 * 1024 * 1024;
const MAX_CENTRAL_BYTES = 2 * 1024 * 1024;     // 500 entries with generous extra fields

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crcUpdate(crc, bytes) {
  let c = ~crc;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

/**
 * CRC-32 (the zip checksum) of some bytes.
 * @param {Uint8Array} bytes
 * @returns {number} unsigned 32-bit value
 */
export function crc32(bytes) {
  return crcUpdate(0, bytes);
}

// CRC of a Blob, read chunk by chunk (never the whole entry at once when streams exist)
async function crcOfBlob(blob) {
  if (typeof blob.stream === 'function') {
    const reader = blob.stream().getReader();
    let crc = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return crc;
      crc = crcUpdate(crc, value);
    }
  }
  return crcUpdate(0, new Uint8Array(await blob.arrayBuffer()));
}

function dosDateTime(d) {
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  return {
    date: ((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
  };
}

// names written or read must be plain relative paths
function unsafeName(name) {
  return !name || name.includes('..') || name.startsWith('/') || name.includes('\\') || name.includes('\u0000');
}

function hiddenName(name) {
  const parts = name.split('/');
  const base = parts[parts.length - 1];
  return parts.includes('__MACOSX') || base.startsWith('._') || base === '.DS_Store' || base === 'Thumbs.db';
}

function header(size, fields) {
  const buf = new Uint8Array(size);
  const dv = new DataView(buf.buffer);
  for (const [at, bytes, value] of fields) {
    if (bytes === 2) dv.setUint16(at, value, true);
    else dv.setUint32(at, value, true);
  }
  return buf;
}

const UTF8_FLAG = 0x0800;

function localHeader(nameBytes, crc, size, dt) {
  const h = header(30 + nameBytes.length, [
    [0, 4, 0x04034b50], [4, 2, 20], [6, 2, UTF8_FLAG], [8, 2, 0], [10, 2, dt.time], [12, 2, dt.date],
    [14, 4, crc], [18, 4, size], [22, 4, size], [26, 2, nameBytes.length], [28, 2, 0],
  ]);
  h.set(nameBytes, 30);
  return h;
}

function centralHeader(nameBytes, crc, size, dt, offset) {
  const h = header(46 + nameBytes.length, [
    [0, 4, 0x02014b50], [4, 2, 20], [6, 2, 20], [8, 2, UTF8_FLAG], [10, 2, 0], [12, 2, dt.time], [14, 2, dt.date],
    [16, 4, crc], [20, 4, size], [24, 4, size], [28, 2, nameBytes.length], [30, 2, 0], [32, 2, 0],
    [34, 2, 0], [36, 2, 0], [38, 4, 0], [42, 4, offset],
  ]);
  h.set(nameBytes, 46);
  return h;
}

function endRecord(count, cdSize, cdOffset) {
  return header(22, [[0, 4, 0x06054b50], [4, 2, 0], [6, 2, 0], [8, 2, count], [10, 2, count], [12, 4, cdSize], [16, 4, cdOffset], [20, 2, 0]]);
}

/**
 * Builds a STORE (uncompressed) zip. Names are UTF-8 (flag bit 11), with CRC-32 and the
 * current DOS date/time. Blob data is streamed for its CRC and placed into the result as
 * the same Blob, so at most one entry's bytes are held extra in memory.
 * @param {{name: string, data: Blob|Uint8Array|ArrayBuffer|string}[]} entries names like 'folder/file.txt'
 * @param {{date?: Date}} [opts]
 * @returns {Promise<Blob>} type application/zip
 */
export async function createZip(entries, opts = {}) {
  if (!Array.isArray(entries)) throw new ZipError('bad_name', 'Nothing to put in the .zip file.');
  if (entries.length > MAX_WRITE_ENTRIES) throw new ZipError('too_many', 'Too many files for one .zip file.');
  const enc = new TextEncoder();
  const dt = dosDateTime(opts.date instanceof Date && !isNaN(opts.date) ? opts.date : new Date());
  const parts = [];
  const central = [];
  const names = new Set();
  let offset = 0;
  for (const entry of entries) {
    const name = entry && typeof entry.name === 'string' ? entry.name : '';
    if (unsafeName(name) || name.endsWith('/') || names.has(name)) throw new ZipError('bad_name', 'A file name in the backup is not allowed: ' + name);
    names.add(name);
    const nameBytes = enc.encode(name);
    if (nameBytes.length > 0xffff) throw new ZipError('bad_name', 'A file name in the backup is too long.');
    let data = entry.data;
    if (typeof data === 'string') data = enc.encode(data);
    else if (data instanceof ArrayBuffer) data = new Uint8Array(data);
    let size;
    let crc;
    if (data instanceof Uint8Array) {
      size = data.length;
      crc = crc32(data);
    } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
      size = data.size;
      crc = await crcOfBlob(data);
    } else {
      throw new ZipError('bad_name', 'The file ' + name + ' has no content.');
    }
    const local = localHeader(nameBytes, crc, size, dt);
    parts.push(local, data);
    central.push(centralHeader(nameBytes, crc, size, dt, offset));
    offset += local.length + size;
    if (offset > 0xfffffffe) throw new ZipError('too_large', 'This backup is too big for one .zip file.');
  }
  let cdSize = 0;
  for (const c of central) {
    parts.push(c);
    cdSize += c.length;
  }
  parts.push(endRecord(central.length, cdSize, offset));
  return new Blob(parts, { type: 'application/zip' });
}

async function bytesOf(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

function findEnd(tail) {
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) {
      const commentLen = tail[i + 20] | (tail[i + 21] << 8);
      if (i + 22 + commentLen <= tail.length) return i;
    }
  }
  return -1;
}

function parseCentral(cd, count, shift, fileSize) {
  const dv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const dec = new TextDecoder('utf-8');
  const entries = [];
  let pos = 0;
  for (let n = 0; n < count; n++) {
    if (pos + 46 > cd.length || dv.getUint32(pos, true) !== 0x02014b50) throw new ZipError('not_zip', NOT_ZIP);
    const nameLen = dv.getUint16(pos + 28, true);
    const extraLen = dv.getUint16(pos + 30, true);
    const commentLen = dv.getUint16(pos + 32, true);
    if (pos + 46 + nameLen > cd.length) throw new ZipError('not_zip', NOT_ZIP);
    const entry = {
      flags: dv.getUint16(pos + 8, true),
      method: dv.getUint16(pos + 10, true),
      crc: dv.getUint32(pos + 16, true),
      compSize: dv.getUint32(pos + 20, true),
      offset: dv.getUint32(pos + 42, true) + shift,
      name: dec.decode(cd.subarray(pos + 46, pos + 46 + nameLen)),
    };
    if (entry.compSize === 0xffffffff || entry.offset - shift === 0xffffffff) throw new ZipError('unsupported', REPACKED);
    if (entry.offset < 0 || entry.offset + 30 > fileSize) throw new ZipError('damaged', DAMAGED);
    entries.push(entry);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function inflate(slice, maxBytes) {
  if (typeof DecompressionStream !== 'function') throw new ZipError('repacked', REPACKED);
  let stream;
  try {
    stream = slice.stream().pipeThrough(new DecompressionStream('deflate-raw'));
  } catch (e) {
    throw new ZipError('repacked', REPACKED);
  }
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        reader.cancel().catch(() => {});
        throw new ZipError('too_large', 'A file in this backup is too big to open.');
      }
      chunks.push(value);
    }
  } catch (e) {
    if (e instanceof ZipError) throw e;
    throw new ZipError('damaged', DAMAGED);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/**
 * Opens a zip lazily: reads only the central directory (≤ 500 entries) now; each `read`
 * reads and, for DEFLATE, decompresses one entry, stopping with a 'too_large' ZipError as
 * soon as the output passes `maxBytes` (declared sizes are never trusted) and checking the
 * CRC. Names with "..", a leading "/", "\" or NUL are refused; `__MACOSX/`, `._*`,
 * `.DS_Store` and `Thumbs.db` are hidden. Folders are not listed.
 * @param {Blob} blob
 * @returns {Promise<{names: () => string[], read: (name: string, maxBytes?: number) => Promise<Uint8Array>}>}
 */
export async function openZip(blob) {
  if (typeof Blob === 'undefined' || !(blob instanceof Blob) || blob.size < 22) throw new ZipError('not_zip', NOT_ZIP);
  const size = blob.size;
  const tailLen = Math.min(size, 22 + 0xffff);
  const tail = await bytesOf(blob, size - tailLen, size);
  const at = findEnd(tail);
  if (at < 0) throw new ZipError('not_zip', NOT_ZIP);
  const dv = new DataView(tail.buffer, tail.byteOffset + at, 22);
  const count = dv.getUint16(10, true);
  const cdSize = dv.getUint32(12, true);
  const cdDeclared = dv.getUint32(16, true);
  if (count === 0xffff || cdSize === 0xffffffff || cdDeclared === 0xffffffff) throw new ZipError('unsupported', REPACKED);
  if (count > MAX_ENTRIES) throw new ZipError('too_many', 'This .zip has too many files to be a card backup.');
  const endAbs = size - tailLen + at;
  if (cdSize > endAbs || cdSize > MAX_CENTRAL_BYTES) throw new ZipError('not_zip', NOT_ZIP);
  const cdStart = endAbs - cdSize;               // also right when bytes were added in front of the zip
  const shift = cdStart - cdDeclared;
  const entries = parseCentral(await bytesOf(blob, cdStart, endAbs), count, shift, size);

  const visible = new Map();
  for (const e of entries) {
    if (e.name.endsWith('/') || unsafeName(e.name) || hiddenName(e.name) || visible.has(e.name)) continue;
    visible.set(e.name, e);
  }

  async function read(name, maxBytes) {
    const cap = typeof maxBytes === 'number' && maxBytes >= 0 ? maxBytes : DEFAULT_READ_CAP;
    const e = typeof name === 'string' ? visible.get(name) : undefined;
    if (!e) throw new ZipError('not_found', 'A file is missing from this backup.');
    if (e.flags & 1) throw new ZipError('unsupported', REPACKED);
    const lh = await bytesOf(blob, e.offset, e.offset + 30);
    const ldv = new DataView(lh.buffer, lh.byteOffset, 30);
    if (lh.length < 30 || ldv.getUint32(0, true) !== 0x04034b50) throw new ZipError('damaged', DAMAGED);
    const start = e.offset + 30 + ldv.getUint16(26, true) + ldv.getUint16(28, true);
    const end = start + e.compSize;
    if (end > size) throw new ZipError('damaged', DAMAGED);
    let out;
    if (e.method === 0) {
      if (e.compSize > cap) throw new ZipError('too_large', 'A file in this backup is too big to open.');
      out = await bytesOf(blob, start, end);
    } else if (e.method === 8) {
      out = await inflate(blob.slice(start, end), cap);
    } else {
      throw new ZipError('repacked', REPACKED);
    }
    if (crc32(out) !== e.crc) throw new ZipError('damaged', DAMAGED);
    return out;
  }

  return { names: () => [...visible.keys()], read };
}
