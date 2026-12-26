'use strict';
/**
 * A line sent from the support inbox (public/web/inbox.js) or the visitor's panel (public/web/embed.js) shows at once
 * and waits for its POST. The chat socket may bring a line from the same side first: one's own echo, or another
 * line from the same side, either a teammate answering the same visitor or the same signed-in visitor writing from
 * a second device (their conversation follows them). Only the echo of the words that were sent may take the waiting
 * line. Before this, any line from the same side took it: the other line vanished, and once the POST answered, the
 * catch-up read started after it, so it never came back until a reload.
 * The real scripts run in a linkedom page; fetch and the socket are stand-ins that answer when told to.
 *   node --test test/inbox-own-echo.test.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { parseHTML } = require('linkedom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'web', f), 'utf8');
const INBOX_JS = read('inbox.js');
const EMBED_JS = read('embed.js');
const INBOX = 'inb_01KKCNDTNGJF6J0A5T9F902Z8A';
const CONV = 'cnv_01KKCNDTNGJF6J0A5T9F902Z8B';
const TOKEN = 'a'.repeat(32);
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };

function page(html, { cfg = null, answer }) {
    const dom = parseHTML(`<!DOCTYPE html><html><head></head><body>${html}</body></html>`);
    const sockets = [];
    const held = [];
    class FakeSocket { constructor() { this.sent = []; this.readyState = 1; sockets.push(this); } send(m) { this.sent.push(JSON.parse(m)); } }
    const win = {
        document: dom.document, Event: dom.Event, location: { protocol: 'https:', host: 'openvibe.chat', search: '' },
        navigator: { language: 'en' }, WebSocket: FakeSocket, URLSearchParams, crypto: globalThis.crypto, btoa, Uint8Array,
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        // A POST of a line waits until the test lets it answer; anything else answers at once.
        fetch: (url, opts = {}) => {
            const body = opts.body ? JSON.parse(opts.body) : null;
            const reply = (d) => ({ ok: true, json: async () => d });
            if (/\/messages$/.test(url) && opts.method === 'POST') return new Promise((ok) => held.push({ body, answer: (d) => ok(reply(d)), refuse: (d) => ok({ ok: false, json: async () => d }) }));
            return Promise.resolve(reply(answer(url, body)));
        },
        alert() {}, postMessage() {}, addEventListener() {}, scrollTo() {},
        setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, Date, JSON, Math, Array, Object, String, Number, Promise,
    };
    win.window = win; win.parent = win;
    if (cfg) win.__OV_PAGE = { chat: cfg };
    return { win, dom, sockets, held };
}

const push = (ws, message) => ws.onmessage({ data: JSON.stringify({ type: 'inbox_message', inbox: INBOX, conversation: CONV, message }) });

// ── The inbox's people ────────────────────────────────────────────────────────────────────────────────────────────

async function inboxPage() {
    const p = page('<ol data-ovt-thread></ol><form id="ib-composer"><textarea data-ovt-text></textarea><button>Send</button></form>',
        { cfg: { view: 'inbox', inbox: INBOX, conversation: CONV, me: 5, latest: 0 }, answer: () => ({}) });
    vm.createContext(p.win);
    vm.runInContext(INBOX_JS, p.win, { filename: 'public/web/inbox.js' });
    const doc = p.dom.document;
    const ws = p.sockets[0];
    assert.ok(ws, 'the inbox follows the socket');
    const send = async (text) => {
        doc.querySelector('[data-ovt-text]').value = text;
        doc.getElementById('ib-composer').dispatchEvent(new p.dom.Event('submit', { cancelable: true }));
        await settle();
        return p.held[p.held.length - 1];
    };
    const turns = () => [...doc.querySelectorAll('[data-ovt-thread] > li')].map((li) => `${li.dataset.id || '…'} ${li.querySelector('.ovt-caption').textContent}: ${li.querySelector('.ib-text').textContent}`);
    return { ws, send, turns, input: () => doc.querySelector('[data-ovt-text]') };
}

test('inbox: a teammate\'s reply that lands while mine is sending is its own turn, and mine keeps its own', async () => {
    const { ws, send, turns } = await inboxPage();
    const mine = await send('Your refund is on its way');
    assert.equal(mine.body.message, 'Your refund is on its way');
    push(ws, { id: 41, author: 'agent', author_name: 'Sam', body: 'Checking with billing now' });
    assert.deepEqual(turns(), ['… You: Your refund is on its way', '41 Sam: Checking with billing now'], 'Sam\'s reply shows, mine still waits');
    push(ws, { id: 42, author: 'agent', author_name: 'Alex', body: 'Your refund is on its way' });
    assert.deepEqual(turns(), ['42 You: Your refund is on its way', '41 Sam: Checking with billing now'], 'my echo is the turn already shown');
    mine.answer({ message: { id: 42 } });
    await settle();
    assert.deepEqual(turns(), ['42 You: Your refund is on its way', '41 Sam: Checking with billing now']);
});

test('inbox: a teammate who writes the very same words is not lost when my answer comes back', async () => {
    const { ws, send, turns } = await inboxPage();
    const mine = await send('Thanks!');
    push(ws, { id: 51, author: 'agent', author_name: 'Sam', body: 'Thanks!' });
    mine.answer({ message: { id: 52 } });
    await settle();
    assert.deepEqual(turns().sort(), ['51 Sam: Thanks!', '52 You: Thanks!'], 'both lines, each with its own id');
    push(ws, { id: 52, author: 'agent', author_name: 'Alex', body: 'Thanks!' });
    assert.equal(turns().length, 2, 'my late echo is not drawn twice');
});

test('inbox: an echo the server reworded is not left as a copy once the POST answers', async () => {
    const { ws, send, turns } = await inboxPage();
    const mine = await send('Hello');
    push(ws, { id: 61, author: 'agent', author_name: 'Alex', body: 'Hello.' });
    mine.answer({ message: { id: 61 } });
    await settle();
    assert.deepEqual(turns(), ['61 Alex: Hello.'], 'one line, as the server stored it');
});

test('inbox: a send that fails gives back its words and leaves a teammate\'s line that took its turn', async () => {
    const { ws, send, turns, input } = await inboxPage();
    const mine = await send('Thanks!');
    push(ws, { id: 55, author: 'agent', author_name: 'Sam', body: 'Thanks!' });
    mine.refuse({ error: 'That did not send.' });
    await settle();
    assert.deepEqual(turns(), ['55 Sam: Thanks!'], 'Sam\'s line stays');
    assert.equal(input().value, 'Thanks!', 'my words are back in the box');
});

// ── The visitor's panel ───────────────────────────────────────────────────────────────────────────────────────────

async function embedPage() {
    const p = page(`<div id="em" data-inbox="${INBOX}" data-ai="0"><ol id="em-thread"></ol><p id="em-state"></p><button id="em-person" hidden></button>
        <form id="em-form"><textarea></textarea><button type="submit">Send</button></form></div>`, {
        answer: (url) => (/\/visit$/.test(url)
            ? { token: TOKEN, inbox: { ai: false }, account: { name: 'Robin' }, conversation: { id: CONV, status: 'open' }, messages: [] }
            : { messages: [] }),
    });
    vm.createContext(p.win);
    vm.runInContext(EMBED_JS, p.win, { filename: 'public/web/embed.js' });
    await settle();
    const doc = p.dom.document;
    const ws = p.sockets[0];
    assert.ok(ws, 'the panel follows the socket once the visit answered');
    const send = async (text) => {
        doc.querySelector('#em-form textarea').value = text;
        doc.getElementById('em-form').dispatchEvent(new p.dom.Event('submit', { cancelable: true }));
        await settle();
        return p.held[p.held.length - 1];
    };
    const lines = () => [...doc.querySelectorAll('#em-thread > li.em-msg')].map((li) => `${li.dataset.id || '…'} ${li.classList.contains('em-me') ? 'me' : 'them'}: ${li.querySelector('.em-bubble').textContent}`);
    return { ws, send, lines, input: () => doc.querySelector('#em-form textarea') };
}

test('panel: the same visitor writing from another device while this one sends keeps both lines', async () => {
    const { ws, send, lines } = await embedPage();
    const mine = await send('Hello from my phone');
    assert.equal(mine.body.message, 'Hello from my phone');
    push(ws, { id: 71, author: 'visitor', body: 'And from my laptop', account: true });
    assert.deepEqual(lines(), ['… me: Hello from my phone', '71 me: And from my laptop'], 'the other device\'s line shows');
    mine.answer({ message: { id: 72 }, conversation: { id: CONV, status: 'open' } });
    await settle();
    assert.deepEqual(lines(), ['72 me: Hello from my phone', '71 me: And from my laptop']);
    push(ws, { id: 72, author: 'visitor', body: 'Hello from my phone', account: true });
    assert.equal(lines().length, 2, 'the late echo is not drawn twice');
});

test('panel: my own echo before the POST answers is the line already shown', async () => {
    const { ws, send, lines } = await embedPage();
    const mine = await send('Where is my order?');
    push(ws, { id: 81, author: 'visitor', body: 'Where is my order?' });
    assert.deepEqual(lines(), ['81 me: Where is my order?']);
    mine.answer({ message: { id: 81 }, conversation: { id: CONV, status: 'open' } });
    await settle();
    assert.deepEqual(lines(), ['81 me: Where is my order?']);
});

test('panel: the very same words from another device, and an echo the server reworded, each end as one line per message', async () => {
    const { ws, send, lines } = await embedPage();
    const first = await send('Thanks');
    push(ws, { id: 91, author: 'visitor', body: 'Thanks' });
    first.answer({ message: { id: 92 }, conversation: { id: CONV, status: 'open' } });
    await settle();
    assert.deepEqual(lines().sort(), ['91 me: Thanks', '92 me: Thanks'], 'the other device\'s line is drawn too');
    const second = await send('ok');
    push(ws, { id: 93, author: 'visitor', body: 'OK' });
    second.answer({ message: { id: 93 }, conversation: { id: CONV, status: 'open' } });
    await settle();
    assert.equal(lines().filter((l) => l.startsWith('93 ')).length, 1, 'one line for message 93, not the waiting one beside it');
});

test('panel: a send that fails gives back its words and keeps the other device\'s line that took its place', async () => {
    const { ws, send, lines, input } = await embedPage();
    const mine = await send('Thanks');
    push(ws, { id: 95, author: 'visitor', body: 'Thanks' });
    mine.refuse({ error: 'That did not send. Try again.' });
    await settle();
    assert.deepEqual(lines(), ['95 me: Thanks'], 'the other device\'s line stays');
    assert.equal(input().value, 'Thanks', 'the words are back in the box');
});
