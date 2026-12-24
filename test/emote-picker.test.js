'use strict';
/**
 * The network's emote picker in Global's composer (plan-chat-overhaul 12-16: "the network emote picker in Global's
 * composer"): the button in the composer's row, the network's emotes (GET /api/emotes/global) and a tap that
 * puts the code in the message. A custom emote lives on Media, so its picture is an https address and has to be
 * drawn; the picker tells the composer that the draft changed (its Send light follows it) and it never writes past
 * the box's limit; Escape gives the focus back to the button.
 *   node test/emote-picker.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'emote-picker.js'), 'utf8');

// A small fake DOM: the composer's form, its row and the textarea.
function makeDom() {
  const doc = {
    els: {},
    all: [],
    events: [],
    listeners: {},
    focused: null,
    activeElement: null,
    createElement(tag) {
      const e = {
        tag, children: [], attrs: {}, value: '', textContent: '', className: '', id: '', src: '', alt: '', title: '', type: '',
        width: 0, height: 0, hidden: false, selectionStart: 0, handlers: {},
        classList: { add() {}, remove() {} },
        append(...kids) { kids.forEach((k) => { e.children.push(k); k.parent = e; }); },
        insertBefore(k, ref) { const i = e.children.indexOf(ref); e.children.splice(i < 0 ? 0 : i, 0, k); k.parent = e; },
        remove() { if (e.parent) e.parent.children = e.parent.children.filter((c) => c !== e); },
        setAttribute(k, v) { e.attrs[k] = String(v); },
        getAttribute(k) { return k in e.attrs ? e.attrs[k] : null; },
        addEventListener(type, fn) { e.handlers[type] = fn; },
        dispatchEvent(ev) { doc.events.push(ev.type); const fn = e.handlers[ev.type]; if (fn) fn.call(e, ev); return true; },
        contains(n) { return e === n || e.children.some((c) => c.contains(n)); },
        focus() { doc.focused = e; doc.activeElement = e; },
        querySelector(sel) { return doc.els[sel.replace('.', '')] || null; },
      };
      doc.all.push(e);
      return e;
    },
    getElementById(id) {
      if (doc.els[id]) return doc.els[id];
      return doc.all.find((e) => e.id === id) || null;
    },
    addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
  };
  doc.head = doc.createElement('head');
  return doc;
}

const doc = makeDom();
const form = doc.createElement('form'); form.id = 'oc-compose';
const input = doc.createElement('textarea'); input.id = 'oc-input';
input.setAttribute('maxlength', '500');
const row = doc.createElement('div'); row.className = 'oc-compose-row'; row.append(input);
form.append(row);
doc.els['oc-compose'] = form;
doc.els['oc-input'] = input;
doc.els['oc-compose-row'] = row;

const MEDIA = 'https://openvibe.media/emotes/custom-7.png';
let asked = null;
// The network's set, as the picker reads it. A later case makes it large: the global set has no size limit.
const set = {
  emotes: [
    { id: 'ov-wave', code: 'ovWave', url: '/api/emotes/ov/ovWave.svg', width: 28, height: 28, title: 'Wave' },
    { id: 'custom-7', code: 'Kappa', url: 'javascript:alert(1)', width: 32, height: 32 },
    { id: 'custom-9', code: 'Media', url: MEDIA, width: 32, height: 32 },
  ],
};
const fakeFetch = (url) => {
  asked = url;
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ emotes: set.emotes }) });
};

new Function('document', 'fetch', SRC)(doc, fakeFetch);

const flush = () => new Promise((r) => setImmediate(r));

(async () => {
  // The button sits in the composer's row, before the textarea.
  assert.strictEqual(row.children.length, 2, 'the button joins the composer row');
  const btn = row.children[0];
  assert.strictEqual(btn.id, 'oc-emote-btn');
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'false');
  assert.strictEqual(btn.className, 'oc-compose-emote', "the trigger carries the picker's own class");

  // The picker brings its own look (a finger wide), in its own rules.
  const style = doc.getElementById('oc-emote-picker-style');
  assert.ok(style, 'the picker brings its own styles');
  assert.ok(style.textContent.indexOf('min-height:44px') >= 0, 'a choice is at least 44px tall');
  assert.ok(style.textContent.indexOf('.oc-compose-emote') >= 0, 'the trigger is styled too');

  // A tap opens the picker and asks the network for its emotes.
  btn.handlers.click();
  assert.ok(asked && asked.indexOf('/api/emotes/global') >= 0, 'the network emotes are asked for: ' + asked);
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'true');
  await flush();
  const panel = form.children[form.children.length - 1];
  assert.ok(String(panel.className).indexOf('oc-emote-panel') >= 0, 'the picker is open');
  const list = panel.children[0];
  assert.strictEqual(list.children.length, 3, 'every emote is listed');
  const second = list.children[1];
  assert.ok(!second.children.some((c) => c.src && c.src.indexOf('javascript:') === 0), 'no script url is drawn');
  // A custom emote lives on Media: its picture is an https address and has to be drawn.
  const third = list.children[2];
  assert.strictEqual(third.className, 'oc-emote-choice', "a choice is a tile, not the message's inline emote");
  assert.ok(third.children.some((c) => c.src === MEDIA), 'the Media-hosted emote is drawn: '
    + third.children.map((c) => c.src).join(','));

  // A tap on an emote puts its code in the message.
  list.children[0].handlers.click();
  assert.strictEqual(input.value, 'ovWave', 'the code is in the message');
  assert.strictEqual(form.children.indexOf(panel), -1, 'the picker closed');

  // The composer listens for the box's input event (its Send light follows it), so a pick has to tell it.
  let told = 0;
  input.addEventListener('input', () => { told += 1; });
  btn.handlers.click();
  await flush();
  form.children[form.children.length - 1].children[0].children[0].handlers.click();
  assert.strictEqual(told, 1, 'the pick tells the composer the draft changed');

  // A selection is replaced, not kept: the user highlights a word and picks an emote, and the
  // emote takes the place of the word.
  input.value = 'hello world';
  input.selectionStart = 6;
  input.selectionEnd = 11;
  btn.handlers.click();
  await flush();
  const panel2 = form.children[form.children.length - 1];
  panel2.children[0].children[0].handlers.click();
  assert.strictEqual(input.value, 'hello ovWave', 'the selected text is replaced by the code');

  // A caret (no selection) still inserts at the caret.
  input.value = 'ab';
  input.selectionStart = 1;
  input.selectionEnd = 1;
  btn.handlers.click();
  await flush();
  const panel3 = form.children[form.children.length - 1];
  panel3.children[0].children[0].handlers.click();
  assert.strictEqual(input.value, 'aovWaveb', 'a caret inserts at the caret');

  // A selection the browser never reports (its end before its start) must not splice backwards.
  input.value = 'abc';
  input.selectionStart = 2;
  input.selectionEnd = 1;
  btn.handlers.click();
  await flush();
  const panel4 = form.children[form.children.length - 1];
  panel4.children[0].children[0].handlers.click();
  assert.strictEqual(input.value, 'abovWavec', 'a selection that runs backwards inserts at the caret');

  // The box has a limit (Global's composer allows 500 characters): a pick never writes past it, the emote stays
  // whole and nothing the person wrote and did not select is given up. A near-full draft with the caret inside it
  // keeps every character, the picker stays open and says why nothing went in.
  const near = 'a'.repeat(300) + 'TAIL'.repeat(49);   // 496 characters, the caret after the a's
  input.value = near;
  input.selectionStart = 300;
  input.selectionEnd = 300;
  btn.handlers.click();
  await flush();
  const panel5 = form.children[form.children.length - 1];
  const toldBefore = told;
  panel5.children[0].children[0].handlers.click();
  assert.strictEqual(input.value, near, 'a near-full draft keeps its unselected text: ' + input.value.slice(-12));
  assert.strictEqual(told, toldBefore, 'a refused pick does not tell the composer the draft changed');
  assert.notStrictEqual(form.children.indexOf(panel5), -1, 'the picker stays open to say why');
  const refused = panel5.children[panel5.children.length - 1];
  assert.strictEqual(refused.getAttribute('role'), 'status', 'the refusal is a status line');
  assert.strictEqual(refused.textContent, 'No room for ovWave: it takes 6 characters and the message has 4 left.',
    'the picker says why nothing went in');
  // A second refused pick says it again in the same line, not in a new one.
  panel5.children[0].children[0].handlers.click();
  assert.strictEqual(panel5.children.filter((c) => c.className === 'oc-muted oc-emote-full').length, 1, 'one status line');
  btn.handlers.click();   // closes it

  // The same draft at the cap with the caret at its end: refused, nothing cut from the front either.
  input.value = 'a'.repeat(499);
  input.selectionStart = 499;
  input.selectionEnd = 499;
  btn.handlers.click();
  await flush();
  form.children[form.children.length - 1].children[0].children[0].handlers.click();
  assert.strictEqual(input.value, 'a'.repeat(499), 'a full draft is not cut to make room');
  btn.handlers.click();   // closes it

  // An exact fit goes in.
  input.value = 'a'.repeat(250) + 'b'.repeat(244);
  input.selectionStart = 250;
  input.selectionEnd = 250;
  btn.handlers.click();
  await flush();
  form.children[form.children.length - 1].children[0].children[0].handlers.click();
  assert.strictEqual(input.value, 'a'.repeat(250) + 'ovWave' + 'b'.repeat(244), 'an exact fit goes in whole');
  assert.strictEqual(input.value.length, 500);

  // A selection near the cap frees its own room: the selected text is replaced, the rest is kept.
  input.value = 'a'.repeat(488) + 'word' + 'z'.repeat(6);   // 498, the word selected
  input.selectionStart = 488;
  input.selectionEnd = 492;
  btn.handlers.click();
  await flush();
  form.children[form.children.length - 1].children[0].children[0].handlers.click();
  assert.strictEqual(input.value, 'a'.repeat(488) + 'ovWave' + 'z'.repeat(6), 'the selection makes the room, the rest stays');

  // Escape closes the picker and gives the focus back to the button that opened it.
  btn.handlers.click();
  await flush();
  const panel6 = form.children[form.children.length - 1];
  panel6.children[0].children[0].focus();
  doc.listeners.keydown.forEach((fn) => fn({ key: 'Escape' }));
  assert.strictEqual(form.children.indexOf(panel6), -1, 'Escape closes the picker');
  assert.strictEqual(doc.focused, btn, 'the focus goes back to the button');

  // A caret in the box stays in the box: Escape closes the picker, it does not pull the caret away.
  btn.handlers.click();
  await flush();
  const panel7 = form.children[form.children.length - 1];
  input.focus();
  doc.listeners.keydown.forEach((fn) => fn({ key: 'Escape' }));
  assert.strictEqual(doc.focused, input, 'the caret stays in the box');
  assert.strictEqual(form.children.indexOf(panel7), -1, 'the picker is closed');

  // The global set has no size limit, so the picker draws a bounded number of tiles and says how many are left out.
  set.emotes = Array.from({ length: 250 }, (x, i) => ({ id: 'many-' + i, code: 'many' + i, url: '/api/emotes/ov/many' + i + '.svg' }));
  btn.handlers.click();
  await flush();
  const big = form.children[form.children.length - 1];
  const bigList = big.children[0];
  assert.strictEqual(bigList.children.length, 200, 'the panel draws a bounded number of tiles');
  const note = big.children[big.children.length - 1];
  assert.strictEqual(note.textContent, 'and 50 more', 'and it says how many are left out');

  // The panel's own message when the network has no emotes is not an empty paragraph.
  set.emotes = [];
  btn.handlers.click();   // the picker is still open from the case before: this closes it
  await flush();
  btn.handlers.click();   // and this opens it with no emotes at all
  await flush();
  const emptyPanel = form.children[form.children.length - 1];
  assert.strictEqual(emptyPanel.children[0].textContent, 'No emotes yet.', 'the panel says it has no emotes');

  // The Global page loads the picker.
  const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
  assert.ok(pages.indexOf("emote-picker.js") >= 0, 'the Global page loads the picker');

  console.log('emote picker: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
