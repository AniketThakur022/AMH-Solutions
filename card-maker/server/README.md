# Wedding Card Maker — publish server

A small Flask app (Python standard library + Flask, nothing else) that does three things:

1. **Serves the card maker** itself: `/` (the builder page), `/builder/…`, `/engine/…` and
   `/templates/…`. Nothing else from the `card-maker/` folder is reachable — not `server/`,
   not `tests/`, not the data folder.
2. **Publishes cards** through a small JSON API under `/api/…`. A family's phone creates a
   card, uploads its photos, song and link-preview picture one file at a time (an interrupted
   upload simply resumes), then "commits" the card. The private edit link holds a random key
   made on the phone; the server keeps only its SHA-256.
3. **Serves published cards** at `/c/<slug>/` — for example
   `https://cards.example.com/c/aditi-vikas-k7m2qp9x/` — plus `send.html`, the page for
   sending personal invitations. Every page is built at request time from the trusted engine
   and design files and the card's checked details; nothing a user typed is ever served as
   HTML, JavaScript or CSS.

Cards stop being public 120 days after the wedding by default (their files are deleted then);
cards that were started but never published are deleted after 48 hours.

## Run it on your computer (development)

```sh
cd card-maker/server
python3 -m venv .venv && . .venv/bin/activate      # any folder outside card-maker/ is fine too
pip install -r requirements.txt
python app.py                                      # http://127.0.0.1:8000/
```

The development server listens on 127.0.0.1 only (`PORT` changes the port), never runs Flask's
debugger, and — because it is the development server — may use the address you opened it with
when `PUBLIC_BASE_URL` is not set. It keeps its data in `~/.local/share/wedding-card-maker`
unless `CARD_DATA_DIR` says otherwise.

## Settings (environment variables)

| Variable | Default | What it does |
|---|---|---|
| `PUBLIC_BASE_URL` | — | The public address of this server, e.g. `https://cards.example.com` (no path). **Required in production**: without it `/api/health` says `publish:false, reason:'PUBLIC_BASE_URL not set'` and the app works in "backup copy" mode only. Also sets Flask `TRUSTED_HOSTS` (requests for any other host name get 400). |
| `CARD_BASE_URL` | — | Optional separate address for published cards, e.g. `https://invites.example.com` (see below). Card links then use this address. |
| `CARD_DATA_DIR` | `$XDG_DATA_HOME/wedding-card-maker`, else `~/.local/share/wedding-card-maker` | Where cards and the database live. The server refuses to start if this folder is inside `card-maker/`. |
| `PUBLISH_CODE` | — (open mode) | An invitation code families must type before they can make a card. Unset = anyone who can reach the server can publish (a warning is logged at start). |
| `TRUST_PROXY_HOPS` | `0` | Number of reverse proxies in front of the app. With `1` (nginx or Caddy on the same machine) the client address, scheme and host are taken from the proxy's `X-Forwarded-For/-Proto/-Host`. Leave `0` when nothing is in front — otherwise clients could fake their address. |
| `PUBLISH_PER_HOUR` | `10` | New cards per client address per hour. |
| `MAX_NEW_CARDS_PER_DAY` | `300` | New cards per day, all clients together. |
| `MAX_CARDS` | `5000` | Cards stored at the same time (expired ones do not count). Over it: "full". |
| `UPDATES_PER_HOUR` | `60` | Saves ("commits") per card per hour. |
| `UPDATES_PER_HOUR_PER_IP` | `200` | Saves per client address per hour. |
| `BAD_KEYS_PER_HOUR` | `60` | Wrong or unknown private links, wrong invitation codes and wrong admin tokens per client address per hour; after that the address waits (even with the right key). |
| `MAX_CARD_MB` | `150` | Storage for one card (checked from `Content-Length` before an upload is read). |
| `MAX_DATA_MB` | `20000` | Storage for all cards together. Over it: "full" (HTTP 507). |
| `EXPIRE_DAYS_AFTER_WEDDING` | `120` | Days after the wedding date when a card goes offline and its files are deleted. |
| `ADMIN_TOKEN` | — | Switches on the moderation endpoints; must be at least 32 characters (a shorter token keeps them off and logs a warning). |
| `ADMIN_CONTACT` | — | Shown on the "This invitation is no longer available." page (e.g. an e-mail address or phone number). |
| `SERVER_SECRET` | generated | Secret for the keyed hash of client addresses used by the rate limits. When unset, a random one is created once in the data folder (`server-secret`, mode 0600). |
| `PORT` | `8000` | Port of the development server (`python app.py`) only. |

