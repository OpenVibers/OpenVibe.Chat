'use strict';
/**
 * The public archive API (server/archive/api.js, plan-public-chat-1218 piece 3;
 * capability chat.archive.read): the four GETs over the one archive layer — anonymous
 * reads under a lower per-address limit, a caller token under the higher per-person
 * tier; removed, opted-out and private-room messages never come back; a person with
 * no visible archive evidence reads unknown with no name or subject (the contracts
 * chat.archive-person-result rule), never as their account. The messages/stream checks are
 * in archive-api-stream*.test.js (the runner's 60 s per file).
 */
const assert = require('assert');
const { validate } = require('openvibe-contracts');
const { suite } = require('./helpers');
const { SA, SD, SN, DAY, T, bootArchiveApi, archiveRequester } = require('./archive-api-fixture');

const t = suite('archive-api');
let h, fast, req, externalRef, neighbourRef;
let anonCount = 0;

t('boot', async () => {
    ({ h, fast, externalRef, neighbourRef } = await bootArchiveApi());
    req = archiveRequester(fast, () => { anonCount++; });
    const { createArchiveApi, ANON_PER_ADDRESS_MINUTE } = require('../server/archive/api');
    assert.strictEqual(typeof createArchiveApi, 'function');
    assert.strictEqual(ANON_PER_ADDRESS_MINUTE, 60, 'anonymous tier is the lower per-address limit');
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

t('time bounds: a bare date as before covers that whole day; a bound that is not a time answers 400, never an empty ok', async () => {
    const req2 = (path) => req(path, { 'x-forwarded-for': '192.0.2.23' });   // its own address: the tier test spends the default one
    const oneDay = await req2(`/api/v1/archive/messages?scope=global&after=${DAY}&before=${DAY}`);
    assert.strictEqual(oneDay.status, 200, oneDay.text);
    assert.ok(oneDay.body.messages.some((m) => m.text === 'orchid visible global'), 'after=day&before=day lists that day, not only its first millisecond');
    const instant = await req2(`/api/v1/archive/messages?scope=global&before=${encodeURIComponent(T(0))}`);
    assert.ok(instant.body.messages.some((m) => m.text === 'orchid visible global'), 'an instant bound stays exact and inclusive');
    const dayBefore = await req2('/api/v1/archive/messages?scope=global&before=2026-10-25');
    assert.ok(!dayBefore.body.messages.some((m) => m.text === 'orchid visible global'), 'the day before stays out');
    for (const path of ['/api/v1/archive/messages?after=garbage', '/api/v1/archive/messages?after=2026-13-45', '/api/v1/archive/messages?before=2026-02-30',
        '/api/v1/archive/messages?before=lastweek', '/api/v1/archive/search?q=orchid&after=12%2F22%2F2026']) {
        const r = await req2(path);
        assert.strictEqual(r.status, 400, `${path} must refuse, not read as an empty archive`);
        assert.deepStrictEqual([r.body.ok, typeof r.body.error], [false, 'string'], path);
    }
});

t('time bounds read what ov_ts reads: a bad offset answers 400, nanoseconds, years 0001-0099 and lower-case t/z still list', async () => {
    const req3 = (path) => req(path, { 'x-forwarded-for': '192.0.2.24' });   // its own address, like the case above
    for (const bound of ['after=2026-10-26T10:00:00%2B99:99', 'after=2026-10-26T10:00:00%2B16:00', 'before=2026-10-26T10:00:00-05:60', 'after=0000-01-01',
        'after=2026-10-26T10:00:00%C2%A0Z', 'after=2026-10-26T10:00:00%E3%80%80Z', 'after=2026-10-26T10:00:00%E2%80%A8%2B01:00']) {   // a space ov_ts does not read before the zone
        const r = await req3(`/api/v1/archive/messages?scope=global&${bound}`);
        assert.strictEqual(r.status, 400, `${bound}: ov_ts reads it as NULL, so it must refuse, not answer an empty ok (${r.text})`);
        assert.deepStrictEqual([r.body.ok, typeof r.body.error], [false, 'string'], bound);
    }
    for (const bound of [`before=${DAY}T10:00:00.000000000Z`, `before=${DAY}T10:00:00.0000000%2B00:00`, 'after=0001-01-01', 'after=0099-12-31',
        `before=${DAY}t10:00:00z`, `before=${DAY}T10:00:00-15:59`, `before=${DAY}T10:00:00%20Z`, `before=${DAY}T10:00:00%09%2B00:00`]) {
        const r = await req3(`/api/v1/archive/messages?scope=global&${bound}`);
        assert.strictEqual(r.status, 200, `${bound} is an ISO bound ov_ts reads (${r.text})`);
        assert.ok(r.body.messages.some((m) => m.text === 'orchid visible global'), `${bound} includes the 10:00 message`);
    }
});

t('time bounds: a bound of only spaces refuses (it is not "no bound"); a date as before reaches the last microsecond of that day', async () => {
    const req4 = (path) => req(path, { 'x-forwarded-for': '192.0.2.25' });   // its own address, like the cases above
    for (const bound of ['before=%20', 'before=%20%20', 'after=%09', 'after=%20&before=%20']) {
        const r = await req4(`/api/v1/archive/messages?scope=global&${bound}`);
        assert.strictEqual(r.status, 400, `${bound} was supplied and is not a time: it must refuse, not drop the bound (${r.text})`);
        assert.deepStrictEqual([r.body.ok, typeof r.body.error], [false, 'string'], bound);
    }
    const searched = await req4('/api/v1/archive/search?q=orchid&before=%20');
    assert.strictEqual(searched.status, 400, 'search refuses a blank bound too');
    const empty = await req4('/api/v1/archive/messages?scope=global&before=');
    assert.strictEqual(empty.status, 200, 'an empty value is still no bound');
    assert.ok(empty.body.messages.some((m) => m.text === 'orchid visible global'));
    const { createChatArchive } = require('../server/archive/archive');
    const db = require('../server/db/database');
    const model = await createChatArchive(db).messages({ scope: 'global', before: ' ' });
    assert.deepStrictEqual(model.messages, [], 'the archive layer itself fails closed on a blank bound');
    await db.run(`INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
        VALUES (9091, 9101, 'zedalpha', 'lastmicro orchid', 'chat', 1, 0, 0, ?, ?)`, [SA, `${DAY}T23:59:59.999500Z`]);
    try {
        const day = await req4(`/api/v1/archive/messages?scope=global&after=${DAY}&before=${DAY}`);
        assert.strictEqual(day.status, 200, day.text);
        assert.ok(day.body.messages.some((m) => m.text === 'lastmicro orchid'), 'a message at 23:59:59.999500 belongs to that day');
        const next = await req4('/api/v1/archive/messages?scope=global&after=2026-10-27');
        assert.ok(!next.body.messages.some((m) => m.text === 'lastmicro orchid'), 'and not to the next one');
    } finally {
        await db.run('DELETE FROM chat_messages WHERE id = 9091');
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
