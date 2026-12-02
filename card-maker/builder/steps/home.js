/* Wedding Card Maker — "My cards" (UI-1, SPEC §10.1).
   Lists the cards on this phone (title, last edited in words, "Has a link"), makes a new card,
   opens another one (nothing is ever deleted by switching), removes a card (warning first when
   it has a link, then an Undo bar — the card is deleted only when the bar closes) and makes the
   other family's card from the open one.

   UI-2 adds "Open a backup (.zip)" and "Change a card I already published" without editing this
   file: any step module may export `homeActions = [{id, label, hint, icon, order, run(app)}]`
   (or call app.addHomeAction at run time); they are listed under "Other ways to start".

   keepCard(id) cancels a removal that is still waiting on its Undo bar (app.js calls it when a
   card is opened again, e.g. with the phone's Back right after "Remove"). */

import { h } from '../util.js';
import { otherFamilyCard, deriveTitle } from '../state.js';
import { S } from '../strings.js';

/** Screen id (not a wizard step). */
export const id = 'home';
/** Title of the screen. */
export const title = S.home.title;

// cards hidden while their Undo bar is showing (per page session)
const removing = new Set();
// card id → the Undo handle of its removal, while the bar is showing
const pendingRemovals = new Map();
// the list as last read from the store: shown at once when the screen is drawn again, then refreshed
let lastRows = null;

/**
 * Cancels the removal of a card whose Undo bar is still showing (as if "Undo" was tapped for it).
 * @param {string} cardId
 * @returns {boolean} true when a removal was cancelled
 */
export function keepCard(cardId) {
  const handle = pendingRemovals.get(cardId);
  if (!handle) return false;
  handle.undo();
  return true;
}

