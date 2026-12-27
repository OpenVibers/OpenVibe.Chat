'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const SPEAK_JS = fs.readFileSync(require.resolve('openvibe-shared/ov-speak'), 'utf8');
const PAGE_JS = fs.readFileSync(path.join(__dirname, '../../public/web/vibe-speak.js'), 'utf8');
const LOCAL = { name: 'Daniel (English)', lang: 'en-GB', localService: true };
const tick = () => new Promise(resolve => setImmediate(resolve));
/** A Network token as the browser holds it: a JWT whose payload names the account. */
const jwt = (sub, n = 0) => ['eyJhbGciOiJSUzI1NiJ9', Buffer.from(JSON.stringify({ sub, iat: 1000 + n })).toString('base64url'), `sig${n}`].join('.');

/** The page's speak box in a fresh window, with a browser voice and a Frame that record what they are asked. */
function mount({ signedIn = true, store = {}, latest = 10, voices = [LOCAL], page, refuse = false, type = 'audio/mpeg', locks = null, timers = null, jar = signedIn ? { cookie: `ov_token=${jwt('usr_ann')}` } : null } = {}) {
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
        const call = { url, text, init, aborted: false, ok: () => settle({ ok: true, headers: new Headers({ 'content-type': type }), blob: async () => ({ words: text }) }), fail: (e) => fail(e), allowance: (extra = {}) => settle({ ok: false, status: 402, json: async () => ({ code: 'ai.allowance_spent', ...extra }) }) };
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


module.exports = { mount, jwt, vibe };
