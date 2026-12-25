'use strict';
/**
 * Support inboxes: someone the owner removes stops following the inbox at once. Their open socket is told and gets no
 * more of its frames while the people who stay still do; through the settings form too, and when the removal lands
 * while their watch is being checked. The owner can never be removed this way, so the owner's watch stays.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('support inbox: a removed person stops following it');
const SITE = 'https://openvibe.chat';
let h, inboxes, ann, bob, dan, inbox;
const api = (method, path, u, body) => h.http(method, `/api/chat/inboxes${path}`, { token: u && u.token, body });
const widget = (method, path, body) => fetch(`${h.base}/api/chat/widget/inbox/${inbox.id}${path}`, {
    method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
async function watch(u) {
    const ws = await h.ws({ token: u.token });
    ws.sendJson({ type: 'inbox_watch', inbox: inbox.id });
    await ws.next((m) => m.type === 'inbox_watching' || m.type === 'inbox_error');
    return ws;
}
const visitorPosts = async (text) => {
    const token = (await widget('POST', '/visit', {})).body.token;
    const r = await widget('POST', '/messages', { token, message: text });
    assert.strictEqual(r.status, 201, JSON.stringify(r.body));
    return r.body.conversation.id;
};
const messageFrame = (text) => (m) => m.type === 'inbox_message' && m.message && m.message.body === text;

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_INBOX_POSTS_PER_MINUTE: '500' } });
    inboxes = require('../server/inbox/inbox');
    require('../server/inbox/notify')._setPush(async () => ({ sent: true }));
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    dan = h.addUser('dan', { subject: ids.newId('user') });
    for (const u of [ann, bob, dan]) await h.ctx.upsertUser(h.live.users.get(u.id));
    // People answer, Vibe is off: a visitor's line goes straight to the inbox's people.
    const r = await api('POST', '', ann, { name: 'Acme', ai_enabled: false, handoff: true });
    assert.strictEqual(r.status, 201, r.text);
    inbox = r.body.inbox;
    for (const name of ['bob', 'dan']) assert.strictEqual((await api('POST', `/${inbox.id}/members`, ann, { username: name })).status, 200);
});

t('removed through the API: their open socket is told and hears no more; the people who stay still do', async () => {
    const bobWs = await watch(bob);
    const danWs = await watch(dan);
    const annWs = await watch(ann);
    await visitorPosts('Before the removal');
    await bobWs.next(messageFrame('Before the removal'));
    await danWs.next(messageFrame('Before the removal'));

    assert.strictEqual((await api('DELETE', `/${inbox.id}/members/${bob.id}`, ann)).status, 200);
    const told = await bobWs.next((m) => m.type === 'inbox_error');
    assert.deepStrictEqual([told.code, told.inbox], ['inbox.removed', inbox.id]);

    const cid = await visitorPosts('After the removal');
    await danWs.next(messageFrame('After the removal'));
    await annWs.next(messageFrame('After the removal'));
    assert.ok(await bobWs.none((m) => m.type === 'inbox_message' && m.message.body === 'After the removal'), 'no new visitor line');
    assert.ok(await bobWs.none((m) => m.type === 'inbox_conversation' && m.conversation && m.conversation.id === cid, 0), 'no new conversation');
    assert.ok(await danWs.none((m) => m.type === 'inbox_error', 0), 'the others are not told anything');

    // Trying to follow it again is refused, and the owner cannot be removed (nor their watch dropped).
    bobWs.sendJson({ type: 'inbox_watch', inbox: inbox.id });
    assert.strictEqual((await bobWs.next((m) => m.type === 'inbox_error')).code, 'inbox.not_agent');
    await api('DELETE', `/${inbox.id}/members/${ann.id}`, ann);
    await visitorPosts('The owner stays');
    await annWs.next(messageFrame('The owner stays'));
    assert.ok(await annWs.none((m) => m.type === 'inbox_error', 0));
    for (const ws of [bobWs, danWs, annWs]) ws.close();
});

t('removed with the settings form: the same', async () => {
    assert.strictEqual((await api('POST', `/${inbox.id}/members`, ann, { username: 'bob' })).status, 200);
    const bobWs = await watch(bob);
    const danWs = await watch(dan);
    const r = await fetch(`${h.base}/inbox/${inbox.id}/members/${bob.id}/delete`, {
        method: 'POST', redirect: 'manual', headers: { cookie: `ov_token=${ann.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE }, body: '',
    });
    assert.strictEqual(r.status, 303);
    assert.strictEqual((await bobWs.next((m) => m.type === 'inbox_error')).code, 'inbox.removed');
    await visitorPosts('After the form');
    await danWs.next(messageFrame('After the form'));
    assert.ok(await bobWs.none(messageFrame('After the form')));
    bobWs.close(); danWs.close();
});

t('removed while their watch is being checked: the watch does not take', async () => {
    assert.strictEqual((await api('POST', `/${inbox.id}/members`, ann, { username: 'bob' })).status, 200);
    const danWs = await watch(dan);
    const real = inboxes.access;
    let raced = false;
    // Bob's first check says yes; the owner's removal then commits before his watch is in place.
    inboxes.access = async (box, user) => {
        const a = await real(box, user);
        if (!raced && user && Number(user.id) === bob.id) { raced = true; await inboxes.removeMember(box, { id: ann.id }, bob.id); }
        return a;
    };
    let bobWs;
    try { bobWs = await watch(bob); } finally { inboxes.access = real; }
    assert.ok(raced, 'the removal ran between the check and the watch');
    assert.ok(bobWs.all.some((m) => m.type === 'inbox_error') && !bobWs.all.some((m) => m.type === 'inbox_watching'), JSON.stringify(bobWs.all));
    await visitorPosts('After the race');
    await danWs.next(messageFrame('After the race'));
    assert.ok(await bobWs.none(messageFrame('After the race')));
    bobWs.close(); danWs.close();
});

t('a conversation they had taken: the visitor\'s next line is told to the inbox\'s people, never to them', async () => {
    const notify = require('../server/inbox/notify');
    const chat = require('../server/chat/chat-server');
    // Nobody follows the inbox live now (the sockets above are closed), so its people are told by notification.
    for (let i = 0; i < 1000 && chat.inboxWatchers(inbox.id) > 0; i++) await new Promise((r) => setImmediate(r));
    assert.strictEqual(chat.inboxWatchers(inbox.id), 0);
    assert.strictEqual((await api('POST', `/${inbox.id}/members`, ann, { username: 'bob' })).status, 200);
    const token = (await widget('POST', '/visit', {})).body.token;
    const cid = (await widget('POST', '/messages', { token, message: 'Can someone help?' })).body.conversation.id;
    // Bob answers, so the conversation is his; then the owner removes him.
    assert.strictEqual((await api('POST', `/${inbox.id}/conversations/${cid}/messages`, bob, { message: 'Bob here' })).status, 201);
    const conv = await inboxes.conversation(inbox, cid);
    assert.strictEqual(Number(conv.assignee_id), bob.id);
    assert.strictEqual((await api('DELETE', `/${inbox.id}/members/${bob.id}`, ann)).status, 200);

    const pushed = [];
    notify._setPush(async (n) => { pushed.push(n); return { sent: true }; });
    try {
        assert.strictEqual((await widget('POST', '/messages', { token, message: 'Only for the team' })).status, 201);
        const told = async () => pushed.filter((n) => n.message === 'Only for the team');
        for (let i = 0; i < 2000 && (await told()).length < 2; i++) await new Promise((r) => setImmediate(r));
        // The same decision, asked directly: a conversation still assigned to someone removed (also one removed before
        // this release) goes to the inbox's people.
        assert.strictEqual(await notify.people({ ...conv, status: 'open' }, 'waiting'), 2);
        const subjects = pushed.filter((n) => n.message === 'Only for the team').map((n) => n.subjectId);
        assert.ok(!subjects.includes(bob.subject_id), `the removed person is not told: ${JSON.stringify(subjects)}`);
        assert.deepStrictEqual([...new Set(subjects)].sort(), [ann.subject_id, dan.subject_id].sort());
    } finally { notify._setPush(async () => ({ sent: true })); }
});

t.run(async () => { require('../server/inbox/notify')._setPush(null); if (h && h.close) await h.close(); });
