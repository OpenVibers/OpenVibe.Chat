'use strict';
/**
 * A link that opens a conversation with someone (12-18, the owner: "DM Alex directly … a link that opens DMs with me on
 * the chat system … or has them log in"): GET /messages/new?to=<username>. Signed out, it goes to sign-in and comes back
 * with the name; signed in, one press opens the conversation (POST /messages/new). A bad name goes to the inbox.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm-deep-link');
const SITE = 'https://openvibe.chat';
let h, ann, bob;
const web = async (path, u) => {
    const r = await fetch(`${h.base}${path}`, { headers: u ? { cookie: `ov_token=${u.token}` } : {}, redirect: 'manual' });
    return { status: r.status, location: r.headers.get('location') || '', robots: r.headers.get('x-robots-tag') || '', text: await r.text() };
};

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_CALLS: '1', CALL_RING_TIMEOUT_MS: '60000' } });
    require('../server/web/pages');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) {
        await h.ctx.upsertUser(h.live.users.get(u.id));
        h.netModules.subjects.add(u.subject_id);
        h.netFriends.names.set(u.subject_id, { username: u.username });
    }
});

t('signed out: sign in first, then back with the name', async () => {
    const r = await web('/messages/new?to=@alex');
    assert.strictEqual(r.status, 303);
    assert.strictEqual(r.location, `/auth/login?next=${encodeURIComponent('/messages/new?to=alex')}`);
    assert.strictEqual(r.robots, 'noindex');
});

t('signed in: one press opens the conversation', async () => {
    const r = await web('/messages/new?to=alex', ann);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /<h1>Message @alex<\/h1>/);
    assert.match(r.text, /<form method="post" action="\/messages\/new"><input type="hidden" name="username" value="alex"><button class="oc-button" type="submit">Open the conversation<\/button><\/form>/);
});

t('a bad name goes to the inbox, and nothing is echoed', async () => {
    for (const bad of ['', '<script>', 'a', 'x'.repeat(40)]) {
        const r = await web(`/messages/new?to=${encodeURIComponent(bad)}`, ann);
        assert.strictEqual(r.status, 303, bad);
        assert.strictEqual(r.location, '/messages');
    }
});

t('an external Call link retains intent across sign-in but only a Chat confirmation opens and rings', async () => {
    const dm = require('../server/chat/dm');
    const callServer = require('../server/calls/call-server');
    const lifecycle = require('../server/calls/lifecycle');
    const url = `/messages/new?to=bob&subject=${bob.subject_id}&call=1`;
    assert.strictEqual((await web(url)).location, `/auth/login?next=${encodeURIComponent(url)}`);
    assert.equal(await dm.findDirectConversation(ann.id, bob.id), null);
    for (let reload = 0; reload < 2; reload++) {
        const page = await web(url, ann);
        assert.equal(page.status, 200);
        assert.match(page.text, /<h1>Call @bob<\/h1>/);
        assert.ok(page.text.includes(`name="subject_id" value="${bob.subject_id}"`));
        assert.match(page.text, /name="intent" value="call".*Start call/);
        assert.equal(await dm.findDirectConversation(ann.id, bob.id), null, 'reading this page never creates the DM');
    }
    const withoutOrigin = await fetch(h.base + '/messages/new', {
        method: 'POST', redirect: 'manual', headers: { cookie: `ov_token=${ann.token}` },
        body: new URLSearchParams({ intent: 'call', subject_id: bob.subject_id }),
    });
    assert.equal(withoutOrigin.status, 403, 'the signed-in Call flow needs Chat-origin confirmation');
    assert.equal(await dm.findDirectConversation(ann.id, bob.id), null);
    const post = await fetch(h.base + '/messages/new', {
        method: 'POST', redirect: 'manual', headers: { origin: SITE, cookie: `ov_token=${ann.token}` },
        body: new URLSearchParams({ intent: 'call', subject_id: bob.subject_id }),
    });
    assert.equal(post.status, 303);
    const next = post.headers.get('location');
    const match = /^\/call\/(user-[^?]+)\?to=(\d+)&from=(\d+)$/.exec(next || '');
    assert.ok(match, next);
    const [, ch, other, conv] = match;
    assert.equal(Number(other), bob.id);
    assert.equal(Number(conv), Number((await dm.findDirectConversation(ann.id, bob.id)).id));
    assert.ok(callServer.hasInvite(ch, bob.id), 'the existing ring handler invited the intended fictional participant');
    const [ring] = await lifecycle.list({ channelId: ch, kind: 'direct' });
    assert.ok(ring && ['pending', 'ringing'].includes(ring.state));
    for (let refresh = 0; refresh < 2; refresh++) {
        assert.match((await web(next, ann)).text, /Calling Bob/i);
        assert.deepEqual((await lifecycle.list({ channelId: ch, kind: 'direct' })).map(r => r.id), [ring.id], 'refreshing the redirected GET does not ring again');
    }
});

t('a stable-subject Message landing passes the subject to the existing compose form', async () => {
    const page = await web(`/messages/new?to=bob&subject=${bob.subject_id}`, ann);
    assert.equal(page.status, 200);
    assert.ok(page.text.includes(`name="subject_id" value="${bob.subject_id}"`));
    assert.doesNotMatch(page.text, /name="intent" value="call"/);
});

t('a link whose current handle no longer matches the stable subject is not opened', async () => {
    for (const q of ['', '&call=1']) {
        const r = await web(`/messages/new?to=bob&subject=${ann.subject_id}${q}`, ann);
        assert.strictEqual(r.status, 303);
        assert.strictEqual(r.location, '/messages?error=Recipient%20unavailable');
    }
});

t.run();
