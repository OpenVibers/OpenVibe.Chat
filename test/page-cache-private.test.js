'use strict';
/**
 * Plan 142 (12-22): public Chat pages stay in the browser and revalidate (`private, no-cache`, a 304 when unchanged),
 * but private content is never kept (`private, no-store`): a private room or server, room and server settings, a
 * room's memory, Vibe, your feeds, a private server's invite page, whoever looks at them, guests included.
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
    return { status: r.status, cache: r.headers.get('cache-control'), etag: r.headers.get('etag'), location: r.headers.get('location'), text: await r.text() };
};
const api = (method, path, u, body) => h.http(method, `/api/chat/servers${path}`, { token: u && u.token, body });

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
});

t('a public room revalidates for a guest and a member; an unchanged one is a 304', async () => {
    assert.strictEqual((await page('/rooms/new', ann, { form: { name: 'Open House' } })).location, '/r/open-house');
    const guest = await page('/r/open-house');
    assert.deepStrictEqual([guest.status, guest.cache], [200, KEEP]);
    const mine = await page('/r/open-house', bob);
    assert.deepStrictEqual([mine.status, mine.cache], [200, KEEP], 'signed in, a public room is still kept');
    const again = await page('/r/open-house', bob, { headers: { 'if-none-match': mine.etag, 'cache-control': 'max-age=0' } });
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

t('a public server revalidates; its settings, a private server and its invite page are never kept', async () => {
    assert.strictEqual((await api('POST', '/', ann, { name: 'Town Hall' })).status, 201);
    for (const path of ['/s/town-hall', '/s/town-hall/general']) {
        assert.strictEqual((await page(path)).cache, KEEP, `${path} for a guest`);
        assert.strictEqual((await page(path, bob)).cache, KEEP, `${path} signed in`);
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
    assert.strictEqual((await page(`/join/${publicCode}`, bob)).cache, KEEP, 'a public server\'s invite page revalidates');
});

t('Vibe and your feeds are never kept', async () => {
    for (const u of [null, ann]) {
        const vibe = await page('/vibe', u);
        assert.strictEqual(vibe.cache, NEVER, `/vibe ${u ? 'signed in' : 'for a guest'}`);
    }
    const feeds = await page('/feeds', ann);
    assert.deepStrictEqual([feeds.status, feeds.cache], [200, NEVER], 'your feeds');
});