Client addresses are never stored or logged: rate limits use an HMAC of the address (IPv6
addresses per /64 network). Edit keys, `Authorization` headers and the query strings of card
links (they carry guests' names) are never logged either.

## Production

Run it with gunicorn behind nginx (or Caddy) on the same machine:

```sh
cd /srv/wedding-card-maker/card-maker/server
export PUBLIC_BASE_URL=https://cards.example.com
export TRUST_PROXY_HOPS=1
export PUBLISH_CODE='choose-a-code'
export CARD_DATA_DIR=/var/lib/wedding-card-maker
export ADMIN_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"   # keep it somewhere safe
gunicorn -k gthread --threads 8 -w 2 --timeout 120 -b 127.0.0.1:8000 app:app
```

Both workers share the same SQLite database (WAL mode) for cards and rate limits, so limits
hold across workers and restarts; each card has its own file lock (`cards/<slug>/.lock`) for
uploads, saves and deletion. Keep gunicorn's access log off, or use a format without the
client address and query string, e.g. `--access-logfile - --access-logformat '%(t)s "%(m)s %(U)s" %(s)s %(b)s'`.

A minimal systemd unit:

```ini
[Unit]
Description=Wedding Card Maker
After=network.target

[Service]
User=wcm
WorkingDirectory=/srv/wedding-card-maker/card-maker/server
EnvironmentFile=/etc/wedding-card-maker.env
ExecStart=/srv/wedding-card-maker/venv/bin/gunicorn -k gthread --threads 8 -w 2 --timeout 120 -b 127.0.0.1:8000 app:app
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

### nginx

The proxy must buffer uploads, so a slow phone connection never ties up a worker:

```nginx
log_format wcm '$time_iso8601 "$request_method $uri" $status $body_bytes_sent';  # no client address, no query string

server {
    listen 443 ssl;
    server_name cards.example.com;
    # ssl_certificate …; ssl_certificate_key …;
    access_log /var/log/nginx/wcm.log wcm;

    client_max_body_size 20m;
    client_body_timeout 30s;
    proxy_request_buffering on;

    # the card maker's first load is ~550 KB of scripts and styles: compress text for slow phones
    # (photos and songs are already compressed; no secret is ever in a response body)
    gzip on;
    gzip_vary on;
    gzip_proxied any;
    gzip_min_length 1024;
    gzip_types text/css text/javascript application/javascript application/json image/svg+xml;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-Host $host;
        proxy_read_timeout 120s;
    }
}

