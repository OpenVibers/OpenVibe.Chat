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
const tag = Date.now().toString(36).slice(-5);
const get = async (path, who = me) => { const r = await fetch(`${h.base}${path}`, { headers: { Cookie: `ov_token=${who.token}` }, redirect: 'manual' }); return { status: r.status, text: await r.text(), location: r.headers.get('location') }; };
const post = async (form, who = me) => {
    const r = await fetch(`${h.base}/share`, { method: 'POST', redirect: 'manual', headers: { Cookie: `ov_token=${who.token}`, 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://openvibe.chat' }, body: new URLSearchParams(form).toString() });
    return { status: r.status, location: r.headers.get('location') };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    me = h.addUser(`sharer${tag}`, { subject: ids.newId('user'), display_name: 'Sharer' });
    friend = h.addUser(`friend${tag}`, { subject: ids.newId('user'), display_name: 'Friend' });
    other = h.addUser(`other${tag}`, { subject: ids.newId('user'), display_name: 'Other' });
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
    const r = await post({ to: 'new', username: `@other${tag}`, message: 'For you', url: 'https://openvibe.video/v/1', title: 'A video' });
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

t.run(async () => { if (h && h.close) await h.close(); });
