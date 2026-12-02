/* Wedding Card Maker — builder state, engine config and validation (CORE-1).
   SPEC §4 (engine config + validation), §5 (state, toEngineConfig, messages, phone
   numbers, map links, helpers). Plain ES module; no DOM needed.

   Two shapes live here:
   • the STATE  (card.json, what the family edits; §5) — normalizeState() makes it safe;
   • the CONFIG (window.WEDDING, what the engine renders; §4) — toEngineConfig() derives it,
     validateConfig() checks it exactly like the publish server's validate_config(). */

import { cleanText, clampText, codePoints, fnv1a, slugify } from './util.js';
import { AUDIO_OK, AUDIO_TYPE } from './sniff.js';

/* =====================================================================
   Small internal helpers
   ===================================================================== */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => isObj(o) && Object.hasOwn(o, k);
const own = (o, k) => (has(o, k) ? o[k] : undefined);
const pad2 = (n) => (n < 10 ? '0' : '') + n;

function deepFreeze(v) {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const k of Object.keys(v)) deepFreeze(v[k]);
  }
  return v;
}

/* =====================================================================
   Constants (SPEC §4, §5)
   ===================================================================== */

/** Wizard step ids in order (SPEC §4.2 / §10.1). */
export const STEPS = deepFreeze(['couple', 'wedding', 'events', 'photos', 'music', 'design', 'share']);

/** `[id, offset, label, defaultPhoneCode]` — fixed offsets, no DST in v1 (SPEC §5.6). */
export const TIME_ZONES = deepFreeze([
  ['Asia/Kolkata', '+05:30', 'India', '91'],
  ['Asia/Kathmandu', '+05:45', 'Nepal', '977'],
  ['Asia/Dhaka', '+06:00', 'Bangladesh', '880'],
  ['Asia/Colombo', '+05:30', 'Sri Lanka', '94'],
  ['Asia/Dubai', '+04:00', 'UAE / Oman (Gulf)', '971'],
  ['Asia/Riyadh', '+03:00', 'Saudi Arabia / Qatar / Kuwait', '966'],
  ['Asia/Singapore', '+08:00', 'Singapore / Malaysia', '65'],
]);

/** `[code, label, nationalLength|null]` — national mobile lengths without the leading 0 (SPEC §5.6). */
export const PHONE_CODES = deepFreeze([
  ['91', 'India', 10], ['977', 'Nepal', 10], ['880', 'Bangladesh', 10], ['94', 'Sri Lanka', 9],
  ['971', 'UAE', 9], ['968', 'Oman', 8], ['966', 'Saudi Arabia', 9], ['974', 'Qatar', 8],
  ['965', 'Kuwait', 8], ['65', 'Singapore', 8], ['60', 'Malaysia', null], ['44', 'UK', 10],
  ['1', 'USA / Canada', 10], ['61', 'Australia', 9],
]);

/** Function icons the engine knows (SPEC §4 Event.icon). */
export const ICONS = deepFreeze(['haldi', 'mehndi', 'sangeet', 'wedding', 'reception', 'carnival', 'engagement', 'lotus']);

/** Quick-add chips for functions: chip id → {name, icon, note, rank} (rank orders insertion, SPEC §5.8). */
export const EVENT_PRESETS = deepFreeze({
  engagement: { name: 'Engagement', icon: 'engagement', note: 'Ring ceremony', rank: 1 },
  haldi: { name: 'Haldi', icon: 'haldi', note: '', rank: 2 },
  mehndi: { name: 'Mehndi', icon: 'mehndi', note: '', rank: 3 },
  sangeet: { name: 'Sangeet', icon: 'sangeet', note: '', rank: 4 },
  wedding: { name: 'Wedding', icon: 'wedding', note: '', rank: 5 },
  reception: { name: 'Reception', icon: 'reception', note: '', rank: 6 },
  other: { name: '', icon: 'lotus', note: '', rank: 4.8 },
});
const ICON_RANK = { engagement: 1, haldi: 2, mehndi: 3, sangeet: 4, carnival: 4.5, lotus: 4.8, wedding: 5, reception: 6 };

/** Wording keys of the card (SPEC §4 TextKey), in page order. */
export const TEXT_KEYS = deepFreeze([
  'coverEyebrow', 'openButton', 'tapHint', 'heroEyebrow', 'inviteEyebrow', 'inviteTitle', 'inviteLead',
  'inviteNote', 'dateEyebrow', 'dateTitle', 'calendarButton', 'eventsEyebrow', 'eventsTitle', 'venueEyebrow',
  'venueTitle', 'mapButton', 'quote', 'momentsEyebrow', 'momentsTitle', 'closingEyebrow', 'closingTitle',
  'closingLead', 'rsvpButton', 'shareButton',
]);

/** Default wording = the strings in engine/card.html (whitespace collapsed, <br> as "\n"). A test checks them. */
export const TEXT_DEFAULTS = deepFreeze({
  coverEyebrow: 'Wedding Invitation',
  openButton: 'Open Invitation',
  tapHint: 'Tap to open',
  heroEyebrow: 'We are getting married',
  inviteEyebrow: 'With the blessings of our elders',
  inviteTitle: 'With Joyful Hearts',
  inviteLead: 'Together with our families, we invite you to share in our happiness as we begin a new chapter of our lives.',
  inviteNote: 'Your presence and blessings will make our celebration complete.',
  dateEyebrow: 'Mark your calendar',
  dateTitle: 'Save the Date',
  calendarButton: 'Add to Calendar',
  eventsEyebrow: 'Join us for',
  eventsTitle: 'The Celebrations',
  venueEyebrow: 'Where we celebrate',
  venueTitle: 'The Venue',
  mapButton: 'Open in Google Maps',
  quote: 'Two hearts, one journey —\nand it begins with your blessings.',
  momentsEyebrow: 'Before the big day',
  momentsTitle: 'Our Moments',
  closingEyebrow: 'With love & gratitude',
  closingTitle: 'We Await You',
  closingLead: 'We would be honoured to have you with us on our special day.',
  rsvpButton: 'RSVP on WhatsApp',
  shareButton: 'Share Invitation',
});

/** Family-voice defaults used when the bride's or groom's family sends the card (SPEC §5.2). */
export const FAMILY_TEXTS = deepFreeze({
  bride: {
    heroEyebrow: 'Join us for the wedding of',
    inviteLead: 'With joyful hearts, we invite you and your family to the wedding of our daughter, and to bless the couple as they begin their new life together.',
    inviteNote: 'Your presence and blessings will make the celebration complete.',
  },
  groom: {
    heroEyebrow: 'Join us for the wedding of',
    inviteLead: 'With joyful hearts, we invite you and your family to the wedding of our son, and to bless the couple as they begin their new life together.',
    inviteNote: 'Your presence and blessings will make the celebration complete.',
  },
});

/** Blessing lines for the top of the card: `{id, value, meaning}`; value null = "write my own". */
export const BLESSINGS = deepFreeze([
  { id: 'ganesha', value: '॥ श्री गणेशाय नमः ॥', meaning: 'Shri Ganeshaya Namah — a prayer to Lord Ganesha (Hindu)' },
  { id: 'ik-onkar', value: 'ੴ', meaning: 'Ik Onkar (Sikh)' },
  { id: 'bismillah', value: 'بسم الله الرحمن الرحيم', meaning: 'Bismillah — in the name of God (Muslim)' },
  { id: 'jai-jinendra', value: '॥ जय जिनेन्द्र ॥', meaning: 'Jai Jinendra (Jain)' },
  { id: 'none', value: '', meaning: 'No blessing line' },
  { id: 'custom', value: null, meaning: 'Write my own' },
]);

/** Lines for the cover and the end of the card (engine `shubh`): `{id, value, meaning}`. */
export const COVER_LINES = deepFreeze([
  { id: 'shubh-vivah', value: '॥ शुभ विवाह ॥', meaning: 'Shubh Vivah — “auspicious wedding”' },
  { id: 'none', value: '', meaning: 'None' },
  { id: 'custom', value: null, meaning: 'Write my own' },
]);

const MB = 1024 * 1024;
/** Every numeric limit (lengths are code points; bytes use 1 MB = 1024 × 1024). */
export const LIMITS = deepFreeze({
  name: 40, role: 30, parents: 140, parentName: 55, parentsLine: 140, invocation: 80, shubh: 80,
  timeText: 40, city: 60, venueName: 80, venueAddress: 160, mapUrl: 600,
  events: 12, eventName: 40, eventNote: 140, eventTime: 40, eventVenue: 250,
  guestLabel: 60, message: 2000, signedBy: 80, siteUrl: 300, text: 400,
  photos: 60, photoSide: 10000, heroPhotos: 6, coverAuto: 4, albums: 6, albumTitle: 40, albumNote: 140, albumPhotos: 60,
  musicName: 120, musicBytes: 15 * MB, musicStart: 600, petals: 8, seq: 9999,
  hardText: 2000,                                  // safety cap for any other text kept in the state
  cardJsonBytes: 300 * 1024, importPhotoBytes: 4 * MB, importTotalBytes: 200 * MB,
  ogBytes: 250 * 1024, zipEntries: 500,
});

/** First segment of a field path (config or state) → wizard step (SPEC §4.2). */
export const FIELD_STEPS = deepFreeze({
  side: 'couple', couple: 'couple', invocation: 'couple', sender: 'couple', order: 'couple', bride: 'couple', groom: 'couple',
  date: 'wedding', timeText: 'wedding', city: 'wedding', timeZone: 'wedding', utcOffset: 'wedding', venue: 'wedding',
  rsvp: 'wedding', phoneCode: 'wedding', wedding: 'wedding',
  events: 'events',
  photos: 'photos', heroPhotos: 'photos', invitePhoto: 'photos', quotePhoto: 'photos', closingPhoto: 'photos',
  widePhotos: 'photos', gallery: 'photos', films: 'photos', cover: 'photos', albums: 'photos',
  music: 'music', musicStart: 'music',
  template: 'design', effects: 'design', petals: 'design', texts: 'design', shubh: 'design', blessing: 'design',
  whatsappMessage: 'share', guestLabel: 'share', message: 'share', siteUrl: 'share',
});

const MAP_TLD = '(?:com|[a-z]{2,3}|co\\.[a-z]{2}|com\\.[a-z]{2})';
/** Map-link hosts (SPEC §5.7): `{host: RegExp on the lower-case host, path: required path prefix or ''}`. */
export const MAP_HOSTS = Object.freeze([
  Object.freeze({ host: /^maps\.app\.goo\.gl$/, path: '' }),
  Object.freeze({ host: /^goo\.gl$/, path: '/maps' }),
  Object.freeze({ host: new RegExp('^maps\\.google\\.' + MAP_TLD + '$'), path: '' }),
  Object.freeze({ host: new RegExp('^(?:www\\.)?google\\.' + MAP_TLD + '$'), path: '/maps' }),
  Object.freeze({ host: /^maps\.apple\.com$/, path: '' }),
  Object.freeze({ host: /^maps\.apple$/, path: '' }),
]);

const SIDES = ['bride', 'groom', 'couple'];
const ORDERS = ['bride-first', 'groom-first'];
const LAYOUTS = ['grid', 'coverflow', 'ribbon'];
const WHERES = ['', 'venue', 'home', 'other'];
const EFFECTS = ['petals', 'toran', 'sparkles'];
const ID_RE = { p: /^p[0-9]{1,4}$/, m: /^m[0-9]{1,4}$/, a: /^a[0-9]{1,4}$/, e: /^e[0-9]{1,4}$/ };
const TEMPLATE_ID = /^[a-z][a-z0-9-]{1,23}$/;
const HEX = /^#[0-9a-fA-F]{6}$/;
const DATE_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
const DATETIME_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2}):00([+-][0-9]{2}:[0-9]{2}))?$/;
const TIME_RE = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;
const MUSIC_PATH = /^music\/m[0-9]{1,4}\.(mp3|m4a|aac)$/;
const LINK_RE = /^https?:\/\/[^\s<>"'`\\]+$/i;
const SITE_URL_RE = /^https:\/\/[^\s<>"'`\\]+$/;
const ZONE_OFFSET = new Map(TIME_ZONES.map((z) => [z[0], z[1]]));
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const DESIGN_DEFAULT_EFFECTS = { petals: true, toran: true, sparkles: true };
const MAP_MESSAGE = "doesn't look like a Google Maps or Apple Maps link. In the Maps app, tap Share, copy the link and paste it here.";

/* =====================================================================
   Dates and times
   ===================================================================== */

function isLeap(y) { return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0); }
function daysInMonth(y, m) { return [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]; }
function realDate(y, m, d, minY, maxY) { return y >= minY && y <= maxY && m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m); }

