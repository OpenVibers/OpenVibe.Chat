'use strict';
/**
 * A form message that did not send draws its page again (inbox-pages.js): only for someone who may still see it. An
 * agent taken off the inbox while their reply was on its way, or a visitor whose account was erased meanwhile, gets
 * "not found", never the inbox or the conversation drawn again.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('support inbox: an unsent form message is drawn again only for who may see it');
const SITE = 'https://openvibe.chat';
let h, inboxes, actorModule, ann, bob, carol, inbox;

const agentsApi = (method, path, u, body) => h.http(method, `/api/chat/inboxes${path}`, { token: u && u.token, body });
const widget = (method, path, body, headers) => fetch(`${h.base}/api/chat/widget/inbox/${inbox.id}${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const form = (path, u, message) => fetch(`${h.base}${path}`, {
    method: 'POST', redirect: 'manual',
    headers: { cookie: `ov_token=${u.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE },
    body: new URLSearchParams({ message }).toString(),
}).then(async (r) => ({ status: r.status, text: await r.text() }));

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_INBOX_POSTS_PER_MINUTE: '500' } });
    inboxes = require('../server/inbox/inbox');
    actorModule = require('../server/inbox/actor');
    actorModule._setActor({ async turn() { return { pending: false, taskId: 'tsk_u', answer: 'Noted.', costUsd: 0 }; } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user') });
    for (const u of [ann, bob, carol]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const made = await agentsApi('POST', '', ann, { name: 'Acme' });
    assert.strictEqual(made.status, 201, made.text);
    inbox = made.body.inbox;
    await h.db.run("INSERT INTO inbox_members (inbox_id, user_id, role) VALUES (?, ?, 'agent')", [inbox.id, bob.id]);
});

t('an agent taken off the inbox while their reply was on its way does not get the inbox drawn again', async () => {
    const token = (await widget('POST', '/visit', {})).body.token;
    await widget('POST', '/messages', { token, message: 'My card number ends in 4242' });
    await widget('POST', '/handoff', { token });
    const cid = (await widget('GET', `/messages?token=${token}`)).body.conversation.id;
    const real = inboxes.agentPost;
    // The owner removes bob after his page let him in and before his reply is written: the reply is refused.
    inboxes.agentPost = async (...args) => {
        await h.db.run('DELETE FROM inbox_members WHERE inbox_id = ? AND user_id = ?', [inbox.id, bob.id]);
        return await real(...args);
    };
    try {
        const r = await form(`/inbox/${inbox.id}/c/${cid}`, bob, 'On it.');
        assert.strictEqual(r.status, 404, `not found, not the inbox drawn again (got ${r.status})`);
        assert.ok(!r.text.includes('4242'), 'the conversation is not shown');
        assert.ok(!r.text.includes(`data-conv="${cid}"`), 'nor listed');
    } finally { inboxes.agentPost = real; }
});

t('a visitor whose account was erased while the message was on its way does not get the conversation drawn again', async () => {
    const as = { authorization: `Bearer ${carol.token}` };
    const token = (await widget('POST', '/visit', {}, as)).body.token;
    await widget('POST', '/messages', { token, message: 'My address is 12 Elm Road' }, as);
    const cid = (await widget('GET', `/messages?token=${token}`, null, as)).body.conversation.id;
    const real = inboxes.accountPost;
    // The erasure's own step (server/chat/account-data.js) lands while the message is checked; the message is refused.
    inboxes.accountPost = async (...args) => {
        await h.db.run("UPDATE inbox_conversations SET visitor_user_id = NULL, visitor_subject = NULL, visitor_name = 'A former visitor' WHERE visitor_user_id = ?", [carol.id]);
        return await real(args[0], args[1], '   ');
    };
    try {
        const r = await form(`/support/${cid}`, carol, 'Please hurry');
        assert.strictEqual(r.status, 404, `not found, not the conversation drawn again (got ${r.status})`);
        assert.ok(!r.text.includes('12 Elm Road'), 'the conversation is not shown');
    } finally { inboxes.accountPost = real; }
});

t('done', async () => { actorModule._setActor(null); });

t.run();
