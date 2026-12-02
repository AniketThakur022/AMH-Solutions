/* Wedding Card Maker — step 6, the design (UI-1, SPEC §10.7, §7.1).
   Design cards with their 3:4 thumbnails (templates/thumbs/<id>.jpg), name and description;
   choosing one copies its effects (chooseTemplate — Midnight Gold turns the garland off).
   "Line on the cover" (COVER_LINES with meanings, or "Write my own"), the three effect switches,
   and "Change the words on the card": the main wording, then "More wording" for the rest. Each
   wording field shows the words the card uses now; "Reset" brings back the usual words, which
   follow the sender (family-voice wording when a family sends the card, FAMILY_TEXTS).
   Fields (data-field): template, blessing, effects.petals|toran|sparkles, texts.<key>. */

import { h, cleanText } from '../util.js';
import { COVER_LINES, TEXT_KEYS, TEXT_DEFAULTS, FAMILY_TEXTS, LIMITS, chooseTemplate } from '../state.js';
import { S } from '../strings.js';

/** Step id (SPEC §4.2). */
export const id = 'design';
/** Name in the step list. */
export const title = S.steps.design;
/** Heading above the form. */
export const heading = S.design.heading;
/** One line under the heading. */
export const intro = S.design.intro;

const MAIN_TEXTS = ['inviteLead', 'inviteNote', 'quote', 'closingLead', 'heroEyebrow'];
const MORE_TEXTS = TEXT_KEYS.filter((k) => !MAIN_TEXTS.includes(k));
const CUSTOM = 'custom';
const TEMPLATE_ID = /^[a-z][a-z0-9-]{1,23}$/;
const customCover = new WeakSet();

/**
 * The words the card shows for a wording key when the family has not changed them:
 * the family-voice wording when the bride's or groom's family sends the card, else the
 * engine's default.
 * @param {object} state
 * @param {string} key a TEXT_KEYS entry
 * @returns {string}
 */
export function usualText(state, key) {
  const sender = state && state.sender;
  const family = sender === 'bride' || sender === 'groom' ? FAMILY_TEXTS[sender] : null;
  if (family && Object.hasOwn(family, key)) return family[key];
  return Object.hasOwn(TEXT_DEFAULTS, key) ? TEXT_DEFAULTS[key] : '';
}

function overridden(state, key) {
  return !!state.texts && Object.hasOwn(state.texts, key) && !!cleanText(state.texts[key], true);
}

// a mouse or trackpad (not a finger): moving the focus into a text field opens no keyboard
function finePointer() {
  return typeof matchMedia === 'function' && matchMedia('(pointer: fine)').matches;
}

function thumbSrc(t) {
  const thumb = typeof t.thumb === 'string' && /^thumbs\/[a-z0-9-]{1,40}\.jpg$/.test(t.thumb) ? t.thumb : 'thumbs/' + t.id + '.jpg';
  return 'templates/' + thumb;
}

