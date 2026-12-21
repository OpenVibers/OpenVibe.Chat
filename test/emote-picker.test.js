'use strict';
/**
 * The network's emote picker in Global's composer (plan-chat-overhaul 12-16: "the network emote picker in Global's
 * composer"): the button in the composer's row, the network's emotes (GET /api/emotes/global) and a tap that
 * puts the code in the message.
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
    listeners: {},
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
        contains(n) { return e === n || e.children.indexOf(n) >= 0; },
        focus() { doc.focused = e; },
        querySelector(sel) { return doc.els[sel.replace('.', '')] || null; },
      };
      return e;
    },
    getElementById(id) { return doc.els[id] || null; },
    addEventListener(type, fn) { (doc.listeners[type] = doc.listeners[type] || []).push(fn); },
  };
  return doc;
}

const doc = makeDom();
const form = doc.createElement('form'); form.id = 'oc-compose';
const input = doc.createElement('textarea'); input.id = 'oc-input';
const row = doc.createElement('div'); row.className = 'oc-compose-row'; row.append(input);
form.append(row);
doc.els['oc-compose'] = form;
doc.els['oc-input'] = input;
doc.els['oc-compose-row'] = row;

let asked = null;
const fakeFetch = (url) => {
  asked = url;
  return Promise.resolve({ ok: true, json: () => Promise.resolve({ emotes: [
    { id: 'ov-wave', code: 'ovWave', url: '/api/emotes/ov/ovWave.svg', width: 28, height: 28, title: 'Wave' },
    { id: 'custom-7', code: 'Kappa', url: 'javascript:alert(1)', width: 32, height: 32 },
  ] }) });
};

new Function('document', 'fetch', SRC)(doc, fakeFetch);

const flush = () => new Promise((r) => setImmediate(r));

(async () => {
  // The button sits in the composer's row, before the textarea.
  assert.strictEqual(row.children.length, 2, 'the button joins the composer row');
  const btn = row.children[0];
  assert.strictEqual(btn.id, 'oc-emote-btn');
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'false');

  // A tap opens the picker and asks the network for its emotes.
  btn.handlers.click();
  assert.ok(asked && asked.indexOf('/api/emotes/global') >= 0, 'the network emotes are asked for: ' + asked);
  assert.strictEqual(btn.getAttribute('aria-expanded'), 'true');
  await flush();
  const panel = form.children[form.children.length - 1];
  assert.ok(String(panel.className).indexOf('oc-emote-panel') >= 0, 'the picker is open');
  const list = panel.children[0];
  assert.strictEqual(list.children.length, 2, 'both emotes are listed');
  const second = list.children[1];
  assert.ok(!second.children.some((c) => c.src && c.src.indexOf('javascript:') === 0), 'no script url is drawn');

  // A tap on an emote puts its code in the message.
  list.children[0].handlers.click();
  assert.strictEqual(input.value, 'ovWave', 'the code is in the message');
  assert.strictEqual(form.children.indexOf(panel), -1, 'the picker closed');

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

  // The Global page loads the picker.
  const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
  assert.ok(pages.indexOf("emote-picker.js") >= 0, 'the Global page loads the picker');

  console.log('emote picker: all checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
