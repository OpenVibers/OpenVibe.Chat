'use strict';
// The 44 px touch-target check the Chrome layout tests share (helpers/hit-target.js): float32 noise from a box read
// under a transform passes, a box really short of 44 px still fails, and the unrounded CSS box is held to 44 exactly.
const assert = require('node:assert/strict');
const { NOISE, atLeast, hitTarget } = require('./helpers/hit-target');

const reply = (width, height, css = {}) => ({ x: 8, y: 1000, width, height, right: 8 + width, bottom: 1000 + height, ...css });

// CI 2026-12-30, global-toolbar-chrome at 360 light: the 44 px Reply on a 284 px live preview, its card still under
// ovlc-in's translate, read back as 43.99993896484375 tall.
assert.equal(hitTarget(reply(44, 43.99993896484375, { cssWidth: 44, cssHeight: 44 })), true, 'float32 noise on a 44 px CSS box passes');
assert.equal(hitTarget(reply(44, 43.99993896484375)), true, 'the same rectangle without a CSS box (inline element) passes');
assert.equal(hitTarget(reply(44, 44, { cssWidth: 44, cssHeight: 44 })), true, '44 × 44 passes');
assert.equal(hitTarget(reply(96, 48, { cssWidth: 96, cssHeight: 48 })), true, 'larger passes');

assert.equal(hitTarget(reply(44, 43, { cssWidth: 44, cssHeight: 43 })), false, '43 px tall fails');
assert.equal(hitTarget(reply(43, 44, { cssWidth: 43, cssHeight: 44 })), false, '43 px wide fails');
assert.equal(hitTarget(reply(44, 43)), false, '43 px fails without a CSS box too');
assert.equal(hitTarget(reply(44, 44 - 1 / 64, { cssWidth: 44, cssHeight: 44 - 1 / 64 })), false, 'one 1/64 px layout step short fails');
assert.equal(hitTarget(reply(44, 44 - 1 / 64)), false, 'one layout step short fails on the rectangle alone');
assert.equal(hitTarget(reply(44, 44, { cssWidth: 44, cssHeight: 43.99993896484375 })), false, 'the CSS box gets no tolerance');
assert.equal(hitTarget(reply(44, 43.5, { cssWidth: 44, cssHeight: 44 })), false, 'a rectangle half a pixel short fails even on a 44 px CSS box');
assert.equal(hitTarget(null), false, 'no box is no target');
assert.equal(hitTarget(reply(NaN, 44)), false, 'an unreadable box is no target');
assert.ok(NOISE < 1 / 64, 'the tolerance stays under one layout step');

// Edge comparisons (Reply inside its card, above the caption) take the same noise and nothing more.
assert.equal(atLeast(1020 - 0.00006103515625, 1020), true, 'a float32 hair above the edge');
assert.equal(atLeast(1019, 1020), false, 'a pixel over the edge');
assert.equal(atLeast(1020 - 1 / 64, 1020), false, 'a layout step over the edge');

console.log('hit-target: 44 px passes with float32 noise, 43 px and one 1/64 step short fail, the CSS box is exact');
