'use strict';
/**
 * Plan 142 (12-22): the audience a page was drawn for decides how it is kept, never its path. A page drawn for nobody
 * that shows only public things stays in the browser and revalidates (`private, no-cache`, a 304 when unchanged).
 * Anything drawn for a person (their name, counts, their own rooms and servers around a public room) and any private
 * content (a private room or server, room and server settings, a room's memory, Vibe, your feeds, a private server's
 * invite page, guests included) is never kept (`private, no-store`). No page names its own policy.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('page-cache-private');
const SITE = 'https://openvibe.chat';
let h, ann, bob;
const KEEP = 'private, no-cache', NEVER = 'private, no-store';
const page = async (path, u, { form = null, headers = {}, method = form ? 'POST' : 'GET' } = {}) => {
    const r = await fetch(`${h.base}${path}`, {
        method, redirect: 'manual',
        headers: { ...(u ? { cookie: `ov_token=${u.token}` } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: SITE } : {}), ...headers },
        body: form ? new URLSearchParams(form).toString() : undefined,
    });
    return { status: r.status, cache: r.headers.get('cache-control'), etag: r.headers.get('etag'), vary: r.headers.get('vary') || '', location: r.headers.get('location'), text: await r.text() };
};
const api = (method, path, u, body) => h.http(method, `/api/chat/servers${path}`, { token: u && u.token, body });

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
});

t('a public room revalidates for a guest; an unchanged one is a 304', async () => {
    assert.strictEqual((await page('/rooms/new', ann, { form: { name: 'Open House' } })).location, '/r/open-house');
    const guest = await page('/r/open-house');
    assert.deepStrictEqual([guest.status, guest.cache], [200, KEEP]);
    const again = await page('/r/open-house', null, { headers: { 'if-none-match': guest.etag, 'cache-control': 'max-age=0' } });
    assert.strictEqual(again.status, 304, 'and an unchanged one is a 304');
});

t('a private room, its settings and memory are never kept', async () => {
    assert.strictEqual((await page('/rooms/new', ann, { form: { name: 'Back Room', private: '1' } })).location, '/r/back-room');
    const own = await page('/r/back-room', ann);
    assert.deepStrictEqual([own.status, own.cache], [200, NEVER], 'a private room');
    const settings = await page('/r/open-house/settings', ann);
    assert.deepStrictEqual([settings.status, settings.cache], [200, NEVER], 'a public room\'s settings');
    const memory = await page('/r/open-house/memory', ann);
    if (memory.status === 200) assert.strictEqual(memory.cache, NEVER, 'a room\'s memory');
});

t('a public server revalidates for a guest; its settings, a private server and its invite page are never kept', async () => {
    assert.strictEqual((await api('POST', '/', ann, { name: 'Town Hall' })).status, 201);
    for (const path of ['/s/town-hall', '/s/town-hall/general']) {
        assert.strictEqual((await page(path)).cache, KEEP, `${path} for a guest`);
        assert.strictEqual((await page(path, bob)).cache, NEVER, `${path} signed in: drawn for Bob, never kept`);
    }
    const settings = await page('/s/town-hall/settings', ann);
    assert.deepStrictEqual([settings.status, settings.cache], [200, NEVER], 'server settings');
    assert.strictEqual((await api('POST', '/', ann, { name: 'Side Room', visibility: 'private' })).status, 201);
    for (const path of ['/s/side-room', '/s/side-room/general']) {
        const r = await page(path, ann);
        assert.deepStrictEqual([r.status, r.cache], [200, NEVER], `${path}: a private server`);
    }
    const code = (await api('POST', '/side-room/invites', ann, {})).body.invite.code;
    const invite = await page(`/join/${code}`);
    assert.match(invite.text, /Side Room/);
    assert.strictEqual(invite.cache, NEVER, 'a private server\'s invite page, even for a guest');
    const publicCode = (await api('POST', '/town-hall/invites', ann, {})).body.invite.code;
    assert.strictEqual((await page(`/join/${publicCode}`)).cache, KEEP, 'a public server\'s invite page revalidates for a guest');
});

t('Vibe and your feeds are never kept', async () => {
    for (const u of [null, ann]) {
        const vibe = await page('/vibe', u);
        assert.strictEqual(vibe.cache, NEVER, `/vibe ${u ? 'signed in' : 'for a guest'}`);
    }
    const feeds = await page('/feeds', ann);
    assert.deepStrictEqual([feeds.status, feeds.cache], [200, NEVER], 'your feeds');
});

t('public-only vs mixed and overrides: the audience decides, not the path', async () => {
    // Ann's own private room and server, named in the rail and side list around every public page she opens.
    assert.strictEqual((await page('/rooms/new', ann, { form: { name: 'Hush Corner', private: '1' } })).location, '/r/hush-corner');
    assert.strictEqual((await api('POST', '/', ann, { name: 'Quiet Guild', visibility: 'private' })).status, 201);
    const publicCode = (await api('POST', '/town-hall/invites', ann, {})).body.invite.code;
    // Ten public pages a guest reads: inert controls, they still revalidate with a validator and a Vary.
    const PUBLIC = ['/', '/rooms', '/servers', '/r/open-house', '/s/town-hall', '/s/town-hall/general', '/updates', '/developers', '/rooms?new=workspace', `/join/${publicCode}`];
    for (const path of PUBLIC) {
        const g = await page(path);
        assert.deepStrictEqual([g.status, g.cache], [200, KEEP], `${path} for a guest`);
        assert.ok(g.etag, `${path} keeps its ETag`);
        assert.match(g.vary, /Accept/i, `${path} varies on Accept`);
        assert.match(g.vary, /Cookie/i, `${path} varies on Cookie`);
        assert.ok(!/Hush Corner|Quiet Guild/.test(g.text), `${path} drawn for a guest shows nothing of Ann's`);
    }
    // The same paths drawn for Ann are mixed: public content inside her own frame. Never kept.
    let named = 0;
    for (const path of PUBLIC) {
        const m = await page(path, ann);
        assert.strictEqual(m.cache, NEVER, `${path} signed in is never kept`);
        if (/Hush Corner|Quiet Guild/.test(m.text)) named++;
    }
    assert.ok(named >= 3, `the signed-in pages do carry Ann's private rooms and servers (${named})`);
    // /updates named its own `public, max-age=300` for everyone; that override is gone.
    assert.strictEqual((await page('/updates', ann)).cache, NEVER, '/updates signed in');
    // A request carrying credentials in Authorization is not a guest's, whatever the cookie says.
    assert.strictEqual((await page('/s/town-hall/general', null, { headers: { authorization: `Bearer ${ann.token}` } })).cache, NEVER, 'Authorization is an audience');
    // An answer that is not a plain 200 is never kept, for a guest either.
    const missing = await page('/s/town-hall/no-such-channel');
    assert.deepStrictEqual([missing.status, missing.cache], [404, NEVER], 'a 404');
});

t('a page drawn with the session cookie is never kept, even when the session check fell back to a guest', async () => {
    // Chat's check of Ann's ov_token times out (Network or Live slow), so the frame is a guest's; the forum channel still
    // reads Community with that cookie, and Community answers with what Ann may see. That page is Ann's, not a guest's.
    const servers = require('../server/rooms/servers');
    const forum = require('../server/rooms/community-forum');
    const session = require('../server/auth/network-session');
    const keep = { verifyManage: forum.verifyManage, list: forum.list, authenticate: session.authenticate };
    const srv = await servers.bySlug('town-hall');
    const owner = { id: ann.id, subject_id: ann.subject_id, username: ann.username };
    forum.verifyManage = async () => ({ space: { slug: 'backstage', style: 'forum' } });
    forum.list = async (_space, token) => ({ space: { slug: 'backstage', name: 'Backstage' }, categories: [],
        threads: token ? [{ slug: 'only-ann', title: 'Seen only with Ann token', author: { username: 'ann' }, reply_count: 0, created_at: new Date().toISOString() }] : [] });
    try {
        await servers.createChannel(srv, owner, { name: 'Backstage', kind: 'forum', community_space: 'backstage' });
        const guest = await page('/s/town-hall/backstage');
        assert.deepStrictEqual([guest.status, guest.cache], [200, KEEP], 'a guest with no cookie still revalidates');
        assert.ok(!/Seen only with Ann token/.test(guest.text));
        session.authenticate = async () => { throw new Error('timeout'); };
        const r = await page('/s/town-hall/backstage', ann);
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /Seen only with Ann token/, 'the forum was read with Ann\'s cookie');
        assert.strictEqual(r.cache, NEVER, 'drawn with Ann\'s cookie: never kept');
    } finally { Object.assign(forum, { verifyManage: keep.verifyManage, list: keep.list }); session.authenticate = keep.authenticate; }
});
