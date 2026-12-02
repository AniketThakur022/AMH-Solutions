/* Wedding Card Maker — step 1, the couple (UI-1, SPEC §10.2).
   Who sends the card, the bride's and groom's names and parents, whose name comes first, and
   the blessing at the top of the card. Text fields save as you type ({render: false}).
   Fields (data-field): sender, bride.name|father|mother|parentsLine, groom.…, order, invocation. */

import { h, cleanText } from '../util.js';
import { BLESSINGS, LIMITS, parentsText } from '../state.js';
import { S } from '../strings.js';

/** Step id (SPEC §4.2). */
export const id = 'couple';
/** Name in the step list. */
export const title = S.steps.couple;
/** Heading above the form. */
export const heading = S.couple.heading;
/** One line under the heading. */
export const intro = S.couple.intro;

const CUSTOM = 'custom';
// language of each listed blessing line (so fonts and screen readers treat it right)
const BLESSING_LANG = { ganesha: 'sa', 'ik-onkar': 'pa', bismillah: 'ar', 'jai-jinendra': 'hi' };
// cards whose blessing is in "Write my own" mode even when the words match a listed blessing
const customBlessing = new WeakSet();
// new cards whose family has tapped "Who is sending this invitation?" (a new card starts as the
// bride's family's — SPEC §5.1 — but nothing is shown as chosen until the family says so, so a
// groom's father who goes straight to the names is not sending "…our daughter" unawares)
const senderAnswered = new Set();

const defaultOrder = (sender) => (sender === 'groom' ? 'groom-first' : 'bride-first');
const words = (s) => cleanText(s).split(/\s+/).filter(Boolean).length;

