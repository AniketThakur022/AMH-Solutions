"""Tests for the publish server (SPEC §8, §12 SERVER).

    cd card-maker/server
    python -m pytest -q test_app.py          (Flask + pytest; Node is optional, see below)

Every test runs on its own temporary data folder through Flask's test client. Two tests
start real processes: `python app.py cleanup` and the development server (`python app.py`,
on PORT=8843 by default, set WCM_TEST_DEV_PORT to change it). The validation and
rendering parity tests also run the builder's own JavaScript (builder/state.js,
builder/site.js) under Node when `node` is installed; they are skipped otherwise.
"""
import base64
import copy
import hashlib
import io
import json
import logging
import os
import random
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time

import pytest
from werkzeug.test import EnvironBuilder, run_wsgi_app

import app as server

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
CASES_PATH = os.path.join(ROOT, 'tests', 'fixtures', 'configs', 'cases.json')
with open(os.path.join(ROOT, 'templates', 'templates.json'), encoding='utf-8') as _f:
    RAW_REGISTRY = json.load(_f)
REGISTRY = server.Registry(RAW_REGISTRY)
MB = 1024 * 1024

# a real 16×12 JPEG (made once with PIL; the server checks the magic bytes, browsers decode it)
JPEG = base64.b64decode(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5E'
    'SUM8SDc9Pjv/2wBDAQoLCw4NDhwQEBw7KCIoOzs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozs7Ozv/wAAR'
    'CAAMABADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEG'
    'E1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWG'
    'h4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEB'
    'AQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYk'
    'NOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0'
    'tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDnKKKK5D7Y/9k=')
PNG = b'\x89PNG\r\n\x1a\n' + bytes(64)
MP3 = (b'\xff\xfb\x90\x64' + bytes(413)) * 12                      # silent MPEG-1 Layer III frames
ID3_MP3 = b'ID3\x03\x00\x00\x00\x00\x00\x15TIT2\x00\x00\x00\x0b\x00\x00\x00Test song' + MP3
AAC = (b'\xff\xf1\x50\x80\x02\x1f\xfc' + bytes(9)) * 20             # ADTS headers
M4A = b'\x00\x00\x00\x18ftypM4A \x00\x00\x02\x00isomiso2' + bytes(64)
OGG = b'OggS\x00\x02' + bytes(80)
WAV = b'RIFF\x24\x00\x00\x00WAVEfmt ' + bytes(64)


def day(t):
    return time.strftime('%Y-%m-%d', time.gmtime(t))


