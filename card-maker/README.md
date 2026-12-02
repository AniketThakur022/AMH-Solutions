# Wedding Card Maker

A self-service web app for making an animated Indian wedding-invitation website, without a
developer. A family fills in a few simple screens on their phone or computer:

1. **Couple**: who is sending the card, the bride's and groom's names, parents and blessing line.
2. **Wedding**: date, time, venue, map link, and a WhatsApp number for guests' replies.
3. **Functions**: Haldi, Mehndi, Sangeet, Reception and so on, each with its date, time and place.
4. **Photos**: up to 60, each placed on the cover, in a frame or in albums.
5. **Song**: an MP3, M4A or AAC that plays softly, with a chosen start point.
6. **Design**: one of six designs, plus effects and wording.
7. **Share**: a link to send on WhatsApp, or a backup copy that can be put online.

A live preview shows the card as guests will see it. Everything is saved in the browser as the
family types; nothing leaves the phone until they publish.

The six designs: Royal Maroon, Midnight Gold, Mughal Emerald, Rose Blush, Haldi Marigold and
Peacock Teal (`templates/`).

## Two ways to run it

### Helper mode — any static host (no server)

Put this `card-maker/` folder on any static web host, for example GitHub Pages, and open
`card-maker/index.html` through its web address (not as a file). With no publish server behind
it, the Share step switches to helper mode:

* **Save a backup copy (.zip)** downloads the whole card: a ready-made website (`website/`
  folder), the card's data (`card.json`) and a short README.
* **Send this file to the person who will put it online** shares that zip.
* A helper then puts the `website/` folder on any static host. Guests get a link, not the file.

The zip can be opened again later through **My cards → Open a backup (.zip)**, on any device.

### Server mode — one-click links

Run the small Flask server in `server/` (Python 3.11 or newer; Flask and gunicorn only). It serves
the card maker and adds **Get my invitation link**:

* Photos and the song upload one at a time, and an interrupted upload resumes.
* The family gets a guest link (`/c/<name>-<code>/`) and a page for sending personal invitations.
* They also get a **private link** for changing the card later, from any phone. The server stores
  only a hash of its key.

Families can also make a new private link, update the card after changes, and remove it from the
internet. Cards expire a set time after the wedding (120 days by default).

Deployment (gunicorn, the nginx sample, invitation code, separate card address, backups, moderation)
is described in [`server/README.md`](server/README.md).

## Privacy and safety

* Cards are saved only in the browser that made them (IndexedDB) until the family publishes or
  saves a backup. The app reminds them to save a backup copy, especially on iPhone.
* Published cards are not listed anywhere and ask search engines not to index them. Only people who
  have the link can open a card.
* The private link is hidden until asked for and clearly labelled. Its key is removed from the
  address bar as soon as the page opens.
* Nothing a family types is ever served as HTML or script. Both the card maker and the cards run
  under a strict Content-Security-Policy.

## Folder layout

| Folder | What it holds |
|---|---|
| `index.html`, `builder/` | The card maker: plain ES modules, no build step, no external scripts (Google Fonts only). `builder/steps/` has one module per screen. |
| `engine/` | The card renderer used by the live preview and by published cards (`card.html`, `card.js`, `card.css`), and `send.html` for personal invitations. |
| `templates/` | The six designs: one CSS file each, `templates.json`, thumbnails. |
| `server/` | The publish server (`app.py`), its tests and deployment guide. |
| `tests/` | Automated tests (Node + Playwright with Chromium; pytest for the server). |
| `tools/` | `make-thumbs.js` regenerates the design thumbnails. |

## Tests

Each browser test uses headless Chromium through Playwright (`require('playwright')`) and
generates its own photos and silent songs (`tests/fixtures/gen.js`). Each reads `PORT` and may
also use the next few ports (see the file's header).

```sh
PORT=8871 node card-maker/tests/engine.test.js        # the card renderer
PORT=8811 node card-maker/tests/templates.test.js     # the six designs
PORT=8821 node card-maker/tests/core-data.test.js     # card data, checks, zip and website export
PORT=8823 node card-maker/tests/core-device.test.js   # on-phone storage, photo and song processing, publishing client
PORT=8831 node card-maker/tests/ui-1.test.js          # My cards, Couple, Wedding, Functions, Design, preview
PORT=8834 node card-maker/tests/ui-2-media.test.js    # Photos and Song
PORT=8836 node card-maker/tests/ui-2-share.test.js    # Share, backups, private links (in-memory test server)
WCM_PYTHON=/path/to/venv/bin/python PORT=8876 node card-maker/tests/real-server.test.js   # publishing against the real server
cd card-maker/server && python -m pytest -q test_app.py                                    # the server
```

## Status

Built and tested in headless Chromium only, at phone (360–390 px) and laptop (1440 px) sizes,
including slow-network emulation. Not yet checked on real iPhones and Android phones, Safari,
Firefox, or in-app browsers.
