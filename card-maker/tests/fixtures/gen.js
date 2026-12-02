/* Wedding Card Maker — test fixtures generated in code (no real photos or songs, SPEC §2).
   Node:     const G = require('./fixtures/gen.js');
   Browser:  <script src="fixtures/gen.js"></script>  →  window.WCMGen
   Every function returns fresh bytes; jpeg() needs a browser (canvas). */
(function (factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.WCMGen = api;
}(function () {
  'use strict';

  function ascii(text) {
    const out = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  }

  function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  /**
   * Silent MP3: repeated MPEG-1 Layer III frames `FF FB 90 64` + 413 zero bytes (417 bytes,
   * 1152 samples at 44.1 kHz each). Headless Chromium plays 40 s of it as 39.9 s.
   * @param {number} seconds
   * @returns {Uint8Array}
   */
  function silentMp3(seconds) {
    const frames = Math.max(1, Math.round((+seconds || 0) * 44100 / 1152));
    const out = new Uint8Array(frames * 417);
    for (let i = 0; i < frames; i++) out.set([0xff, 0xfb, 0x90, 0x64], i * 417);
    return out;
  }

  /**
   * MP3 with an ID3v2.3 tag (one TIT2 title frame) in front of silentMp3 frames.
   * @param {number} seconds
   * @returns {Uint8Array}
   */
  function id3Mp3(seconds) {
    const title = ascii('Test song');
    const frame = concat([ascii('TIT2'), new Uint8Array([0, 0, 0, title.length + 1, 0, 0, 0]), title]);
    const size = frame.length;   // synchsafe: < 128 fits in the last byte
    const tag = concat([ascii('ID3'), new Uint8Array([3, 0, 0, 0, 0, 0, size]), frame]);
    return concat([tag, silentMp3(seconds)]);
  }

  /**
   * WAV (RIFF/WAVE, PCM 8 kHz mono 16-bit) with a quiet 440 Hz tone.
   * @param {number} seconds
   * @returns {Uint8Array}
   */
  function wav(seconds) {
    const rate = 8000;
    const n = Math.max(1, Math.round((+seconds || 0) * rate));
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.round(Math.sin(i / rate * 2 * Math.PI * 440) * 800), true);
    return new Uint8Array(buf);
  }

  /**
   * The first Ogg page of a Vorbis stream (or, with {opus: true}, an Opus stream with "OpusHead").
   * Only the header — enough for format detection, not for playing.
   * @param {{opus?: boolean}} [opts]
   * @returns {Uint8Array}
   */
  function oggHeader(opts) {
    const opus = !!(opts && opts.opus);
    const packet = opus
      ? concat([ascii('OpusHead'), new Uint8Array([1, 2, 0x38, 0x01, 0x44, 0xac, 0, 0, 0, 0, 0])])
      // version 0, 2 channels, 44100 Hz, bitrates max/nominal(128k)/min, block sizes, framing bit
      : concat([new Uint8Array([1]), ascii('vorbis'), new Uint8Array([0, 0, 0, 0, 2, 0x44, 0xac, 0, 0, 0, 0, 0, 0, 0, 0xf4, 1, 0, 0, 0, 0, 0, 0xb8, 1])]);
    const head = concat([ascii('OggS'), new Uint8Array([0, 2, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, packet.length])]);
    return concat([head, packet]);
  }

  /**
   * HEIC magic bytes: an "ftyp" box with major brand "heic" (what iPhones save).
   * @returns {Uint8Array}
   */
  function heicHeader() {
    return concat([new Uint8Array([0, 0, 0, 24]), ascii('ftypheic'), new Uint8Array([0, 0, 0, 0]), ascii('mif1heic')]);
  }

  /**
   * AAC in ADTS frames (AAC-LC, 44.1 kHz, stereo), each frame a silent raw block
   * (1024 samples). 431 frames ≈ 10 s; Chromium decodes and plays it.
   * @param {number} frames
   * @returns {Uint8Array}
   */
  function adtsAac(frames) {
    const payload = [0x21, 0x00, 0x49, 0x90, 0x02, 0x19, 0x00, 0x23, 0x80];
    const len = 7 + payload.length;
    const n = Math.max(1, Math.round(+frames || 0));
    const out = new Uint8Array(n * len);
    const ch = 2;
    for (let f = 0; f < n; f++) {
      const o = f * len;
      out.set([0xff, 0xf1, (1 << 6) | (4 << 2) | ((ch >> 2) & 1), ((ch & 3) << 6) | (len >> 11),
        (len >> 3) & 0xff, ((len & 7) << 5) | 0x1f, 0xfc], o);
      out.set(payload, o + 7);
    }
    return out;
  }

  // EXIF APP1 segment holding only the Orientation tag (big-endian TIFF)
  function exifSegment(orientation) {
    return new Uint8Array([
      0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,        // APP1, length 34, "Exif\0\0"
      0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,                    // "MM", 42, IFD0 at 8
      0x00, 0x01,                                                        // one entry
      0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, orientation, 0x00, 0x00,   // Orientation SHORT
      0x00, 0x00, 0x00, 0x00,                                            // no next IFD
    ]);
  }

  // small deterministic random numbers (the same "noise" photo every run)
  function rng(seed) {
    let s = (seed >>> 0) || 1;
    return () => {
      s ^= s << 13; s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  /**
   * A JPEG photo drawn on a canvas: a colour gradient with a big label (browser only).
   * `noise: true` fills it with random pixels (a "busy" photo that compresses badly).
   * With `exifOrientation` (1–8) an EXIF APP1 segment is inserted right after SOI.
   * @param {number} w
   * @param {number} h
   * @param {{label?: string, hue?: number, quality?: number, exifOrientation?: number, noise?: boolean}} [opts]
   * @returns {Promise<Blob>} image/jpeg
   */
  function jpeg(w, h, opts) {
    const o = opts || {};
    if (typeof document === 'undefined') return Promise.reject(new Error('jpeg() needs a browser'));
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const x = c.getContext('2d');
    const hue = Number.isFinite(o.hue) ? o.hue : 20;
    if (o.noise) {
      const img = x.createImageData(w, h);
      const r = rng(hue * 7919 + w * 31 + h);
      for (let i = 0; i < img.data.length; i += 4) {
        img.data[i] = r() * 256; img.data[i + 1] = r() * 256; img.data[i + 2] = r() * 256; img.data[i + 3] = 255;
      }
      x.putImageData(img, 0, 0);
    } else {
      const g = x.createLinearGradient(0, 0, w, h);
      g.addColorStop(0, 'hsl(' + hue + ',55%,62%)');
      g.addColorStop(1, 'hsl(' + ((hue + 60) % 360) + ',45%,30%)');
      x.fillStyle = g;
      x.fillRect(0, 0, w, h);
    }
    if (o.label) {
      x.fillStyle = 'rgba(255,255,255,.85)';
      x.font = 'bold ' + Math.round(Math.min(w, h) / 4) + 'px sans-serif';
      x.textAlign = 'center';
      x.textBaseline = 'middle';
      x.fillText(String(o.label), w / 2, h / 2);
    }
    const quality = Number.isFinite(o.quality) ? o.quality : 0.85;
    return new Promise((resolve, reject) => {
      c.toBlob((b) => {
        c.width = c.height = 0;
        if (!b) return reject(new Error('could not make a JPEG'));
        const turn = o.exifOrientation | 0;
        if (turn < 1 || turn > 8) return resolve(b);
        b.arrayBuffer().then((buf) => {
          const bytes = new Uint8Array(buf);
          resolve(new Blob([bytes.subarray(0, 2), exifSegment(turn), bytes.subarray(2)], { type: 'image/jpeg' }));
        }, reject);
      }, 'image/jpeg', quality);
    });
  }

  return { silentMp3, id3Mp3, wav, oggHeader, heicHeader, adtsAac, jpeg };
}));
