'use strict';
/**
 * The crawlable archive pages (server/archive/pages.js, plan-public-chat-1218 piece 2):
 * every page reads through the archive layer, so the rules hold here too — removed,
 * opted-out, hidden-relay, stream-scoped and private-room messages never render, on
 * day pages, person pages, permalinks, search or the sitemap.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-pages');
const SITE = 'https://openvibe.chat';
let h;
const req = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control') || '', loc: r.headers.get('location') || '', text: await r.text() };
};

const SA = 'usr_' + 'A'.repeat(26), SB = 'usr_' + 'B'.repeat(26), SC = 'usr_' + 'C'.repeat(26);
const DAY = '2026-10-26';
const T = (min) => `${DAY}T10:${String(min).padStart(2, '0')}:00.000Z`;
const TODAY = new Date().toISOString().slice(0, 10);

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    const db = require('../server/db/database');
    for (const [id, username, display, subject] of [[9101, 'zedalpha', 'Zed Alpha', SA], [9102, 'zedbob', 'Zed Bob', SB], [9103, 'zedcarol', 'Zed Carol', SC]]) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [id, username, display, subject]);
    }
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [SC]);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id) VALUES (9501, 9102, NULL)');
    await db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (NULL, 'youtube', 'HideFan')");
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9201, 'orchid-room', 'orchid-room', 'community', 'public', 9101, NULL), (9202, 'orchid-private', 'orchid-private', 'community', 'private', 9101, NULL)");
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await cm([9001, null, 9101, null, 'zedalpha', 'orchid visible global', 'chat', 1, 0, 0, null, SA, null, T(0), null]);
    await cm([9002, null, 9101, null, 'zedalpha', 'deletedorchid token', 'chat', 1, 1, 0, null, SA, null, T(1), null]);
    await cm([9003, null, 9103, null, 'zedcarol', 'optoutorchid token', 'chat', 1, 0, 0, null, SC, null, T(2), null]);
    await cm([9004, null, null, null, 'HideFan', 'hiddenorchid part', 'chat', 1, 0, 0, 'youtube', null, null, T(3), null]);
    await cm([9005, null, null, null, 'KickFan', 'kickorchid part', 'chat', 1, 0, 0, 'kick', null, null, T(4), null]);
    await cm([9006, null, 9101, null, 'zedalpha', 'todayorchid global', 'chat', 1, 0, 0, null, SA, null, `${TODAY}T09:00:00.000Z`, null]);
    await cm([9007, null, 9103, null, 'zedcarol', 'optoutonlyday token', 'chat', 1, 0, 0, null, SC, null, '2026-10-20T10:00:00.000Z', null]);
    await cm([9008, 9501, 9102, null, 'zedbob', 'streamorchid part', 'chat', 0, 0, 0, null, SB, null, T(5), 9102]);
    const rm = (row) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?)', row);
    await rm([9001, 9201, 9101, SA, 'roomorchid visible', T(6), 0]);
    await rm([9002, 9202, 9101, SA, 'roomorchid private', T(7), 0]);
});

t('/logs index: search forms and the recent global day', async () => {
    const r = await req('/logs');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('action="/logs/search"'), 'search form');
    assert.ok(r.text.includes('action="/logs/u"'), 'person form');
    assert.ok(r.text.includes(`/logs/global/${TODAY}`), 'today listed (it has a visible message)');
    assert.ok(!r.text.includes('deletedorchid') && !r.text.includes('optoutorchid'), 'index leaks nothing');
});

t('global day page: visible only, canonical, JSON-LD, short cache', async () => {
    const r = await req(`/logs/global/${DAY}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('orchid visible global'), 'visible message renders');
    assert.ok(r.text.includes('kickorchid part'), 'relay message renders');
    for (const banned of ['deletedorchid', 'optoutorchid', 'hiddenorchid', 'streamorchid', 'HideFan']) {
        assert.ok(!r.text.includes(banned), `${banned} never renders`);
    }
    assert.ok(r.text.includes(`rel="canonical" href="${SITE}/logs/global/${DAY}"`), 'canonical names the day page');
    assert.ok(r.text.includes('"@type":"DiscussionForumPosting"') || r.text.includes('"@type": "DiscussionForumPosting"'), 'DiscussionForumPosting JSON-LD');
    assert.ok(r.text.includes('/logs/m/c9001'), 'permalinks present');
    assert.ok(r.text.includes(`/logs/global/2026-10-25`) && r.text.includes(`/logs/global/2026-10-27`), 'prev/next day links');
    assert.match(r.cache, /max-age=60/, 'past day cached 60 s (opt-out within a minute)');
});

t('browser navigation (Accept: text/html) reaches the archive, not the site 404 card', async () => {
    const r = await fetch(`${h.base}/logs/global/${DAY}`, { headers: { Accept: 'text/html,application/xhtml+xml' } });
    assert.strictEqual(r.status, 200);
    assert.ok((await r.text()).includes('orchid visible global'), 'a real browser gets the day page');
});

t('invalid days 404; channel day page stays empty until Live confirms publicity', async () => {
    for (const p of ['/logs/global/2026-02-31', '/logs/global/nope', '/logs/global/2026-1-1']) {
        assert.strictEqual((await req(p)).status, 404, p);
    }
    const ch = await req(`/logs/@zedbob/${DAY}`);
    assert.strictEqual(ch.status, 200);
    assert.ok(!ch.text.includes('streamorchid'), 'unverified stream chat never renders, even on its channel page');
});

t('room day pages: public room renders, private room never does', async () => {
    const pub = await req(`/logs/rooms/orchid-room/${DAY}`);
    assert.strictEqual(pub.status, 200);
    assert.ok(pub.text.includes('roomorchid visible'), 'public room message renders');
    const priv = await req(`/logs/rooms/orchid-private/${DAY}`);
    assert.ok(!priv.text.includes('roomorchid private'), 'private room message never renders');
});

t('person pages: counts follow the rules; opted-out reads empty', async () => {
    const alice = await req('/logs/u/zedalpha');
    assert.strictEqual(alice.status, 200);
    assert.ok(alice.text.includes('orchid visible global') && alice.text.includes('todayorchid global'), "the person's visible messages render");
    assert.ok(!alice.text.includes('deletedorchid'), 'her deleted message does not');
    const carol = await req('/logs/u/zedcarol');
    assert.strictEqual(carol.status, 200);
    assert.ok(!carol.text.includes('optoutorchid') && !carol.text.includes('optoutonlyday'), 'opted-out person: nothing renders');
    assert.ok(carol.text.includes('noindex'), 'empty person page is not indexed');
    const kick = await req('/logs/u/KickFan?platform=kick');
    assert.ok(kick.text.includes('kickorchid part'), 'relay person page renders with its platform');
    const form = await req('/logs/u?name=zedalpha');
    assert.strictEqual(form.status, 302);
    assert.strictEqual(form.loc, '/logs/u/zedalpha', 'form entry redirects to the canonical person URL');
});

t('permalink: target marked with context; deleted and garbage refs 404', async () => {
    const r = await req('/logs/m/c9001');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('id="target"'), 'target message marked');
    assert.ok(r.text.includes('orchid visible global'), 'target text renders');
    assert.strictEqual((await req('/logs/m/c9002')).status, 404, 'a deleted message has no permalink');
    assert.strictEqual((await req('/logs/m/c9003')).status, 404, 'an opted-out message has no permalink');
    assert.strictEqual((await req('/logs/m/nope')).status, 404, 'garbage ref');
    assert.strictEqual((await req('/logs/m/r9002')).status, 404, 'a private-room message has no permalink');
});

t('search: marked matches under the same rules; removed-only words find nothing', async () => {
    const hit = await req('/logs/search?q=orchid&in=global');
    assert.strictEqual(hit.status, 200);
    assert.ok(hit.text.includes('<mark>orchid</mark>'), 'match is marked');
    assert.ok(hit.text.includes('<mark>orchid</mark> visible global'), 'visible matches render (marked; FTS matches whole words, so todayorchid is a different word)');
    assert.ok(!hit.text.includes('deletedorchid') && !hit.text.includes('optoutorchid') && !hit.text.includes('hiddenorchid'), 'removed/opted-out/hidden matches never render');
    assert.ok(hit.text.includes('noindex'), 'search pages are not indexed');
    const miss = await req('/logs/search?q=deletedorchid');
    assert.ok(miss.text.includes('No public archived messages match'), 'a word only in a deleted message finds nothing');
    const relay = await req('/logs/search?q=kickorchid&platform=kick');
    assert.ok(relay.text.includes('<mark>kickorchid</mark> part'), 'platform filter narrows to the relay rows');
    const wrongPlat = await req('/logs/search?q=kickorchid&platform=youtube');
    assert.ok(wrongPlat.text.includes('No public archived messages match'), 'wrong platform finds nothing, never everything');
});

t('sitemap: only days with visible messages; index and robots point at it', async () => {
    const sm = await req('/logs/sitemap.xml');
    assert.strictEqual(sm.status, 200);
    assert.ok(sm.text.includes(`${SITE}/logs/global/${TODAY}`), 'today (has visible messages) is listed');
    assert.ok(!sm.text.includes('/logs/global/2026-10-20'), 'a day whose only messages are opted out is not listed');
    const robots = await req('/robots.txt');
    assert.ok(robots.text.includes('/logs/sitemap.xml'), 'robots names the logs sitemap');
    assert.ok(robots.text.includes('/logs/'), 'robots allows crawling /logs/');
});

t('refused caller: the per-address limit answers 429 (last, it consumes the budget)', async () => {
    let saw429 = false;
    for (let i = 0; i < 220 && !saw429; i++) {
        const r = await fetch(`${h.base}/logs`, { redirect: 'manual' });
        await r.text();
        if (r.status === 429) saw429 = true;
    }
    assert.ok(saw429, 'burst past the per-address limit is refused with 429');
});
