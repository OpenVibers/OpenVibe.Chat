'use strict';
/**
 * The public archive API (server/archive/api.js, plan-public-chat-1218 piece 3;
 * capability chat.archive.read): the four GETs over the one archive layer — anonymous
 * reads under a lower per-address limit, a caller token under the higher per-person
 * tier; removed, opted-out and private-room messages never come back; a person with
 * no visible archive evidence reads unknown with no name or subject (the contracts
 * chat.archive-person-result rule), never as their account.
 */
const assert = require('assert');
const { validate } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const { fastHttp } = require('./security-crawl');

const t = suite('archive-api');
const SITE = 'https://openvibe.chat';
let h, fast, externalRef, neighbourRef;
let anonCount = 0;
const req = async (path, headers = {}) => {
    if (!headers['x-forwarded-for']) anonCount++;
    const r = await fast('GET', path, { headers, followRedirects: false });
    const text = r.text;
    let body = null;
    try { body = JSON.parse(text); } catch { /* html or empty */ }
    return { status: r.status, cache: r.headers['cache-control'] || '', body, text };
};

const SA = 'usr_' + 'A'.repeat(26), SC = 'usr_' + 'C'.repeat(26);
const SB = 'usr_' + 'B'.repeat(26), SD = 'usr_' + 'D'.repeat(26), SE = 'usr_' + 'E'.repeat(26);
const SN = 'usr_' + 'N'.repeat(26);
const DAY = '2026-10-26';
const T = (min) => `${DAY}T10:${String(min).padStart(2, '0')}:00.000Z`;

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LIMITS_MINUTE: '3', CHAT_LIMITS_HOUR: '100', CHAT_STREAM_SEEN_MAX: '1000' } });
    fast = fastHttp(h); // same gate as the /logs pages; small person tier for the tier test
    const { createArchiveApi, ANON_PER_ADDRESS_MINUTE } = require('../server/archive/api');
    assert.strictEqual(typeof createArchiveApi, 'function');
    assert.strictEqual(ANON_PER_ADDRESS_MINUTE, 60, 'anonymous tier is the lower per-address limit');
    const db = require('../server/db/database');
    for (const [id, username, display, subject] of [
        [9101, 'zedalpha', 'Zed Alpha', SA], [9103, 'zedcarol', 'Zed Carol', SC],
        [9102, 'zedb', 'Zed Alpha', SB], [9104, 'orchid-writer', 'ArchiveAlias', SD],
        [9105, 'archivealias', 'Another Author', SE],
    ]) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [id, username, display, subject]);
    }
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [SC]);
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id, archived_at) VALUES (301, 'open-lab', 'Open Lab', 'public', 9101, NULL)");
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (9201, 'orchid-room', 'orchid-room', 'community', 'public', 9101, NULL, NULL), (9202, 'orchid-private', 'orchid-private', 'community', 'private', 9101, NULL, NULL), (9203, 'orchid-server-room', 'orchid-server-room', 'community', 'public', 9101, 301, 'orchid-channel')");
    await db.run("INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9301, 9201, 9101, ?, 'roomorchid public', ?, 0), (9302, 9202, 9101, ?, 'roomorchid private', ?, 0), (9303, 9203, 9101, ?, 'serverorchid room', ?, 0)", [SA, T(30), SA, T(31), SA, T(32)]);
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await cm([9001, null, 9101, null, 'zedalpha', 'orchid visible global', 'chat', 1, 0, 0, null, SA, null, T(0), null]);
    await cm([9002, null, 9101, null, 'zedalpha', 'deletedorchid token', 'chat', 1, 1, 0, null, SA, null, T(1), null]);
    await cm([9003, null, 9103, null, 'zedcarol', 'optoutorchid token', 'chat', 1, 0, 0, null, SC, null, T(2), null]);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id) VALUES (9501, 9102, NULL)');
    await cm([9004, 9501, 9102, null, 'zedb', 'orchid staged stream line', 'chat', 0, 0, 0, null, SB, null, T(3), 9102]);
    await cm([9005, null, 9104, null, 'orchid-writer', 'orchid alias visible', 'chat', 1, 0, 0, null, SD, null, T(4), null]);
    await cm([9006, null, null, null, 'PublicRelay', 'relaycheck global line', 'chat', 1, 0, 0, 'rs', null, null, T(5), null]);
    await db.logRelayMessage({ platform: 'rs', channel: 'desk-fixture', channelName: 'Fixture Desk', username: 'PublicRelay', message: 'relaycheck external line', sentAt: T(6) });
    await db.logRelayMessage({ platform: 'rs', channel: 'desk-fixture', username: 'LogOnly', message: 'one public neighbour', sentAt: T(7) });
    await db.logRelayMessage({ platform: 'rs', channel: 'other-desk', username: 'OtherRelay', message: 'different public channel', sentAt: T(8) });
    await db.logRelayMessage({ platform: 'twitch', channel: 'desk-fixture', username: 'PlatformRelay', message: 'different public platform', sentAt: T(9) });
    externalRef = 'l' + (await db.get("SELECT id FROM relay_log WHERE message = 'relaycheck external line'")).id;
    neighbourRef = 'l' + (await db.get("SELECT id FROM relay_log WHERE message = 'one public neighbour'")).id;
    h.tierUser = h.addUser('tieruser', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1ZCCC' });
    const liveBot = h.addUser('tierbot', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1ZDDD', apiScopes: ['chat', 'read'] });
    h.liveBotToken = 'hbt_fixture_bot';
    h.live.tokens.set(h.liveBotToken, h.live.tokens.get(liveBot.token));
    await h.ctx.sync();
});

t('messages: anonymous listing follows the archive rules, no-store', async () => {
    const r = await req('/api/v1/archive/messages?scope=global');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.ok, true);
    assert.match(r.cache, /no-store/);
    const texts = r.body.messages.map((m) => m.text);
    assert.ok(texts.includes('orchid visible global'), 'visible global message listed');
    assert.ok(!texts.includes('deletedorchid token'), 'deleted never listed');
    assert.ok(!texts.includes('optoutorchid token'), 'opted-out author never listed');
    assert.ok(r.body.messages.every((m) => m.ref && m.author && m.timestamp), 'shaped messages');
});

