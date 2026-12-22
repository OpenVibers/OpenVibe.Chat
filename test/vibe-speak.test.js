'use strict';
/**
 * Read aloud on Vibe's chat page (plan new 141; public/web/vibe-speak.js with openvibe-shared ov-speak.js's choice and
 * voices). The page offers it hidden until the script runs; the script, run here with the real shared ov-speak.js, a
 * stand-in browser voice and a stand-in Frame:
 *   - is off until the person turns it on; the choice is ov:speak in this browser, for OpenVibe.Chat only, and says so;
 *   - reads only answers that finish after the page opened, once each, never the person's own words;
 *   - reads a speaker's name first when it is not Vibe;
 *   - offers this device's voice by default, and claims the words stay on the device only for a voice the browser
 *     says is local; OpenVibe voices only to someone signed in, with the cost said;
 *   - shows the stop speaker only while reading; Stop, off and leaving the page stop it, in either order with what
 *     comes next, and a stopped reading never speaks, ends the current one or empties its queue;
 *   - reads a new chat's first answer, and one finished answer of models side by side once they are all done.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('vibe speak');
const SPEAK_JS = fs.readFileSync(require.resolve('openvibe-shared/ov-speak'), 'utf8');
const PAGE_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'vibe-speak.js'), 'utf8');
const VIBE_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'vibe.js'), 'utf8');
const LOCAL = { name: 'Daniel (English)', lang: 'en-GB', localService: true };
let h, ann, room, html, startHtml;
const tick = () => new Promise((r) => setImmediate(r));

t('the chat page offers read aloud, hidden and off until its script runs', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    room = await require('../server/rooms/vibe').createRoom(h.live.users.get(ann.id), 'Plan dinner');
    const r = await fetch(`${h.base}/vibe/${room.slug}`, { headers: { cookie: `ov_token=${ann.token}` } });
    html = await r.text();
    assert.equal(r.status, 200, html.slice(0, 300));
    assert.match(html, /<fieldset class="vb-speak" data-vb-speak hidden>/);
    assert.match(html, /<input type="checkbox" data-vb-speak-on>/, 'unchecked: off by default');
    assert.match(html, /data-vb-speak-stop aria-label="Stop reading aloud" title="Stop reading aloud" hidden>/);
    assert.match(html, /<script src="\/shared\/ov-speak\.js[^"]*" defer><\/script>\n<script src="\/web\/vibe-speak\.js\?v=[0-9a-f]{10}" defer>/);
    const shared = await fetch(`${h.base}${/src="(\/shared\/ov-speak\.js[^"]*)"/.exec(html)[1]}`);
    assert.equal(shared.status, 200, 'the shared engine is served');
});

/** The page's speak box in a fresh window, with a browser voice and a Frame that record what they are asked. */
function mount({ signedIn = true, store = {}, latest = 10, voices = [LOCAL], page = html } = {}) {
    const box = /<fieldset class="vb-speak"[\s\S]*?<\/fieldset>/.exec(page)[0];
    const stop = /<button type="button" class="ovt-btn vb-speak-stop"[\s\S]*?<\/button>/.exec(page)[0];
    const dom = parseHTML(`<html><body><div id="vb">${stop}${box}</div></body></html>`);
    const document = dom.document;
    // The page's window: an event target of its own (linkedom's will not take a navigator or a voice).
    const window = Object.assign(new EventTarget(), { Event: dom.window.Event, DomCustomEvent: dom.window.CustomEvent });
    const said = [], spoken = [], cancelled = [], fetches = [], audios = [];
    let cancels = 0;
    window.__OV_PAGE = { chat: { view: 'vibe', room: 'v-000000000000', latest, signedIn } };
    window.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
    window.navigator = { language: 'en-US' };
    window.SpeechSynthesisUtterance = function (text) { this.text = text; };
    window.speechSynthesis = {
        getVoices: () => voices,
        speak(u) { said.push(u.text); spoken.push(u); },
        // As a browser does: the voice goes quiet now, and the utterances it dropped say they ended a moment later.
        cancel() { cancels += 1; cancelled.push(...spoken.splice(0)); },
    };
    // The Frame's POST /speech: each answer is a promise the test settles; the sound is a blob named by its words.
    const frame = (url, init) => {
        let settle, fail;
        const text = JSON.parse(init.body).text;
        const p = new Promise((res, rej) => { settle = res; fail = rej; });
        const call = { url, text, init, aborted: false, ok: () => settle({ ok: true, blob: async () => ({ words: text }) }), fail: (e) => fail(e) };
        if (init.signal) init.signal.addEventListener('abort', () => { call.aborted = true; });
        fetches.push(call);
        return p;
    };
    function Audio(src) { this.src = src; this.paused = false; audios.push(this); }
    Audio.prototype.play = function () { return Promise.resolve(); };
    Audio.prototype.pause = function () { this.paused = true; };
    window.Audio = Audio;
    const urls = { createObjectURL: (b) => `blob:${b.words}`, revokeObjectURL() {} };
    const sandbox = { window, document, CustomEvent, setTimeout: () => 0, clearTimeout() {}, URL: urls, Audio, AbortController, fetch: frame };
    vm.runInNewContext(SPEAK_JS, sandbox);
    vm.runInNewContext(PAGE_JS, sandbox);
    const $ = (sel) => document.querySelector(sel);
    // As a person picks: the box ticked, or the option chosen (linkedom's select reads its selected option).
    const change = (el, value) => {
        if (typeof value === 'boolean') el.checked = value;
        else el.querySelector(`option[value="${value}"]`).selected = true;
        el.dispatchEvent(new window.Event('change'));
    };
    const answer = (m) => $('#vb').dispatchEvent(new window.DomCustomEvent('vb-answer', { detail: m }));
    const finish = async () => { const now = spoken.splice(0); now.forEach((u) => u.onend()); await tick(); };
    // The utterances a Stop dropped end late: the browser's word that they are over.
    const oldEnd = async () => { const now = cancelled.splice(0); now.forEach((u) => u.onerror && u.onerror()); await tick(); };
    const tap = () => $('[data-vb-speak-stop]').dispatchEvent(new window.Event('click'));
    const stopShown = () => !$('[data-vb-speak-stop]').hidden;
    return { window, $, said, change, answer, finish, oldEnd, tap, stopShown, store, fetches, audios, cancels: () => cancels };
}
const vibe = (id, message) => ({ id, ai_member_id: 1, display_name: 'Vibe', message });

