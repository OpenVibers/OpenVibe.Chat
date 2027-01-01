'use strict';
/**
 * A name's handle is its data-handle, never a guess from a /@name in its link (plan 06 ID-02, 12-21).
 * After a rename the old /@name can belong to someone else: reading it drew that person's picture beside the line and
 * opened their card on a tap. chat-shell.js now falls back to no handle: the subject's picture where the line has a
 * subject, else the letter, and a tap without a handle follows the name's own link.
 *
 * Checked on the first draw and on a line that arrives later, for: an ordinary renamed member (subject + current
 * handle), a legacy name with only a /@ link (unknown subject), a decorated display name, a real @mention in the text
 * and an announcement (not a person).
 *   node test/name-handle-no-href-guess.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const SHELL = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.js'), 'utf8');
const RENAMED = 'usr_01KKCNDTNGJF6J0A5T9F902Z8A', DECOR = 'usr_01KKCNDTNGJF6J0A5T9F902Z8B';
const T = (m) => `2026-12-21T09:${String(m).padStart(2, '0')}:00.000Z`;
const named = (id, at, inner, attrs, text = 'hi') => `<li class="oc-msg" data-id="${id}"><time class="oc-time" datetime="${at}">x</time> <a class="oc-name"${attrs}>${inner}</a> <span class="oc-text">${text}</span></li>`;
const FEED = [
    // An ordinary member who renamed: the link is by subject, data-handle is today's name.
    named(1, T(1), 'Newname', ` href="https://openvibe.live/u/${RENAMED}" data-subject="${RENAMED}" data-handle="newname"`),
    // Legacy history: only a /@ link, no subject and no data-handle. "oldname" may be someone else now.
    named(2, T(2), 'Oldname', ' href="https://openvibe.live/@oldname"'),
    // A decorated display name: the decoration is not the handle and not the letter.
    named(3, T(3), '<span class="oc-hat">★</span><span class="oc-name-text">Maticus</span>', ` href="https://openvibe.live/u/${DECOR}" data-subject="${DECOR}" data-handle="maticus"`),
    // A real mention in the text is a link of its own, not the author.
    named(4, T(4), 'Newname', ` href="https://openvibe.live/u/${RENAMED}" data-subject="${RENAMED}" data-handle="newname"`, 'hey <a class="oc-mention" href="https://openvibe.live/@oldname">@oldname</a>'),
    // An announcement is not a person.
    `<li class="oc-msg oc-ev-row" data-id="5"><time class="oc-time" datetime="${T(5)}">09:05</time> <a class="oc-ev" href="https://openvibe.live/@oldname"><span class="oc-ev-kick">Live now</span><span class="oc-ev-title">Oldname is live</span></a></li>`,
].join('');

const { window, document } = parseHTML(`<!doctype html><html><body><div data-oc-app class="oc-app"><main class="oc-col-main"><ul class="oc-feed">${FEED}</ul></main></div></body></html>`);
const shown = [];
window.OpenVibeUserCard = { init() {}, show(handle) { shown.push(handle); } };
window.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
const ctx = vm.createContext({ window, document, navigator: { userAgent: 'node' }, location: { href: 'https://openvibe.chat/', pathname: '/' }, console, setTimeout, clearTimeout, MutationObserver: window.MutationObserver, Event: window.Event });
ctx.window = window;
for (const k of ['OpenVibeUserCard', 'matchMedia', 'HTMLDialogElement']) ctx[k] = window[k];
vm.runInContext(SHELL, ctx);

const li = (id) => document.querySelector(`.oc-msg[data-id="${id}"]`);
const av = (id) => li(id).style.getPropertyValue('--av-img') || '';
function tap(id) {
    const name = li(id).querySelector('.oc-name');
    name.getBoundingClientRect = () => ({ left: 10, top: 10, bottom: 30 });
    const ev = new window.Event('click', { bubbles: true, cancelable: true });
    name.dispatchEvent(ev);
    return ev.defaultPrevented;
}

function check(when) {
    assert.ok(av(1).includes(`openvibe.network/avatar/u/${RENAMED}`), `${when}: a renamed member's picture is by subject (${av(1)})`);
    assert.strictEqual(av(2), '', `${when}: a /@ link alone gives no picture, never one by a guessed handle (${av(2)})`);
    assert.strictEqual(li(2).getAttribute('data-initial'), 'O', `${when}: the legacy line keeps its letter`);
    assert.ok(av(3).includes(`openvibe.network/avatar/u/${DECOR}`), `${when}: a decorated name's picture is by subject (${av(3)})`);
    assert.strictEqual(li(3).getAttribute('data-initial'), 'M', `${when}: the letter skips the decoration`);
    assert.ok(!/oldname/.test(av(4)), `${when}: a mention in the text never becomes the author's picture (${av(4)})`);
    assert.strictEqual(av(5), '', `${when}: an announcement has no person's picture`);
}

check('first draw');
shown.length = 0;
assert.strictEqual(tap(1), true, 'a tap on a renamed member opens the card');
assert.strictEqual(tap(2), false, 'a tap on a /@-only name follows its own link');
assert.strictEqual(tap(3), true, 'a tap on a decorated name opens the card');
// #963: a name with a data-handle opens the card by its immutable subject (data-subject), never by the handle a rename
// can hand to someone else; a name without a data-handle still opens no card at all.
assert.deepStrictEqual(shown, [RENAMED, DECOR], `cards only for names with a data-handle, by subject, none for a guessed handle (${JSON.stringify(shown)})`);

// A line that arrives later (the live feed) is grouped the same way.
(async () => {
    const ul = document.querySelector('.oc-feed');
    const tmp = document.createElement('ul');
    tmp.innerHTML = named(6, T(6), 'Oldname', ' href="https://openvibe.live/@oldname?x=1"') + named(7, T(7), 'Newname', ` href="https://openvibe.live/u/${RENAMED}" data-subject="${RENAMED}" data-handle="newname"`);
    while (tmp.firstChild) ul.appendChild(tmp.firstChild);
    await new Promise((ok) => setTimeout(ok, 20));
    assert.ok(li(6).classList.contains('is-first'), 'the new line was grouped');
    check('after an update');
    assert.strictEqual(av(6), '', 'a later /@-only line gets no guessed picture');
    assert.ok(av(7).includes(`openvibe.network/avatar/u/${RENAMED}`), 'a later renamed member is by subject');
    shown.length = 0;
    assert.strictEqual(tap(6), false, 'a later /@-only name follows its own link');
    assert.strictEqual(tap(7), true, 'a later renamed member opens the card');
    assert.deepStrictEqual(shown, [RENAMED], 'only the data-handle card, by its subject');
    console.log('name handle, no href guess: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