class Clock:
    """The server's clock in tests: fixed at 12:30 UTC today, moved by hand."""

    def __init__(self):
        self.now = (time.time() // 86400) * 86400 + 12.5 * 3600

    def __call__(self):
        return self.now

    def advance(self, seconds):
        self.now += seconds


def new_key():
    return base64.urlsafe_b64encode(os.urandom(32)).rstrip(b'=').decode('ascii')


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def site_config(photo_ids=('p4', 'p5', 'p6'), music='music/m9.mp3', when=None, **over):
    """A valid site-mode engine config (what toEngineConfig makes), wedding 30 days ahead."""
    date = day((when if when is not None else time.time()) + 30 * 86400)
    photos = {pid: {'s': 'photos/' + pid + '-800.jpg', 'l': 'photos/' + pid + '-1600.jpg', 'w': 1067, 'h': 1600}
              for pid in photo_ids}
    cfg = {
        'side': 'bride', 'template': 'royal',
        'couple': {'first': {'name': 'Aditi', 'role': 'The Bride', 'parents': 'Daughter of Mr. R. Sharma', 'photo': ''},
                   'second': {'name': 'Vikas', 'role': 'The Groom', 'parents': 'Son of Mr. A. Verma', 'photo': ''}},
        'invocation': '॥ श्री गणेशाय नमः ॥', 'shubh': '॥ शुभ विवाह ॥',
        'date': date + 'T19:30:00+05:30', 'timeText': '7:30 PM onwards', 'city': 'Bilaspur',
        'timeZone': 'Asia/Kolkata', 'utcOffset': '+05:30',
        'venue': {'name': 'Chawla Greens', 'address': 'Mopka Road', 'mapUrl': 'https://maps.app.goo.gl/Ab12'},
        'events': [{'icon': 'wedding', 'name': 'Wedding', 'note': '', 'date': date, 'time': '7:30 PM',
                    'venue': 'Chawla Greens', 'mapUrl': ''}],
        'rsvp': {'whatsapp': '919876543210'}, 'phoneCode': '91', 'guestLabel': 'A special invitation for',
        'whatsappMessage': '🙏 Namaste {name} 🙏\n\n{link}',
        'photos': photos, 'heroPhotos': list(photo_ids[:2]), 'invitePhoto': photo_ids[0] if photo_ids else '',
        'quotePhoto': '', 'closingPhoto': '', 'widePhotos': [],
        'gallery': [{'title': 'Our Moments', 'layout': 'grid', 'note': '', 'photos': list(photo_ids)}] if photo_ids else [],
        'films': [], 'music': music, 'musicStart': 0,
        'effects': {'petals': True, 'toran': True, 'sparkles': True}, 'petals': [], 'texts': {},
    }
    cfg.update(over)
    return cfg


class Api:
    """The §8.1 protocol through Flask's test client (one simulated phone/IP)."""

    def __init__(self, app, ip='203.0.113.7'):
        self.app = app
        self.client = app.test_client()
        self.ip = ip

    @property
    def store(self):
        return self.app.extensions['wcm']['store']

    @property
    def clock(self):
        return self.app.config['WCM_NOW']

    def req(self, method, path, key=None, json_body=None, data=None, headers=None, ip=None, wcm=True, **kw):
        h = {'X-WCM': '1'} if wcm else {}
        if key is not None:
            h['X-Edit-Key'] = key
        h.update(headers or {})
        args = {'headers': h, 'environ_base': {'REMOTE_ADDR': ip or self.ip}}
        if json_body is not None:
            args['data'] = json.dumps(json_body, ensure_ascii=False).encode('utf-8')
            args['content_type'] = 'application/json'
        elif data is not None:
            args['data'] = data
        args.update(kw)
        return self.client.open(path, method=method, **args)

    def create(self, key, first='Aditi', second='Vikas', **kw):
        return self.req('POST', '/api/cards', key=key, json_body={'first': first, 'second': second}, **kw)

    def put_file(self, slug, key, name, data, **kw):
        return self.req('PUT', '/api/cards/' + slug + '/files/' + name, key=key, data=data,
                        content_type='application/octet-stream', **kw)

    def get(self, slug, key, **kw):
        return self.req('GET', '/api/cards/' + slug, key=key, wcm=False, **kw)

    def commit(self, slug, key, body, **kw):
        return self.req('PUT', '/api/cards/' + slug, key=key, json_body=body, **kw)

    def delete(self, slug, key, **kw):
        return self.req('DELETE', '/api/cards/' + slug, key=key, **kw)

    def upload(self, slug, key, name, data, **kw):
        """PUT one file; asserts the 200 {sha256, size} answer and returns the sha256."""
        r = self.put_file(slug, key, name, data, **kw)
        assert r.status_code == 200, (name, r.status_code, r.get_json())
        assert r.get_json() == {'sha256': sha256_hex(data), 'size': len(data)}, name
        return r.get_json()['sha256']

    def upload_all(self, slug, key, config, og=True):
        """Uploads every file `config` references (and og.jpg); returns {name: sha256} for the commit."""
        files = {}
        for pid in config['photos']:
            for size in ('800', '1600'):
                name = 'photos/%s-%s.jpg' % (pid, size)
                files[name] = self.upload(slug, key, name, JPEG)
        if config['music']:
            files[config['music']] = self.upload(slug, key, config['music'], MP3)
        if og:
            files['og.jpg'] = self.upload(slug, key, 'og.jpg', JPEG)
        return files

    def publish(self, key=None, config=None, og=True, state=None):
        key = key or new_key()
        config = config or site_config(when=self.clock())
        r = self.create(key)
        assert r.status_code in (200, 201), r.get_json()
        slug = r.get_json()['slug']
        files = self.upload_all(slug, key, config, og=og)
        r = self.commit(slug, key, {'config': config, 'state': state or {'app': 'wedding-card-maker', 'n': 1},
                                    'baseRev': 0, 'consent': True, 'og': og, 'files': files})
        assert r.status_code == 200, r.get_json()
        return slug, key


@pytest.fixture
def make(tmp_path):
    """make(**env) → a fresh app on tmp_path/data (PUBLIC_BASE_URL=http://localhost by default);
    pass data='other' for another folder, an env value None to leave that variable out."""
    apps = []

    def _make(data='data', dev=False, clock=None, auto_cleanup=False, **env):
        e = {'CARD_DATA_DIR': str(tmp_path / data), 'PUBLIC_BASE_URL': 'http://localhost'}
        for k, v in env.items():
            if v is None:
                e.pop(k, None)
            else:
                e[k] = str(v)
        a = server.create_app(e, dev=dev, quiet=True)
        a.config['WCM_NOW'] = clock or Clock()
        a.config['WCM_AUTO_CLEANUP'] = auto_cleanup
        apps.append(a)
        return a

    yield _make
    for a in apps:
        a.extensions['wcm']['store'].close()


@pytest.fixture
def api(make):
    return Api(make())


def raw_request(app, method, raw_path, headers=None, data=None, ip='203.0.113.50'):
    """A request whose PATH_INFO is exactly `raw_path` — what a WSGI server passes for a
    `curl --path-as-is` request: percent-decoded once, never normalised."""
    b = EnvironBuilder(path='/', method=method, headers=headers, data=data, environ_base={'REMOTE_ADDR': ip})
    try:
        env = b.get_environ()
    finally:
        b.close()
    env['PATH_INFO'] = raw_path
    env['RAW_URI'] = env['REQUEST_URI'] = raw_path
    app_iter, status, hdrs = run_wsgi_app(app, env, buffered=True)
    try:
        body = b''.join(app_iter)
    finally:
        if hasattr(app_iter, 'close'):
            app_iter.close()
    return int(status.split()[0]), hdrs, body


def card_folder(api, slug):
    return api.store.card_dir(slug)


def pretty(o):
    return json.dumps(o, ensure_ascii=True)


def strict_eq(a, b):
    """Deep equality that tells 1 from True and 1.0 from 1 (JSON values)."""
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


# =====================================================================
#  Validation parity with the builder (§4.1, §12)
# =====================================================================

def _get_path(o, p):
    for k in p.split('.'):
        if isinstance(o, dict) and k in o:
            o = o[k]
        elif isinstance(o, list) and k.isdigit() and int(k) < len(o):
            o = o[int(k)]
        else:
            return '<<undefined>>'
    return o


def test_cases_json_parity():
    if not os.path.isfile(CASES_PATH):
        pytest.fail('tests/fixtures/configs/cases.json (CORE-1) is missing')
    with open(CASES_PATH, encoding='utf-8') as f:
        cases = json.load(f)
    assert len(cases) >= 40
    failures = []
    for c in cases:
        r = server.validate_config(c['config'], REGISTRY, 'site')
        why = ''
        if r['ok'] != c['valid']:
            why = 'ok=%s %s' % (r['ok'], r['errors'][:2])
        elif not c['valid'] and r['errors'][0]['field'] != c['field']:
            why = 'first error field %r, expected %r' % (r['errors'][0]['field'], c['field'])
        if not c['valid'] and not r['errors'][0]['message']:
            why += ' (no message)'
        for p, v in (c.get('expect') or {}).items():
            if not strict_eq(_get_path(r['config'], p), v):
                why += ' expect %s got %s' % (p, pretty(_get_path(r['config'], p)))
        for p in c.get('absent') or []:
            if _get_path(r['config'], p) != '<<undefined>>':
                why += ' %s should be dropped' % p
        if why:
            failures.append(c['name'] + ': ' + why)
    assert not failures, '\n'.join(failures[:20])


def test_validation_extra_rules():
    base = {'couple': {'first': {'name': 'A'}, 'second': {'name': 'B'}}, 'date': '2026-12-09', 'whatsappMessage': '{link}'}
    v = lambda c, mode='site': server.validate_config(c, REGISTRY, mode)
    preview = dict(base, photos={'p1': {'s': 'blob:http://x/1', 'l': 'blob:http://x/1', 'w': 10, 'h': 20}},
                   heroPhotos=['p1'], music='blob:http://x/m')
    assert v(preview, 'preview')['ok']
    assert [e['field'] for e in v(preview)['errors']] == ['photos.p1', 'music']
    assert v(dict(base, petals=[['#ffffff', '#000000']]))['ok']
    assert v(dict(base, petals=[['#ffffff', '#000000']] * 8))['ok']
    for bad in ([['#ffffff', '#000000']] * 9, [['#fff', '#000000']], [['#ffffff']], 'pink', [['#ffffff', 5]]):
        r = v(dict(base, petals=bad))
        assert not r['ok'] and r['errors'][0]['field'] == 'petals'
    assert v(base)['config']['petals'] == server.petal_pairs(RAW_REGISTRY['templates'][0]['petals'])
    n = v(None)
    assert not n['ok'] and n['errors'][0]['field'] == '' and n['errors'][0]['message']
    assert list(v(base)['config']) == [
        'side', 'template', 'couple', 'invocation', 'shubh', 'date', 'timeText', 'city', 'timeZone', 'utcOffset',
        'venue', 'events', 'rsvp', 'phoneCode', 'guestLabel', 'whatsappMessage', 'photos', 'heroPhotos',
        'invitePhoto', 'quotePhoto', 'closingPhoto', 'widePhotos', 'gallery', 'films', 'music', 'musicStart',
        'effects', 'petals', 'texts']
    many = v({'side': 'x', 'template': 'nope', 'couple': {}, 'date': 'x', 'whatsappMessage': '', 'music': 'x',
              'texts': {'quote': 5}})
    assert [e['field'] for e in many['errors']] == ['side', 'template', 'couple.first.name', 'couple.second.name',
                                                     'date', 'whatsappMessage', 'music', 'texts.quote']
    assert many['errors'][2]['message'] == 'Please type the first name on the card.'
    assert many['errors'][4]['message'] == 'Please choose the wedding date again — it must be a real date between 2020 and 2100.'
    # JSON numbers that are whole floats count as integers (JavaScript has one number type)
    ok = v(dict(base, photos={'p1': {'s': 'photos/p1-800.jpg', 'l': 'photos/p1-1600.jpg', 'w': 1067.0, 'h': 1600, 'f': [50.0, 0]}},
                musicStart=12.0))
    assert ok['ok'] and pretty(ok['config']['photos']['p1']) == pretty({'s': 'photos/p1-800.jpg', 'l': 'photos/p1-1600.jpg',
                                                                         'w': 1067, 'h': 1600, 'f': [50, 0]})
    assert pretty(ok['config']['musicStart']) == '12'
    assert not v(dict(base, musicStart=float('inf')))['ok'] and not v(dict(base, musicStart=float('nan')))['ok']


def test_clean_text_follows_javascript():
    assert server.clean_text('\ufeff\u00a0 Aditi \u3000\u2028') == 'Aditi'              # JS trim set
    assert server.clean_text('\u180eA\u180e') == '\u180eA\u180e'                        # not whitespace in JS
    assert server.clean_text('A\x00B\x1fC\x7fD\x85E\x9f') == 'ABCDE'
    assert server.clean_text('\u202aA\u202eB\u2066C\u2069') == 'ABC'
    assert server.clean_text('क्\u200dष\u200c') == 'क्\u200dष\u200c'                       # ZWJ/ZWNJ kept
    assert server.clean_text('a\r\nb\rc\nd', True) == 'a\nb\nc\nd'
    assert server.clean_text('a\nb') == 'ab'
    assert server.clean_text(5) == '' and server.clean_text(None) == ''


def _node():
    return shutil.which('node') if os.path.isfile(os.path.join(ROOT, 'builder', 'state.js')) else None


def _mutations(seed, n):
    with open(CASES_PATH, encoding='utf-8') as f:
        cases = json.load(f)
    r = random.Random(seed)
    strs = ['', ' ', 'Aditi', '  Vikas\u00a0', '\ufeffX', 'a\u0000b', '\u202eabc\u2066', 'क्\u200dष', 'line\nbreak',
            'cr\r\nlf', '\u2028x', 'p4', ' p5 ', 'p99999', 'royal', 'midnight', 'nope', 'bride', 'groom',
            '2026-12-09', '2026-02-29', '2028-02-29', '2026-12-09T19:30:00+05:30', '2026-12-09T24:00:00+05:30',
            '+05:30', '+04:00', 'Asia/Dubai', 'https://maps.app.goo.gl/x', 'https://goo.gl/maps/x',
            'HTTPS://MAPS.GOOGLE.COM/x', 'https://maps.google.com.evil.io', 'https://ma\u017fps.apple.com',
            'https://maps.google.co.\u212ar/x', 'javascript:alert(1)', '919876543210', '12345', '977', '१२३', '{link}',
            'music/m1.mp3', 'music/m1.MP3', 'photos/p4-800.jpg', 'grid', 'lotus', '__proto__', '#ffffff', '#FFF',
            'x' * 41, 'x' * 401, '\u0915' * 61]
    vals = strs + [None, True, False, 0, 1, -1, 1.5, 600, 600.5, 1e20, [], {}, [1], {'a': 1}]

    def rand_val(depth=0):
        k = r.random()
        if k < 0.6 or depth > 2:
            return r.choice(vals)
        if k < 0.8:
            return [rand_val(depth + 1) for _ in range(r.randint(0, 3))]
        return {r.choice(['tall', 'wide', 'name', 'x', 's', 'l', 'w', 'h', 'f']): rand_val(depth + 1)
                for _ in range(r.randint(0, 3))}

    def paths(o, prefix=()):
        yield prefix
        if isinstance(o, dict):
            for k, v in o.items():
                yield from paths(v, prefix + (k,))
        elif isinstance(o, list):
            for i, v in enumerate(o):
                yield from paths(v, prefix + (i,))

    out = [c['config'] for c in cases]
    for _ in range(n):
        cfg = copy.deepcopy(r.choice(cases)['config'])
        for _ in range(r.randint(1, 4)):
            p = r.choice([p for p in paths(cfg) if p])
            parent = cfg
            for k in p[:-1]:
                parent = parent[k]
            op = r.random()
            if op < 0.25 and isinstance(parent, dict):
                del parent[p[-1]]
            elif op < 0.35 and isinstance(parent, list):
                parent.pop(p[-1])
            else:
                parent[p[-1]] = rand_val()
        if r.random() < 0.2:
            cfg[r.choice(['extra', '__proto__', 'og'])] = rand_val()
        out.append(cfg)
    return out + [None, [], 'x', 5]


@pytest.mark.skipif(not _node(), reason='node or builder/state.js not available')
def test_validation_matches_builder_javascript():
    """Differential check: thousands of mutated configs through builder/state.js validateConfig
    (Node) and validate_config — same ok, same error fields and messages in the same order,
    and the same cleaned config."""
    configs = _mutations(20261202, 2500)
    js = ("import { pathToFileURL } from 'node:url'; import fs from 'node:fs';"
          "const S = await import(pathToFileURL(process.argv[1] + '/builder/state.js').href);"
          "const registry = JSON.parse(fs.readFileSync(process.argv[1] + '/templates/templates.json', 'utf8'));"
          "const configs = JSON.parse(fs.readFileSync(0, 'utf8'));"
          "process.stdout.write(JSON.stringify(configs.map((c) => { const r = S.validateConfig(c, { registry, mode: 'site' });"
          " return { ok: r.ok, errors: r.errors.map((e) => [e.field, e.message]), config: r.config }; })));")
    res = subprocess.run([_node(), '--input-type=module', '-e', js, ROOT], input=json.dumps(configs).encode('utf-8'),
                         capture_output=True, timeout=120)
    assert res.returncode == 0, res.stderr.decode()[-2000:]
    out = json.loads(res.stdout)
    assert len(out) == len(configs)
    bad = []
    for cfg, j in zip(configs, out):
        p = server.validate_config(cfg, REGISTRY, 'site')
        if (p['ok'] != j['ok'] or [[e['field'], e['message']] for e in p['errors']] != j['errors']
                or pretty(p['config']) != pretty(j['config'])):
            bad.append(pretty(cfg)[:200])
    assert not bad, '%d of %d differ, e.g. %s' % (len(bad), len(configs), bad[:3])


@pytest.mark.skipif(not _node(), reason='node or builder/site.js not available')
def test_renderers_match_builder_javascript():
    """config.js, the @meta block, index.html and the tinted mandala are byte-identical to site.js/og.js."""
    with open(CASES_PATH, encoding='utf-8') as f:
        cfgs = [server.validate_config(c['config'], REGISTRY)['config'] for c in json.load(f) if c['valid']]
    cfgs[0]['texts']['quote'] = 'a < b > c & d \u2028 e \u2029 </script><!-- "q" \'s\' \ud800 lone'
    infos = [{'title': 'A & B <x> — Wedding Invitation', 'description': 'd"e\'s', 'themeColor': '#14214A',
              'ogImage': 'https://x.example/c/a-b-12345678/og.jpg', 'url': 'https://x.example/c/a-b-12345678/',
              'preload': 'photos/p4-800.jpg'},
             {'title': 'Only', 'themeColor': 'bad'}, {'title': '', 'themeColor': '#4E1016'}]
    with open(os.path.join(ROOT, 'engine', 'card.html'), encoding='utf-8') as f:
        card_html = f.read()
    with open(os.path.join(ROOT, 'engine', 'ornaments', 'mandala-ink.svg'), encoding='utf-8') as f:
        svg = f.read()
    inks = ['#1F6A4C', '#b04a6c', 'nope']
    js = ("import { pathToFileURL } from 'node:url'; import fs from 'node:fs';"
          "const site = await import(pathToFileURL(process.argv[1] + '/builder/site.js').href);"
          "const og = await import(pathToFileURL(process.argv[1] + '/builder/og.js').href);"
          "const i = JSON.parse(fs.readFileSync(0, 'utf8'));"
          "process.stdout.write(JSON.stringify({ configJs: i.cfgs.map((c) => site.renderConfigJs(c)),"
          " meta: i.infos.map((x) => site.renderMetaBlock(x)), index: site.renderIndexHtml(i.html, i.infos[0]),"
          " ink: i.inks.map((c) => og.tintInk(i.svg, c)) }));")
    payload = json.dumps({'cfgs': cfgs, 'infos': infos, 'html': card_html, 'svg': svg, 'inks': inks})
    res = subprocess.run([_node(), '--input-type=module', '-e', js, ROOT],
                         input=payload.encode('utf-8', 'surrogatepass'), capture_output=True, timeout=60)
    assert res.returncode == 0, res.stderr.decode()[-2000:]
    out = json.loads(res.stdout)
    for c, j in zip(cfgs, out['configJs']):
        assert server.render_config_js(c) == j
    for i, j in zip(infos, out['meta']):
        assert server.render_meta_block(title=i.get('title'), description=i.get('description'), theme=i.get('themeColor'),
                                        og_image=i.get('ogImage'), url=i.get('url'), preload=i.get('preload')) == j
    i0 = infos[0]
    block = server.render_meta_block(title=i0['title'], description=i0['description'], theme=i0['themeColor'],
                                     og_image=i0['ogImage'], url=i0['url'], preload=i0['preload'])
    assert server.META_BLOCK.sub(lambda m: block, card_html, count=1) == out['index']
    for c, j in zip(inks, out['ink']):
        assert server.tint_ink(svg, c) == j


def test_sniff_table():
    assert server.sniff_audio(MP3) == 'mp3' and server.sniff_audio(ID3_MP3) == 'mp3'
    assert server.sniff_audio(AAC) == 'aac' and server.sniff_audio(M4A) == 'm4a'
    assert server.sniff_audio(OGG) == 'ogg' and server.sniff_audio(WAV) == 'wav'
    assert server.sniff_audio(b'OggS' + bytes(22) + b'\x01\x13OpusHead' + bytes(11)) == 'opus'   # in the first page
    assert server.sniff_audio(b'OggS' + bytes(30) + b'OpusHead') == 'ogg'                       # after an empty page
    assert server.sniff_audio(b'\x1a\x45\xdf\xa3' + bytes(8)) == 'webm'
    assert server.sniff_audio(b'\xff\xf9' + bytes(8)) == 'aac'           # MPEG-2 ADTS
    assert server.sniff_audio(b'\xff\xe0' + bytes(8)) is None             # layer bits 00 but not ADTS sync
    assert server.sniff_audio(b'abc') is None and server.sniff_audio(JPEG) is None
    assert server.is_jpeg(JPEG) and not server.is_jpeg(PNG) and not server.is_jpeg(b'\xff\xd8\xff')


# =====================================================================
#  Health, settings, data folder
# =====================================================================

def test_health(make):
    h = Api(make()).req('GET', '/api/health', wcm=False)
    assert h.status_code == 200
    assert h.get_json() == {'ok': True, 'publish': True, 'needsCode': False, 'version': 1,
                            'maxFileMb': {'photo': 4, 'music': 15}, 'expireDays': 120}
    h = Api(make(data='b', PUBLISH_CODE='sharma-2026', EXPIRE_DAYS_AFTER_WEDDING=30)).req('GET', '/api/health')
    assert h.get_json()['needsCode'] is True and h.get_json()['expireDays'] == 30


def test_production_needs_public_base_url(make):
    a = Api(make(PUBLIC_BASE_URL=None))                       # imported (gunicorn), no PUBLIC_BASE_URL
    assert a.req('GET', '/api/health').get_json() == {
        'ok': True, 'publish': False, 'reason': 'PUBLIC_BASE_URL not set', 'needsCode': False, 'version': 1,
        'maxFileMb': {'photo': 4, 'music': 15}, 'expireDays': 120}
    r = a.create(new_key())
    assert r.status_code == 503 and r.get_json()['code'] == 'server'
    d = Api(make(data='dev', dev=True, PUBLIC_BASE_URL=None))   # python app.py may use the request's host
    assert d.req('GET', '/api/health').get_json()['publish'] is True
    r = d.create(new_key())
    assert r.status_code == 201 and r.get_json()['url'].startswith('http://localhost/c/')


def test_data_dir_refused_inside_card_maker(tmp_path, monkeypatch):
    for bad in (ROOT, os.path.join(ROOT, 'data'), os.path.join(HERE, 'data')):
        with pytest.raises(server.ConfigError):
            server.create_app({'CARD_DATA_DIR': bad, 'PUBLIC_BASE_URL': 'http://localhost'}, quiet=True)
        assert not os.path.exists(os.path.join(ROOT, 'data')) and not os.path.exists(os.path.join(HERE, 'data'))
    link = tmp_path / 'link'
    link.symlink_to(ROOT)
    with pytest.raises(server.ConfigError):
        server.create_app({'CARD_DATA_DIR': str(link / 'data')}, quiet=True)
    monkeypatch.chdir(HERE)
    with pytest.raises(server.ConfigError):
        server.create_app({'CARD_DATA_DIR': 'data'}, quiet=True)
    with pytest.raises(server.ConfigError):                 # XDG_DATA_HOME pointing inside card-maker
        server.create_app({'XDG_DATA_HOME': os.path.join(ROOT, 'x')}, quiet=True)
    assert not os.path.exists(os.path.join(ROOT, 'x'))


def test_data_dir_defaults_and_secret(tmp_path):
    assert server.default_data_dir({'XDG_DATA_HOME': '/srv/xdg'}) == '/srv/xdg/wedding-card-maker'
    assert server.default_data_dir({}).endswith(os.path.join('.local', 'share', 'wedding-card-maker'))
    a = server.create_app({'XDG_DATA_HOME': str(tmp_path / 'xdg')}, quiet=True)
    data = tmp_path / 'xdg' / 'wedding-card-maker'
    assert a.extensions['wcm']['settings'].data_dir == str(data)
    assert (data / 'wcm.sqlite3').is_file() and (data / 'cards').is_dir()
    assert (os.stat(data / 'server-secret').st_mode & 0o777) == 0o600
    secret = (data / 'server-secret').read_bytes()
    b = server.create_app({'XDG_DATA_HOME': str(tmp_path / 'xdg')}, quiet=True)   # generated once, then reused
    assert b.extensions['wcm']['store'].secret == secret
    c = server.create_app({'CARD_DATA_DIR': str(tmp_path / 'other'), 'SERVER_SECRET': 'from-the-environment-123'}, quiet=True)
    assert not (tmp_path / 'other' / 'server-secret').exists()
    assert c.extensions['wcm']['store'].secret == b'from-the-environment-123'
    with sqlite3.connect(str(data / 'wcm.sqlite3')) as db:
        assert db.execute('PRAGMA journal_mode').fetchone()[0] == 'wal'
        cols = [r[1] for r in db.execute('PRAGMA table_info(cards)')]
    for col in ('slug', 'key_hash', 'created', 'updated', 'committed', 'rev', 'bytes', 'wedding_date', 'expires',
                'disabled', 'ip_hmac', 'first', 'second'):
        assert col in cols
    for st in (a, b, c):
        st.extensions['wcm']['store'].close()


@pytest.mark.parametrize('env', [
    {'PUBLIC_BASE_URL': 'https://cards.example.com/wedding'}, {'PUBLIC_BASE_URL': 'ftp://cards.example.com'},
    {'PUBLIC_BASE_URL': 'https://cards.example.com:99999'}, {'PUBLIC_BASE_URL': 'https://user@cards.example.com'},
    {'CARD_BASE_URL': 'https://c.example.com/?x=1'}, {'TRUST_PROXY_HOPS': '-1'}, {'PUBLISH_PER_HOUR': 'ten'},
    {'MAX_CARD_MB': '0'}, {'MAX_DATA_MB': 'lots'}, {'EXPIRE_DAYS_AFTER_WEDDING': '0'},
])
def test_bad_settings_are_refused(tmp_path, env):
    with pytest.raises(server.ConfigError):
        server.create_app(dict({'CARD_DATA_DIR': str(tmp_path / 'd')}, **env), quiet=True)


def test_importing_creates_no_app():
    assert 'app' not in vars(server)                         # gunicorn's app:app is created on first access
    with pytest.raises(AttributeError):
        getattr(server, 'no_such_name')


# =====================================================================
#  Create, idempotency, CSRF, publish code
# =====================================================================

def test_create_and_safe_retry_after_lost_response(api):
    key = new_key()
    r1 = api.create(key)
    assert r1.status_code == 201
    body = r1.get_json()
    slug = body['slug']
    assert body == {'slug': slug, 'url': 'http://localhost/c/' + slug + '/',
                    'sendUrl': 'http://localhost/c/' + slug + '/send.html'}
    # the response was "lost": the phone retries with the same key
    r2 = api.create(key, first='Someone', second='Else')
    assert r2.status_code == 200 and r2.get_json() == body
    assert api.store.db().execute('SELECT COUNT(*) FROM cards').fetchone()[0] == 1
    r3 = api.create(new_key())
    assert r3.status_code == 201 and r3.get_json()['slug'] != slug
    g = api.get(slug, key).get_json()
    assert g['committed'] is False and g['rev'] == 0 and g['state'] is None and g['stored'] == []
    # the key is stored only as its sha256
    row = api.store.get_card(slug)
    assert row['key_hash'] == server.hash_key(key) and key not in json.dumps(dict(row))
    folder = card_folder(api, slug)
    for sub in ('', 'media', 'media/photos', 'media/music'):
        assert (os.stat(os.path.join(folder, sub)).st_mode & 0o777) == 0o700, sub


def test_slug_shapes(api):
    def slug_for(first, second):
        return api.create(new_key(), first=first, second=second).get_json()['slug']

    s = slug_for('Aditi', 'Vikas')
    assert s.startswith('aditi-vikas-') and len(s) == len('aditi-vikas-') + 8
    assert all(ch in server.SLUG_ALPHABET for ch in s[-8:])
    assert slug_for('अदिति', 'विकास').startswith('card-')
    assert slug_for('José María', 'Ünal').startswith('jose-maria-unal-')
    assert slug_for('अदिति', 'Vikas').startswith('vikas-')
    long = slug_for('Aditi Sharma Verma Kapoor', 'Vikas')
    assert long.startswith('aditi-sharma-verma-k-vikas-') and server.SLUG_RE.fullmatch(long)
    assert slug_for('---', '') .startswith('card-')
    for s in (s, long):
        assert server.SLUG_RE.fullmatch(s) and len(s) <= 64


def test_create_needs_well_formed_key_and_json(api):
    assert api.create(None).status_code == 400
    assert api.create('x' * 42).status_code == 400
    assert api.create('x' * 43 + '=').status_code == 400
    r = api.req('POST', '/api/cards', key=new_key(), data=b'{not json', content_type='application/json')
    assert r.status_code == 400 and r.get_json()['code'] == 'invalid'
    for text in (b'{"first": NaN}', b'{"first": Infinity}', b'{"first": 1e999}', b'[1, 2]', b'"x"'):
        r = api.req('POST', '/api/cards', key=new_key(), data=text, content_type='application/json')
        assert r.status_code == 400, text
    r = api.req('POST', '/api/cards', key=new_key(), data=b'[' * 200000, content_type='application/json')
    assert r.status_code == 400
    r = api.req('POST', '/api/cards', key=new_key(), data=b' ' * (400 * 1024 + 1), content_type='application/json')
    assert r.status_code == 413 and r.get_json()['code'] == 'too_large'


def test_mutations_need_x_wcm_and_same_origin(api):
    key = new_key()
    r = api.req('POST', '/api/cards', key=key, json_body={'first': 'A', 'second': 'B'}, wcm=False)
    assert r.status_code == 403
    for site in ('cross-site', 'same-site'):
        r = api.req('POST', '/api/cards', key=key, json_body={'first': 'A'}, headers={'Sec-Fetch-Site': site})
        assert r.status_code == 403
    for site in ('same-origin', 'none'):
        r = api.req('POST', '/api/cards', key=new_key(), json_body={'first': 'A'}, headers={'Sec-Fetch-Site': site})
        assert r.status_code == 201
    slug, key = api.publish()
    assert api.req('DELETE', '/api/cards/' + slug, key=key, wcm=False).status_code == 403
    assert api.req('PUT', '/api/cards/' + slug + '/files/og.jpg', key=key, data=JPEG, wcm=False).status_code == 403
    assert api.req('POST', '/api/cards/' + slug + '/key', key=key, json_body={'newKey': new_key()}, wcm=False).status_code == 403
    assert api.req('PUT', '/api/cards/' + slug, key=key, json_body={}, headers={'Sec-Fetch-Site': 'cross-site'}).status_code == 403
    # the API never sends CORS headers, also not to a preflight
    for r in (api.req('GET', '/api/health', headers={'Origin': 'https://evil.example'}),
              api.req('OPTIONS', '/api/cards', headers={'Origin': 'https://evil.example',
                                                        'Access-Control-Request-Method': 'POST'})):
        assert not [h for h in r.headers.keys() if h.lower().startswith('access-control-')]


def test_publish_code(make):
    a = Api(make(PUBLISH_CODE='sharma-2026', BAD_KEYS_PER_HOUR=3))
    r = a.create(new_key())
    assert r.status_code == 403 and r.get_json()['code'] == 'code_required'
    r = a.create(new_key(), headers={'X-Publish-Code': 'wrong'})
    assert r.status_code == 403 and r.get_json()['code'] == 'code_wrong'
    r = a.create(new_key(), headers={'X-Publish-Code': ' sharma-2026 '})
    assert r.status_code == 201
    # wrong codes count as bad attempts: after 3 the IP waits
    a.create(new_key(), headers={'X-Publish-Code': 'wrong2'})
    a.create(new_key(), headers={'X-Publish-Code': 'wrong3'})
    r = a.create(new_key(), headers={'X-Publish-Code': 'sharma-2026'})
    assert r.status_code == 429 and r.get_json()['code'] == 'rate_limited'
    assert a.create(new_key(), headers={'X-Publish-Code': 'sharma-2026'}, ip='198.51.100.20').status_code == 201


# =====================================================================
#  Files
# =====================================================================

def test_file_uploads_accepted_and_refused(api):
    key = new_key()
    slug = api.create(key).get_json()['slug']
    ok = [('photos/p4-800.jpg', JPEG), ('photos/p4-1600.jpg', JPEG), ('photos/p0012-800.jpg', JPEG), ('og.jpg', JPEG),
          ('music/m9.mp3', MP3), ('music/m10.mp3', ID3_MP3), ('music/m11.aac', AAC), ('music/m12.m4a', M4A)]
    for name, data in ok:
        api.upload(slug, key, name, data)                    # 200 {sha256, size}
    wrong_type = [('photos/p5-800.jpg', PNG), ('og.jpg', MP3), ('music/m13.mp3', OGG), ('music/m13.mp3', WAV),
                  ('music/m13.m4a', MP3), ('music/m13.aac', MP3), ('music/m13.mp3', M4A), ('music/m13.mp3', b'ID')]
    for name, data in wrong_type:
        r = api.put_file(slug, key, name, data)
        assert r.status_code == 400 and r.get_json()['code'] == 'invalid', name
    bad_names = ['photos/p4-801.jpg', 'photos/x.jpg', 'photos/p12345-800.jpg', 'PHOTOS/p4-800.jpg', 'music/m1.ogg',
                 'music/m1.MP3', 'og.png', 'og.jpeg', 'config.json', 'state.json', 'photos/p4-800.jpg/x', 'photos//p4-800.jpg',
                 'index.html', 'media/og.jpg', 'photos/p4-800.JPG']
    for name in bad_names:
        r = api.put_file(slug, key, name, JPEG)
        assert r.status_code == 400 and r.get_json()['code'] == 'invalid', name
    stored = api.get(slug, key).get_json()['stored']
    assert stored == sorted(['photos/p4-800.jpg', 'photos/p4-1600.jpg', 'photos/p0012-800.jpg', 'og.jpg', 'music/m9.mp3',
                             'music/m10.mp3', 'music/m11.aac', 'music/m12.m4a'])
    # overwriting is idempotent (before the first commit og.jpg is stored at once, like the other files)
    api.upload(slug, key, 'og.jpg', JPEG + b'x')
    assert api.get(slug, key).get_json()['stored'].count('og.jpg') == 1
    with open(os.path.join(api.store.media_dir(slug), 'og.jpg'), 'rb') as f:
        assert f.read() == JPEG + b'x'
    assert api.store.get_card(slug)['bytes'] == sum(
        os.path.getsize(os.path.join(dp, f)) for dp, _, fs in os.walk(card_folder(api, slug)) for f in fs if f != '.lock')
    assert not [f for _, _, fs in os.walk(card_folder(api, slug)) for f in fs if f.startswith('.tmp-')]


class Exploding(io.RawIOBase):
    def readable(self):
        return True

    def readinto(self, b):
        raise AssertionError('the request body was read')


def _put_declared(app, slug, key, name, length, ip='203.0.113.7'):
    """A PUT that declares `length` bytes but whose body raises if anybody reads it."""
    b = EnvironBuilder(path='/api/cards/%s/files/%s' % (slug, name), method='PUT',
                       headers={'X-WCM': '1', 'X-Edit-Key': key}, environ_base={'REMOTE_ADDR': ip})
    env = b.get_environ()
    b.close()
    env['wsgi.input'] = Exploding()
    env['CONTENT_LENGTH'] = str(length)
    env['CONTENT_TYPE'] = 'application/octet-stream'
    app_iter, status, headers = run_wsgi_app(app, env, buffered=True)
    body = b''.join(app_iter)
    return int(status.split()[0]), json.loads(body) if body else None


def test_size_caps_checked_from_content_length_before_reading(api):
    key = new_key()
    slug = api.create(key).get_json()['slug']
    for name, cap in (('photos/p4-800.jpg', int(1.5 * MB)), ('photos/p4-1600.jpg', 4 * MB), ('og.jpg', 300 * 1024),
                      ('music/m9.mp3', 15 * MB)):
        status, body = _put_declared(api.app, slug, key, name, cap + 1)
        assert status == 413 and body['code'] == 'too_large', name
    # exactly at the cap is fine
    api.upload(slug, key, 'og.jpg', JPEG + bytes(300 * 1024 - len(JPEG)))
    r = api.put_file(slug, key, 'og.jpg', JPEG + bytes(300 * 1024 - len(JPEG) + 1))
    assert r.status_code == 413
    # no Content-Length (chunked) → 411
    b = EnvironBuilder(path='/api/cards/%s/files/og.jpg' % slug, method='PUT', data=JPEG,
                       headers={'X-WCM': '1', 'X-Edit-Key': key}, environ_base={'REMOTE_ADDR': '203.0.113.7'})
    env = b.get_environ()
    b.close()
    del env['CONTENT_LENGTH']
    env['HTTP_TRANSFER_ENCODING'] = 'chunked'
    env['wsgi.input_terminated'] = True
    _it, status, _h = run_wsgi_app(api.app, env, buffered=True)
    assert status.startswith('411')


def test_card_and_service_quotas(make):
    a = Api(make(MAX_CARD_MB=0.01))                               # 10 KB per card
    key = new_key()
    slug = a.create(key).get_json()['slug']
    a.upload(slug, key, 'photos/p1-800.jpg', JPEG + bytes(6000))
    status, body = _put_declared(a.app, slug, key, 'photos/p2-800.jpg', 6000)      # refused before reading
    assert status == 413 and body['code'] == 'too_large'
    # overwriting counts the replaced file out
    a.upload(slug, key, 'photos/p1-800.jpg', JPEG + bytes(9000))
    b = Api(make(data='b', MAX_DATA_MB=0.01))                    # 10 KB for the whole service
    k1, k2 = new_key(), new_key()
    s1 = b.create(k1).get_json()['slug']
    b.upload(s1, k1, 'photos/p1-800.jpg', JPEG + bytes(8000))
    s2 = b.create(k2).get_json()['slug']
    r = b.put_file(s2, k2, 'photos/p1-800.jpg', JPEG + bytes(4000))
    assert r.status_code == 507 and r.get_json()['code'] == 'full'
    assert b.put_file(s1, k1, 'photos/p1-1600.jpg', JPEG + bytes(4000)).status_code == 507
    b.upload(s1, k1, 'photos/p1-800.jpg', JPEG + bytes(9000))                             # replaces itself
    c = Api(make(data='c', MAX_CARDS=2))
    assert c.create(new_key()).status_code == 201 and c.create(new_key()).status_code == 201
    r = c.create(new_key())
    assert r.status_code == 507 and r.get_json() == {'error': server.MSG['full'], 'code': 'full'}


def test_live_photos_cannot_be_replaced_by_another_phone(make):
    """A stale phone that made the same photo id for another photo must not change the live card."""
    clock = Clock()
    a = Api(make(clock=clock))
    stale = Api(a.app, ip='198.51.100.9')
    slug, key = a.publish(config=site_config(photo_ids=('p4',), when=clock()))
    other = JPEG + b'another photo'
    stale.upload(slug, key, 'photos/p4-800.jpg', JPEG)                                    # same bytes: a safe retry
    r = stale.put_file(slug, key, 'photos/p4-800.jpg', other)
    assert r.status_code == 409 and r.get_json()['code'] == 'changed' and r.get_json()['rev'] == 1
    r = stale.put_file(slug, key, 'music/m9.mp3', ID3_MP3)
    assert r.status_code == 409
    # no header lets an upload change a live file (an earlier version had "X-WCM-Force: 1" for that)
    for value in ('1', 'true', '0', ''):
        r = stale.put_file(slug, key, 'photos/p4-800.jpg', other, headers={'X-WCM-Force': value})
        assert r.status_code == 409 and r.get_json()['code'] == 'changed', value
    assert a.client.get('/c/' + slug + '/photos/p4-800.jpg').get_data() == JPEG
    assert a.client.get('/c/' + slug + '/music/m9.mp3').get_data() == MP3
    # files the live card does not use can be replaced; a new og.jpg waits for its commit
    stale.upload(slug, key, 'photos/p5-800.jpg', JPEG)
    stale.upload(slug, key, 'photos/p5-800.jpg', other)
    stale.upload(slug, key, 'og.jpg', other)
    assert a.client.get('/c/' + slug + '/og.jpg').get_data() == JPEG
    # once a commit stops using p4, its id is free again on the server
    cfg = site_config(photo_ids=('p5',), when=clock())
    stale.upload(slug, key, 'photos/p5-1600.jpg', JPEG)
    assert a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 1}).status_code == 200
    stale.upload(slug, key, 'photos/p4-800.jpg', other)


