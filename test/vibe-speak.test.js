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
const MD_JS = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'vibe-md.js'), 'utf8');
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

/** A Network token as the browser holds it: a JWT whose payload names the account. */
const jwt = (sub, n = 0) => ['eyJhbGciOiJSUzI1NiJ9', Buffer.from(JSON.stringify({ sub, iat: 1000 + n })).toString('base64url'), `sig${n}`].join('.');

/** The page's speak box in a fresh window, with a browser voice and a Frame that record what they are asked. */
function mount({ signedIn = true, store = {}, latest = 10, voices = [LOCAL], page = html, refuse = false, type = 'audio/mpeg', locks = null, timers = null, jar = signedIn ? { cookie: `ov_token=${jwt('usr_ann')}` } : null } = {}) {
    const box = /<fieldset class="vb-speak"[\s\S]*?<\/fieldset>/.exec(page)[0];
    const stop = /<button type="button" class="ovt-btn vb-speak-stop"[\s\S]*?<\/button>/.exec(page)[0];
    const dom = parseHTML(`<html><body><div id="vb">${stop}${box}</div></body></html>`);
    const document = dom.document;
    // The browser's cookies (ov_token is readable by the page): a jar the test may change, as another tab would.
    if (jar) Object.defineProperty(document, 'cookie', { configurable: true, get: () => jar.cookie || '' });
    // The page's window: an event target of its own (linkedom's will not take a navigator or a voice).
    const window = Object.assign(new EventTarget(), { Event: dom.window.Event, DomCustomEvent: dom.window.CustomEvent });
    const said = [], spoken = [], cancelled = [], fetches = [], audios = [];
    let cancels = 0;
    window.__OV_PAGE = { chat: { view: 'vibe', room: 'v-000000000000', latest, signedIn } };
    window.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
    window.navigator = { language: 'en-US' };
    window.atob = atob;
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
        const call = { url, text, init, aborted: false, ok: () => settle({ ok: true, headers: new Headers({ 'content-type': type }), blob: async () => ({ words: text }) }), fail: (e) => fail(e) };
        if (init.signal) init.signal.addEventListener('abort', () => { call.aborted = true; });
        fetches.push(call);
        return p;
    };
    function Audio(src) { this.src = src; this.paused = false; audios.push(this); }
    // A browser that refuses sound without a tap on the page answers play() with NotAllowedError.
    Audio.prototype.play = function () { return refuse ? Promise.reject(Object.assign(new Error('play() needs a gesture'), { name: 'NotAllowedError' })) : Promise.resolve(); };
    Audio.prototype.pause = function () { this.paused = true; };
    window.Audio = Audio;
    const revoked = [];
    const urls = { createObjectURL: (b) => `blob:${b.words}`, revokeObjectURL(u) { revoked.push(u); } };
    // Another tab of this browser shares the store and the locks (navigator.locks: one holder at a time per name).
    if (locks) window.navigator.locks = locks;
    const later = timers ? (fn, ms) => { timers.push({ fn, ms }); return timers.length; } : () => 0;
    const sandbox = { window, document, CustomEvent, setTimeout: later, clearTimeout() {}, URL: urls, Audio, AbortController, fetch: frame };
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
    return { window, $, said, spoken, change, answer, finish, oldEnd, tap, stopShown, store, fetches, audios, revoked, cancels: () => cancels };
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
    const block = VIBE_JS.slice(VIBE_JS.indexOf('    var pendingCompare = {};'), VIBE_JS.indexOf('    function refreshCompare() {'));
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

// Three sentences of about 150 characters: three pieces, three paid requests.
const LONG = ['The first sentence runs on for a while so that it fills most of one piece of speech, as a long answer from Vibe would do on a busy day.',
    'The second sentence does the same, long enough that it cannot share a piece with the first one, and it is charged on its own when it is read.',
    'The third sentence ends the answer, and it is the last of the pieces that a person would pay for if every one of them was asked for and read.'].join(' ');
