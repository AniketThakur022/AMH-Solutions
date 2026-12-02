/* Wedding Card Maker — step 5, the song (UI-2A, SPEC §10.6).
   Add a song (mp3 / m4a / aac): media.inspectAudio checks its type by its bytes, its size
   (≤ 15 MB) and its length; its messages are shown as they are ("This type of song file does not
   play on many iPhones. Please choose an MP3." / "This song is 42 MB. It must be under 15 MB — …").
   The file is stored first (music:<id>, under an id reserved with newId), then the card's
   state.music is set and the card saved — replacing a song keeps the old one until the new one is
   saved, and only then deletes the old file.
   With a song: its name, length and size, Play / Pause, "Start the song at" (a slider with
   −5 s / +5 s and "Play from here"; the card skips that much at the start and on every repeat),
   "Choose another song", "Remove the song" (Undo bar: the file is deleted only when the bar closes),
   the rights reminder and "Where do I find my song?".
   The player is one <audio> for the page (never in the DOM): it survives the step being drawn
   again, and stops when the step is left, another card is opened or the page is hidden.
   Fields (data-field, for "Fix this"): music (the add button, or the "Choose another song" row),
   music.start (the slider). */

import { h, cleanText, clampText, formatBytes } from '../util.js';
import { LIMITS, newId } from '../state.js';
import { inspectAudio } from '../media.js';
import { S } from '../strings.js';

/** Step id (SPEC §4.2). */
export const id = 'music';
/** Name in the step list. */
export const title = S.steps.music;
/** Heading above the form. */
export const heading = S.song.heading;
/** One line under the heading. */
export const intro = S.song.intro;

const ACCEPT = 'audio/*,.mp3,.m4a,.aac';
const STEP_SECONDS = 5;

// the one player of the page: {audio, key, cardId, url}; `view` is the drawn step's sync function
const player = { audio: null, key: '', cardId: '', url: '', view: null };
// what the step says while a picked song is checked and saved, and its last message (per card)
let busy = null;            // {cardId, text}
let note = null;            // {cardId, text, tone}
let shown = null;           // {cardId, sync} of the Song step on screen

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && player.audio) player.audio.pause();
  });
}

/**
 * "3:56" for 236.8 seconds.
 * @param {number} sec
 * @returns {string}
 */
export function clock(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  return m + ':' + String(s % 60).padStart(2, '0');
}

function svgIcon(paths, { fill = false } = {}) {
  return h('svg:svg', { viewBox: '0 0 24 24', width: 20, height: 20, class: ['icon', fill ? 'icon--fill' : ''], 'aria-hidden': 'true', focusable: 'false' },
    paths.map((d) => h('svg:path', { d })));
}
const NOTE_ICON = ['M9 18V5l11-2v13', 'M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0z', 'M20 16a3 3 0 1 1-6 0 3 3 0 0 1 6 0z'];
const PLAY_ICON = ['M8 5l11 7-11 7V5z'];
const PAUSE_ICON = ['M7 5h3v14H7zM14 5h3v14h-3z'];

/* ------------------------------------------------------------------ the player */

function stopPlayer() {
  const a = player.audio;
  player.audio = null;
  player.key = '';
  player.cardId = '';
  player.url = '';
  if (!a) return;
  try {
    a.pause();
    a.removeAttribute('src');
    a.load();
  } catch (e) { /* already gone */ }
}

function audioFor(cardId, media, mid) {
  const key = 'music:' + mid;
  const url = media.url(key);
  if (player.audio && player.key === key && player.cardId === cardId && player.url === url) return player.audio;
  stopPlayer();
  const a = new Audio();
  a.preload = 'metadata';
  const tell = () => { if (player.audio === a && typeof player.view === 'function') player.view(); };
  for (const ev of ['play', 'pause', 'ended', 'timeupdate', 'loadedmetadata', 'durationchange', 'error']) a.addEventListener(ev, tell);
  if (url) a.src = url;                    // MediaStore keeps (and later revokes) this object URL itself
  Object.assign(player, { audio: a, key, cardId, url });
  return a;
}

/* ------------------------------------------------------------------ the step */