server {
    listen 80;
    server_name cards.example.com;
    return 301 https://$host$request_uri;
}
```

This block was checked with nginx 1.24 (plain HTTP on a local port, same directives) in front
of gunicorn: `nginx -t` passes, the app's own headers pass through, and text files are sent
gzip-compressed (`builder/app.js` 66 KB → 24 KB).

Caddy works as well if it buffers and limits request bodies — for Caddy 2.6 or newer that is
`reverse_proxy 127.0.0.1:8000 { request_buffers 20MB }` with `request_body { max_size 20MB }`
(not tested here; check the Caddy documentation of your version).

The app sets its own security headers (Content-Security-Policy, `X-Content-Type-Options`,
`Referrer-Policy`, `X-Robots-Tag`, caching); add HSTS in nginx if you want it.

### The invitation code (`PUBLISH_CODE`)

Without a code, anyone who finds the server can store photos on it — open mode is only for
private or test deployments. With a code, the app asks for it once ("invitation code") and
remembers it on that phone; share it only with the families you help. Use letters, digits
and dashes (it travels in an HTTP header), e.g. `sharma-2026`. Changing it later does not
affect cards already made. Wrong codes count towards `BAD_KEYS_PER_HOUR`.

### Cards on a separate address (`CARD_BASE_URL`)

Published cards can be served from their own origin, e.g. `https://invites.example.com/c/…`,
while the card maker stays on `https://cards.example.com/`. Then a card page can never read
the card maker's storage in the browser (where the private keys live). Point both names at
the same server (one nginx `server` block with both names, or two), set both
`PUBLIC_BASE_URL` and `CARD_BASE_URL`, and the app:

* gives out card links on `CARD_BASE_URL`;
* serves on the card maker's address only what the card maker itself loads from a card — its
  photos, its song and `template.css` — with the same answers and headers as on the card address.
  Its Content-Security-Policy allows only its own origin: it downloads a card's photos when a
  family opens their private link, shows the published photos and song in its preview and backups,
  and checks `HEAD c/<slug>/template.css` (404 = deleted, 410 = switched off or expired) after
  removing a card;
* redirects (308, query string kept) everything else under `/c/` that is opened on the card
  maker's address — `/c/<slug>`, `/c/<slug>/`, `index.html`, `send.html`, `config.js`, the
  scripts and styles, `og.jpg`, the ornaments and any unknown name — to the card address, so no
  other card file shares the card maker's origin (the path is percent-encoded again for the
  `Location` header);
* answers only `/c/…` and `/robots.txt` on the card address (the builder and the API are 404 there).

## Data, backups and restore

Everything lives in `CARD_DATA_DIR`:

```
wcm.sqlite3          cards (slug, key hash, dates, revision, size, expiry, …) and rate counters (WAL mode)
server-secret        the generated SERVER_SECRET (mode 0600), when the variable is not set
cards/<slug>/        config.json (checked card details), state.json (the family's editable project),
                     media/photos/p<id>-800.jpg, -1600.jpg, media/music/m<id>.<ext>, media/og.jpg, .lock,
                     media/pending/og-<sha256>.jpg (a new link-preview picture waiting for its save;
                     removed by the next save, or by cleanup after a day)
```

Back up the whole folder. For a consistent copy of the database while the server runs, use
SQLite's online backup and then copy the card folders:

```sh
sqlite3 /var/lib/wedding-card-maker/wcm.sqlite3 ".backup '/backup/wcm.sqlite3'"
rsync -a --exclude '.lock' --exclude '.tmp-*' /var/lib/wedding-card-maker/cards/ /backup/cards/
```

(or stop the service and copy the folder). To restore, stop the service, put the folder back,
start it. Families also keep their own copy: the app saves a backup `.zip` on their phone.

## Expiry and cleanup

* A card goes offline `EXPIRE_DAYS_AFTER_WEDDING` days after its wedding date: its link then
  shows "This invitation is no longer available." (plus `ADMIN_CONTACT`) and its files are
  deleted. A save is refused when the date is already that far in the past.
* Cards that were started but never published are deleted 48 hours after they were made.
* Cleanup runs by itself at most once an hour (started by incoming requests, shared by all
  workers). On a quiet server, run it from cron as well:

```sh
# crontab of the service user
17 3 * * *  cd /srv/wedding-card-maker/card-maker/server && CARD_DATA_DIR=/var/lib/wedding-card-maker /srv/wedding-card-maker/venv/bin/python app.py cleanup
```

## Moderation (`ADMIN_TOKEN`)

All three endpoints answer 404 unless `ADMIN_TOKEN` is set (≥ 32 characters) and sent as
`Authorization: Bearer …`. Changing requests also need the header `X-WCM: 1`.