t('off until turned on; then only new, finished answers, once each, Vibe unnamed and others named', async () => {
    const p = mount();
    assert.equal(p.$('[data-vb-speak]').hidden, false, 'the script shows it');
    assert.equal(p.$('[data-vb-speak-on]').checked, false);
    p.answer(vibe(11, 'Not while it is off.'));
    assert.deepEqual(p.said, [], 'off: nothing is read');

    p.change(p.$('[data-vb-speak-on]'), true);
    assert.equal(JSON.parse(p.store['ov:speak']).on, true, 'the choice is saved');
    p.answer(vibe(9, 'From the history.'));
    p.answer({ id: 12, user_id: 3, message: 'My own words.' });
    assert.deepEqual(p.said, [], 'neither the history nor the person is read');

    p.answer(vibe(13, '**Rice** and [greens](https://example.com/greens).'));
    p.answer(vibe(13, '**Rice** and [greens](https://example.com/greens).'));
    await tick();
    assert.deepEqual(p.said, ['Rice and greens.'], 'read once, as words');
    assert.equal(p.stopShown(), true, 'the stop speaker shows while it reads');
    await p.finish();
    assert.equal(p.stopShown(), false);

    p.answer({ id: 14, ai_member_id: 2, display_name: 'Codes', message: 'The tests pass.' });
    await tick();
    assert.deepEqual(p.said.slice(1), ['Codes: The tests pass.'], 'another speaker is named first');
    p.tap();
    assert.ok(p.cancels() >= 1, 'a tap on the speaker stops it');
    assert.equal(p.stopShown(), false);

    p.answer(vibe(15, 'One more.'));
    await tick();
    const before = p.cancels();
    p.change(p.$('[data-vb-speak-on]'), false);
    assert.ok(p.cancels() > before, 'turning it off stops it');
    p.answer(vibe(16, 'Silent again.'));
    await tick();
    assert.ok(!p.said.includes('Silent again.'));
});

