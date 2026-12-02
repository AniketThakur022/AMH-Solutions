/* Wedding Card Maker — the live preview (UI-1; SPEC §3.1 preview protocol v2, §9.3).

   createPreview(container, {engineUrl, double, registry, title}) → {render(config, opts), destroy()}

   • Every load is engine/card.html?preview=<n> with a new page-wide n, in a NEW iframe element
     (named "wcm-preview-<n>", src set before it is inserted). Frames are never navigated a second
     time: browsers remember a reused frame's earlier addresses in the history, and the phone's
     Back button would then load old previews into it (the engine would answer with an old id and
     the preview would stop). A fresh frame per load adds no history entries and Back leaves it alone.
   • Messages are accepted only when ev.origin === location.origin, ev.source is that frame's
     window and ev.data.id is that frame's n; everything else (stale ids, other senders) is ignored.
     If a load never answers, the 8 s notice offers "Try again".
   • double:true (desktop): the new frame loads behind the visible one, visibility:hidden at full
     size (never display:none, so the engine measures the real layout). On wcm:rendered it is shown
     on top; the old one stays visible underneath for two more animation frames (no blank flash),
     then it is navigated to about:blank (its song and timers stop) and removed.
     double:false (phones): one frame at a time, with a "Getting your card ready…" veil while it loads.
   • Renders are coalesced: a render asked for while one is loading replaces the request that has
     not been sent yet, or waits; only the newest one runs afterwards.
   • The scroll position (from wcm:scroll) is kept across renders; an anchor wins over it.
   • templateHref = new URL('templates/<id>.css', document.baseURI).href (absolute, same origin).
     inkSrc = a blob: URL of og.tintInk(engine/ornaments/mandala-ink.svg, the design's ink); one
     blob per colour, revoked once no frame uses it and on destroy().
   • A small notice on wcm:error (the design stylesheet failed), and a notice with "Try again"
     when a load gets no wcm:ready within 8 s (or no wcm:rendered within 10 s of rendering). A slow
     load is not given up on (patchy 4G): it still shows when it arrives; "Try again" starts afresh.
   • In-frame "#section" links are turned into plain scrolling, because a fragment navigation
     inside the frame would add a history entry.
   • Escape pressed inside the card (after a click on it the keys go to the frame) calls the
     onEscape option, so the sheet around the preview still closes with Escape.

   render(config, {cover = false, animate = false, music = false, scrollY, anchor, templateHref, inkSrc})
     anchor: 'invite'|'date'|'events'|'venue'|'moments'|'rsvp' (scroll to that section) or
             'top' (scroll to the top); anything else keeps the current scroll position. */

import { h } from './util.js';
import { tintInk } from './og.js';
import { S } from './strings.js';

const READY_TIMEOUT_MS = 8000;
const RENDER_TIMEOUT_MS = 10000;
const ANCHORS = new Set(['invite', 'date', 'events', 'venue', 'moments', 'rsvp']);
const TEMPLATE_ID = /^[a-z][a-z0-9-]{1,23}$/;
const HEX = /^#[0-9a-fA-F]{6}$/;

let loadSeq = 0;                 // ?preview=<n>: positive, new for every load in this page
const inkTexts = new Map();      // ink svg URL → Promise<string> ('' when it could not be fetched)

function fetchInkText(url) {
  if (!inkTexts.has(url)) {
    inkTexts.set(url, fetch(url, { credentials: 'same-origin' })
      .then((r) => (r.ok ? r.text() : ''))
      .then((t) => (typeof t === 'string' && t.length < 400000 && /<svg[\s>]/.test(t) ? t : ''))
      .catch(() => ''));
  }
  return inkTexts.get(url);
}

function inkOf(registry, id) {
  const list = registry && Array.isArray(registry.templates) ? registry.templates : [];
  const t = list.find((x) => x && x.id === id) || list.find((x) => x && x.id === (registry && registry.default));
  return t && typeof t.ink === 'string' && HEX.test(t.ink) ? t.ink : '';
}

/**
 * Creates a live preview of the card inside `container`.
 * @param {HTMLElement} container where the preview frame(s) go (sized by CSS)
 * @param {{engineUrl?: string, double?: boolean, registry?: object, title?: string, onEscape?: Function}} [options]
 *   engineUrl: URL of engine/card.html (relative to the page or absolute, same origin);
 *   double: true = double-buffered (desktop); registry: templates.json (for the ink colour);
 *   onEscape: called when Escape is pressed inside the card
 * @returns {{render: (config: object, opts?: object) => void, destroy: () => void,
 *            readonly busy: boolean, readonly frontId: number}}
 */
