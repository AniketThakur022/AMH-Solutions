"""Wedding Card Maker — publish server (SPEC §8).

Serves the builder (``/``, ``/builder/…``, ``/engine/…``, ``/templates/…`` and nothing else
from card-maker/), the publish API (``/api/…``) and published cards (``/c/<slug>/…``).
Python standard library + Flask only.

    python app.py              development server on 127.0.0.1:$PORT (default 8000)
    python app.py cleanup      delete abandoned (uncommitted > 48 h) and expired cards now
    gunicorn -k gthread --threads 8 -w 2 --timeout 120 -b 127.0.0.1:8000 app:app

Every setting is an environment variable; README.md lists them all.

Security notes
* Edit keys are made by the client (32 random bytes, base64url); only sha256(key) is stored
  and compared with hmac.compare_digest. Unknown slug and wrong key give the same 404.
* Published sites are built at request time from the trusted engine/template files plus the
  validated config; user-supplied HTML/JS/CSS is never stored or served. Media files are
  opened only by names the server builds from validated ids.
* Raw IP addresses are never stored or logged (an HMAC of the address, IPv6 per /64, is
  used for rate limits). Edit keys, Authorization headers and query strings of /c/ are
  never logged.
"""

import calendar
import fcntl
import hashlib
import hmac
import ipaddress
import json
import logging
import math
import mimetypes
import os
import re
import secrets
import shutil
import sqlite3
import sys
import tempfile
import threading
import time
import unicodedata
import urllib.parse
from contextlib import contextmanager
from datetime import datetime, timezone

from flask import Flask, Response, jsonify, redirect, request, send_file
from werkzeug.exceptions import HTTPException, NotFound
from werkzeug.middleware.proxy_fix import ProxyFix
from werkzeug.routing import BaseConverter, ValidationError

SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(SERVER_DIR)                      # the card-maker/ folder

KB = 1024
MB = 1024 * 1024
HOUR = 3600
DAY = 86400

log = logging.getLogger('wedding-card-maker')


class ConfigError(RuntimeError):
    """A setting is wrong; the server refuses to start (message says which one)."""


# =====================================================================
#  Text rules and validate_config (SPEC §4.1) — mirrors builder/state.js validateConfig
#  line by line (same order of checks, same error fields, same messages).
# =====================================================================

# JavaScript's String.prototype.trim() / regex \s set: WhiteSpace + LineTerminator
# (Python's str.strip() differs: it keeps U+FEFF and strips U+001C–U+001F and U+0085).
JS_SPACE = ('\t\n\x0b\x0c\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008'
            '\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff')
_STRIP_SINGLE = re.compile(r'[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]')
_STRIP_MULTI = re.compile(r'[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]')


def clean_text(s, multiline=False):
    """SPEC §4.1 cleaning, exactly like util.js cleanText: removes C0/C1 controls (keeps
    "\\n" when multiline, after turning "\\r\\n"/"\\r" into "\\n"), removes the bidi controls
    U+202A–U+202E and U+2066–U+2069, keeps ZWJ/ZWNJ, then trims like JavaScript."""
    if not isinstance(s, str):
        return ''
    if multiline:
        s = s.replace('\r\n', '\n').replace('\r', '\n')
        return _STRIP_MULTI.sub('', s).strip(JS_SPACE)
    return _STRIP_SINGLE.sub('', s).strip(JS_SPACE)


TIME_ZONES = (
    ('Asia/Kolkata', '+05:30'), ('Asia/Kathmandu', '+05:45'), ('Asia/Dhaka', '+06:00'),
    ('Asia/Colombo', '+05:30'), ('Asia/Dubai', '+04:00'), ('Asia/Riyadh', '+03:00'),
    ('Asia/Singapore', '+08:00'),
)
ZONE_OFFSET = dict(TIME_ZONES)
ICONS = ('haldi', 'mehndi', 'sangeet', 'wedding', 'reception', 'carnival', 'engagement', 'lotus')
SIDES = ('bride', 'groom', 'couple')
LAYOUTS = ('grid', 'coverflow', 'ribbon')
EFFECTS = ('petals', 'toran', 'sparkles')
TEXT_KEYS = (
    'coverEyebrow', 'openButton', 'tapHint', 'heroEyebrow', 'inviteEyebrow', 'inviteTitle', 'inviteLead',
    'inviteNote', 'dateEyebrow', 'dateTitle', 'calendarButton', 'eventsEyebrow', 'eventsTitle', 'venueEyebrow',
    'venueTitle', 'mapButton', 'quote', 'momentsEyebrow', 'momentsTitle', 'closingEyebrow', 'closingTitle',
    'closingLead', 'rsvpButton', 'shareButton',
)
TEXT_LABELS = {
    'coverEyebrow': 'the small line on the cover', 'openButton': 'the open button', 'tapHint': 'the “Tap to open” hint',
    'heroEyebrow': 'the line above the names', 'inviteEyebrow': 'the small line above the invitation',
    'inviteTitle': 'the invitation title', 'inviteLead': 'the invitation message', 'inviteNote': 'the line under the couple',
    'dateEyebrow': 'the small line above the date', 'dateTitle': 'the date title', 'calendarButton': 'the calendar button',
    'eventsEyebrow': 'the small line above the functions', 'eventsTitle': 'the functions title',
    'venueEyebrow': 'the small line above the venue', 'venueTitle': 'the venue title', 'mapButton': 'the map button',
    'quote': 'the blessing quote', 'momentsEyebrow': 'the small line above the photos', 'momentsTitle': 'the photos title',
    'closingEyebrow': 'the small line above the closing', 'closingTitle': 'the closing title',
    'closingLead': 'the closing message', 'rsvpButton': 'the RSVP button', 'shareButton': 'the share button',
}
LIMITS = {
    'name': 40, 'role': 30, 'parents': 140, 'invocation': 80, 'shubh': 80, 'timeText': 40, 'city': 60,
    'venueName': 80, 'venueAddress': 160, 'mapUrl': 600, 'events': 12, 'eventName': 40, 'eventNote': 140,
    'eventTime': 40, 'eventVenue': 250, 'guestLabel': 60, 'message': 2000, 'text': 400, 'photos': 60,
    'photoSide': 10000, 'heroPhotos': 6, 'albums': 6, 'albumTitle': 40, 'albumNote': 140, 'albumPhotos': 60,
    'musicStart': 600, 'petals': 8,
}
DESIGN_DEFAULT_EFFECTS = {'petals': True, 'toran': True, 'sparkles': True}
MAP_MESSAGE = "doesn't look like a Google Maps or Apple Maps link. In the Maps app, tap Share, copy the link and paste it here."

ID_P = re.compile(r'p[0-9]{1,4}')
TEMPLATE_ID = re.compile(r'[a-z][a-z0-9-]{1,23}')
HEX = re.compile(r'#[0-9a-fA-F]{6}')
DATE_RE = re.compile(r'([0-9]{4})-([0-9]{2})-([0-9]{2})')
DATETIME_RE = re.compile(r'([0-9]{4})-([0-9]{2})-([0-9]{2})(?:T([0-9]{2}):([0-9]{2}):00([+-][0-9]{2}:[0-9]{2}))?')
MUSIC_PATH = re.compile(r'music/m[0-9]{1,4}\.(mp3|m4a|aac)')
RSVP_RE = re.compile(r'(?:[0-9]{8,15})?')
PHONE_CODE_RE = re.compile(r'[0-9]{1,4}')

_MAP_TLD = r'(?:com|[a-z]{2,3}|co\.[a-z]{2}|com\.[a-z]{2})'
MAP_HOSTS = (
    (re.compile(r'maps\.app\.goo\.gl'), ''),
    (re.compile(r'goo\.gl'), '/maps'),
    (re.compile(r'maps\.google\.' + _MAP_TLD), ''),
    (re.compile(r'(?:www\.)?google\.' + _MAP_TLD), '/maps'),
    (re.compile(r'maps\.apple\.com'), ''),
    (re.compile(r'maps\.apple'), ''),
)
# JavaScript /[\s<>"'`\\]/ ; the scheme is matched with explicit ASCII classes (JS /i without
# the u flag never folds non-ASCII letters onto ASCII ones, Python's re.I would)
_MAP_BAD = re.compile(r'[\t\n\x0b\x0c\r \xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff<>"\'`\\]')
_MAP_URL = re.compile(r'[Hh][Tt][Tt][Pp][Ss]?://([^/?#]*)(.*)', re.S)


def is_map_url(url):
    """SPEC §5.7 isMapUrl: http(s), ≤ 600 code points, no whitespace or <>"'`\\, host on the list."""
    s = clean_text(url)
    if not s or len(s) > LIMITS['mapUrl'] or _MAP_BAD.search(s):
        return False
    m = _MAP_URL.fullmatch(s)
    if not m:
        return False
    host = m.group(1).lower()
    rest = m.group(2)
    return any(rx.fullmatch(host) and (not path or rest.startswith(path)) for rx, path in MAP_HOSTS)


def _is_leap(y):
    return y % 4 == 0 and (y % 100 != 0 or y % 400 == 0)


def _days_in_month(y, m):
    return (31, 29 if _is_leap(y) else 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31)[m - 1]


def _real_date(y, m, d, min_y, max_y):
    return min_y <= y <= max_y and 1 <= m <= 12 and 1 <= d <= _days_in_month(y, m)


def _is_obj(v):
    return isinstance(v, dict)


def _has(o, k):
    return isinstance(o, dict) and k in o


def _own(o, k):
    return o[k] if _has(o, k) else None


