'use strict';
/**
 * The global user list, the DM inbox and DM edits (audit 12-24):
 *   - when a signed-in person joins, every viewer's list is built from one member list, their presence is read
 *     for all viewers at once, and each viewer's read asks Network only about the person not cached yet;
 *   - two reads for the same viewer and person at once are one Network call;
 *   - the conversation list (API and the inbox page) loads every conversation's participants in one query;
 *   - in a one-to-one conversation where either person blocked the other, nobody edits an old message.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('user list, inbox and edits');
const subjectOf = (n) => `usr_01J9AAAA${String(n).padStart(18, '0')}`;
const view = (subject, state) => ({ subject, state, status_text: null, emoji: null, live: false, updated_at: '2026-12-24T09:00:00.000Z' });
let h;
const person = (name, n) => {
    const u = h.addUser(name, { subject: subjectOf(n) });
    h.netModules.subjects.add(subjectOf(n));
    h.netPresence.rows.set(subjectOf(n), view(subjectOf(n), 'online'));
    return u;
};
const joinGlobal = async (u, n) => {
    const ws = await h.ws({ ip: `198.51.100.${60 + n}`, token: u.token });
    ws.sendJson({ type: 'join', token: u.token });
    await ws.next((m) => m.type === 'auth' && m.user_id === u.id);
    return ws;
};

t('boot', async () => { h = await boot(); });

t('a person joining reaches every viewer\'s list with one read each, all at once, about that person only', async () => {
    const presence = require('../server/presence');
    const viewers = [1, 2, 3, 4].map((n) => person(`viewer${n}`, n));
    const sockets = [];
    for (const [i, u] of viewers.entries()) sockets.push(await joinGlobal(u, i + 1));
    try {
        // Everyone has seen everyone: the four viewers' lists are cached.
        for (const ws of sockets) await ws.next((m) => m.type === 'users-list' && m.users.logged.length === 4, 4000);
        const before = h.netPresence.calls.length;
        h.netPresence.delayMs = 400;
        h.netPresence.peak = 0;
        const newcomer = person('newcomer', 9);
        const started = Date.now();
        const own = await joinGlobal(newcomer, 9);
        sockets.push(own);
        for (const ws of sockets.slice(0, 4)) {
            const list = (await ws.next((m) => m.type === 'users-list' && m.users.logged.some((u) => u.username === 'newcomer'), 6000)).users;
            assert.strictEqual(list.logged.find((u) => u.username === 'newcomer').presence.state, 'online');
            assert.strictEqual(list.online, 5);
        }
        const took = Date.now() - started;
        const calls = h.netPresence.calls.slice(before).filter((c) => c.for !== subjectOf(9));
        for (const c of calls) assert.deepStrictEqual(c.subjects, [subjectOf(9)], `${c.for} is asked only about the newcomer`);
        assert.ok(h.netPresence.peak >= 4, `the viewers are read at once (peak ${h.netPresence.peak})`);
        assert.ok(took < 500 + 400 * 3, `the last viewer gets the list after one read, not four in turn (${took} ms)`);

        // Two reads for the same viewer and person at once ask Network once.
        presence.clearCache();
        const mark = h.netPresence.calls.length;
        const [a, b] = await Promise.all([presence.forViewer(subjectOf(1), [subjectOf(2)]), presence.forViewer(subjectOf(1), [subjectOf(2), subjectOf(3)])]);
        assert.strictEqual(a.get(subjectOf(2)).state, 'online');
        assert.strictEqual(b.get(subjectOf(3)).state, 'online');
        assert.deepStrictEqual(h.netPresence.calls.slice(mark).map((c) => c.subjects), [[subjectOf(2)], [subjectOf(3)]]);
    } finally {
        h.netPresence.delayMs = 0;
        for (const ws of sockets) ws.close();
    }
});

t('an older member list that finishes late cannot overwrite the newer one', async () => {
    const presence = require('../server/presence');
    const [a, b, c] = [40, 41, 42].map((n) => person(`lister${n}`, n));
    const names = (m) => m.users.logged.map((u) => u.username).filter((n) => n.startsWith('lister')).sort();
    const lists = (ws, from) => ws.all.slice(from).filter((m) => m.type === 'users-list');
    const wa = await joinGlobal(a, 40);
    const wb = await joinGlobal(b, 41);
    let release = () => {};
    const sockets = [wa, wb];
    try {
        for (const ws of [wa, wb]) await ws.next((m) => m.type === 'users-list' && names(m).join() === 'lister40,lister41', 4000);
        // C joins; the list that names C waits on Network for B's view of C. Meanwhile C leaves, and the newer list
        // (A and B, all cached) goes out first.
        const arrived = new Promise((resolve) => {
            h.netPresence.onCall = (call) => { if (call.for === subjectOf(41) && call.subjects.includes(subjectOf(42))) resolve(); };
        });
        const wc = await joinGlobal(c, 42);
        sockets.push(wc);
        h.netPresence.hold = new Promise((resolve) => { release = resolve; });
        await arrived;
        const mark = { a: wa.all.length, b: wb.all.length };
        wc.close();
        for (const [ws, from] of [[wa, mark.a], [wb, mark.b]]) {
            await ws.next((m) => m.type === 'users-list' && ws.all.indexOf(m) >= from && names(m).join() === 'lister40,lister41', 4000);
        }
        // The old read answers now; once it is through, nothing it built may reach a viewer.
        h.netPresence.hold = null;
        release();
        await Promise.all([presence.forViewer(subjectOf(40), [subjectOf(42)]), presence.forViewer(subjectOf(41), [subjectOf(42)])]);
        for (const [ws, from] of [[wa, mark.a], [wb, mark.b]]) {
            const at = ws.all.length;
            ws.sendJson({ type: 'get-users' });
            await ws.next((m) => m.type === 'users-list' && ws.all.indexOf(m) >= at, 4000);
            const seen = lists(ws, from).map(names);
            assert.ok(seen.every((n) => !n.includes('lister42')), `no list naming C after it left: ${JSON.stringify(seen)}`);
            assert.deepStrictEqual(seen[seen.length - 1], ['lister40', 'lister41']);
        }
    } finally {
        h.netPresence.onCall = null;
        h.netPresence.hold = null;
        release();
        for (const ws of sockets) ws.close();
    }
});

t('the conversation list and the inbox load every conversation\'s participants in one query', async () => {
    const me = person('inboxer', 20);
    const others = [21, 22, 23, 24, 25].map((n) => person(`peer${n}`, n));
    for (const o of others) {
        const r = await h.http('POST', '/api/dm/conversations', { token: me.token, body: { user_ids: [o.id] } });
        assert.strictEqual(r.status, 200, r.text);
    }
    const all = h.db.all;
    let reads = 0;
    h.db.all = function (sql, ...rest) {
        if (/FROM dm_participants p\s+JOIN ctx_users u/.test(String(sql))) reads += 1;
        return all.call(this, sql, ...rest);
    };
    try {
        const r = await h.http('GET', '/api/dm/conversations', { token: me.token });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.conversations.length, 5);
        for (const c of r.body.conversations) {
            const ids = c.participants.map((p) => p.id).sort((x, y) => x - y);
            assert.strictEqual(ids.length, 2);
            assert.ok(ids.includes(me.id) && others.some((o) => ids.includes(o.id)), 'each conversation keeps its own two people');
        }
        assert.strictEqual(reads, 1, 'one participants query for five conversations');

        reads = 0;
        const page = await fetch(`${h.base}/messages`, { headers: { cookie: `ov_token=${me.token}` }, redirect: 'manual' });
        const html = await page.text();
        assert.strictEqual(page.status, 200);
        for (const o of others) assert.ok(html.includes(o.username), `the inbox names ${o.username}`);
        assert.strictEqual(reads, 1, 'the inbox page reads participants once too');
    } finally { h.db.all = all; }
});

t('after a block, nobody in the one-to-one conversation edits an old message', async () => {
    const ann = person('annedit', 30);
    const ben = person('benedit', 31);
    let r = await h.http('POST', '/api/dm/conversations', { token: ann.token, body: { user_ids: [ben.id] } });
    const conv = r.body.conversation.id;
    r = await h.http('POST', `/api/dm/conversations/${conv}/messages`, { token: ben.token, body: { message: 'first words' } });
    assert.strictEqual(r.status, 200, r.text);
    const msg = r.body.message.id;
    const edited = async () => Number((await h.db.get("SELECT COUNT(*) AS n FROM service_outbox WHERE envelope->>'event_type' = 'chat.dm.edited' AND (envelope->'payload'->>'message_id')::bigint = ?", [msg])).n);

    assert.strictEqual((await h.http('POST', `/api/dm/blocks/${ben.id}`, { token: ann.token })).status, 200);
    const sent = [];
    const orig = h.chatServer.sendDm;
    h.chatServer.sendDm = async (id, payload) => { sent.push(payload.type); };
    try {
        r = await h.http('PATCH', `/api/dm/conversations/${conv}/messages/${msg}`, { token: ben.token, body: { message: 'other words' } });
        assert.strictEqual(r.status, 403, r.text);
        assert.strictEqual((await h.db.get('SELECT message FROM dm_messages WHERE id = ?', [msg])).message, 'first words');
        assert.strictEqual(await edited(), 0, 'no edit event');
        assert.ok(!sent.includes('dm_edited'), 'nothing reaches the socket');

        // Unblocked, the same edit goes through.
        assert.strictEqual((await h.http('DELETE', `/api/dm/blocks/${ben.id}`, { token: ann.token })).status, 200);
        r = await h.http('PATCH', `/api/dm/conversations/${conv}/messages/${msg}`, { token: ben.token, body: { message: 'other words' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(await edited(), 2, 'one event for each participant');
    } finally { h.chatServer.sendDm = orig; }
});

t.run();
