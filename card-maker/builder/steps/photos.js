/* PLACEHOLDER (UI-1) — UI-2 replaces this file entirely with the real "photos" step.
   It only shows the step heading (rendered by app.js from `title`) and one plain sentence,
   so that all 7 steps can be reached while the rest of the app is built. */

import { h } from '../util.js';
import { S } from '../strings.js';

/** Step id (SPEC §4.2). */
export const id = 'photos';
/** Name in the step list. */
export const title = S.steps.photos;

/**
 * Renders the placeholder.
 * @param {object} ctx step context (see app.js)
 * @returns {HTMLElement}
 */
export function render(ctx) {
  return ctx.ui.section({
    className: 'card--placeholder',
    children: [h('p', { class: 'placeholder__tag' }, S.placeholder.tag), h('p', { class: 'placeholder__text' }, S.placeholder.photosText)],
  });
}