t('stop-off-leave-both-orders: a stopped reading neither ends the next one nor speaks, and leaving stops it', async () => {
    // Stop, then a second answer, then the first one's late end: the second still reads, the speaker stays, and a third
    // waits its turn instead of reading over it.
    let p = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) } });
    p.answer(vibe(11, 'First.'));
    await tick();
    p.tap();
    assert.equal(p.stopShown(), false, 'Stop hides the speaker');
    p.answer(vibe(12, 'Second.'));
    await tick();
    await p.oldEnd();
    assert.equal(p.stopShown(), true, 'the old reading\'s end does not end the new one');
    p.answer(vibe(13, 'Third.'));
    await tick();
    assert.deepEqual(p.said, ['First.', 'Second.'], 'the third waits: never two readings at once');
    await p.finish();
    assert.deepEqual(p.said, ['First.', 'Second.', 'Third.'], 'then it is read, in order');
    await p.finish();
    assert.equal(p.stopShown(), false);

    // The other order: the old end first, then the second answer.
    p = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) } });
    p.answer(vibe(11, 'First.'));
    await tick();
    p.tap();
    await p.oldEnd();
    p.answer(vibe(12, 'Second.'));
    await tick();
    assert.equal(p.stopShown(), true);
    assert.deepEqual(p.said, ['First.', 'Second.']);

    // Off, on again, a new answer, then the old end: the same.
    p = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) } });
    p.answer(vibe(11, 'First.'));
    await tick();
    p.change(p.$('[data-vb-speak-on]'), false);
    p.change(p.$('[data-vb-speak-on]'), true);
    p.answer(vibe(12, 'Second.'));
    await tick();
    await p.oldEnd();
    assert.equal(p.stopShown(), true, 'turning it off and on: the old end does not end the new one');

    // Leaving the page stops it, before or after the next answer, and nothing more is read for it.
    p = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) } });
    p.answer(vibe(11, 'First.'));
    await tick();
    const before = p.cancels();
    p.window.dispatchEvent(new Event('pagehide'));
    assert.ok(p.cancels() > before, 'leaving stops the voice');
    assert.equal(p.stopShown(), false);
    p.answer(vibe(12, 'After leaving.'));
    await tick();
    assert.deepEqual(p.said, ['First.'], 'a page that was left reads nothing');
    p = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) } });
    p.answer(vibe(11, 'First.'));
    await tick();
    p.tap();
    p.answer(vibe(12, 'Second.'));
    await tick();
    p.window.dispatchEvent(new Event('pagehide'));
    await p.oldEnd();
    p.answer(vibe(13, 'Third.'));
    await tick();
    assert.deepEqual(p.said, ['First.', 'Second.'], 'leaving after Stop: the queue goes with it');
    assert.equal(p.stopShown(), false);

    // OpenVibe voices: a reading stopped while its sound was asked for never plays it, and its late failure neither
    // empties the queue nor shows its error.
    p = mount({ store: { 'ov:speak': JSON.stringify({ on: true, engine: 'openvibe' }) } });
    p.answer(vibe(11, 'First.'));
    await tick();
    assert.equal(p.fetches.length, 1);
    p.tap();
    assert.equal(p.fetches[0].aborted, true, 'the stopped sound is no longer asked for');
    p.answer(vibe(12, 'Second.'));
    p.answer(vibe(13, 'Third.'));
    await tick();
    assert.deepEqual(p.fetches.map((f) => f.text), ['First.', 'Second.']);
    p.fetches[0].ok();
    await tick();
    assert.deepEqual(p.audios.map((a) => a.src), [], 'the stopped reading plays nothing');
    assert.equal(p.stopShown(), true);
    p.fetches[1].ok();
    await tick(); await tick();
    assert.deepEqual(p.audios.map((a) => a.src), ['blob:Second.']);
    p.audios[0].onended();
    await tick(); await tick();
    assert.deepEqual(p.fetches.map((f) => f.text), ['First.', 'Second.', 'Third.'], 'the third is still read');

    p = mount({ store: { 'ov:speak': JSON.stringify({ on: true, engine: 'openvibe' }) } });
    p.answer(vibe(11, 'First.'));
    await tick();
    p.tap();
    p.answer(vibe(12, 'Second.'));
    p.answer(vibe(13, 'Third.'));
    await tick();
    p.fetches[0].fail(new Error('The voice did not answer (500)'));
    await tick(); await tick();
    assert.equal(p.stopShown(), true, 'the stopped reading\'s failure is not this one\'s');
    assert.doesNotMatch(p.$('[data-vb-speak-note]').textContent, /did not answer/);
    p.fetches[1].ok();
    await tick(); await tick();
    p.audios[0].onended();
    await tick(); await tick();
    assert.deepEqual(p.fetches.map((f) => f.text), ['First.', 'Second.', 'Third.'], 'its queue is kept');
});