export function createPreview(container, { engineUrl = 'engine/card.html', double = false, registry = null, title, onEscape } = {}) {
  const engine = new URL(engineUrl, document.baseURI);
  engine.search = '';
  engine.hash = '';
  const inkSvgUrl = new URL('ornaments/mandala-ink.svg', engine).href;
  const frameTitle = title || S.preview.frameTitle;

  const root = h('div', { class: ['pv', double ? 'pv--double' : 'pv--single'] });
  const veil = h('div', { class: 'pv__veil', 'aria-hidden': 'true' }, h('span', { class: 'pv__spinner' }), h('span', { class: 'pv__veiltext' }, S.preview.loading));
  const noticeText = h('span', { class: 'pv__noticetext' });
  const retryBtn = h('button', { type: 'button', class: 'btn btn--secondary btn--small pv__retry', hidden: true }, S.preview.retry);
  const notice = h('div', { class: 'pv__notice', role: 'status', hidden: true }, noticeText, retryBtn);
  root.append(veil, notice);
  root.classList.add('is-loading');
  container.append(root);

  let front = null;     // the visible load: {el, id, ink}
  let job = null;       // the load in flight: {el, id, req, posted, ink, readyTimer, renderTimer, templateFailed}
  let pending = null;   // newest request waiting for the job in flight
  let lastReq = null;   // the newest request that was started
  let lastY = 0;
  let settling = false; // the two animation frames after a swap, before the old frame is retired
  let destroyed = false;
  const inkUrls = new Map();    // colour → blob: URL
  const inkJobs = new Map();    // colour → Promise<blob: URL>

  function inkUrl(color) {
    if (!HEX.test(color)) return Promise.resolve('');
    const key = color.toLowerCase();
    if (!inkJobs.has(key)) {
      inkJobs.set(key, fetchInkText(inkSvgUrl).then((text) => {
        if (!text || destroyed) return '';
        const url = URL.createObjectURL(new Blob([tintInk(text, color)], { type: 'image/svg+xml' }));
        inkUrls.set(key, url);
        return url;
      }));
    }
    return inkJobs.get(key);
  }

  function revokeUnusedInks() {
    const keep = new Set([front && front.ink, job && job.ink].filter(Boolean));
    for (const [key, url] of inkUrls) {
      if (!keep.has(url)) {
        URL.revokeObjectURL(url);
        inkUrls.delete(key);
        inkJobs.delete(key);
      }
    }
  }

  function setNotice(text, withRetry) {
    noticeText.textContent = text || '';
    notice.hidden = !text;
    retryBtn.hidden = !withRetry;
  }

  function makeFrame(id) {
    const el = h('iframe', {
      class: 'pv__frame', title: frameTitle, name: 'wcm-preview-' + id, 'data-preview-id': String(id),
      src: engine.href + '?preview=' + id,
    });
    el.style.visibility = 'hidden';
    root.insertBefore(el, veil);
    return el;
  }

  // stops a frame's song and timers and takes it away
  function retire(el) {
    if (!el) return;
    el.classList.remove('is-front');
    el.style.visibility = 'hidden';
    try { el.contentWindow.location.replace('about:blank'); } catch (e) { /* already gone */ }
    el.remove();
  }

  function clearTimers(j) {
    clearTimeout(j.readyTimer);
    clearTimeout(j.renderTimer);
  }

  function start(req) {
    if (destroyed) return;
    if (!double && front) {            // one frame at a time on phones
      retire(front.el);
      front = null;
    }
    const id = ++loadSeq;
    lastReq = req;
    job = { el: null, id, req, posted: false, ink: '', readyTimer: 0, renderTimer: 0, templateFailed: false };
    const j = job;
    j.readyTimer = setTimeout(() => slow(j), READY_TIMEOUT_MS);
    if (!front) root.classList.add('is-loading');
    j.el = makeFrame(id);
  }

  async function post(j) {
    clearTimeout(j.readyTimer);
    j.posted = true;
    const req = j.req;
    const o = req.opts || {};
    const cfg = req.config && typeof req.config === 'object' ? req.config : {};
    const tid = typeof cfg.template === 'string' && TEMPLATE_ID.test(cfg.template) ? cfg.template : 'royal';
    const templateHref = typeof o.templateHref === 'string' && o.templateHref
      ? new URL(o.templateHref, document.baseURI).href
      : new URL('templates/' + tid + '.css', document.baseURI).href;
    let ink = typeof o.inkSrc === 'string' ? o.inkSrc : '';
    if (!ink && registry) {
      try { ink = await inkUrl(inkOf(registry, tid)); } catch (e) { ink = ''; }
    }
    if (j !== job || destroyed) return;
    j.ink = ink;
    let anchor = '';
    let scrollY = lastY;
    if (o.anchor === 'top') scrollY = 0;
    else if (ANCHORS.has(o.anchor)) anchor = o.anchor;
    if (typeof o.scrollY === 'number' && Number.isFinite(o.scrollY) && !anchor) scrollY = Math.max(0, o.scrollY);
    // the engine reports wcm:scroll only when the page really scrolls (not for a render at the
    // top), so the position asked for is remembered now; an anchor's position arrives by message
    if (!anchor) lastY = scrollY;
    const msg = {
      type: 'wcm:render', id: j.id, config: cfg, templateHref, inkSrc: ink,
      cover: o.cover === true, animate: o.animate === true, music: o.music === true, scrollY, anchor,
    };
    try {
      j.el.contentWindow.postMessage(msg, location.origin);
    } catch (e) {
      slow(j);
      return;
    }
    j.renderTimer = setTimeout(() => slow(j), RENDER_TIMEOUT_MS);
  }

  // turns the card's "#section" links into scrolling (a fragment navigation would add history),
  // and passes Escape on (the builder's own key handling does not see keys inside the frame)
  function tameLinks(el) {
    let doc = null;
    try { doc = el.contentDocument; } catch (e) { doc = null; }
    if (!doc || doc.__wcmTamed) return;
    doc.__wcmTamed = true;
    doc.addEventListener('click', (ev) => {
      const a = ev.target && ev.target.closest ? ev.target.closest('a[href^="#"]') : null;
      if (!a) return;
      ev.preventDefault();
      const id = a.getAttribute('href').slice(1);
      const target = id ? doc.getElementById(id) : null;
      if (target) target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, true);
    if (typeof onEscape === 'function') {
      doc.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape' || destroyed) return;
        ev.preventDefault();
        onEscape();
      });
    }
  }

  function swap(j) {
    clearTimers(j);
    const old = front;
    front = { el: j.el, id: j.id, ink: j.ink };
    job = null;
    if (old) old.el.classList.remove('is-front');          // still visible, but underneath
    j.el.classList.add('is-front');
    j.el.style.visibility = 'visible';
    root.classList.remove('is-loading');
    setNotice(j.templateFailed ? S.preview.templateFailed : '', false);
    tameLinks(j.el);
    if (old) {
      // the old picture stays underneath for two frames, so there is never a blank moment
      settling = true;
      requestAnimationFrame(() => requestAnimationFrame(() => {
        settling = false;
        if (destroyed) return;
        retire(old.el);
        revokeUnusedInks();
        next();
      }));
    } else {
      revokeUnusedInks();
      next();
    }
  }

  // no answer in time: say so and offer "Try again" — but keep waiting, a slow load still shows
  function slow(j) {
    if (j !== job || destroyed) return;
    setNotice(S.preview.slow, true);
  }

  // "Try again": give up the load in flight and start the newest request afresh
  function retry() {
    if (destroyed) return;
    const req = pending || (job && job.req) || lastReq;
    pending = null;
    if (job) {
      clearTimers(job);
      retire(job.el);
      job = null;
    }
    setNotice('', false);
    if (!req) return;
    if (settling) pending = req;
    else start(req);
  }

  function next() {
    if (destroyed || job || settling || !pending) return;
    const p = pending;
    pending = null;
    start(p);
  }

  function onMessage(ev) {
    if (destroyed || ev.origin !== location.origin) return;
    const d = ev.data;
    if (!d || typeof d !== 'object' || typeof d.type !== 'string' || typeof d.id !== 'number') return;
    const fromJob = !!job && !!job.el && ev.source === job.el.contentWindow && d.id === job.id;
    const fromFront = !!front && ev.source === front.el.contentWindow && d.id === front.id;
    if (!fromJob && !fromFront) return;          // another sender, or an id this frame was not given
    if (d.type === 'wcm:ready') {
      if (fromJob && !job.posted) post(job);
    } else if (d.type === 'wcm:rendered') {
      if (fromJob && job.posted) swap(job);
    } else if (d.type === 'wcm:scroll') {
      if (typeof d.y === 'number' && Number.isFinite(d.y)) lastY = Math.max(0, Math.min(d.y, 1e6));
    } else if (d.type === 'wcm:error') {
      if (d.what !== 'template') return;
      if (fromJob) job.templateFailed = true;
      else setNotice(S.preview.templateFailed, false);
    }
  }
  window.addEventListener('message', onMessage);
  retryBtn.addEventListener('click', retry);

  /**
   * Shows `config` in the preview (coalesced; see the file header).
   * @param {object} config engine config (toEngineConfig(state, {mode: 'preview', …}))
   * @param {{cover?: boolean, animate?: boolean, music?: boolean, scrollY?: number, anchor?: string,
   *          templateHref?: string, inkSrc?: string}} [opts]
   */
  function render(config, opts = {}) {
    if (destroyed) return;
    const req = { config, opts: { ...opts } };
    if (job && !job.posted) {
      job.req = keepAnchor(job.req, req);      // not sent yet: send the newest instead
      return;
    }
    if (job || settling) {
      pending = keepAnchor(pending, req);      // in flight: only the newest runs afterwards
      return;
    }
    start(req);
  }

  // a request that replaces an unsent one keeps its section to scroll to (e.g. a new step)
  function keepAnchor(older, newer) {
    if (older && older.opts && newer.opts.anchor === undefined && older.opts.anchor !== undefined) newer.opts.anchor = older.opts.anchor;
    return newer;
  }

  /** Stops everything, sends the frames to about:blank, removes them and revokes the blob: URLs. */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    window.removeEventListener('message', onMessage);
    if (job) {
      clearTimers(job);
      retire(job.el);
    }
    if (front) retire(front.el);
    job = null;
    front = null;
    pending = null;
    root.remove();
    for (const url of inkUrls.values()) URL.revokeObjectURL(url);
    inkUrls.clear();
    inkJobs.clear();
  }

  return {
    render,
    destroy,
    get busy() { return !!job || !!pending; },
    get frontId() { return front ? front.id : 0; },
  };
}