const PAID = { 'ov:speak': JSON.stringify({ on: true, engine: 'openvibe' }) };
/** navigator.locks as a browser has it: one holder of a name at a time, across this browser's tabs, in order. */
function sharedLocks() {
    const tails = new Map();
    return { request(name, fn) { const run = (tails.get(name) || Promise.resolve()).then(() => fn({ name })); tails.set(name, run.catch(() => {})); return run; } };
}
const settle = async () => { for (let i = 0; i < 6; i++) await tick(); };

t('paid-sound-refused: a sound the browser holds back stops the paid reading at once and says why, until a tap', async () => {
    const p = mount({ store: { ...PAID }, refuse: true });
    p.answer(vibe(11, LONG));
    await settle();
    assert.equal(p.fetches.length, 1);
    p.fetches[0].ok();
    await settle();
    assert.equal(p.audios.length, 1, 'the first sound was tried');
    assert.ok(p.fetches.length <= 2, 'no piece is asked for after the browser refused the sound');
    if (p.fetches[1]) { assert.equal(p.fetches[1].aborted, true, 'the piece asked for ahead is let go'); p.fetches[1].ok(); }
    await settle();
    assert.ok(p.fetches.length <= 2, 'nothing more is paid for an answer nobody can hear');
    assert.match(p.$('[data-vb-speak-note]').textContent, /tap/i, 'the note says how to let it read');
    assert.equal(p.stopShown(), false);
    // Until the person taps the page, the next answer is not paid for either.
    const asked = p.fetches.length;
    p.answer(vibe(12, 'Second.'));
    await settle();
    assert.equal(p.fetches.length, asked, 'held back: the next answer asks for nothing');
    p.window.dispatchEvent(new Event('pointerdown'));
    p.answer(vibe(13, 'Third.'));
    await settle();
    assert.deepEqual(p.fetches.slice(asked).map((f) => f.text), ['Third.'], 'after a tap it reads again');

    // This device's voice refused the same way (Chrome: an utterance before any tap ends with "not-allowed").
    const d = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) } });
    d.answer(vibe(11, LONG));
    await settle();
    assert.equal(d.said.length, 1);
    d.spoken[0].onerror({ error: 'not-allowed' });
    await settle();
    assert.equal(d.said.length, 1, 'the other pieces are not thrown at a voice that refuses');
    assert.match(d.$('[data-vb-speak-note]').textContent, /tap/i);
    d.answer(vibe(12, 'Second.'));
    await settle();
    assert.equal(d.said.length, 1);
    d.window.dispatchEvent(new Event('keydown'));
    d.answer(vibe(13, 'Third.'));
    await settle();
    assert.deepEqual(d.said.slice(1), ['Third.']);
});

t('paid-voice-answers-otherwise: a non-sound answer, a sound that will not play, or no answer in time stops the paid reading', async () => {
    // The Frame (or something in between) answers 200 with a page instead of a sound.
    let p = mount({ store: { ...PAID }, type: 'text/html; charset=utf-8' });
    p.answer(vibe(11, LONG));
    await settle();
    p.fetches[0].ok();
    await settle();
    assert.deepEqual(p.audios, [], 'a page is not played as a sound');
    assert.equal(p.fetches.length, 1, 'and no more pieces are paid for');
    assert.match(p.$('[data-vb-speak-note]').textContent, /did not answer/);
    assert.equal(p.stopShown(), false);

    // A sound the browser cannot play: the reading stops instead of paying for the next pieces.
    p = mount({ store: { ...PAID } });
    p.answer(vibe(11, LONG));
    await settle();
    p.fetches[0].ok();
    await settle();
    assert.equal(p.audios.length, 1);
    p.audios[0].onerror();
    await settle();
    if (p.fetches[1]) { assert.equal(p.fetches[1].aborted, true); p.fetches[1].ok(); }
    await settle();
    assert.ok(p.fetches.length <= 2, 'the third piece is never asked for');
    assert.equal(p.audios.length, 1, 'nothing more plays');
    assert.match(p.$('[data-vb-speak-note]').textContent, /could not be played/);

    // A Frame that never answers: the reading gives up, says so, and the next answer is read.
    const timers = [];
    p = mount({ store: { ...PAID }, timers });
    p.answer(vibe(11, 'First.'));
    await settle();
    const wait = timers.filter((x) => x.ms >= 10000);
    assert.equal(wait.length, 1, 'the request has a time limit');
    wait[0].fn();
    await settle();
    assert.equal(p.fetches[0].aborted, true, 'the request is let go');
    assert.match(p.$('[data-vb-speak-note]').textContent, /did not answer in time/);
    assert.equal(p.stopShown(), false, 'the speaker does not stay up for a reading that is over');
    p.answer(vibe(12, 'Second.'));
    await settle();
    assert.deepEqual(p.fetches.map((f) => f.text), ['First.', 'Second.'], 'the next answer is read');
});