/**
 * Renders the step.
 * @param {object} ctx step context (see app.js)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  return h('div', { class: 'step step--couple' },
    senderSection(ctx),
    personSection(ctx, 'bride'),
    personSection(ctx, 'groom'),
    orderSection(ctx),
    blessingSection(ctx));
}

function senderSection(ctx) {
  const { ui, state } = ctx;
  const cardId = ctx.cardId;
  const ask = !!ctx.app && typeof ctx.app.isNewCard === 'function' && ctx.app.isNewCard(cardId) && !senderAnswered.has(cardId);
  const group = ui.choices({
    legend: S.couple.senderLegend,
    hint: S.couple.senderHint,
    field: 'sender',
    value: ask ? null : state.sender,
    variant: 'cards',
    columns: 3,
    options: [
      { value: 'bride', label: S.couple.senderBride, hint: S.couple.senderBrideHint },
      { value: 'groom', label: S.couple.senderGroom, hint: S.couple.senderGroomHint },
      { value: 'couple', label: S.couple.senderCouple, hint: S.couple.senderCoupleHint },
    ],
    onChange: (value) => {
      senderAnswered.add(cardId);
      const changed = ctx.update((s) => {
        if (s.sender === value) return false;
        // the name order follows the sender until the family changes it themselves
        if (s.order === defaultOrder(s.sender)) s.order = defaultOrder(value);
        s.sender = value;
        return true;
      });
      if (!changed && ask) ctx.rerender();         // the stored answer already matched: drop the question
    },
  });
  if (ask) ui.showFieldMessage(group.el, S.couple.senderAsk, 'warn');
  return ui.section({ className: 'card--group' + (ask ? ' card--ask' : ''), children: group.el });
}

function personSection(ctx, who) {
  const { ui, state } = ctx;
  const p = state[who];
  const bride = who === 'bride';

  const name = ui.field({
    label: bride ? S.couple.brideName : S.couple.groomName,
    hint: bride ? S.couple.brideNameHint : S.couple.groomNameHint,
    value: p.name,
    field: who + '.name',
    max: LIMITS.name,
    autocapitalize: 'words',
    spellcheck: false,
    enterkeyhint: 'next',
    inputClass: 'field__input--name',
    onInput: (v) => {
      ctx.update((s) => { s[who].name = v; }, { render: false });
      nameWarning();
    },
  });
  const nameWarning = () => {
    const tooLong = name.input.getAttribute('aria-invalid') === 'true';
    if (tooLong) return;
    if (words(name.input.value) > 2) name.setMessage(S.couple.nameWords, 'warn');
    else if (name.el.querySelector('.field__msg.is-warn')) name.clearMessage();
  };
  nameWarning();

  const parentField = (key, label, hint) => ui.field({
    label, hint, value: p[key], field: who + '.' + key, max: LIMITS.parentName, optional: true,
    autocapitalize: 'words', spellcheck: false, enterkeyhint: 'next',
    onInput: (v) => ctx.update((s) => { s[who][key] = v; }, { render: false }),
  });
  // each family gets its own example names, so the two blocks never look like a copy
  const father = parentField('father', S.couple.father, bride ? S.couple.fatherHint : S.couple.groomFatherHint);
  const mother = parentField('mother', S.couple.mother, bride ? S.couple.motherHint : S.couple.groomMotherHint);

  const shown = h('p', { class: 'shownas', 'aria-live': 'polite' });
  const showLine = (s) => {
    const text = parentsText(s[who], who);
    shown.textContent = text ? S.couple.parentsNow(text) : S.couple.parentsNone;
    shown.classList.toggle('is-empty', !text);
  };
  showLine(state);
  ctx.watch(showLine);

  const line = ui.field({
    label: S.couple.parentsLine, hint: S.couple.parentsLineHint, value: p.parentsLine,
    field: who + '.parentsLine', max: LIMITS.parentsLine, optional: true,
    onInput: (v) => ctx.update((s) => { s[who].parentsLine = v; }, { render: false }),
  });
  const own = ui.disclosure({
    label: S.couple.parentsToggle, open: !!cleanText(p.parentsLine), content: line.el, icon: 'edit',
    key: ctx.cardId + '/' + who + '.parentsLine',
  });

  return ui.section({
    title: bride ? S.couple.brideTitle : S.couple.groomTitle,
    className: 'card--person card--' + who,
    children: [name.el, father.el, mother.el, shown, own.el],
  });
}

function orderSection(ctx) {
  const { ui, state } = ctx;
  const nameOf = (s, who) => cleanText(s[who].name) || (who === 'bride' ? S.couple.brideFallback : S.couple.groomFallback);
  const group = ui.choices({
    legend: S.couple.orderLegend,
    hint: S.couple.orderHint,
    field: 'order',
    value: state.order,
    variant: 'pills',
    options: [
      { value: 'bride-first', label: S.couple.orderFirst(nameOf(state, 'bride')) },
      { value: 'groom-first', label: S.couple.orderFirst(nameOf(state, 'groom')) },
    ],
    onChange: (value) => ctx.update((s) => {
      if (s.order === value) return false;
      s.order = value;
      return true;
    }),
  });
  // the labels follow the names as they are typed
  const labels = group.el.querySelectorAll('.choice__label');
  ctx.watch((s) => {
    if (labels[0]) labels[0].textContent = S.couple.orderFirst(nameOf(s, 'bride'));
    if (labels[1]) labels[1].textContent = S.couple.orderFirst(nameOf(s, 'groom'));
  });
  return ui.section({ className: 'card--group', children: group.el });
}

function blessingSection(ctx) {
  const { ui, state } = ctx;
  const listed = BLESSINGS.filter((b) => typeof b.value === 'string');
  const now = typeof state.invocation === 'string' ? state.invocation : '';
  const match = listed.find((b) => b.value === cleanText(now));
  const value = customBlessing.has(state) || !match ? CUSTOM : match.id;

  const group = ui.choices({
    legend: S.couple.blessingLegend,
    hint: S.couple.blessingHint,
    field: 'invocation',
    value,
    variant: 'list',
    options: BLESSINGS.map((b) => (typeof b.value === 'string' && b.value
      ? { value: b.id, label: b.value, hint: b.meaning, lang: BLESSING_LANG[b.id] || null, dir: 'auto' }
      : { value: b.id === 'custom' ? CUSTOM : b.id, label: b.meaning })),
    onChange: (picked) => {
      if (picked === CUSTOM) {
        customBlessing.add(state);
        ctx.rerender();
        return;
      }
      customBlessing.delete(state);
      const row = listed.find((b) => b.id === picked);
      if (row) ctx.update((s) => { s.invocation = row.value; });
    },
  });
  const children = [group.el];
  if (value === CUSTOM) {
    const own = ui.field({
      label: S.couple.blessingCustom, hint: S.couple.blessingCustomHint, value: now,
      field: 'invocation', max: LIMITS.invocation, spellcheck: false,
      onInput: (v) => ctx.update((s) => { s.invocation = v; }, { render: false }),
    });
    group.el.removeAttribute('data-field');           // "Fix this" goes to the text, not the list
    children.push(own.el);
  }
  return ui.section({ className: 'card--group card--blessing', children });
}
