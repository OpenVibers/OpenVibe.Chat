'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { parseHTML } = require('linkedom');
const shared = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'ov-composer.js'), 'utf8');
const chat = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'composer.js'), 'utf8');

for (const width of [1280, 390]) {
    const { document } = parseHTML('<html><body><form id="oc-compose" data-ovc-compose data-ovc-media="1" action="/send"><textarea name="message"></textarea><button>Send</button></form></body></html>');
    Object.defineProperty(Object.getPrototypeOf(document.createElement('select')), 'value', { configurable: true, get() { return this.getAttribute('value') || ''; }, set(v) { this.setAttribute('value', String(v)); } });
    Object.defineProperty(Object.getPrototypeOf(document.createElement('select')), 'selectedOptions', { configurable: true, get() { return [...this.querySelectorAll('option')].filter(o => o.value === this.value); } });
    Object.getPrototypeOf(document.createElement('div')).getClientRects = () => [0];
    const window = { innerWidth: width, matchMedia: () => ({ matches: width === 390 }), addEventListener() {} };
    const context = {
        document, window, navigator: {}, location: { pathname: '/' }, URL, JSON, Map, Set, console,
        HTMLDialogElement: function () {},
        setTimeout: () => 0, clearTimeout() {},
        getComputedStyle: () => ({ getPropertyValue: () => '', display: 'block' }),
        requestAnimationFrame: (f) => { f(); return 0; },
        localStorage: { getItem: () => null, setItem() {} },
        fetch: async () => { throw new Error('Unexpected outbound call'); },
    };
    vm.runInNewContext(shared, context);
    vm.runInNewContext(chat, context);
    assert.equal(window.OpenVibeNavbar, undefined, 'the embedded fixture has no readable navbar token');
    document.querySelector('.ovc-more').click();
    const add = document.querySelector('.ovc-add, .ovc-add-inline');
    assert.ok(add, 'opening Add displays its chooser');
    for (const title of ['Photos', 'Files']) {
        assert.ok([...add.querySelectorAll('button')].some(b => b.textContent.trim() === title), title + ' appears at ' + width + 'px');
    }
}
console.log('Global Chat’s embedded Add chooser: Photos and Files on desktop and phone');