t('new-room-and-comparison: a new chat\'s first answer, and one answer of models side by side once they end', async () => {
    // Signed in, the start page carries the box (hidden until the script shows it); a guest's has none.
    const r = await fetch(`${h.base}/vibe`, { headers: { cookie: `ov_token=${ann.token}` } });
    startHtml = await r.text();
    assert.equal(r.status, 200);
    assert.match(startHtml, /<details class="vb-actions" data-vb-speak-menu hidden>/);
    assert.match(startHtml, /<fieldset class="vb-speak" data-vb-speak hidden>/);
    assert.match(startHtml, /<script src="\/web\/vibe-speak\.js\?v=[0-9a-f]{10}" defer>/);
    const guest = await (await fetch(`${h.base}/vibe`)).text();
    assert.doesNotMatch(guest, /data-vb-speak|vibe-speak\.js/, 'a guest asks without a chat: nothing to read');

    // The new chat: nothing was there when the page opened, so its first answer is read.
    const p = mount({ page: startHtml, latest: 0, store: { 'ov:speak': JSON.stringify({ on: true }) } });
    p.answer(vibe(1, 'Hello there.'));
    p.answer(vibe(1, 'Hello there.'));
    await tick();
    assert.deepEqual(p.said, ['Hello there.'], 'read once');
    await p.finish();

    // Models side by side: vibe.js hands over one finished answer once every model is done, only for a comparison
    // still being written when the page opened.
    const db = require('../server/db/database');
    const user = h.live.users.get(ann.id);
    const asked = await require('../server/rooms/rooms').post(room, user, 'Which is faster?', { ai: false });
    const done = await require('../server/rooms/rooms').post(room, user, 'And which is cheaper?', { ai: false });
    for (const [i, model] of ['openai/gpt-x', 'acme/fast-1'].entries()) {
        await db.run('INSERT INTO vibe_model_turns (message_id, room_id, model, position) VALUES (?, ?, ?, ?)', [asked.id, room.id, model, i]);
        await db.run("INSERT INTO vibe_model_turns (message_id, room_id, model, position, status, text) VALUES (?, ?, ?, ?, 'finished', 'Old.')", [done.id, room.id, model, i]);
    }
    const page = await (await fetch(`${h.base}/vibe/${room.slug}`, { headers: { cookie: `ov_token=${ann.token}` } })).text();
    const dom = parseHTML(page);
    const app = dom.document.getElementById('vb');
    // As GET /api/vibe/chat sends them: each answer names its model, in the tabs' order.
    const named = (fn) => (wrap, m) => fn(wrap, { ...m, answers: m.answers.map((x, i) => ({ model: ['openai/gpt-x', 'acme/fast-1'][i], ...x })) });
    const handed = [];
    app.addEventListener('vb-answer', (e) => handed.push(e.detail));
    const block = VIBE_JS.slice(VIBE_JS.indexOf('    var comparing = {};'), VIBE_JS.indexOf('    function refreshCompare() {'));
    assert.ok(block.includes('function compareEnded('), 'vibe.js hands over an ended comparison');
    const run = named(vm.runInNewContext(`(function () { ${block}; return compareEnded; })()`, {
        app, compareRows: app.querySelectorAll('[data-vb-question]'), CustomEvent: dom.window.CustomEvent,
        modelLabel: (id) => String(id).split('/').pop(),
    }));
    const wrapOf = (id) => app.querySelector(`[data-vb-question="${id}"]`);
    const ans = (status, text = '') => ({ status, text });
    run(wrapOf(asked.id), { id: asked.id, answers: [ans('finished', 'GPT says fast.'), ans('writing')] });
    assert.deepEqual(handed, [], 'not while a model still writes');
    wrapOf(asked.id).querySelector('[data-vb-tab="1"]').classList.add('is-active');
    wrapOf(asked.id).querySelector('[data-vb-tab="0"]').classList.remove('is-active');
    run(wrapOf(asked.id), { id: asked.id, answers: [ans('finished', 'GPT says fast.'), ans('finished', 'Acme says cheap.')] });
    run(wrapOf(asked.id), { id: asked.id, answers: [ans('finished', 'GPT says fast.'), ans('finished', 'Acme says cheap.')] });
    run(wrapOf(done.id), { id: done.id, answers: [ans('finished', 'Old.'), ans('finished', 'Old.')] });
    assert.deepEqual(handed.map((d) => [d.compare, d.model, d.message]), [[Number(asked.id), 'fast-1', 'Acme says cheap.']],
        'one: the open tab\'s, once; never a comparison that ended before the page opened');

    // The open tab failed: the first finished one. All failed: none.
    const failedFirst = await require('../server/rooms/rooms').post(room, user, 'Third?', { ai: false });
    const allFailed = await require('../server/rooms/rooms').post(room, user, 'Fourth?', { ai: false });
    for (const [i, model] of ['openai/gpt-x', 'acme/fast-1'].entries()) {
        await db.run('INSERT INTO vibe_model_turns (message_id, room_id, model, position) VALUES (?, ?, ?, ?)', [failedFirst.id, room.id, model, i]);
        await db.run('INSERT INTO vibe_model_turns (message_id, room_id, model, position) VALUES (?, ?, ?, ?)', [allFailed.id, room.id, model, i]);
    }
    const page2 = await (await fetch(`${h.base}/vibe/${room.slug}`, { headers: { cookie: `ov_token=${ann.token}` } })).text();
    const dom2 = parseHTML(page2);
    const app2 = dom2.document.getElementById('vb');
    const handed2 = [];
    app2.addEventListener('vb-answer', (e) => handed2.push(e.detail));
    const run2 = named(vm.runInNewContext(`(function () { ${block}; return compareEnded; })()`, {
        app: app2, compareRows: app2.querySelectorAll('[data-vb-question]'), CustomEvent: dom2.window.CustomEvent,
        modelLabel: (id) => String(id).split('/').pop(),
    }));
    run2(app2.querySelector(`[data-vb-question="${failedFirst.id}"]`), { id: failedFirst.id, answers: [ans('failed'), ans('finished', 'Acme answers.')] });
    run2(app2.querySelector(`[data-vb-question="${allFailed.id}"]`), { id: allFailed.id, answers: [ans('failed'), ans('failed')] });
    assert.deepEqual(handed2.map((d) => d.message), ['Acme answers.']);

    // vibe-speak.js reads what it was handed, once, named by its model; never while it is off.
    const q = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) } });
    q.answer(handed[0]);
    q.answer(handed[0]);
    await tick();
    assert.deepEqual(q.said, ['fast-1: Acme says cheap.']);
    const off = mount();
    off.answer(handed2[0]);
    await tick();
    assert.deepEqual(off.said, []);
});