t('two-tabs-one-answer: the same chat open in two tabs reads (and pays for) each answer once', async () => {
    const store = { ...PAID };
    const locks = sharedLocks();
    const a = mount({ store, locks });
    const b = mount({ store, locks });
    a.answer(vibe(11, 'Only once.'));
    b.answer(vibe(11, 'Only once.'));
    await settle();
    assert.deepEqual([...a.fetches, ...b.fetches].map((f) => f.text), ['Only once.'], 'one tab reads it, one request');
    // Each tab still reads what only it was given.
    b.answer(vibe(12, 'Tab b.'));
    await settle();
    assert.deepEqual(b.fetches.map((f) => f.text), ['Tab b.']);
    // This device's voice: one reading, not two over each other.
    const s2 = { 'ov:speak': JSON.stringify({ on: true }) };
    const c = mount({ store: s2, locks });
    const d = mount({ store: s2, locks });
    c.answer(vibe(21, 'Heard once.'));
    d.answer(vibe(21, 'Heard once.'));
    await settle();
    assert.deepEqual([...c.said, ...d.said], ['Heard once.']);
    // Try it is the person's own: always read.
    d.$('[data-vb-speak-try]').dispatchEvent(new d.window.Event('click'));
    c.$('[data-vb-speak-try]').dispatchEvent(new c.window.Event('click'));
    await settle();
    assert.equal([...c.said, ...d.said].filter((x) => /how answers will sound/.test(x)).length, 2);
});

t('device-voice-is-the-noted-one: with no voice picked the reading uses the voice the note describes', async () => {
    const online = { name: 'Google US English', lang: 'en-US', localService: false };
    const local = { ...LOCAL, default: true };
    const p = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) }, voices: [online, local] });
    assert.match(p.$('[data-vb-speak-note]').textContent, /never leave it/);
    p.answer(vibe(11, 'Private words.'));
    await settle();
    assert.equal(p.spoken.length, 1);
    assert.equal(p.spoken[0].voice, local, 'the local default the note promised reads, not whatever the browser picks for the language');
    // A picked voice that this browser no longer has: the default reads, as the note says.
    const q = mount({ store: { 'ov:speak': JSON.stringify({ on: true, voice: 'Gone voice' }) }, voices: [online, local] });
    q.answer(vibe(11, 'Private words.'));
    await settle();
    assert.equal(q.spoken[0].voice, local);
});

t('rate-and-stop-leftovers: a saved speed off the list shows as it reads, and a stopped sound is let go', async () => {
    const p = mount({ store: { 'ov:speak': JSON.stringify({ on: true, rate: 2 }) } });
    const rate = p.$('[data-vb-speak-rate]');
    assert.equal(rate.value, '2', 'the speed shown is the speed read');
    assert.match(rate.querySelector('option[value="2"]').textContent, /2×/);
    p.answer(vibe(11, 'Fast.'));
    await settle();
    assert.equal(p.spoken[0].rate, 2);

    const q = mount({ store: { ...PAID } });
    q.answer(vibe(11, 'First.'));
    await settle();
    q.fetches[0].ok();
    await settle();
    assert.equal(q.audios.length, 1);
    q.tap();
    assert.equal(q.audios[0].paused, true);
    assert.ok(q.revoked.includes('blob:First.'), 'the stopped sound\'s memory is let go');
});