t('search: q required, hits follow the rules', async () => {
    const noQ = await req('/api/v1/archive/search');
    assert.strictEqual(noQ.status, 400);
    assert.deepStrictEqual([noQ.body.ok, typeof noQ.body.error], [false, 'string']);
    const hit = await req('/api/v1/archive/search?q=orchid');
    assert.strictEqual(hit.status, 200, hit.text);
    assert.ok(hit.body.messages.some((m) => m.text.includes('orchid visible')), 'search finds the visible message');
    assert.ok(!hit.body.messages.some((m) => m.text.includes('optedout') || m.text.includes('private')), 'search keeps exclusions');
});

t('message by id: neighbours for a visible ref, 404 envelope for removed or garbage', async () => {
    const one = await req('/api/v1/archive/messages/c9001?context=0');
    assert.strictEqual(one.status, 200, one.text);
    assert.strictEqual(one.body.message.ref, 'c9001');
    assert.deepStrictEqual([one.body.before.length, one.body.after.length], [0, 0]);
    for (const ref of ['c9002', 'c9003', 'garbage', 'r9302']) {
        const r = await req(`/api/v1/archive/messages/${ref}`);
        assert.strictEqual(r.status, 404, `${ref} must not resolve`);
        assert.deepStrictEqual([r.body.ok, typeof r.body.error], [false, 'string']);
    }
});

t('person: known identity with evidence; opted-out and unseen read unknown with no name or subject', async () => {
    const alpha = await req('/api/v1/archive/people/zedalpha');
    assert.strictEqual(alpha.status, 200, alpha.text);
    assert.strictEqual(alpha.body.person.kind, 'account');
    assert.strictEqual(alpha.body.person.displayName, 'Zed Alpha');
    assert.strictEqual(alpha.body.person.subjectId, SA);
    assert.strictEqual(alpha.body.person.counts.chat, 1);
    assert.ok(alpha.body.messages.length >= 1, 'newest page included');

    const carol = await req('/api/v1/archive/people/zedcarol');
    assert.strictEqual(carol.status, 200, carol.text);
    assert.deepStrictEqual(
        [carol.body.person.kind, carol.body.person.displayName, carol.body.person.subjectId, carol.body.person.platform, carol.body.person.counts.total, carol.body.messages.length],
        ['unknown', null, null, null, 0, 0],
        'an opted-out account with no visible evidence exposes nobody');

    const nobody = await req('/api/v1/archive/people/nobodyhere');
    assert.deepStrictEqual(
        [nobody.body.person.kind, nobody.body.person.displayName, nobody.body.person.subjectId, nobody.body.messages.length],
        ['unknown', null, null, 0]);
});

t('a numeric username is a public name across list, search, and person reads', async () => {
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [9106, '9101', 'Archive Number', SN]);
    await db.run(`INSERT INTO chat_messages (id, user_id, username, subject_id, message, message_type, is_global, is_deleted, is_filtered, timestamp)
        VALUES (9010, 9106, '9101', ?, 'numberfixture public global', 'chat', 1, 0, 0, ?)`, [SN, T(12)]);
    await db.run(`INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted)
        VALUES (9310, 9201, 9106, ?, 'numberfixture public room', ?, 0)`, [SN, T(33)]);

    // The digits also happen to be another fixture author's database ID.
    for (const name of ['9101', SN, 'Archive Number']) {
        const encoded = encodeURIComponent(name);
        for (const path of [
            `/api/v1/archive/messages?person=${encoded}`,
            `/api/v1/archive/search?q=numberfixture&person=${encoded}`,
            `/api/v1/archive/people/${encoded}`,
        ]) {
            const r = await req(path);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.body.messages.map(m => m.ref).sort(), ['c9010', 'r9310'], path);
            if (r.body.person) assert.deepStrictEqual([r.body.person.kind, r.body.person.subjectId, r.body.person.counts.total], ['account', SN, 2], path);
        }
    }
    const unknown = await req('/api/v1/archive/people/9106');
    assert.strictEqual(unknown.status, 200, unknown.text);
    assert.deepStrictEqual([unknown.body.person.kind, unknown.body.messages.length], ['unknown', 0], 'database IDs are not public names');
});

t('room filter: a room slug returns room rows only, never unrelated global rows', async () => {
    const r = await req('/api/v1/archive/messages?roomSlug=orchid-room');
    assert.strictEqual(r.status, 200, r.text);
    const texts = r.body.messages.map((m) => m.text);
    assert.ok(texts.includes('roomorchid public'), 'the public room row is listed');
    assert.ok(!texts.includes('orchid visible global'), 'global rows stay out of a room-filtered listing');
    assert.ok(!texts.includes('roomorchid private'), 'the private room never lists');
    assert.ok(!texts.includes('serverorchid room'), 'a bare room slug is the standalone namespace: a same-slug server channel stays out');
    const serverSide = await req('/api/v1/archive/messages?serverSlug=open-lab&channelSlug=orchid-channel');
    assert.strictEqual(serverSide.status, 200, serverSide.text);
    const serverTexts = serverSide.body.messages.map((m) => m.text);
    assert.ok(serverTexts.includes('serverorchid room'), 'serverSlug + channelSlug names the server channel');
    assert.ok(!serverTexts.includes('roomorchid public'), 'the standalone room stays out of the server namespace');
    for (const path of ['/api/v1/archive/messages?serverSlug=open-lab&roomSlug=orchid-room', '/api/v1/archive/messages?channelSlug=orchid-channel']) {
        const badCombo = await req(path);
        assert.strictEqual(badCombo.status, 400, `${path} mixes documented namespaces`);
        assert.strictEqual(badCombo.body.ok, false);
    }
    const contra = await req('/api/v1/archive/messages?scope=global&roomSlug=orchid-room');
    assert.strictEqual(contra.status, 400, 'scope=global with a room filter is contradictory, refuse it');
    assert.strictEqual(contra.body.ok, false);
});