t('voice-and-pref-metadata: the words stay on the device only with a local voice; the choice is this site\'s, and says so', async () => {
    // The box says where the choice lives: this browser, OpenVibe.Chat only.
    for (const page of [html, startHtml]) {
        const box = /<fieldset class="vb-speak"[\s\S]*?<\/fieldset>/.exec(page)[0];
        assert.match(box, /Saved in this browser for OpenVibe\.Chat only\. Other OpenVibe sites, like OpenVibe\.Codes and OpenVibe\.Actor, have their own setting\./);
    }
    const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'vibe-pages.js'), 'utf8');
    for (const [name, src] of [['vibe-speak.js', PAGE_JS], ['vibe-pages.js', pages]]) {
        assert.doesNotMatch(src, /turns it on in the other|the same choice as the network's sessions/, `${name} claims no network-wide choice`);
        assert.doesNotMatch(src, /the words stay on the device\)|\(free, the words stay/, `${name} claims no blanket local voice`);
    }

    // A voice the browser says is local: the words never leave the device.
    const store = {};
    const p = mount({ store, voices: [LOCAL, { name: 'Google US English', lang: 'en-US', localService: false }] });
    const engine = p.$('[data-vb-speak-engine]');
    const voiceSel = p.$('[data-vb-speak-voice]');
    const voices = () => Array.from(voiceSel.options).map((o) => o.value);
    const note = () => p.$('[data-vb-speak-note]').textContent;
    assert.equal(engine.value, 'device', 'this device by default');
    assert.deepEqual(voices(), ['', 'Daniel (English)', 'Google US English'], 'the device default first, then this browser\'s voices');
    assert.doesNotMatch(note(), /never leave/, 'the browser does not say which voice is its default: no promise');
    p.change(voiceSel, 'Daniel (English)');
    assert.match(note(), /this voice is on this device, and the words never leave it/);
    // An online voice: the note says the words go out.
    p.change(voiceSel, 'Google US English');
    assert.doesNotMatch(note(), /never leave/);
    assert.match(note(), /online: your browser sends the words to its maker/);
    // The browser's default voice decides when none is picked.
    const def = mount({ voices: [{ ...LOCAL, default: true }] });
    assert.match(def.$('[data-vb-speak-note]').textContent, /never leave it/);
    const defOnline = mount({ voices: [{ name: 'Google US English', lang: 'en-US', localService: false, default: true }] });
    assert.match(defOnline.$('[data-vb-speak-note]').textContent, /this voice is online/);

    // OpenVibe voices: their cost said, the choice kept for the next page.
    p.change(engine, 'openvibe');
    assert.equal(JSON.parse(store['ov:speak']).engine, 'openvibe');
    assert.equal(voices()[0], 'gc_wave_queen', 'OpenVibe\'s voices');
    assert.match(note(), /paid by the character from your free AI, then your Vibes/);
    p.change(p.$('[data-vb-speak-rate]'), '1.25');
    const again = mount({ store });
    assert.deepEqual([again.$('[data-vb-speak-engine]').value, again.$('[data-vb-speak-rate]').value], ['openvibe', '1.25'], 'the choice is kept');

    // A guest cannot pick a paid voice, and one saved earlier in this browser is not used: the device reads, free.
    const guest = mount({ signedIn: false, store: { 'ov:speak': JSON.stringify({ on: true, engine: 'openvibe' }) } });
    assert.equal(guest.$('[data-vb-speak-engine] option[value="openvibe"]').disabled, true, 'a guest cannot pick a paid voice');
    assert.equal(guest.$('[data-vb-speak-engine]').value, 'device');
    guest.answer(vibe(11, 'Free words.'));
    await tick();
    assert.deepEqual(guest.fetches, [], 'nothing is asked of the paid voices');
    assert.deepEqual(guest.said, ['Free words.']);
    guest.change(guest.$('[data-vb-speak-engine]'), 'openvibe');
    assert.equal(JSON.parse(guest.store['ov:speak']).engine, 'device');
});

t('vibe.js tells it of a finished answer only', () => {
    const add = VIBE_JS.slice(VIBE_JS.indexOf('  function add(m) {'), VIBE_JS.indexOf('  function vibeActions('));
    const ai = add.slice(add.indexOf('if (m.ai_member_id) {'), add.indexOf('} else {'));
    assert.match(ai, /fillAnswer\(botOf\(li\), m\);\n[^\n]*\n\s*try \{ app\.dispatchEvent\(new CustomEvent\('vb-answer', \{ detail: m \}\)\); \} catch \(e\) \{\}/);
    assert.equal((VIBE_JS.match(/'vb-answer'/g) || []).length, 2, 'a finished answer, and an ended comparison; never while it is written (room_ai_delta)');
    assert.doesNotMatch(VIBE_JS.slice(VIBE_JS.indexOf('function streamText('), VIBE_JS.indexOf('function notice(')), /vb-answer/);
});

t.run(async () => { if (h && h.close) await h.close(); });