def _waiting(api, slug):
    """The og.jpg uploads of a card that wait for their commit (media/pending/)."""
    try:
        return sorted(os.listdir(api.store.pending_dir(slug)))
    except FileNotFoundError:
        return []


def test_og_jpg_waits_for_the_commit_that_names_it(make):
    """The link-preview picture of a published card only changes together with the version it belongs to:
    another phone's upload (a save that then fails, a "Replace it with mine" that is interrupted) never
    shows on the live card."""
    clock = Clock()
    a = Api(make(clock=clock))
    other = Api(a.app, ip='198.51.100.9')
    cfg = site_config(photo_ids=('p4',), when=clock())
    slug, key = a.publish(config=cfg)                              # og.jpg = JPEG, live
    page = lambda: a.client.get('/c/' + slug + '/').get_data(as_text=True)
    og_url = 'http://localhost/c/' + slug + '/og.jpg'
    blue, red, green = JPEG + b'blue', JPEG + b'red', JPEG + b'green'
    sha_blue = other.upload(slug, key, 'og.jpg', blue)
    assert a.client.get('/c/' + slug + '/og.jpg').get_data() == JPEG and og_url in page()
    assert other.get(slug, key).get_json()['stored'].count('og.jpg') == 1
    assert _waiting(a, slug) == ['og-' + sha_blue + '.jpg']
    # the same bytes as the live picture: nothing waits
    other.upload(slug, key, 'og.jpg', JPEG)
    assert _waiting(a, slug) == ['og-' + sha_blue + '.jpg']
    # a commit that fails (stale baseRev) changes nothing
    r = other.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 0, 'og': True, 'files': {'og.jpg': sha_blue}})
    assert r.status_code == 409 and r.get_json()['code'] == 'changed'
    assert a.client.get('/c/' + slug + '/og.jpg').get_data() == JPEG
    # a commit without the hash keeps the live picture and forgets what waited
    r = a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 1, 'og': True})
    assert r.status_code == 200 and a.client.get('/c/' + slug + '/og.jpg').get_data() == JPEG and _waiting(a, slug) == []
    # two phones' pictures wait; the commit that names one makes it live and drops the other
    sha_red = a.upload(slug, key, 'og.jpg', red)
    sha_green = other.upload(slug, key, 'og.jpg', green)
    assert len(_waiting(a, slug)) == 2
    r = a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 2, 'og': True, 'files': {'og.jpg': sha_red}})
    assert r.status_code == 200 and a.client.get('/c/' + slug + '/og.jpg').get_data() == red and _waiting(a, slug) == []
    # the other phone's picture is gone: its commit asks for it again
    r = other.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 3, 'og': True, 'files': {'og.jpg': sha_green}})
    assert r.status_code == 409 and r.get_json() == {'error': server.MSG['missing'], 'code': 'missing', 'missing': ['og.jpg']}
    # naming the live picture's hash is fine (nothing to upload)
    r = a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 3, 'og': True, 'files': {'og.jpg': sha_red}})
    assert r.status_code == 200 and a.client.get('/c/' + slug + '/og.jpg').get_data() == red
    # at most PENDING_OG_KEEP pictures wait per card (the newest)
    shas = []
    past = time.time() - 3600                      # distinct file times, all older than the next upload
    for i in range(server.PENDING_OG_KEEP + 3):
        shas.append(a.upload(slug, key, 'og.jpg', JPEG + b'try %d' % i))
        os.utime(a.store.pending_og_path(slug, shas[-1]), (past + i, past + i))
    assert _waiting(a, slug) == sorted('og-' + s + '.jpg' for s in shas[-server.PENDING_OG_KEEP:])
    assert a.store.get_card(slug)['bytes'] == a.store.recompute_bytes(slug)
    # og:false removes the picture and everything that waits
    r = a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 4, 'og': False})
    assert r.status_code == 200 and a.client.get('/c/' + slug + '/og.jpg').status_code == 404 and _waiting(a, slug) == []
    assert og_url not in page() and 'og.jpg' not in a.get(slug, key).get_json()['stored']


