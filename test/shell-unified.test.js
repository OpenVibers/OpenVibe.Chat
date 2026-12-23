'use strict';
/**
 * Chat's places in one shell (the owner's shots, 12-12):
 *   "switching to vibe gets you stuck in it because theres no back button"  → Vibe (and its Memory) draw the rail;
 *   "maybe hide [the conversations] when on global"                         → Global opens without a conversations column, with one sparkle;
 *   "broken af feature and layout" (a forum channel)                         → Shared's kit draws the forum: tabs for the
 *      order, a search pill, tag chips, a row per post with its face, badges, replies and a relative time, a New post card;
 *   "model selector … needs to function properly" (bge embeddings, whisper speech-to-text offered as chat models)
 *                                                                            → /api/vibe/models asks for chat models only.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('shell unified');
let h, me;
const page = async (path) => (await fetch(`${h.base}${path}`, { headers: { Cookie: `ov_token=${me.token}` } })).text();

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    me = h.addUser(`alex${Date.now().toString(36).slice(-5)}`, { subject: ids.newId('user'), display_name: 'Alex' });
    await h.ctx.upsertUser(h.live.users.get(me.id)); h.netModules.subjects.add(me.subject_id);
});

t('Vibe and its Memory keep the rail (the way back), and on a phone step aside for the app bar', async () => {
    for (const path of ['/vibe', '/vibe/memory']) {
        const html = await page(path);
        assert.match(html, /<div class="oc-app" data-oc-app data-oc-panel="main" data-oc-norail>/, `${path}: inside the shell, no rail on a phone`);
        assert.match(html, /<nav class="oc-rail"(?: data-ov-scroll="overlay")? aria-label="Chat destinations">/, `${path}: the rail`);
        assert.match(html, /class="oc-rail-icon oc-rail-vibe is-active" href="\/vibe" aria-current="page"/, `${path}: Vibe lit`);
        assert.match(html, /class="oc-rail-icon oc-rail-global" href="\/"/, `${path}: Global one tap away`);
    }
    const vibe = await page('/vibe');
    const foot = (vibe.match(/<p class="ovt-side-foot">([\s\S]*?)<\/p>/) || [])[1] || '';
    assert.match(foot, /Computers &amp; robots|Computers & robots/, 'the foot keeps what the rail does not have');
    assert.ok(!/Rooms and servers|Global chat|>Messages</.test(foot), 'the sidebar foot no longer repeats the rail');
});

t('Global chat: collapsed navigation, no conversations column, one AI overview in its header', async () => {
    const html = await page('/');
    assert.match(html, /<div class="oc-app" data-oc-app data-oc-panel="main">/);
    const side = html.match(/<aside class="oc-side"(?: data-ov-scroll="overlay")? aria-label="Global chat navigation">([\s\S]*?)<\/aside>/);
    assert.ok(side, 'the collapsible navigation belongs to Global');
    assert.match(side[1], /<h2>Global chat<\/h2>/);
    assert.doesNotMatch(side[1], /\/messages|Conversations/, 'no DM list in the Global navigation');
    const head = html.match(/<header class="oc-chan-head oc-global-toolbar">([\s\S]*?)<\/header>/);
    assert.ok(head, 'Global has its own toolbar');
    assert.equal((head[1].match(/aria-label="AI overview of this room"/g) || []).length, 1, 'one room insight in the toolbar');
    assert.doesNotMatch(head[1], /aria-label="Chat with Vibe"/, 'the rail still leads to Vibe without a duplicate in the header');
});

t('compact channel headings preserve the full label within the existing access rules', async () => {
    const servers = require('../server/rooms/servers');
    const owner = { id: me.id, subject_id: me.subject_id, username: me.username };
    const visitor = h.addUser('header-visitor', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(visitor.id));
    h.netModules.subjects.add(visitor.subject_id);
    const longLabel = 'Weekend planning and workshop discussion';
    const publicSlug = 'public-header-fixture';
    const privateSlug = 'private-header-fixture';
    const channels = new Map();
    for (const [slug, visibility] of [[publicSlug, 'public'], [privateSlug, 'private']]) {
        await servers.create(owner, { name: slug, slug, visibility });
        const server = await servers.bySlug(slug);
        const channel = await servers.createChannel(server, owner, { name: longLabel, topic: 'Header fixture' });
        channels.set(slug, channel.channel_slug);
    }
    for (const [slug, user, status] of [
        [publicSlug, null, 200],
        [publicSlug, visitor, 200],
        [privateSlug, me, 200],
        [privateSlug, visitor, 404],
        [privateSlug, null, 404],
    ]) {
        const headers = user ? { Cookie: `ov_token=${user.token}` } : {};
        const response = await fetch(`${h.base}/s/${slug}/${channels.get(slug)}`, { headers });
        assert.equal(response.status, status, slug);
        const html = await response.text();
        if (status === 200) {
            assert.ok(html.includes(`<span class="oc-chan-title-text" title="${longLabel}">${longLabel}</span>`));
        } else {
            assert.ok(!html.includes(longLabel) && !html.includes('Header fixture'));
        }
    }
});

t('a forum channel is drawn by the kit', async () => {
    const servers = require('../server/rooms/servers');
    const owner = { id: me.id, subject_id: me.subject_id, username: me.username };
    const slug = `makers-${Date.now().toString(36)}`;
    await servers.create(owner, { name: 'Makers', slug, description: 'People who build things' });
    const srv = await servers.bySlug(slug);
    const forum = require('../server/rooms/community-forum');
    const keep = { verifyManage: forum.verifyManage, list: forum.list };
    const ago = (hrs) => new Date(Date.now() - hrs * 3600e3).toISOString();
    forum.verifyManage = async () => ({ space: { slug: 'showcase', style: 'forum' } });
    forum.list = async () => ({ space: { slug: 'showcase', name: 'Showcase', description: 'Show what you made' }, categories: [{ slug: 'robots', name: 'Robots' }],
        threads: [{ slug: 'pi-robot', title: 'My robot streams itself', author: { username: 'maticus', display_name: 'Maticus' }, reply_count: 7, last_activity_at: ago(2), created_at: ago(30), pinned: true }], viewer: { can_reply: true } });
    try {
        await servers.createChannel(srv, owner, { name: 'Showcase forum', kind: 'forum', community_space: 'showcase' });
        const html = await page(`/s/${slug}/showcase-forum`);
        assert.match(html, new RegExp(`<nav class="ovk-tabs" aria-label="Order"><a href="/s/${slug}/showcase-forum\\?sort=active" aria-current="page"><span>Latest activity</span></a>`));
        assert.match(html, /<form class="ovk-find ovk-find--inset"/, 'a search pill');
        assert.match(html, new RegExp(`<a class="oc-forum-tag" href="/s/${slug}/showcase-forum\\?sort=active&amp;category=robots">Robots</a>`), 'tags as chips');
        assert.match(html, new RegExp(`<li class="ovk-row"><a href="/s/${slug}/showcase-forum\\?post=pi-robot">`), 'a row per post');
        assert.match(html, /<span class="ovk-badge ovk-badge--accent">Pinned<\/span>/);
        // The kit's relative time (08:14, 2 h ago, Yesterday, Mon, Dec 3): a <time> with the ISO only in its datetime.
        const t = (html.match(/<time datetime="[^"]+"(?: data-ovk-ago)?>([^<]+)<\/time>/) || [])[1] || '';
        assert.ok(t && !/^\d{4}-\d\d-\d\dT/.test(t), `a relative time, never the ISO string (${t})`);
        assert.ok(!/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z ·/.test(html), 'no raw ISO time in the words');
        assert.match(html, /<details class="ovk-fold" id="oc-forum-new">/, 'New post is a card that opens');
        assert.match(html, /<div class="oc-app" data-oc-app data-oc-panel="main" data-oc-norail>/, 'the whole width on a phone');
    } finally { Object.assign(forum, keep); }
});

t('Vibe offers only models that can chat', async () => {
    const ai = require('../server/ai/client');
    let asked = null;
    ai._setCatalog(async (o) => { asked = o; return { models: [{ slug: 'deepseek-v4-flash', name: 'DeepSeek V4.1 Flash', kind: 'chat' }, { slug: 'bge-small-en-v1.5', name: 'bge-small-en-v1.5', kind: 'embedding' }, { slug: 'whisper-cpp', name: 'whisper.cpp', kind: 'stt' }] }; });
    try {
        const r = await fetch(`${h.base}/api/vibe/models`, { headers: { Cookie: `ov_token=${me.token}` } });
        const body = await r.json();
        assert.deepEqual(body.models.map((m) => m.slug), ['deepseek-v4-flash']);
        assert.deepEqual(asked, { kind: 'chat' }, 'the catalogue is asked for chat models');
    } finally { ai._setCatalog(null); }
});

t.run(async () => { if (h && h.close) await h.close(); });