t('people: order is honored, and a display name resolves its account', async () => {
    const asc = await req('/api/v1/archive/people/zedalpha?order=asc');
    assert.strictEqual(asc.status, 200, asc.text);
    assert.strictEqual(asc.body.messages[0].text, 'orchid visible global', 'ascending starts at the oldest');
    const desc = await req('/api/v1/archive/people/zedalpha?order=desc');
    assert.strictEqual(desc.body.messages[0].text, 'serverorchid room', 'descending starts at the newest');
    const byDisplay = await req('/api/v1/archive/people/Zed%20Alpha');
    assert.strictEqual(byDisplay.status, 200, byDisplay.text);
    assert.strictEqual(byDisplay.body.person.kind, 'account', 'display-name lookup resolves the account');
    assert.strictEqual(byDisplay.body.person.counts.total, 3);
});

const archived = '/api/v1/archive';
const schemaOf = (name, body) => {
    const result = validate(`chat.archive-${name}-result@1`, body);
    assert.ok(result.valid, JSON.stringify(result.errors));
};

t('all v1 responses validate: relay opt-in on list/search only, permalink context and mixed person reads', async () => {
    // A second anonymous fixture client behind our loopback test proxy. Keep the tier test's
    // original client budget separate from these additional relay cases.
    const relayReq = (path) => req(path, { 'x-forwarded-for': '192.0.2.22' });
    const relay = 'scope=relay&platform=robotstreamer&relayChannel=desk-fixture';
    const cases = [
        [`${archived}/messages`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages.map(m => m.ref),
            ['c9001', 'c9005', 'c9006', 'c9010', 'r9301', 'r9303', 'r9310'])],
        [`${archived}/messages?platform=rs`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages.map(m => m.ref), ['c9006'])],
        [`${archived}/messages?scope=relay&limit=20`, 'messages', 200, (b) => {
            assert.equal(b.messages.length, 4);
            assert.ok(b.messages.every(m => m.scope === 'relay' && m.source === 'log'));
        }],
        [`${archived}/messages?${relay}`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages.map(m => m.ref), [externalRef, neighbourRef])],
        [`${archived}/search?q=relaycheck`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages.map(m => m.ref), ['c9006'])],
        [`${archived}/search?q=relaycheck&person=PublicRelay&platform=rs`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages.map(m => m.ref), ['c9006'])],
        [`${archived}/search?q=relaycheck&scope=relay`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages.map(m => m.ref), [externalRef])],
        [`${archived}/search?q=relaycheck&scope=global`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages.map(m => m.ref), ['c9006'])],
        [`${archived}/search?q=relaycheck&${relay}`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages.map(m => m.ref), [externalRef])],
        [`${archived}/search?q=unmatched-fixture`, 'messages', 200, (b) => assert.deepStrictEqual(b.messages, [])],
        [`${archived}/messages/c9006`, 'message', 200, (b) => assert.equal(b.message.relayChannel, null)],
        [`${archived}/messages/${externalRef}`, 'message', 200, (b) => {
            assert.deepStrictEqual([b.message.ref, b.message.source, b.message.scope], [externalRef, 'log', 'relay']);
            assert.deepStrictEqual(b.message.relayChannel, { platform: 'rs', id: 'desk-fixture', name: 'Fixture Desk' });
            assert.deepStrictEqual(b.before, []);
            assert.deepStrictEqual(b.after.map(m => m.ref), [neighbourRef], 'other platforms and channels are not context');
        }],
        [`${archived}/people/zedalpha`, 'person', 200, (b) => assert.deepStrictEqual(b.person.counts, { chat: 1, rooms: 2, relay: 0, total: 3 })],
        [`${archived}/people/unused-fixture`, 'person', 200, (b) => {
            assert.equal(b.person.kind, 'unknown');
            assert.deepStrictEqual(b.person.counts, { chat: 0, rooms: 0, total: 0 });
        }],
        ...['', '?platform=rs'].map(query => [`${archived}/people/PublicRelay${query}`, 'person', 200, (b) => {
            assert.deepStrictEqual(b.person.counts, { chat: 1, rooms: 0, relay: 1, total: 2 });
            assert.deepStrictEqual(b.messages.map(m => m.ref), [externalRef, 'c9006']);
        }]),
        [`${archived}/people/LogOnly?platform=rs`, 'person', 200, (b) => {
            assert.equal(b.person.kind, 'relay');
            assert.deepStrictEqual(b.person.counts, { chat: 0, rooms: 0, relay: 1, total: 1 });
            assert.deepStrictEqual(b.messages.map(m => m.ref), [neighbourRef]);
        }],
    ];
    for (const [url, schema, status, verify] of cases) {
        const r = await relayReq(url);
        assert.equal(r.status, status, url + ' ' + r.text);
        schemaOf(schema, r.body);
        assert.match(r.cache, /no-store/);
        verify(r.body);
    }
    // The source is selected before paging, not filtered out of a mixed page.
    const first = await relayReq(`${archived}/messages?limit=3`);
    assert.equal(first.status, 200);
    assert.deepStrictEqual(first.body.messages.map(m => m.ref), ['c9001', 'c9005', 'c9006']);
    assert.ok(first.body.nextCursor);
    const next = await relayReq(`${archived}/messages?limit=3&cursor=${encodeURIComponent(first.body.nextCursor)}`);
    assert.equal(next.status, 200);
    assert.deepStrictEqual(next.body.messages.map(m => m.ref), ['c9010', 'r9301', 'r9303']);
    const html = await relayReq(`/logs/m/${externalRef}`);
    assert.equal(html.status, 200, 'the same external relay permalink works on the website');
    assert.match(html.text, /relaycheck external line/);
    const htmlSearch = await relayReq('/logs/search?q=relaycheck');
    assert.equal(htmlSearch.status, 200);
    assert.match(htmlSearch.text, /<mark>relaycheck<\/mark> global line/);
    assert.match(htmlSearch.text, /<mark>relaycheck<\/mark> external line/);
    for (const suffix of ['', '?platform=rs']) {
        const htmlPerson = await relayReq('/logs/u/PublicRelay' + suffix);
        assert.equal(htmlPerson.status, 200);
        assert.match(htmlPerson.text, /relaycheck global line/);
        assert.match(htmlPerson.text, /relaycheck external line/);
    }
});