def _whole_in(v, lo, hi):
    """JavaScript: typeof v === 'number' && Number.isInteger(v) && lo <= v <= hi."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return False
    if isinstance(v, float) and not (math.isfinite(v) and v.is_integer()):
        return False
    return lo <= v <= hi


def _num_out(v):
    """A JSON number as JavaScript would print it (1067.0 → 1067)."""
    if isinstance(v, float) and v.is_integer():
        return int(v)
    return v


FALLBACK_TEMPLATE = {
    'id': 'royal', 'name': 'Royal Maroon', 'description': '', 'themeColor': '#4E1016', 'ink': '#8A2A24',
    'thumb': '', 'effects': dict(DESIGN_DEFAULT_EFFECTS), 'petals': [],
}


class Registry:
    """templates/templates.json read like state.js readRegistry (first entry of an id wins)."""

    def __init__(self, raw):
        templates = []
        if _is_obj(raw) and isinstance(raw.get('templates'), list):
            for t in raw['templates']:
                if _is_obj(t) and isinstance(t.get('id'), str) and TEMPLATE_ID.fullmatch(t['id']):
                    templates.append(t)
        if not templates:
            templates = [FALLBACK_TEMPLATE]
        self.by_id = {}
        for t in templates:
            self.by_id.setdefault(t['id'], t)
        self.ids = list(self.by_id)
        want = raw.get('default') if _is_obj(raw) else None
        if isinstance(want, str) and want in self.by_id:
            self.default = want
        else:
            self.default = 'royal' if 'royal' in self.by_id else templates[0]['id']

    def get(self, tid):
        return self.by_id.get(tid) if isinstance(tid, str) else None

    def entry(self, tid):
        """The entry of `tid`, else of the default, else the built-in Royal Maroon."""
        return self.get(tid) or self.get(self.default) or FALLBACK_TEMPLATE

    def petals(self, tid):
        return petal_pairs(self.entry(tid).get('petals'))

    def theme(self, tid):
        v = self.entry(tid).get('themeColor')
        return v if isinstance(v, str) and HEX.fullmatch(v) else '#4E1016'

    def ink(self, tid):
        v = self.entry(tid).get('ink')
        return v if isinstance(v, str) and HEX.fullmatch(v) else ''


def petal_pairs(lst):
    if not isinstance(lst, list):
        return []
    out = []
    for p in lst:
        if (isinstance(p, list) and len(p) == 2 and isinstance(p[0], str) and isinstance(p[1], str)
                and HEX.fullmatch(p[0]) and HEX.fullmatch(p[1])):
            out.append([p[0], p[1]])
    return out[:LIMITS['petals']]


def _too_long(label, mx):
    return label + ' is too long — please use at most ' + str(mx) + ' letters.'


def _v_text(obj, key, field, err, *, mx, label='', mn=0, required=False, required_msg='', default='', multiline=False):
    if not _has(obj, key):
        if required:
            err(field, required_msg)
        return default
    raw = obj[key]
    if not isinstance(raw, str):
        err(field, required_msg if required else label + ' could not be read — please type it again.')
        return default
    v = clean_text(raw, multiline)
    n = len(v)
    if mn and n < mn:
        err(field, required_msg)
    elif n > mx:
        err(field, _too_long(label, mx))
    return v


def _v_enum(obj, key, field, allowed, default, err, msg):
    if not _has(obj, key):
        return default
    v = clean_text(obj[key]) if isinstance(obj[key], str) else None
    if v is not None and v in allowed:
        return v
    err(field, msg)
    return default


def _v_pattern(obj, key, field, rx, default, err, msg):
    if not _has(obj, key):
        return default
    v = clean_text(obj[key]) if isinstance(obj[key], str) else None
    if v is not None and rx.fullmatch(v):
        return v
    err(field, msg)
    return default


def _v_map_url(obj, key, field, label, err):
    if not _has(obj, key):
        return ''
    v = clean_text(obj[key]) if isinstance(obj[key], str) else None
    if v == '':
        return ''
    if v is not None and is_map_url(v):
        return v
    err(field, label + ' ' + MAP_MESSAGE)
    return ''


def _v_ref(obj, key, field, ids, err, msg):
    if not _has(obj, key):
        return ''
    v = clean_text(obj[key]) if isinstance(obj[key], str) else None
    if v == '' or (v is not None and v in ids):
        return v
    err(field, msg)
    return ''


def _v_id_list(obj, key, field, ids, err, msg, *, mx, mn=0, required=False, distinct=False):
    if not _has(obj, key):
        if required:
            err(field, msg)
        return []
    lst = obj[key]
    if not isinstance(lst, list) or len(lst) > mx or len(lst) < mn:
        err(field, msg)
        return []
    out = []
    for item in lst:
        v = clean_text(item) if isinstance(item, str) else None
        if v is None or v not in ids or (distinct and v in out):
            err(field, msg)
            return []
        out.append(v)
    return out


def _v_pair(obj, key, ids, err, msg):
    if not _has(obj, key):
        return ''
    raw = obj[key]
    if isinstance(raw, str) and clean_text(raw) == '':
        return ''
    if not _is_obj(raw):
        err(key, msg)
        return ''

    def pick(k):
        if not _has(raw, k):
            return ''
        v = clean_text(raw[k]) if isinstance(raw[k], str) else None
        return v if v == '' or (v is not None and v in ids) else None

    tall = pick('tall')
    wide = pick('wide')
    if tall is None or wide is None or (not tall and not wide):
        err(key, msg)
        return ''
    return {'tall': tall, 'wide': wide}


def _default_role(side, pos):
    first = 'The Groom' if side == 'groom' else 'The Bride'
    second = 'The Bride' if side == 'groom' else 'The Groom'
    return first if pos == 'first' else second


def _v_couple(c, side, photo_ids, err):
    out = {}
    box = _own(c, 'couple')
    box_ok = not _has(c, 'couple') or _is_obj(box)
    if not box_ok:
        err('couple', 'The names of the couple could not be read — please type them again.')
    for pos in ('first', 'second'):
        f = 'couple.' + pos
        role = _default_role(side, pos)
        if box_ok and _has(box, pos) and not _is_obj(box[pos]):
            err(f, 'The ' + pos + ' person on the card could not be read — please type the names again.')
            out[pos] = {'name': '', 'role': role, 'parents': '', 'photo': ''}
            continue
        p = box[pos] if box_ok and _is_obj(_own(box, pos)) else {}
        out[pos] = {
            'name': _v_text(p, 'name', f + '.name', err, mn=1, mx=LIMITS['name'], required=box_ok,
                            required_msg='Please type the ' + pos + ' name on the card.',
                            label='The ' + pos + ' name on the card'),
            'role': _v_text(p, 'role', f + '.role', err, mx=LIMITS['role'], default=role,
                            label='The role under the ' + pos + ' name'),
            'parents': _v_text(p, 'parents', f + '.parents', err, mx=LIMITS['parents'],
                               label='The parents line of the ' + pos + ' person'),
            'photo': _v_ref(p, 'photo', f + '.photo', photo_ids, err,
                            'The photo of the ' + pos + ' person is missing — please choose it again.'),
        }
    return out


def _v_zone(c):
    """Time zone and offset are read before the date but reported after `city` (like state.js)."""
    problems = []
    tz = 'Asia/Kolkata'
    if _has(c, 'timeZone'):
        v = clean_text(c['timeZone']) if isinstance(c['timeZone'], str) else None
        if v is not None and v in ZONE_OFFSET:
            tz = v
        else:
            problems.append(('timeZone', "Please choose the wedding's time zone again."))
    zone_offset = ZONE_OFFSET[tz]
    offset = zone_offset
    if _has(c, 'utcOffset'):
        v = clean_text(c['utcOffset']) if isinstance(c['utcOffset'], str) else None
        if v == zone_offset:
            offset = v
        else:
            if v is not None:
                offset = v
            problems.append(('utcOffset', 'The time zone could not be read — please choose it again.'))
    return tz, offset, zone_offset, problems


def _v_date(c, offset, err):
    if not _has(c, 'date'):
        err('date', 'Please choose the wedding date.')
        return ''
    v = clean_text(c['date']) if isinstance(c['date'], str) else None
    if not v:
        err('date', 'Please choose the wedding date.')
        return ''
    m = DATETIME_RE.fullmatch(v)
    if not m or not _real_date(int(m.group(1)), int(m.group(2)), int(m.group(3)), 2020, 2100):
        err('date', 'Please choose the wedding date again — it must be a real date between 2020 and 2100.')
        return v
    if m.group(4) is not None:
        if int(m.group(4)) > 23 or int(m.group(5)) > 59:
            err('date', 'Please choose the wedding time again.')
        elif m.group(6) != offset:
            err('date', 'The wedding time does not match the time zone — please choose the time zone again.')
    return v


def _v_event_date(e, field, err):
    if not _has(e, 'date'):
        return ''
    v = clean_text(e['date']) if isinstance(e['date'], str) else None
    if v == '':
        return ''
    m = None if v is None else DATE_RE.fullmatch(v)
    if m and _real_date(int(m.group(1)), int(m.group(2)), int(m.group(3)), 2020, 2100):
        return v
    err(field, 'Please choose the date of this function again — it must be a real date between 2020 and 2100.')
    return ''


def _v_venue(c, err):
    out = {'name': '', 'address': '', 'mapUrl': ''}
    if not _has(c, 'venue'):
        return out
    v = c['venue']
    if not _is_obj(v):
        err('venue', 'The venue could not be read — please type it again.')
        return out
    out['name'] = _v_text(v, 'name', 'venue.name', err, mx=LIMITS['venueName'], label='The venue name')
    out['address'] = _v_text(v, 'address', 'venue.address', err, mx=LIMITS['venueAddress'], label='The venue address')
    out['mapUrl'] = _v_map_url(v, 'mapUrl', 'venue.mapUrl', 'The venue map link', err)
    return out


def _v_events(c, err):
    if not _has(c, 'events'):
        return []
    lst = c['events']
    if not isinstance(lst, list):
        err('events', 'The functions could not be read — please add them again.')
        return []
    if len(lst) > LIMITS['events']:
        err('events', 'Only ' + str(LIMITS['events']) + ' functions fit on the card — please remove some.')
        return []
    out = []
    for i, e in enumerate(lst):
        f = 'events.' + str(i)
        if not _is_obj(e):
            err(f, 'A function could not be read — please add it again.')
            continue
        out.append({
            'icon': _v_enum(e, 'icon', f + '.icon', ICONS, 'lotus', err, 'Please choose the picture for this function again.'),
            'name': _v_text(e, 'name', f + '.name', err, mn=1, mx=LIMITS['eventName'], required=True,
                            required_msg='Please type a name for every function.', label='A function name'),
            'note': _v_text(e, 'note', f + '.note', err, mx=LIMITS['eventNote'], label='A function note'),
            'date': _v_event_date(e, f + '.date', err),
            'time': _v_text(e, 'time', f + '.time', err, mx=LIMITS['eventTime'], label='A function time'),
            'venue': _v_text(e, 'venue', f + '.venue', err, mx=LIMITS['eventVenue'], label='A function place'),
            'mapUrl': _v_map_url(e, 'mapUrl', f + '.mapUrl', "A function's map link", err),
        })
    return out


def _v_rsvp(c, err):
    out = {'whatsapp': ''}
    if not _has(c, 'rsvp'):
        return out
    if not _is_obj(c['rsvp']):
        err('rsvp', 'The WhatsApp number for replies could not be read — please type it again.')
        return out
    out['whatsapp'] = _v_pattern(
        c['rsvp'], 'whatsapp', 'rsvp.whatsapp', RSVP_RE, '', err,
        'Please check the WhatsApp number for replies — it needs the country code and 8 to 15 digits, like 91 98765 43210.')
    return out


def _v_message(c, err):
    msg = 'Please write the WhatsApp message for guests.'
    v = _v_text(c, 'whatsappMessage', 'whatsappMessage', err, mn=1, mx=LIMITS['message'], multiline=True,
                required=True, required_msg=msg, label='The WhatsApp message')
    n = len(v)
    if 1 <= n <= LIMITS['message'] and '{link}' not in v:
        err('whatsappMessage', 'The WhatsApp message must contain {link} — that is where the invitation link goes.')
    return v


def _photo_ids_of(photos):
    return {k for k in photos if ID_P.fullmatch(k)} if _is_obj(photos) else set()


def _v_photo(v, pid, site):
    if not _is_obj(v):
        return None
    s_raw, l_raw = _own(v, 's'), _own(v, 'l')
    s = clean_text(s_raw) if isinstance(s_raw, str) else None
    l_ = clean_text(l_raw) if isinstance(l_raw, str) else None
    if s is None or l_ is None:
        return None
    if site and (s != 'photos/' + pid + '-800.jpg' or l_ != 'photos/' + pid + '-1600.jpg'):
        return None
    w, h = _own(v, 'w'), _own(v, 'h')
    if not _whole_in(w, 1, LIMITS['photoSide']) or not _whole_in(h, 1, LIMITS['photoSide']):
        return None
    out = {'s': s, 'l': l_, 'w': int(w), 'h': int(h)}
    if _has(v, 'f'):
        f = v['f']
        if not isinstance(f, list) or len(f) != 2 or not _whole_in(f[0], 0, 100) or not _whole_in(f[1], 0, 100):
            return None
        out['f'] = [int(f[0]), int(f[1])]
    return out


def _v_photos(c, site, err):
    out = {}
    if not _has(c, 'photos'):
        return out
    p = c['photos']
    if not _is_obj(p):
        err('photos', 'The photos could not be read — please add them again.')
        return out
    keys = list(p)
    if len(keys) > LIMITS['photos']:
        err('photos', 'Only ' + str(LIMITS['photos']) + ' photos fit on the card — please remove some.')
        return out
    if any(not ID_P.fullmatch(k) for k in keys):
        err('photos', 'The photos could not be read — please add them again.')
        return out
    for pid in keys:
        photo = _v_photo(p[pid], pid, site)
        if photo is not None:
            out[pid] = photo
        else:
            err('photos.' + pid, 'A photo could not be read — please add it again.')
    return out


def _v_gallery(c, ids, err):
    if not _has(c, 'gallery'):
        return []
    g = c['gallery']
    if not isinstance(g, list):
        err('gallery', 'The photo albums could not be read — please set them up again.')
        return []
    if len(g) > LIMITS['albums']:
        err('gallery', 'Only ' + str(LIMITS['albums']) + ' albums fit on the card — please remove some.')
        return []
    out = []
    for i, a in enumerate(g):
        f = 'gallery.' + str(i)
        if not _is_obj(a):
            err(f, 'A photo album could not be read — please set it up again.')
            continue
        out.append({
            'title': _v_text(a, 'title', f + '.title', err, mx=LIMITS['albumTitle'], label='An album title'),
            'layout': _v_enum(a, 'layout', f + '.layout', LAYOUTS, 'grid', err, 'Please choose the style of this album again.'),
            'note': _v_text(a, 'note', f + '.note', err, mx=LIMITS['albumNote'], label='An album note'),
            'photos': _v_id_list(a, 'photos', f + '.photos', ids, err, 'Every album needs 1 to 60 photos.',
                                 mn=1, mx=LIMITS['albumPhotos'], required=True),
        })
    return out


def _v_music(c, site, err):
    if not _has(c, 'music'):
        return ''
    v = clean_text(c['music']) if isinstance(c['music'], str) else None
    if v is not None and (not site or v == '' or MUSIC_PATH.fullmatch(v)):
        return v
    err('music', 'The song could not be read — please add it again.')
    return ''


def _v_music_start(c, err):
    if not _has(c, 'musicStart'):
        return 0
    v = c['musicStart']
    if (not isinstance(v, bool) and isinstance(v, (int, float)) and math.isfinite(v)
            and 0 <= v <= LIMITS['musicStart']):
        return _num_out(v)
    err('musicStart', 'The song start must be between 0 and 10 minutes.')
    return 0


def _v_effects(c, err):
    out = dict(DESIGN_DEFAULT_EFFECTS)
    if not _has(c, 'effects'):
        return out
    e = c['effects']
    if not _is_obj(e):
        err('effects', 'Please switch the effects on or off again.')
        return out
    for k in EFFECTS:
        if not _has(e, k):
            continue
        if isinstance(e[k], bool):
            out[k] = e[k]
        else:
            err('effects.' + k, 'Please switch the effects on or off again.')
    return out


def _v_petals(c, reg, template_id, err):
    if not _has(c, 'petals'):
        return reg.petals(template_id)
    lst = c['petals']
    ok = (isinstance(lst, list) and len(lst) <= LIMITS['petals'] and all(
        isinstance(p, list) and len(p) == 2 and all(isinstance(x, str) and HEX.fullmatch(clean_text(x)) for x in p)
        for p in lst))
    if not ok:
        err('petals', 'Please choose the design again.')
        return reg.petals(template_id)
    return [[clean_text(p[0]), clean_text(p[1])] for p in lst]


def _v_texts(c, err):
    out = {}
    if not _has(c, 'texts'):
        return out
    t = c['texts']
    if not _is_obj(t):
        err('texts', 'The changed wording could not be read — please type it again.')
        return out
    for k in TEXT_KEYS:
        if k not in t:
            continue
        out[k] = _v_text(t, k, 'texts.' + k, err, mx=LIMITS['text'], multiline=True,
                         label='The wording of ' + TEXT_LABELS[k])
    return out


def validate_config(config, registry, mode='site'):
    """Validates and cleans an engine config exactly like builder/state.js validateConfig.

    Returns ``{'ok': bool, 'config': cleaned, 'errors': [{'field', 'message'}]}``; errors come
    in the order of the §4 EngineConfig interface (the API reports the first one). Unknown keys
    are dropped at every level, absent keys get defaults, present-but-invalid values are errors.
    mode 'site' also checks the media paths. The cleaned config keeps the client's petals when
    they are valid — the commit replaces them with the registry's (server authority, §7.1)."""
    reg = registry if isinstance(registry, Registry) else Registry(registry)
    site = mode != 'preview'
    errors = []

    def err(field, message):
        errors.append({'field': field, 'message': message})

    if not _is_obj(config):
        err('', 'The card details are missing or could not be read.')
    c = config if _is_obj(config) else {}
    photo_ids = _photo_ids_of(_own(c, 'photos'))
    out = {}
    out['side'] = _v_enum(c, 'side', 'side', SIDES, 'couple', err, 'Please choose who is sending the invitation.')
    out['template'] = _v_enum(c, 'template', 'template', reg.ids, reg.default, err, 'Please choose a design.')
    out['couple'] = _v_couple(c, out['side'], photo_ids, err)
    out['invocation'] = _v_text(c, 'invocation', 'invocation', err, mx=LIMITS['invocation'], label='The blessing at the top')
    out['shubh'] = _v_text(c, 'shubh', 'shubh', err, mx=LIMITS['shubh'], label='The line on the cover')
    tz, offset, zone_offset, zone_problems = _v_zone(c)
    out['date'] = _v_date(c, offset, err)
    out['timeText'] = _v_text(c, 'timeText', 'timeText', err, mx=LIMITS['timeText'], label='The time wording')
    out['city'] = _v_text(c, 'city', 'city', err, mx=LIMITS['city'], label='The city')
    for field, message in zone_problems:
        err(field, message)
    out['timeZone'] = tz
    out['utcOffset'] = zone_offset
    out['venue'] = _v_venue(c, err)
    out['events'] = _v_events(c, err)
    out['rsvp'] = _v_rsvp(c, err)
    out['phoneCode'] = _v_pattern(c, 'phoneCode', 'phoneCode', PHONE_CODE_RE, '91', err,
                                  'Please choose the country code for WhatsApp numbers again.')
    out['guestLabel'] = _v_text(c, 'guestLabel', 'guestLabel', err, mx=LIMITS['guestLabel'],
                                default='A special invitation for', label="The line above a guest's name")
    out['whatsappMessage'] = _v_message(c, err)
    out['photos'] = _v_photos(c, site, err)
    out['heroPhotos'] = _v_id_list(c, 'heroPhotos', 'heroPhotos', photo_ids, err,
                                   'Please choose the photos for the cover slideshow again (up to 6).',
                                   mx=LIMITS['heroPhotos'], distinct=True)
    out['invitePhoto'] = _v_ref(c, 'invitePhoto', 'invitePhoto', photo_ids, err, 'Please choose the photo in the big frame again.')
    out['quotePhoto'] = _v_pair(c, 'quotePhoto', photo_ids, err, 'Please choose the photo behind the blessing again.')
    out['closingPhoto'] = _v_pair(c, 'closingPhoto', photo_ids, err, 'Please choose the last photo, at the end, again.')
    out['widePhotos'] = _v_id_list(c, 'widePhotos', 'widePhotos', photo_ids, err,
                                   'The photos could not be read — please add them again.', mx=math.inf)
    out['gallery'] = _v_gallery(c, photo_ids, err)
    if _has(c, 'films') and not (isinstance(c['films'], list) and len(c['films']) == 0):
        err('films', 'Films cannot be added to a card yet.')
    out['films'] = []
    out['music'] = _v_music(c, site, err)
    out['musicStart'] = _v_music_start(c, err)
    out['effects'] = _v_effects(c, err)
    out['petals'] = _v_petals(c, reg, out['template'], err)
    out['texts'] = _v_texts(c, err)
    return {'ok': not errors, 'config': out, 'errors': errors}