def test_commit_checks_the_bytes_named_in_files(make):
    """Photo ids are counted per phone: another phone may have stored its own picture under a name this
    phone also uploaded (its save then failed). The commit names the hashes of what this phone sent, so
    a file with other bytes is reported missing (and uploaded again) instead of going live."""
    clock = Clock()
    p = Api(make(clock=clock))
    q = Api(p.app, ip='198.51.100.9')
    slug, key = p.publish(config=site_config(photo_ids=('p4',), when=clock()))
    cfg = site_config(photo_ids=('p4', 'p5'), when=clock())
    mine = {'photos/p5-800.jpg': JPEG + b'P 800', 'photos/p5-1600.jpg': JPEG + b'P 1600'}
    files = {n: p.upload(slug, key, n, b) for n, b in mine.items()}
    for n in mine:                                                # Q's unfinished save overwrites them
        q.upload(slug, key, n, JPEG + b'Q ' + n.encode())
    r = p.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 1, 'og': True, 'files': files})
    assert r.status_code == 409 and r.get_json()['missing'] == ['photos/p5-800.jpg', 'photos/p5-1600.jpg']
    assert p.client.get('/c/' + slug + '/photos/p5-800.jpg').status_code == 404       # nothing went live
    p.upload(slug, key, 'photos/p5-800.jpg', mine['photos/p5-800.jpg'])
    r = p.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 1, 'og': True, 'files': files})
    assert r.status_code == 409 and r.get_json()['missing'] == ['photos/p5-1600.jpg']
    p.upload(slug, key, 'photos/p5-1600.jpg', mine['photos/p5-1600.jpg'])
    r = p.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 1, 'og': True, 'files': files})
    assert r.status_code == 200 and r.get_json()['rev'] == 2
    for n, b in mine.items():
        assert p.client.get('/c/' + slug + '/' + n).get_data() == b
    # a named file that is not stored is missing; names the config does not use are ignored
    files2 = dict(files, **{'photos/p6-800.jpg': '0' * 64, 'photos/p9-800.jpg': 'f' * 64})
    cfg2 = site_config(photo_ids=('p4', 'p5', 'p6'), when=clock())
    r = p.commit(slug, key, {'config': cfg2, 'state': {}, 'baseRev': 2, 'og': True, 'files': files2})
    assert r.status_code == 409 and r.get_json()['missing'] == ['photos/p6-800.jpg', 'photos/p6-1600.jpg']
    # `files` must be {upload name: 64 lower-case hex}
    bad = [[], 'x', {'photos/p5-800.jpg': 'F' * 64}, {'photos/p5-800.jpg': 'a' * 63}, {'config.json': 'a' * 64},
           {'photos/p5-800.jpg': None}, {'photos/p%d-800.jpg' % i: 'a' * 64 for i in range(server.COMMIT_FILES_MAX + 1)}]
    for value in bad:
        r = p.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 2, 'files': value})
        assert r.status_code == 400 and r.get_json()['code'] == 'invalid', str(value)[:60]
    r = p.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 2, 'files': None})
    assert r.status_code == 200 and r.get_json()['rev'] == 3


def test_files_per_card_limit(api, monkeypatch):
    monkeypatch.setattr(server, 'MAX_FILES_PER_CARD', 3)
    key = new_key()
    slug = api.create(key).get_json()['slug']
    for name in ('photos/p1-800.jpg', 'photos/p1-1600.jpg', 'og.jpg'):
        api.upload(slug, key, name, JPEG)
    assert api.put_file(slug, key, 'photos/p2-800.jpg', JPEG).status_code == 413
    api.upload(slug, key, 'og.jpg', JPEG)                                       # an overwrite is not a new file


# =====================================================================
#  Commit
# =====================================================================