t('names resolve using only eligible public rows in API listing, search, and person lookups', async () => {
    for (const [name, ref, subject] of [['Zed Alpha', 'c9001', SA], ['ArchiveAlias', 'c9005', SD]]) {
        const who = encodeURIComponent(name);
        const [list, search, person] = await Promise.all([
            req(`${archived}/messages?scope=global&person=${who}`),
            req(`${archived}/search?scope=global&person=${who}&q=orchid`),
            req(`${archived}/people/${who}`),
        ]);
        for (const r of [list, search, person]) assert.equal(r.status, 200, r.text);
        assert.deepEqual(list.body.messages.map(m => m.ref), [ref]);
        assert.deepEqual(search.body.messages.map(m => m.ref), [ref]);
        assert.equal(person.body.person.subjectId, subject);
        assert.ok(person.body.messages.some(m => m.ref === ref));
    }
});

t('Live channel and unknown filters refuse explicitly instead of falling through to another namespace', async () => {
    for (const route of ['messages', 'search']) {
        const url = `${archived}/${route}?${route === 'search' ? 'q=orchid&' : ''}`;
        const unsupported = await req(url + 'scope=channel&channel=zedalpha');
        assert.equal(unsupported.status, 400);
        schemaOf('messages', unsupported.body);
        assert.match(unsupported.body.error, /Live channel archives are not available/);
        for (const filter of ['scope=room&channel=orchid-channel&serverSlug=open-lab',
            'scope=channel&serverSlug=open-lab&channelSlug=orchid-channel', 'roomId=9201', 'scope=global&scope=room',
            'scope=relay&roomSlug=orchid-room', 'scope=relay&channel=zedalpha', 'scope=global&platform=rs&relayChannel=desk-fixture',
            'scope=relay&relayChannel=desk-fixture']) {
            const invalid = await req(url + filter);
            assert.equal(invalid.status, 400, filter + ' ' + invalid.text);
            schemaOf('messages', invalid.body);
        }
    }
});

t('validation: bad scope, order and limit answer the error envelope, not a hang', async () => {
    for (const path of ['/api/v1/archive/messages?scope=everywhere', '/api/v1/archive/messages?order=sideways', '/api/v1/archive/messages?limit=abc', '/api/v1/archive/messages?limit=-1']) {
        const r = await req(path);
        assert.strictEqual(r.status, 400, path);
        assert.deepStrictEqual([r.body.ok, typeof r.body.error], [false, 'string'], path);
    }
});

t('status: counts-free range of the public archive; unknown params refuse', async () => {
    // Relay rows older and newer than every chat/room row must not widen the
    // range: /status answers the default listing scope, and the relay log
    // joins a listing only on explicit scope=relay.
    const db = require('../server/db/database');
    await db.logRelayMessage({ platform: 'rs', channel: 'desk-fixture', username: 'StatusBound', message: 'status bound relay older', sentAt: `${DAY}T08:00:00.000Z` });
    await db.logRelayMessage({ platform: 'rs', channel: 'desk-fixture', username: 'StatusBound', message: 'status bound relay newer', sentAt: `${DAY}T23:59:00.000Z` });
    const r = await req('/api/v1/archive/status');
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.ok, true);
    assert.strictEqual(r.body.enabled, true);
    assert.ok(String(r.body.oldest_at).startsWith('2026-10-26T10:00:00'), `oldest visible line opens the range (got ${r.body.oldest_at})`);
    assert.ok(String(r.body.newest_at) >= '2026-10-26T10:05:00', `newest visible line closes it (got ${r.body.newest_at})`);
    assert.ok(String(r.body.newest_at) < '2026-10-26T23:00:00', `relay rows never widen the default-scope range (got ${r.body.newest_at})`);
    assert.ok(!('messages_24h' in r.body), 'no invented counts: status is the range, nothing per person');
    const bad = await req('/api/v1/archive/status?bogus=1');
    assert.strictEqual(bad.status, 400);
    assert.deepStrictEqual([bad.body.ok, typeof bad.body.error], [false, 'string']);
});