```sh
T=… ; S=https://cards.example.com
curl -s -H "Authorization: Bearer $T" $S/api/admin/cards                     # list all cards (names, dates, size, state)
curl -s -X POST -H "Authorization: Bearer $T" -H 'X-WCM: 1' $S/api/admin/cards/<slug>/disable   # link shows "no longer available"
curl -s -X POST -H "Authorization: Bearer $T" -H 'X-WCM: 1' -H 'Content-Type: application/json' \
     -d '{"disabled": false}' $S/api/admin/cards/<slug>/disable                # switch it on again
curl -s -X DELETE -H "Authorization: Bearer $T" -H 'X-WCM: 1' $S/api/admin/cards/<slug>   # delete card and files
```

## The API (for the card maker)

Every changing request needs `X-WCM: 1`; when the browser sends `Sec-Fetch-Site` it must be
`same-origin` or `none`. The API never sends CORS headers. The private key is made by the
phone (32 random bytes, base64url without padding, 43 characters) and sent as `X-Edit-Key`.
Errors are JSON `{error: "<sentence for people>", code, field?, retryAfter?, missing?, rev?, updatedAt?}`
with `code` one of `invalid, missing, changed, consent, code_required, code_wrong, too_large,
rate_limited, full, not_found, gone, server`. An unknown card and a wrong key give the same
`404 {code:'not_found'}`. Times are ISO 8601 in UTC (`2026-12-09T14:00:00Z`).

| Request | Answer |
|---|---|
| `GET /api/health` | `{ok:true, publish, reason?, needsCode, version:1, maxFileMb:{photo:4, music:15}, expireDays}` |
| `POST /api/cards` + `X-Edit-Key` (+ `X-Publish-Code`), JSON `{first, second}` | `201 {slug, url, sendUrl}`; the same key again → `200` with the same card (safe retry). Not public yet. `403 code_required/code_wrong`, `429`, `507 full`. |
| `PUT /api/cards/<slug>/files/<name>` raw bytes | `200 {sha256, size}`: the SHA-256 (hex) and length of the bytes received — the card maker names these hashes in its save. `<name>`: `photos/p<id>-800.jpg` (JPEG ≤ 1.5 MB), `photos/p<id>-1600.jpg` (JPEG ≤ 4 MB), `music/m<id>.mp3|m4a|aac` (≤ 15 MB, the bytes must be that format), `og.jpg` (JPEG ≤ 300 KB). Overwrites a file the live card does not use; `400` wrong name/type, `411` no `Content-Length`, `413`, `507`, `410 gone`. A file the live card uses never changes: other bytes → `409 changed {rev, updatedAt}` (another phone made the same photo or song id — ids are counted per phone and never reused, so a real retry sends the same bytes; no header changes this). After the first save, `og.jpg` is not stored at once: it waits (not served, not in `stored`; the 4 newest per card) until a save names its `sha256`, so the live link-preview picture only changes together with the version it belongs to. |
| `GET /api/cards/<slug>` | `{slug, url, sendUrl, rev, updatedAt, committed, expiresAt, state, stored:[names]}` (`state` is `null` before the first save; `expiresAt` of an unpublished card is when it will be deleted). |
| `PUT /api/cards/<slug>` JSON `{config, state, baseRev, consent, force?, og?, files?}` | `200 {slug, url, sendUrl, rev, updatedAt, expiresAt}`, live at once. `400 {code:'invalid', field}` (the first problem, same rules and messages as the card maker), `400 consent` on the first save without `consent:true`, `409 changed {rev, updatedAt}` when `baseRev` is not the current revision (unless `force:true`; `baseRev` may be omitted or `null` only before the first save), `409 missing {missing:[names]}`, `413` (`state` > 300 KB or the request > 400 KB). `files` = `{name: sha256}` (≤ 250, names as for uploads, 64 lower-case hex) of the files this phone uploaded for this version: each such file must be stored with exactly those bytes, else it is listed in `missing` (another phone stored other bytes under that name) and nothing goes live; a waiting `og.jpg` named there becomes the card's. `og:true` = og.jpg must be stored (or named in `files`); `og:false` = delete it; omitted = keep it if stored. The design's colours, petals and CSS always come from the server's `templates/templates.json`. Files the new config does not use, and waiting og.jpg files, are deleted. |
| `DELETE /api/cards/<slug>` | `204`, files removed at once. |
| `POST /api/cards/<slug>/key` JSON `{newKey}` | `204`; the old key stops working. |
| `GET /c/<slug>` | `308` to `/c/<slug>/`, query string kept (`?to=Sharma%20Family`). |
| `GET /c/<slug>/<file>` | the card: `index.html`, `send.html`, `card.css`, `card.js`, `send.css`, `send.js`, `template.css`, `config.js`, `ornaments/mandala.svg`, `ornaments/mandala-ink.svg`, `og.jpg`, and only the photos and song the saved card uses. Unknown, not saved yet or deleted → 404; switched off or expired (also after its files were removed) → 410. The card maker checks `HEAD c/<slug>/template.css` to learn whether a card is still online. With `CARD_BASE_URL`, only the photos, the song and `template.css` are served on the card maker's address; everything else is redirected to the card address (see above). |
| `GET /robots.txt` | `User-agent: *` / `Disallow:` (crawlers must see the `noindex` headers). |