def test_commit_flow_consent_missing_changed_force(make):
    clock = Clock()
    phone1 = Api(make(clock=clock))
    phone2 = Api(phone1.app, ip='198.51.100.9')
    key = new_key()
    slug = phone1.create(key).get_json()['slug']
    config = site_config(when=clock())
    state = {'app': 'wedding-card-maker', 'bride': {'name': 'Aditi'}, 'note': 'स्नेह'}
    body = {'config': config, 'state': state, 'baseRev': 0, 'og': True}
    # first commit: consent needed (checked before anything else is looked at)
    r = phone1.commit(slug, key, body)
    assert r.status_code == 400 and r.get_json()['code'] == 'consent'
    body['consent'] = True
    # nothing uploaded yet: every referenced file is missing, in config order
    r = phone1.commit(slug, key, body)
    assert r.status_code == 409 and r.get_json()['code'] == 'missing'
    assert r.get_json()['missing'] == ['photos/p4-800.jpg', 'photos/p4-1600.jpg', 'photos/p5-800.jpg', 'photos/p5-1600.jpg',
                                       'photos/p6-800.jpg', 'photos/p6-1600.jpg', 'music/m9.mp3', 'og.jpg']
    phone1.upload_all(slug, key, config)
    phone1.upload(slug, key, 'photos/p6-1600.jpg', JPEG)
    r = phone1.commit(slug, key, body)
    assert r.status_code == 200
    out = r.get_json()
    exp = server.expiry_for(config['date'], 120)
    assert out == {'slug': slug, 'url': 'http://localhost/c/' + slug + '/', 'sendUrl': 'http://localhost/c/' + slug + '/send.html',
                   'rev': 1, 'updatedAt': server.iso(clock()), 'expiresAt': server.iso(exp)}
    g = phone1.get(slug, key).get_json()
    assert g['committed'] is True and g['rev'] == 1 and g['state'] == state and g['expiresAt'] == server.iso(exp)
    # later commits need no consent but the right baseRev
    clock.advance(60)
    r = phone1.commit(slug, key, dict(body, consent=False, baseRev=1))
    assert r.status_code == 200 and r.get_json()['rev'] == 2
    # the other phone still thinks rev 1
    r = phone2.commit(slug, key, dict(body, consent=False, baseRev=1))
    assert r.status_code == 409 and r.get_json()['code'] == 'changed'
    assert r.get_json()['rev'] == 2 and r.get_json()['updatedAt'] == server.iso(clock())
    r = phone2.commit(slug, key, dict(body, consent=False, baseRev=None))
    assert r.status_code == 409 and r.get_json()['code'] == 'changed'
    r = phone2.commit(slug, key, dict(body, consent=False, baseRev=1, force=True))
    assert r.status_code == 200 and r.get_json()['rev'] == 3
    for bad in ('1', -1, True, 1.5):
        assert phone2.commit(slug, key, dict(body, baseRev=bad)).status_code == 400
    assert not [f for _, _, fs in os.walk(card_folder(phone1, slug)) for f in fs if f.startswith('.tmp-')]


def test_commit_validation_errors_name_the_field(api):
    key = new_key()
    slug = api.create(key).get_json()['slug']
    cfg = site_config(when=api.clock())
    cases = [
        (dict(cfg, template='no-such-design'), 'template', 'Please choose a design.'),
        (dict(cfg, couple={'first': {'name': ''}, 'second': {'name': 'B'}}), 'couple.first.name',
         'Please type the first name on the card.'),
        (dict(cfg, whatsappMessage='no link here'), 'whatsappMessage',
         'The WhatsApp message must contain {link} — that is where the invitation link goes.'),
        (dict(cfg, music='https://evil.example/song.mp3'), 'music', 'The song could not be read — please add it again.'),
        (dict(cfg, events=[{'name': 'x', 'mapUrl': 'javascript:alert(1)'}]), 'events.0.mapUrl', None),
        (None, '', 'The card details are missing or could not be read.'),
    ]
    for config, field, message in cases:
        r = api.commit(slug, key, {'config': config, 'state': {}, 'baseRev': 0, 'consent': True})
        j = r.get_json()
        assert r.status_code == 400 and j['code'] == 'invalid' and j['field'] == field, (field, j)
        assert j['error'] == (message or j['error'])
    r = api.req('PUT', '/api/cards/' + slug, key=key, data=b'{"config": {"musicStart": NaN}}', content_type='application/json')
    assert r.status_code == 400
    r = api.commit(slug, key, {'config': cfg, 'state': 'not an object', 'baseRev': 0, 'consent': True})
    assert r.status_code == 400
    # a wedding so long ago that the card would already be expired
    old = site_config(when=api.clock() - 200 * 86400)
    r = api.commit(slug, key, {'config': old, 'state': {}, 'baseRev': 0, 'consent': True})
    assert r.status_code == 400 and r.get_json()['field'] == 'date'


def test_commit_size_limits(api):
    key = new_key()
    slug = api.create(key).get_json()['slug']
    cfg = site_config(photo_ids=(), music='', when=api.clock())
    big_state = {'blob': 'x' * (300 * 1024)}
    r = api.commit(slug, key, {'config': cfg, 'state': big_state, 'baseRev': 0, 'consent': True})
    assert r.status_code == 413 and r.get_json()['code'] == 'too_large'
    ok_state = {'blob': 'क' * 90000}                          # 270 KB of UTF-8 (counted as UTF-8, not as \\u escapes)
    r = api.commit(slug, key, {'config': cfg, 'state': ok_state, 'baseRev': 0, 'consent': True})
    assert r.status_code == 200
    assert api.get(slug, key).get_json()['state'] == ok_state
    r = api.req('PUT', '/api/cards/' + slug, key=key, data=b' ' * (400 * 1024 + 1), content_type='application/json')
    assert r.status_code == 413


def test_commit_removes_files_the_config_no_longer_uses(api):
    key = new_key()
    clock = api.clock
    slug = api.create(key).get_json()['slug']
    cfg = site_config(photo_ids=('p4', 'p5', 'p6'), when=clock())
    api.upload_all(slug, key, cfg)
    api.upload(slug, key, 'photos/p7-800.jpg', JPEG)                                    # never referenced
    r = api.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 0, 'consent': True})   # og flag absent: og.jpg kept
    assert r.status_code == 200
    stored = api.get(slug, key).get_json()['stored']
    assert 'photos/p7-800.jpg' not in stored and 'og.jpg' in stored and 'music/m9.mp3' in stored
    cfg2 = site_config(photo_ids=('p4',), music='', when=clock())
    r = api.commit(slug, key, {'config': cfg2, 'state': {}, 'baseRev': 1, 'og': False})
    assert r.status_code == 200
    assert api.get(slug, key).get_json()['stored'] == ['photos/p4-1600.jpg', 'photos/p4-800.jpg']
    r = api.commit(slug, key, {'config': cfg2, 'state': {}, 'baseRev': 2, 'og': True})
    assert r.status_code == 409 and r.get_json()['missing'] == ['og.jpg']