t('messages/stream: SSE frames carry new public messages oldest-first; exclusions hold; bad filters refuse before any frame', async () => {
    const badStream = await req('/api/v1/archive/messages/stream?scope=channel&channel=zedalpha');
    assert.strictEqual(badStream.status, 400);
    assert.deepStrictEqual([badStream.body.ok, typeof badStream.body.error], [false, 'string']);
    const ac = new AbortController();
    const r = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global`, { signal: ac.signal, headers: { 'x-forwarded-for': 'stream-test-1' } });
    assert.strictEqual(r.status, 200);
    assert.match(r.headers.get('content-type') || '', /text\/event-stream/);
    assert.match(r.headers.get('cache-control') || '', /no-store/);
    const reader = r.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    const readUntil = async (needle, ms = 10000) => {
        const end = Date.now() + ms;
        while (!buf.includes(needle) && Date.now() < end) {
            const { done, value } = await reader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
        }
        return buf.includes(needle);
    };
    assert.ok(await readUntil('orchid visible global'), 'first frame carries the latest public page');
    assert.ok(!buf.includes('deletedorchid') && !buf.includes('optoutorchid'), 'deleted and opted-out lines never enter the stream');
    const db2 = require('../server/db/database');
    await db2.run('INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [9090, null, 9101, null, 'zedalpha', 'streamfresh orchid line', 'chat', 1, 0, 0, null, SA, null, T(40), null]);
    assert.ok(await readUntil('streamfresh orchid line'), 'a message posted after connect arrives without reconnecting');
    ac.abort();
    await reader.cancel().catch(() => {});
});

t('messages/stream: tied bursts deliver fully once, late arrivals reconcile, withdrawals never replay', async () => {
    const db2 = require('../server/db/database');
    const insert = (id, text, ts) => db2.run('INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, null, 9101, null, 'zedalpha', text, 'chat', 1, 0, 0, null, SA, null, ts, null]);
    const parseFrames = (text) => {
        const frames = [];
        for (const block of text.split('\n\n')) {
            const ev = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (ev && data) { try { frames.push({ event: ev, data: JSON.parse(data) }); } catch { /* partial block */ } }
        }
        return frames;
    };
    const connect = async (qs) => {
        const ac = new AbortController();
        const r = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { signal: ac.signal, headers: { 'x-forwarded-for': `streamfix-${Math.random()}` } });
        assert.strictEqual(r.status, 200, qs);
        return { ac, reader: r.body.getReader(), decoder: new TextDecoder(), buf: '', frames: [] };
    };
    const until = async (s, pred, ms = 40000) => {
        const end = Date.now() + ms;
        while (Date.now() < end && !pred(s)) {
            const { done, value } = await s.reader.read();
            if (done) break;
            s.buf += s.decoder.decode(value, { stream: true });
            s.frames = parseFrames(s.buf);
        }
        return pred(s);
    };
    const refs = (s) => s.frames.flatMap((f) => f.event === 'messages' ? f.data.messages.map((m) => m.ref) : []);
    const texts = (s) => s.frames.flatMap((f) => f.event === 'messages' ? f.data.messages.map((m) => m.text) : []);

    {
        const s = await connect('scope=global');
        assert.ok(await until(s, (x) => texts(x).includes('orchid visible global')), 'seed frame arrives');
        // Tied burst: 60 rows at one timestamp — a newest-50 window drops the oldest 10 forever.
        for (let i = 0; i < 60; i++) await insert(9200 + i, `bursttie${String(i).padStart(2, '0')}`, T(50));
        assert.ok(await until(s, (x) => refs(x).filter((r) => r.startsWith('c92') && Number(r.slice(1)) >= 9200 && Number(r.slice(1)) < 9260).length === 60), 'all 60 tied-burst rows arrive');
        const burst = refs(s).filter((r) => { const n = Number(r.slice(1)); return r.startsWith('c92') && n >= 9200 && n < 9260; });
        assert.deepStrictEqual(burst, Array.from({ length: 60 }, (_, i) => `c${9200 + i}`), 'tied rows arrive once each, in keyset order');
        // Late arrival behind the cursor reconciles as a late frame.
        await insert(9260, 'lateburst line', T(45));
        assert.ok(await until(s, (x) => x.frames.some((f) => f.event === 'messages' && f.data.late === true && f.data.messages.some((m) => m.text === 'lateburst line'))), 'late arrival reconciles');
        // Withdrawal after delivery: never replays, later rows still flow.
        await insert(9261, 'withdrawme line', T(51));
        assert.ok(await until(s, (x) => texts(x).includes('withdrawme line')), 'row streams before withdrawal');
        await db2.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = 9261');
        await insert(9262, 'afterwithdraw line', T(52));
        assert.ok(await until(s, (x) => texts(x).includes('afterwithdraw line')), 'stream continues after a withdrawal');
        await new Promise((r) => setTimeout(r, 2500));
        while (true) { const { done, value } = await Promise.race([s.reader.read(), new Promise((r) => setTimeout(() => r({ done: false, value: null }), 300))]); if (done || !value) break; s.buf += s.decoder.decode(value, { stream: true }); }
        s.frames = parseFrames(s.buf);
        const all = refs(s);
        assert.strictEqual(new Set(all).size, all.length, 'no row is ever replayed');
        assert.strictEqual(all.filter((r) => r === 'c9261').length, 1, 'withdrawn row appears only from before its withdrawal');
        s.ac.abort();
        await s.reader.cancel().catch(() => {});
    }

    // Reconnect resumes from the frame cursor without replaying the seed.
    const first = await connect('scope=global');
    assert.ok(await until(first, (x) => x.frames.some((f) => f.event === 'messages' && f.data.cursor)));
    const cursor = first.frames.find((f) => f.event === 'messages' && f.data.cursor).data.cursor;
    first.ac.abort();
    await first.reader.cancel().catch(() => {});
    for (let i = 0; i < 3; i++) await insert(9270 + i, `resumed${i} line`, T(55));
    const second = await connect(`scope=global&cursor=${encodeURIComponent(cursor)}`);
    assert.ok(await until(second, (x) => texts(x).includes('resumed2 line')), 'resumed stream reaches the new rows');
    const resumedTexts = texts(second).filter((x) => x.startsWith('resumed'));
    assert.deepStrictEqual(resumedTexts, ['resumed0 line', 'resumed1 line', 'resumed2 line']);
    assert.ok(!texts(second).includes('orchid visible global'), 'resume does not replay the seed page');
    second.ac.abort();
    await second.reader.cancel().catch(() => {});
    const badCursor = await req('/api/v1/archive/messages/stream?scope=global&cursor=garbage', { 'x-forwarded-for': 'stream-badcursor-1' });
    assert.deepStrictEqual([badCursor.status, badCursor.body.ok, badCursor.body.error], [400, false, 'cursor is invalid']);
});

t('messages/stream: backpressure never duplicates, mixed-format late rows land, empty-seed floor, reconnect resumes late walk, seen-cap never replays', async () => {
    const db2 = require('../server/db/database');
    const insert = (id, text, ts) => db2.run('INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, null, 9101, null, 'zedalpha', text, 'chat', 1, 0, 0, null, SA, null, ts, null]);
    const bulk = async (from, count, ts, prefix) => {
        for (let base = from; base < from + count; base += 500) {
            const n = Math.min(500, from + count - base);
            const rows = [], params = [];
            for (let i = 0; i < n; i++) {
                const id = base + i;
                rows.push('(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
                params.push(id, null, 9101, null, 'zedalpha', `${prefix}${id}`, 'chat', 1, 0, 0, null, SA, null, ts, null);
            }
            await db2.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id) VALUES ${rows.join(',')}`, params);
        }
    };
    const parseFrames = (text) => {
        const frames = [];
        for (const block of text.split('\n\n')) {
            const ev = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (ev && data) { try { frames.push({ event: ev, data: JSON.parse(data) }); } catch { /* partial block */ } }
        }
        return frames;
    };
    const connect = async (qs) => {
        const ac = new AbortController();
        const r = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { signal: ac.signal, headers: { 'x-forwarded-for': `streamfix2-${Math.random()}` } });
        assert.strictEqual(r.status, 200, qs);
        return { ac, reader: r.body.getReader(), decoder: new TextDecoder(), buf: '', frames: [], pos: 0 };
    };
    // Incremental parsing: re-parsing the whole accumulated buffer per chunk is O(n^2) JSON
    // work and starves the deluge phase on a loaded machine; only complete blocks are parsed.
    const parseNew = (s) => {
        let idx;
        while ((idx = s.buf.indexOf('\n\n', s.pos)) >= 0) {
            const block = s.buf.slice(s.pos, idx);
            const ev = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (ev && data) { try { s.frames.push({ event: ev, data: JSON.parse(data) }); } catch { /* partial block */ } }
            s.pos = idx + 2;
        }
    };
    const until = async (s, pred, ms = 60000) => {
        const end = Date.now() + ms;
        while (Date.now() < end && !pred(s)) {
            const { done, value } = await s.reader.read();
            if (done) break;
            s.buf += s.decoder.decode(value, { stream: true });
            parseNew(s);
        }
        return pred(s);
    };
    const drain = async (s, ms) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            const { done, value } = await Promise.race([s.reader.read(), new Promise((r) => setTimeout(() => r({ done: false, value: null }), 300))]);
            if (done) break;
            if (value) { s.buf += s.decoder.decode(value, { stream: true }); parseNew(s); }
        }
    };
    const refs = (s) => s.frames.flatMap((f) => f.event === 'messages' ? f.data.messages.map((m) => m.ref) : []);
    const texts = (s) => s.frames.flatMap((f) => f.event === 'messages' ? f.data.messages.map((m) => m.text) : []);
    const inRange = (r, lo, hi) => { const n = Number(r.slice(1)); return r.startsWith('c') && n >= lo && n < hi; };

    // Complete-cursor validation is identical on HEAD and GET, before any headers/frames:
    // garbage and an incomplete {t,n,s} cursor (no ref) both refuse; a clean HEAD is 200.
    const headBad = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global&cursor=garbage`, { method: 'HEAD', headers: { 'x-forwarded-for': 'stream-head-1' } });
    assert.strictEqual(headBad.status, 400, 'HEAD with a garbage cursor refuses before headers');
    const incomplete = Buffer.from(JSON.stringify({ t: '2026-10-26T10:00:00.000Z', n: 9001, s: 'chat' }), 'utf8').toString('base64url');
    const headInc = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global&cursor=${incomplete}`, { method: 'HEAD', headers: { 'x-forwarded-for': 'stream-head-2' } });
    assert.strictEqual(headInc.status, 400, 'HEAD with an incomplete cursor refuses');
    const getInc = await req(`/api/v1/archive/messages/stream?scope=global&cursor=${incomplete}`, { 'x-forwarded-for': 'stream-head-3' });
    assert.deepStrictEqual([getInc.status, getInc.body.ok, getInc.body.error], [400, false, 'cursor is invalid'], 'GET with an incomplete cursor refuses the same way');
    const headOk = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global`, { method: 'HEAD', headers: { 'x-forwarded-for': 'stream-head-4' } });
    assert.strictEqual(headOk.status, 200, 'a clean HEAD still answers');

    // Reconnect: a late row archived while disconnected is found by the resumed walk (the
    // cursor carries the floor), and the seed is not replayed.
    const first = await connect('scope=global');
    assert.ok(await until(first, (x) => x.frames.some((f) => f.event === 'messages' && f.data.cursor)));
    const cursor = first.frames.find((f) => f.event === 'messages' && f.data.cursor).data.cursor;
    first.ac.abort();
    await first.reader.cancel().catch(() => {});
    await insert(32001, 'reconnectlate line', T(52));
    const second = await connect(`scope=global&cursor=${encodeURIComponent(cursor)}`);
    assert.ok(await until(second, (x) => texts(x).includes('reconnectlate line')), 'late row archived while away is delivered on reconnect');
    assert.ok(!texts(second).includes('orchid visible global'), 'reconnect does not replay the seed');
    second.ac.abort();
    await second.reader.cancel().catch(() => {});

    // Backpressure: stop reading while a burst lands, then drain — every row exactly once
    // (write(false) must not re-send its chunk on drain).
    const s = await connect('scope=global');
    assert.ok(await until(s, (x) => x.frames.some((f) => f.event === 'messages' && f.data.messages.length)), 'seed arrives');
    await bulk(20000, 400, '2026-10-26T12:00:00.000Z', 'bp');
    await new Promise((r) => setTimeout(r, 3000)); // paused: server buffers hit backpressure
    assert.ok(await until(s, (x) => refs(x).filter((r) => inRange(r, 20000, 20400)).length === 400, 90000), 'the whole burst arrives after the pause');
    assert.strictEqual(new Set(refs(s)).size, refs(s).length, 'no frame is ever sent twice across a drain');

    // Mixed stored formats: an offset-format late row (13:20+02:00 = 11:20Z, behind the
    // 12:00 cursor but above the seed floor) reconciles — raw text order would have dropped
    // it above the cursor.
    await insert(20700, 'offsetlate line', '2026-10-26T13:20:00+02:00');
    assert.ok(await until(s, (x) => x.frames.some((f) => f.event === 'messages' && f.data.late === true && f.data.messages.some((m) => m.text === 'offsetlate line'))), 'offset-format late row reconciles');
    s.ac.abort();
    await s.reader.cancel().catch(() => {});

    // Empty seed sets its floor on the first delivered row: a later row archived behind the
    // cursor (but after that first row) still reconciles.
    await db2.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (9205, 'latefloor-room', 'Late Floor', 'community', 'public', 9101, NULL, NULL)");
    const roomInsert = (id, text, ts) => db2.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, 9205, 9101, ?, ?, ?, 0)', [id, SA, text, ts]);
    const rs = await connect('scope=room&roomSlug=latefloor-room');
    await new Promise((r) => setTimeout(r, 1500)); // empty seed: no frames, no floor yet
    await roomInsert(9401, 'floorfirst line', T(57));
    assert.ok(await until(rs, (x) => texts(x).includes('floorfirst line')), 'first row after an empty seed streams forward');
    await roomInsert(9402, 'floorsecond line', T(59));
    assert.ok(await until(rs, (x) => texts(x).includes('floorsecond line')), 'second row streams forward past the floor');
    await roomInsert(9403, 'floorlate line', T(58));
    assert.ok(await until(rs, (x) => x.frames.some((f) => f.event === 'messages' && f.data.late === true && f.data.messages.some((m) => m.text === 'floorlate line'))), 'late row behind the empty-seed cursor reconciles');
    rs.ac.abort();
    await rs.reader.cancel().catch(() => {});

    // Seen-cap bound: past the cap (1000 in this boot; 10000 in production) the dedupe memory
    // evicts, but the walk must never resurrect already-delivered rows (watermark holds the line).
    const ds = await connect('scope=global');
    assert.ok(await until(ds, (x) => x.frames.some((f) => f.event === 'messages' && f.data.messages.length)), 'deluge seed arrives');
    await bulk(21000, 1050, '2026-10-26T12:30:00.000Z', 'deluge');
    assert.ok(await until(ds, (x) => refs(x).filter((r) => inRange(r, 21000, 22050)).length === 1050, 180000), `the whole deluge arrives (saw ${refs(ds).filter((r) => inRange(r, 21000, 22050)).length}/1050)`);
    await drain(ds, 3500);
    const allRefs = refs(ds);
    assert.strictEqual(new Set(allRefs).size, allRefs.length, 'past the seen cap, nothing replays');
    ds.ac.abort();
    await ds.reader.cancel().catch(() => {});

    // Key-ordered eviction preserves a bounded late window: seed a room with 50 rows across
    // 12:00..12:49, then archive 1050 late rows at 12:05 (below the seed cursor, above the floor).
    // Eviction drops the lowest keys (not the newest-first seed insertion order), so a later
    // 12:30 row behind the seed cursor still reconciles.
    await db2.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (9206, 'evict-room', 'Evict Room', 'community', 'public', 9101, NULL, NULL)");
    const roomBulk = async (from, count, tsOf, prefix) => {
        for (let base = from; base < from + count; base += 500) {
            const n = Math.min(500, from + count - base);
            const rows = [], params = [];
            for (let i = 0; i < n; i++) {
                const id = base + i;
                rows.push('(?,?,?,?,?,?,?)');
                params.push(id, 9206, 9101, SA, `${prefix}${id}`, tsOf(id), 0);
            }
            await db2.run(`INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES ${rows.join(',')}`, params);
        }
    };
    const seedBase = Date.parse(`${DAY}T12:00:00.000Z`);
    await roomBulk(30000, 50, (id) => new Date(seedBase + (id - 30000) * 60000).toISOString(), 'evictseed');
    const es = await connect('scope=room&roomSlug=evict-room');
    assert.ok(await until(es, (x) => x.frames.some((f) => f.event === 'messages' && f.data.messages.length >= 50)), 'evict room seed arrives');
    const lateTs = `${DAY}T12:05:00.000Z`;
    await roomBulk(40000, 1050, () => lateTs, 'evictlate');
    assert.ok(await until(es, (x) => texts(x).filter((t) => t.startsWith('evictlate')).length === 1050, 120000), `the late rows drain past the cap (saw ${texts(es).filter((t) => t.startsWith('evictlate')).length}/1050)`);
    await drain(es, 2500);
    const evictAllRefs = refs(es);
    assert.strictEqual(new Set(evictAllRefs).size, evictAllRefs.length, 'evicted delivered rows never replay');
    await db2.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, 9206, 9101, ?, ?, ?, 0)', [42000, SA, 'evict-window-late line', `${DAY}T12:30:00.000Z`]);
    assert.ok(await until(es, (x) => x.frames.some((f) => f.event === 'messages' && f.data.late === true && f.data.messages.some((m) => m.text === 'evict-window-late line')), 120000), 'a late row behind the seed cursor reconciles after cap eviction');
    es.ac.abort();
    await es.reader.cancel().catch(() => {});
});

t('messages/stream: the 64-connection cap refuses the 65th and frees slots only after reads settle', async () => {
    const held = [];
    // A person filter matching nobody keeps each held connection's polls cheap (empty branches).
    const qs = 'person=definitely-no-such-user-xyz';
    const connectHeld = async (i) => {
        for (let attempt = 0; attempt < 4; attempt++) {
            const ac = new AbortController();
            try {
                const r = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { signal: ac.signal, headers: { 'x-forwarded-for': `streamcap-${i}` } });
                assert.strictEqual(r.status, 200, `connection ${i}`);
                held.push({ ac, reader: r.body.getReader() });
                return;
            } catch (e) {
                ac.abort();
                if (attempt === 3) throw e;
                await new Promise((resolve) => setTimeout(resolve, 300)); // transient connect failure under load: retry the same slot
            }
        }
    };
    try {
        for (let base = 0; base < 64; base += 16) {
            await Promise.all(Array.from({ length: 16 }, (_, j) => connectHeld(base + j)));
        }
        let refused = null;
        for (let attempt = 0; attempt < 6 && !refused; attempt++) {
            try { refused = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { headers: { 'x-forwarded-for': 'streamcap-65' } }); }
            catch { await new Promise((resolve) => setTimeout(resolve, 400)); }
        }
        assert.ok(refused, 'the 65th connection gets an answer');
        assert.strictEqual(refused.status, 503);
        assert.strictEqual((await refused.json()).error, 'Archive stream is full right now');
        for (const c of held) c.ac.abort();
        const deadline = Date.now() + 30000;
        let reopened = false;
        while (Date.now() < deadline && !reopened) {
            const r = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { headers: { 'x-forwarded-for': 'streamcap-reopen' } }).catch(() => null);
            if (r && r.status === 200) { reopened = true; r.body.cancel().catch(() => {}); }
            else await new Promise((resolve) => setTimeout(resolve, 500));
        }
        assert.ok(reopened, 'slots free up after disconnects settle');
    } finally {
        for (const c of held) { c.ac.abort(); c.reader?.cancel().catch(() => {}); }
    }
});

t('shared refusals: CORS and ban answers for this path carry the envelope and no-store', async () => {
    const cors = await req('/api/v1/archive/messages?limit=1', { origin: 'https://evil.example' });
    assert.strictEqual(cors.status, 403, cors.text);
    assert.deepStrictEqual([cors.body.ok, cors.body.error], [false, 'Origin not allowed']);
    assert.match(cors.cache, /no-store/);
    const banned = await req('/api/v1/archive/messages?limit=1', { cookie: 'ov_banned=1' });
    assert.strictEqual(banned.status, 403, banned.text);
    assert.deepStrictEqual([banned.body.ok, banned.body.error], [false, 'Account is banned']);
    assert.match(banned.cache, /no-store/);
});

t('tiers: anonymous reads stop at the per-address limit (envelope 429); a token keeps its own tier and its refusals use the envelope; a banned token gains no tier', async () => {
    // Runs last: it spends this boot's anonymous per-address budget. The loop bound is
    // relative: slow earlier tests age early reads out of the 60s window, so trip the limit
    // with a fresh burst of rapid reads instead of counting from boot.
    let refused = null;
    const burstStart = anonCount;
    for (let i = burstStart; i < burstStart + 70 && !refused; i++) {
        const r = await req('/api/v1/archive/messages?limit=1');
        if (r.status === 429) refused = r;
        else assert.strictEqual(r.status, 200, `anon read ${i}`);
    }
    assert.ok(refused, 'anonymous reads are refused past the per-address limit');
    assert.deepStrictEqual([refused.body.ok, typeof refused.body.error], [false, 'string']);
    assert.match(refused.cache, /no-store/, 'even refusals are no-store');

    const bogus = await req('/api/v1/archive/messages?limit=1', { authorization: 'Bearer nope-nope' });
    assert.strictEqual(bogus.status, 429, 'a bad token gains no tier: it counts by address like an anonymous read');
    const liveBot = await h.http('GET', '/api/v1/archive/messages?limit=1', { token: h.liveBotToken });
    assert.equal(liveBot.status, 429, 'a standard Live chat/read token stays in the anonymous tier');
    schemaOf('messages', liveBot.body);

    // The eligible-token tier: its own budget (small in this boot), then an envelope 429
    // with Retry-After preserved and no-store set before the limiter ran.
    const { tierEligible } = require('../server/archive/api');
    const fakeReq = { ovActorUser: { id: 1, is_banned: 1 } };
    tierEligible(fakeReq, {}, () => {});
    assert.strictEqual(fakeReq.ovActorUser, null, 'a banned token is not eligible for the higher tier');
    const botReq = (scopes) => ({ method: 'GET', originalUrl: '/api/v1/archive/messages', ovActorUser: { id: 2, auth_source: 'api_token', scopes } });
    const botNoCap = botReq(['read', 'chat']);
    tierEligible(botNoCap, {}, () => {});
    assert.strictEqual(botNoCap.ovActorUser, null, 'an API token without the archive capability keeps the anonymous tier');
    const botCap = botReq(['chat.archive.read']);
    tierEligible(botCap, {}, () => {});
    assert.ok(botCap.ovActorUser, 'an API token carrying chat.archive.read is eligible');

    let tierRefused = null;
    for (let i = 0; i < 12 && !tierRefused; i++) {
        const r = await h.http('GET', '/api/v1/archive/messages?limit=1', { token: h.tierUser.token });
        if (r.status === 429) tierRefused = r;
        else assert.strictEqual(r.status, 200, `token read ${i}`);
    }
    assert.ok(tierRefused, 'the person tier refuses past its budget');
    assert.deepStrictEqual([tierRefused.body.ok, typeof tierRefused.body.error], [false, 'string'], 'tier refusal uses the contracts envelope');
    assert.ok(tierRefused.headers.get('retry-after'), 'Retry-After is preserved');
    assert.match(tierRefused.headers.get('cache-control') || '', /no-store/, 'no-store is set before the limiters run');
});

t('status bounds: relay-only archive reads empty, one visible row bounds itself', async () => {
    // Last test in the file: it clears the chat/room fixtures on purpose.
    const db = require('../server/db/database');
    await db.run('DELETE FROM chat_messages');
    await db.run('DELETE FROM room_messages');
    const st = async (ip) => {
        const r = await req('/api/v1/archive/status', { 'x-forwarded-for': ip });
        assert.strictEqual(r.status, 200, r.text);
        return r.body;
    };
    const onlyRelay = await st('status-bounds-1');
    assert.deepStrictEqual([onlyRelay.oldest_at, onlyRelay.newest_at], [null, null], 'relay-only archive: both bounds null, never widened to the log');
    const empty = await req('/api/v1/archive/messages?limit=5', { 'x-forwarded-for': 'status-bounds-2' });
    assert.strictEqual(empty.body.messages.length, 0, '<secret:10> reads empty too');
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [9001, null, 9101, null, 'zedalpha', 'status bounds single line', 'chat', 1, 0, 0, null, SA, null, `${DAY}T12:00:00.000Z`, null]);
    const single = await st('status-bounds-3');
    assert.ok(String(single.oldest_at).startsWith('2026-10-26T12:00:00'), `single row opens the range (got ${single.oldest_at})`);
    assert.strictEqual(single.oldest_at, single.newest_at, 'single visible row: both bounds equal its timestamp, one snapshot');

    // Mixed stored formats: bounds follow the listing's ov_ts ordering, not raw text.
    // Text MIN/MAX would call the SQLite-format 12:30 row the oldest (space < 'T') and
    // the +02:00 row (11:45Z) the newest; instants say 11:00Z .. 12:30Z.
    const mixed = (id, ts) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, null, 9101, null, 'zedalpha', `status bounds mixed ${id}`, 'chat', 1, 0, 0, null, SA, null, ts, null]);
    await mixed(9011, '2026-10-26 12:30:00'); // SQLite format, 12:30Z — the true newest
    await mixed(9012, '2026-10-26T11:00:00.000Z'); // ISO Z — the true oldest
    await mixed(9013, '2026-10-26T13:45:00+02:00'); // offset format, 11:45Z — in between
    const mixedBounds = await st('status-bounds-4');
    assert.strictEqual(mixedBounds.oldest_at, '2026-10-26T11:00:00.000Z', `bounds normalize formats: oldest is the 11:00Z row (got ${mixedBounds.oldest_at})`);
    assert.strictEqual(mixedBounds.newest_at, '2026-10-26T12:30:00.000Z', `bounds normalize formats: newest is the SQLite-format 12:30 row (got ${mixedBounds.newest_at})`);
});