/**
 * Renders the step.
 * @param {object} ctx step context (see app.js)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  const { app } = ctx;
  const cardId = ctx.cardId;
  const m = ctx.state.music;
  const view = {};
  const root = h('div', { class: 'step step--music' }, m ? songSection(ctx, view, m) : addSection(ctx, view));
  const me = { cardId, sync: () => syncStatus(ctx, view) };
  shown = me;
  syncStatus(ctx, view);
  ctx.onLeave(() => {
    if (shown === me) shown = null;
    player.view = null;
    const c = app.card;
    const music = c && c.state ? c.state.music : null;
    const stays = app.view === 'step' && app.step === id && !!c && c.id === cardId && !!music && !!m && music.id === m.id;
    if (!stays) {
      stopPlayer();
      if (note && note.cardId === cardId && !(app.step === id && c && c.id === cardId)) note = null;
    }
  });
  return root;
}

function statusParts(ctx, view) {
  view.status = h('p', { class: 'song-status', role: 'status', 'aria-live': 'polite' });
  view.msg = h('div', { class: 'song-msg', 'aria-live': 'polite' });
  return [view.status, view.msg];
}

// "Checking the song…" and the last message, kept across redraws of the step
function syncStatus(ctx, view) {
  const cardId = ctx.cardId;
  const b = busy && busy.cardId === cardId ? busy.text : '';
  if (view.status && view.status.textContent !== b) view.status.textContent = b;
  if (view.status) view.status.hidden = !b;
  for (const btn of view.pickers || []) btn.disabled = !!b;
  const n = note && note.cardId === cardId ? note : null;
  const key = n ? n.tone + '|' + n.text : '';
  if (view.msg && view.msgKey !== key) {
    view.msgKey = key;
    view.msg.replaceChildren(n ? ctx.ui.note(n.text, { tone: n.tone }) : '');
  }
}

function refresh() {
  if (shown) shown.sync();
}

function rights(ctx) {
  return ctx.ui.note(S.song.rights, { tone: 'info' });
}

function whereHelp(ctx) {
  return ctx.ui.disclosure({
    label: S.song.whereTitle, className: 'song-where', key: ctx.cardId + '/song-where',
    content: h('p', { class: 'song-where__text' }, S.song.whereText),
  }).el;
}

function picker(ctx, view, label, kind) {
  const p = ctx.ui.filePicker({
    label, accept: ACCEPT, multiple: false, kind, icon: kind === 'primary' ? 'plus' : 'edit', size: kind === 'primary' ? 'big' : undefined,
    onFiles: (files) => { if (files[0]) pickSong(ctx, files[0]); },
  });
  p.button.setAttribute('data-action', kind === 'primary' ? 'add-song' : 'replace-song');
  p.input.setAttribute('data-action', 'song-input');
  view.pickers = (view.pickers || []).concat(p.button);
  return p.el;
}

function addSection(ctx, view) {
  const { ui } = ctx;
  return ui.section({
    title: S.song.addTitle, hint: S.song.addHint, className: 'song-add', field: 'music',
    children: [
      h('div', { class: 'song-add__row' }, picker(ctx, view, S.song.add, 'primary')),
      ...statusParts(ctx, view),
      whereHelp(ctx),
      rights(ctx),
    ],
  });
}

function songSection(ctx, view, m) {
  const { ui, app } = ctx;
  const cardId = ctx.cardId;
  const media = ctx.media;
  const mid = m.id;
  const audio = audioFor(cardId, media, mid);
  let duration = typeof m.duration === 'number' && m.duration > 0 ? m.duration : null;
  const maxStart = () => Math.max(0, Math.min(LIMITS.musicStart, duration ? Math.floor(duration) - 1 : LIMITS.musicStart));

  // name, length and size
  const metaEl = h('p', { class: 'song-meta' });
  const head = h('div', { class: 'song-head' },
    h('span', { class: 'song-head__pic', 'aria-hidden': 'true' }, svgIcon(NOTE_ICON)),
    h('div', { class: 'song-head__text' }, h('h2', { class: 'song-name', dir: 'auto' }, m.name), metaEl));

  // play / pause
  const playIcon = h('span', { class: 'song-play__icon' });
  const playLabel = h('span', { class: 'btn__label' });
  const playBtn = h('button', { type: 'button', class: 'btn btn--primary song-play', 'data-action': 'song-play' }, playIcon, playLabel);
  const timeEl = h('span', { class: 'song-time', 'aria-hidden': 'true' });
  const playErr = h('p', { class: 'song-playerr', role: 'status' });
  playBtn.addEventListener('click', () => {
    if (!audio.paused) {
      audio.pause();
      return;
    }
    if (audio.ended) audio.currentTime = 0;
    play();
  });
  function play(from) {
    playErr.textContent = '';
    try {
      if (typeof from === 'number') audio.currentTime = from;
    } catch (e) { /* not seekable yet: plays from where it is */ }
    const p = audio.play();
    if (p && typeof p.catch === 'function') p.catch(() => { playErr.textContent = S.song.playFailed; });
  }

  // "Start the song at"
  const rangeId = ui.uid('start');
  const hintId = rangeId + '-hint';
  const out = h('output', { class: 'song-start__value', for: rangeId });
  const range = h('input', {
    type: 'range', id: rangeId, class: 'song-range', min: '0', step: '1', 'data-field': 'music.start', 'aria-describedby': hintId,
  });
  const minus = ui.button(S.song.earlier, { kind: 'secondary', size: 'small', attrs: { 'aria-label': S.song.earlierLabel, 'data-action': 'start-earlier' } });
  const plus = ui.button(S.song.later, { kind: 'secondary', size: 'small', attrs: { 'aria-label': S.song.laterLabel, 'data-action': 'start-later' } });
  const fromHere = ui.button(S.song.playFrom, { kind: 'secondary', size: 'small', icon: 'play', attrs: { 'data-action': 'play-from' } });
  const startNow = () => {
    const s = ctx.state.music;
    return s && s.id === mid && typeof s.start === 'number' ? s.start : 0;
  };
  const paintStart = () => {
    const max = maxStart();
    const v = Math.min(max, Math.max(0, Math.round(startNow())));
    range.max = String(max);
    if (range.value !== String(v)) range.value = String(v);
    out.textContent = clock(v);
    range.setAttribute('aria-valuetext', S.song.startWords(v));
    minus.disabled = v <= 0;
    plus.disabled = v >= max;
  };
  const setStart = (value) => {
    const v = Math.min(maxStart(), Math.max(0, Math.round(Number(value) || 0)));
    ctx.update((s) => {
      if (!s.music || s.music.id !== mid || s.music.start === v) return false;
      s.music.start = v;
      return true;
    }, { render: false, preview: false });
    paintStart();
  };
  range.addEventListener('input', () => setStart(range.value));
  minus.addEventListener('click', () => { setStart(startNow() - STEP_SECONDS); ui.announce(S.song.startNow(clock(startNow()))); });
  plus.addEventListener('click', () => { setStart(startNow() + STEP_SECONDS); ui.announce(S.song.startNow(clock(startNow()))); });
  fromHere.addEventListener('click', () => play(startNow()));
  const start = h('div', { class: 'song-start' },
    h('div', { class: 'song-start__top' }, h('label', { class: 'field__label', for: rangeId }, S.song.startLabel), out),
    h('p', { class: 'field__hint', id: hintId }, S.song.startHint),
    range,
    h('div', { class: 'song-start__btns' }, minus, plus, fromHere));

  // replace, remove
  const removeBtn = ui.button(S.song.remove, { kind: 'quiet', icon: 'trash', attrs: { 'data-action': 'remove-song' } });
  removeBtn.addEventListener('click', () => removeSong(ctx));
  const actions = h('div', { class: 'song-actions', 'data-field': 'music' }, picker(ctx, view, S.song.replace, 'secondary'), removeBtn);

  let shownPlaying = null;
  const paint = () => {
    const playing = !audio.paused && !audio.ended;
    if (playing !== shownPlaying) {             // 'timeupdate' comes 4 times a second: redraw only on a change
      shownPlaying = playing;
      playIcon.replaceChildren(svgIcon(playing ? PAUSE_ICON : PLAY_ICON, { fill: true }));
      playLabel.textContent = playing ? S.song.pause : S.song.play;
      playBtn.setAttribute('aria-label', playing ? S.song.pauseLabel(m.name) : S.song.playLabel(m.name));
    }
    const total = duration || (Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0);
    timeEl.textContent = total ? S.song.position(clock(audio.currentTime || 0), clock(total)) : clock(audio.currentTime || 0);
    metaEl.textContent = [duration ? S.song.length(clock(duration)) : S.song.lengthUnknown, formatBytes(m.size || 0)].join(' · ');
    if (audio.error && !playErr.textContent) playErr.textContent = S.song.playFailed;
  };
  // the length could not be read when the song was added: take it from the player once known
  const learnLength = () => {
    if (duration || !(Number.isFinite(audio.duration) && audio.duration > 0)) return;
    duration = audio.duration;
    ctx.update((s) => {
      if (!s.music || s.music.id !== mid || s.music.duration) return false;
      s.music.duration = duration;
      return true;
    }, { render: false, preview: false });
    paintStart();
  };
  player.view = () => {
    learnLength();
    paint();
  };
  paint();
  paintStart();

  return ui.section({
    className: 'song-card',
    children: [
      head,
      h('div', { class: 'song-player' }, playBtn, timeEl),
      playErr,
      start,
      actions,
      ...statusParts(ctx, view),
      whereHelp(ctx),
      rights(ctx),
    ],
  });
}

