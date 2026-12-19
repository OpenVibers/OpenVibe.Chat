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
let h, ann;
const web = async (path, u) => {
    const r = await fetch(`${h.base}${path}`, { headers: u ? { cookie: `ov_token=${u.token}` } : {}, redirect: 'manual' });
    return { status: r.status, location: r.headers.get('location') || '', robots: r.headers.get('x-robots-tag') || '', text: await r.text() };
};

t('boot', async () => {
    h = await boot();
    require('../server/web/pages');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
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

t.run();