def test_concurrent_commits_exactly_one_wins(api):
    slug, key = api.publish()
    cfg = site_config(when=api.clock())
    barrier = threading.Barrier(4)
    results = []

    def go():
        client = Api(api.app)
        barrier.wait()
        r = client.commit(slug, key, {'config': cfg, 'state': {'t': threading.get_ident()}, 'baseRev': 1})
        results.append((r.status_code, r.get_json()))

    threads = [threading.Thread(target=go) for _ in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    codes = sorted(s for s, _ in results)
    assert codes == [200, 409, 409, 409], results
    assert all(j['code'] == 'changed' and j['rev'] == 2 for s, j in results if s == 409)
    assert api.get(slug, key).get_json()['rev'] == 2


def test_two_app_instances_share_cards_and_counters(make):
    clock = Clock()
    a = Api(make(clock=clock, PUBLISH_PER_HOUR=4))
    b = Api(make(clock=clock, PUBLISH_PER_HOUR=4))          # a second worker on the same data folder
    assert a.app is not b.app
    slug, key = a.publish()
    assert b.get(slug, key).get_json()['rev'] == 1
    assert b.client.get('/c/' + slug + '/config.js').status_code == 200
    assert a.create(new_key()).status_code == 201           # 2 cards from this IP through a
    assert b.create(new_key()).status_code == 201           # 3
    assert b.create(new_key()).status_code == 201           # 4
    r = a.create(new_key())
    assert r.status_code == 429 and int(r.headers['Retry-After']) > 0
    assert b.create(new_key()).status_code == 429


# =====================================================================
#  Published site
# =====================================================================

def test_published_site(make):
    a = Api(make(ADMIN_CONTACT='help@example.com'))
    cfg = site_config(when=a.clock(), template='midnight', petals=[['#000000', '#000000']],
                      texts={'quote': 'a < b & </script> \u2028 done'})
    slug, key = a.publish(config=cfg)
    c = a.client
    base = '/c/' + slug + '/'
    reg = REGISTRY.entry('midnight')

    r = c.get(base)
    assert r.status_code == 200 and r.mimetype == 'text/html'
    html = r.get_data(as_text=True)
    with open(os.path.join(ROOT, 'engine', 'card.html'), encoding='utf-8') as f:
        engine_html = f.read()
    assert html.count('<!-- @meta -->') == 1 and html.count('<!-- /@meta -->') == 1 and '@meta  (' not in html
    url = 'http://localhost' + base
    block = server.render_meta_block(title='Aditi & Vikas — Wedding Invitation', description=server.DESCRIPTION,
                                     theme=reg['themeColor'], og_image=url + 'og.jpg', url=url, preload='photos/p4-800.jpg')
    assert block in html and '<meta property="og:image" content="' + url + 'og.jpg" />' in html
    assert '<meta name="theme-color" content="#14214A" />' in html
    assert html.replace(block, '') == server.META_BLOCK.sub('', engine_html, count=1)      # the rest is the engine page
    assert 'http-equiv="Content-Security-Policy"' in html
    assert c.get(base + 'index.html').get_data() == r.get_data()

    js = c.get(base + 'config.js')
    assert js.mimetype == 'text/javascript' and js.headers['Cache-Control'] == 'no-cache'
    text = js.get_data(as_text=True)
    assert text.startswith('window.WEDDING = {') and text.endswith('};\n')
    assert '<' not in text and '>' not in text and '&' not in text and '\u2028' not in text
    assert '\\u003c/script\\u003e' in text and '\\u2028' in text
    cfg_back = json.loads(text[len('window.WEDDING = '):-2])
    assert cfg_back['petals'] == server.petal_pairs(reg['petals'])           # the registry's, not the client's
    assert cfg_back['texts']['quote'] == 'a < b & </script> \u2028 done' and cfg_back['template'] == 'midnight'

    with open(os.path.join(ROOT, 'templates', 'midnight.css'), 'rb') as f:
        assert c.get(base + 'template.css').get_data() == f.read()
    ink = c.get(base + 'ornaments/mandala-ink.svg').get_data(as_text=True)
    assert '#8A2A24' not in ink.upper() and ink.count(reg['ink']) == 153
    for name in ('send.html', 'card.css', 'card.js', 'send.css', 'send.js', 'ornaments/mandala.svg'):
        with open(os.path.join(ROOT, 'engine', *name.split('/')), 'rb') as f:
            assert c.get(base + name).get_data() == f.read(), name
    assert c.get(base + 'photos/p4-800.jpg').get_data() == JPEG
    assert c.get(base + 'photos/p6-1600.jpg').status_code == 200
    assert c.get(base + 'og.jpg').get_data() == JPEG
    assert c.get(base + 'music/m9.mp3').get_data() == MP3
    # only what the config names
    a.upload(slug, key, 'photos/p8-800.jpg', JPEG)                                    # stored but not committed
    for f in ('photos/p8-800.jpg', 'photos/p1-800.jpg', 'music/m8.mp3', 'music/m9.m4a', 'config.json', 'state.json',
              'media/og.jpg', 'og.png', 'README.md', 'card.html', 'template.CSS', 'ornaments/', 'ornaments/x.svg'):
        assert c.get(base + f).status_code == 404, f

    # headers (§8.6, §8.9)
    for name, cache in (('', 'no-cache'), ('config.js', 'no-cache'), ('template.css', 'no-cache'),
                        ('ornaments/mandala-ink.svg', 'no-cache'), ('og.jpg', 'no-cache'),
                        ('photos/p4-800.jpg', 'public, max-age=86400'), ('music/m9.mp3', 'public, max-age=86400')):
        h = c.get(base + name).headers
        assert h['Cache-Control'] == cache, name
        assert h['X-Robots-Tag'] == 'noindex, nofollow, noarchive, noimageindex'
        assert h['Content-Security-Policy'] == server.CARD_CSP and h['Content-Security-Policy'].endswith("frame-ancestors 'self'")
        assert h['X-Content-Type-Options'] == 'nosniff' and h['Referrer-Policy'] == 'strict-origin-when-cross-origin'
        assert (h.get('Cross-Origin-Resource-Policy') == 'same-origin') == (name in ('og.jpg', 'photos/p4-800.jpg', 'music/m9.mp3'))
    assert c.get(base + 'music/m9.mp3').mimetype == 'audio/mpeg'
    # Range (song start) and conditional requests
    r = c.get(base + 'music/m9.mp3', headers={'Range': 'bytes=417-833'})
    assert r.status_code == 206 and r.headers['Content-Range'] == 'bytes 417-833/%d' % len(MP3) and r.get_data() == MP3[417:834]
    for name in ('config.js', 'photos/p4-800.jpg', ''):
        first = c.get(base + name)
        again = c.get(base + name, headers={'If-None-Match': first.headers['ETag']})
        assert again.status_code == 304, name
    assert c.get(base + 'photos/p4-800.jpg', headers={'If-None-Match': first.headers.get('ETag', 'x')}).headers[
        'Cache-Control'] == 'public, max-age=86400'


def test_redirect_keeps_the_query_string(api):
    slug, key = api.publish()
    r = api.client.get('/c/' + slug + '?to=Sharma%20Family&x=1')
    assert r.status_code == 308 and r.headers['Location'] == '/c/' + slug + '/?to=Sharma%20Family&x=1'
    r = api.client.get('/c/' + slug)
    assert r.status_code == 308 and r.headers['Location'] == '/c/' + slug + '/'
    status, headers, _ = raw_request(api.app, 'GET', '/c/' + slug)
    env_qs = EnvironBuilder(path='/c/' + slug, query_string='to=a"b<c>\u0936').get_environ()
    app_iter, status, headers = run_wsgi_app(api.app, env_qs, buffered=True)
    loc = dict(headers)['Location']
    assert status.startswith('308') and loc.startswith('/c/' + slug + '/?to=a') and all(ch not in loc for ch in '"<> ')
    assert api.client.get('/c/' + slug + '/?to=Sharma%20Family').status_code == 200


def test_not_public_until_committed_and_uniform_404_page(api):
    key = new_key()
    slug = api.create(key).get_json()['slug']
    api.upload(slug, key, 'og.jpg', JPEG)
    pub, _ = api.publish()
    pages = [api.client.get(p) for p in ('/c/' + slug + '/', '/c/' + slug + '/og.jpg', '/c/no-such-card-23456789/',
                                         '/c/' + pub + '/nothing.js', '/c/' + pub + '/photos/p99-800.jpg')]
    assert {p.status_code for p in pages} == {404}
    assert len({p.get_data() for p in pages}) == 1
    assert 'This invitation could not be found.' in pages[0].get_data(as_text=True)
    assert all(p.headers['Content-Security-Policy'] == server.CARD_CSP for p in pages)


def test_expiry_410_and_cleanup(make):
    clock = Clock()
    a = Api(make(clock=clock, ADMIN_CONTACT='Rohan <help@example.com>'))
    slug, key = a.publish()
    folder = card_folder(a, slug)
    expires = a.store.get_card(slug)['expires']
    clock.now = expires - 1
    assert a.client.get('/c/' + slug + '/').status_code == 200
    clock.now = expires
    r = a.client.get('/c/' + slug + '/')
    assert r.status_code == 410
    page = r.get_data(as_text=True)
    assert 'This invitation is no longer available.' in page and 'Rohan &lt;help@example.com&gt;' in page
    assert a.client.get('/c/' + slug + '/photos/p4-800.jpg').status_code == 410
    g = a.get(slug, key)
    assert g.status_code == 410 and g.get_json()['code'] == 'gone'
    assert os.path.isdir(folder)
    stats = a.store.cleanup(clock())
    assert stats['expired'] == 1 and not os.path.exists(folder)
    row = a.store.get_card(slug)
    assert row is not None and row['purged'] == 1 and row['bytes'] == 0
    assert a.client.get('/c/' + slug + '/').status_code == 410
    assert a.delete(slug, key).status_code == 204          # the family can still remove what is left
    assert a.client.get('/c/' + slug + '/').status_code == 404


def test_cleanup_removes_og_uploads_whose_commit_never_came(make):
    clock = Clock()
    a = Api(make(clock=clock))
    slug, key = a.publish()
    sha = a.upload(slug, key, 'og.jpg', JPEG + b'waiting')
    path = a.store.pending_og_path(slug, sha)
    assert os.path.isfile(path)
    assert a.store.cleanup(clock())['tempFiles'] == 0 and os.path.isfile(path)        # less than a day old: kept
    old = clock() - 86400 - 1
    os.utime(path, (old, old))
    assert a.store.cleanup(clock())['tempFiles'] == 1 and not os.path.exists(path)
    assert a.client.get('/c/' + slug + '/og.jpg').get_data() == JPEG                  # the live picture stays
    assert a.store.get_card(slug)['bytes'] == a.store.recompute_bytes(slug)


def test_uncommitted_cards_removed_after_48_hours(make):
    clock = Clock()
    a = Api(make(clock=clock))
    key = new_key()
    slug = a.create(key).get_json()['slug']
    a.put_file(slug, key, 'og.jpg', JPEG)
    pub, pkey = a.publish()
    clock.advance(47 * 3600)
    assert a.store.cleanup(clock())['uncommitted'] == 0 and a.get(slug, key).status_code == 200
    clock.advance(1 * 3600 + 1)
    assert a.store.cleanup(clock())['uncommitted'] == 1
    assert a.get(slug, key).status_code == 404 and not os.path.exists(card_folder(a, slug))
    assert a.get(pub, pkey).status_code == 200


def test_cleanup_runs_from_requests_at_most_hourly(make):
    clock = Clock()
    a = Api(make(clock=clock, auto_cleanup=True))
    k1 = new_key()
    s1 = a.create(k1).get_json()['slug']                   # this request runs the first cleanup
    clock.advance(49 * 3600)
    a.req('GET', '/api/health')                            # due again → s1 (49 h old, uncommitted) goes
    assert a.store.get_card(s1) is None
    k2 = new_key()
    s2 = a.create(k2).get_json()['slug']
    clock.advance(48 * 3600 + 10)
    last = float(a.store.db().execute("SELECT v FROM meta WHERE k = 'last_cleanup'").fetchone()[0])
    a.store.db().execute("UPDATE meta SET v = ? WHERE k = 'last_cleanup'", (repr(clock() - 1800),))
    a.req('GET', '/api/health')                            # ran 30 min ago → not again
    assert a.store.get_card(s2) is not None
    clock.advance(1800)
    a.req('GET', '/api/health')
    assert a.store.get_card(s2) is None and last > 0


def test_cleanup_command_line(tmp_path):
    data = tmp_path / 'data'
    a = server.create_app({'CARD_DATA_DIR': str(data), 'PUBLIC_BASE_URL': 'http://localhost'}, quiet=True)
    a.config['WCM_AUTO_CLEANUP'] = False
    api = Api(a)
    key = new_key()
    slug = api.create(key).get_json()['slug']
    a.extensions['wcm']['store'].db().execute('UPDATE cards SET created = created - ? WHERE slug = ?', (49 * 3600, slug))
    a.extensions['wcm']['store'].close()
    env = {k: v for k, v in os.environ.items() if k not in ('PUBLIC_BASE_URL', 'CARD_BASE_URL')}
    env.update({'CARD_DATA_DIR': str(data), 'PYTHONDONTWRITEBYTECODE': '1'})
    res = subprocess.run([sys.executable, os.path.join(HERE, 'app.py'), 'cleanup'], env=env, capture_output=True,
                         text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    assert 'removed 1 unfinished card(s)' in res.stdout
    assert not os.path.exists(data / 'cards' / slug)
    res = subprocess.run([sys.executable, os.path.join(HERE, 'app.py'), 'bogus'], env=env, capture_output=True, text=True)
    assert res.returncode == 2


# =====================================================================
#  Paths: allowlist, traversal, slug converter, uniform 404
# =====================================================================

SECRET_MARKERS = (b'def create_app', b'SQLite format 3', b'import pytest', b'"app":"wedding-card-maker"',
                  b'"key_hash"', b'serve(root, port)')


def test_builder_static_allowlist(api):
    c = api.client
    for path, mime in (('/builder/state.js', 'text/javascript'), ('/builder/util.js', 'text/javascript'),
                       ('/engine/card.html', 'text/html'), ('/engine/card.css', 'text/css'),
                       ('/engine/ornaments/mandala.svg', 'image/svg+xml'), ('/templates/templates.json', 'application/json'),
                       ('/templates/royal.css', 'text/css'), ('/templates/thumbs/royal.jpg', 'image/jpeg')):
        if not os.path.isfile(os.path.join(ROOT, path.lstrip('/'))):
            continue
        r = c.get(path)
        assert r.status_code == 200 and r.mimetype == mime, path
        assert r.headers['Cache-Control'] == 'no-cache' and r.headers['X-Content-Type-Options'] == 'nosniff'
    assert c.get('/engine/card.html').headers['Content-Security-Policy'] == server.CARD_CSP
    assert c.get('/builder/state.js').headers['Content-Security-Policy'] == server.BUILDER_CSP
    for path in ('/server/app.py', '/server/test_app.py', '/tests/serve.js', '/tests/fixtures/configs/cases.json',
                 '/tools/make-thumbs.js', '/README.md', '/card-maker/engine/card.html', '/app.py', '/static/x.js',
                 '/builder/', '/engine', '/templates/', '/c/', '/c', '/api/', '/api/cards/', '/data/wcm.sqlite3',
                 '/wcm.sqlite3', '/cards/', '/engine/card.HTML.bak', '/builder/state.js.map', '/favicon.ico'):
        r = c.get(path)
        assert r.status_code == 404, path
        assert not any(m in r.get_data() for m in SECRET_MARKERS), path
    r = c.get('/robots.txt')
    assert r.status_code == 200 and r.get_data() == b'User-agent: *\nDisallow:\n' and r.mimetype == 'text/plain'


def test_builder_page_served_with_builder_policy(tmp_path, monkeypatch, make):
    a = make()
    if os.path.isfile(os.path.join(ROOT, 'index.html')):
        r = a.test_client().get('/')
        assert r.status_code == 200 and r.headers['Content-Security-Policy'] == server.BUILDER_CSP
    else:
        assert a.test_client().get('/').status_code == 404
    # with a stand-in card-maker folder (also: a symlink pointing out of an allowed folder is not followed)
    fake = tmp_path / 'cm'
    for sub in ('builder', 'engine', 'templates'):
        (fake / sub).mkdir(parents=True)
    shutil.copy(os.path.join(ROOT, 'templates', 'templates.json'), fake / 'templates' / 'templates.json')
    (fake / 'index.html').write_text('<!DOCTYPE html><title>builder</title>')
    (fake / 'builder' / 'evil.js').symlink_to(os.path.join(HERE, 'app.py'))
    (fake / 'builder' / 'ok.js').write_text('export const ok = 1;')
    monkeypatch.setattr(server, 'ROOT', str(fake))
    c = a.test_client()
    for path in ('/', '/index.html'):
        r = c.get(path)
        assert r.status_code == 200 and r.get_data() == b'<!DOCTYPE html><title>builder</title>'
        assert r.headers['Content-Security-Policy'] == server.BUILDER_CSP
        assert r.headers['X-Content-Type-Options'] == 'nosniff' and r.headers['Cache-Control'] == 'no-cache'
    assert c.get('/builder/ok.js').status_code == 200
    r = c.get('/builder/evil.js')
    assert r.status_code == 404 and b'def create_app' not in r.get_data()


def test_traversal_attempts_on_every_route_with_a_path(make):
    a = Api(make())
    slug, key = a.publish()
    data_dir = a.app.extensions['wcm']['settings'].data_dir
    rel_data = os.path.relpath(data_dir, ROOT)
    attempts = [
        '/builder/../server/app.py', '/builder/../../card-maker/server/app.py', '/engine/../server/app.py',
        '/templates/../server/test_app.py', '/engine/./card.html', '/engine//card.html', '/engine/ornaments/../card.html',
        '/builder/%2e%2e/server/app.py', '/builder/..%2fserver/app.py', '/builder/..%2Fserver%2Fapp.py',
        '/engine/..\\server\\app.py', '/engine/.\\card.html', '/builder/.hidden.js', '/engine/card.html\x00.png',
        '/templates/' + rel_data + '/wcm.sqlite3', '/engine//etc/passwd', '/engine/../../../../../../etc/passwd',
        '/c/' + slug + '/../../server/app.py', '/c/' + slug + '/photos/../../../server/app.py',
        '/c/' + slug + '/photos/p4-800.jpg/../../config.json', '/c/' + slug + '/./config.js',
        '/c/' + slug + '/config.json', '/c/' + slug + '/state.json', '/c/' + slug + '/.lock',
        '/c/' + slug + '/media/photos/p4-800.jpg', '/c/' + slug + '/photos/./p4-800.jpg',
        '/c/' + slug + '/photos/%2e%2e/%2e%2e/config.json', '/c/' + slug + '/music/../config.json',
        '/c/../server/app.py', '/c/..%2f..%2fserver/app.py', '/c/' + slug + '/..%2f..%2fwcm.sqlite3',
        '/api/cards/../../server/app.py', '/api/cards/' + slug + '/../' + slug,
    ]
    for raw in attempts:
        status, headers, body = raw_request(a.app, 'GET', raw)
        assert status in (400, 404), (raw, status)
        assert not any(m in body for m in SECRET_MARKERS), raw
    # the same through the client (percent-encoded URLs are decoded once by the server)
    for url in ('/builder/%2e%2e/server/app.py', '/engine/%2E%2E%2Fserver%2Fapp.py', '/c/' + slug + '/%2e%2e/config.json',
                '/c/' + slug + '/photos%2f..%2f..%2fconfig.json', '/templates/%2e%2e/%2e%2e/etc/passwd'):
        r = a.client.get(url)
        assert r.status_code == 404 and not any(m in r.get_data() for m in SECRET_MARKERS), url
    # uploads: names with traversal are refused and nothing is written outside the card folder
    before = sorted(os.listdir(data_dir))
    for name in ('../config.json', '../../' + slug + '/config.json', 'photos/../../state.json', 'photos/../og.jpg',
                 '..%2fconfig.json', 'photos/%2e%2e/og.jpg', 'og.jpg/../../x', '../../../wcm.sqlite3', 'music/../../.lock'):
        status, headers, body = raw_request(a.app, 'PUT', '/api/cards/' + slug + '/files/' + name, data=JPEG,
                                            headers={'X-WCM': '1', 'X-Edit-Key': key})
        assert status in (400, 404), (name, status)
    assert sorted(os.listdir(data_dir)) == before
    with open(os.path.join(card_folder(a, slug), 'config.json'), 'rb') as f:
        assert f.read().startswith(b'{"side"')


def test_slug_converter_refuses_before_any_storage_access(api, monkeypatch):
    calls = []
    real = api.store.get_card
    monkeypatch.setattr(api.store, 'get_card', lambda s: calls.append(s) or real(s))
    key = new_key()
    bad = ['Aditi-vikas-23456789', '-abc', 'abc-', 'a' * 65, 'a_b', 'a.b', '..', 'a%2fb', 'ab%00', 'a b', 'é']
    for s in bad:
        for method, path in (('GET', '/api/cards/' + s), ('PUT', '/api/cards/' + s + '/files/og.jpg'),
                             ('DELETE', '/api/cards/' + s), ('GET', '/c/' + s + '/'), ('GET', '/c/' + s + '/config.js')):
            status, _h, _b = raw_request(api.app, method, path, headers={'X-WCM': '1', 'X-Edit-Key': key}, data=JPEG)
            assert status == 404, (method, path, status)
    assert calls == []
    for s in ('a', 'a1', 'a' * 64, '0-0', 'abc--def'):
        assert api.get(s, key).status_code == 404
    assert calls == ['a', 'a1', 'a' * 64, '0-0', 'abc--def']


def test_uniform_404_for_unknown_slug_and_wrong_key(api):
    slug, key = api.publish()
    other = new_key()
    responses = [
        api.get('no-such-card-23456789', key), api.get(slug, other), api.get(slug, None), api.get(slug, 'short'),
        api.get('NOT_A_SLUG', key), api.req('GET', '/api/cards/' + slug + '/', key=key),
        api.put_file('no-such-card-23456789', key, 'og.jpg', JPEG), api.put_file(slug, other, 'og.jpg', JPEG),
        api.put_file(slug, other, '../../etc/passwd', JPEG),
        api.commit(slug, other, {'config': {}, 'state': {}}), api.delete(slug, other),
        api.req('POST', '/api/cards/' + slug + '/key', key=other, json_body={'newKey': new_key()}),
        api.req('GET', '/api/nothing-here'),
    ]
    shapes = {(r.status_code, r.mimetype, r.get_data(), tuple(sorted((k, v) for k, v in r.headers.items()
                                                                     if k not in ('Content-Length',))))
              for r in responses}
    assert len(shapes) == 1, shapes
    r = responses[0]
    assert r.status_code == 404 and r.get_json() == {'error': server.MSG['not_found'], 'code': 'not_found'}
    assert api.get(slug, key).status_code == 200                 # the right key still works


# =====================================================================
#  Rate limits (IPs after ProxyFix, IPv6 /64, shared counters)
# =====================================================================

def test_publish_limit_ignores_spoofed_forwarded_for_without_proxy(make):
    a = Api(make(PUBLISH_PER_HOUR=3))
    for i in range(3):
        r = a.create(new_key(), headers={'X-Forwarded-For': '10.9.%d.1' % i}, ip='198.51.100.1')
        assert r.status_code == 201
    r = a.create(new_key(), headers={'X-Forwarded-For': '10.9.99.1'}, ip='198.51.100.1')
    j = r.get_json()
    assert r.status_code == 429 and j['code'] == 'rate_limited' and j['retryAfter'] == int(r.headers['Retry-After'])
    assert 0 < j['retryAfter'] <= 3600
    assert j['error'].startswith('Too many tries — please wait ') and j['error'].endswith(' and try again.')
    assert a.create(new_key(), ip='198.51.100.2').status_code == 201        # another address is not affected
    # the same key again still answers (a retry is not a new card)
    k = new_key()
    assert a.create(k, ip='198.51.100.3').status_code == 201
    a.create(new_key(), ip='198.51.100.3'), a.create(new_key(), ip='198.51.100.3')
    assert a.create(k, ip='198.51.100.3').status_code == 200


def test_publish_limit_behind_one_proxy(make):
    a = Api(make(PUBLISH_PER_HOUR=2, TRUST_PROXY_HOPS=1))
    proxy = '10.0.0.1'
    for spoof in ('1.1.1.1', '2.2.2.2'):
        r = a.create(new_key(), headers={'X-Forwarded-For': spoof + ', 203.0.113.9'}, ip=proxy)
        assert r.status_code == 201
    # a client cannot escape by putting a different address in front of the one the proxy appended
    r = a.create(new_key(), headers={'X-Forwarded-For': '3.3.3.3, 203.0.113.9'}, ip=proxy)
    assert r.status_code == 429
    r = a.create(new_key(), headers={'X-Forwarded-For': '203.0.113.9'}, ip=proxy)
    assert r.status_code == 429
    # a different real client (as seen by the proxy) is counted on its own
    assert a.create(new_key(), headers={'X-Forwarded-For': '203.0.113.9, 203.0.113.10'}, ip=proxy).status_code == 201
    # with TRUST_PROXY_HOPS=0 the header is ignored: everybody behind this "proxy" is one client
    b = Api(make(data='b', PUBLISH_PER_HOUR=2))
    assert b.create(new_key(), headers={'X-Forwarded-For': '203.0.113.11'}, ip=proxy).status_code == 201
    assert b.create(new_key(), headers={'X-Forwarded-For': '203.0.113.12'}, ip=proxy).status_code == 201
    assert b.create(new_key(), headers={'X-Forwarded-For': '203.0.113.13'}, ip=proxy).status_code == 429


def test_ipv6_counted_per_64(make):
    a = Api(make(PUBLISH_PER_HOUR=2))
    assert a.create(new_key(), ip='2001:db8:1:2::1').status_code == 201
    assert a.create(new_key(), ip='2001:db8:1:2:ffff:ffff:ffff:fffe').status_code == 201
    assert a.create(new_key(), ip='2001:db8:1:2::abcd').status_code == 429          # same /64
    assert a.create(new_key(), ip='2001:db8:1:3::1').status_code == 201             # next /64
    s = a.store
    assert s.ip_hmac('::ffff:198.51.100.7') == s.ip_hmac('198.51.100.7')
    assert s.ip_hmac('fe80::1%eth0') == s.ip_hmac('fe80::2')
    assert s.ip_hmac(None) == s.ip_hmac('not an ip')
    assert len(s.ip_hmac('198.51.100.7')) == 32 and '198.51' not in s.ip_hmac('198.51.100.7')
    # raw addresses are never stored
    dump = '\n'.join(s.db().iterdump())
    assert '2001:db8' not in dump and '203.0.113' not in dump


def test_hour_window_and_daily_limit(make):
    clock = Clock()
    a = Api(make(clock=clock, PUBLISH_PER_HOUR=1, MAX_NEW_CARDS_PER_DAY=3))
    assert a.create(new_key(), ip='198.51.100.1').status_code == 201
    r = a.create(new_key(), ip='198.51.100.1')
    assert r.status_code == 429 and r.get_json()['retryAfter'] == 1800                  # 12:30 → 13:00
    clock.advance(1800)
    assert a.create(new_key(), ip='198.51.100.1').status_code == 201
    assert a.create(new_key(), ip='198.51.100.2').status_code == 201
    r = a.create(new_key(), ip='198.51.100.3')                                          # 4th today, any IP
    assert r.status_code == 429 and r.get_json()['retryAfter'] == 11 * 3600


def test_updates_per_hour(make):
    clock = Clock()
    a = Api(make(clock=clock, UPDATES_PER_HOUR=2, UPDATES_PER_HOUR_PER_IP=3))
    slug, key = a.publish()                                                            # commit 1
    cfg = site_config(when=clock())
    assert a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 1}).status_code == 200
    r = a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 2})
    assert r.status_code == 429 and r.get_json()['code'] == 'rate_limited'
    slug2, key2 = a.publish()                       # another card from this IP: its 3rd commit this hour
    r = a.commit(slug2, key2, {'config': cfg, 'state': {}, 'baseRev': 1})
    assert r.status_code == 429
    clock.advance(3600)
    assert a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 2}).status_code == 200
    # file uploads are not commits
    for _ in range(5):
        a.upload(slug, key, 'og.jpg', JPEG)