# =====================================================================
#  File types (SPEC §9.1 sniff table, server side)
# =====================================================================

AUDIO_OK = ('mp3', 'm4a', 'aac')
AUDIO_TYPE = {'mp3': 'audio/mpeg', 'm4a': 'audio/mp4', 'aac': 'audio/aac'}


def is_jpeg(head):
    return len(head) >= 4 and head[0] == 0xFF and head[1] == 0xD8 and head[2] == 0xFF


def _ogg_is_opus(b):
    end = min(len(b), 512)
    if len(b) >= 27:
        segments = b[26]
        if len(b) >= 27 + segments:
            body = sum(b[27:27 + segments])
            end = min(len(b), 27 + segments + body)
    return b.find(b'OpusHead', 0, end) >= 0


def sniff_audio(b):
    """sniff.js sniffAudio on bytes only (the server never trusts a file name)."""
    if len(b) >= 4:
        if b[:3] == b'ID3':
            return 'mp3'
        if b[0] == 0xFF and (b[1] & 0xE0) == 0xE0 and ((b[1] >> 1) & 3) != 0:
            return 'mp3'
        if b[0] == 0xFF and (b[1] & 0xF6) == 0xF0:
            return 'aac'
        if b[4:8] == b'ftyp':
            return 'm4a'
        if b[:4] == b'OggS':
            return 'opus' if _ogg_is_opus(b) else 'ogg'
        if b[:4] == b'RIFF' and b[8:12] == b'WAVE':
            return 'wav'
        if b[:4] == b'\x1a\x45\xdf\xa3':
            return 'webm'
    return None


# =====================================================================
#  Rendering of the published site (SPEC §6, §8.4) — mirrors builder/site.js
# =====================================================================

DESCRIPTION = 'With the blessings of our families, we invite you to celebrate our wedding.'
META_BLOCK = re.compile(r'^[ \t]*<!-- @meta[\s\S]*?<!-- /@meta -->', re.M)
_JS_UNSAFE = re.compile('[<>&\u2028\u2029\ud800-\udfff]')
_INK = re.compile('#8a2a24', re.I | re.A)


def escape_html(s):
    return (str(s).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
            .replace('"', '&quot;').replace("'", '&#39;'))


def favicon_for(theme):
    svg = ("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><circle cx='32' cy='32' r='32' fill='"
           + theme + "'/></svg>")
    # = encodeURIComponent(svg).replace(/'/g, '%27')
    return 'data:image/svg+xml,' + urllib.parse.quote(svg, safe="!~*()")


def render_meta_block(title='', description='', theme='', og_image='', url='', preload=''):
    """The @meta block exactly as site.js renderMetaBlock (two-space indent, values escaped)."""
    title = escape_html(title or 'Wedding Invitation')
    desc = escape_html(description or DESCRIPTION)
    theme = theme if isinstance(theme, str) and HEX.fullmatch(theme) else '#4E1016'
    lines = [
        '<!-- @meta -->',
        '<title>' + title + '</title>',
        '<meta name="description" content="' + desc + '" />',
        '<meta name="robots" content="noindex, nofollow, noarchive, noimageindex" />',
        '<meta name="theme-color" content="' + escape_html(theme) + '" />',
        '<meta property="og:type" content="website" />',
        '<meta property="og:title" content="' + title + '" />',
        '<meta property="og:description" content="' + desc + '" />',
    ]
    if og_image:
        lines += ['<meta property="og:image" content="' + escape_html(og_image) + '" />',
                  '<meta property="og:image:width" content="1200" />',
                  '<meta property="og:image:height" content="630" />']
    if url:
        lines.append('<meta property="og:url" content="' + escape_html(url) + '" />')
    lines += ['<meta name="twitter:card" content="summary_large_image" />',
              '<link rel="icon" href="' + escape_html(favicon_for(theme)) + '" />']
    if preload:
        lines.append('<link rel="preload" as="image" href="' + escape_html(preload) + '" />')
    lines.append('<!-- /@meta -->')
    return '\n'.join('  ' + line for line in lines)


def render_index_html(card_html, config, theme, card_url, has_og):
    """engine/card.html with its @meta block replaced (absolute og:image/og:url when known)."""
    couple = config.get('couple') or {}
    names = [p.get('name') for p in (couple.get('first') or {}, couple.get('second') or {}) if p.get('name')]
    hero = config['heroPhotos'][0] if config.get('heroPhotos') else ''
    block = render_meta_block(
        title=(' & '.join(names) + ' — ' if names else '') + 'Wedding Invitation',
        description=DESCRIPTION,
        theme=theme,
        og_image=(card_url + 'og.jpg') if has_og else '',
        url=card_url,
        preload=('photos/' + hero + '-800.jpg') if isinstance(hero, str) and ID_P.fullmatch(hero) else '',
    )
    if not META_BLOCK.search(card_html):
        raise RuntimeError('engine/card.html has no @meta block')
    return META_BLOCK.sub(lambda m: block, card_html, count=1)


