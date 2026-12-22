'use strict';
/**
 * Read aloud on Vibe's chat page (plan new 141; public/web/vibe-speak.js with openvibe-shared ov-speak.js, the engine
 * the network's sessions read with). The page offers it hidden until the script runs; the script, run here against the
 * real shared engine with a stand-in browser voice:
 *   - is off until the person turns it on, and the choice is the shared one (ov:speak on this device);
 *   - reads only answers that finish after the page opened, once each, never the person's own words;
 *   - reads a speaker's name first when it is not Vibe;
 *   - offers this device's voice by default, OpenVibe voices only to someone signed in, with the cost said;
 *   - shows the stop speaker only while reading, and a tap on it (or turning it off) stops.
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
let h, ann, html;

t('the chat page offers read aloud, hidden and off until its script runs', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    const room = await require('../server/rooms/vibe').createRoom(h.live.users.get(ann.id), 'Plan dinner');
    const r = await fetch(`${h.base}/vibe/${room.slug}`, { headers: { cookie: `ov_token=${ann.token}` } });
    html = await r.text();
    assert.equal(r.status, 200, html.slice(0, 300));
    assert.match(html, /<fieldset class="vb-speak" data-vb-speak hidden>/);
    assert.match(html, /<input type="checkbox" data-vb-speak-on>/, 'unchecked: off by default');
    assert.match(html, /data-vb-speak-stop aria-label="Stop reading aloud" title="Stop reading aloud" hidden>/);
    assert.match(html, /<script src="\/shared\/ov-speak\.js[^"]*" defer><\/script>\n<script src="\/web\/vibe-speak\.js\?v=[0-9a-f]{10}" defer>/);
    const shared = await fetch(`${h.base}${/src="(\/shared\/ov-speak\.js[^"]*)"/.exec(html)[1]}`);
    assert.equal(shared.status, 200, 'the shared engine is served');
    const start = await fetch(`${h.base}/vibe`, { headers: { cookie: `ov_token=${ann.token}` } });
    assert.doesNotMatch(await start.text(), /data-vb-speak|vibe-speak\.js/, 'no chat open, nothing to read');
});

/** The page's speak box in a fresh window, with a browser voice that records what it says. */
function mount({ signedIn = true, store = {} } = {}) {
    const box = /<fieldset class="vb-speak"[\s\S]*?<\/fieldset>/.exec(html)[0];
    const stop = /<button type="button" class="ovt-btn vb-speak-stop"[\s\S]*?<\/button>/.exec(html)[0];
    const dom = parseHTML(`<html><body><div id="vb">${stop}${box}</div></body></html>`);
    const document = dom.document;
    // The page's window: an event target of its own (linkedom's will not take a navigator or a voice).
    const window = Object.assign(new EventTarget(), { Event: dom.window.Event, DomCustomEvent: dom.window.CustomEvent });
    const said = [];
    let cancels = 0, pending = [];
    window.__OV_PAGE = { chat: { view: 'vibe', room: 'v-000000000000', latest: 10, signedIn } };
    window.localStorage = { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
    window.navigator = { language: 'en-US' };
    window.SpeechSynthesisUtterance = function (text) { this.text = text; };
    window.speechSynthesis = {
        getVoices: () => [{ name: 'Daniel (English)', lang: 'en-GB', localService: true }],
        speak(u) { said.push(u.text); pending.push(u); },
        cancel() { cancels += 1; pending = []; },
    };
    const sandbox = { window, document, CustomEvent, setTimeout: () => 0, clearTimeout() {}, URL, fetch: () => { throw new Error('no network in this test'); } };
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
    const finish = async () => { const now = pending; pending = []; now.forEach((u) => u.onend()); await new Promise((r) => setImmediate(r)); };
    return { window, $, said, change, answer, finish, store, cancels: () => cancels };
}

t('off until turned on; then only new, finished answers, once each, Vibe unnamed and others named', async () => {
    const p = mount();
    assert.equal(p.$('[data-vb-speak]').hidden, false, 'the script shows it');
    assert.equal(p.$('[data-vb-speak-on]').checked, false);
    p.answer({ id: 11, ai_member_id: 1, display_name: 'Vibe', message: 'Not while it is off.' });
    assert.deepEqual(p.said, [], 'off: nothing is read');

    p.change(p.$('[data-vb-speak-on]'), true);
    assert.equal(JSON.parse(p.store['ov:speak']).on, true, 'the shared choice is saved');
    p.answer({ id: 9, ai_member_id: 1, display_name: 'Vibe', message: 'From the history.' });
    p.answer({ id: 12, user_id: 3, message: 'My own words.' });
    assert.deepEqual(p.said, [], 'neither the history nor the person is read');

    p.answer({ id: 13, ai_member_id: 1, display_name: 'Vibe', message: '**Rice** and [greens](https://example.com/greens).' });
    p.answer({ id: 13, ai_member_id: 1, display_name: 'Vibe', message: '**Rice** and [greens](https://example.com/greens).' });
    assert.deepEqual(p.said, ['Rice and greens.'], 'read once, as words');
    assert.equal(p.$('[data-vb-speak-stop]').hidden, false, 'the stop speaker shows while it reads');
    await p.finish();
    assert.equal(p.$('[data-vb-speak-stop]').hidden, true);

    p.answer({ id: 14, ai_member_id: 2, display_name: 'Codes', message: 'The tests pass.' });
    assert.deepEqual(p.said.slice(1), ['Codes: The tests pass.'], 'another speaker is named first');
    p.$('[data-vb-speak-stop]').dispatchEvent(new p.window.Event('click'));
    assert.ok(p.cancels() >= 1, 'a tap on the speaker stops it');
    assert.equal(p.$('[data-vb-speak-stop]').hidden, true);

    p.answer({ id: 15, ai_member_id: 1, display_name: 'Vibe', message: 'One more.' });
    const before = p.cancels();
    p.change(p.$('[data-vb-speak-on]'), false);
    assert.ok(p.cancels() > before, 'turning it off stops it');
    p.answer({ id: 16, ai_member_id: 1, display_name: 'Vibe', message: 'Silent again.' });
    assert.ok(!p.said.includes('Silent again.'));
});

t('this device by default; OpenVibe voices only signed in, with the cost said; the same choice on the next page', async () => {
    const store = {};
    const p = mount({ store });
    const engine = p.$('[data-vb-speak-engine]');
    const voices = () => Array.from(p.$('[data-vb-speak-voice]').options).map((o) => o.value);
    assert.equal(engine.value, 'device');
    assert.deepEqual(voices(), ['', 'Daniel (English)'], 'the device default first, then this browser\'s voices');
    assert.match(p.$('[data-vb-speak-note]').textContent, /never leave this device/);
    p.change(engine, 'openvibe');
    assert.equal(JSON.parse(store['ov:speak']).engine, 'openvibe');
    assert.equal(voices()[0], 'gc_wave_queen', 'OpenVibe\'s voices');
    assert.match(p.$('[data-vb-speak-note]').textContent, /paid by the character from your free AI, then your Vibes/);
    p.change(p.$('[data-vb-speak-rate]'), '1.25');
    const again = mount({ store });
    assert.deepEqual([again.$('[data-vb-speak-engine]').value, again.$('[data-vb-speak-rate]').value], ['openvibe', '1.25'], 'the choice is kept');

    const guest = mount({ signedIn: false });
    assert.equal(guest.$('[data-vb-speak-engine] option[value="openvibe"]').disabled, true, 'a guest cannot pick a paid voice');
    guest.change(guest.$('[data-vb-speak-engine]'), 'openvibe');
    assert.equal(JSON.parse(guest.store['ov:speak']).engine, 'device');
});

t('vibe.js tells it of a finished answer only', () => {
    const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'vibe.js'), 'utf8');
    const add = js.slice(js.indexOf('  function add(m) {'), js.indexOf('  function vibeActions('));
    const ai = add.slice(add.indexOf('if (m.ai_member_id) {'), add.indexOf('} else {'));
    assert.match(ai, /fillAnswer\(botOf\(li\), m\);\n[^\n]*\n\s*try \{ app\.dispatchEvent\(new CustomEvent\('vb-answer', \{ detail: m \}\)\); \} catch \(e\) \{\}/);
    assert.equal((js.match(/'vb-answer'/g) || []).length, 1, 'never while it is written (room_ai_delta)');
});

t.run(async () => { if (h && h.close) await h.close(); });