def test_bad_keys_limit(make):
    a = Api(make(BAD_KEYS_PER_HOUR=5))
    slug, key = a.publish()
    for i in range(5):
        assert a.get(slug if i % 2 else 'no-such-card-23456789', new_key()).status_code == 404
    r = a.get(slug, key)                                     # over the limit: even the right key waits
    assert r.status_code == 429 and r.get_json()['code'] == 'rate_limited'
    assert a.get(slug, key, ip='198.51.100.77').status_code == 200


# =====================================================================
#  Delete, key rotation, admin
# =====================================================================

def test_delete_removes_everything_at_once(api):
    slug, key = api.publish()
    folder = card_folder(api, slug)
    assert os.path.isdir(folder)
    assert api.delete(slug, key).status_code == 204
    assert not os.path.exists(folder)
    assert api.store.get_card(slug) is None
    assert api.get(slug, key).status_code == 404 and api.client.get('/c/' + slug + '/').status_code == 404
    assert api.delete(slug, key).status_code == 404


def test_key_rotation(api):
    slug, key = api.publish()
    other_slug, other_key = api.publish()
    new = new_key()
    for bad in ({'newKey': 'short'}, {'newKey': 5}, {}, {'newKey': other_key}):
        r = api.req('POST', '/api/cards/' + slug + '/key', key=key, json_body=bad)
        assert r.status_code == 400 and r.get_json()['code'] == 'invalid', bad
    r = api.req('POST', '/api/cards/' + slug + '/key', key=key, json_body={'newKey': new})
    assert r.status_code == 204
    assert api.get(slug, key).status_code == 404 and api.get(slug, new).status_code == 200
    assert api.get(other_slug, other_key).status_code == 200
    # the old key cannot be used for a "safe retry" of create either: it is a new card now
    assert api.create(key).status_code == 201


def test_admin(make):
    token = 'T' * 40
    hidden = Api(make(data='h'))
    assert hidden.req('GET', '/api/admin/cards', headers={'Authorization': 'Bearer ' + token}).status_code == 404
    short = Api(make(data='s', ADMIN_TOKEN='x' * 31))
    assert short.req('GET', '/api/admin/cards', headers={'Authorization': 'Bearer ' + 'x' * 31}).status_code == 404

    a = Api(make(ADMIN_TOKEN=token, ADMIN_CONTACT='+91 98765 43210', BAD_KEYS_PER_HOUR=50))
    slug, key = a.publish()
    auth = {'Authorization': 'Bearer ' + token}
    for wrong in ({}, {'Authorization': 'Bearer ' + 'T' * 39}, {'Authorization': token}, {'Authorization': 'Basic ' + token}):
        r = a.req('GET', '/api/admin/cards', headers=wrong)
        assert r.status_code == 404 and r.get_json()['code'] == 'not_found'
    r = a.req('GET', '/api/admin/cards', headers=auth)
    assert r.status_code == 200
    listed = r.get_json()
    assert listed['count'] == 1 and listed['cards'][0]['slug'] == slug and listed['cards'][0]['first'] == 'Aditi'
    assert 'key_hash' not in json.dumps(listed) and server.hash_key(key) not in json.dumps(listed)
    assert a.req('POST', '/api/admin/cards/' + slug + '/disable', headers=auth, wcm=False).status_code == 403
    assert a.req('POST', '/api/admin/cards/' + slug + '/disable', headers=auth).status_code == 204
    r = a.client.get('/c/' + slug + '/')
    assert r.status_code == 410 and '+91 98765 43210' in r.get_data(as_text=True)
    assert a.get(slug, key).status_code == 410
    assert a.req('POST', '/api/admin/cards/' + slug + '/disable', headers=auth, json_body={'disabled': False}).status_code == 204
    assert a.client.get('/c/' + slug + '/').status_code == 200
    assert a.req('POST', '/api/admin/cards/no-such-card-23456789/disable', headers=auth).status_code == 404
    assert a.req('DELETE', '/api/admin/cards/' + slug, headers=auth).status_code == 204
    assert a.client.get('/c/' + slug + '/').status_code == 404 and not os.path.exists(card_folder(a, slug))
    assert a.req('DELETE', '/api/admin/cards/' + slug, headers=auth).status_code == 404


# =====================================================================
#  Headers, hosts, CARD_BASE_URL, logs
# =====================================================================

def test_api_headers(api):
    slug, key = api.publish()
    for r in (api.req('GET', '/api/health'), api.get(slug, key), api.get(slug, new_key()), api.create(None)):
        h = r.headers
        assert h['Cache-Control'] == 'no-store' and h['X-Robots-Tag'] == 'noindex, nofollow'
        assert h['X-Content-Type-Options'] == 'nosniff' and h['Referrer-Policy'] == 'strict-origin-when-cross-origin'
        assert r.mimetype == 'application/json'
    assert api.req('PATCH', '/api/cards/' + slug, key=key).status_code == 405


def test_mime_types_registered(make):
    make()
    import mimetypes
    assert mimetypes.guess_type('a.js')[0] == 'text/javascript' and mimetypes.guess_type('a.mjs')[0] == 'text/javascript'
    assert mimetypes.guess_type('a.m4a')[0] == 'audio/mp4' and mimetypes.guess_type('a.mp3')[0] == 'audio/mpeg'
    assert mimetypes.guess_type('a.aac')[0] == 'audio/aac' and mimetypes.guess_type('a.svg')[0] == 'image/svg+xml'
    assert mimetypes.guess_type('a.css')[0] == 'text/css' and mimetypes.guess_type('a.json')[0] == 'application/json'


def test_trusted_hosts(make):
    a = Api(make(PUBLIC_BASE_URL='https://cards.example.com'))
    assert a.client.get('/api/health', base_url='https://cards.example.com').status_code == 200
    assert a.client.get('/api/health', base_url='https://evil.example').status_code == 400
    assert a.client.get('/api/health', headers={'Host': 'evil.example'}).status_code == 400