t('answer-taken-back: an answer taken back (Try again, or deleted) is no longer read, nor paid for', async () => {
    // Read with OpenVibe voices: the first piece plays, the second is asked for ahead; then the answer is taken back.
    const p = mount({ store: { ...PAID } });
    p.answer(vibe(11, LONG));
    p.answer(vibe(12, 'The answer after it.'));
    await settle();
    p.fetches[0].ok();
    await settle();
    assert.equal(p.audios.length, 1);
    assert.equal(p.fetches.length, 2, 'the second piece is asked for while the first plays');
    p.$('#vb').dispatchEvent(new p.window.DomCustomEvent('vb-answer-gone', { detail: { id: 11 } }));
    await settle();
    assert.equal(p.audios[0].paused, true, 'its sound stops');
    assert.equal(p.fetches[1].aborted, true, 'the piece asked for ahead is let go');
    p.fetches[1].ok();
    p.audios[0].onended && p.audios[0].onended();
    await settle();
    assert.deepEqual(p.fetches.map((f) => f.text).filter((x) => /third sentence/.test(x)), [], 'the rest of it is never paid for');
    assert.equal(p.audios.length, 1, 'nothing more of it plays');
    assert.deepEqual(p.fetches.slice(2).map((f) => f.text), ['The answer after it.'], 'the answer after it is still read');

    // Taken back while it waits its turn: never read.
    const d = mount({ store: { 'ov:speak': JSON.stringify({ on: true }) } });
    d.answer(vibe(11, 'First.'));
    d.answer(vibe(12, 'Taken back.'));
    await settle();
    d.$('#vb').dispatchEvent(new d.window.DomCustomEvent('vb-answer-gone', { detail: { id: 12 } }));
    await d.finish();
    await settle();
    assert.deepEqual(d.said, ['First.']);

    // vibe.js says so on both ways an answer goes: Try again on this page, and a removal from the room's socket.
    const gone = [];
    const dom = parseHTML('<div id="vb"><ol data-ovt-thread><li class="ovt-turn" data-ai="11"><div class="ovt-bot"><form class="vb-retry"><button type="submit">Try again</button></form></div></li><li class="ovt-turn" data-ai="12"><div class="ovt-bot"></div></li></ol></div>');
    const app = dom.document.getElementById('vb');
    app.addEventListener('vb-answer-gone', (e) => gone.push(e.detail.id));
    const remove = VIBE_JS.slice(VIBE_JS.indexOf('  function removeMessage(id) {'), VIBE_JS.indexOf('  function connect() {'));
    const retry = VIBE_JS.slice(VIBE_JS.indexOf('  // Try again: Vibe\'s last answer goes'), VIBE_JS.indexOf('  if (cfg.waiting) showWait();'));
    const env = {
        app, room: 'v-000000000000', CustomEvent: dom.window.CustomEvent, encodeURIComponent,
        have: (id) => app.querySelector(`[data-ai="${Number(id)}"]`), showWait() {}, toBottom() {}, notice() {},
        fetch: async () => ({ ok: true, json: async () => ({ removed: 11 }) }),
    };
    const removeMessage = vm.runInNewContext(`(function () { ${remove}; ${retry}; return removeMessage; })()`, env);
    app.querySelector('.vb-retry').dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    removeMessage(12);
    assert.deepEqual(gone, [11, 12]);
});

t('engine-switched-mid-reading: leaving OpenVibe voices stops paying at once, here or in another tab', async () => {
    for (const how of ['here', 'other tab', 'unseen']) {
        const store = { ...PAID };
        const p = mount({ store });
        p.answer(vibe(11, LONG));
        await settle();
        p.fetches[0].ok();
        await settle();
        assert.equal(p.fetches.length, 2);
        if (how === 'here') p.change(p.$('[data-vb-speak-engine]'), 'device');
        else {
            store['ov:speak'] = JSON.stringify({ on: true, engine: 'device' });
            if (how === 'other tab') p.window.dispatchEvent(Object.assign(new Event('storage'), { key: 'ov:speak' }));
        }
        await settle();
        if (how !== 'unseen') assert.equal(p.fetches[1].aborted, true, `${how}: the piece asked for ahead is let go`);
        p.fetches[1].ok();
        await settle();
        if (p.audios[0].onended) p.audios[0].onended();
        await settle();
        if (p.audios[1] && p.audios[1].onended) p.audios[1].onended();
        await settle();
        assert.equal(p.fetches.length, 2, `${how}: no piece is paid for after the person chose this device`);
        // The next answer is read with the voice now chosen, free.
        p.answer(vibe(12, 'Free now.'));
        await settle();
        assert.equal(p.fetches.length, 2, how);
        assert.ok(p.said.includes('Free now.'), how);
    }
});