/**
 * Renders "My cards".
 * @param {object} ctx the app context (state may be null when no card is open)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  const { ui, app } = ctx;
  const open = app.card;
  const newBtn = ui.button(S.home.newCard, { kind: 'primary', size: 'big', icon: 'plus', attrs: { 'data-action': 'new-card' } });
  newBtn.addEventListener('click', async () => {
    newBtn.disabled = true;
    try { await app.newCard(); } finally { newBtn.disabled = false; }
  });

  const list = h('ul', { class: 'cardlist', 'aria-live': 'polite' }, h('li', { class: 'cardlist__loading' }, S.home.loading));
  const root = h('div', { class: 'home' },
    h('div', { class: 'home__hero' },
      h('span', { class: 'home__ornament', 'aria-hidden': 'true' }),
      h('h1', { class: 'home__title', tabindex: '-1' }, S.home.title),
      h('p', { class: 'home__intro' }, S.home.intro)),
    h('div', { class: 'home__new' },
      newBtn,
      h('p', { class: 'home__ready' }, h('strong', S.home.readyLabel + ' '), S.home.ready)),
    ui.section({ title: S.home.listTitle, className: 'home__cards', children: list }),
    open ? otherSection(ctx, open) : null,
    moreSection(ctx));

  if (lastRows) paintList(ctx, list, lastRows);
  fillList(ctx, list);
  return root;
}

async function fillList(ctx, list) {
  let rows = [];
  try { rows = await ctx.store.listCards(); } catch (e) { rows = []; }
  lastRows = rows;
  paintList(ctx, list, rows);
}

function paintList(ctx, list, all) {
  const { app } = ctx;
  const rows = all.filter((r) => !removing.has(r.id));
  const open = app.card;
  if (!rows.length) {
    list.replaceChildren(h('li', { class: 'cardlist__empty' }, S.home.empty));
    return;
  }
  list.replaceChildren(...rows.map((row) => cardRow(ctx, row, !!open && open.id === row.id, list)));
}

function cardRow(ctx, row, isOpen, list) {
  const { ui, app } = ctx;
  const open = app.card;
  const title = isOpen ? deriveTitle(open.state) : row.title;
  const openBtn = ui.button(isOpen ? S.home.continue : S.home.open, {
    kind: isOpen ? 'primary' : 'secondary', iconEnd: 'next', attrs: { 'data-action': 'open', 'data-card': row.id },
  });
  openBtn.addEventListener('click', () => app.openCard(row.id));
  const removeBtn = ui.button(S.home.remove, {
    kind: 'quiet', icon: 'trash', attrs: { 'data-action': 'remove', 'data-card': row.id, 'aria-label': S.home.removeLabel(title) },
  });
  removeBtn.addEventListener('click', () => removeCard(ctx, row, title, list));
  // under the "Open" of another card: switching never deletes the card that is open now
  const switchNote = open && !isOpen ? h('p', { class: 'cardtile__note' }, S.home.switchNote(deriveTitle(open.state))) : null;
  return h('li', { class: ['cardtile', isOpen ? 'is-open' : ''], 'data-card': row.id },
    h('div', { class: 'cardtile__main' },
      h('p', { class: 'cardtile__title' }, title),
      h('p', { class: 'cardtile__meta' },
        h('span', S.home.edited(app.relTime(row.updatedAt))),
        row.published ? h('span', { class: 'badge badge--link' }, ui.icon('check', { size: 14 }), S.home.hasLink) : null,
        isOpen ? h('span', { class: 'badge' }, S.home.current) : null)),
    h('div', { class: 'cardtile__actions' }, openBtn, removeBtn),
    switchNote);
}

async function removeCard(ctx, row, title, list) {
  const { ui, app, store } = ctx;
  // a shaky double tap: the list moves up at once, and the next card's Remove is under the finger
  if (!ui.quietTap('remove')) return;
  if (removing.has(row.id)) return;
  let info = null;
  try { info = await store.loadPublishInfo(row.id); } catch (e) { info = null; }
  const linked = row.published || !!(info && info.slug && !info.pending);
  if (linked) {
    const link = info && typeof info.editUrl === 'string' ? info.editUrl : '';
    const extra = link
      ? ui.linkButton(S.home.sendLink, 'https://wa.me/?text=' + encodeURIComponent(S.home.privateLinkMessage(title, link)), { kind: 'secondary', icon: 'phone' })
      : null;
    const ok = await ui.confirm({
      title: S.home.removeLinkedTitle, message: S.home.removeLinkedText,
      confirmLabel: S.home.removeAnyway, cancelLabel: S.home.keep, danger: true, extra,
    });
    if (!ok) return;
  }
  removing.add(row.id);
  const wasOpen = !!app.card && app.card.id === row.id;
  if (wasOpen) await app.closeCard({ forget: false });
  if (app.view === 'home') app.refresh();
  const handle = ui.undoBar({
    message: S.home.removed(title),
    kind: 'card',
    many: S.home.removedMany,
    onUndo: () => {
      pendingRemovals.delete(row.id);
      removing.delete(row.id);
      if (app.view === 'home') app.refresh();
    },
    onCommit: async () => {
      pendingRemovals.delete(row.id);
      try {
        await store.removeCard(row.id);
        if ((await store.getSetting('currentCard')) === row.id) await store.setSetting('currentCard', undefined);
        await store.setSetting('lastStep:' + row.id, undefined);
      } finally {
        removing.delete(row.id);
      }
    },
  });
  pendingRemovals.set(row.id, handle);
}

function otherSection(ctx, open) {
  const { ui, app, store } = ctx;
  const sender = open.state && open.state.sender;
  const text = sender === 'bride' ? S.home.otherFromBride : sender === 'groom' ? S.home.otherFromGroom : S.home.otherFromCouple;
  const btn = ui.button(S.home.otherButton, { kind: 'secondary', icon: 'copy', attrs: { 'data-action': 'other-family' } });
  btn.addEventListener('click', async () => {
    const c = app.card;
    if (!c) return;
    btn.disabled = true;
    try {
      await app.flushSave();
      const oldTitle = deriveTitle(c.state);
      const newId = await store.copyCard(c.id, otherFamilyCard(c.state));
      await app.openCard(newId, { step: 'couple' });
      ui.toast(S.home.otherDone(oldTitle), { tone: 'ok', ms: 7000 });
    } catch (e) {
      ui.alert(e && e.name === 'StoreError' && typeof e.message === 'string' ? e.message : S.home.copyFailed);
    } finally {
      btn.disabled = false;
    }
  });
  return ui.section({ title: S.home.otherTitle, className: 'home__other', children: [h('p', { class: 'card__hint' }, text), btn] });
}

function moreSection(ctx) {
  const { ui, app } = ctx;
  const actions = app.homeActions;
  if (!actions.length) return null;
  return ui.section({
    title: S.home.moreTitle,
    className: 'home__more',
    children: h('ul', { class: 'actionlist' }, actions.map((a) => {
      const b = ui.button(String(a.label || ''), { kind: 'secondary', icon: typeof a.icon === 'string' ? a.icon : 'plus', attrs: { 'data-action': 'home:' + a.id } });
      b.addEventListener('click', () => {
        try { a.run(app); } catch (e) { setTimeout(() => { throw e; }); }
      });
      return h('li', { class: 'actionlist__item' }, b, a.hint ? h('p', { class: 'actionlist__hint' }, String(a.hint)) : null);
    })),
  });
}