def test_card_base_url_on_its_own_origin(make):
    a = Api(make(PUBLIC_BASE_URL='http://localhost', CARD_BASE_URL='http://cards.localhost'))
    key = new_key()
    r = a.create(key)
    slug = r.get_json()['slug']
    assert r.get_json()['url'] == 'http://cards.localhost/c/' + slug + '/'
    cfg = site_config(when=a.clock())
    a.upload_all(slug, key, cfg)
    assert a.commit(slug, key, {'config': cfg, 'state': {}, 'baseRev': 0, 'consent': True, 'og': True}).status_code == 200
    r = a.client.get('/c/' + slug + '/?to=Sharma%20Family')                         # builder origin
    assert r.status_code == 308 and r.headers['Location'] == 'http://cards.localhost/c/' + slug + '/?to=Sharma%20Family'
    r = a.client.get('/c/' + slug + '/', base_url='http://cards.localhost')
    assert r.status_code == 200 and 'http://cards.localhost/c/' + slug + '/og.jpg' in r.get_data(as_text=True)
    assert a.client.get('/c/' + slug + '/photos/p4-800.jpg', base_url='http://cards.localhost').status_code == 200
    # nothing of the builder or the API on the card origin
    for path in ('/', '/builder/state.js', '/engine/card.html', '/templates/templates.json', '/api/health'):
        assert a.client.get(path, base_url='http://cards.localhost').status_code == 404, path
    assert a.client.get('/robots.txt', base_url='http://cards.localhost').status_code == 200
    assert a.client.get('/builder/state.js').status_code == 200


SPLIT = {'PUBLIC_BASE_URL': 'http://localhost', 'CARD_BASE_URL': 'http://cards.localhost'}
# what the card maker itself loads from its own address: photos, the song, and template.css (the gone check)
BUILDER_FILES = ('template.css', 'photos/p4-800.jpg', 'photos/p4-1600.jpg', 'photos/p6-1600.jpg', 'music/m9.mp3')
CARD_ONLY_FILES = ('config.js', 'card.css', 'card.js', 'send.css', 'send.js', 'og.jpg', 'ornaments/mandala.svg',
                   'ornaments/mandala-ink.svg')


def test_split_origins_only_photos_song_and_template_css_on_the_builder_address(make):
    """With CARD_BASE_URL the card maker's own pages (CSP 'self') still need a card's photos and song (private
    link, preview, backups) and template.css (is the card gone?) from the card maker's address: those are
    served there with the card address's headers. Everything else — pages, config.js, scripts, og.jpg, anything
    unknown — is redirected to the card address, query string kept, so no other card file shares the card
    maker's origin."""
    a = Api(make(**SPLIT))
    cards = SPLIT['CARD_BASE_URL']
    slug, key = a.publish(config=site_config(when=a.clock(), template='emerald'))
    base = '/c/' + slug
    c = a.client
    redirected = (base, base + '/', base + '/index.html', base + '/send.html', base + '/README.md', base + '/photos/',
                  base + '/photos/p4.jpg', base + '/ornaments/x.svg', base + '//config.js', '/c', '/c/')
    for path in redirected + tuple(base + '/' + n for n in CARD_ONLY_FILES):
        for qs in ('', '?to=Sharma%20Family&x=1'):
            for method in ('GET', 'HEAD'):
                r = c.open(path + qs, method=method)
                assert r.status_code == 308 and r.headers['Location'] == cards + path + qs, (method, path + qs)
    for name in BUILDER_FILES + CARD_ONLY_FILES:
        assert c.get(base + '/' + name, base_url=cards).status_code == 200, name
    for name in BUILDER_FILES:
        here = c.get(base + '/' + name + '?v=1')
        there = c.get(base + '/' + name + '?v=1', base_url=cards)
        assert here.status_code == 200 and there.status_code == 200, name
        assert here.get_data() == there.get_data(), name
        for h in ('Content-Type', 'Content-Length', 'Cache-Control', 'ETag', 'X-Robots-Tag', 'Content-Security-Policy',
                  'Cross-Origin-Resource-Policy', 'X-Content-Type-Options', 'Referrer-Policy'):
            assert here.headers.get(h) == there.headers.get(h), (name, h)
        assert c.head(base + '/' + name).status_code == 200, name
    assert c.get(base + '/photos/p4-800.jpg').headers['Cross-Origin-Resource-Policy'] == 'same-origin'
    assert c.get(base + '/photos/p4-800.jpg').headers['Cache-Control'] == 'public, max-age=86400'
    r = c.get(base + '/music/m9.mp3', headers={'Range': 'bytes=417-833'})               # song seeking works there too
    assert r.status_code == 206 and r.get_data() == MP3[417:834]
    etag = c.get(base + '/template.css').headers['ETag']
    assert c.get(base + '/template.css', headers={'If-None-Match': etag}).status_code == 304
    # names a card could have but this one does not: 404 on both addresses (never a redirect)
    for name in ('photos/p99-800.jpg', 'music/m8.mp3', 'music/m9.m4a'):
        assert c.get(base + '/' + name).status_code == 404 and c.get(base + '/' + name, base_url=cards).status_code == 404
    # the card address shows the pages and still answers nothing but /c/ and robots.txt
    page = c.get(base + '/?to=Sharma%20Family', base_url=cards)
    assert page.status_code == 200 and page.headers['Content-Security-Policy'] == server.CARD_CSP
    assert c.get(base + '/send.html', base_url=cards).status_code == 200
    for path in ('/', '/index.html', '/builder/api.js', '/engine/card.html', '/templates/templates.json', '/api/health',
                 '/tests/core-device.html', '/api/cards/' + slug):
        assert c.get(path, base_url=cards).status_code == 404, path
    assert a.create(new_key(), base_url=cards).status_code == 404
    assert a.put_file(slug, key, 'og.jpg', JPEG, base_url=cards).status_code == 404
    assert a.get(slug, key).status_code == 200                                         # the API lives on the builder's address


def test_split_redirect_encodes_the_path_again(make, caplog):
    """The redirect target is built from the decoded request path: it is percent-encoded again, so CR/LF
    (%0d%0a) cannot break the Location header (that used to be a 500 with a traceback) and odd paths stay
    on the card address."""
    a = Api(make(**SPLIT))
    caplog.set_level(logging.INFO)
    cases = {
        '/c/x\r\nSet-Cookie: a=b': '/c/x%0D%0ASet-Cookie:%20a=b',
        '/c/abc/config.js\n': '/c/abc/config.js%0A',
        '/c/abc/\xe2\x9c\x93': '/c/abc/%E2%9C%93',                     # UTF-8 bytes of a check mark, as WSGI passes them
        '/c/abc/50%': '/c/abc/50%25',
        '/c/abc/a b"<x>': '/c/abc/a%20b%22%3Cx%3E',
    }
    for raw, want in cases.items():
        status, headers, _body = raw_request(a.app, 'GET', raw, headers={'Host': 'localhost'})
        location = dict(headers)['Location']
        assert status == 308 and location == SPLIT['CARD_BASE_URL'] + want, (raw, status, location)
        assert '\r' not in location and '\n' not in location
        status, _h, _b = raw_request(a.app, 'GET', raw, headers={'Host': 'cards.localhost'})
        assert status == 404, raw                                       # the card address knows no such card
    assert not [r for r in caplog.records if r.levelno >= logging.ERROR], [r.getMessage() for r in caplog.records]


@pytest.mark.parametrize('split', (False, True), ids=('one address', 'CARD_BASE_URL'))
def test_card_gone_check_answers_404_or_410_on_every_address(make, split):
    """The card maker asks for c/<slug>/template.css on its own address to learn whether a card is still
    online (after a DELETE that answered 404): 404 when it never existed, is not published yet or was deleted;
    410 when it was switched off, has expired or its files were already removed. config.js (card address)
    answers the same."""
    clock = Clock()
    token = 'T' * 40
    a = Api(make(clock=clock, ADMIN_TOKEN=token, **(SPLIT if split else {})))
    builder, cards = 'http://localhost', ('http://cards.localhost' if split else 'http://localhost')

    def answers(slug):
        out = {}
        for m in ('HEAD', 'GET'):
            out[('builder', 'template.css', m)] = a.client.open('/c/' + slug + '/template.css', method=m, base_url=builder).status_code
            out[('cards', 'template.css', m)] = a.client.open('/c/' + slug + '/template.css', method=m, base_url=cards).status_code
            out[('cards', 'config.js', m)] = a.client.open('/c/' + slug + '/config.js', method=m, base_url=cards).status_code
        return out

    def only(slug, status):
        got = answers(slug)
        assert set(got.values()) == {status}, (slug, got)

    live, _ = a.publish()
    only(live, 200)
    only('no-such-card-23456789', 404)
    only(a.create(new_key()).get_json()['slug'], 404)                               # not published yet
    deleted, dkey = a.publish()
    assert a.delete(deleted, dkey).status_code == 204
    only(deleted, 404)
    off, okey = a.publish()
    assert a.req('POST', '/api/admin/cards/' + off + '/disable', headers={'Authorization': 'Bearer ' + token}).status_code == 204
    only(off, 410)
    assert a.get(off, okey).status_code == 410 and a.delete(off, okey).status_code == 204   # the family can still remove it
    only(off, 404)
    old, okey2 = a.publish()
    clock.now = a.store.get_card(old)['expires']
    only(old, 410)
    assert a.store.cleanup(clock())['expired'] >= 1 and a.store.get_card(old)['purged'] == 1
    only(old, 410)
    assert a.delete(old, okey2).status_code == 204
    only(old, 404)


def test_logs_never_contain_keys_tokens_or_card_query_strings(make, caplog, monkeypatch):
    token = 'A' * 40
    a = Api(make(ADMIN_TOKEN=token))
    caplog.set_level(logging.DEBUG)
    slug, key = a.publish()
    a.req('GET', '/api/admin/cards', headers={'Authorization': 'Bearer ' + token})

    def boom(config):
        raise RuntimeError('render failed')

    monkeypatch.setattr(server, 'render_config_js', boom)
    r = a.client.get('/c/' + slug + '/config.js?to=PRIVATE-GUEST-NAME', headers={'X-Edit-Key': key})
    assert r.status_code == 500 and b'render failed' not in r.get_data()
    r = a.req('GET', '/api/cards/' + slug + '?k=QUERY-SECRET', key=key)
    text = caplog.text
    assert 'unhandled error on GET /c/' + slug + '/config.js' in text
    for secret in (key, token, 'PRIVATE-GUEST-NAME', 'QUERY-SECRET', '203.0.113.7', server.hash_key(key)):
        assert secret not in text


def test_dev_request_log_has_no_address_or_query():
    handler = server._quiet_handler()
    h = handler.__new__(handler)
    h.command, h.path, h.client_address = 'GET', '/c/aditi-vikas-23456789/?to=Sharma%20Family', ('203.0.113.9', 5050)
    h.requestline = 'GET /c/aditi-vikas-23456789/?to=Sharma%20Family HTTP/1.1'
    lines = []
    h.log = lambda kind, message, *args: lines.append(h.address_string() + ' ' + (message % args))
    h.log_request(200, 512)
    h.log_error('code %d, message %s', 400, 'Bad request syntax (GET /x?key=SECRET)')
    assert lines == ['- "GET /c/aditi-vikas-23456789/" 200', '- request error']


def _free(port):
    with socket.socket() as s:
        try:
            s.bind(('127.0.0.1', port))
            return True
        except OSError:
            return False


def test_development_server(tmp_path):
    """`python app.py`: 127.0.0.1 only, PORT, no debugger, request log without addresses or query strings."""
    port = int(os.environ.get('WCM_TEST_DEV_PORT', '8843'))
    if not _free(port):
        pytest.skip('port %d is busy' % port)
    env = {k: v for k, v in os.environ.items() if k not in ('PUBLIC_BASE_URL', 'CARD_BASE_URL', 'PUBLISH_CODE')}
    env.update({'CARD_DATA_DIR': str(tmp_path / 'dev'), 'PORT': str(port), 'PYTHONDONTWRITEBYTECODE': '1',
                'PYTHONUNBUFFERED': '1'})
    proc = subprocess.Popen([sys.executable, os.path.join(HERE, 'app.py')], env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True)
    try:
        import urllib.request
        deadline = time.time() + 20
        health = None
        while time.time() < deadline:
            try:
                with urllib.request.urlopen('http://127.0.0.1:%d/api/health' % port, timeout=2) as resp:
                    health = json.loads(resp.read())
                break
            except OSError:
                time.sleep(0.2)
        assert health == {'ok': True, 'publish': True, 'needsCode': False, 'version': 1,
                          'maxFileMb': {'photo': 4, 'music': 15}, 'expireDays': 120}
        try:
            urllib.request.urlopen('http://127.0.0.1:%d/c/no-such-card-23456789/?to=PRIVATE-NAME' % port, timeout=5)
        except urllib.error.HTTPError as e:
            assert e.code == 404 and b'Traceback' not in e.read()
    finally:
        proc.terminate()
        out, _ = proc.communicate(timeout=20)
    assert '127.0.0.1:%d' % port in out                                           # bound to localhost
    assert '"GET /api/health" 200' in out and '"GET /c/no-such-card-23456789/" 404' in out
    assert 'PRIVATE-NAME' not in out and '127.0.0.1 - -' not in out and 'Debugger' not in out
    assert 'PUBLISH_CODE is not set' in out                                       # the open-mode warning
