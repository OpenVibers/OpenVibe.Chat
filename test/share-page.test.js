'use strict';
/**
 * Send in Chat (12-12, the owner: "need to interconnect the websites and services between chat, community, deals, pics,
 * video, etc everything better"): /share?url=&title= shows the thing, a message ready with its title and link, and the
 * person's conversations; Send posts it as them and opens the conversation; someone new by @name works too; a
 * conversation that is not theirs is refused; a link that is not http(s) shows nothing to send.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('share page');
let h, me, friend, other, conv;
const get = async (path, who = me) => { const r = await fetch(`${h.base}${path}`, { headers: { Cookie: `ov_token=${who.token}` }, redirect: 'manual' }); return { status: r.status, text: await r.text(), location: r.headers.get('location') }; };
const post = async (form, who = me) => {
    const r = await fetch(`${h.base}/share`, { method: 'POST', redirect: 'manual', headers: { Cookie: `ov_token=${who.token}`, 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://openvibe.chat' }, body: new URLSearchParams(form).toString() });
    return { status: r.status, location: r.headers.get('location') };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    me = h.addUser('sharer', { subject: ids.newId('user'), display_name: 'Sharer' });
    friend = h.addUser('friend', { subject: ids.newId('user'), display_name: 'Friend' });
    other = h.addUser('other', { subject: ids.newId('user'), display_name: 'Other' });
    for (const u of [me, friend, other]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    const c = await require('../server/chat/dm').getOrCreateDirect(me.id, friend.id);
    conv = Number(c && typeof c === 'object' ? c.id : c);
});

t('the page: the thing, the message ready, the conversations', async () => {
    const r = await get(`/share?url=${encodeURIComponent('https://openvibe.pics/p/abc123')}&title=${encodeURIComponent('A sunset over the bay')}`);
    assert.equal(r.status, 200);
    assert.match(r.text, /<a class="oc-share-thing" href="https:\/\/openvibe\.pics\/p\/abc123"[^>]*><strong>A sunset over the bay<\/strong><small>openvibe\.pics<\/small><\/a>/);
    assert.match(r.text, /<textarea name="message" rows="3" maxlength="2000">A sunset over the bay\nhttps:\/\/openvibe\.pics\/p\/abc123<\/textarea>/);
    assert.match(r.text, new RegExp(`<input type="radio" name="to" value="dm:${conv}" checked>`));
    assert.match(r.text, /<strong>Friend<\/strong>/);
    assert.match(r.text, /name="username" placeholder="@username"/);
});

t('Send posts it as the person and opens the conversation', async () => {
    const r = await post({ to: `dm:${conv}`, message: 'Look at this https://openvibe.pics/p/abc123', url: 'https://openvibe.pics/p/abc123', title: 'A sunset' });
    assert.equal(r.status, 303);
    assert.equal(r.location, `/messages/${conv}#oc-compose`);
    const msgs = await require('../server/chat/dm').getMessages(conv, 5);
    const list = Array.isArray(msgs) ? msgs : (msgs && msgs.messages) || [];
    assert.ok(list.some((m) => /openvibe\.pics\/p\/abc123/.test(m.message || m.content || m.text || '')), 'the message is in the conversation');
});

t('someone new by @name', async () => {
    const r = await post({ to: 'new', username: '@other', message: 'For you', url: 'https://openvibe.video/v/1', title: 'A video' });
    assert.equal(r.status, 303);
    assert.match(r.location, /^\/messages\/\d+#oc-compose$/);
});

t('a conversation that is not theirs is refused; a bad link shows nothing to send', async () => {
    const theirs = await require('../server/chat/dm').getOrCreateDirect(friend.id, other.id);
    const id = Number(theirs && typeof theirs === 'object' ? theirs.id : theirs);
    const r = await post({ to: `dm:${id}`, message: 'sneaky', url: 'https://openvibe.pics/p/x', title: 'x' });
    assert.equal(r.status, 303);
    assert.match(r.location, /^\/share\?/, 'sent back to the share page, nothing posted');
    const bad = await get('/share?url=javascript:alert(1)&title=x');
    assert.match(bad.text, /Nothing to send/);
});

// Someone new goes through the DM API's own start (POST /conversations), as the New message form does.
const directBetween = async (a, b) => require('../server/chat/dm').findDirectConversation(a.id, b.id);
const share = (to, message) => post({ to: 'new', username: `@${to.username}`, message, url: 'https://openvibe.pics/p/new1', title: 'New' });
const errorOf = (location) => new URLSearchParams(String(location).split('?')[1] || '').get('error');
const fresh = async (name, opts = {}) => {
    const u = h.addUser(name, { subject: ids.newId('user'), ...opts });
    await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id);
    return u;
};

t('someone new who lets nobody start a conversation is not sent one, and the page says why', async () => {
    const bob = await fresh('bobnobody', { display_name: 'Bob' });
    h.netModules.set('chat.dm_settings', bob.subject_id, { new_conversations: 'nobody' });
    const r = await share(bob, 'Hello Bob');
    assert.equal(r.status, 303);
    assert.match(r.location, /^\/share\?url=/);
    assert.equal(errorOf(r.location), 'Bob is not accepting new conversations');
    assert.ok(!(await directBetween(me, bob)), 'no conversation was opened');
    const back = await get(r.location);
    assert.equal(back.status, 200);
    assert.match(back.text, /<p class="oc-notice oc-error" role="alert">Bob is not accepting new conversations<\/p>/);
});

t('a conversation they already have with someone who lets nobody start one still takes the share', async () => {
    const cleo = await fresh('cleonobody', { display_name: 'Cleo' });
    const c = await require('../server/chat/dm').getOrCreateDirect(me.id, cleo.id);
    const id = Number(c && typeof c === 'object' ? c.id : c);
    h.netModules.set('chat.dm_settings', cleo.subject_id, { new_conversations: 'nobody' });
    const r = await share(cleo, 'Still here');
    assert.equal(r.location, `/messages/${id}#oc-compose`);
    const msgs = await require('../server/chat/dm').getMessages(id, 5);
    const list = Array.isArray(msgs) ? msgs : (msgs && msgs.messages) || [];
    assert.ok(list.some((m) => (m.message || '') === 'Still here'));
});

t('an account minutes old waits before sharing to someone new', async () => {
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const newbie = await fresh('newbie', { created_at: now });
    const dana = await fresh('danaopen');
    const r = await post({ to: 'new', username: '@danaopen', message: 'hi', url: 'https://openvibe.pics/p/x', title: 'x' }, newbie);
    assert.equal(r.status, 303);
    assert.match(errorOf(r.location), /^Your account is too new to start conversations/);
    assert.ok(!(await directBetween(newbie, dana)));
});

t('someone who blocked them is not sent one', async () => {
    const eve = await fresh('eveblocks');
    await require('../server/chat/dm').blockUser(eve.id, me.id);
    const r = await share(eve, 'hi');
    assert.equal(errorOf(r.location), 'Cannot start a conversation with this user');
    assert.ok(!(await directBetween(me, eve)));
});

t.run(async () => { if (h && h.close) await h.close(); });