t('account-switched-mid-reading: OpenVibe voices are paid only by the account the page was opened with', async () => {
    const auth = (f) => f.init.headers.Authorization;
    for (const next of ['someone else', 'signed out']) {
        const jar = { cookie: `ov_token=${jwt('usr_ann')}` };
        const p = mount({ store: { ...PAID }, jar });
        p.answer(vibe(11, LONG));
        await settle();
        assert.equal(auth(p.fetches[0]), `Bearer ${jwt('usr_ann')}`);
        p.fetches[0].ok();
        await settle();
        // In another tab the person signs out, or switches to another account.
        jar.cookie = next === 'signed out' ? '' : `ov_token=${jwt('usr_bob')}`;
        p.fetches[1].ok();
        await settle();
        p.audios[0].onended();
        await settle();
        if (p.audios[1]) p.audios[1].onended();
        await settle();
        assert.deepEqual(p.fetches.filter((f) => auth(f) !== `Bearer ${jwt('usr_ann')}`).map((f) => auth(f)), [], `${next}: nothing is sent for anyone else, nor unsigned`);
        assert.equal(p.fetches.length, 2, `${next}: the third piece is not asked for`);
        p.answer(vibe(12, 'Later.'));
        await settle();
        assert.equal(p.fetches.length, 2, `${next}: nor a later answer`);
    }
    // The same account with a fresh token (the 24 h token renewed) reads on.
    const jar = { cookie: `ov_token=${jwt('usr_ann')}` };
    const p = mount({ store: { ...PAID }, jar });
    p.answer(vibe(11, LONG));
    await settle();
    p.fetches[0].ok();
    await settle();
    jar.cookie = `ov_token=${jwt('usr_ann', 1)}`;
    p.fetches[1].ok();
    await settle();
    p.audios[0].onended();
    await settle();
    assert.equal(p.fetches.length, 3, 'a renewed token of the same account reads on');
    assert.equal(auth(p.fetches[2]), `Bearer ${jwt('usr_ann', 1)}`);
});

/**
 * The whole of vibe.js on a page the server drew, in a window of its own: what it posts, the chats list it is answered
 * (GET /api/vibe/chat, as the test sets it), its 1.5 s comparison refresh to run by hand, and what it hands to read aloud.
 */
function runVibe(page) {
    const dom = parseHTML(page);
    const document = dom.document;
    const chat = JSON.parse(/window\.__OV_PAGE = (.*);\n/.exec(page)[1]).chat;
    const posts = [], refresh = [], handed = [];
    const state = { messages: [] };
    const win = {
        document, __OV_PAGE: { chat }, navigator: {}, Intl, URLSearchParams,
        location: { protocol: 'https:', host: 'openvibe.chat', search: '', href: '', pathname: `/vibe/${chat.room}` },
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        CustomEvent: dom.window.CustomEvent, Event: dom.window.Event,
        setTimeout: () => 0, clearTimeout() {}, setInterval: (fn) => { refresh.push(fn); return 0; }, clearInterval() {},
        addEventListener() {}, scrollTo() {}, innerHeight: 800, scrollY: 0,
        fetch: async (url, init = {}) => {
            const p = String(url).split('?')[0];
            if (init.method === 'POST') posts.push({ path: p, body: init.body ? JSON.parse(init.body) : null });
            const body = p === '/api/vibe/chat' ? { messages: state.messages } : p === '/api/vibe/ask' ? { chat: { slug: chat.room } } : {};
            return { ok: true, status: 200, json: async () => body };
        },
    };
    win.window = win;
    vm.createContext(win);
    vm.runInContext(MD_JS, win);   // window.VibeMarkdown, as the page loads it first
    vm.runInContext(VIBE_JS, win);
    const app = document.getElementById('vb');
    app.addEventListener('vb-answer', (e) => handed.push(e.detail));
    const form = document.getElementById('vb-composer');
    return {
        app, posts, handed, state,
        tick: async () => { refresh.forEach((fn) => fn()); await settle(); },
        click: async (node) => { node.dispatchEvent(new dom.window.Event('click', { bubbles: true, cancelable: true })); await settle(); },
        choose: async (detail) => { app.querySelector('.vb-model-picker [data-ai-choice]').dispatchEvent(new dom.window.CustomEvent('ai-choice', { detail })); await settle(); },
        send: async (text) => {
            form.querySelector('[data-ovt-text]').value = text;
            form.dispatchEvent(new dom.window.Event('submit', { cancelable: true }));
            await settle();
            return posts.filter((x) => x.path === '/api/vibe/ask').at(-1);
        },
    };
}