def render_config_js(config):
    """ "window.WEDDING = <json>;\\n" with < > & U+2028 U+2029 (and lone surrogates) as \\uXXXX,
    byte-for-byte what site.js renderConfigJs writes for the same config."""
    text = json.dumps(config, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    text = _JS_UNSAFE.sub(lambda m: '\\u%04x' % ord(m.group()), text)
    return 'window.WEDDING = ' + text + ';\n'


def tint_ink(svg_text, color):
    if not isinstance(color, str) or not HEX.fullmatch(color):
        return svg_text
    return _INK.sub(lambda m: color, svg_text)


# =====================================================================
#  Slugs and keys (SPEC §8.2)
# =====================================================================

SLUG_RE = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?')
SLUG_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789'
KEY_RE = re.compile(r'[A-Za-z0-9_-]{43}')


class SlugConverter(BaseConverter):
    """Accepts only ^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$, before any filesystem access."""
    regex = r'[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?'

    def to_python(self, value):
        if not SLUG_RE.fullmatch(value):
            raise ValidationError()
        return value


def slugify(s, max_len=0):
    """util.js slugify: ASCII only, accents removed, runs of anything else become one "-"."""
    out = unicodedata.normalize('NFKD', s if isinstance(s, str) else '')
    out = re.sub('[\u0300-\u036f]', '', out).lower()
    out = re.sub('[^a-z0-9]+', '-', out).strip('-')
    if max_len > 0 and len(out) > max_len:
        out = out[:max_len].rstrip('-')
    return out


def make_slug(first, second):
    parts = [p for p in (slugify(first, 20), slugify(second, 20)) if p] or ['card']
    return '-'.join(parts + [''.join(secrets.choice(SLUG_ALPHABET) for _ in range(8))])


def hash_key(key):
    return hashlib.sha256(key.encode('ascii')).hexdigest()


_DUMMY_HASH = hashlib.sha256(b'wedding-card-maker: no such card').hexdigest()

# upload names (SPEC §8.1) and their size caps
UPLOAD_RE = re.compile(r'photos/(p[0-9]{1,4})-(800|1600)\.jpg|music/(m[0-9]{1,4})\.(mp3|m4a|aac)|og\.jpg')
UPLOAD_CAPS = {'800': int(1.5 * MB), '1600': 4 * MB, 'music': 15 * MB, 'og': 300 * KB}
PHOTO_FILE = re.compile(r'(p[0-9]{1,4})-(800|1600)\.jpg')
MUSIC_FILE = re.compile(r'(m[0-9]{1,4})\.(mp3|m4a|aac)')
MAX_FILES_PER_CARD = 200
STATE_MAX = 300 * KB
REQUEST_JSON_MAX = 400 * KB
UNCOMMITTED_TTL = 48 * HOUR
SHA256_RE = re.compile(r'[0-9a-f]{64}')
COMMIT_FILES_MAX = 250          # entries of a commit's `files` (a card references at most 60 × 2 photos + song + og.jpg)
PENDING_OG_KEEP = 4             # uploaded og.jpg files waiting for a commit, per card (the newest are kept)


def referenced_files(config, og=None):
    """Stored names a site-mode config needs (§8.1): both sizes of every photo, the song, and
    og.jpg when the client says so (og=True)."""
    names = []
    for pid in config.get('photos') or {}:
        names += ['photos/' + pid + '-800.jpg', 'photos/' + pid + '-1600.jpg']
    if config.get('music'):
        names.append(config['music'])
    if og is True:
        names.append('og.jpg')
    return names


def file_sha256(path):
    """Hex SHA-256 of a file's bytes, or None when it cannot be read (e.g. it does not exist)."""
    digest = hashlib.sha256()
    try:
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(256 * KB), b''):
                digest.update(chunk)
    except OSError:
        return None
    return digest.hexdigest()


def same_bytes(path_a, path_b):
    try:
        if os.path.getsize(path_a) != os.path.getsize(path_b):
            return False
        with open(path_a, 'rb') as a, open(path_b, 'rb') as b:
            while True:
                x, y = a.read(256 * KB), b.read(256 * KB)
                if x != y:
                    return False
                if not x:
                    return True
    except OSError:
        return False


