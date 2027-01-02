'use strict';
/**
 * Earlier messages in the widget. The page reader alone (201/200/one/empty rows), then the real panel: the embed page's
 * own markup from this server, public/web/inbox-history.js and public/web/embed.js run in a linkedom page, every read
 * answered by this server on PGlite. A conversation of one visitor line and 200 agent replies opens on the replies;
 * "Earlier messages" draws the visitor line once. Once the inbox's people resolve it while the widget is open, the
 * visitor's token no longer reads it, so the control goes (no read to try again), and a read on its way draws nothing.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('support inbox: earlier messages');
const SITE = 'https://openvibe.chat';
const REPLIES = 200;
const source = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

t('the page reader: 201 rows give the newest 200 and more, then the first alone', async () => {
    const code = source('server/inbox/inbox.js');
    const start = code.indexOf('async function messagesPage(');
    assert.ok(start >= 0, 'an earlier-page reader exists');
    const fn = code.slice(start, code.indexOf('async function openConversationFor', start));
    let rows = Array.from({ length: 201 }, (_, i) => ({ id: i + 1, body: 'Example ' + (i + 1) }));
    const db = { all: async (statement, args) => {
        assert.match(statement, /ORDER BY id DESC LIMIT/);
        if (args.length === 3) assert.match(statement, /id < \?/);
        assert.equal(args.at(-1), 201);
        return rows.filter((r) => args.length === 2 || r.id < args[1]).slice().reverse().slice(0, args.at(-1));
    } };
    const page = new Function('db', 'linkCards', 'msgShape', fn + '\nreturn messagesPage;')(db, { hydrate: async () => {} }, (m) => m);
    const first = await page({ id: 'example' });
    assert.deepEqual(first.messages.map((m) => m.id), Array.from({ length: 200 }, (_, i) => i + 2));
    assert.equal(first.more, true);
    const last = await page({ id: 'example' }, { before: 2 });
    assert.deepEqual(last.messages.map((m) => m.id), [1]);
    assert.equal(last.more, false);
    rows = rows.slice(0, 200);
    assert.equal((await page({ id: 'example' })).more, false, 'exactly 200 needs no earlier control');
    assert.deepEqual(await page({ id: 'example' }, { before: 1 }), { messages: [], more: false });
});

let h, ann, inbox;
const widget = (method, p, body) => fetch(`${h.base}/api/chat/widget/inbox/${inbox.id}${p}`, {
    method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

// A new visitor's conversation: their line through the widget, then 200 replies from the inbox's people.
async function conversation() {
    const token = (await widget('POST', '/visit', {})).body.token;
    const sent = await widget('POST', '/messages', { token, message: 'First question' });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const cid = sent.body.conversation.id, first = Number(sent.body.message.id);
    await h.db.run(`INSERT INTO inbox_messages (conversation_id, author, author_name, body) SELECT ?, 'agent', 'Ann', 'Reply ' || g || '.' FROM generate_series(1, ${REPLIES}) AS g ORDER BY g`, [cid]);
    const replies = (await h.db.all("SELECT id FROM inbox_messages WHERE conversation_id = ? AND author = 'agent' ORDER BY id", [cid])).map((r) => Number(r.id));
    assert.equal(replies.length, REPLIES);
    return { token, cid, first, replies };
}
const resolve = async (cid) => {
    const r = await h.http('PATCH', `/api/chat/inboxes/${inbox.id}/conversations/${cid}`, { token: ann.token, body: { status: 'resolved' } });
    assert.equal(r.status, 200, r.text);
};

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); };
// The real panel on the embed page this server serves. `onEarlierRead` runs once an earlier read has the server's answer
// and before the panel sees it.
async function panel(c) {
    const html = await (await fetch(`${h.base}/embed/inbox/${inbox.id}`)).text();
    const dom = parseHTML(html);
    assert.ok(dom.document.querySelector('#em-thread [data-inbox-earlier]'), 'the embed page carries the earlier control');
    const sockets = [];
    class FakeSocket { constructor() { this.readyState = 1; sockets.push(this); } send() {} }
    const pending = new Set();
    const stored = new Map([[`ov-inbox-${inbox.id}`, c.token]]);
    const p = { dom, earlier: [], onEarlierRead: null, posts: [] };
    const win = {
        document: dom.document, Event: dom.Event, location: { protocol: 'https:', host: 'openvibe.chat', search: '' },
        navigator: { language: 'en' }, WebSocket: FakeSocket, URLSearchParams, crypto: globalThis.crypto, btoa, Uint8Array,
        localStorage: { getItem: (k) => (stored.has(k) ? stored.get(k) : null), setItem: (k, v) => stored.set(k, String(v)), removeItem: (k) => stored.delete(k) },
        fetch: (url, opts = {}) => {
            const f = fetch(`${h.base}${url}`, opts).then(async (r) => {
                const d = await r.json();
                if (/\/messages\?before=/.test(url)) {
                    p.earlier.push(d.messages.map((m) => Number(m.id)));
                    const hook = p.onEarlierRead; p.onEarlierRead = null;
                    if (hook) await hook();
                }
                return { ok: r.ok, status: r.status, json: async () => d };
            });
            pending.add(f); f.finally(() => pending.delete(f)).catch(() => {});
            return f;
        },
        alert() {}, postMessage(m) { p.posts.push(m); }, addEventListener() {}, scrollTo() {}, scrollBy() {}, open() {},
        setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, Date, JSON, Math, Array, Object, String, Number, Promise,
    };
    win.window = win; win.parent = win;
    p.idle = async () => { await settle(); while (pending.size) { await Promise.allSettled([...pending]); await settle(); } };
    vm.createContext(win);
    for (const file of ['inbox-history.js', 'embed.js']) vm.runInContext(source(`public/web/${file}`), win, { filename: `public/web/${file}` });
    await p.idle();
    p.ws = sockets[0];
    assert.ok(p.ws, 'the panel follows the socket');
    p.drawn = () => [...dom.document.querySelectorAll('#em-thread > li[data-id]')].map((li) => Number(li.dataset.id));
    p.button = () => dom.document.querySelector('[data-inbox-earlier]');
    p.offered = () => !p.button().parentElement.hidden;
    p.press = async () => { p.button().dispatchEvent(new dom.Event('click')); await p.idle(); };
    // What the server sends the conversation's watchers when its people resolve it (inbox.js setStatusRow).
    p.resolved = () => p.ws.onmessage({ data: JSON.stringify({ type: 'inbox_status', inbox: inbox.id, conversation: c.cid, status: 'resolved' }) });
    return p;
}

t('boot: an inbox its owner answers', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    const made = await h.http('POST', '/api/chat/inboxes', { token: ann.token, body: { name: 'Acme', ai_enabled: false } });
    assert.equal(made.status, 201, made.text);
    inbox = made.body.inbox;
});

t('open: the widget opens on the 200 replies, and Earlier messages draws the visitor line once', async () => {
    const c = await conversation();
    const p = await panel(c);
    assert.deepEqual(p.drawn(), c.replies, 'the newest 200 rows');
    assert.equal(p.offered(), true, 'an earlier page is offered');
    const notices = p.posts.filter((m) => m && m.type === 'message').length;
    await p.press();
    assert.deepEqual(p.earlier, [[c.first]], 'one read, before the first reply');
    assert.deepEqual(p.drawn(), [c.first, ...c.replies], 'row 1 on top, once');
    assert.equal(p.offered(), false, 'nothing earlier is left to offer');
    assert.equal(p.posts.filter((m) => m && m.type === 'message').length, notices, 'an older row is not a new message');
});

t('resolve-while-open: resolved while the widget is open, the control goes and no read is offered again', async () => {
    const c = await conversation();
    const p = await panel(c);
    assert.equal(p.offered(), true);
    await resolve(c.cid);
    p.resolved();
    assert.equal(p.offered(), false, 'a resolved conversation offers no earlier page its token cannot read');
    await p.press();
    assert.deepEqual(p.earlier, [], 'pressing it reads nothing');
    assert.doesNotMatch(p.button().textContent, /again/);
    assert.deepEqual(p.drawn(), c.replies, 'the rows shown stay');
});

t('resolve-while-open: resolved before the widget heard of it, the read answers no conversation and the control goes', async () => {
    const c = await conversation();
    const p = await panel(c);
    await resolve(c.cid);
    await p.press();
    assert.deepEqual(p.earlier, [[]], 'the visitor\'s token reads no resolved conversation');
    assert.equal(p.offered(), false, 'no dead "try again"');
    assert.doesNotMatch(p.button().textContent, /again/);
    assert.deepEqual(p.drawn(), c.replies);
});

t('resolve-while-open: a read on its way when the conversation is resolved draws nothing and the control goes', async () => {
    const c = await conversation();
    const p = await panel(c);
    p.onEarlierRead = async () => { await resolve(c.cid); p.resolved(); };
    await p.press();
    assert.deepEqual(p.earlier, [[c.first]], 'the read itself had row 1');
    assert.deepEqual(p.drawn(), c.replies, 'a page read before the resolution is not drawn after it');
    assert.equal(p.offered(), false);
    assert.doesNotMatch(p.button().textContent, /again/);
});

t.run(async () => { if (h && h.close) await h.close(); });