// {y, m, d} of a real 'YYYY-MM-DD' (years 1000–9999) or null
function parseDay(s) {
  const m = typeof s === 'string' ? DATE_RE.exec(s) : null;
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  return realDate(y, mo, d, 1000, 9999) ? { y, m: mo, d } : null;
}

function utcDay(y, m, d) {
  const t = new Date(Date.UTC(2000, 0, 1));
  t.setUTCFullYear(y, m - 1, d);
  return t;
}

function isoOf(t) { return String(t.getUTCFullYear()).padStart(4, '0') + '-' + pad2(t.getUTCMonth() + 1) + '-' + pad2(t.getUTCDate()); }

// today as 'YYYY-MM-DD' (local calendar date); accepts a Date or a 'YYYY-MM-DD' string
function isoToday(today) {
  if (typeof today === 'string' && parseDay(today)) return today;
  const d = today instanceof Date && !isNaN(today.getTime()) ? today : new Date();
  return String(d.getFullYear()).padStart(4, '0') + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
}

function addDays(iso, n) {
  const p = parseDay(iso);
  return p ? isoOf(utcDay(p.y, p.m, p.d + n)) : '';
}

function addMonths(iso, n) {
  const p = parseDay(iso);
  if (!p) return '';
  const total = p.y * 12 + (p.m - 1) + n;
  const y = Math.floor(total / 12), m = (total % 12) + 1;
  return String(y).padStart(4, '0') + '-' + pad2(m) + '-' + pad2(Math.min(p.d, daysInMonth(y, m)));
}

function isWeddingDay(s) {
  const p = parseDay(s);
  return !!p && p.y >= 2020 && p.y <= 2100;
}

/**
 * Long date for people: '2026-12-09' → 'Wednesday, 9 December 2026' ('' when not a real date).
 * @param {string} date 'YYYY-MM-DD'
 * @returns {string}
 */
export function formatDateLong(date) {
  const p = parseDay(date);
  if (!p) return '';
  return WEEKDAYS[utcDay(p.y, p.m, p.d).getUTCDay()] + ', ' + p.d + ' ' + MONTHS[p.m - 1] + ' ' + p.y;
}

function formatDayMonth(date) {
  const p = parseDay(date);
  return p ? p.d + ' ' + MONTHS[p.m - 1] : '';
}

/**
 * Clock time for people: '19:30' → '7:30 PM', '00:05' → '12:05 AM' ('' when not HH:MM).
 * @param {string} time 'HH:MM' (24 h)
 * @returns {string}
 */
export function formatTime(time) {
  const m = typeof time === 'string' ? TIME_RE.exec(time) : null;
  if (!m) return '';
  const h = +m[1];
  return (h % 12 || 12) + ':' + m[2] + (h < 12 ? ' AM' : ' PM');
}

/**
 * Whole days from `today` to `date` (negative = in the past); null when `date` is not a real date.
 * @param {string} date 'YYYY-MM-DD'
 * @param {Date|string} [today] defaults to the local date now
 * @returns {number|null}
 */
export function daysFromToday(date, today) {
  const a = parseDay(date), b = parseDay(isoToday(today));
  if (!a || !b) return null;
  return Math.round((utcDay(a.y, a.m, a.d) - utcDay(b.y, b.m, b.d)) / 86400000);
}

/* =====================================================================
   Map links (SPEC §5.7)
   ===================================================================== */

/**
 * True when `url` is an accepted map link: http(s), ≤ 600 code points, no whitespace
 * (JavaScript `\s`: also no-break spaces and U+FEFF) and none of `<>"'\`\\`, and the host —
 * the text between "://" and the first "/", "?" or "#",
 * lower-cased, with no user name or port — is on MAP_HOSTS (some hosts need a "/maps" path).
 * The text is cleaned (§4.1) first.
 * @param {string} url
 * @returns {boolean}
 */