def iso(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ') if t is not None else None


def expiry_for(date_str, days):
    """EXPIRE_DAYS_AFTER_WEDDING days after the wedding day (00:00 UTC of that day)."""
    y, m, d = int(date_str[0:4]), int(date_str[5:7]), int(date_str[8:10])
    return calendar.timegm((y, m, d, 0, 0, 0)) + days * DAY


# =====================================================================
#  Settings (environment)
# =====================================================================

def _base_url(env, name):
    raw = (env.get(name) or '').strip()
    if not raw:
        return '', ''
    u = urllib.parse.urlsplit(raw)
    try:
        port = u.port
    except ValueError:
        port = -1
    if (u.scheme not in ('http', 'https') or not u.hostname or u.username or u.password or u.query
            or u.fragment or u.path not in ('', '/') or port == -1):
        raise ConfigError(name + ' must be the address of the site without a path, like https://cards.example.com')
    netloc = u.netloc.lower()
    default_port = ':443' if u.scheme == 'https' else ':80'
    if netloc.endswith(default_port):
        netloc = netloc[:-len(default_port)]
    return u.scheme + '://' + netloc, netloc


def _int_setting(env, name, default, minimum):
    raw = (env.get(name) or '').strip()
    if not raw:
        return default
    try:
        v = int(raw)
    except ValueError:
        raise ConfigError(name + ' must be a whole number, not ' + repr(raw)) from None
    if v < minimum:
        raise ConfigError(name + ' must be at least ' + str(minimum))
    return v


def _mb_setting(env, name, default):
    raw = (env.get(name) or '').strip()
    if not raw:
        return int(default * MB)
    try:
        v = float(raw)
    except ValueError:
        raise ConfigError(name + ' must be a number of megabytes, not ' + repr(raw)) from None
    if not math.isfinite(v) or v <= 0:
        raise ConfigError(name + ' must be a positive number of megabytes')
    return int(v * MB)


def default_data_dir(env):
    xdg = (env.get('XDG_DATA_HOME') or '').strip()
    base = xdg if xdg else os.path.join(os.path.expanduser('~'), '.local', 'share')
    return os.path.join(base, 'wedding-card-maker')


def is_inside(path, folder):
    real, root = os.path.realpath(path), os.path.realpath(folder)
    return real == root or real.startswith(root.rstrip(os.sep) + os.sep)


class Settings:
    def __init__(self, env, dev):
        self.dev = dev
        self.data_dir = os.path.abspath((env.get('CARD_DATA_DIR') or '').strip() or default_data_dir(env))
        if is_inside(self.data_dir, ROOT):
            raise ConfigError('CARD_DATA_DIR (' + self.data_dir + ') is inside the card-maker folder. '
                              'Keep card data outside the app folder, e.g. ~/.local/share/wedding-card-maker.')
        self.public_base_url, self.public_netloc = _base_url(env, 'PUBLIC_BASE_URL')
        self.card_base_url, self.card_netloc = _base_url(env, 'CARD_BASE_URL')
        self.publish_code = (env.get('PUBLISH_CODE') or '').strip()
        self.trust_proxy_hops = _int_setting(env, 'TRUST_PROXY_HOPS', 0, 0)
        self.publish_per_hour = _int_setting(env, 'PUBLISH_PER_HOUR', 10, 1)
        self.max_new_cards_per_day = _int_setting(env, 'MAX_NEW_CARDS_PER_DAY', 300, 1)
        self.max_cards = _int_setting(env, 'MAX_CARDS', 5000, 1)
        self.updates_per_hour = _int_setting(env, 'UPDATES_PER_HOUR', 60, 1)
        self.updates_per_hour_ip = _int_setting(env, 'UPDATES_PER_HOUR_PER_IP', 200, 1)
        self.bad_keys_per_hour = _int_setting(env, 'BAD_KEYS_PER_HOUR', 60, 1)
        self.max_card_bytes = _mb_setting(env, 'MAX_CARD_MB', 150)
        self.max_data_bytes = _mb_setting(env, 'MAX_DATA_MB', 20000)
        self.expire_days = _int_setting(env, 'EXPIRE_DAYS_AFTER_WEDDING', 120, 1)
        token = env.get('ADMIN_TOKEN') or ''
        self.admin_token = token if len(token) >= 32 else ''
        self.admin_token_too_short = bool(token) and not self.admin_token
        self.admin_contact = (env.get('ADMIN_CONTACT') or '').strip()
        self.server_secret_env = env.get('SERVER_SECRET') or ''
        # publishing needs to know the card's public address
        if self.public_base_url or dev:
            self.publish, self.reason = True, ''
        else:
            self.publish, self.reason = False, 'PUBLIC_BASE_URL not set'
        hosts = []
        for netloc in (self.public_netloc, self.card_netloc):
            if netloc:
                host = urllib.parse.urlsplit('//' + netloc).hostname or ''
                try:
                    host = host.encode('idna').decode('ascii')
                except UnicodeError:
                    pass
                if host and host not in hosts:
                    hosts.append(host)
        self.trusted_hosts = hosts or None
        # cards on their own origin only when both addresses are set and differ
        self.split_origins = bool(self.public_netloc and self.card_netloc and self.public_netloc != self.card_netloc)


# =====================================================================
#  Storage: SQLite (cards, rate counters) + card folders, shared by all workers
# =====================================================================

SCHEMA = """
CREATE TABLE IF NOT EXISTS cards (
  slug TEXT PRIMARY KEY,
  key_hash TEXT NOT NULL UNIQUE,
  created REAL NOT NULL,
  updated REAL NOT NULL,
  committed INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  wedding_date TEXT NOT NULL DEFAULT '',
  expires REAL,
  disabled INTEGER NOT NULL DEFAULT 0,
  ip_hmac TEXT NOT NULL DEFAULT '',
  first TEXT NOT NULL DEFAULT '',
  second TEXT NOT NULL DEFAULT '',
  purged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cards_expires ON cards (expires);
CREATE TABLE IF NOT EXISTS counters (
  name TEXT NOT NULL,
  win INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (name, win)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);
"""


def _fsync_dir(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def atomic_write(path, data):
    """Writes bytes to `path` through a temp file in the same folder + fsync + rename."""
    folder = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix='.tmp-', dir=folder)
    try:
        with os.fdopen(fd, 'wb') as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    _fsync_dir(folder)


class CardGone(Exception):
    """The card folder disappeared (deleted or cleaned up) while a request was working on it."""


class Store:
    def __init__(self, data_dir, secret_env=''):
        self.data_dir = data_dir
        self.cards_dir = os.path.join(data_dir, 'cards')
        self.db_path = os.path.join(data_dir, 'wcm.sqlite3')
        os.makedirs(self.cards_dir, mode=0o700, exist_ok=True)
        self._local = threading.local()
        self.secret = secret_env.encode('utf-8') if secret_env else self._load_secret()
        self._config_cache = {}
        self._config_lock = threading.Lock()
        self._init_schema()

    # ---------- the server secret (for ip_hmac) ----------
    def _load_secret(self):
        path = os.path.join(self.data_dir, 'server-secret')
        try:
            with open(path, 'rb') as f:
                data = f.read().strip()
            if data:
                return data
        except FileNotFoundError:
            pass
        # create it once, atomically (several workers may start at the same moment)
        fd, tmp = tempfile.mkstemp(prefix='.tmp-secret-', dir=self.data_dir)
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(secrets.token_hex(32).encode('ascii'))
                f.flush()
                os.fsync(f.fileno())
            os.chmod(tmp, 0o600)
            try:
                os.link(tmp, path)
            except FileExistsError:
                pass
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        with open(path, 'rb') as f:
            return f.read().strip()

    # ---------- SQLite ----------
    def _connect(self):
        conn = sqlite3.connect(self.db_path, timeout=30, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA busy_timeout = 30000')
        conn.execute('PRAGMA synchronous = NORMAL')
        return conn

    def _init_schema(self):
        conn = self._connect()
        try:
            conn.execute('PRAGMA journal_mode = WAL')
            conn.executescript(SCHEMA)
        finally:
            conn.close()

    def db(self):
        """One connection per thread and process (safe after fork)."""
        loc = self._local
        if getattr(loc, 'conn', None) is None or loc.pid != os.getpid():
            loc.conn = self._connect()
            loc.pid = os.getpid()
        return loc.conn

    @contextmanager
    def tx(self):
        """BEGIN IMMEDIATE … COMMIT (rolled back on any error, also when COMMIT itself fails)."""
        conn = self.db()
        conn.execute('BEGIN IMMEDIATE')
        done = False
        try:
            yield conn
            conn.execute('COMMIT')
            done = True
        finally:
            if not done:
                try:
                    conn.execute('ROLLBACK')
                except sqlite3.Error:
                    pass

    def close(self):
        conn = getattr(self._local, 'conn', None)
        if conn is not None and self._local.pid == os.getpid():
            conn.close()
        self._local.conn = None

    # ---------- IPs ----------
    def ip_hmac(self, addr):
        """HMAC of the client address (IPv6 per /64; IPv4-mapped IPv6 as IPv4). Never the raw IP."""
        bucket = 'unknown'
        if addr:
            try:
                ip = ipaddress.ip_address(addr.split('%', 1)[0])
                if ip.version == 6 and ip.ipv4_mapped is not None:
                    ip = ip.ipv4_mapped
                if ip.version == 6:
                    bucket = str(ipaddress.ip_network(str(ip) + '/64', strict=False))
                else:
                    bucket = str(ip)
            except ValueError:
                bucket = 'unknown'
        return hmac.new(self.secret, bucket.encode('ascii'), hashlib.sha256).hexdigest()[:32]

    # ---------- rate counters (fixed windows, shared by all workers) ----------
    def consume(self, checks, now):
        """checks = [(name, period, limit)]: counts one hit on every check, or none at all.
        Returns 0 when allowed, else the seconds until the first full window frees up."""
        with self.tx() as db:
            wait = 0
            for name, period, limit in checks:
                win = int(now // period) * period
                row = db.execute('SELECT count FROM counters WHERE name = ? AND win = ?', (name, win)).fetchone()
                if (row[0] if row else 0) >= limit:
                    wait = max(wait, max(1, math.ceil(win + period - now)))
            if wait:
                return wait
            for name, period, limit in checks:
                win = int(now // period) * period
                db.execute('INSERT INTO counters (name, win, count) VALUES (?, ?, 1) '
                           'ON CONFLICT (name, win) DO UPDATE SET count = count + 1', (name, win))
        return 0

    def over_limit(self, name, period, limit, now):
        win = int(now // period) * period
        row = self.db().execute('SELECT count FROM counters WHERE name = ? AND win = ?', (name, win)).fetchone()
        if (row[0] if row else 0) >= limit:
            return max(1, math.ceil(win + period - now))
        return 0

    def bump(self, name, period, now):
        win = int(now // period) * period
        self.db().execute('INSERT INTO counters (name, win, count) VALUES (?, ?, 1) '
                          'ON CONFLICT (name, win) DO UPDATE SET count = count + 1', (name, win))

    # ---------- cards ----------
    def card_dir(self, slug):
        return os.path.join(self.cards_dir, slug)

    def media_dir(self, slug):
        return os.path.join(self.cards_dir, slug, 'media')

    def get_card(self, slug):
        return self.db().execute('SELECT * FROM cards WHERE slug = ?', (slug,)).fetchone()

    def card_by_key(self, key_hash):
        return self.db().execute('SELECT * FROM cards WHERE key_hash = ?', (key_hash,)).fetchone()

    def live_card_count(self, now):
        row = self.db().execute(
            'SELECT COUNT(*) FROM cards WHERE purged = 0 AND (committed = 0 OR expires IS NULL OR expires > ?)',
            (now,)).fetchone()
        return row[0]

    def total_bytes(self):
        return self.db().execute('SELECT COALESCE(SUM(bytes), 0) FROM cards').fetchone()[0]

    def create_card(self, key_hash, first, second, ip_hmac, now):
        """Inserts a new uncommitted card. Returns (row, created). The same key twice (a retry
        racing the first request) returns the existing card."""
        for _ in range(20):
            slug = make_slug(first, second)
            try:
                with self.tx() as db:
                    db.execute('INSERT INTO cards (slug, key_hash, created, updated, ip_hmac, first, second) '
                               'VALUES (?, ?, ?, ?, ?, ?, ?)', (slug, key_hash, now, now, ip_hmac, first, second))
            except sqlite3.IntegrityError:
                existing = self.card_by_key(key_hash)
                if existing is not None:
                    return existing, False
                continue                                    # slug taken: draw another
            try:
                media = self.media_dir(slug)
                for folder in (self.card_dir(slug), media, os.path.join(media, 'photos'), os.path.join(media, 'music')):
                    os.makedirs(folder, mode=0o700, exist_ok=True)       # each call creates one level (mode applies)
            except OSError:
                self.db().execute('DELETE FROM cards WHERE slug = ?', (slug,))
                raise
            return self.get_card(slug), True
        raise RuntimeError('could not find a free slug')

    @contextmanager
    def lock(self, slug):
        """Per-card exclusive lock (fcntl.flock on cards/<slug>/.lock), across threads and workers."""
        try:
            fd = os.open(os.path.join(self.card_dir(slug), '.lock'), os.O_RDWR | os.O_CREAT, 0o600)
        except FileNotFoundError:
            raise CardGone() from None
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield
        finally:
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            finally:
                os.close(fd)

    def stored_files(self, slug):
        media = self.media_dir(slug)
        names = []
        for sub, rx in (('photos', PHOTO_FILE), ('music', MUSIC_FILE)):
            try:
                entries = os.listdir(os.path.join(media, sub))
            except FileNotFoundError:
                continue
            for e in entries:
                if rx.fullmatch(e) and os.path.isfile(os.path.join(media, sub, e)):
                    names.append(sub + '/' + e)
        if os.path.isfile(os.path.join(media, 'og.jpg')):
            names.append('og.jpg')
        return sorted(names)

    def media_path(self, slug, name):
        """Path of a stored file; `name` must already have matched UPLOAD_RE."""
        return os.path.join(self.media_dir(slug), *name.split('/'))

    # ---------- og.jpg uploads waiting for their commit ----------
    def pending_dir(self, slug):
        return os.path.join(self.media_dir(slug), 'pending')

    def pending_og_path(self, slug, sha):
        """Where an uploaded og.jpg of a published card waits until a commit names its SHA-256
        (`sha` must already have matched SHA256_RE). Never served, never listed in `stored`."""
        return os.path.join(self.pending_dir(slug), 'og-' + sha + '.jpg')

    def prune_pending(self, slug, keep):
        """Keeps only the `keep` newest waiting og.jpg files of a card (caller holds the lock)."""
        folder = self.pending_dir(slug)
        try:
            names = [n for n in os.listdir(folder) if n.startswith('og-')]
        except OSError:
            return
        def mtime(n):
            try:
                return os.path.getmtime(os.path.join(folder, n))
            except OSError:
                return 0.0
        for n in sorted(names, key=mtime, reverse=True)[keep:]:
            try:
                os.unlink(os.path.join(folder, n))
            except OSError:
                pass

    def clear_pending(self, slug):
        """After a commit every waiting og.jpg is either live now or belongs to an older attempt."""
        shutil.rmtree(self.pending_dir(slug), ignore_errors=True)

    def recompute_bytes(self, slug):
        total = 0
        for folder, _dirs, files in os.walk(self.card_dir(slug)):
            for f in files:
                if f == '.lock' or f.startswith('.tmp-'):
                    continue
                try:
                    total += os.path.getsize(os.path.join(folder, f))
                except OSError:
                    pass
        self.db().execute('UPDATE cards SET bytes = ? WHERE slug = ?', (total, slug))
        return total

    def load_config(self, slug, rev):
        """The committed config of a card (cached per rev)."""
        key = (slug, rev)
        with self._config_lock:
            hit = self._config_cache.get(key)
        if hit is not None:
            return hit
        try:
            with open(os.path.join(self.card_dir(slug), 'config.json'), 'rb') as f:
                config = json.loads(f.read().decode('utf-8'))
        except (OSError, ValueError):
            return None
        with self._config_lock:
            if len(self._config_cache) >= 256:
                self._config_cache.clear()
            self._config_cache[key] = config
        return config

    def load_state(self, slug):
        try:
            with open(os.path.join(self.card_dir(slug), 'state.json'), 'rb') as f:
                return json.loads(f.read().decode('utf-8'))
        except (OSError, ValueError):
            return None

    def remove_card(self, slug):
        """Deletes the row and every file of a card (caller holds the lock when it can)."""
        self.db().execute('DELETE FROM cards WHERE slug = ?', (slug,))
        shutil.rmtree(self.card_dir(slug), ignore_errors=True)

    def purge_files(self, slug):
        """Expired: files go, the row stays (the link then shows the 410 page)."""
        shutil.rmtree(self.card_dir(slug), ignore_errors=True)
        self.db().execute('UPDATE cards SET purged = 1, bytes = 0 WHERE slug = ?', (slug,))

    # ---------- cleanup (SPEC §8.4) ----------
    def cleanup_due(self, now):
        row = self.db().execute("SELECT v FROM meta WHERE k = 'last_cleanup'").fetchone()
        last = float(row[0]) if row else 0.0
        if now - last < HOUR:
            return False
        with self.tx() as db:
            row = db.execute("SELECT v FROM meta WHERE k = 'last_cleanup'").fetchone()
            last = float(row[0]) if row else 0.0
            if now - last < HOUR:
                return False                                 # another worker just claimed it
            db.execute("INSERT INTO meta (k, v) VALUES ('last_cleanup', ?) "
                       "ON CONFLICT (k) DO UPDATE SET v = excluded.v", (repr(now),))
        return True

    def cleanup(self, now):
        stats = {'uncommitted': 0, 'expired': 0, 'orphans': 0, 'tempFiles': 0, 'counters': 0}
        db = self.db()
        for row in db.execute('SELECT slug FROM cards WHERE committed = 0 AND created <= ?',
                              (now - UNCOMMITTED_TTL,)).fetchall():
            slug = row['slug']
            try:
                with self.lock(slug):
                    again = self.get_card(slug)
                    if again is not None and not again['committed'] and again['created'] <= now - UNCOMMITTED_TTL:
                        self.remove_card(slug)
                        stats['uncommitted'] += 1
            except CardGone:
                self.remove_card(slug)
                stats['uncommitted'] += 1
        for row in db.execute('SELECT slug FROM cards WHERE committed = 1 AND purged = 0 AND expires IS NOT NULL '
                              'AND expires <= ?', (now,)).fetchall():
            slug = row['slug']
            try:
                with self.lock(slug):
                    again = self.get_card(slug)
                    if again is not None and again['expires'] is not None and again['expires'] <= now:
                        self.purge_files(slug)
                        stats['expired'] += 1
            except CardGone:
                self.purge_files(slug)
                stats['expired'] += 1
        # folders without a row (left by a crash), stale temp files of interrupted uploads, and og.jpg
        # uploads whose commit never came (media/pending/)
        try:
            names = os.listdir(self.cards_dir)
        except FileNotFoundError:
            names = []
        for name in names:
            folder = os.path.join(self.cards_dir, name)
            if not SLUG_RE.fullmatch(name) or not os.path.isdir(folder):
                continue
            try:
                old = os.path.getmtime(folder) <= now - DAY
            except OSError:
                continue
            if self.get_card(name) is None:
                if old:
                    shutil.rmtree(folder, ignore_errors=True)
                    stats['orphans'] += 1
                continue
            stale_waiting = []
            for sub, _dirs, files in os.walk(folder):
                waiting = os.path.basename(sub) == 'pending'
                for f in files:
                    if f.startswith('.tmp-') or waiting:
                        p = os.path.join(sub, f)
                        try:
                            if os.path.getmtime(p) > now - DAY:
                                continue
                            if waiting:
                                stale_waiting.append(p)
                            else:
                                os.unlink(p)
                                stats['tempFiles'] += 1
                        except OSError:
                            pass
            if stale_waiting:
                # waiting og.jpg files count in the card's bytes, and a commit may be promoting one right now
                try:
                    with self.lock(name):
                        for p in stale_waiting:
                            try:
                                os.unlink(p)
                                stats['tempFiles'] += 1
                            except OSError:
                                pass
                        self.recompute_bytes(name)
                except CardGone:
                    pass
        cur = db.execute('DELETE FROM counters WHERE win < ?', (now - 2 * DAY,))
        stats['counters'] = cur.rowcount
        return stats


# =====================================================================
#  HTTP
# =====================================================================

CARD_CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
            "font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; media-src 'self' blob:; "
            "connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
BUILDER_CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
               "font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob:; media-src 'self' blob:; "
               "connect-src 'self' blob:; frame-src 'self'; worker-src 'self' blob:; object-src 'none'; "
               "base-uri 'none'; form-action 'none'; frame-ancestors 'self'")
OTHER_CSP = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"

STATIC_TYPES = {
    '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
    '.json': 'application/json', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
    '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon',
    '.woff2': 'font/woff2', '.woff': 'font/woff',
}
SITE_ENGINE_FILES = {
    'send.html': 'text/html', 'card.css': 'text/css', 'card.js': 'text/javascript', 'send.css': 'text/css',
    'send.js': 'text/javascript', 'ornaments/mandala.svg': 'image/svg+xml',
}
# The files of a published card that the card maker itself loads from its own address. Its CSP allows
# only 'self' (connect-src, img-src, media-src), so with CARD_BASE_URL set a redirect to the card
# address would be blocked: opening a card from its private link downloads the photos, the preview and
# backups use the published -1600.jpg and song, and deleting a card asks for template.css to find out
# whether the card is gone (404 / 410, like every file of the card). Nothing else of a card — its pages,
# config.js, scripts, og.jpg — is served on the card maker's address (308 to the card address).
SITE_ASSET_PATH = re.compile(
    r'/c/[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?/'
    r'(?:template\.css|photos/p[0-9]{1,4}-(?:800|1600)\.jpg|music/m[0-9]{1,4}\.(?:mp3|m4a|aac))')
QS_SAFE = "!$&'()*+,;=:@/?%"
# characters kept as they are when a decoded request path is put into a redirect (everything else,
# '%', spaces, CR/LF and non-ASCII included, is percent-encoded again)
PATH_SAFE = "/!$&'()*+,;=:@~"

MSG = {
    'not_found': 'This card could not be found. Please check the link — or the card may have been removed.',
    'gone_disabled': 'This card was switched off by the people who run this service.',
    'gone_expired': 'This card has expired and was removed from the server.',
    'csrf': 'This request was refused.',
    'no_publish': 'Publishing is not set up on this server yet.',
    'bad_key': 'The private key of this card is missing or broken. Please reload the page and try again.',
    'code_required': 'This service needs an invitation code to make a card. Please type the code you were given.',
    'code_wrong': 'That invitation code is not right. Please check it and try again.',
    'json': 'The card details could not be read. Please try again.',
    'too_large': 'This file is too big for the server.',
    'card_full': 'This card has reached its storage limit on the server. Please use fewer or smaller photos.',
    'too_many_files': 'This card has too many files on the server. Please save your changes to the link and try again.',
    'full': 'The card service is full right now. Please try again later.',
    'state_large': 'This card is too big to save on the server. Please remove some photos or functions.',
    'file_name': 'This file name is not allowed.',
    'file_type_jpeg': 'This file is not a JPEG photo.',
    'file_type_music': 'This song file does not match its type (MP3, M4A or AAC).',
    'length': 'The file size is missing. Please try again.',
    'incomplete': 'The file did not arrive completely. Please try again.',
    'consent': 'Please tick the box to confirm that these photos and details are yours to share.',
    'changed': 'This card was changed on another phone.',
    'missing': 'Some photos or the song have not reached the server yet. Please try again.',
    'expired_date': 'This wedding date is too long ago — the card would already have expired. Please check the date.',
    'new_key': 'The new private key is not valid. Please try again.',
    'method': 'This request is not supported.',
    'server': 'Something went wrong on the server. Please try again in a few minutes.',
}

PAGE = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex, nofollow" />
<title>{title}</title>
<style>
html{{background:#fcf6ea}}
body{{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;box-sizing:border-box;padding:24px;
background:#fcf6ea;color:#3a1d14;font:18px/1.55 Georgia,'Times New Roman',serif;text-align:center}}
main{{max-width:32em}}
h1{{font-weight:normal;font-size:1.6em;color:#4e1016;margin:0 0 .4em}}
p{{margin:.5em 0}}
</style>
</head>
<body>
<main>
<h1>{heading}</h1>{body}
</main>
</body>
</html>
"""


class ApiError(Exception):
    def __init__(self, status, code, message, headers=None, **extra):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.headers = headers or {}
        self.extra = extra


def _rate_limited(wait):
    minutes = max(1, math.ceil(wait / 60))
    text = 'Too many tries — please wait ' + str(minutes) + (' minute' if minutes == 1 else ' minutes') + ' and try again.'
    return ApiError(429, 'rate_limited', text, headers={'Retry-After': str(wait)}, retryAfter=wait)


def _not_found():
    return ApiError(404, 'not_found', MSG['not_found'])


def _json_error(status, code, message, headers=None, **extra):
    body = {'error': message, 'code': code}
    body.update(extra)
    resp = jsonify(body)
    resp.status_code = status
    for k, v in (headers or {}).items():
        resp.headers[k] = v
    return resp


def _strict_json(text):
    def reject_constant(name):
        raise ValueError('not a JSON number: ' + name)

    def finite_float(s):
        v = float(s)
        if not math.isfinite(v):
            raise ValueError('number out of range')
        return v

    return json.loads(text, parse_constant=reject_constant, parse_float=finite_float)


def _safe_static_path(base, subpath):
    """A file below `base`, or None: no '..', '.', empty or hidden segments, no backslash or NUL,
    a known extension, and the real path (symlinks resolved) still inside `base`."""
    if not subpath or '\\' in subpath or '\x00' in subpath:
        return None
    parts = subpath.split('/')
    if any(p in ('', '.', '..') or p.startswith('.') for p in parts):
        return None
    if os.path.splitext(parts[-1])[1].lower() not in STATIC_TYPES:
        return None
    root = os.path.realpath(base)
    full = os.path.realpath(os.path.join(root, *parts))
    if not full.startswith(root + os.sep) or not os.path.isfile(full):
        return None
    return full


class _TextCache:
    """Engine/template files by path, re-read when their mtime or size changes."""

    def __init__(self):
        self._lock = threading.Lock()
        self._files = {}

    def read(self, path):
        st = os.stat(path)
        stamp = (st.st_mtime_ns, st.st_size)
        with self._lock:
            hit = self._files.get(path)
            if hit and hit[0] == stamp:
                return hit[1]
        with open(path, 'rb') as f:
            text = f.read().decode('utf-8')
        with self._lock:
            self._files[path] = (stamp, text)
        return text


def register_mime_types():
    for ext, typ in (('.js', 'text/javascript'), ('.mjs', 'text/javascript'), ('.css', 'text/css'),
                     ('.svg', 'image/svg+xml'), ('.json', 'application/json'), ('.m4a', 'audio/mp4'),
                     ('.mp3', 'audio/mpeg'), ('.aac', 'audio/aac'), ('.jpg', 'image/jpeg'),
                     ('.html', 'text/html'), ('.woff2', 'font/woff2')):
        mimetypes.add_type(typ, ext)


def create_app(env=None, dev=False, quiet=False):
    """Builds the Flask app. `env` (a mapping) replaces os.environ — tests pass their own;
    `dev=True` only for `python app.py` (may use the request's host when PUBLIC_BASE_URL is unset)."""
    env = os.environ if env is None else env
    settings = Settings(env, dev)
    register_mime_types()
    os.makedirs(settings.data_dir, mode=0o700, exist_ok=True)
    store = Store(settings.data_dir, settings.server_secret_env)
    with open(os.path.join(ROOT, 'templates', 'templates.json'), 'rb') as f:
        raw_registry = json.loads(f.read().decode('utf-8'))
    registry = Registry(raw_registry)
    missing_css = [tid for tid in registry.ids if not os.path.isfile(os.path.join(ROOT, 'templates', tid + '.css'))]
    if missing_css:
        if isinstance(raw_registry, dict) and isinstance(raw_registry.get('templates'), list):
            raw_registry = dict(raw_registry, templates=[t for t in raw_registry['templates']
                                                         if not (_is_obj(t) and t.get('id') in missing_css)])
        registry = Registry(raw_registry)
    texts = _TextCache()

    app = Flask(__name__, static_folder=None)
    app.url_map.converters['slug'] = SlugConverter
    app.url_map.merge_slashes = False
    app.json.sort_keys = False
    app.json.compact = True
    app.config['MAX_CONTENT_LENGTH'] = 16 * MB
    app.config['TRUSTED_HOSTS'] = settings.trusted_hosts
    app.config['WCM_NOW'] = time.time                        # tests may replace the clock
    app.config['WCM_AUTO_CLEANUP'] = True
    if settings.trust_proxy_hops > 0:
        n = settings.trust_proxy_hops
        app.wsgi_app = ProxyFix(app.wsgi_app, x_for=n, x_proto=n, x_host=n)
    app.extensions['wcm'] = {'settings': settings, 'store': store, 'registry': registry}

    if missing_css and not quiet:
        log.warning('templates without a CSS file are ignored: %s', ', '.join(missing_css))
    if not quiet:
        if not settings.publish_code:
            log.warning('PUBLISH_CODE is not set: anyone who can reach this server can publish cards '
                        '(open mode — use it only for private or test deployments).')
        if not settings.publish:
            log.warning('PUBLIC_BASE_URL is not set: publishing is switched off (/api/health says publish:false).')
        if settings.admin_token_too_short:
            log.warning('ADMIN_TOKEN is shorter than 32 characters: the admin endpoints stay switched off.')

    def now():
        return app.config['WCM_NOW']()

    def card_urls(slug):
        base = settings.card_base_url or settings.public_base_url
        if not base and settings.dev:
            base = request.host_url.rstrip('/')
        url = (base + '/c/' + slug + '/') if base else ''
        return {'slug': slug, 'url': url, 'sendUrl': (url + 'send.html') if url else ''}

    def client_ip():
        return store.ip_hmac(request.remote_addr)

    def is_expired(row, t):
        return bool(row['committed']) and row['expires'] is not None and row['expires'] <= t

    def expires_at(row):
        if row['committed']:
            return row['expires']
        return row['created'] + UNCOMMITTED_TTL

    # ------------------------------------------------------------ request guards
    def require_csrf():
        if request.headers.get('X-WCM') != '1':
            raise ApiError(403, 'invalid', MSG['csrf'])
        site = request.headers.get('Sec-Fetch-Site')
        if site is not None and site not in ('same-origin', 'none'):
            raise ApiError(403, 'invalid', MSG['csrf'])

    def require_publishing():
        if not settings.publish:
            raise ApiError(503, 'server', MSG['no_publish'])

    def check_bad_credentials(ip):
        wait = store.over_limit('bad:' + ip, HOUR, settings.bad_keys_per_hour, now())
        if wait:
            raise _rate_limited(wait)

    def authorize(slug):
        """The card row when X-Edit-Key opens it; the same 404 for an unknown slug or a wrong key."""
        ip = client_ip()
        check_bad_credentials(ip)
        key = request.headers.get('X-Edit-Key', '')
        row = store.get_card(slug)
        given = hash_key(key) if KEY_RE.fullmatch(key) else None
        expected = row['key_hash'] if row is not None else _DUMMY_HASH
        ok = hmac.compare_digest(given or _DUMMY_HASH, expected) and given is not None and row is not None
        if not ok:
            store.bump('bad:' + ip, HOUR, now())
            raise _not_found()
        return row

    def reauthorize(slug, key_hash):
        """Inside the card lock: the card may have been deleted or its key rotated meanwhile."""
        row = store.get_card(slug)
        if row is None or not hmac.compare_digest(row['key_hash'], key_hash):
            raise _not_found()
        return row

    def ensure_live(row):
        if row['disabled']:
            raise ApiError(410, 'gone', MSG['gone_disabled'])
        if is_expired(row, now()):
            raise ApiError(410, 'gone', MSG['gone_expired'])

    def read_json(limit):
        cl = request.content_length
        if cl is not None and cl > limit:
            raise ApiError(413, 'too_large', MSG['too_large'])
        data = request.stream.read(limit + 1)
        if len(data) > limit:
            raise ApiError(413, 'too_large', MSG['too_large'])
        try:
            return _strict_json(data.decode('utf-8'))
        except (ValueError, RecursionError):
            raise ApiError(400, 'invalid', MSG['json']) from None

    # ------------------------------------------------------------ hooks
    @app.before_request
    def _before():
        path = request.path
        if settings.split_origins:
            on_card_host = request.host.lower() == settings.card_netloc
            if path.startswith('/c/') or path == '/c':
                # on the card maker's address only the photos, the song and template.css of a card are
                # served (see SITE_ASSET_PATH); its pages and everything else go to the card address.
                # The path is decoded here: it is encoded again, so a %0d%0a in it cannot break the
                # Location header (werkzeug refuses that with a 500).
                if not on_card_host and not SITE_ASSET_PATH.fullmatch(path):
                    target = settings.card_base_url + urllib.parse.quote(path, safe=PATH_SAFE)
                    if request.query_string:
                        target += '?' + urllib.parse.quote(request.query_string, safe=QS_SAFE)
                    return redirect(target, 308)
            elif on_card_host and path != '/robots.txt':
                raise NotFound()
        if app.config['WCM_AUTO_CLEANUP']:
            t = now()
            if store.cleanup_due(t):
                try:
                    store.cleanup(t)
                except Exception:                            # never fail a visitor's request
                    log.exception('cleanup failed')
        return None

    @app.after_request
    def _headers(resp):
        h = resp.headers
        h['X-Content-Type-Options'] = 'nosniff'
        h['Referrer-Policy'] = 'strict-origin-when-cross-origin'
        path = request.path
        if path == '/api' or path.startswith('/api/'):
            h['Cache-Control'] = 'no-store'
            h['X-Robots-Tag'] = 'noindex, nofollow'
            h['Content-Security-Policy'] = OTHER_CSP
            h.pop('Expires', None)
        elif path == '/c' or path.startswith('/c/'):
            h['X-Robots-Tag'] = 'noindex, nofollow, noarchive, noimageindex'
            h['Content-Security-Policy'] = CARD_CSP
            if 'Cache-Control' not in h or resp.status_code >= 400 or 300 <= resp.status_code < 304:
                h['Cache-Control'] = 'no-cache'
        elif path.startswith('/engine/'):
            h['Content-Security-Policy'] = CARD_CSP
            h['Cache-Control'] = 'no-cache'
        elif path in ('/', '/index.html') or path.startswith('/builder/') or path.startswith('/templates/'):
            h['Content-Security-Policy'] = BUILDER_CSP
            h['Cache-Control'] = 'no-cache'
        else:
            h['Content-Security-Policy'] = OTHER_CSP
            if 'Cache-Control' not in h:
                h['Cache-Control'] = 'no-cache'
        return resp

    # ------------------------------------------------------------ errors
    def is_api():
        return request.path == '/api' or request.path.startswith('/api/')

    def page(status, heading, *paragraphs):
        body = ''.join('\n<p>' + escape_html(p) + '</p>' for p in paragraphs if p)
        html = PAGE.format(title=escape_html(heading), heading=escape_html(heading), body=body)
        return Response(html, status=status, mimetype='text/html')

    def site_page(status):
        if status == 410:
            contact = ('Questions? Contact: ' + settings.admin_contact) if settings.admin_contact else ''
            return page(410, 'This invitation is no longer available.', contact)
        return page(404, 'This invitation could not be found.', 'Please check the link you were sent.')

    @app.errorhandler(ApiError)
    def _api_error(e):
        return _json_error(e.status, e.code, e.message, e.headers, **e.extra)

    @app.errorhandler(CardGone)
    def _card_gone(e):
        if is_api():
            return _json_error(404, 'not_found', MSG['not_found'])
        return site_page(404)

    @app.errorhandler(HTTPException)
    def _http_error(e):
        status = e.code or 500
        if is_api():
            if status == 404:
                return _json_error(404, 'not_found', MSG['not_found'])
            if status == 405:
                return _json_error(405, 'invalid', MSG['method'])
            if status == 413:
                return _json_error(413, 'too_large', MSG['too_large'])
            if 400 <= status < 500:
                return _json_error(status, 'invalid', MSG['json'])
            return _json_error(status, 'server', MSG['server'])
        if request.path.startswith('/c/') and status in (404, 410):
            return site_page(status)
        if status == 404:
            return page(404, 'Page not found', 'There is nothing at this address.')
        return page(status, 'Something went wrong', e.name or 'Error')

    @app.errorhandler(Exception)
    def _unexpected(e):
        log.exception('unhandled error on %s %s', request.method, request.path)
        if is_api():
            return _json_error(500, 'server', MSG['server'])
        return page(500, 'Something went wrong', 'Please try again in a few minutes.')

    # ------------------------------------------------------------ builder & static files
    def serve_static(base, subpath):
        full = _safe_static_path(base, subpath)
        if full is None:
            raise NotFound()
        mime = STATIC_TYPES[os.path.splitext(full)[1].lower()]
        return send_file(full, mimetype=mime, conditional=True, etag=True, max_age=None)

    @app.get('/')
    @app.get('/index.html')
    def builder_page():
        return serve_static(ROOT, 'index.html')

    @app.get('/builder/<path:subpath>')
    def builder_files(subpath):
        return serve_static(os.path.join(ROOT, 'builder'), subpath)

    @app.get('/engine/<path:subpath>')
    def engine_files(subpath):
        return serve_static(os.path.join(ROOT, 'engine'), subpath)

    @app.get('/templates/<path:subpath>')
    def template_files(subpath):
        return serve_static(os.path.join(ROOT, 'templates'), subpath)

    @app.get('/robots.txt')
    def robots():
        return Response('User-agent: *\nDisallow:\n', mimetype='text/plain')

    # ------------------------------------------------------------ API
    @app.get('/api/health')
    def health():
        body = {'ok': True, 'publish': settings.publish}
        if settings.reason:
            body['reason'] = settings.reason
        body.update({'needsCode': bool(settings.publish_code), 'version': 1,
                     'maxFileMb': {'photo': 4, 'music': 15}, 'expireDays': settings.expire_days})
        return jsonify(body)

    @app.post('/api/cards')
    def create_card():
        require_csrf()
        require_publishing()
        ip = client_ip()
        check_bad_credentials(ip)
        key = request.headers.get('X-Edit-Key', '')
        if not KEY_RE.fullmatch(key):
            raise ApiError(400, 'invalid', MSG['bad_key'])
        if settings.publish_code:
            code = request.headers.get('X-Publish-Code', '').strip()
            if not code:
                raise ApiError(403, 'code_required', MSG['code_required'])
            if not hmac.compare_digest(code.encode('latin-1', 'replace'), settings.publish_code.encode('utf-8')):
                store.bump('bad:' + ip, HOUR, now())
                raise ApiError(403, 'code_wrong', MSG['code_wrong'])
        body = read_json(REQUEST_JSON_MAX)
        if not isinstance(body, dict):
            raise ApiError(400, 'invalid', MSG['json'])
        first = clean_text(body.get('first'))[:LIMITS['name']]
        second = clean_text(body.get('second'))[:LIMITS['name']]
        key_hash = hash_key(key)
        existing = store.card_by_key(key_hash)
        if existing is not None:                         # a retry after a lost response
            return jsonify(card_urls(existing['slug'])), 200
        t = now()
        wait = store.consume([('create:ip:' + ip, HOUR, settings.publish_per_hour),
                              ('create:all', DAY, settings.max_new_cards_per_day)], t)
        if wait:
            raise _rate_limited(wait)
        if store.live_card_count(t) >= settings.max_cards or store.total_bytes() >= settings.max_data_bytes:
            raise ApiError(507, 'full', MSG['full'])
        row, created = store.create_card(key_hash, first, second, ip, t)
        return jsonify(card_urls(row['slug'])), (201 if created else 200)

    @app.get('/api/cards/<slug:slug>')
    def get_card(slug):
        row = authorize(slug)
        ensure_live(row)
        body = card_urls(slug)
        body.update({
            'rev': row['rev'], 'updatedAt': iso(row['updated']), 'committed': bool(row['committed']),
            'expiresAt': iso(expires_at(row)),
            'state': store.load_state(slug) if row['committed'] else None,
            'stored': store.stored_files(slug),
        })
        return jsonify(body)

    @app.put('/api/cards/<slug:slug>/files/<path:name>')
    def put_file(slug, name):
        """One file of a card (§8.1) → 200 {sha256, size}: the SHA-256 (hex) and length of the bytes
        received. The card maker names these hashes in its commit (`files`), so the server checks that
        the files going live are exactly the ones this phone sent (another phone may have stored other
        bytes under the same name — photo and song ids are counted per phone).
        * A file the live card uses never changes: different bytes → 409 changed. (Guests' browsers keep
          photos and songs for a day, and other phones keep their addresses.)
        * og.jpg of a published card waits in media/pending/ until a commit names its SHA-256, so the
          live card's link-preview picture only changes together with the version it belongs to.
        Before the first commit nothing is public, and og.jpg is stored at once like the other files."""
        require_csrf()
        require_publishing()
        row = authorize(slug)
        ensure_live(row)
        m = UPLOAD_RE.fullmatch(name)
        if not m:
            raise ApiError(400, 'invalid', MSG['file_name'])
        if m.group(2):
            cap, kind = UPLOAD_CAPS[m.group(2)], 'jpeg'
        elif m.group(3):
            cap, kind = UPLOAD_CAPS['music'], m.group(4)
        else:
            cap, kind = UPLOAD_CAPS['og'], 'jpeg'
        cl = request.content_length
        if cl is None:
            raise ApiError(411, 'invalid', MSG['length'])
        if cl > cap:
            raise ApiError(413, 'too_large', MSG['too_large'])
        if cl < 4:
            raise ApiError(400, 'invalid', MSG['file_type_jpeg'] if kind == 'jpeg' else MSG['file_type_music'])
        dest = store.media_path(slug, name)
        is_og = name == 'og.jpg'

        def quota_check(row_now, size, waits):
            # `waits`: the bytes go to media/pending/ (a new file next to the live og.jpg)
            existing = 0
            if not waits:
                try:
                    existing = os.path.getsize(dest)
                except OSError:
                    existing = 0
                    if len(store.stored_files(slug)) >= MAX_FILES_PER_CARD:
                        raise ApiError(413, 'too_large', MSG['too_many_files']) from None
            if row_now['bytes'] - existing + size > settings.max_card_bytes:
                raise ApiError(413, 'too_large', MSG['card_full'])
            if store.total_bytes() - existing + size > settings.max_data_bytes:
                raise ApiError(507, 'full', MSG['full'])

        quota_check(row, cl, is_og and bool(row['committed']))      # from Content-Length, before reading
        folder = os.path.dirname(dest)
        try:
            fd, tmp = tempfile.mkstemp(prefix='.tmp-', dir=folder)
        except FileNotFoundError:
            raise CardGone() from None
        try:
            head = b''
            got = 0
            digest = hashlib.sha256()
            with os.fdopen(fd, 'wb') as f:
                while got < cl:
                    chunk = request.stream.read(min(64 * KB, cl - got))
                    if not chunk:
                        break
                    if len(head) < 64:
                        head += chunk[:64 - len(head)]
                    f.write(chunk)
                    digest.update(chunk)
                    got += len(chunk)
                f.flush()
                os.fsync(f.fileno())
            if got != cl:
                raise ApiError(400, 'invalid', MSG['incomplete'])
            if kind == 'jpeg':
                if not is_jpeg(head):
                    raise ApiError(400, 'invalid', MSG['file_type_jpeg'])
            elif sniff_audio(head) != kind:
                raise ApiError(400, 'invalid', MSG['file_type_music'])
            sha = digest.hexdigest()
            with store.lock(slug):
                row = reauthorize(slug, row['key_hash'])
                ensure_live(row)
                waits = is_og and bool(row['committed'])
                if row['committed'] and not is_og and os.path.exists(dest):
                    # ids are never reused, so a file the live card shows never changes. Different bytes
                    # mean another phone made the same id for another photo: keep the live one.
                    live = store.load_config(slug, row['rev']) or {}
                    if name in referenced_files(live) and not same_bytes(dest, tmp):
                        raise ApiError(409, 'changed', MSG['changed'], rev=row['rev'], updatedAt=iso(row['updated']))
                quota_check(row, got, waits)
                try:
                    if not waits:
                        os.replace(tmp, dest)
                        _fsync_dir(folder)
                    elif not same_bytes(dest, tmp):                  # the live picture already: nothing waits
                        target = store.pending_og_path(slug, sha)
                        os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
                        os.replace(tmp, target)
                        _fsync_dir(os.path.dirname(target))
                        store.prune_pending(slug, PENDING_OG_KEEP)
                except FileNotFoundError:
                    raise CardGone() from None
                store.recompute_bytes(slug)
        finally:
            try:
                os.unlink(tmp)
            except OSError:
                pass
        return jsonify({'sha256': sha, 'size': got})

    @app.put('/api/cards/<slug:slug>')
    def commit_card(slug):
        """A new version goes live (§8.1): {config, state, baseRev, consent, og?, force?, files?}.
        Under the card lock: consent → baseRev (409 changed unless force) → every referenced file stored,
        with the bytes `files` names (409 missing otherwise) → a named og.jpg waiting in media/pending/
        replaces og.jpg → config.json/state.json → rev + 1 → unreferenced files and waiting og.jpg deleted."""
        require_csrf()
        require_publishing()
        row = authorize(slug)
        ensure_live(row)
        ip = client_ip()
        wait = store.consume([('commit:card:' + slug, HOUR, settings.updates_per_hour),
                              ('commit:ip:' + ip, HOUR, settings.updates_per_hour_ip)], now())
        if wait:
            raise _rate_limited(wait)
        body = read_json(REQUEST_JSON_MAX)
        if not isinstance(body, dict):
            raise ApiError(400, 'invalid', MSG['json'])
        result = validate_config(body.get('config'), registry, 'site')
        if not result['ok']:
            first_error = result['errors'][0]
            raise ApiError(400, 'invalid', first_error['message'], field=first_error['field'])
        config = result['config']
        config['petals'] = registry.petals(config['template'])        # the server's registry decides
        state = body.get('state')
        if not isinstance(state, dict):
            raise ApiError(400, 'invalid', MSG['json'])
        try:
            state_size = len(json.dumps(state, ensure_ascii=False, separators=(',', ':')).encode('utf-8', 'surrogatepass'))
            state_text = json.dumps(state, ensure_ascii=True, separators=(',', ':'))
        except (ValueError, RecursionError):
            raise ApiError(400, 'invalid', MSG['json']) from None
        if state_size > STATE_MAX:
            raise ApiError(413, 'too_large', MSG['state_large'])
        base_rev = body.get('baseRev')
        if base_rev is not None and (isinstance(base_rev, bool) or not isinstance(base_rev, int) or base_rev < 0):
            raise ApiError(400, 'invalid', MSG['json'])
        og = body.get('og')
        if og is not None and not isinstance(og, bool):
            raise ApiError(400, 'invalid', MSG['json'])
        # `files`: {name: sha256} of files this phone uploaded for this version (the answers of its PUTs).
        # Those stored files must have exactly these bytes (else 409 missing), and a named og.jpg that waits
        # in media/pending/ becomes the card's og.jpg. Files not named are trusted as stored (the live ones
        # never change).
        files = body.get('files')
        if files is None:
            files = {}
        elif not (isinstance(files, dict) and len(files) <= COMMIT_FILES_MAX and all(
                isinstance(k, str) and UPLOAD_RE.fullmatch(k) and isinstance(v, str) and SHA256_RE.fullmatch(v)
                for k, v in files.items())):
            raise ApiError(400, 'invalid', MSG['json'])
        force = body.get('force') is True
        consent = body.get('consent') is True
        t = now()
        expires = expiry_for(config['date'], settings.expire_days)
        if expires <= t:
            raise ApiError(400, 'invalid', MSG['expired_date'], field='date')
        referenced = referenced_files(config, og)
        try:
            with store.lock(slug):
                row = reauthorize(slug, row['key_hash'])
                ensure_live(row)
                if not row['committed'] and not consent:
                    raise ApiError(400, 'consent', MSG['consent'])
                if not force:
                    if (base_rev is None and row['committed']) or (base_rev is not None and base_rev != row['rev']):
                        raise ApiError(409, 'changed', MSG['changed'], rev=row['rev'], updatedAt=iso(row['updated']))
                stored = set(store.stored_files(slug))
                missing = []
                og_waiting = None                            # media/pending/og-<sha>.jpg that goes live now
                for n in referenced:
                    want = files.get(n)
                    if n == 'og.jpg' and want is not None:
                        waiting = store.pending_og_path(slug, want)
                        if os.path.isfile(waiting):
                            og_waiting = waiting
                        elif n not in stored or file_sha256(store.media_path(slug, n)) != want:
                            missing.append(n)
                    elif n not in stored or (want is not None and file_sha256(store.media_path(slug, n)) != want):
                        missing.append(n)
                if missing:
                    raise ApiError(409, 'missing', MSG['missing'], missing=missing)
                if og_waiting:
                    os.replace(og_waiting, store.media_path(slug, 'og.jpg'))
                    _fsync_dir(store.media_dir(slug))
                folder = store.card_dir(slug)
                atomic_write(os.path.join(folder, 'config.json'),
                             json.dumps(config, ensure_ascii=True, separators=(',', ':')).encode('ascii'))
                atomic_write(os.path.join(folder, 'state.json'), state_text.encode('ascii'))
                rev = row['rev'] + 1
                with store.tx() as db:
                    db.execute('UPDATE cards SET rev = ?, updated = ?, committed = 1, wedding_date = ?, expires = ?, '
                               'first = ?, second = ? WHERE slug = ?',
                               (rev, t, config['date'][:10], expires, config['couple']['first']['name'],
                                config['couple']['second']['name'], slug))
                keep = set(referenced)
                for name in stored - keep:
                    if name == 'og.jpg' and og is not False:
                        continue
                    try:
                        os.unlink(store.media_path(slug, name))
                    except OSError:
                        pass
                store.clear_pending(slug)
                store.recompute_bytes(slug)
        except CardGone:
            raise _not_found() from None
        body = card_urls(slug)
        body.update({'rev': rev, 'updatedAt': iso(t), 'expiresAt': iso(expires)})
        return jsonify(body)

    @app.delete('/api/cards/<slug:slug>')
    def delete_card(slug):
        require_csrf()
        row = authorize(slug)
        try:
            with store.lock(slug):
                reauthorize(slug, row['key_hash'])
                store.remove_card(slug)
        except CardGone:
            if store.get_card(slug) is None:
                raise _not_found() from None
            store.remove_card(slug)                       # an expired card: its folder is already gone
        return Response(status=204)

    @app.post('/api/cards/<slug:slug>/key')
    def rotate_key(slug):
        require_csrf()
        row = authorize(slug)
        ensure_live(row)
        body = read_json(4 * KB)
        new_key = body.get('newKey') if isinstance(body, dict) else None
        if not isinstance(new_key, str) or not KEY_RE.fullmatch(new_key):
            raise ApiError(400, 'invalid', MSG['new_key'])
        try:
            with store.tx() as db:
                cur = db.execute('UPDATE cards SET key_hash = ? WHERE slug = ? AND key_hash = ?',
                                 (hash_key(new_key), slug, row['key_hash']))
        except sqlite3.IntegrityError:
            raise ApiError(400, 'invalid', MSG['new_key']) from None
        if cur.rowcount != 1:
            raise _not_found()
        return Response(status=204)

    # ------------------------------------------------------------ admin (moderation)
    def admin_guard(mutating):
        if not settings.admin_token:
            raise NotFound()
        ip = client_ip()
        if store.over_limit('bad:' + ip, HOUR, settings.bad_keys_per_hour, now()):
            raise NotFound()
        auth = request.headers.get('Authorization', '')
        given = auth[7:] if auth.startswith('Bearer ') else ''
        if not hmac.compare_digest(given.encode('latin-1', 'replace'), settings.admin_token.encode('utf-8')):
            store.bump('bad:' + ip, HOUR, now())
            raise NotFound()
        if mutating:
            require_csrf()

    @app.get('/api/admin/cards')
    def admin_list():
        admin_guard(False)
        t = now()
        cards = []
        for row in store.db().execute('SELECT * FROM cards ORDER BY created DESC').fetchall():
            urls = card_urls(row['slug'])
            cards.append({
                'slug': row['slug'], 'url': urls['url'], 'first': row['first'], 'second': row['second'],
                'createdAt': iso(row['created']), 'updatedAt': iso(row['updated']),
                'committed': bool(row['committed']), 'rev': row['rev'], 'bytes': row['bytes'],
                'weddingDate': row['wedding_date'], 'expiresAt': iso(expires_at(row)),
                'expired': is_expired(row, t), 'disabled': bool(row['disabled']),
            })
        return jsonify({'cards': cards, 'count': len(cards), 'bytes': store.total_bytes()})

    @app.post('/api/admin/cards/<slug:slug>/disable')
    def admin_disable(slug):
        admin_guard(True)
        disabled = True
        if request.content_length:
            body = read_json(4 * KB)
            if isinstance(body, dict) and body.get('disabled') is False:
                disabled = False
        cur = store.db().execute('UPDATE cards SET disabled = ? WHERE slug = ?', (1 if disabled else 0, slug))
        if cur.rowcount != 1:
            raise _not_found()
        return Response(status=204)

    @app.delete('/api/admin/cards/<slug:slug>')
    def admin_delete(slug):
        admin_guard(True)
        if store.get_card(slug) is None:
            raise _not_found()
        try:
            with store.lock(slug):
                store.remove_card(slug)
        except CardGone:
            store.remove_card(slug)
        return Response(status=204)

    # ------------------------------------------------------------ published cards
    @app.get('/c/<slug:slug>')
    def card_redirect(slug):
        target = '/c/' + slug + '/'
        if request.query_string:
            target += '?' + urllib.parse.quote(request.query_string, safe=QS_SAFE)
        return redirect(target, 308)

    @app.get('/c/<slug:slug>/')
    def card_index(slug):
        return serve_site(slug, 'index.html')

    @app.get('/c/<slug:slug>/<path:file>')
    def card_file(slug, file):
        return serve_site(slug, file)

    def rendered(text, mime):
        data = text.encode('utf-8')
        resp = Response(data, mimetype=mime)
        resp.set_etag(hashlib.sha256(data).hexdigest()[:32])
        resp.headers['Cache-Control'] = 'no-cache'
        return resp.make_conditional(request)

    def serve_site(slug, file):
        row = store.get_card(slug)
        if row is None or not row['committed']:
            return site_page(404)
        if row['disabled'] or is_expired(row, now()) or row['purged']:
            return site_page(410)
        config = store.load_config(slug, row['rev'])
        if config is None:
            return site_page(404)
        tid = config.get('template')
        engine = os.path.join(ROOT, 'engine')
        if file == 'index.html':
            has_og = os.path.isfile(os.path.join(store.media_dir(slug), 'og.jpg'))
            html = render_index_html(texts.read(os.path.join(engine, 'card.html')), config,
                                     registry.theme(tid), card_urls(slug)['url'], has_og)
            return rendered(html, 'text/html')
        if file == 'config.js':
            # petals, like the theme colour, ink and CSS, come from the server's registry
            return rendered(render_config_js(dict(config, petals=registry.petals(tid))), 'text/javascript')
        if file == 'template.css':
            entry_id = registry.entry(tid)['id']
            css_path = os.path.join(ROOT, 'templates', entry_id + '.css')
            if not os.path.isfile(css_path):
                css_path = os.path.join(engine, 'template.css')
            return rendered(texts.read(css_path), 'text/css')
        if file == 'ornaments/mandala-ink.svg':
            svg = texts.read(os.path.join(engine, 'ornaments', 'mandala-ink.svg'))
            return rendered(tint_ink(svg, registry.ink(tid)), 'image/svg+xml')
        if file in SITE_ENGINE_FILES:
            resp = send_file(os.path.join(engine, *file.split('/')), mimetype=SITE_ENGINE_FILES[file],
                             conditional=True, etag=True, max_age=None)
            resp.headers['Cache-Control'] = 'no-cache'
            return resp
        media = None
        cache = 'no-cache'
        if file == 'og.jpg':
            media, mime = os.path.join(store.media_dir(slug), 'og.jpg'), 'image/jpeg'
        elif file.startswith('photos/'):
            m = PHOTO_FILE.fullmatch(file[len('photos/'):])
            photos = config.get('photos') if isinstance(config.get('photos'), dict) else {}
            if m and m.group(1) in photos:
                media = os.path.join(store.media_dir(slug), 'photos', m.group(1) + '-' + m.group(2) + '.jpg')
                mime, cache = 'image/jpeg', 'public, max-age=86400'
        elif file.startswith('music/'):
            m = MUSIC_FILE.fullmatch(file[len('music/'):])
            if m and config.get('music') == file:
                media = os.path.join(store.media_dir(slug), 'music', m.group(1) + '.' + m.group(2))
                mime, cache = AUDIO_TYPE[m.group(2)], 'public, max-age=86400'
        if media is None or not os.path.isfile(media):
            return site_page(404)
        resp = send_file(media, mimetype=mime, conditional=True, etag=True, max_age=None)
        resp.headers['Cache-Control'] = cache
        resp.headers['Cross-Origin-Resource-Policy'] = 'same-origin'
        resp.headers.pop('Expires', None)
        return resp

    return app


# =====================================================================
#  Command line: python app.py [cleanup]
# =====================================================================

def _quiet_handler():
    from werkzeug.serving import WSGIRequestHandler

    class QuietRequestHandler(WSGIRequestHandler):
        """Dev-server request log without client addresses, query strings or headers."""

        def address_string(self):
            return '-'

        def log_request(self, code='-', size='-'):
            path = (getattr(self, 'path', '') or '').split('?', 1)[0]
            command = getattr(self, 'command', '') or '-'
            self.log('info', '"%s %s" %s', command, path.translate(self._control_char_table), str(code))

        def log_error(self, format, *args):
            self.log('error', '%s', 'request error')

    return QuietRequestHandler


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    logging.basicConfig(level=logging.INFO, format='%(levelname)s %(message)s')
    try:
        if argv == ['cleanup']:
            app = create_app(dev=True, quiet=True)
            store = app.extensions['wcm']['store']
            stats = store.cleanup(time.time())
            print('cleanup: removed %(uncommitted)d unfinished card(s), %(expired)d expired card(s), '
                  '%(orphans)d orphan folder(s), %(tempFiles)d temp file(s), %(counters)d old counter(s)' % stats)
            return 0
        if argv:
            print('usage: python app.py            run the development server (127.0.0.1:$PORT, default 8000)\n'
                  '       python app.py cleanup    delete unfinished and expired cards now', file=sys.stderr)
            return 2
        port = _int_setting(os.environ, 'PORT', 8000, 1)
        app = create_app(dev=True)
    except ConfigError as e:
        print('error: ' + str(e), file=sys.stderr)
        return 1
    from werkzeug.serving import run_simple
    run_simple('127.0.0.1', port, app, threaded=True, use_reloader=False, use_debugger=False,
               request_handler=_quiet_handler())
    return 0


def __getattr__(name):
    # gunicorn's "app:app" creates the app on first access (importing this module for the
    # tests or for `python app.py` creates nothing).
    if name == 'app':
        application = create_app()
        globals()['app'] = application
        return application
    raise AttributeError(name)


if __name__ == '__main__':
    sys.exit(main())
