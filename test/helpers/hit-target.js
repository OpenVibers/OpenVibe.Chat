'use strict';
/**
 * Is a measured box a 44 px touch target? It is read twice in the browser:
 *  - the CSS box (cssWidth/cssHeight: the computed width/height made into a border box, unrounded and not touched
 *    by a transform). When the element has one, it must be at least 44 exactly.
 *  - the rectangle on screen (getBoundingClientRect). Chrome lays out in 1/64 px, but a box under a transform
 *    (a card still coming in with a translate) is read back in float32, so a 44 px button can measure
 *    43.99993896484375 (CI, 2026-12-30). Only that coordinate noise is allowed: NOISE is far below a 1/64 px
 *    layout step, so 43.984375 (a real layout one step short) and 43 still fail.
 * An inline element has no CSS box size (its computed width is auto), so only its rectangle is read.
 */
const NOISE = 0.01;

const atLeast = (value, min) => Number.isFinite(value) && value >= min - NOISE;
const cssAtLeast = (value, min) => value == null || (Number.isFinite(value) && value >= min);

function hitTarget(r, min = 44) {
    if (!r) return false;
    return atLeast(r.width, min) && atLeast(r.height, min) && cssAtLeast(r.cssWidth, min) && cssAtLeast(r.cssHeight, min);
}

module.exports = { NOISE, atLeast, hitTarget };