/**
 * Renders the step.
 * @param {object} ctx step context (see app.js)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  return h('div', { class: 'step step--design' },
    designsSection(ctx),
    coverSection(ctx),
    effectsSection(ctx),
    wordsSection(ctx));
}

function designsSection(ctx) {
  const { ui, state, registry } = ctx;
  const list = registry && Array.isArray(registry.templates)
    ? registry.templates.filter((t) => t && typeof t.id === 'string' && TEMPLATE_ID.test(t.id))
    : [];
  if (!list.length) {
    return ui.section({ title: S.design.designsTitle, children: ui.note(S.app.designsFailed, { tone: 'warn' }) });
  }
  const group = ui.choices({
    legend: S.design.designsTitle,
    field: 'template',
    value: state.template,
    variant: 'designs',
    options: list.map((t) => ({
      value: t.id,
      label: String(t.name || t.id),
      hint: typeof t.description === 'string' ? t.description : '',
      picture: h('img', {
        class: 'design__thumb', src: thumbSrc(t), alt: '', width: '480', height: '640', loading: 'lazy', decoding: 'async',
      }),
    })),
    onChange: (value) => ctx.update((s) => {
      if (s.template === value) return false;
      return chooseTemplate(s, registry, value);
    }),
  });
  return ui.section({ className: 'card--group card--designs', children: group.el });
}

function coverSection(ctx) {
  const { ui, state } = ctx;
  const listed = COVER_LINES.filter((c) => typeof c.value === 'string');
  const now = typeof state.blessing === 'string' ? state.blessing : '';
  const match = listed.find((c) => c.value === cleanText(now));
  const value = customCover.has(state) || !match ? CUSTOM : match.id;
  const group = ui.choices({
    legend: S.design.coverTitle,
    hint: S.design.coverHint,
    field: 'blessing',
    value,
    variant: 'list',
    options: COVER_LINES.map((c) => (typeof c.value === 'string' && c.value
      ? { value: c.id, label: c.value, hint: c.meaning, lang: 'sa', dir: 'auto' }
      : { value: c.id === 'custom' ? CUSTOM : c.id, label: c.meaning })),
    onChange: (picked) => {
      if (picked === CUSTOM) {
        customCover.add(state);
        ctx.rerender();
        return;
      }
      customCover.delete(state);
      const row = listed.find((c) => c.id === picked);
      if (row) ctx.update((s) => { s.blessing = row.value; });
    },
  });
  const children = [group.el];
  if (value === CUSTOM) {
    const own = ui.field({
      label: S.design.coverCustom, hint: S.design.coverCustomHint, value: now, field: 'blessing',
      max: LIMITS.shubh, spellcheck: false,
      onInput: (v) => ctx.update((s) => { s.blessing = v; }, { render: false }),
    });
    group.el.removeAttribute('data-field');
    children.push(own.el);
  }
  return ui.section({ className: 'card--group card--cover', children });
}

function effectsSection(ctx) {
  const { ui, state } = ctx;
  const toggles = [['petals', S.design.petals, S.design.petalsHint], ['toran', S.design.toran, S.design.toranHint],
    ['sparkles', S.design.sparkles, S.design.sparklesHint]].map(([key, label, hint]) => ui.toggle({
    label, hint, checked: state.effects[key] !== false, field: 'effects.' + key,
    onChange: (on) => ctx.update((s) => { s.effects[key] = !!on; }, { render: false }),
  }).el);
  return ui.section({ title: S.design.effectsTitle, className: 'card--effects', children: h('div', { class: 'toggles' }, toggles) });
}

function wordField(ctx, key) {
  const { ui, state } = ctx;
  const usual = usualText(state, key);
  const now = overridden(state, key) ? state.texts[key] : usual;
  const usualNote = h('p', { class: 'field__usual' });
  const reset = ui.button(S.common.reset, { kind: 'quiet', size: 'small', icon: 'undo', attrs: { 'data-reset': key } });
  const multiline = usual.length > 48 || /\n/.test(usual);
  const field = ui.textarea({
    label: S.design.labels[key] || key,
    hint: multiline ? S.design.multiline : null,
    value: now,
    field: 'texts.' + key,
    max: LIMITS.text,
    rows: multiline ? 3 : 1,
    className: multiline ? '' : 'field--oneline',
    onInput: (v) => {
      ctx.update((s) => {
        const clean = cleanText(v, true);
        if (!s.texts || typeof s.texts !== 'object') s.texts = {};
        if (!clean || clean === cleanText(usualText(s, key), true)) delete s.texts[key];
        else s.texts[key] = v;
      }, { render: false });
      sync();
    },
    onChange: (v) => {
      // an emptied field means "the usual words" — show them, since that is what the card shows
      if (!cleanText(v, true)) field.setValue(usualText(ctx.state, key));
      sync();
    },
  });
  function sync() {
    const changed = overridden(ctx.state, key);
    reset.hidden = !changed;
    usualNote.hidden = !changed;
    usualNote.textContent = changed ? S.design.defaultIs(usualText(ctx.state, key).replace(/\n/g, ' / ')) : '';
  }
  reset.addEventListener('click', () => {
    ctx.update((s) => {
      if (!s.texts || !Object.hasOwn(s.texts, key)) return false;
      delete s.texts[key];
      return true;
    }, { render: false });
    field.setValue(usualText(ctx.state, key));
    field.clearMessage();
    sync();
    ui.announce(S.design.resetDone);
    // "Reset" hides itself; with a mouse the focus goes to the words, but on a touch screen that
    // would open the keyboard over half the screen
    if (finePointer()) field.input.focus({ preventScroll: true });
  });
  sync();
  field.el.insertBefore(h('div', { class: 'field__usualrow' }, usualNote, reset), field.el.querySelector('.field__foot'));
  return field.el;
}

function wordsSection(ctx) {
  const { ui, state } = ctx;
  const more = ui.disclosure({
    label: S.design.moreWords,
    open: MORE_TEXTS.some((k) => overridden(state, k)),
    content: h('div', { class: 'words' }, MORE_TEXTS.map((k) => wordField(ctx, k))),
    key: ctx.cardId + '/design.more',
  });
  const words = ui.disclosure({
    label: S.design.wordsToggle,
    open: MAIN_TEXTS.some((k) => overridden(state, k)),
    key: ctx.cardId + '/design.words',
    icon: 'edit',
    content: [
      h('p', { class: 'card__hint' }, S.design.wordsIntro),
      h('div', { class: 'words' }, MAIN_TEXTS.map((k) => wordField(ctx, k))),
      more.el,
    ],
  });
  return ui.section({ className: 'card--words', children: words.el });
}
