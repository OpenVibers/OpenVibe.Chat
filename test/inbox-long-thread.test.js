'use strict';
/**
 * A support conversation longer than one page (200 messages) opens on its newest lines everywhere it is read: the
 * widget's visit, the widget's catch-up read, the inbox's people (page and API) and the signed-in visitor's own page and
 * API. A read with `after` goes on from that message, in order, whatever page the visit opened on. The widget's own
 * catch-up on a reconnect (public/web/embed.js, run here in a linkedom page against this server) reads every page it
 * missed, not just the first.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parseHTML } = require('linkedom');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('support inbox: a long conversation');
const SITE = 'https://openvibe.chat';
const LINES = 260;
let h, ann, carol, inbox, token, cid;
const byLine = new Map();

const widget = (method, path, body, headers) => fetch(`${h.base}/api/chat/widget/inbox/${inbox.id}${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const page = (path, u) => fetch(`${h.base}${path}`, { headers: { cookie: `ov_token=${u.token}` } }).then(async (r) => ({ status: r.status, text: await r.text() }));
const bodies = (list) => list.map((m) => m.body);
const newestPage = () => Array.from({ length: 200 }, (_, i) => `Line ${LINES - 199 + i}.`);

t('boot: a conversation of one visitor line and 260 replies', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user') });
    for (const u of [ann, carol]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const made = await h.http('POST', '/api/chat/inboxes', { token: ann.token, body: { name: 'Acme', ai_enabled: false } });
    assert.strictEqual(made.status, 201, made.text);
    inbox = made.body.inbox;
    const as = { authorization: `Bearer ${carol.token}` };
    token = (await widget('POST', '/visit', {}, as)).body.token;
    const sent = await widget('POST', '/messages', { token, message: 'First question' }, as);
    assert.strictEqual(sent.status, 201, JSON.stringify(sent.body));
    cid = sent.body.conversation.id;
    await h.db.run(`INSERT INTO inbox_messages (conversation_id, author, author_name, body) SELECT ?, 'agent', 'Ann', 'Line ' || g || '.' FROM generate_series(1, ${LINES}) AS g ORDER BY g`, [cid]);
    for (const r of await h.db.all("SELECT id, body FROM inbox_messages WHERE conversation_id = ? AND author = 'agent'", [cid])) byLine.set(r.body, Number(r.id));
    assert.strictEqual(byLine.size, LINES);
});

t('the widget opens on the newest 200 lines, oldest first', async () => {
    const v = await widget('POST', '/visit', { token }, { authorization: `Bearer ${carol.token}` });
    assert.strictEqual(v.body.conversation.id, cid);
    assert.deepStrictEqual(bodies(v.body.messages), newestPage());
    assert.deepStrictEqual(bodies((await widget('GET', `/messages?token=${token}`)).body.messages), newestPage(), 'the read without after too');
});

t('the widget\'s catch-up read gets the lines after its last one, past the first page', async () => {
    const r = await widget('GET', `/messages?token=${token}&after=${byLine.get('Line 250.')}`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(bodies(r.body.messages), Array.from({ length: 10 }, (_, i) => `Line ${251 + i}.`));
    const early = await widget('GET', `/messages?token=${token}&after=${byLine.get('Line 10.')}`);
    assert.deepStrictEqual(bodies(early.body.messages), Array.from({ length: 200 }, (_, i) => `Line ${11 + i}.`), 'an older point goes on in order, a page at a time');
    assert.deepStrictEqual((await widget('GET', `/messages?token=${'z'.repeat(32)}&after=${byLine.get('Line 10.')}`)).body.messages, [], 'another token reads nothing');
});

t('the inbox\'s people open it on its newest lines, on the page and in the API', async () => {
    const api = await h.http('GET', `/api/chat/inboxes/${inbox.id}/conversations/${cid}/messages`, { token: ann.token });
    assert.deepStrictEqual(bodies(api.body.messages), newestPage());
    const next = await h.http('GET', `/api/chat/inboxes/${inbox.id}/conversations/${cid}/messages?after=${byLine.get('Line 258.')}`, { token: ann.token });
    assert.deepStrictEqual(bodies(next.body.messages), ['Line 259.', 'Line 260.']);
    const app = await page(`/inbox/${inbox.id}?c=${cid}`, ann);
    assert.strictEqual(app.status, 200);
    assert.ok(app.text.includes('Line 260.') && app.text.includes('Line 61.'), 'the newest lines are on the page');
    assert.ok(!app.text.includes('Line 60.') && !app.text.includes('First question'), 'the oldest ones are not');
});

t('the signed-in visitor opens it on its newest lines, on their page and in the API', async () => {
    const api = await h.http('GET', `/api/chat/support/${cid}/messages`, { token: carol.token });
    assert.deepStrictEqual(bodies(api.body.messages), newestPage());
    const sp = await page(`/support/${cid}`, carol);
    assert.strictEqual(sp.status, 200);
    assert.ok(sp.text.includes('Line 260.') && !sp.text.includes('Line 60.'));
    assert.ok(sp.text.includes(`"latest":${byLine.get('Line 260.')}`), 'the page goes on from its newest line');
});

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
const addLines = async (from, to) => {
    await h.db.run(`INSERT INTO inbox_messages (conversation_id, author, author_name, body) SELECT ?, 'agent', 'Ann', 'Line ' || g || '.' FROM generate_series(${from}, ${to}) AS g ORDER BY g`, [cid]);
    for (const r of await h.db.all("SELECT id, body FROM inbox_messages WHERE conversation_id = ? AND author = 'agent' AND id > ?", [cid, Math.max(...byLine.values())])) byLine.set(r.body, Number(r.id));
};

// The real panel (public/web/embed.js) in a linkedom page, its requests to this server. `onFirstRead` runs once, when the
// first catch-up read has its answer and before the panel sees it; while `fail` is above 0 a catch-up read answers 503.
async function panel(saved = {}) {
    const dom = parseHTML(`<!DOCTYPE html><html><head></head><body><div id="em" data-inbox="${inbox.id}" data-ai="0"><ol id="em-thread"></ol>
        <p id="em-state"></p><button id="em-person" hidden></button><span id="em-account"></span>
        <form id="em-form"><textarea></textarea><button type="submit">Send</button></form></div></body></html>`);
    const sockets = [];
    class FakeSocket { constructor() { this.readyState = 1; sockets.push(this); } send() {} }
    const pending = new Set();
    const stored = new Map(Object.entries(saved));
    const p = { dom, reads: [], onFirstRead: null, fail: 0, listeners: [] };
    const win = {
        document: dom.document, Event: dom.Event, location: { protocol: 'https:', host: 'openvibe.chat', search: '' },
        navigator: { language: 'en' }, WebSocket: FakeSocket, URLSearchParams, crypto: globalThis.crypto, btoa, Uint8Array,
        localStorage: { getItem: (k) => (stored.has(k) ? stored.get(k) : null), setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) },
        fetch: (url, opts = {}) => {
            const f = fetch(`${h.base}${url}`, opts).then(async (r) => {
                const d = await r.json();
                if (/\/messages\?after=/.test(url)) {
                    if (p.fail > 0) { p.fail--; p.reads.push('failed'); return { ok: false, status: 503, json: async () => ({ error: 'Try again.' }) }; }
                    p.reads.push(d.messages.length);
                    if (p.reads.length === 1 && p.onFirstRead) await p.onFirstRead();
                }
                return { ok: r.ok, status: r.status, json: async () => d };
            });
            pending.add(f); f.finally(() => pending.delete(f)).catch(() => {});
            return f;
        },
        alert() {}, postMessage() {}, addEventListener(type, fn) { if (type === 'message') p.listeners.push(fn); }, scrollTo() {}, open() {},
        setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, Date, JSON, Math, Array, Object, String, Number, Promise,
    };
    win.window = win; win.parent = win;
    p.idle = async () => { await settle(); while (pending.size) { await Promise.allSettled([...pending]); await settle(); } };
    vm.createContext(win);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'embed.js'), 'utf8'), win, { filename: 'public/web/embed.js' });
    await p.idle();
    p.ws = sockets[0];
    assert.ok(p.ws, 'the panel follows the socket');
    p.drawn = () => [...dom.document.querySelectorAll('#em-thread > li[data-id]')].map((li) => Number(li.dataset.id));
    // The site's page names its visitor again (widget.js identify): the panel visits again.
    p.identify = (user) => { for (const fn of p.listeners) fn({ source: win, data: { ov: 'chat', type: 'identify', user } }); };
    p.push = (n) => p.ws.onmessage({ data: JSON.stringify({ type: 'inbox_message', inbox: inbox.id, conversation: cid, message: { id: byLine.get(`Line ${n}.`), author: 'agent', author_name: 'Ann', body: `Line ${n}.` } }) });
    return p;
}
const lineIds = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => byLine.get(`Line ${from + i}.`));

t('widget-catches-up-more-than-one-page: a reconnect draws every line it missed, each once, to the newest', async () => {
    const p = await panel({ [`ov-inbox-${inbox.id}`]: token });
    assert.deepStrictEqual(p.drawn(), lineIds(LINES - 199, LINES), 'the visit draws the newest 200');
    // The socket was away while 401 more lines were written: no socket events for them.
    await addLines(LINES + 1, LINES + 401);
    // While the catch-up reads, the socket is back and brings a line it will read on a later page and one newer still.
    p.onFirstRead = async () => { await addLines(LINES + 402, LINES + 402); p.push(LINES + 260); p.push(LINES + 402); };
    p.ws.onopen();
    await p.idle();
    assert.deepStrictEqual(p.reads, [200, 200, 2], 'it reads on from the last line of each page until a short one');
    const ids = p.drawn();
    assert.strictEqual(new Set(ids).size, ids.length, 'no line is drawn twice');
    assert.deepStrictEqual([...ids].sort((x, y) => x - y), lineIds(LINES - 199, LINES + 402), 'every line from the visit\'s first to the newest, none missing');
});

t('a newer visit that starts while the catch-up reads ends it: a visitor who signs out is left no line of the conversation', async () => {
    const p = await panel({ [`ov-inbox-${inbox.id}`]: token, 'ov-embed-token': carol.token });
    const link = p.dom.document.querySelector('#em-account a');
    assert.ok(link && /Signed in as/.test(link.textContent), 'the panel is signed in as carol');
    const before = p.drawn();
    assert.strictEqual(before.length, 200, 'the visit draws her newest 200');
    await addLines(LINES + 403, LINES + 802);
    p.onFirstRead = async () => { p.dom.document.querySelector('#em-account a').dispatchEvent(new p.dom.Event('click', { cancelable: true })); };
    p.ws.onopen();
    await p.idle();
    assert.deepStrictEqual(p.reads, [200], 'the catch-up reads no further page once the visit changed');
    assert.deepStrictEqual(p.drawn(), [], 'the signed-out panel keeps none of her lines, and the old catch-up draws none back');
    assert.ok(/Keep this conversation/.test(p.dom.document.querySelector('#em-account a').textContent), 'the panel is signed out');
});

t('sign-out: an unchanged visit (the same token and conversation) keeps the history it drew', async () => {
    const p = await panel({ [`ov-inbox-${inbox.id}`]: token });
    const before = p.drawn();
    assert.strictEqual(before.length, 200);
    p.identify(null);
    await p.idle();
    assert.deepStrictEqual(p.drawn(), before, 'the same conversation is not cleared, nor drawn twice');
});

t('newer-catchup-keeps-unread-prefix: a newer catch-up of the same conversation, while the first one\'s page is held, still draws every line', async () => {
    const p = await panel({ [`ov-inbox-${inbox.id}`]: token });
    const before = p.drawn();
    assert.strictEqual(before.length, 200);
    await addLines(LINES + 803, LINES + 1002);
    // The first read (the 200 lines after the visit's last) is held; meanwhile the socket draws the newest line and comes
    // back again: a newer catch-up starts, and the first one's page is never drawn.
    p.onFirstRead = async () => { p.push(LINES + 1002); p.ws.onopen(); };
    p.ws.onopen();
    await p.idle();
    assert.deepStrictEqual(p.reads, [200, 200, 0], 'the newer catch-up reads on from where the first one stood, not from the socket\'s line');
    const ids = p.drawn();
    assert.strictEqual(new Set(ids).size, ids.length, 'no line is drawn twice');
    assert.deepStrictEqual([...ids].sort((x, y) => x - y), [...before, ...lineIds(LINES + 803, LINES + 1002)], 'every line the visitor had not seen, each once');
});

t('a catch-up read that failed keeps its place: the next one reads the lines it missed, though the socket drew a newer one', async () => {
    const p = await panel({ [`ov-inbox-${inbox.id}`]: token });
    const before = p.drawn();
    await addLines(LINES + 1003, LINES + 1102);
    p.fail = 1;
    p.ws.onopen();
    await p.idle();
    assert.deepStrictEqual(p.reads, ['failed']);
    assert.deepStrictEqual(p.drawn(), before, 'a failed read draws nothing');
    p.push(LINES + 1102);
    p.ws.onopen();
    await p.idle();
    assert.deepStrictEqual(p.reads, ['failed', 100], 'the next read goes on from before the failed one, a short page ends it');
    const ids = p.drawn();
    assert.strictEqual(new Set(ids).size, ids.length, 'no line is drawn twice');
    assert.deepStrictEqual([...ids].sort((x, y) => x - y), [...before, ...lineIds(LINES + 1003, LINES + 1102)], 'none of the missed lines is lost');
    // Closed by its short page: a later reconnect reads only what is after the newest line.
    p.ws.onopen();
    await p.idle();
    assert.deepStrictEqual(p.reads, ['failed', 100, 0]);
});

t.run(async () => { if (h && h.close) await h.close(); });