export function isMapUrl(url) {
  const s = cleanText(url);
  if (!s || codePoints(s) > LIMITS.mapUrl || /[\s<>"'`\\]/.test(s)) return false;
  const m = /^https?:\/\/([^/?#]*)(.*)$/i.exec(s);
  if (!m) return false;
  const host = m[1].toLowerCase();
  const rest = m[2];
  return MAP_HOSTS.some((r) => r.host.test(host) && (!r.path || rest.startsWith(r.path)));
}

const BARE_MAP_RE = /(^|[\s(<[])((?:maps\.app\.goo\.gl\/|goo\.gl\/maps|maps\.google\.[a-z]{2,3}(?:\.[a-z]{2})?|(?:www\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?\/maps|maps\.apple\.com[/?])[^\s<>"'`\\]*)/i;

function tidyRest(text) {
  return text.split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim().replace(/^[\s,;:|·•\-–—]+|[\s,;:|·•\-–—]+$/g, ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Finds a map link in pasted text (e.g. what the Maps app's Share button copies):
 * the first http(s) URL (trailing `.,;:)]` trimmed), else a bare maps.app.goo.gl/…,
 * goo.gl/maps/…, maps.google.…, google.…/maps…, maps.apple.com/… link with "https://"
 * added. `rest` is the remaining text, one tidy line per input line (offered to fill an
 * empty venue name/address).
 * @param {string} text
 * @returns {{url: string, rest: string}}
 */
export function mapLinkFrom(text) {
  const src = cleanText(text, true);
  let url = '';
  let start = -1;
  let end = -1;
  const m = /https?:\/\/[^\s<>"'`\\]+/i.exec(src);
  if (m) {
    start = m.index;
    end = start + m[0].length;
    url = m[0];
  } else {
    const b = BARE_MAP_RE.exec(src);
    if (b) {
      start = b.index + b[1].length;
      end = start + b[2].length;
      url = 'https://' + b[2];
    }
  }
  if (!url) return { url: '', rest: tidyRest(src) };
  url = url.replace(/[.,;:)\]]+$/, '');
  return { url, rest: tidyRest(src.slice(0, start) + ' ' + src.slice(end)) };
}

function encodeQuery(q) {
  return encodeURIComponent(q).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}

/**
 * A Google Maps search link for a venue: "…/maps/search/?api=1&query=<name, address>".
 * Longer than 600 characters → the name alone; still longer (or nothing to search) → ''.
 * Every character that map links may not contain (e.g. an apostrophe) is percent-encoded.
 * @param {string} name
 * @param {string} [address]
 * @returns {string}
 */
export function mapSearchUrl(name, address) {
  const n = cleanText(name);
  const a = cleanText(address);
  const base = 'https://www.google.com/maps/search/?api=1&query=';
  const q = [n, a].filter(Boolean).join(', ');
  if (!q) return '';
  let url = base + encodeQuery(q);
  if (url.length > LIMITS.mapUrl && n) url = base + encodeQuery(n);
  return url.length > LIMITS.mapUrl ? '' : url;
}

/* =====================================================================
   Phone numbers (SPEC §5.6)
   ===================================================================== */

function nationalLength(code) {
  const row = PHONE_CODES.find((r) => r[0] === code);
  return row ? row[2] : null;
}

function phoneMessage(len) {
  if (!len) return 'Please check the number — type it with + and the country code.';
  const sample = '98765432109876'.slice(0, len);
  const cut = Math.ceil(len / 2);
  return 'Please check the number — ' + len + ' digits, like ' + sample.slice(0, cut) + ' ' + sample.slice(cut) +
    ', or type it with + and the country code.';
}

/**
 * Turns a typed phone number into full international digits (SPEC §5.6):
 * spaces, "-", ".", "(", ")" are removed; "+" or "00" means already international;
 * otherwise one leading 0 is dropped and `code` is added when the national length fits.
 * @param {string} input what the person typed, e.g. '098765 43210' or '+91 98765-43210'
 * @param {string} code default country code (digits), e.g. '91'
 * @returns {{ok: boolean, digits: string, message: string}} message is '' when ok
 */
export function normalizePhone(input, code) {
  const cc = /^[0-9]{1,4}$/.test(String(code == null ? '' : code)) ? String(code) : '';
  const len = cc ? nationalLength(cc) : null;
  const fail = { ok: false, digits: '', message: phoneMessage(len) };
  let v = String(input == null ? '' : input).replace(/[\s\-.()]/g, '');
  let intl = false;
  if (v.startsWith('+')) { intl = true; v = v.slice(1); }
  if (!/^[0-9]+$/.test(v)) return fail;
  if (!intl && v.startsWith('00')) { intl = true; v = v.slice(2); }
  if (!intl) {
    if (!cc) return fail;
    if (v.startsWith('0')) v = v.slice(1);
    if (len) {
      if (v.length === len) v = cc + v;
      else if (!(v.length === cc.length + len && v.startsWith(cc))) return fail;
    } else {
      v = cc + v;
    }
  }
  if (v.length < 8 || v.length > 15) return fail;
  return { ok: true, digits: v, message: '' };
}

/* =====================================================================
   Template registry (SPEC §7.1)
   ===================================================================== */

const FALLBACK_TEMPLATE = deepFreeze({
  id: 'royal', name: 'Royal Maroon', description: '', themeColor: '#4E1016', ink: '#8A2A24',
  thumb: '', effects: { petals: true, toran: true, sparkles: true }, petals: [],
});
const registryCache = new WeakMap();

function readRegistry(registry) {
  if (isObj(registry) && registryCache.has(registry)) return registryCache.get(registry);
  const list = isObj(registry) && Array.isArray(registry.templates)
    ? registry.templates.filter((t) => isObj(t) && typeof t.id === 'string' && TEMPLATE_ID.test(t.id))
    : [];
  const templates = list.length ? list : [FALLBACK_TEMPLATE];
  const ids = new Set(templates.map((t) => t.id));
  const want = isObj(registry) ? registry.default : undefined;
  const def = typeof want === 'string' && ids.has(want) ? want : ids.has('royal') ? 'royal' : templates[0].id;
  const reg = { templates, ids, def, get: (id) => templates.find((t) => t.id === id) || null };
  if (isObj(registry)) registryCache.set(registry, reg);
  return reg;
}

function petalPairs(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((p) => Array.isArray(p) && p.length === 2 && typeof p[0] === 'string' && typeof p[1] === 'string' && HEX.test(p[0]) && HEX.test(p[1]))
    .slice(0, LIMITS.petals)
    .map((p) => [p[0], p[1]]);
}

function templateEffects(t) {
  const fx = isObj(t) && isObj(t.effects) ? t.effects : {};
  const out = {};
  for (const k of EFFECTS) out[k] = typeof fx[k] === 'boolean' ? fx[k] : true;
  return out;
}

/**
 * The registry entry for a template id, or the registry default's entry when the id is
 * unknown (never null; a built-in Royal Maroon entry is used when the registry is missing).
 * @param {object} registry parsed templates/templates.json
 * @param {string} id
 * @returns {object}
 */
export function templateFor(registry, id) {
  const reg = readRegistry(registry);
  return reg.get(id) || reg.get(reg.def) || FALLBACK_TEMPLATE;
}

/* =====================================================================
   Field → step (SPEC §4.2)
   ===================================================================== */

/**
 * The wizard step that fixes a field. Accepts config paths ("couple.first.name",
 * "events.2.venue", "photos.p3", "texts.quote") and state paths ("bride.father", "wedding.date",
 * "albums.0.title", "message.text"). Unknown fields → 'couple'.
 * @param {string} field
 * @returns {'couple'|'wedding'|'events'|'photos'|'music'|'design'|'share'}
 */
export function stepForField(field) {
  const top = String(field == null ? '' : field).split('.')[0];
  return Object.hasOwn(FIELD_STEPS, top) ? FIELD_STEPS[top] : 'couple';
}

/* =====================================================================
   validateConfig (SPEC §4.1) — the publish server's validate_config mirrors this
   ===================================================================== */

function tooLong(label, max) {
  return label + ' is too long — please use at most ' + max + ' letters.';
}

// a string field: absent → default (or "required" error); wrong type → error; cleaned, then length-checked
function vText(obj, key, field, o, err) {
  const def = o.def === undefined ? '' : o.def;
  if (!has(obj, key)) {
    if (o.required) err(field, o.requiredMsg);
    return def;
  }
  const raw = obj[key];
  if (typeof raw !== 'string') {
    err(field, o.required ? o.requiredMsg : o.label + ' could not be read — please type it again.');
    return def;
  }
  const v = cleanText(raw, !!o.multiline);
  const n = codePoints(v);
  if (o.min && n < o.min) err(field, o.requiredMsg);
  else if (n > o.max) err(field, tooLong(o.label, o.max));
  return v;
}

function vEnum(obj, key, field, allowed, def, err, msg) {
  if (!has(obj, key)) return def;
  const v = typeof obj[key] === 'string' ? cleanText(obj[key]) : null;
  if (v !== null && allowed.includes(v)) return v;
  err(field, msg);
  return def;
}

function vPattern(obj, key, field, re, def, err, msg) {
  if (!has(obj, key)) return def;
  const v = typeof obj[key] === 'string' ? cleanText(obj[key]) : null;
  if (v !== null && re.test(v)) return v;
  err(field, msg);
  return def;
}

function vMapUrl(obj, key, field, label, err) {
  if (!has(obj, key)) return '';
  const v = typeof obj[key] === 'string' ? cleanText(obj[key]) : null;
  if (v === '') return '';
  if (v !== null && isMapUrl(v)) return v;
  err(field, label + ' ' + MAP_MESSAGE);
  return '';
}

function vRef(obj, key, field, ids, err, msg) {
  if (!has(obj, key)) return '';
  const v = typeof obj[key] === 'string' ? cleanText(obj[key]) : null;
  if (v === '' || (v !== null && ids.has(v))) return v;
  err(field, msg);
  return '';
}

function vIdList(obj, key, field, ids, o, err, msg) {
  if (!has(obj, key)) {
    if (o.required) err(field, msg);
    return [];
  }
  const list = obj[key];
  if (!Array.isArray(list) || list.length > o.max || list.length < (o.min || 0)) {
    err(field, msg);
    return [];
  }
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const v = typeof list[i] === 'string' ? cleanText(list[i]) : null;
    if (v === null || !ids.has(v) || (o.distinct && out.includes(v))) {
      err(field, msg);
      return [];
    }
    out.push(v);
  }
  return out;
}

function vPair(obj, key, ids, err, msg) {
  if (!has(obj, key)) return '';
  const raw = obj[key];
  if (typeof raw === 'string' && cleanText(raw) === '') return '';
  if (!isObj(raw)) {
    err(key, msg);
    return '';
  }
  const pick = (k) => {
    if (!has(raw, k)) return '';
    const v = typeof raw[k] === 'string' ? cleanText(raw[k]) : null;
    return v === '' || (v !== null && ids.has(v)) ? v : null;
  };
  const tall = pick('tall');
  const wide = pick('wide');
  if (tall === null || wide === null || (!tall && !wide)) {
    err(key, msg);
    return '';
  }
  return { tall, wide };
}

function defaultRole(side, pos) {
  const first = side === 'groom' ? 'The Groom' : 'The Bride';
  const second = side === 'groom' ? 'The Bride' : 'The Groom';
  return pos === 'first' ? first : second;
}

function vCouple(c, side, photoIds, err) {
  const out = {};
  const box = own(c, 'couple');
  const boxOk = !has(c, 'couple') || isObj(box);
  if (!boxOk) err('couple', 'The names of the couple could not be read — please type them again.');
  for (const pos of ['first', 'second']) {
    const f = 'couple.' + pos;
    const role = defaultRole(side, pos);
    if (boxOk && has(box, pos) && !isObj(box[pos])) {
      err(f, 'The ' + pos + ' person on the card could not be read — please type the names again.');
      out[pos] = { name: '', role, parents: '', photo: '' };
      continue;
    }
    const p = boxOk && isObj(own(box, pos)) ? box[pos] : {};
    const where = pos === 'first' ? 'first' : 'second';
    out[pos] = {
      name: vText(p, 'name', f + '.name', {
        min: 1, max: LIMITS.name, required: boxOk,
        requiredMsg: 'Please type the ' + where + ' name on the card.', label: 'The ' + where + ' name on the card',
      }, err),
      role: vText(p, 'role', f + '.role', { max: LIMITS.role, def: role, label: 'The role under the ' + where + ' name' }, err),
      parents: vText(p, 'parents', f + '.parents', { max: LIMITS.parents, label: 'The parents line of the ' + where + ' person' }, err),
      photo: vRef(p, 'photo', f + '.photo', photoIds, err, 'The photo of the ' + where + ' person is missing — please choose it again.'),
    };
  }
  return out;
}

// time zone and offset are read before the date (the date's offset must equal utcOffset) but reported after `city`
function vZone(c) {
  const problems = [];
  let tz = 'Asia/Kolkata';
  if (has(c, 'timeZone')) {
    const v = typeof c.timeZone === 'string' ? cleanText(c.timeZone) : null;
    if (v !== null && ZONE_OFFSET.has(v)) tz = v;
    else problems.push(['timeZone', "Please choose the wedding's time zone again."]);
  }
  const zoneOffset = ZONE_OFFSET.get(tz);
  let offset = zoneOffset;
  if (has(c, 'utcOffset')) {
    const v = typeof c.utcOffset === 'string' ? cleanText(c.utcOffset) : null;
    if (v === zoneOffset) offset = v;
    else {
      if (v !== null) offset = v;
      problems.push(['utcOffset', 'The time zone could not be read — please choose it again.']);
    }
  }
  return { tz, offset, zoneOffset, report: (err) => problems.forEach(([f, m]) => err(f, m)) };
}

function vDate(c, offset, err) {
  if (!has(c, 'date')) {
    err('date', 'Please choose the wedding date.');
    return '';
  }
  const v = typeof c.date === 'string' ? cleanText(c.date) : null;
  if (!v) {
    err('date', 'Please choose the wedding date.');
    return '';
  }
  const m = DATETIME_RE.exec(v);
  if (!m || !realDate(+m[1], +m[2], +m[3], 2020, 2100)) {
    err('date', 'Please choose the wedding date again — it must be a real date between 2020 and 2100.');
    return v;
  }
  if (m[4] !== undefined) {
    if (+m[4] > 23 || +m[5] > 59) err('date', 'Please choose the wedding time again.');
    else if (m[6] !== offset) err('date', 'The wedding time does not match the time zone — please choose the time zone again.');
  }
  return v;
}

function vEventDate(e, field, err) {
  if (!has(e, 'date')) return '';
  const v = typeof e.date === 'string' ? cleanText(e.date) : null;
  if (v === '') return '';
  const m = v === null ? null : DATE_RE.exec(v);
  if (m && realDate(+m[1], +m[2], +m[3], 2020, 2100)) return v;
  err(field, 'Please choose the date of this function again — it must be a real date between 2020 and 2100.');
  return '';
}

function vVenue(c, err) {
  const out = { name: '', address: '', mapUrl: '' };
  if (!has(c, 'venue')) return out;
  const v = c.venue;
  if (!isObj(v)) {
    err('venue', 'The venue could not be read — please type it again.');
    return out;
  }
  out.name = vText(v, 'name', 'venue.name', { max: LIMITS.venueName, label: 'The venue name' }, err);
  out.address = vText(v, 'address', 'venue.address', { max: LIMITS.venueAddress, label: 'The venue address' }, err);
  out.mapUrl = vMapUrl(v, 'mapUrl', 'venue.mapUrl', 'The venue map link', err);
  return out;
}

function vEvents(c, err) {
  if (!has(c, 'events')) return [];
  const list = c.events;
  if (!Array.isArray(list)) {
    err('events', 'The functions could not be read — please add them again.');
    return [];
  }
  if (list.length > LIMITS.events) {
    err('events', 'Only ' + LIMITS.events + ' functions fit on the card — please remove some.');
    return [];
  }
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    const f = 'events.' + i;
    if (!isObj(e)) {
      err(f, 'A function could not be read — please add it again.');
      continue;
    }
    out.push({
      icon: vEnum(e, 'icon', f + '.icon', ICONS, 'lotus', err, 'Please choose the picture for this function again.'),
      name: vText(e, 'name', f + '.name', {
        min: 1, max: LIMITS.eventName, required: true,
        requiredMsg: 'Please type a name for every function.', label: 'A function name',
      }, err),
      note: vText(e, 'note', f + '.note', { max: LIMITS.eventNote, label: 'A function note' }, err),
      date: vEventDate(e, f + '.date', err),
      time: vText(e, 'time', f + '.time', { max: LIMITS.eventTime, label: 'A function time' }, err),
      venue: vText(e, 'venue', f + '.venue', { max: LIMITS.eventVenue, label: 'A function place' }, err),
      mapUrl: vMapUrl(e, 'mapUrl', f + '.mapUrl', "A function's map link", err),
    });
  }
  return out;
}

function vRsvp(c, err) {
  const out = { whatsapp: '' };
  if (!has(c, 'rsvp')) return out;
  if (!isObj(c.rsvp)) {
    err('rsvp', 'The WhatsApp number for replies could not be read — please type it again.');
    return out;
  }
  out.whatsapp = vPattern(c.rsvp, 'whatsapp', 'rsvp.whatsapp', /^(?:[0-9]{8,15})?$/, '', err,
    'Please check the WhatsApp number for replies — it needs the country code and 8 to 15 digits, like 91 98765 43210.');
  return out;
}

function vMessage(c, err) {
  const msg = 'Please write the WhatsApp message for guests.';
  const v = vText(c, 'whatsappMessage', 'whatsappMessage', {
    min: 1, max: LIMITS.message, multiline: true, required: true, requiredMsg: msg, label: 'The WhatsApp message',
  }, err);
  const n = codePoints(v);
  if (n >= 1 && n <= LIMITS.message && !v.includes('{link}')) {
    err('whatsappMessage', 'The WhatsApp message must contain {link} — that is where the invitation link goes.');
  }
  return v;
}

function photoIdsOf(photos) {
  const ids = new Set();
  if (isObj(photos)) for (const k of Object.keys(photos)) if (ID_RE.p.test(k)) ids.add(k);
  return ids;
}

function wholeIn(v, lo, hi) {
  return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
}

function vPhoto(v, id, site) {
  if (!isObj(v)) return null;
  const sRaw = own(v, 's');
  const lRaw = own(v, 'l');
  const s = typeof sRaw === 'string' ? cleanText(sRaw) : null;
  const l = typeof lRaw === 'string' ? cleanText(lRaw) : null;
  if (s === null || l === null) return null;
  if (site && (s !== 'photos/' + id + '-800.jpg' || l !== 'photos/' + id + '-1600.jpg')) return null;
  const w = own(v, 'w');
  const h = own(v, 'h');
  if (!wholeIn(w, 1, LIMITS.photoSide) || !wholeIn(h, 1, LIMITS.photoSide)) return null;
  const out = { s, l, w, h };
  if (has(v, 'f')) {
    const f = v.f;
    if (!Array.isArray(f) || f.length !== 2 || !wholeIn(f[0], 0, 100) || !wholeIn(f[1], 0, 100)) return null;
    out.f = [f[0], f[1]];
  }
  return out;
}

function vPhotos(c, site, err) {
  const out = {};
  if (!has(c, 'photos')) return out;
  const p = c.photos;
  if (!isObj(p)) {
    err('photos', 'The photos could not be read — please add them again.');
    return out;
  }
  const keys = Object.keys(p);
  if (keys.length > LIMITS.photos) {
    err('photos', 'Only ' + LIMITS.photos + ' photos fit on the card — please remove some.');
    return out;
  }
  if (keys.some((k) => !ID_RE.p.test(k))) {
    err('photos', 'The photos could not be read — please add them again.');
    return out;
  }
  for (const id of keys) {
    const photo = vPhoto(p[id], id, site);
    if (photo) out[id] = photo;
    else err('photos.' + id, 'A photo could not be read — please add it again.');
  }
  return out;
}

function vGallery(c, ids, err) {
  if (!has(c, 'gallery')) return [];
  const g = c.gallery;
  if (!Array.isArray(g)) {
    err('gallery', 'The photo albums could not be read — please set them up again.');
    return [];
  }
  if (g.length > LIMITS.albums) {
    err('gallery', 'Only ' + LIMITS.albums + ' albums fit on the card — please remove some.');
    return [];
  }
  const out = [];
  for (let i = 0; i < g.length; i++) {
    const a = g[i];
    const f = 'gallery.' + i;
    if (!isObj(a)) {
      err(f, 'A photo album could not be read — please set it up again.');
      continue;
    }
    out.push({
      title: vText(a, 'title', f + '.title', { max: LIMITS.albumTitle, label: 'An album title' }, err),
      layout: vEnum(a, 'layout', f + '.layout', LAYOUTS, 'grid', err, 'Please choose the style of this album again.'),
      note: vText(a, 'note', f + '.note', { max: LIMITS.albumNote, label: 'An album note' }, err),
      photos: vIdList(a, 'photos', f + '.photos', ids, { min: 1, max: LIMITS.albumPhotos, required: true }, err,
        'Every album needs 1 to 60 photos.'),
    });
  }
  return out;
}

function vMusic(c, site, err) {
  if (!has(c, 'music')) return '';
  const v = typeof c.music === 'string' ? cleanText(c.music) : null;
  if (v !== null && (!site || v === '' || MUSIC_PATH.test(v))) return v;
  err('music', 'The song could not be read — please add it again.');
  return '';
}

function vMusicStart(c, err) {
  if (!has(c, 'musicStart')) return 0;
  const v = c.musicStart;
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= LIMITS.musicStart) return v;
  err('musicStart', 'The song start must be between 0 and 10 minutes.');
  return 0;
}

function vEffects(c, err) {
  const out = { ...DESIGN_DEFAULT_EFFECTS };
  if (!has(c, 'effects')) return out;
  const e = c.effects;
  if (!isObj(e)) {
    err('effects', 'Please switch the effects on or off again.');
    return out;
  }
  for (const k of EFFECTS) {
    if (!has(e, k)) continue;
    if (typeof e[k] === 'boolean') out[k] = e[k];
    else err('effects.' + k, 'Please switch the effects on or off again.');
  }
  return out;
}

function vPetals(c, reg, templateId, err) {
  const fromRegistry = () => petalPairs((reg.get(templateId) || reg.get(reg.def) || FALLBACK_TEMPLATE).petals);
  if (!has(c, 'petals')) return fromRegistry();
  const list = c.petals;
  const ok = Array.isArray(list) && list.length <= LIMITS.petals && list.every((p) =>
    Array.isArray(p) && p.length === 2 && p.every((x) => typeof x === 'string' && HEX.test(cleanText(x))));
  if (!ok) {
    err('petals', 'Please choose the design again.');
    return fromRegistry();
  }
  return list.map((p) => [cleanText(p[0]), cleanText(p[1])]);
}

const TEXT_LABELS = {
  coverEyebrow: 'the small line on the cover', openButton: 'the open button', tapHint: 'the “Tap to open” hint',
  heroEyebrow: 'the line above the names', inviteEyebrow: 'the small line above the invitation',
  inviteTitle: 'the invitation title', inviteLead: 'the invitation message', inviteNote: 'the line under the couple',
  dateEyebrow: 'the small line above the date', dateTitle: 'the date title', calendarButton: 'the calendar button',
  eventsEyebrow: 'the small line above the functions', eventsTitle: 'the functions title',
  venueEyebrow: 'the small line above the venue', venueTitle: 'the venue title', mapButton: 'the map button',
  quote: 'the blessing quote', momentsEyebrow: 'the small line above the photos', momentsTitle: 'the photos title',
  closingEyebrow: 'the small line above the closing', closingTitle: 'the closing title',
  closingLead: 'the closing message', rsvpButton: 'the RSVP button', shareButton: 'the share button',
};

function vTexts(c, err) {
  const out = {};
  if (!has(c, 'texts')) return out;
  const t = c.texts;
  if (!isObj(t)) {
    err('texts', 'The changed wording could not be read — please type it again.');
    return out;
  }
  for (const k of TEXT_KEYS) {
    if (!Object.hasOwn(t, k)) continue;
    const label = 'The wording of ' + TEXT_LABELS[k];
    out[k] = vText(t, k, 'texts.' + k, { max: LIMITS.text, multiline: true, label }, err);
  }
  return out;
}

/**
 * Validates and cleans an engine config exactly like the publish server (SPEC §4.1).
 * Strings are cleaned first (cleanText; multi-line only for texts.* and whatsappMessage),
 * lengths are code points, unknown keys are dropped at every level, absent keys get their
 * defaults, present-but-invalid values are errors. Errors are listed in the order of the §4
 * EngineConfig interface (the server reports the first one).
 * mode 'site' also checks the media paths (`photos/<id>-800.jpg`, `music/m<id>.<ext>`);
 * mode 'preview' accepts any media URL strings (they are never uploaded).
 * @param {*} config
 * @param {{registry: object, mode?: 'site'|'preview'}} opts
 * @returns {{ok: boolean, config: object, errors: {field: string, message: string, step: string}[]}}
 */
export function validateConfig(config, { registry, mode = 'site' } = {}) {
  const reg = readRegistry(registry);
  const site = mode !== 'preview';
  const errors = [];
  const err = (field, message) => { errors.push({ field, message, step: stepForField(field) }); };
  if (!isObj(config)) err('', 'The card details are missing or could not be read.');
  const c = isObj(config) ? config : {};
  const photoIds = photoIdsOf(own(c, 'photos'));
  const out = {};

  out.side = vEnum(c, 'side', 'side', SIDES, 'couple', err, 'Please choose who is sending the invitation.');
  out.template = vEnum(c, 'template', 'template', [...reg.ids], reg.def, err, 'Please choose a design.');
  out.couple = vCouple(c, out.side, photoIds, err);
  out.invocation = vText(c, 'invocation', 'invocation', { max: LIMITS.invocation, label: 'The blessing at the top' }, err);
  out.shubh = vText(c, 'shubh', 'shubh', { max: LIMITS.shubh, label: 'The line on the cover' }, err);
  const zone = vZone(c);
  out.date = vDate(c, zone.offset, err);
  out.timeText = vText(c, 'timeText', 'timeText', { max: LIMITS.timeText, label: 'The time wording' }, err);
  out.city = vText(c, 'city', 'city', { max: LIMITS.city, label: 'The city' }, err);
  zone.report(err);
  out.timeZone = zone.tz;
  out.utcOffset = zone.zoneOffset;
  out.venue = vVenue(c, err);
  out.events = vEvents(c, err);
  out.rsvp = vRsvp(c, err);
  out.phoneCode = vPattern(c, 'phoneCode', 'phoneCode', /^[0-9]{1,4}$/, '91', err,
    'Please choose the country code for WhatsApp numbers again.');
  out.guestLabel = vText(c, 'guestLabel', 'guestLabel', {
    max: LIMITS.guestLabel, def: 'A special invitation for', label: "The line above a guest's name",
  }, err);
  out.whatsappMessage = vMessage(c, err);
  out.photos = vPhotos(c, site, err);
  out.heroPhotos = vIdList(c, 'heroPhotos', 'heroPhotos', photoIds, { max: LIMITS.heroPhotos, distinct: true }, err,
    'Please choose the photos for the cover slideshow again (up to 6).');
  out.invitePhoto = vRef(c, 'invitePhoto', 'invitePhoto', photoIds, err, 'Please choose the photo in the big frame again.');
  out.quotePhoto = vPair(c, 'quotePhoto', photoIds, err, 'Please choose the photo behind the blessing again.');
  out.closingPhoto = vPair(c, 'closingPhoto', photoIds, err, 'Please choose the last photo, at the end, again.');
  out.widePhotos = vIdList(c, 'widePhotos', 'widePhotos', photoIds, { max: Infinity }, err,
    'The photos could not be read — please add them again.');
  out.gallery = vGallery(c, photoIds, err);
  if (has(c, 'films') && !(Array.isArray(c.films) && c.films.length === 0)) err('films', 'Films cannot be added to a card yet.');
  out.films = [];
  out.music = vMusic(c, site, err);
  out.musicStart = vMusicStart(c, err);
  out.effects = vEffects(c, err);
  out.petals = vPetals(c, reg, out.template, err);
  out.texts = vTexts(c, err);
  return { ok: errors.length === 0, config: out, errors };
}

/* =====================================================================
   The state: newState, newId, normalizeState (SPEC §5)
   ===================================================================== */

/**
 * A fresh card: one linked Wedding function (e1), one album "Our Moments" (a2), seq 3,
 * the registry's default design and its effects (SPEC §5.1).
 * @param {object} registry parsed templates/templates.json
 * @returns {object} state
 */
export function newState(registry) {
  const reg = readRegistry(registry);
  return {
    app: 'wedding-card-maker',
    version: 1,
    seq: 3,
    template: reg.def,
    sender: 'bride',
    order: 'bride-first',
    bride: { name: '', father: '', mother: '', parentsLine: '', photo: '' },
    groom: { name: '', father: '', mother: '', parentsLine: '', photo: '' },
    invocation: '॥ श्री गणेशाय नमः ॥',
    blessing: '॥ शुभ विवाह ॥',
    wedding: { date: '', time: '', timeText: '', city: '', timeZone: 'Asia/Kolkata' },
    venue: { name: '', address: '', mapUrl: '' },
    rsvp: { whatsapp: '', code: '91' },
    events: [{ id: 'e1', icon: 'wedding', name: 'Wedding', note: '', linked: true, date: '', time: '', where: 'venue', venue: '', mapUrl: '' }],
    photos: [],
    cover: [],
    invitePhoto: '',
    quotePhoto: { tall: '', wide: '' },
    closingPhoto: { tall: '', wide: '' },
    albums: [{ id: 'a2', title: 'Our Moments', layout: 'grid', note: '' }],
    music: null,
    effects: templateEffects(reg.get(reg.def)),
    texts: {},
    message: { text: '', basedOn: '', signedBy: '' },
    siteUrl: '',
  };
}

/**
 * Takes the next id for a new photo ('p'), song ('m'), album ('a') or function ('e') and
 * advances `state.seq` (ids are never reused). Throws once 9999 ids have been used.
 * @param {object} state mutated
 * @param {'p'|'m'|'a'|'e'} prefix
 * @returns {string} e.g. 'p12'
 */
export function newId(state, prefix) {
  if (!Object.hasOwn(ID_RE, prefix)) throw new TypeError('newId: prefix must be p, m, a or e');
  const seq = Number.isInteger(state.seq) && state.seq >= 1 ? state.seq : 1;
  if (seq > LIMITS.seq) throw new Error('This card cannot take any more photos or functions. Please make a new card.');
  state.seq = seq + 1;
  return prefix + seq;
}

const idNum = (id) => +String(id).slice(1);

function sText(v, max, fallback, multiline) {
  return typeof v === 'string' ? clampText(cleanText(v, multiline), max) : fallback;
}

function sPick(v, allowed, fallback) {
  return typeof v === 'string' && allowed.includes(v) ? v : fallback;
}

function sDay(v) {
  const d = typeof v === 'string' ? cleanText(v) : '';
  return parseDay(d) ? d : '';
}

function sLink(v, max) {
  const u = typeof v === 'string' ? cleanText(v) : '';
  return LINK_RE.test(u) && codePoints(u) <= max ? u : '';
}

function sPerson(raw) {
  const p = isObj(raw) ? raw : {};
  const photo = own(p, 'photo');
  return {
    name: sText(own(p, 'name'), LIMITS.hardText, ''),
    father: sText(own(p, 'father'), LIMITS.parentName, ''),
    mother: sText(own(p, 'mother'), LIMITS.parentName, ''),
    parentsLine: sText(own(p, 'parentsLine'), LIMITS.parentsLine, ''),
    photo: typeof photo === 'string' ? photo : '',
  };
}

function sAlbums(list, note) {
  const out = [];
  const seen = new Set();
  for (const a of list.slice(0, LIMITS.albums)) {
    const id = own(a, 'id');
    if (typeof id !== 'string' || !ID_RE.a.test(id) || seen.has(id)) {
      note('an album with a missing or repeated id was left out');
      continue;
    }
    seen.add(id);
    out.push({
      id,
      title: sText(own(a, 'title'), LIMITS.albumTitle, ''),
      layout: sPick(own(a, 'layout'), LAYOUTS, 'grid'),
      note: sText(own(a, 'note'), LIMITS.albumNote, ''),
    });
  }
  return out;
}

function sFocus(v) {
  if (!Array.isArray(v) || v.length !== 2) return null;
  const [x, y] = v;
  if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  const c = (n) => Math.min(100, Math.max(0, Math.round(n)));
  return [c(x), c(y)];
}

function sPhotos(list, albumIds, note) {
  const out = [];
  const seen = new Set();
  for (const p of list.slice(0, LIMITS.photos)) {
    const id = own(p, 'id');
    if (typeof id !== 'string' || !ID_RE.p.test(id) || seen.has(id)) {
      note('a photo with a missing or repeated id was left out');
      continue;
    }
    const w = own(p, 'w');
    const h = own(p, 'h');
    const wi = typeof w === 'number' && Number.isFinite(w) ? Math.round(w) : 0;
    const hi = typeof h === 'number' && Number.isFinite(h) ? Math.round(h) : 0;
    if (wi < 1 || wi > LIMITS.photoSide || hi < 1 || hi > LIMITS.photoSide) {
      note('photo ' + id + ' has no usable size and was left out');
      continue;
    }
    seen.add(id);
    const album = own(p, 'album');
    const sig = own(p, 'sig');
    out.push({
      id, w: wi, h: hi,
      album: typeof album === 'string' && albumIds.has(album) ? album : '',
      focus: sFocus(own(p, 'focus')),
      sig: typeof sig === 'string' && /^[0-9]{1,15}-[0-9]{1,16}$/.test(sig) ? sig : '',
    });
  }
  return out;
}

function sMusic(m, note) {
  if (m === null || m === undefined) return null;
  const id = own(m, 'id');
  const extRaw = own(m, 'ext');
  const ext = typeof extRaw === 'string' ? extRaw.toLowerCase() : '';
  if (!isObj(m) || typeof id !== 'string' || !ID_RE.m.test(id) || !AUDIO_OK.includes(ext)) {
    note('the song could not be read and was left out');
    return null;
  }
  const size = own(m, 'size');
  const bytes = typeof size === 'number' && Number.isFinite(size) && size >= 0 ? Math.round(size) : 0;
  if (bytes > LIMITS.musicBytes) {
    note('the song is larger than 15 MB and was left out');
    return null;
  }
  if (own(m, 'type') !== AUDIO_TYPE[ext]) note('the song type was corrected');
  const duration = own(m, 'duration');
  const start = own(m, 'start');
  return {
    id,
    name: sText(own(m, 'name'), LIMITS.musicName, '') || 'song.' + ext,
    ext,
    type: AUDIO_TYPE[ext],
    size: bytes,
    duration: typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 ? duration : null,
    start: typeof start === 'number' && Number.isFinite(start) ? Math.min(LIMITS.musicStart, Math.max(0, start)) : 0,
  };
}

function sEvents(list, note) {
  const out = [];
  const seen = new Set();
  let linkedSeen = false;
  for (const e of list.slice(0, LIMITS.events)) {
    if (!isObj(e)) {
      note('a function could not be read and was left out');
      continue;
    }
    let id = own(e, 'id');
    if (typeof id !== 'string' || !ID_RE.e.test(id) || seen.has(id)) id = null;     // gets a new id below
    else seen.add(id);
    const linked = own(e, 'linked') === true && !linkedSeen;
    if (linked) linkedSeen = true;
    out.push({
      id,
      icon: sPick(own(e, 'icon'), ICONS, 'lotus'),
      name: sText(own(e, 'name'), LIMITS.hardText, ''),
      note: sText(own(e, 'note'), LIMITS.hardText, ''),
      linked,
      date: sDay(own(e, 'date')),
      time: sText(own(e, 'time'), LIMITS.hardText, ''),
      where: sPick(own(e, 'where'), WHERES, ''),
      venue: sText(own(e, 'venue'), LIMITS.hardText, ''),
      mapUrl: sLink(own(e, 'mapUrl'), LIMITS.mapUrl),
    });
  }
  return out;
}

function sPair(v, ids) {
  const pick = (k) => {
    const x = own(v, k);
    return typeof x === 'string' && ids.has(x) ? x : '';
  };
  return { tall: pick('tall'), wide: pick('wide') };
}

function buildState(raw, registry, note) {
  const reg = readRegistry(registry);
  const s = newState(registry);
  if (!isObj(raw)) {
    note('the saved card is not readable');
    return s;
  }
  if (own(raw, 'app') !== undefined && own(raw, 'app') !== 'wedding-card-maker') note('this is not a Wedding Card Maker card');

  const t = own(raw, 'template');
  if (typeof t === 'string' && reg.ids.has(t)) s.template = t;
  else if (t !== undefined) note('the design was not found, so the default design is used');
  s.sender = sPick(own(raw, 'sender'), SIDES, s.sender);
  s.order = sPick(own(raw, 'order'), ORDERS, s.order);
  s.bride = sPerson(own(raw, 'bride'));
  s.groom = sPerson(own(raw, 'groom'));
  s.invocation = sText(own(raw, 'invocation'), LIMITS.hardText, s.invocation);
  s.blessing = sText(own(raw, 'blessing'), LIMITS.hardText, s.blessing);

  const w = own(raw, 'wedding');
  const time = cleanText(own(w, 'time'));
  s.wedding = {
    date: sDay(own(w, 'date')),
    time: TIME_RE.test(time) ? time : '',
    timeText: sText(own(w, 'timeText'), LIMITS.hardText, ''),
    city: sText(own(w, 'city'), LIMITS.hardText, ''),
    timeZone: sPick(own(w, 'timeZone'), [...ZONE_OFFSET.keys()], 'Asia/Kolkata'),
  };
  const v = own(raw, 'venue');
  s.venue = {
    name: sText(own(v, 'name'), LIMITS.hardText, ''),
    address: sText(own(v, 'address'), LIMITS.hardText, ''),
    mapUrl: sLink(own(v, 'mapUrl'), LIMITS.mapUrl),
  };
  const r = own(raw, 'rsvp');
  const waRaw = own(r, 'whatsapp');
  const wa = typeof waRaw === 'string' ? waRaw.replace(/[^0-9]/g, '').slice(0, 20) : '';
  const code = own(r, 'code');
  s.rsvp = { whatsapp: wa, code: typeof code === 'string' && /^[0-9]{1,4}$/.test(code) ? code : '91' };

  const albums = own(raw, 'albums');                 // each raw value is read once, then only the copy is used
  if (Array.isArray(albums)) s.albums = sAlbums(albums, note);
  const albumIds = new Set(s.albums.map((a) => a.id));
  const photos = own(raw, 'photos');
  if (Array.isArray(photos)) s.photos = sPhotos(photos, albumIds, note);
  s.music = sMusic(own(raw, 'music'), note);
  const events = own(raw, 'events');
  if (Array.isArray(events)) s.events = sEvents(events, note);

  // the id counter must stay above every id in use (ids are never reused)
  let top = 0;
  for (const list of [s.albums, s.photos, s.events]) for (const x of list) if (x.id) top = Math.max(top, idNum(x.id));
  if (s.music) top = Math.max(top, idNum(s.music.id));
  const seq = own(raw, 'seq');
  s.seq = Math.min(LIMITS.seq + 1, Math.max(Number.isInteger(seq) && seq >= 1 ? seq : 1, top + 1));
  for (const e of s.events) {
    if (e.id) continue;
    if (s.seq > LIMITS.seq) break;
    e.id = newId(s, 'e');
    note('a function got a new id');
  }
  s.events = s.events.filter((e) => e.id);

  const ids = new Set(s.photos.map((p) => p.id));
  const ref = (x) => (typeof x === 'string' && ids.has(x) ? x : '');
  s.bride.photo = ref(s.bride.photo);
  s.groom.photo = ref(s.groom.photo);
  const cover = own(raw, 'cover');
  s.cover = [];
  if (Array.isArray(cover)) {
    for (const x of cover.slice(0, LIMITS.heroPhotos)) if (ref(x) && !s.cover.includes(x)) s.cover.push(x);
  }
  s.invitePhoto = ref(own(raw, 'invitePhoto'));
  s.quotePhoto = sPair(own(raw, 'quotePhoto'), ids);
  s.closingPhoto = sPair(own(raw, 'closingPhoto'), ids);

  const fx = own(raw, 'effects');
  const fxDefault = templateEffects(reg.get(s.template));
  s.effects = {};
  for (const k of EFFECTS) {
    const on = own(fx, k);
    s.effects[k] = typeof on === 'boolean' ? on : fxDefault[k];
  }

  const texts = own(raw, 'texts');
  s.texts = {};
  if (isObj(texts)) {
    for (const k of TEXT_KEYS) {
      if (!Object.hasOwn(texts, k)) continue;
      const val = sText(texts[k], LIMITS.hardText, '', true);
      if (val) s.texts[k] = val;
    }
  }
  const msg = own(raw, 'message');
  s.message = {
    text: sText(own(msg, 'text'), LIMITS.message, '', true),
    basedOn: sText(own(msg, 'basedOn'), LIMITS.message, '', true),
    signedBy: sText(own(msg, 'signedBy'), LIMITS.signedBy, ''),
  };
  const site = cleanText(own(raw, 'siteUrl'));
  s.siteUrl = SITE_URL_RE.test(site) && codePoints(site) <= LIMITS.siteUrl ? site : '';
  return s;
}

/**
 * Makes a safe state out of anything (a saved draft, a card.json from a zip, server data).
 * Builds a fresh object from the schema (never merges the input), cuts arrays to their
 * limits before looking at them, enforces id patterns, enums, links, phone digits and the
 * song type allowlist, drops references to unknown ids, replaces an unknown design with the
 * registry default and never throws. `problems` lists, in plain words, what was changed.
 * Text limits that are config rules (names ≤ 40 …) are kept so validateState can report them.
 * @param {*} raw
 * @param {{registry: object}} opts
 * @returns {{state: object, problems: string[]}}
 */
export function normalizeState(raw, { registry } = {}) {
  const problems = [];
  const note = (m) => { if (problems.length < 200) problems.push(m); };
  try {
    return { state: buildState(raw, registry, note), problems };
  } catch (e) {
    note('the saved card could not be read (' + (e && e.message ? e.message : String(e)) + ')');
    let state;
    try { state = newState(registry); } catch (e2) { state = newState(null); }
    return { state, problems };
  }
}

/* =====================================================================
   Derived values
   ===================================================================== */

/**
 * The couple's names in display order (`state.order`). With `preview`, empty names become
 * 'Bride' / 'Groom' so the preview never looks broken.
 * @param {object} state
 * @param {{preview?: boolean}} [opts]
 * @returns {[string, string]}
 */
export function displayNames(state, { preview = false } = {}) {
  const s = isObj(state) ? state : {};
  const bride = cleanText(own(own(s, 'bride'), 'name')) || (preview ? 'Bride' : '');
  const groom = cleanText(own(own(s, 'groom'), 'name')) || (preview ? 'Groom' : '');
  return own(s, 'order') === 'groom-first' ? [groom, bride] : [bride, groom];
}

/**
 * Title for "My cards": 'Aditi & Vikas (bride's side)' / '(groom's side)'; just the names
 * for the couple; 'New wedding card' while no name is typed.
 * @param {object} state
 * @returns {string}
 */
export function deriveTitle(state) {
  const names = displayNames(state).filter(Boolean).join(' & ') || 'New wedding card';
  const side = own(state, 'sender');
  return names + (side === 'bride' ? " (bride's side)" : side === 'groom' ? " (groom's side)" : '');
}

/**
 * Base name of the backup zip: 'aditi-vikas-wedding-card-2026-12-02' (ASCII slugs of the
 * names in display order, each at most 20 characters; 'wedding-card-<date>' without them).
 * @param {object} state
 * @param {Date|string} [today]
 * @returns {string}
 */
export function zipBaseName(state, today) {
  const slugs = displayNames(state).map((n) => slugify(n, 20)).filter(Boolean);
  return (slugs.length ? slugs.join('-') + '-' : '') + 'wedding-card-' + isoToday(today);
}

// the first word of a name, lower-case, with dots treated as spaces ("Mr.Sharma" → "mr")
function firstWord(name) {
  return String(name).trim().split(/[\s.]+/)[0].toLowerCase();
}
const TITLE_WORDS = new Set(['mr', 'mrs', 'ms', 'miss', 'dr', 'shri', 'sri', 'smt', 'shrimati', 'late', 'lt', 'sh', 'prof', 'col',
  'capt', 'maj', 'er', 'adv', 'sw', 'swa', 'swargiya', 'स्व', 'स्वर्गीय', 'श्री', 'श्रीमती']);
const LATE_WORDS = new Set(['late', 'lt', 'sw', 'swa', 'swargiya', 'स्व', 'स्वर्गीय']);
const RANK_AFTER_LT = new Set(['col', 'colonel', 'gen', 'general', 'cdr', 'cmdr', 'commander']);

function withTitle(name, title) {
  return TITLE_WORDS.has(firstWord(name)) ? name : title + ' ' + name;
}

// "Late …", "Lt. …", "Sw. …", "Swargiya …", "स्व. …", "स्वर्गीय …" (but "Lt. Col. …" is a rank)
function isLate(name) {
  const words = String(name).trim().split(/[\s.]+/).map((w) => w.toLowerCase());
  if (!LATE_WORDS.has(words[0])) return false;
  return !(words[0] === 'lt' && RANK_AFTER_LT.has(words[1]));
}

function parentNames(person, livingOnly) {
  const f = cleanText(own(person, 'father'));
  const m = cleanText(own(person, 'mother'));
  return [
    f && !(livingOnly && isLate(f)) ? withTitle(f, 'Mr.') : '',
    m && !(livingOnly && isLate(m)) ? withTitle(m, 'Mrs.') : '',
  ].filter(Boolean);
}

/**
 * The parents line of the bride or groom: `parentsLine` when typed, else
 * 'Daughter of Mr. F & Mrs. M' / 'Son of …' (titles are not added to a name that already
 * starts with one; a missing parent is left out; '' when both are missing).
 * @param {object} person state.bride or state.groom
 * @param {'bride'|'groom'} who
 * @returns {string}
 */
export function parentsText(person, who) {
  const line = cleanText(own(person, 'parentsLine'));
  if (line) return line;
  const names = parentNames(person, false);
  return names.length ? (who === 'groom' ? 'Son' : 'Daughter') + ' of ' + names.join(' & ') : '';
}

function photoIdSet(s) {
  return new Set((Array.isArray(s.photos) ? s.photos : []).map((p) => own(p, 'id')).filter((id) => typeof id === 'string'));
}

function coverIds(s, ids) {
  const out = [];
  for (const id of Array.isArray(s.cover) ? s.cover : []) {
    if (typeof id === 'string' && ids.has(id) && !out.includes(id)) out.push(id);
    if (out.length >= LIMITS.heroPhotos) break;
  }
  return out;
}

/**
 * Ids of the photos the card shows: cover ∪ big frame ∪ quote/closing (tall + wide) ∪ the
 * bride's and groom's portraits ∪ photos in an existing album — plus the first photo when the
 * cover is empty (the slideshow falls back to it). Only ids that exist in `state.photos`.
 * @param {object} state
 * @returns {Set<string>}
 */
export function usedPhotoIds(state) {
  const s = isObj(state) ? state : {};
  const ids = photoIdSet(s);
  const used = new Set();
  const add = (id) => { if (typeof id === 'string' && ids.has(id)) used.add(id); };
  const cover = coverIds(s, ids);
  cover.forEach(add);
  add(s.invitePhoto);
  for (const pair of [s.quotePhoto, s.closingPhoto]) {
    add(own(pair, 'tall'));
    add(own(pair, 'wide'));
  }
  add(own(s.bride, 'photo'));
  add(own(s.groom, 'photo'));
  const albums = new Set((Array.isArray(s.albums) ? s.albums : []).map((a) => own(a, 'id')));
  const photos = Array.isArray(s.photos) ? s.photos : [];
  for (const p of photos) if (own(p, 'album') && albums.has(p.album)) add(p.id);
  if (!cover.length && photos.length) add(own(photos[0], 'id'));
  return used;
}

function effectiveDate(s, ev) {
  return ev.linked ? sDay(own(s.wedding, 'date')) : sDay(ev.date);
}

/**
 * Functions in card order: walk the state order carrying the last seen date (an undated
 * function takes the date of the one before it, '' if none), then a stable sort by that date.
 * A linked function's date is the wedding date. Returns the state's own event objects.
 * @param {object} state
 * @returns {object[]}
 */
export function sortedEvents(state) {
  const s = isObj(state) ? state : {};
  const events = (Array.isArray(s.events) ? s.events : []).filter(isObj);
  let carry = '';
  const keyed = events.map((ev, i) => {
    const d = effectiveDate(s, ev);
    if (d) carry = d;
    return { ev, i, key: d || carry };
  });
  keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.i - b.i));
  return keyed.map((k) => k.ev);
}

// the functions that go on the card, in order (named, at most 12)
function cardEvents(s) {
  return sortedEvents(s).filter((ev) => cleanText(ev.name)).slice(0, LIMITS.events);
}

// albums that appear in the gallery: [{album, index, ids}] (≥ 1 photo, state order, ≤ 6)
function galleryAlbums(s) {
  const photos = Array.isArray(s.photos) ? s.photos : [];
  const out = [];
  (Array.isArray(s.albums) ? s.albums : []).forEach((album, index) => {
    if (!isObj(album) || out.length >= LIMITS.albums) return;
    const ids = photos.filter((p) => own(p, 'album') && p.album === album.id).map((p) => p.id);
    if (ids.length) out.push({ album, index, ids });
  });
  return out;
}

function venueInfo(s) {
  const name = cleanText(own(s.venue, 'name'));
  const address = cleanText(own(s.venue, 'address'));
  const typed = cleanText(own(s.venue, 'mapUrl'));
  return {
    name, address,
    line: clampText([name, address].filter(Boolean).join(', '), LIMITS.eventVenue),
    map: typed || (name ? mapSearchUrl(name, address) : ''),
  };
}

function eventConfig(s, ev, venue, weddingDay) {
  const out = {
    icon: ICONS.includes(ev.icon) ? ev.icon : 'lotus',
    name: cleanText(ev.name), note: cleanText(ev.note), date: '', time: '', venue: '', mapUrl: '',
  };
  const w = isObj(s.wedding) ? s.wedding : {};
  if (ev.linked) {
    out.date = weddingDay;
    out.time = cleanText(w.timeText) || formatTime(w.time);
    out.venue = venue.line;
    out.mapUrl = venue.map;
    return out;
  }
  out.date = cleanText(ev.date);
  out.time = cleanText(ev.time);
  if (ev.where === 'venue') {
    out.venue = venue.line;
    out.mapUrl = venue.map;
  } else if (ev.where === 'home') {
    out.venue = 'At Residence';
  } else if (ev.where === 'other') {
    out.venue = cleanText(ev.venue);
    out.mapUrl = cleanText(ev.mapUrl);
  }
  return out;
}

function zoneRow(id) {
  return TIME_ZONES.find((z) => z[0] === id) || TIME_ZONES[0];
}

/**
 * Derives the engine config (window.WEDDING, SPEC §4) from the state (SPEC §5.2). Always
 * emits every §4 key, in the §4 order. mode 'site': media paths `photos/<id>-800.jpg`,
 * `photos/<id>-1600.jpg`, `music/<mid>.<ext>`. mode 'preview': `s` = `l` =
 * `opts.photoUrl(id, 's')`, music = `opts.musicUrl` (a string, or a function of the song id),
 * empty names → 'Bride'/'Groom', empty date → today + 30 days. Only shown photos are included.
 * @param {object} state
 * @param {{registry: object, mode?: 'site'|'preview', photoUrl?: Function, musicUrl?: string|Function, today?: Date|string}} opts
 * @returns {object} engine config
 */
export function toEngineConfig(state, opts = {}) {
  const s = isObj(state) ? state : newState(opts.registry);
  const reg = readRegistry(opts.registry);
  const preview = opts.mode === 'preview';
  const tpl = reg.get(s.template) || reg.get(reg.def) || FALLBACK_TEMPLATE;
  const sender = SIDES.includes(s.sender) ? s.sender : 'couple';
  const used = usedPhotoIds(s);
  const pid = (id) => (typeof id === 'string' && used.has(id) ? id : '');
  const person = (who) => {
    const p = isObj(s[who]) ? s[who] : {};
    return {
      name: cleanText(p.name) || (preview ? (who === 'bride' ? 'Bride' : 'Groom') : ''),
      role: who === 'bride' ? 'The Bride' : 'The Groom',
      parents: parentsText(p, who),
      photo: pid(p.photo),
    };
  };
  const bride = person('bride');
  const groom = person('groom');
  const w = isObj(s.wedding) ? s.wedding : {};
  const zone = zoneRow(w.timeZone);
  let day = cleanText(w.date);
  if (preview && !isWeddingDay(day)) day = addDays(isoToday(opts.today), 30);
  let time = cleanText(w.time);
  if (preview && !TIME_RE.test(time)) time = '';
  const venue = venueInfo(s);
  const ids = photoIdSet(s);

  const photos = {};
  const wide = [];
  for (const p of Array.isArray(s.photos) ? s.photos : []) {
    if (!isObj(p) || !used.has(p.id)) continue;
    let small, large;
    if (preview) {
      const u = typeof opts.photoUrl === 'function' ? opts.photoUrl(p.id, 's') : '';
      small = large = typeof u === 'string' ? u : '';
    } else {
      small = 'photos/' + p.id + '-800.jpg';
      large = 'photos/' + p.id + '-1600.jpg';
    }
    const entry = { s: small, l: large, w: p.w, h: p.h };
    if (Array.isArray(p.focus) && p.focus.length === 2) entry.f = [p.focus[0], p.focus[1]];
    photos[p.id] = entry;
    if (p.w > p.h * 1.15) wide.push(p.id);
  }
  let hero = coverIds(s, ids);
  const firstId = Array.isArray(s.photos) && s.photos.length ? own(s.photos[0], 'id') : undefined;
  if (!hero.length && firstId && used.has(firstId)) hero = [firstId];
  const pair = (v) => {
    const tall = pid(own(v, 'tall'));
    const wd = pid(own(v, 'wide'));
    return tall || wd ? { tall: tall || wd, wide: wd || tall } : '';
  };

  let music = '';
  const m = isObj(s.music) && ID_RE.m.test(s.music.id) && AUDIO_OK.includes(s.music.ext) ? s.music : null;
  if (m && preview) {
    const u = typeof opts.musicUrl === 'function' ? opts.musicUrl(m.id) : opts.musicUrl;
    music = typeof u === 'string' ? u : '';
  } else if (m) {
    music = 'music/' + m.id + '.' + m.ext;
  }

  const texts = {};
  const family = sender !== 'couple' ? FAMILY_TEXTS[sender] : null;
  const typed = isObj(s.texts) ? s.texts : {};
  for (const k of TEXT_KEYS) {
    const v = Object.hasOwn(typed, k) ? cleanText(typed[k], true) : '';
    if (v) texts[k] = v;
    else if (family && Object.hasOwn(family, k)) texts[k] = family[k];
  }
  const fx = isObj(s.effects) ? s.effects : {};
  const order = s.order === 'groom-first' ? 'groom-first' : 'bride-first';
  const rsvp = isObj(s.rsvp) ? s.rsvp : {};

  return {
    side: sender,
    template: reg.ids.has(s.template) ? s.template : reg.def,
    couple: order === 'groom-first' ? { first: groom, second: bride } : { first: bride, second: groom },
    invocation: cleanText(s.invocation),
    shubh: cleanText(s.blessing),
    date: day && time ? day + 'T' + time + ':00' + zone[1] : day,
    timeText: cleanText(w.timeText),
    city: cleanText(w.city),
    timeZone: zone[0],
    utcOffset: zone[1],
    venue: { name: venue.name, address: venue.address, mapUrl: venue.map },
    events: cardEvents(s).map((ev) => eventConfig(s, ev, venue, day)),
    rsvp: { whatsapp: typeof rsvp.whatsapp === 'string' ? rsvp.whatsapp.replace(/[^0-9]/g, '') : '' },
    phoneCode: typeof rsvp.code === 'string' && /^[0-9]{1,4}$/.test(rsvp.code) ? rsvp.code : '91',
    guestLabel: 'A special invitation for',
    whatsappMessage: messageText(s),
    photos,
    heroPhotos: hero,
    invitePhoto: pid(s.invitePhoto),
    quotePhoto: pair(s.quotePhoto),
    closingPhoto: pair(s.closingPhoto),
    widePhotos: wide,
    gallery: galleryAlbums(s).map((g) => ({
      title: cleanText(g.album.title), layout: LAYOUTS.includes(g.album.layout) ? g.album.layout : 'grid',
      note: cleanText(g.album.note), photos: g.ids,
    })),
    films: [],
    music,
    musicStart: m && typeof m.start === 'number' && Number.isFinite(m.start) ? m.start : 0,
    effects: { petals: fx.petals !== false, toran: fx.toran !== false, sparkles: fx.sparkles !== false },
    petals: petalPairs(tpl.petals),
    texts,
  };
}

/* =====================================================================
   WhatsApp message (SPEC §5.5)
   ===================================================================== */

const VOICE = {
  bride: 'With great joy, we invite you and your family to the wedding of our daughter',
  groom: 'With great joy, we invite you and your family to the wedding of our son',
  couple: 'With great joy, we invite you and your family to our wedding',
};

function messageParts(s) {
  const sender = SIDES.includes(s.sender) ? s.sender : 'couple';
  const bride = cleanText(own(s.bride, 'name')) || 'Bride';
  const groom = cleanText(own(s.groom, 'name')) || 'Groom';
  if (sender === 'bride') return { sender, voice: VOICE.bride, a: bride, joiner: 'with', b: groom };
  if (sender === 'groom') return { sender, voice: VOICE.groom, a: groom, joiner: 'with', b: bride };
  const [a, b] = displayNames(s, { preview: true });
  return { sender, voice: VOICE.couple, a, joiner: '&', b };
}

// the earliest function date before the wedding day ('' when none)
function celebrationsStart(s, weddingDay) {
  if (!weddingDay) return '';
  let first = '';
  for (const ev of Array.isArray(s.events) ? s.events : []) {
    if (!isObj(ev) || !cleanText(ev.name)) continue;
    const d = effectiveDate(s, ev);
    if (d && d < weddingDay && (!first || d < first)) first = d;
  }
  return first;
}

/**
 * The default WhatsApp message for this card (SPEC §5.5), with `{name}` and `{link}`
 * placeholders. Changes whenever the card details change.
 * @param {object} state
 * @returns {string}
 */
export function defaultMessage(state) {
  const s = isObj(state) ? state : {};
  const p = messageParts(s);
  const w = isObj(s.wedding) ? s.wedding : {};
  const day = sDay(w.date);
  const when = cleanText(w.timeText) || formatTime(w.time);
  const info = [];
  if (day) info.push('🗓️ *' + formatDateLong(day) + (when ? ' · ' + when : '') + '*');
  const start = celebrationsStart(s, day);
  if (start) info.push('Celebrations begin on ' + formatDayMonth(start));
  const vName = cleanText(own(s.venue, 'name'));
  const vAddr = cleanText(own(s.venue, 'address'));
  if (vName) info.push('📍 *' + vName + (vAddr ? ', ' + vAddr : '') + '*');

  let signature = cleanText(own(s.message, 'signedBy'));
  if (!signature && p.sender !== 'couple') signature = parentNames(own(s, p.sender), true).join(' & ');
  if (!signature) signature = p.a + ' & ' + p.b;

  return [
    '🙏 Namaste {name} 🙏',
    p.voice,
    '✨ *' + p.a + '* ' + p.joiner + ' *' + p.b + '* ✨',
    info.join('\n'),
    '💌 Your invitation is here:\n{link}',
    'Your presence and blessings will mean the world to us.',
    'With warm regards,\n*' + signature + '*',
  ].filter(Boolean).join('\n\n');
}

/**
 * The message guests get: the family's own `message.text` when typed (with "\n\n{link}"
 * appended when it lacks {link}), else defaultMessage(state).
 * @param {object} state
 * @returns {string}
 */
export function messageText(state) {
  const custom = cleanText(own(own(state, 'message'), 'text'), true);
  if (!custom) return defaultMessage(state);
  return custom.includes('{link}') ? custom : custom + '\n\n{link}';
}

/**
 * Fills a message for sending: `{name}` → the guest's name ('' for everyone, and the space
 * before it goes too: '🙏 Namaste 🙏'), `{link}` → the link (appended when missing).
 * @param {string} text
 * @param {string} name guest name or ''
 * @param {string} link
 * @returns {string}
 */
export function fillMessage(text, name, link) {
  let t = String(text == null ? '' : text);
  if (!t.includes('{link}')) t = t.replace(/\s+$/, '') + '\n\n{link}';
  const n = cleanText(name);
  const l = String(link == null ? '' : link);
  return t.replace(/ ?\{name\}/g, (m) => (n ? (m.charAt(0) === ' ' ? ' ' : '') + n : '')).replace(/\{link\}/g, () => l);
}

/* =====================================================================
   Editing helpers (they change the given state; use them inside update(mutator))
   ===================================================================== */

function ensureAlbum(s) {
  if (!Array.isArray(s.albums)) s.albums = [];
  if (!s.albums.length) s.albums.push({ id: newId(s, 'a'), title: 'Our Moments', layout: 'grid', note: '' });
  return s.albums[0].id;
}

/**
 * Adds a prepared photo to the state (new id, first album — "Our Moments" is created when
 * there is no album). Returns the new entry, or null when 60 photos are already on the card.
 * @param {object} state mutated
 * @param {{w: number, h: number, sig?: string, focus?: number[]|null}} info size of the stored large version
 * @returns {object|null}
 */
export function addPhotoEntry(state, info) {
  if (!Array.isArray(state.photos)) state.photos = [];
  if (state.photos.length >= LIMITS.photos) return null;
  const album = ensureAlbum(state);
  const entry = {
    id: newId(state, 'p'),
    w: Math.round(info.w), h: Math.round(info.h), album,
    focus: sFocus(info.focus), sig: typeof info.sig === 'string' ? info.sig : '',
  };
  state.photos.push(entry);
  return entry;
}

/**
 * Fills empty photo roles automatically after photos are added (SPEC §5.4); never changes
 * a role the family chose and never uses the bride's or groom's portrait.
 * Portrait = h ≥ w. Cover: up to 4 portraits (landscapes only if there is no portrait).
 * Big frame: first portrait not in the cover. Quote, then closing: tall = first unused
 * portrait, wide = first unused landscape (else the tall one). A role is filled only when empty.
 * @param {object} state mutated
 * @returns {object} the same state
 */
export function autoAssignPhotos(state) {
  const photos = (Array.isArray(state.photos) ? state.photos : []).filter(isObj);
  if (!photos.length) return state;
  const personal = new Set([own(state.bride, 'photo'), own(state.groom, 'photo')].filter(Boolean));
  const pool = photos.filter((p) => !personal.has(p.id));
  const portraits = pool.filter((p) => p.h >= p.w);
  const landscapes = pool.filter((p) => p.h < p.w);
  if (!Array.isArray(state.cover)) state.cover = [];
  if (!state.cover.length) state.cover = (portraits.length ? portraits : landscapes).slice(0, LIMITS.coverAuto).map((p) => p.id);
  if (!state.invitePhoto) {
    const pick = portraits.find((p) => !state.cover.includes(p.id)) || portraits[0] || pool[0];
    if (pick) state.invitePhoto = pick.id;
  }
  for (const role of ['quotePhoto', 'closingPhoto']) {
    const cur = isObj(state[role]) ? state[role] : { tall: '', wide: '' };
    if (cur.tall || cur.wide) continue;
    const used = new Set([...state.cover, state.invitePhoto, ...personal,
      own(state.quotePhoto, 'tall'), own(state.quotePhoto, 'wide')].filter(Boolean));
    const tall = portraits.find((p) => !used.has(p.id)) || pool.find((p) => !used.has(p.id)) || pool[0];
    if (!tall) continue;
    used.add(tall.id);
    const wide = landscapes.find((p) => !used.has(p.id)) || tall;
    state[role] = { tall: tall.id, wide: wide.id };
  }
  return state;
}

/**
 * Adds a function from a quick-add chip, before the first function with a later preset
 * rank (engagement 1, haldi 2, mehndi 3, sangeet 4, carnival 4.5, other 4.8, wedding 5,
 * reception 6). New functions have `where: ''`; a Wedding added back while no function is
 * linked is linked to the wedding details again. Returns the new function, or null
 * (unknown chip, or 12 functions already).
 * @param {object} state mutated
 * @param {string} presetId a key of EVENT_PRESETS
 * @returns {object|null}
 */
export function insertEventPreset(state, presetId) {
  const preset = Object.hasOwn(EVENT_PRESETS, presetId) ? EVENT_PRESETS[presetId] : null;
  if (!Array.isArray(state.events)) state.events = [];
  if (!preset || state.events.length >= LIMITS.events) return null;
  const linked = presetId === 'wedding' && !state.events.some((e) => e && e.linked);
  const ev = {
    id: newId(state, 'e'), icon: preset.icon, name: preset.name, note: preset.note, linked,
    date: '', time: '', where: '', venue: '', mapUrl: '',
  };
  let at = state.events.findIndex((e) => (ICON_RANK[e && e.icon] || ICON_RANK.lotus) > preset.rank);
  if (at < 0) at = state.events.length;
  state.events.splice(at, 0, ev);
  return ev;
}

/**
 * "Change" on the linked Wedding function: copies the derived date, time, venue line and
 * map link into the function, keeps "Where?" on the wedding venue (when there is one) and
 * sets `linked: false`. Returns the function, or null when none is linked.
 * @param {object} state mutated
 * @returns {object|null}
 */
export function unlinkWedding(state) {
  const ev = (Array.isArray(state.events) ? state.events : []).find((e) => e && e.linked);
  if (!ev) return null;
  const w = isObj(state.wedding) ? state.wedding : {};
  const venue = venueInfo(state);
  ev.date = sDay(w.date);
  ev.time = cleanText(w.timeText) || formatTime(w.time);
  ev.venue = venue.line;
  ev.mapUrl = venue.map;
  ev.where = venue.name ? 'venue' : '';
  ev.linked = false;
  return ev;
}

/**
 * Chooses a design: sets `state.template` and copies the design's effects (petals, garland,
 * sparkles) into `state.effects` — later toggles by the family win (SPEC §7.1).
 * @param {object} state mutated
 * @param {object} registry parsed templates/templates.json
 * @param {string} id template id
 * @returns {boolean} false (and nothing changed) when the id is not in the registry
 */
export function chooseTemplate(state, registry, id) {
  const t = readRegistry(registry).get(id);
  if (!t) return false;
  state.template = t.id;
  state.effects = templateEffects(t);
  return true;
}

/**
 * A copy of the card for the other family: sender bride ↔ groom, name order flipped,
 * the WhatsApp message and the card's web address reset. Photos keep their ids (copy the
 * media with them).
 * @param {object} state
 * @returns {object} new state
 */
export function otherFamilyCard(state) {
  const s = structuredClone(state);
  s.sender = s.sender === 'bride' ? 'groom' : s.sender === 'groom' ? 'bride' : s.sender;
  s.order = s.order === 'groom-first' ? 'bride-first' : 'groom-first';
  s.message = { text: '', basedOn: '', signedBy: '' };
  s.siteUrl = '';
  return s;
}

function clearPhotoRefs(s, gone) {
  const keep = (id) => (gone.has(id) ? '' : id);
  if (Array.isArray(s.cover)) s.cover = s.cover.filter((id) => !gone.has(id));
  s.invitePhoto = keep(s.invitePhoto);
  for (const role of ['quotePhoto', 'closingPhoto']) {
    if (isObj(s[role])) s[role] = { tall: keep(s[role].tall), wide: keep(s[role].wide) };
  }
  for (const who of ['bride', 'groom']) if (isObj(s[who])) s[who].photo = keep(s[who].photo);
}

/**
 * Matches a state with the media actually stored: photos without both `photo:<id>:s` and
 * `photo:<id>:l` are dropped (and every reference to them cleared); the song is dropped when
 * `music:<mid>` is missing. Does not change the given state.
 * @param {object} state
 * @param {(key: string) => boolean} hasMedia synchronous check of a media key
 * @returns {{state: object, dropped: {photos: number, music: boolean}}}
 */
export function reconcile(state, hasMedia) {
  const s = structuredClone(state);
  const check = (key) => {
    try { return !!hasMedia(key); } catch (e) { return false; }
  };
  const gone = new Set();
  s.photos = (Array.isArray(s.photos) ? s.photos : []).filter((p) => {
    const ok = check('photo:' + p.id + ':s') && check('photo:' + p.id + ':l');
    if (!ok) gone.add(p.id);
    return ok;
  });
  clearPhotoRefs(s, gone);
  let music = false;
  if (s.music && !check('music:' + s.music.id)) {
    s.music = null;
    music = true;
  }
  return { state: s, dropped: { photos: gone.size, music } };
}

/**
 * A copy of the state without the photos the card does not show (for backups and the
 * server; the family is told these stay only on the phone).
 * @param {object} state
 * @returns {object}
 */
export function stripUnusedPhotos(state) {
  const s = structuredClone(state);
  const used = usedPhotoIds(s);
  s.photos = (Array.isArray(s.photos) ? s.photos : []).filter((p) => used.has(p.id));
  return s;
}

/**
 * FNV-1a hash (8 hex digits) of JSON.stringify(config) — tells whether a published card
 * is out of date.
 * @param {object} config
 * @returns {string}
 */
export function configHash(config) {
  return fnv1a(JSON.stringify(config));
}

/* =====================================================================
   validateState (SPEC §5.3)
   ===================================================================== */

function meaningOf(list, value) {
  const row = list.find((r) => r.value === value);
  return row ? row.meaning : 'your own words';
}

// a config error field → the state field the family edits
function stateFieldOf(field, s, ctx) {
  const parts = field.split('.');
  const top = parts[0];
  switch (top) {
    case 'side': return 'sender';
    case 'couple': {
      if (parts.length < 2) return 'bride.name';
      const who = (parts[1] === 'first') === (s.order !== 'groom-first') ? 'bride' : 'groom';
      const k = parts[2];
      return who + '.' + (k === 'parents' ? 'parentsLine' : k === 'photo' ? 'photo' : 'name');
    }
    case 'shubh': return 'blessing';
    case 'date': return ctx.timeBad ? 'wedding.time' : 'wedding.date';
    case 'timeText': return 'wedding.timeText';
    case 'city': return 'wedding.city';
    case 'timeZone': case 'utcOffset': return 'wedding.timeZone';
    case 'phoneCode': return 'rsvp.code';
    case 'whatsappMessage': case 'guestLabel': return 'message.text';
    case 'photos': case 'widePhotos': return 'photos';
    case 'heroPhotos': return 'cover';
    case 'musicStart': return 'music.start';
    case 'petals': return 'template';
    case 'events': {
      const ev = ctx.events[+parts[1]];
      if (!ev || parts.length < 3) return 'events';
      const i = s.events.indexOf(ev);
      const k = parts[2];
      const fromVenue = ev.linked || ev.where === 'venue';
      if (k === 'venue' && fromVenue) return 'venue.name';
      if (k === 'mapUrl' && fromVenue) return 'venue.mapUrl';
      if (k === 'date' && ev.linked) return ctx.timeBad ? 'wedding.time' : 'wedding.date';
      if (k === 'time' && ev.linked) return 'wedding.timeText';
      return 'events.' + i + '.' + k;
    }
    case 'gallery': {
      const g = ctx.gallery[+parts[1]];
      if (!g) return 'albums';
      return 'albums.' + g.index + (parts[2] && parts[2] !== 'photos' ? '.' + parts[2] : '');
    }
    default: return field;
  }
}

/**
 * Everything that blocks saving or publishing (errors) and what the Share step should
 * point out (warnings). Runs the state checks, then toEngineConfig(site) + validateConfig as
 * a safety net. Items `{step, field, message}` — `field` is a state path ("bride.name",
 * "wedding.date", "events.2.mapUrl", "albums.0.title"); `message` names what to fix in plain
 * words. Both lists are in wizard-step order.
 * @param {object} state
 * @param {{registry: object, today?: Date|string}} opts
 * @returns {{errors: {step: string, field: string, message: string}[], warnings: {step: string, field: string, message: string}[]}}
 */
export function validateState(state, { registry, today } = {}) {
  const s = isObj(state) ? state : newState(registry);
  const reg = readRegistry(registry);
  const errors = [];
  const warnings = [];
  const E = (field, message) => errors.push({ step: stepForField(field), field, message });
  const W = (field, message) => warnings.push({ step: stepForField(field), field, message });
  const len = (v) => codePoints(cleanText(v));
  const day = isoToday(today);

  // Step 1 — couple
  for (const who of ['bride', 'groom']) {
    const p = isObj(s[who]) ? s[who] : {};
    const label = who === 'bride' ? "bride's" : "groom's";
    const name = cleanText(p.name);
    if (!name) E(who + '.name', 'Please type the ' + label + ' first name.');
    else if (codePoints(name) > LIMITS.name) E(who + '.name', tooLong('The ' + label + ' name', LIMITS.name));
    if (len(p.father) > LIMITS.parentName) E(who + '.father', tooLong('The ' + label + " father's name", LIMITS.parentName));
    if (len(p.mother) > LIMITS.parentName) E(who + '.mother', tooLong('The ' + label + " mother's name", LIMITS.parentName));
    if (len(p.parentsLine) > LIMITS.parentsLine) E(who + '.parentsLine', tooLong('The ' + label + ' parents line', LIMITS.parentsLine));
  }
  if (len(s.invocation) > LIMITS.invocation) E('invocation', tooLong('The blessing at the top', LIMITS.invocation));

  // Step 2 — wedding
  const w = isObj(s.wedding) ? s.wedding : {};
  const date = cleanText(w.date);
  if (!date) E('wedding.date', 'Please choose the wedding date.');
  else if (!isWeddingDay(date)) E('wedding.date', 'Please choose the wedding date again — it must be a real date between 2020 and 2100.');
  const time = cleanText(w.time);
  if (time && !TIME_RE.test(time)) E('wedding.time', 'Please choose the wedding time again.');
  if (len(w.timeText) > LIMITS.timeText) E('wedding.timeText', tooLong('The time wording', LIMITS.timeText));
  if (len(w.city) > LIMITS.city) E('wedding.city', tooLong('The city', LIMITS.city));
  const v = isObj(s.venue) ? s.venue : {};
  if (len(v.name) > LIMITS.venueName) E('venue.name', tooLong('The venue name', LIMITS.venueName));
  if (len(v.address) > LIMITS.venueAddress) E('venue.address', tooLong('The venue address', LIMITS.venueAddress));
  if (cleanText(v.mapUrl) && !isMapUrl(v.mapUrl)) E('venue.mapUrl', 'The map link ' + MAP_MESSAGE);
  const r = isObj(s.rsvp) ? s.rsvp : {};
  const wa = cleanText(r.whatsapp);
  if (wa && !/^[0-9]{8,15}$/.test(wa)) {
    E('rsvp.whatsapp', 'Please check the WhatsApp number for replies — it needs the country code and 8 to 15 digits, like 91 98765 43210.');
  }
  if (!/^[0-9]{1,4}$/.test(String(r.code == null ? '' : r.code))) E('rsvp.code', 'Please choose the country code for the WhatsApp number.');

  // Step 3 — functions
  const events = Array.isArray(s.events) ? s.events : [];
  if (events.length > LIMITS.events) {
    E('events', 'Only ' + LIMITS.events + ' functions fit on the card — please remove ' + (events.length - LIMITS.events) + '.');
  }
  events.forEach((ev, i) => {
    if (!isObj(ev)) return;
    const name = cleanText(ev.name);
    const called = name ? '“' + name + '”' : 'a function';
    const f = 'events.' + i + '.';
    if (codePoints(name) > LIMITS.eventName) E(f + 'name', tooLong('The function name ' + called, LIMITS.eventName));
    if (len(ev.note) > LIMITS.eventNote) E(f + 'note', tooLong('The note for ' + called, LIMITS.eventNote));
    if (ev.linked) return;
    if (len(ev.time) > LIMITS.eventTime) E(f + 'time', tooLong('The time of ' + called, LIMITS.eventTime));
    const d = cleanText(ev.date);
    if (d && !isWeddingDay(d)) E(f + 'date', 'Please choose the date of ' + called + ' again.');
    if (ev.where === 'other') {
      if (len(ev.venue) > LIMITS.eventVenue) E(f + 'venue', tooLong('The place of ' + called, LIMITS.eventVenue));
      if (cleanText(ev.mapUrl) && !isMapUrl(ev.mapUrl)) E(f + 'mapUrl', 'The map link for ' + called + ' ' + MAP_MESSAGE);
    }
  });

  // Step 4 — photos
  const photos = Array.isArray(s.photos) ? s.photos : [];
  if (photos.length > LIMITS.photos) {
    E('photos', 'Only ' + LIMITS.photos + ' photos fit on the card — please remove ' + (photos.length - LIMITS.photos) + '.');
  }
  const albums = Array.isArray(s.albums) ? s.albums : [];
  if (albums.length > LIMITS.albums) {
    E('albums', 'Only ' + LIMITS.albums + ' albums fit on the card — please remove ' + (albums.length - LIMITS.albums) + '.');
  }
  albums.forEach((a, i) => {
    if (!isObj(a)) return;
    if (len(a.title) > LIMITS.albumTitle) E('albums.' + i + '.title', tooLong('The album title “' + cleanText(a.title) + '”', LIMITS.albumTitle));
    if (len(a.note) > LIMITS.albumNote) E('albums.' + i + '.note', tooLong('The album note', LIMITS.albumNote));
  });
  if (Array.isArray(s.cover) && s.cover.length > LIMITS.heroPhotos) {
    E('cover', 'Only ' + LIMITS.heroPhotos + ' photos fit in the cover slideshow — please remove ' + (s.cover.length - LIMITS.heroPhotos) + '.');
  }

  // Step 5 — song
  const m = s.music;
  if (m !== null && m !== undefined) {
    if (!isObj(m) || !AUDIO_OK.includes(m.ext) || m.type !== AUDIO_TYPE[m.ext] || !ID_RE.m.test(m.id)) {
      E('music', "This song can't be used. Please add an MP3, M4A or AAC song.");
    } else {
      if (typeof m.size === 'number' && m.size > LIMITS.musicBytes) {
        E('music', 'This song is ' + Math.round(m.size / MB) + ' MB. It must be under 15 MB — an MP3 of a 4-minute song is usually 4–8 MB.');
      }
      if (len(m.name) > LIMITS.musicName) E('music', tooLong('The song name', LIMITS.musicName));
      if (!(typeof m.start === 'number' && m.start >= 0 && m.start <= LIMITS.musicStart)) E('music.start', 'The song start must be between 0 and 10 minutes.');
    }
  }

  // Step 6 — design
  if (!reg.ids.has(s.template)) E('template', 'Please choose a design.');
  if (len(s.blessing) > LIMITS.shubh) E('blessing', tooLong('The line on the cover', LIMITS.shubh));
  const texts = isObj(s.texts) ? s.texts : {};
  for (const k of TEXT_KEYS) {
    if (Object.hasOwn(texts, k) && codePoints(cleanText(texts[k], true)) > LIMITS.text) {
      E('texts.' + k, tooLong('The wording of ' + TEXT_LABELS[k], LIMITS.text));
    }
  }

  // Step 7 — share
  const msg = isObj(s.message) ? s.message : {};
  if (codePoints(cleanText(msg.text, true)) > LIMITS.message) E('message.text', tooLong('The WhatsApp message', LIMITS.message));
  if (len(msg.signedBy) > LIMITS.signedBy) E('message.signedBy', tooLong('The “Signed by” name', LIMITS.signedBy));
  const site = cleanText(s.siteUrl);
  if (site && !(SITE_URL_RE.test(site) && codePoints(site) <= LIMITS.siteUrl)) {
    E('siteUrl', 'The web address of the card must start with https:// — please check it.');
  }

  // safety net: the engine config must pass the same rules as the server
  const ctx = { events: cardEvents(s), gallery: galleryAlbums(s), timeBad: !!time && !TIME_RE.test(time) };
  const result = validateConfig(toEngineConfig(s, { registry, mode: 'site', today: day }), { registry, mode: 'site' });
  for (const e of result.errors) {
    const field = stateFieldOf(e.field, s, ctx);
    if (!errors.some((x) => x.field === field || x.message === e.message)) E(field, e.message);
  }

  // warnings (do not block)
  if (!photos.length) W('photos', 'No photos yet — the card looks best with a few.');
  const venueName = cleanText(v.name);
  if (!venueName) W('venue.name', 'No wedding venue yet — the venue section is hidden on the card.');
  else if (!cleanText(v.mapUrl)) W('venue.mapUrl', 'No map link for the venue — guests get a Google Maps search for “' + venueName + '” instead.');
  if (!s.music) W('music', 'No song yet — the card will play no music.');
  if (!wa) W('rsvp.whatsapp', 'No WhatsApp number for replies — the card will have no RSVP button.');
  if (isWeddingDay(date)) {
    if (daysFromToday(date, day) < 0) W('wedding.date', 'The wedding date is in the past — please check it.');
    else if (date > addMonths(day, 18)) W('wedding.date', 'The wedding date is more than 18 months away — please check the year.');
  }
  events.forEach((ev, i) => {
    if (!isObj(ev)) return;
    const name = cleanText(ev.name);
    if (!name) W('events.' + i + '.name', 'A function has no name, so it is not shown on the card.');
    else if (!ev.linked && !ev.where) W('events.' + i + '.where', '“' + name + '” has no place yet — choose “Where?” for it.');
  });
  const unused = photos.length - usedPhotoIds(s).size;
  if (unused === 1) W('photos', '1 photo is not used on the card, so it stays only on this phone.');
  else if (unused > 1) W('photos', unused + ' photos are not used on the card, so they stay only on this phone.');
  const inv = cleanText(s.invocation);
  if (inv) W('invocation', 'Blessing at the top of the card: “' + inv + '” — ' + meaningOf(BLESSINGS, inv) + '.');
  const cover = cleanText(s.blessing);
  if (cover) W('blessing', 'Line on the cover: “' + cover + '” — ' + meaningOf(COVER_LINES, cover) + '.');

  const rank = (x) => STEPS.indexOf(x.step);
  const bySteps = (list) => list.map((x, i) => ({ x, i })).sort((a, b) => rank(a.x) - rank(b.x) || a.i - b.i).map((o) => o.x);
  return { errors: bySteps(errors), warnings: bySteps(warnings) };
}
