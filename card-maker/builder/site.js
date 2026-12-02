/* Wedding Card Maker — the exported website and the backup zip (CORE-1, SPEC §6, §9.1).
   buildSite() gathers everything a published card needs (engine files, the chosen design,
   config.js, photos, song, og.jpg) plus card.json and README.txt; createZip() (zip.js)
   packs it. importZip() opens such a backup again — also after it was re-zipped. */

import { cleanText, escapeHtml } from './util.js';
import { sniffImage, sniffAudio, AUDIO_TYPE } from './sniff.js';
import {
  LIMITS, toEngineConfig, validateConfig, normalizeState, reconcile, usedPhotoIds, stripUnusedPhotos,
  zipBaseName, deriveTitle, templateFor, formatDateLong,
} from './state.js';
import { openZip, ZipError } from './zip.js';
import { makeOgImage, tintInk } from './og.js';

/** A friendly build/import problem: `code` (invalid, fetch, engine, missing, not_backup, unreadable, repacked, too_many, too_large) and `message` (shown as is). */
export class SiteError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {object} [extra] e.g. {errors} for 'invalid'
   */
  constructor(code, message, extra) {
    super(message);
    this.name = 'SiteError';
    this.code = code;
    if (extra) Object.assign(this, extra);
  }
}

const DESCRIPTION = 'With the blessings of our families, we invite you to celebrate our wedding.';
const NOT_BACKUP = 'This file is not a backup copy (.zip) from the Wedding Card Maker. Please choose the .zip file you saved.';
const HEX = /^#[0-9a-fA-F]{6}$/;
const META_BLOCK = /^[ \t]*<!-- @meta[\s\S]*?<!-- \/@meta -->/m;
// engine files copied unchanged into website/
const ENGINE_COPIES = ['send.html', 'card.css', 'card.js', 'send.css', 'send.js', 'ornaments/mandala.svg'];

function isoDay(d) {
  if (typeof d === 'string' && /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(d)) return d;
  const t = d instanceof Date && !isNaN(d.getTime()) ? d : new Date();
  return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
}

// a folder URL: the given one (resolved against the page) or the default next to this module
function folderUrl(given, fallback) {
  if (typeof given === 'string' && given) {
    const page = typeof document !== 'undefined' && document.baseURI ? document.baseURI : import.meta.url;
    const href = new URL(given, page).href;
    return href.endsWith('/') ? href : href + '/';
  }
  return new URL(fallback, import.meta.url).href;
}

async function fetchText(fetchFn, url) {
  const file = url.split('?')[0].split('/').slice(-2).join('/');
  let res;
  try {
    res = await fetchFn(url);
  } catch (e) {
    res = null;
  }
  if (!res || !res.ok) {
    throw new SiteError('fetch', 'Part of the app could not be loaded (' + file + '). Please check your internet connection and try again.');
  }
  return res.text();
}

/**
 * The card's own web address as a folder URL ('https://…/'), or '' when unknown/invalid.
 * Query and fragment are dropped, a trailing "index.html" is removed, a missing "/" is added.
 * @param {string} siteUrl
 * @returns {string}
 */