t('comparison-history-preserves-model-choice: a comparison on the page neither drops the saved model nor loses its reading to a new choice', async () => {
    const db = require('../server/db/database');
    const rooms = require('../server/rooms/rooms');
    const user = h.live.users.get(ann.id);
    const saved = await require('../server/rooms/vibe').createRoom(user, 'Saved Economy');
    await require('../server/rooms/vibe-compare').saveSettings(saved, { models: ['openvibe/economy'] });
    // Earlier Compare history: a question two models are still answering when the page opens.
    const asked = await rooms.post(saved, user, 'Which is faster?', { ai: false });
    for (const [i, model] of ['openai/gpt-x', 'acme/fast-1'].entries()) {
        await db.run('INSERT INTO vibe_model_turns (message_id, room_id, model, position) VALUES (?, ?, ?, ?)', [asked.id, saved.id, model, i]);
    }
    const page = await (await fetch(`${h.base}/vibe/${saved.slug}`, { headers: { cookie: `ov_token=${ann.token}` } })).text();
    assert.match(page, new RegExp(`data-vb-question="${Number(asked.id)}"[\\s\\S]*?vb-pulse`), 'the comparison is drawn still being written');
    const writing = { id: Number(asked.id), answers: [{ model: 'openai/gpt-x', status: 'writing', text: '' }, { model: 'acme/fast-1', status: 'writing', text: '' }] };
    const ended = { id: Number(asked.id), answers: [{ model: 'openai/gpt-x', status: 'finished', text: 'GPT says fast.' }, { model: 'acme/fast-1', status: 'finished', text: 'Acme says cheap.' }] };

    // The saved standalone Economy is what the next message asks for, not an empty comparison.
    const a = runVibe(page);
    a.state.messages = [writing];
    await a.tick();
    assert.deepEqual((await a.send('And which is cheaper?')).body.models, ['openvibe/economy'], 'the saved Economy is kept');

    // Continue with one model while the comparison is still written: that model is the choice, and the comparison is
    // still read once it ends.
    const b = runVibe(page);
    b.state.messages = [writing];
    await b.tick();
    await b.click(b.app.querySelector('[data-vb-pick="acme/fast-1"]'));
    assert.deepEqual(b.posts.map((x) => x.path), ['/api/vibe/pick']);
    b.state.messages = [ended];
    await b.tick();
    await b.tick();
    assert.deepEqual(b.handed.map((d) => [d.compare, d.model, d.message]), [[Number(asked.id), 'gpt-x', 'GPT says fast.']], 'read once, after the pick');
    assert.deepEqual((await b.send('Go on.')).body.models, ['acme/fast-1'], 'the picked model is the choice');

    // A choice made in the picker while it is written: the same.
    const c = runVibe(page);
    c.state.messages = [writing];
    await c.tick();
    await c.choose({ model: 'openvibe/balanced', name: 'Balanced' });
    assert.deepEqual(c.posts.map((x) => [x.path, x.body.models]), [['/api/vibe/settings', ['openvibe/balanced']]]);
    c.state.messages = [ended];
    await c.tick();
    assert.equal(c.handed.length, 1, 'read after a picker choice too');
    assert.deepEqual((await c.send('Go on.')).body.models, ['openvibe/balanced']);
});

t.run(async () => { if (h && h.close) await h.close(); });
