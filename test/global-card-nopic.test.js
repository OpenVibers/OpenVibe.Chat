'use strict';
/**
 * A card picture that does not load (12-16, UI note #1649: older go-live cards for streams that kept no first frame show
 * a broken picture): one delegated error listener on the feed (capture: image errors do not bubble) drops the picture
 * box, adds oc-ev--nopic to the card and shows the kind's icon; never an inline onerror under the CSP.
 *   node test/global-card-nopic.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
const chat = read('public/web/chat.js');

assert.match(chat, /function evCardNoPic\(img\) \{/, 'the picture failure handler exists');
const fn = /function evCardNoPic\(img\) \{([\s\S]*?)\n  \}/.exec(chat);
assert.ok(fn, 'evCardNoPic body found');
const body = fn[1];
assert.ok(body.includes("img.closest('.oc-ev-pic')") && body.includes("pic.closest('.oc-ev')"), 'finds the picture box and its card');
assert.ok(body.includes("card.classList.add('oc-ev--nopic')"), 'the card becomes a no-picture card');
assert.ok(body.includes("ico.className = 'oc-ev-ico'") && body.includes('EV_ICON[kind]'), 'shows the kind icon');
assert.ok(body.includes('pic.replaceWith(ico)'), 'removes the picture box');

const listener = /if \(feed\) \{\s*feed\.addEventListener\('error', function \(ev\) \{([\s\S]*?)\}, true\);/.exec(chat);
assert.ok(listener, 'one delegated error listener on the feed');
assert.ok(listener[1].includes("t.tagName !== 'IMG'") && listener[1].includes("t.closest('.oc-ev-pic')") && listener[1].includes('evCardNoPic(t)'), 'only event-card pictures, capture phase');
assert.ok(chat.includes('if (img.complete && img.naturalWidth === 0) evCardNoPic(img);'), 'pictures that failed before the script ran are fixed too');

const cards = read('server/web/event-cards.js');
assert.ok(cards.includes('class="oc-ev-pic"') && cards.includes('oc-ev--nopic'), 'the server draws the same card classes');
assert.ok(!/onerror\s*=/.test(cards), 'never an inline onerror (the CSP)');
assert.ok(!/onerror\s*=/.test(chat.slice(chat.indexOf('function evCardNoPic'), chat.indexOf('function evCardNoPic') + 900)), 'no inline onerror in the new handler');
console.log('global-card-nopic: a failed card picture becomes the kind icon');
