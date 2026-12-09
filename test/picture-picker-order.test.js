'use strict';
/**
 * "Add a picture" shows its file chooser (12-08, the config agent's walk: on every room and channel the picker area
 * stayed empty). The page lists picture-upload.js before openvibe-shared's ov-upload.js and deferred scripts run in
 * page order, so window.OVUpload is not there when the script first runs; it must wire again once every deferred
 * script has run (DOMContentLoaded). Here the real script runs with OVUpload arriving after it, as in the page.
 *
 *   node test/picture-picker-order.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'picture-upload.js'), 'utf8');
const layout = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'layout.js'), 'utf8');
assert.ok(layout.indexOf("(o.scripts || []).map") < layout.indexOf("ovServe.url('ov-upload.js')"), 'the page scripts come before the upload kit (the case this test is about)');

const listeners = {};
const attrs = {};
const root = {
    getAttribute: (k) => attrs[k] || null,
    setAttribute: (k, v) => { attrs[k] = v; },
    closest: () => form,
};
const form = { querySelector: () => null, addEventListener() {}, getAttribute: () => '/r/x/picture' };
const pickers = [];
const window = {
    addEventListener: (ev, fn) => { (listeners['w:' + ev] = listeners['w:' + ev] || []).push(fn); },
};
const document = {
    querySelectorAll: () => [root],
    addEventListener: (ev, fn) => { (listeners[ev] = listeners[ev] || []).push(fn); },
};
vm.runInNewContext(src, { window, document, XMLHttpRequest: function () {}, FormData: function () {}, location: {} });
assert.strictEqual(pickers.length, 0, 'nothing drawn while the kit is not there');
assert.ok(!attrs['data-ready'], 'and the root is not marked ready, so it can be drawn later');

// ov-upload.js runs (it is later in the page), then DOMContentLoaded fires after every deferred script.
window.OVUpload = { picker: (r, o) => pickers.push(o), progress: () => ({ update() {} }) };
for (const fn of listeners.DOMContentLoaded || []) fn();
assert.strictEqual(pickers.length, 1, 'the file chooser is drawn once the kit is there');
assert.strictEqual(pickers[0].label, 'Choose a picture');
for (const fn of listeners['w:load'] || []) fn();
assert.strictEqual(pickers.length, 1, 'and only once');
console.log('picture picker order: all checks passed');