Headers: every response has `X-Content-Type-Options: nosniff` and
`Referrer-Policy: strict-origin-when-cross-origin`; `/api/*` has `Cache-Control: no-store` and
`X-Robots-Tag: noindex, nofollow`; `/c/*` has `X-Robots-Tag: noindex, nofollow, noarchive,
noimageindex`, `Cache-Control: no-cache` (pages, config.js, template.css, the tinted mandala,
og.jpg) or `public, max-age=86400` (photos, song) and `Cross-Origin-Resource-Policy:
same-origin` on photos, song and og.jpg. `/c/*` and `/engine/*` carry the card
Content-Security-Policy, `/` and `/builder/*` the builder policy (SPEC §8.9).
Photos and songs can be cached for a day because a file name never gets other bytes: a live file
cannot be replaced, and when two phones made the same new id ("Replace it with mine"), the card
maker gives its own photo or song a fresh id before it sends anything.

## Tests

```sh
pip install pytest
cd card-maker/server && python -m pytest -q test_app.py
```

The tests use Flask's test client on temporary data folders. They also start
`python app.py cleanup` and the development server (port 8843, or `WCM_TEST_DEV_PORT`), and —
when Node is installed — compare the validation and page rendering with the card maker's own
JavaScript (`builder/state.js`, `builder/site.js`) on thousands of generated cards.

`card-maker/tests/real-server.test.js` runs the card maker's real publishing code
(`builder/api.js`, `builder/store.js`) in headless Chromium against this server — once with one
address and once with `CARD_BASE_URL` on a second address — through a small local proxy that
also serves the test page and drops chosen requests (a save that gets no answer). Its phones run
with the browser's HTTP cache on (no request routing), with two phones making the same new ids, an
interrupted "Replace it with mine", another phone's unfinished upload, a third phone and a guest's
cached copies. It needs Node, Playwright with Chromium, and a Python with Flask:

```sh
WCM_PYTHON=/path/to/venv/bin/python PORT=8876 node card-maker/tests/real-server.test.js
# WCM_SERVER=gunicorn   run gunicorn (gthread, 2 workers) instead of the development server
# WCM_MODES=split       only the CARD_BASE_URL run (default: single,split)
```

It uses `PORT` (the proxy) and `PORT+1` (the server) and a temporary data folder that it
removes again. Without Flask it prints one `SKIPPED` line and exits with success.