export function siteBaseUrl(siteUrl) {
  const u = cleanText(siteUrl);
  if (!/^https:\/\/[^\s<>"'`\\]+$/.test(u)) return '';
  let b = u.replace(/[?#].*$/, '').replace(/\/index\.html$/i, '/');
  if (!b.endsWith('/')) b += '/';
  return b;
}

function faviconFor(theme) {
  const svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><circle cx='32' cy='32' r='32' fill='" + theme + "'/></svg>";
  return 'data:image/svg+xml,' + encodeURIComponent(svg).replace(/'/g, '%27');
}

/**
 * The values of the @meta block for a site-mode config.
 * @param {object} config validated engine config (site mode)
 * @param {{themeColor?: string, siteUrl?: string, hasOg?: boolean}} opts
 * @returns {{title: string, description: string, themeColor: string, ogImage: string, url: string, preload: string}}
 */
export function siteMetaInfo(config, { themeColor, siteUrl, hasOg } = {}) {
  const c = config && typeof config === 'object' ? config : {};
  const couple = c.couple && typeof c.couple === 'object' ? c.couple : {};
  const names = [couple.first && couple.first.name, couple.second && couple.second.name].filter(Boolean);
  const base = siteBaseUrl(siteUrl);
  const hero = Array.isArray(c.heroPhotos) && typeof c.heroPhotos[0] === 'string' ? c.heroPhotos[0] : '';
  return {
    title: (names.length ? names.join(' & ') + ' — ' : '') + 'Wedding Invitation',
    description: DESCRIPTION,
    themeColor: HEX.test(themeColor || '') ? themeColor : '#4E1016',
    ogImage: hasOg ? base + 'og.jpg' : '',
    url: base,
    preload: /^p[0-9]{1,4}$/.test(hero) ? 'photos/' + hero + '-800.jpg' : '',
  };
}

/**
 * The @meta block of index.html exactly as SPEC §6 (two-space indent, every value
 * HTML-escaped; og:image lines only with `ogImage`, og:url only with `url`, the preload
 * line only with `preload`).
 * @param {{title: string, description?: string, themeColor?: string, ogImage?: string, url?: string, preload?: string}} info
 * @returns {string} from "  <!-- @meta -->" to "  <!-- /@meta -->" (no trailing newline)
 */
export function renderMetaBlock(info = {}) {
  const title = escapeHtml(info.title || 'Wedding Invitation');
  const desc = escapeHtml(info.description || DESCRIPTION);
  const theme = HEX.test(info.themeColor || '') ? info.themeColor : '#4E1016';
  const lines = [
    '<!-- @meta -->',
    '<title>' + title + '</title>',
    '<meta name="description" content="' + desc + '" />',
    '<meta name="robots" content="noindex, nofollow, noarchive, noimageindex" />',
    '<meta name="theme-color" content="' + escapeHtml(theme) + '" />',
    '<meta property="og:type" content="website" />',
    '<meta property="og:title" content="' + title + '" />',
    '<meta property="og:description" content="' + desc + '" />',
  ];
  if (info.ogImage) {
    lines.push('<meta property="og:image" content="' + escapeHtml(info.ogImage) + '" />',
      '<meta property="og:image:width" content="1200" />',
      '<meta property="og:image:height" content="630" />');
  }
  if (info.url) lines.push('<meta property="og:url" content="' + escapeHtml(info.url) + '" />');
  lines.push('<meta name="twitter:card" content="summary_large_image" />',
    '<link rel="icon" href="' + escapeHtml(faviconFor(theme)) + '" />');
  if (info.preload) lines.push('<link rel="preload" as="image" href="' + escapeHtml(info.preload) + '" />');
  lines.push('<!-- /@meta -->');
  return lines.map((l) => '  ' + l).join('\n');
}

/**
 * engine/card.html with its @meta block (from the line holding "<!-- @meta" to
 * "<!-- /@meta -->") replaced. Throws a SiteError when the block is missing.
 * @param {string} cardHtml
 * @param {object} info see renderMetaBlock
 * @returns {string}
 */
export function renderIndexHtml(cardHtml, info) {
  const html = String(cardHtml == null ? '' : cardHtml);
  if (!META_BLOCK.test(html)) throw new SiteError('engine', 'The card page of the app is incomplete. Please reload the app and try again.');
  const block = renderMetaBlock(info);
  return html.replace(META_BLOCK, () => block);
}

/**
 * config.js of a site: "window.WEDDING = <json>;\n" with <, >, &, U+2028 and U+2029
 * written as \uXXXX (safe inside any page).
 * @param {object} config
 * @returns {string}
 */
export function renderConfigJs(config) {
  const json = JSON.stringify(config).replace(/[<>&\u{2028}\u{2029}]/gu, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return 'window.WEDDING = ' + json + ';\n';
}

/**
 * README.txt of the backup: what it is, how a helper puts website/ online, how to change
 * the card later. Never contains private links or keys.
 * @param {object} state
 * @param {{savedOn?: Date|string, siteUrl?: string, unusedPhotos?: number}} [info]
 * @returns {string}
 */
export function readmeText(state, info = {}) {
  const site = siteBaseUrl(info.siteUrl !== undefined ? info.siteUrl : state && state.siteUrl);
  const unused = Number.isInteger(info.unusedPhotos) && info.unusedPhotos > 0 ? info.unusedPhotos : 0;
  const lines = [
    'Wedding invitation — ' + deriveTitle(state),
    'Saved on ' + formatDateLong(isoDay(info.savedOn)) + ' with the Wedding Card Maker.',
    '',
    'WHAT IS IN THIS FOLDER',
    '  website/    The finished invitation website. This is the folder to put online.',
    "  card.json   The card's details, so the Wedding Card Maker can open this card again.",
    '              It is NOT part of the website — do not upload it.',
    '  README.txt  This note.',
    '',
    'HOW TO PUT THE INVITATION ONLINE (for the person helping you)',
    '  1. Upload everything inside the website/ folder to a web host for plain files,',
    '     for example GitHub Pages, Netlify or Cloudflare Pages. Keep the folders',
    '     photos/, music/ and ornaments/ exactly as they are.',
    '  2. Open the new web address on a phone to check the invitation.',
    '     Send that address (the link) to guests — never this file.',
    '  3. send.html at the same address (…/send.html) makes a personal WhatsApp',
    "     invitation with each guest's name.",
    '  The song can start part-way only on hosts that support "range requests"',
    '  (GitHub Pages, Netlify and Cloudflare Pages do).',
    site
      ? "  This card's web address: " + site
      : "  Tip: type the card's web address in the app (Share step) and save a new backup,\n" +
        '  so the WhatsApp link preview can show the photo.',
    '',
    'HOW TO CHANGE THE CARD LATER',
    '  Open the Wedding Card Maker, choose "Open a backup (.zip)" and pick this .zip file.',
    '  Make the changes, save a new backup copy, and put its website/ folder online',
    '  in place of the old one.',
    '',
    'PRIVACY',
    '  Anyone who has the link can open the invitation. Its pages ask search engines',
    '  not to list them.',
  ];
  if (unused === 1) lines.push('  1 photo that is not used on the card stayed on the phone; it is not in this backup.');
  if (unused > 1) lines.push('  ' + unused + ' photos that are not used on the card stayed on the phone; they are not in this backup.');
  return lines.join('\n') + '\n';
}

/**
 * The media files a site needs, with their device-store keys (used by api.js uploads):
 * `photos/<id>-800.jpg` ← `photo:<id>:s`, `photos/<id>-1600.jpg` ← `photo:<id>:l`,
 * `music/<mid>.<ext>` ← `music:<mid>`.
 * @param {object} config site-mode engine config
 * @returns {{name: string, key: string}[]}
 */
export function siteFileList(config) {
  const out = [];
  const photos = config && config.photos && typeof config.photos === 'object' ? config.photos : {};
  for (const id of Object.keys(photos)) {
    if (!/^p[0-9]{1,4}$/.test(id)) continue;
    out.push({ name: 'photos/' + id + '-800.jpg', key: 'photo:' + id + ':s' });
    out.push({ name: 'photos/' + id + '-1600.jpg', key: 'photo:' + id + ':l' });
  }
  const m = /^music\/(m[0-9]{1,4})\.(mp3|m4a|aac)$/.exec(config && typeof config.music === 'string' ? config.music : '');
  if (m) out.push({ name: config.music, key: 'music:' + m[1] });
  return out;
}

async function mediaBlob(media, key) {
  let b = null;
  try {
    b = media && typeof media.get === 'function' ? await media.get(key) : null;
  } catch (e) {
    b = null;
  }
  return typeof Blob !== 'undefined' && b instanceof Blob ? b : null;
}

/**
 * Builds the backup / website files for a card (SPEC §6). Fetches the engine files from
 * `opts.engineBase` and the design from `opts.templatesBase` (defaults: the app's own
 * engine/ and templates/ folders, wherever the app is served) through `opts.fetch`.
 * Throws SiteError: 'invalid' (with `errors`, first message as the message), 'fetch',
 * 'engine', 'missing' (a photo or the song is not on this phone).
 * @param {object} state
 * @param {{get: (key: string) => Promise<Blob|null>}} media
 * @param {{registry: object, engineBase?: string, templatesBase?: string, fetch?: Function, today?: Date|string}} opts
 * @returns {Promise<{name: string, entries: {name: string, data: Blob|string}[], skipped: {unusedPhotos: number}}>}
 */
export async function buildSite(state, media, opts = {}) {
  const registry = opts.registry;
  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : (url) => fetch(url);
  const engineBase = folderUrl(opts.engineBase, '../engine/');
  const templatesBase = folderUrl(opts.templatesBase, '../templates/');
  const check = validateConfig(toEngineConfig(state, { registry, mode: 'site', today: opts.today }), { registry, mode: 'site' });
  if (!check.ok) throw new SiteError('invalid', check.errors[0].message, { errors: check.errors });
  const config = check.config;
  const tpl = templateFor(registry, config.template);

  const texts = await Promise.all([
    fetchText(fetchFn, engineBase + 'card.html'),
    ...ENGINE_COPIES.map((f) => fetchText(fetchFn, engineBase + f)),
    fetchText(fetchFn, engineBase + 'ornaments/mandala-ink.svg'),
    fetchText(fetchFn, templatesBase + config.template + '.css'),
  ]);
  const [cardHtml] = texts;
  const copies = texts.slice(1, 1 + ENGINE_COPIES.length);
  const inkSvg = texts[1 + ENGINE_COPIES.length];
  const templateCss = texts[2 + ENGINE_COPIES.length];

  const files = [];
  for (const { name, key } of siteFileList(config)) {
    const blob = await mediaBlob(media, key);
    if (!blob) {
      throw new SiteError('missing', key.startsWith('music:')
        ? 'The song is missing on this phone. Please add it again in the Song step.'
        : 'A photo is missing on this phone. Please add it again in the Photos step.');
    }
    files.push({ name, data: blob });
  }

  let og = null;
  const hero = config.heroPhotos[0];
  if (hero) {
    const pic = (await mediaBlob(media, 'photo:' + hero + ':l')) || (await mediaBlob(media, 'photo:' + hero + ':s'));
    try {
      og = pic ? await makeOgImage(pic, config.photos[hero].f || null) : null;
    } catch (e) {
      og = null;                    // the card works without a link-preview picture
    }
  }

  const s = state && typeof state === 'object' ? state : {};
  const info = siteMetaInfo(config, { themeColor: tpl.themeColor, siteUrl: s.siteUrl, hasOg: !!og });
  const top = zipBaseName(state, opts.today) + '/';
  const web = top + 'website/';
  const unusedPhotos = (Array.isArray(s.photos) ? s.photos.length : 0) - usedPhotoIds(s).size;

  const entries = [
    { name: top + 'README.txt', data: readmeText(state, { savedOn: opts.today, unusedPhotos }) },
    { name: top + 'card.json', data: JSON.stringify(stripUnusedPhotos(state), null, 2) + '\n' },
    { name: web + 'index.html', data: renderIndexHtml(cardHtml, info) },
    ...ENGINE_COPIES.map((f, i) => ({ name: web + f, data: copies[i] })),
    { name: web + 'template.css', data: templateCss },
    { name: web + 'config.js', data: renderConfigJs(config) },
    { name: web + 'ornaments/mandala-ink.svg', data: tintInk(inkSvg, tpl.ink) },
    ...files.map((f) => ({ name: web + f.name, data: f.data })),
  ];
  if (og) entries.push({ name: web + 'og.jpg', data: og });
  return { name: zipBaseName(state, opts.today) + '.zip', entries, skipped: { unusedPhotos } };
}

// the shallowest "card.json" in the zip marks the project folder
function projectRoot(names) {
  let best = null;
  let depth = Infinity;
  for (const n of names) {
    if (n !== 'card.json' && !n.endsWith('/card.json')) continue;
    const d = n.split('/').length;
    if (d < depth) {
      best = n;
      depth = d;
    }
  }
  return best === null ? null : best.slice(0, best.length - 'card.json'.length);
}

function importError(e) {
  if (e instanceof SiteError) return e;
  if (e instanceof ZipError) {
    if (e.code === 'repacked' || e.code === 'unsupported') return new SiteError('repacked', e.message);
    if (e.code === 'too_many') return new SiteError('too_many', e.message);
    return new SiteError('not_backup', NOT_BACKUP);
  }
  return new SiteError('not_backup', NOT_BACKUP);
}

/**
 * Opens a backup zip made by buildSite + createZip (also when it was re-zipped: an extra
 * top folder, `__MACOSX/` and similar extras, DEFLATE entries where the browser can
 * decompress). card.json (≤ 300 KB) goes through normalizeState; then only
 * `website/photos/<id>-800.jpg` / `-1600.jpg` of the card's photos (≤ 4 MB each, must be
 * JPEG) and `website/music/<mid>.<ext>` of its song (≤ 15 MB, sniffed) are read, one at a
 * time, ≤ 200 MB in all; Blobs get the sniffed type; finally reconcile() drops what is
 * missing. Throws SiteError 'not_backup' | 'unreadable' | 'repacked' | 'too_many'.
 * @param {Blob} blob
 * @param {{registry: object}} opts
 * @returns {Promise<{state: object, media: Map<string, Blob>, dropped: {photos: number, music: boolean}, problems: string[]}>}
 */
export async function importZip(blob, { registry } = {}) {
  let zip;
  try {
    zip = await openZip(blob);
  } catch (e) {
    throw importError(e);
  }
  const names = zip.names();
  const root = projectRoot(names);
  if (root === null) throw new SiteError('not_backup', NOT_BACKUP);
  let raw;
  try {
    raw = JSON.parse(new TextDecoder().decode(await zip.read(root + 'card.json', LIMITS.cardJsonBytes)));
  } catch (e) {
    if (e instanceof ZipError && (e.code === 'repacked' || e.code === 'unsupported')) throw importError(e);
    throw new SiteError('unreadable', 'The card details in this backup could not be read.');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.app !== 'wedding-card-maker') {
    throw new SiteError('not_backup', NOT_BACKUP);
  }
  const { state, problems } = normalizeState(raw, { registry });
  const present = new Set(names);
  const media = new Map();
  let total = 0;

  async function take(name, cap) {
    if (!present.has(name)) return null;
    let bytes;
    try {
      bytes = await zip.read(name, cap);
    } catch (e) {
      if (e instanceof ZipError && (e.code === 'repacked' || e.code === 'unsupported')) throw importError(e);
      return null;                                   // too big or damaged: this file is skipped
    }
    if (total + bytes.length > LIMITS.importTotalBytes) return null;
    total += bytes.length;
    return bytes;
  }

  for (const p of state.photos) {
    for (const [size, k] of [['800', 's'], ['1600', 'l']]) {
      const bytes = await take(root + 'website/photos/' + p.id + '-' + size + '.jpg', LIMITS.importPhotoBytes);
      if (bytes && sniffImage(bytes) === 'jpeg') media.set('photo:' + p.id + ':' + k, new Blob([bytes], { type: 'image/jpeg' }));
    }
  }
  if (state.music) {
    const m = state.music;
    const name = root + 'website/music/' + m.id + '.' + m.ext;
    const bytes = await take(name, LIMITS.musicBytes);
    if (bytes && sniffAudio(bytes, name) === m.ext) {
      media.set('music:' + m.id, new Blob([bytes], { type: AUDIO_TYPE[m.ext] }));
      m.size = bytes.length;
    }
  }
  const result = reconcile(state, (key) => media.has(key));
  const keep = new Set(result.state.photos.map((p) => p.id));
  for (const key of [...media.keys()]) {
    const id = key.split(':')[1];
    if (key.startsWith('photo:') && !keep.has(id)) media.delete(key);
  }
  return { state: result.state, media, dropped: result.dropped, problems };
}