/* ------------------------------------------------------------------ adding, replacing, removing */

function isOpen(app, cardId) {
  const c = app.card;
  return !!c && c.id === cardId;
}

// a message under the song controls (it stays when the step is drawn again)
function say(cardId, text, tone = 'error') {
  note = { cardId, text, tone };
  refresh();
}

async function pickSong(ctx, file) {
  const { app } = ctx;
  const card = app.card;
  if (!card || (busy && busy.cardId === card.id)) return;
  const cardId = card.id;
  note = null;
  busy = { cardId, text: S.song.checking };
  refresh();
  try {
    await addSong(ctx, card, file);
  } finally {
    if (busy && busy.cardId === cardId) busy = null;
    refresh();
  }
}

async function addSong(ctx, card, file) {
  const { app, ui } = ctx;
  const cardId = card.id;
  const media = card.media;
  let info = null;
  try {
    info = await inspectAudio(file);
  } catch (e) {
    info = null;
  }
  if (!info || !info.ok) {
    say(cardId, (info && info.message) || S.song.unreadable);
    return;
  }
  if (!isOpen(app, cardId)) {
    ui.toast(S.song.notAdded, { tone: 'warn' });
    return;
  }
  busy = { cardId, text: S.song.saving };
  refresh();
  // 1. a new song id (the id counter moves on and is saved, so the id is never used twice)
  let mid = '';
  app.update((s) => {
    mid = newId(s, 'm');
    return true;
  }, { render: false, preview: false });
  if (!mid) {
    say(cardId, S.song.saveFailed);
    return;
  }
  await app.flushSave();
  // 2. the file, with its canonical type
  let ok = false;
  try { ok = await media.set('music:' + mid, new Blob([file], { type: info.type })); } catch (e) { ok = false; }
  if (!ok) {
    const quota = !!media.lastError && media.lastError.name === 'QuotaExceededError';
    say(cardId, quota ? S.song.full : S.song.saveFailed);
    return;
  }
  if (!isOpen(app, cardId)) {
    media.delete('music:' + mid);
    ui.toast(S.song.notAdded, { tone: 'warn' });
    return;
  }
  // 3. the card uses it; the old song's file goes only once the card is saved with the new one
  const old = app.card.state.music;
  const name = clampText(cleanText(typeof file.name === 'string' ? file.name : ''), LIMITS.musicName) || 'song.' + info.ext;
  stopPlayer();
  busy = null;
  app.update((s) => {
    s.music = { id: mid, name, ext: info.ext, type: info.type, size: info.size, duration: info.duration, start: 0 };
    return true;
  });
  const saved = await app.flushSave();
  if (old && old.id !== mid && saved) media.delete('music:' + old.id);
  if (!isOpen(app, cardId)) return;
  ui.toast(S.song.added(name), { tone: 'ok' });
  const play = document.querySelector('[data-action="song-play"]');
  if (play && app.step === id) play.focus({ preventScroll: true });
}

function removeSong(ctx) {
  const { ui, app } = ctx;
  if (!ui.quietTap('remove')) return;
  const card = app.card;
  const old = card && card.state.music;
  if (!old) return;
  const cardId = card.id;
  const media = card.media;
  stopPlayer();
  ctx.update((s) => {
    if (!s.music) return false;
    s.music = null;
    return true;
  });
  const addBtn = document.querySelector('[data-action="add-song"]');
  if (addBtn) addBtn.focus({ preventScroll: false });
  ui.undoBar({
    message: S.song.removed(old.name),
    kind: 'song',
    many: S.song.removedMany,
    onUndo: () => {
      const open = app.card;
      if (!open || open.id !== cardId) return;           // another card is open now: nothing to undo here
      app.update((s) => {
        if (s.music) return false;                        // a new song was added meanwhile: it stays
        s.music = { ...old };
        return true;
      });
    },
    onCommit: () => {
      const open = app.card;
      if (open && open.id === cardId && open.state.music && open.state.music.id === old.id) return;
      media.delete('music:' + old.id);
    },
  });
}
