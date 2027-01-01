'use strict';
/**
 * The crawlable archive pages (server/archive/pages.js, plan-public-chat-1218 piece 2):
 * every page reads through the archive layer, so the rules hold here too — removed,
 * opted-out, hidden-relay, stream-scoped and private-room messages never render, on
 * day pages, person pages, permalinks, search or the sitemap.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

// Fixed test clock: the 62-day sitemap window and the next-UTC-midnight bound are deterministic forever.
const RealDate = Date;
const FIXED_NOW = Date.parse('2026-12-21T12:00:00.000Z');
class FixedDate extends RealDate {
    constructor(...args) { if (args.length === 0) super(FIXED_NOW); else super(...args); }
    static now() { return FIXED_NOW; }
}
globalThis.Date = FixedDate;

const t = suite('archive-pages');
const SITE = 'https://openvibe.chat';
let h;
const req = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control') || '', loc: r.headers.get('location') || '', text: await r.text() };
};

const SA = 'usr_' + 'A'.repeat(26), SB = 'usr_' + 'B'.repeat(26), SC = 'usr_' + 'C'.repeat(26);
const DAY = '2026-12-20';
const PREV_DAY = '2026-12-19';
const TODAY = '2026-12-21';
const FUTURE_DAY = '2026-12-22';
const OPTOUT_DAY = '2026-12-17';
const T = (min) => `${DAY}T10:${String(min).padStart(2, '0')}:00.000Z`;

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } }); // gate on: the pages stay off in production until the opt-out control exists
    assert.strictEqual(typeof require('../server/archive/pages').createLogRoutes, 'function');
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
    await cm([9007, null, 9103, null, 'zedcarol', 'optoutonlyday token', 'chat', 1, 0, 0, null, SC, null, `${OPTOUT_DAY}T10:00:00.000Z`, null]);
    await cm([9011, null, 9101, null, 'zedalpha', 'futureorchid global', 'chat', 1, 0, 0, null, SA, null, `${FUTURE_DAY}T10:00:00.000Z`, null]);
    await cm([9008, 9501, 9102, null, 'zedbob', 'streamorchid part', 'chat', 0, 0, 0, null, SB, null, T(5), 9102]);
    const rm = (row) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?)', row);
    await rm([9001, 9201, 9101, SA, 'roomorchid visible', T(6), 0]);
    await rm([9002, 9202, 9101, SA, 'roomorchid private', T(7), 0]);
    // Normal-Chat anonymous exclusions the archive must mirror: the staff workspace room,
    // assistant (Vibe) rooms, and channels of archived servers never render.
    // Boot seeds the real staff room; make it (artificially) public to prove the archive still excludes it.
    await db.run("UPDATE rooms SET visibility = 'public', workspace = 1 WHERE slug = 'staff'");
    const staffRoom = await db.get("SELECT id FROM rooms WHERE slug = 'staff'");
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, assistant) VALUES (9204, 'vibe-private', 'Vibe Private', 'community', 'public', 9101, NULL, 1)");
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id, archived_at) VALUES (303, 'arch-lab', 'Arch Lab', 'public', 9101, '2026-10-01T00:00:00.000Z'), (304, 'chan-lab', 'Chan Lab', 'public', 9101, NULL)");
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (9205, 'arch-chan-int', 'Arch Chan', 'community', 'public', 9101, 303, 'arch-general'), (9206, 'chan-internal-slug', 'Chan Room', 'community', 'public', 9101, 304, 'general-chan')");
    await rm([9003, staffRoom.id, 9101, SA, 'staffroomsecret part', T(8), 0]);
    await rm([9004, 9204, 9101, SA, 'assistantsecret part', T(9), 0]);
    await rm([9005, 9205, 9101, SA, 'archivedsecret part', T(10), 0]);
    await rm([9006, 9206, 9101, SA, 'channelorchid visible', T(11), 0]);
    await db.logRelayMessage({ platform: 'twitch', channel: '9747', channelName: 'Desktop', username: 'LogFan', message: 'relayorchid visible', sentAt: `${DAY}T10:20:00Z` });
    await db.logRelayMessage({ platform: 'twitch', channel: '9747', channelName: 'Desktop', username: 'LogFan', message: 'relayorchid future', sentAt: `${FUTURE_DAY}T10:20:00Z` });
    // A renamed account: snapshot name is the OLD username; the stable subject must win the link.
    const SD = 'usr_' + 'D'.repeat(26);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9104, ?, ?, ?)', ['zedrenamed', 'Zed Renamed', SD]);
    await cm([9009, null, 9104, null, 'oldname-zed', 'renamedorchid visible', 'chat', 1, 0, 0, null, SD, null, T(12), null]);
    globalThis.__SD = SD;
    // Legacy native account with no subject: no durable identity to opt out, so it stays out.
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9105, ?, ?, NULL)', ['legacyzed', 'Legacy Zed']);
    await cm([9010, null, 9105, null, 'legacyzed', 'legacyorchid visible', 'chat', 1, 0, 0, null, null, null, T(13), null]);
});

// The owner, 12-31 ("clicking this is broken"): Global's mood line, in the chat framed on openvibe.live, led to the day's log
// and the browser said it can't open the page: only Chat itself might frame a log.
t('a log opens in the frame of the OpenVibe site that shows the chat, and only there', async () => {
    const LIVE = 'https://openvibe.live', framed = (site) => ({ headers: { Accept: 'text/html', cookie: `ov_embed=${encodeURIComponent(site)}` } });
    for (const p of [`/logs/global/${DAY}`, '/logs/m/none']) {   // a day, and a page that is not there (one limit of 120 a minute for this whole file)
        const r = await fetch(h.base + p, framed(LIVE)), html = await r.text();
        assert.match(r.headers.get('content-security-policy'), /frame-ancestors https:\/\/openvibe\.live(;|$)/, `${p}: that site may frame it`);
        assert.strictEqual(r.headers.get('cache-control'), 'no-store', `${p}: a framed page is not kept`);
        assert.match(html, /<nav class="ov-logs-nav ov-logs-back" aria-label="Back"><a class="ov-logs-chip" href="\/">/, `${p}: its own way back to Global`);
        const evil = await fetch(h.base + p, framed('https://evil.example'));
        assert.match(evil.headers.get('content-security-policy'), /frame-ancestors 'self'/, `${p}: a cookie naming another site opens no frame`);
        const plain = await fetch(h.base + p, { headers: { Accept: 'text/html' } }), own = await plain.text();
        assert.match(plain.headers.get('content-security-policy'), /frame-ancestors 'self'/, `${p}: on its own as before`);
        assert.ok(!/<nav[^>]*openvibe-navbar/.test(html) && !/<footer[^>]*ov-footer/.test(html) && /<nav[^>]*openvibe-navbar/.test(own), `${p}: the host has the bar and the footer`);
        assert.ok(!own.includes('aria-label="Back"'), `${p}: no second way back there`);
        assert.match(plain.headers.get('vary') || '', /Cookie/i, `${p}: one address, two answers`);
    }
});
t('/logs index: one search box and the recent global day', async () => {
    const r = await req('/logs');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('action="/logs/search"'), 'search form');
    assert.ok(r.text.includes('data-ov-searchbox="/logs/suggest"') && !r.text.includes('action="/logs/u"'), 'one box takes names too: no second person form');
    assert.ok(r.text.includes(`/logs/global/${TODAY}`), 'today listed (it has a visible message)');
    assert.ok(!r.text.includes('deletedorchid') && !r.text.includes('optoutorchid'), 'index leaks nothing');
});

t('global day page: visible only, canonical, JSON-LD, never shared-cacheable', async () => {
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
    assert.ok(r.text.includes(`/logs/u/${globalThis.__SD}`), 'renamed account links by stable subject, not snapshot name');
    assert.ok(!r.text.includes('legacyorchid') && !r.text.includes('legacyzed'), 'legacy native messages without an opt-out identity are withheld');
    // The arrows go to the nearest days with public lines: the next one is TODAY; before DAY there is only the opted-out day.
    assert.ok(r.text.includes(`href="/logs/global/${TODAY}" rel="next"`), 'next day with lines');
    assert.ok(!r.text.includes(`/logs/global/${PREV_DAY}`) && !r.text.includes(`/logs/global/${OPTOUT_DAY}`), 'no arrow to a day without public lines');
    assert.ok(r.cache === 'private, no-cache' && !r.cache.includes('public'), 'past day revalidates in this browser only: viewer chrome is never shared-cached and removals leave at once');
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

t('person and author-filtered search ignore a directory-only alias and excluded stream evidence', async () => {
    const db = require('../server/db/database');
    for (const user of [
        [9110, 'pages-display', 'PageAlias', 'usr_' + 'G'.repeat(26)],
        [9111, 'pagealias', 'Directory Row', 'usr_' + 'H'.repeat(26)],
        [9112, 'stream-display', 'PageAlias', 'usr_' + 'J'.repeat(26)],
    ]) await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', user);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id) VALUES (9512, 9112, NULL)');
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
        VALUES (9910, NULL, 9110, 'pages-display', 'lookupfixture visible', 'chat', 1, 0, 0, ?, ?),
               (9912, 9512, 9112, 'stream-display', 'lookupfixture stream', 'chat', 0, 0, 0, ?, ?)`,
        ['usr_' + 'G'.repeat(26), T(41), 'usr_' + 'J'.repeat(26), T(42)]);
    for (const url of ['/logs/u/PageAlias', '/logs/search?q=lookupfixture&from=PageAlias']) {
        const r = await req(url);
        assert.equal(r.status, 200, url);
        assert.ok(r.text.includes('<a href="/logs/m/c9910"') || r.text.includes('/logs/m/c9910'), 'the visible matching author still appears');
        assert.ok(!r.text.includes('/logs/m/c9912'), 'a stream outside the archive does not qualify');
    }
});

t('person and author-filtered search resolve an all-digit public username', async () => {
    const db = require('../server/db/database');
    const subject = 'usr_' + 'N'.repeat(26);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [9113, '9101', 'Archive Number', subject]);
    await db.run(`INSERT INTO chat_messages (id, user_id, username, subject_id, message, message_type, is_global, is_deleted, is_filtered, timestamp)
        VALUES (9913, 9113, '9101', ?, 'numberfixture visible', 'chat', 1, 0, 0, ?)`, [subject, T(43)]);
    for (const path of ['/logs/u/9101', '/logs/search?q=numberfixture&from=9101', '/logs/u/Archive%20Number', '/logs/u/' + subject]) {
        const r = await req(path);
        assert.strictEqual(r.status, 200, path);
        assert.ok(r.text.includes('/logs/m/c9913'), path);
        assert.ok(!r.text.includes('/logs/m/c9001'), 'a different author with that database ID does not match');
    }
    const unknown = await req('/logs/u/9113');
    assert.strictEqual(unknown.status, 200);
    assert.ok(unknown.text.includes('noindex') && !unknown.text.includes('/logs/m/c9913'), 'database IDs are not public names');
});

t('permalink: target marked with context; deleted and garbage refs 404', async () => {
    const r = await req('/logs/m/c9001');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('id="target"'), 'target message marked');
    assert.ok(r.text.includes('orchid visible global'), 'target text renders');
    assert.strictEqual((await req('/logs/m/c9002')).status, 404, 'a deleted message has no permalink');
    assert.strictEqual((await req('/logs/m/c9003')).status, 404, 'an opted-out message has no permalink');
    assert.strictEqual((await req('/logs/m/c9010')).status, 404, 'a subjectless native message has no permalink');
    assert.strictEqual((await req('/logs/m/nope')).status, 404, 'garbage ref');
    assert.strictEqual((await req('/logs/m/r9002')).status, 404, 'a private-room message has no permalink');
});

t('search by days: one day from and to finds that day; a day that is not a day says how to write it', async () => {
    const one = await req(`/logs/search?q=orchid&after=${DAY}&before=${DAY}`);
    assert.strictEqual(one.status, 200);
    assert.ok(one.text.includes('visible global'), 'From day = To day searches that whole day');
    const bad = await req('/logs/search?q=orchid&before=2026-13-45');
    assert.strictEqual(bad.status, 200);
    assert.ok(bad.text.includes('Write each day like 2026-12-01.'), 'a bad day is named');
    assert.ok(!bad.text.includes('No public archived messages match'), 'not shown as an empty archive');
    const offset = await req(`/logs/search?q=orchid&after=${DAY}T00:00:00%2B99:99`);
    assert.ok(offset.text.includes('Write each day like 2026-12-01.'), 'an offset that is no offset is named too, not shown as no match');
    const nbsp = await req(`/logs/search?q=orchid&after=${DAY}T00:00:00%C2%A0Z`);
    assert.ok(nbsp.text.includes('Write each day like 2026-12-01.'), 'a no-break space before the zone (ov_ts reads it as NULL) is named, not shown as no match');
    const nano = await req(`/logs/search?q=orchid&before=${DAY}T10:00:00.000000000Z`);
    assert.ok(nano.text.includes('visible global'), 'nine fraction digits still search');
});

t('a day page and a one-day search reach the last microsecond of the day', async () => {
    const db = require('../server/db/database');
    await db.run(`INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
        VALUES (9091, 9101, 'zedalpha', 'lastmicro orchid', 'chat', 1, 0, 0, ?, ?)`, [SA, `${DAY}T23:59:59.999500Z`]);
    try {
        const page = await req(`/logs/global/${DAY}`);
        assert.strictEqual(page.status, 200);
        assert.ok(page.text.includes('lastmicro orchid'), 'the day page lists a message stored at 23:59:59.999500');
        const next = await req(`/logs/global/${TODAY}`);
        assert.ok(!next.text.includes('lastmicro orchid'), 'the next day does not');
        const search = await req(`/logs/search?q=orchid&after=${DAY}&before=${DAY}`);
        assert.ok(search.text.includes('lastmicro'), 'From day = To day finds it too');
    } finally {
        await db.run('DELETE FROM chat_messages WHERE id = 9091');
    }
});

t('day page times honour ?tz= (reader zone), fall back to UTC, and prev/next keep the zone', async () => {
    const zoned = await req(`/logs/global/${DAY}?tz=America/New_York`);
    assert.strictEqual(zoned.status, 200);
    assert.ok(zoned.text.includes(`<time datetime="${DAY}T10:00:00.000Z">05:00</time>`), `10:00 UTC reads 05:00 in New York (EST in December on ${DAY})`);
    assert.ok(zoned.text.includes('Times are America/New_York'), 'the zone is named on the page');
    assert.ok(zoned.text.includes(`/logs/global/${TODAY}?tz=America%2FNew_York`), 'the next-day arrow keeps the zone');
    const bad = await req(`/logs/global/${DAY}?tz=Not/AZone`);
    assert.ok(bad.text.includes(`<time datetime="${DAY}T10:00:00.000Z">10:00</time>`) && bad.text.includes('Times are UTC.'), 'an unknown zone is ignored, never an error page');
    const plain = await req(`/logs/global/${DAY}`);
    assert.ok(plain.text.includes('>10:00</time>') && plain.text.includes('Times are UTC.'), 'no tz keeps the UTC rendering');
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
    const legacy = await req('/logs/search?q=legacyorchid');
    assert.ok(legacy.text.includes('No public archived messages match'), 'a subjectless native message cannot be found through search');
    const relay = await req('/logs/search?q=kickorchid&platform=kick');
    assert.ok(relay.text.includes('<mark>kickorchid</mark> part'), 'platform filter narrows to the relay rows');
    const wrongPlat = await req('/logs/search?q=kickorchid&platform=youtube');
    assert.ok(wrongPlat.text.includes('No public archived messages match'), 'wrong platform finds nothing, never everything');
});

t('sitemap: only days with visible messages; index and robots point at it', async () => {
    const sm = await req('/logs/sitemap.xml');
    assert.strictEqual(sm.status, 200);
    assert.match(sm.cache, /no-store/, 'the visibility-sensitive sitemap is never retained by caches');
    assert.ok(sm.text.includes(`${SITE}/logs/global/${TODAY}`), 'today (has visible messages) is listed');
    assert.ok(!sm.text.includes(`/logs/global/${OPTOUT_DAY}`), 'an opted-out-only day inside the window is not listed');
    assert.ok(sm.text.includes(`${SITE}/logs/rooms/orchid-room/${DAY}`), 'a public standalone room day is listed');
    assert.ok(sm.text.includes(`${SITE}/logs/rooms/chan-lab/general-chan/${DAY}`), 'a public server channel day is listed by server and channel slug');
    assert.ok(sm.text.includes(`${SITE}/logs/relay/twitch/${DAY}`), 'a relay day with visible messages is listed');
    assert.ok(!sm.text.includes(`/logs/global/${FUTURE_DAY}`), 'a next-day record is outside the window');
    assert.ok(!sm.text.includes(`/logs/relay/twitch/${FUTURE_DAY}`), 'a next-day relay record is outside the window');
    for (const hidden of ['orchid-private', 'staff', 'vibe-private', 'arch-lab/arch-general', 'chan-lab/chan-internal-slug']) {
        assert.ok(!sm.text.includes(`/logs/rooms/${hidden}/`), `${hidden} is not a public day page`);
    }
    const db = require('../server/db/database');
    await db.run("UPDATE rooms SET visibility = 'private' WHERE slug = 'orchid-room'");
    const wentPrivate = await req('/logs/sitemap.xml');
    assert.ok(!wentPrivate.text.includes('/logs/rooms/orchid-room/'), 'a room going private leaves the sitemap at once');
    await db.run("UPDATE rooms SET visibility = 'public' WHERE slug = 'orchid-room'");
    await db.run('UPDATE room_messages SET archive_removed_at = ov_now() WHERE id = 9001');
    const removed = await req('/logs/sitemap.xml');
    assert.ok(!removed.text.includes('/logs/rooms/orchid-room/'), 'an archive removal leaves the sitemap at once');
    await db.run('UPDATE room_messages SET archive_removed_at = NULL WHERE id = 9001');
    const restored = await req('/logs/sitemap.xml');
    assert.ok(restored.text.includes(`${SITE}/logs/rooms/orchid-room/${DAY}`), 'the public room returns when visible again');
    const robots = await req('/robots.txt');
    assert.ok(robots.text.includes('/logs/sitemap.xml'), 'robots names the logs sitemap');
    assert.ok(robots.text.includes('/logs/'), 'robots allows crawling /logs/');
});

t('publicDays caps its combined result set and reports truncation at the boundary', async () => {
    const { createChatArchive } = require('../server/archive/archive');
    const archive = createChatArchive(require('../server/db/database'));
    const all = await archive.publicDays({ since: DAY, until: FUTURE_DAY });
    assert.ok(!all.global.includes(FUTURE_DAY) && !all.relays.some((r) => r.day === FUTURE_DAY), 'the next UTC day is excluded at the upper bound');
    const total = all.global.length + all.rooms.length + all.channels.length + all.relays.length;
    assert.ok(total > 1, `fixture has multiple public day pages (${total})`);
    const one = await archive.publicDays({ since: DAY, until: FUTURE_DAY, limit: 1 });
    const got = one.global.length + one.rooms.length + one.channels.length + one.relays.length;
    assert.strictEqual(got, 1, 'total day pages are capped at the requested limit');
    assert.strictEqual(one.truncated, true, 'truncation is reported when more pages exist');
    assert.ok(!('limit' in one), 'result shape stays the four day arrays plus truncated');
});

t('staff workspace, assistant rooms and archived servers never render; server channels resolve by channel slug', async () => {
    const staff = await req(`/logs/rooms/staff/${DAY}`);
    assert.ok(!staff.text.includes('staffroomsecret'), 'the staff workspace room is staff-only, even marked public');
    const vibe = await req(`/logs/rooms/vibe-private/${DAY}`);
    assert.ok(!vibe.text.includes('assistantsecret'), 'assistant rooms are never public archive surfaces');
    const arch = await req(`/logs/rooms/arch-lab/arch-general/${DAY}`);
    assert.ok(!arch.text.includes('archivedsecret'), 'an archived server\'s channels stay out');
    const chan = await req(`/logs/rooms/chan-lab/general-chan/${DAY}`);
    assert.strictEqual(chan.status, 200);
    assert.ok(chan.text.includes('channelorchid visible'), 'a server channel resolves by its actual channel slug');
    const byInternal = await req(`/logs/rooms/chan-lab/chan-internal-slug/${DAY}`);
    assert.ok(!byInternal.text.includes('channelorchid visible'), 'the internal room slug is not the channel slug');
    const standalone = await req(`/logs/rooms/chan-internal-slug/${DAY}`);
    assert.ok(!standalone.text.includes('channelorchid visible'), 'standalone room route never matches a server channel');
    const search = await req('/logs/search?q=staffroomsecret');
    assert.ok(search.text.includes('No public archived messages match'), 'staff room text is unsearchable too');
});

t('the Markdown form a page names is there, says what the page says, and hides what the page hides', async () => {
    const pages = [[`/logs/global/${DAY}`, 'orchid visible global'], [`/logs/rooms/orchid-room/${DAY}`, 'roomorchid visible'], [`/logs/rooms/chan-lab/general-chan/${DAY}`, 'channelorchid visible'],
        ['/logs/u/zedalpha', 'orchid visible global'], ['/logs/m/c9001', 'orchid visible global']];
    for (const [path, words] of pages) {
        const html = await req(path);
        assert.ok(html.text.includes(`href="${SITE}${path}.md"`), `${path} names its Markdown form`);
        for (const address of [`${path}.md`, `${path}?format=markdown`]) {
            const md = await req(address);
            assert.deepStrictEqual([md.status, md.type.split(';')[0], md.cache], [200, 'text/markdown', 'private, no-cache'], address);
            assert.ok(md.text.includes(words), `${address} carries the words of the page`);
            assert.ok(!/deletedorchid|optoutorchid|hiddenorchid|<script/.test(md.text), `${address} leaves out what the page leaves out`);
        }
    }
    for (const path of ['/logs/m/c9002', '/logs/m/c9003', '/logs/m/nonsense', `/logs/rooms/orchid-private/${DAY}`, `/logs/rooms/staff/${DAY}`, '/logs/mine', '/logs/search', '/logs/blackouts']) {
        const md = await req(`${path}.md`);
        assert.ok(md.status === 404 && !/orchid|secret/.test(md.text), `${path}.md is not there: ${md.status}`);
    }
});

t('a Markdown copy is kept like its page, and a failed read is an error, not "not there"', async () => {
    const ok = await req('/logs/m/c9001.md');
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.cache, 'private, no-cache', 'a removed line leaves its copy at once, as it leaves the page (was public, max-age=300)');
    const tag = (await fetch(`${h.base}/logs/m/c9001.md`)).headers.get('etag');
    const again = await fetch(`${h.base}/logs/m/c9001.md`, { headers: { 'if-none-match': tag } });
    assert.deepStrictEqual([again.status, again.headers.get('cache-control')], [304, 'private, no-cache'], 'an unchanged copy is a 304, kept the same way');
    const gone = await req('/logs/m/c9002.md');
    assert.deepStrictEqual([gone.status, gone.cache], [404, 'no-store'], 'a line that is not there is not kept either');
    const db = require('../server/db/database');
    const { all, get } = db;
    db.all = async () => { throw new Error('archive read refused'); };
    db.get = async () => { throw new Error('archive read refused'); };
    let down;
    try { down = await req(`/logs/global/${DAY}.md`); } finally { db.all = all; db.get = get; }
    assert.ok(down.status >= 500 && down.cache === 'no-store', `a read that failed answers a 5xx, not a 404 that tells a crawler the day is gone: ${down.status} ${down.cache}`);
    assert.strictEqual((await req(`/logs/global/${DAY}.md`)).status, 200, 'and the next read answers again');
});

t('a Markdown address that is not there counts once against the limit, as its page does, and is read once', async () => {
    const left = async (path) => { const r = await fetch(`${h.base}${path}`, { redirect: 'manual' }); await r.text(); return [r.status, Number(r.headers.get('ratelimit-remaining'))]; };
    for (const path of ['/logs/m/c9002.md', '/logs/m/nonsense.md', `/logs/rooms/orchid-private/${DAY}.md`, '/logs/search.md?q=orchid', '/logs/mine.md']) {
        const [first, a] = await left(path);
        const [second, b] = await left(path);
        assert.deepStrictEqual([first, second], [404, 404], path);
        assert.strictEqual(a - b, 1, `${path}: one request spends one (it spent ${a - b}: the layer asked the page again over HTTP)`);
    }
    const [, a] = await left('/logs/m/c9002');
    const [, b] = await left('/logs/m/c9002');
    assert.strictEqual(a - b, 1, 'as its page');
});

t('a Markdown copy reads the address it was asked for: a person on one platform, not every platform\'s namesake', async () => {
    const kick = await req('/logs/u/KickFan?platform=kick&format=markdown');
    assert.strictEqual(kick.status, 200);
    assert.ok(kick.text.includes('kickorchid part') && kick.text.includes(`canonical: "${SITE}/logs/u/KickFan?platform=kick"`), 'the Kick name, under its own address');
    const yt = await req('/logs/u/KickFan?platform=youtube&format=markdown');
    const page = await req('/logs/u/KickFan?platform=youtube');
    assert.ok(!page.text.includes('kickorchid'), 'the page with ?platform=youtube has no Kick line');
    assert.ok(!yt.text.includes('kickorchid'), `nor has its Markdown copy (${yt.status})`);
});

t('a name that ends in ".md" has its own page, and its own Markdown copy', async () => {
    const db = require('../server/db/database');
    const cm = (id, name, text, min) => db.run(`INSERT INTO chat_messages (id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, timestamp)
        VALUES (?, ?, ?, 'chat', 1, 0, 0, 'youtube', ?)`, [id, name, text, T(min)]);
    await cm(9020, 'notes.md', 'mdnameorchid one', 30);
    await cm(9021, 'notes', 'plainnotesorchid two', 31);
    const line = await req('/logs/m/c9020');
    assert.ok(line.text.includes('href="/logs/u/notes.md/?platform=youtube"'), 'the line links its writer with a slash after the name');
    const own = await req('/logs/u/notes.md/?platform=youtube');
    assert.deepStrictEqual([own.status, own.type.split(';')[0]], [200, 'text/html']);
    assert.ok(own.text.includes('mdnameorchid') && !own.text.includes('plainnotesorchid'), 'the page is the ".md" name\'s, not "notes"\'s');
    assert.ok(own.text.includes(`href="${SITE}/logs/u/notes.md.md"`), 'and names its Markdown copy');
    const md = await req('/logs/u/notes.md.md?platform=youtube');
    assert.deepStrictEqual([md.status, md.type.split(';')[0]], [200, 'text/markdown']);
    assert.ok(md.text.includes('mdnameorchid') && !md.text.includes('plainnotesorchid'), 'the copy is the ".md" name\'s too');
    const plain = await req('/logs/u/notes.md');
    assert.ok(plain.text.includes('plainnotesorchid') && !plain.text.includes('mdnameorchid'), '/logs/u/notes.md is the copy of "notes"');
    assert.strictEqual((await req('/logs/u?name=notes.md&platform=youtube')).loc, '/logs/u/notes.md/?platform=youtube', 'the lookup form lands on the page');
});

t('md-name-canonical: the Markdown copy of a ".md" name names that name\'s page, not the copy of "notes"', async () => {
    const r = await fetch(`${h.base}/logs/u/notes.md.md?platform=youtube`, { redirect: 'manual' });
    const text = await r.text();
    const page = `${SITE}/logs/u/notes.md/?platform=youtube`;
    assert.deepStrictEqual([r.status, (r.headers.get('content-type') || '').split(';')[0], r.headers.get('cache-control')], [200, 'text/markdown', 'private, no-cache']);
    assert.ok(text.includes('mdnameorchid') && !text.includes('plainnotesorchid'), 'the ".md" name\'s lines');
    assert.ok(text.includes(`canonical: ${JSON.stringify(page)}`), `the copy's canonical is the slash page: ${text.slice(0, 300)}`);
    assert.ok(text.includes(`](${page})`), 'its HTML link is the slash page');
    assert.ok(String(r.headers.get('link') || '').includes(`<${page}>; rel="canonical"`), `the Link header too: ${r.headers.get('link')}`);
    assert.ok(!text.includes(`${SITE}/logs/u/notes.md?`), 'never the other name\'s Markdown address');
    const ghost = await req('/logs/u/ghostnobody.md.md');
    assert.deepStrictEqual([ghost.status, ghost.type.split(';')[0]], [404, 'text/markdown'], 'a ".md" name with nothing public is still a Markdown 404');
});

t('duplicate-platform-selection: a repeated ?platform= reads the same in a page and in its Markdown copy', async () => {
    for (const [qs, kick] of [['platform=kick&platform=youtube', true], ['platform=youtube&platform=kick', false]]) {
        const page = await req(`/logs/u/KickFan?${qs}`);
        const md = await req(`/logs/u/KickFan.md?${qs}`);
        assert.strictEqual(page.text.includes('kickorchid part'), kick, `the page with ?${qs} reads its first platform`);
        assert.strictEqual(md.text.includes('kickorchid part'), kick, `and so does its Markdown copy (${md.status})`);
        assert.strictEqual(md.status, kick ? 200 : 404, `?${qs}`);
    }
    const page = await req('/logs/u/notes.md/?platform=youtube&platform=kick');
    const md = await req('/logs/u/notes.md.md?platform=youtube&platform=kick');
    assert.ok(page.text.includes('mdnameorchid') && md.text.includes('mdnameorchid'), 'a ".md" name too');
});

t('log-area-case: /LOGS/… is the log too (Express routes it so): it spends the same limit, once, and has the same Markdown', async () => {
    // Its own address (the test's peer is the trusted proxy): the file's clock stands still, so the limit's window never ends.
    const headers = { 'x-forwarded-for': '203.0.113.41' };
    const left = async (path) => { const r = await fetch(`${h.base}${path}`, { redirect: 'manual', headers }); await r.text(); return [r.status, r.headers.get('ratelimit-remaining')]; };
    for (const path of ['/LOGS/m/c9001', '/Logs/m/c9001.md', '/LOGS.md', '/LOGS/u/KickFan?format=markdown']) {
        const [first, a] = await left(path);
        const [, b] = await left(path);
        assert.ok(a !== null && Number(a) - Number(b) === 1, `${path} (${first}): one request spends one of the log's limit (remaining ${a} then ${b})`);
    }
    const r = await fetch(`${h.base}/LOGS/m/c9001.md`, { redirect: 'manual', headers });
    const md = { status: r.status, type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control') || '', text: await r.text() };
    assert.deepStrictEqual([md.status, md.type.split(';')[0], md.cache], [200, 'text/markdown', 'private, no-cache']);
    assert.ok(md.text.includes('orchid visible global'), 'the line\'s own Markdown');
});

t('lookup-markdown: the person lookup asked for in Markdown sends the reader on to the Markdown of the page it lands on', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.42' };
    for (const [path, loc] of [
        ['/logs/u?name=zedalpha&format=markdown', '/logs/u/zedalpha.md'],
        ['/logs/u.md?name=zedalpha', '/logs/u/zedalpha.md'],
        ['/logs/u?name=KickFan&platform=kick&format=markdown', '/logs/u/KickFan.md?platform=kick'],
        ['/logs/u.md?name=notes.md&platform=youtube', '/logs/u/notes.md.md?platform=youtube'],
        ['/LOGS/U?name=zedalpha&format=markdown', '/logs/u/zedalpha.md'],
        ['/logs/u.md', '/logs.md'],
    ]) {
        const r = await fetch(`${h.base}${path}`, { redirect: 'manual', headers });
        await r.text();
        assert.deepStrictEqual([r.status, r.headers.get('location'), r.headers.get('cache-control')], [302, loc, 'no-store'], `${path} (was a Markdown 404)`);
    }
    const there = await fetch(`${h.base}/logs/u/KickFan.md?platform=kick`, { headers });
    assert.ok(there.status === 200 && (await there.text()).includes('kickorchid part'), 'and that is the person\'s Markdown');
    const page = await fetch(`${h.base}/logs/u?name=zedalpha`, { redirect: 'manual', headers });
    await page.text();
    assert.strictEqual(page.headers.get('location'), '/logs/u/zedalpha', 'the page\'s lookup is as it was');
});

t('lookup-repeated-selector: the person lookup reads a repeated ?platform= or ?name= as its first value, in HTML and Markdown', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.43' };
    for (const [path, loc] of [
        ['/logs/u?name=KickFan&platform=kick&platform=youtube', '/logs/u/KickFan?platform=kick'],
        ['/logs/u?name=KickFan&platform=youtube&platform=kick', '/logs/u/KickFan?platform=youtube'],
        ['/logs/u.md?name=KickFan&platform=kick&platform=youtube', '/logs/u/KickFan.md?platform=kick'],
        ['/logs/u.md?name=KickFan&platform=youtube&platform=kick', '/logs/u/KickFan.md?platform=youtube'],
        ['/logs/u?name=KickFan&platform=kick&platform=youtube&format=markdown', '/logs/u/KickFan.md?platform=kick'],
        ['/logs/u?name=KickFan&platform=youtube&platform=kick&format=markdown', '/logs/u/KickFan.md?platform=youtube'],
        ['/logs/u?name=zedalpha&name=KickFan', '/logs/u/zedalpha'],
        ['/logs/u.md?name=KickFan&name=zedalpha', '/logs/u/KickFan.md'],
    ]) {
        const r = await fetch(`${h.base}${path}`, { redirect: 'manual', headers });
        await r.text();
        assert.deepStrictEqual([r.status, r.headers.get('location')], [302, loc], `${path} (was "kick,youtube" / "a,b": nobody)`);
    }
    const there = await fetch(`${h.base}/logs/u/KickFan.md?platform=kick`, { headers });
    assert.ok(there.status === 200 && (await there.text()).includes('kickorchid part'), 'the first platform\'s page is the person\'s');
});

t('the archive limiter is scoped to /logs: other traffic does not spend it', async () => {
    for (let i = 0; i < 140; i++) await (await fetch(`${h.base}/no-such-page-xyz`, { redirect: 'manual' })).text();
    const r = await req('/logs');
    assert.strictEqual(r.status, 200, 'archive still answers after a burst elsewhere');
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

t('the index\'s Markdown form spends the same budget (/logs.md is outside a /logs mount)', async () => {
    for (const path of ['/logs.md', '/logs?format=markdown', '/logs/m/c9001.md', '/LOGS/m/c9001', '/LOGS.md', '/Logs/u/KickFan?format=markdown']) {
        assert.strictEqual((await req(path)).status, 429, `${path} after the burst`);
    }
});
