'use strict';
// The public chat archive layer (plan-public-chat-1218 piece 1): one rule set in SQL
// for every surface -- a DM-shaped row, a deleted/filtered/self-expiring message, an
// opted-out person and a private room/server never come back, whatever is asked.
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createChatArchive } = require('../server/archive/archive');

const SA = 'usr_' + 'A'.repeat(26);
const SB = 'usr_' + 'B'.repeat(26);
const SC = 'usr_' + 'C'.repeat(26);
const SD = 'usr_' + 'D'.repeat(26);
const SE = 'usr_' + 'E'.repeat(26), SF = 'usr_' + 'F'.repeat(26);
const T = (min) => `2026-10-26T10:${String(min).padStart(2, '0')}:00.000Z`;
let archive;

test.before(async () => {
    await db.initDb();
    archive = createChatArchive(db);
    for (const [id, username, display, subject] of [[101, 'alice', 'Alice A', SA], [102, 'bob', 'Bob B', SB], [103, 'carol', 'Carol C', SC]]) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [id, username, display, subject]);
    }
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [SC]);
    await db.run('INSERT INTO ctx_channels (id, user_id) VALUES (902, 102)');
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id) VALUES (501, 102, NULL)');
    for (const [ch, pf, un] of [[null, 'youtube', 'StreamFan'], [null, 'youtube', 'StreamFan2'], [null, 'youtube', 'StreamFan3'], [902, 'youtube', 'ChannelHidden'], [902, 'youtube', 'StreamOwnerScoped'], [null, 'youtube', 'SpacedFan']]) {
        await db.run('INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (?, ?, ?)', [ch, pf, un]);
    }
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id) VALUES (301, 'open-lab', 'Open Lab', 'public', 101), (302, 'closed-lab', 'Closed Lab', 'private', 101)");
    for (const r of [
        [201, 'town-square', 'community', 'public', null], [202, 'staff-corner', 'system', 'public', null],
        [203, 'members-only', 'community', 'private', null], [204, 'open-general', 'community', 'public', 301], [205, 'closed-general', 'community', 'public', 302],
    ]) await db.run('INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (?, ?, ?, ?, ?, 101, ?)', [r[0], r[1], r[1], r[2], r[3], r[4]]);
    await db.run("UPDATE rooms SET channel_slug = 'open-general-chan' WHERE id = 204");

    const cm = async (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await cm([1, null, 101, null, 'alice', 'alpha archive hello', 'chat', 1, 0, 0, null, SA, null, T(0), null]);
    await cm([2, 501, 102, null, 'bob', 'bravo robot build', 'chat', 0, 0, 0, null, SB, null, T(5), 102]);
    await cm([3, null, null, null, 'KickFan', 'charlie kick relay', 'chat', 1, 0, 0, 'kick', null, null, T(10), null]);
    await cm([4, null, null, 'anon_secret_1', 'anon-42', 'delta anon hello', 'chat', 1, 0, 0, null, null, null, T(15), null]);
    await cm([5, null, 101, null, 'alice', 'echo deleted token', 'chat', 1, 1, 0, null, SA, null, T(20), null]);
    await cm([6, null, 101, null, 'alice', 'foxtrot filtered token', 'chat', 1, 0, 1, null, SA, null, T(21), null]);
    await cm([7, null, 101, null, 'alice', 'golf expiring token', 'chat', 1, 0, 0, null, SA, '2026-10-26T12:00:00.000Z', T(22), null]);
    await cm([8, null, 103, null, 'carol', 'hotel optedout token', 'chat', 1, 0, 0, null, SC, null, T(23), null]);
    await cm([9, null, 102, null, 'bob', 'india donation token', 'donation', 1, 0, 0, null, SB, null, T(24), null]);
    await cm([10, null, 999, null, 'ghostold', 'juliett ghost token', 'chat', 1, 0, 0, null, SD, null, T(25), null]);
    await cm([11, null, 101, null, 'alice', 'kilo archive second', 'chat', 1, 0, 0, null, SA, null, T(30), null]);
    await cm([12, null, 101, null, 'alice', 'lima nowhere token', 'chat', 0, 0, 0, null, SA, null, T(31), null]);
    await cm([13, null, 102, null, 'kickfan', 'mike native part', 'chat', 1, 0, 0, null, SB, null, T(12), null]);
    await cm([14, null, null, null, 'StreamFan', 'november hidden part', 'chat', 1, 0, 0, 'youtube', null, null, T(13), null]);
    await cm([15, null, null, null, 'kickfan', 'oscar relay part', 'chat', 1, 0, 0, 'youtube', null, null, T(14), null]);
    await cm([16, null, null, null, 'StreamFan2', 'papa alias part', 'chat', 1, 0, 0, 'yt', null, null, T(16), null]);
    await cm([17, null, null, null, '[YouTube] StreamFan3', 'quebec tagged part', 'chat', 1, 0, 0, 'youtube', null, null, T(17), null]);
    await cm([18, null, null, null, 'ChannelHidden', 'romeo scoped part', 'chat', 1, 0, 0, 'youtube', null, null, T(18), 102]);
    await cm([19, null, null, null, 'ChannelHidden', 'sierra global part', 'chat', 1, 0, 0, 'youtube', null, null, T(19), null]);
    await cm([20, null, 102, null, 'bob', 'tango global channel', 'chat', 1, 0, 0, null, SB, null, T(21), 102]);
    await cm([21, null, null, null, 'OwnerScoped', 'uniform scoped relay', 'chat', 1, 0, 0, 'youtube', null, null, T(22), 999]);
    await cm([22, null, null, null, 'OwnerScopedOk', 'victor scoped relay', 'chat', 1, 0, 0, 'youtube', null, null, T(23), 102]);
    await cm([23, 501, null, null, 'StreamOwnerScoped', 'xray stream owner relay', 'chat', 1, 0, 0, 'youtube', null, null, T(24), 999]);
    await cm([24, null, null, null, 'SpacedFan', 'yankee spaced relay', 'chat', 1, 0, 0, ' YouTube ', null, null, T(26), null]);

    const rm = async (row) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?)', row);
    await rm([1, 201, 101, SA, 'mike room public', T(2), 0]);
    await rm([2, 202, 102, SB, 'november staff token', T(3), 0]);
    await rm([3, 203, 101, SA, 'papa private room', T(4), 0]);
    await rm([4, 204, 102, SB, 'oscar server channel', T(6), 0]);
    await rm([5, 205, 101, SA, 'quebec private server', T(7), 0]);
    await rm([6, 201, 103, SC, 'romeo carol room', T(8), 0]);
    await rm([7, 201, 101, SA, 'sierra room deleted', T(9), 1]);
});
test.after(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });

const refs = (page) => page.messages.map((m) => m.ref);

test('global scope: deleted, filtered, self-expiring, opted-out, non-chat and scopeless rows never appear', async () => {
    const page = await archive.messages({ scope: 'global' });
    assert.deepEqual(refs(page), ['c1', 'c3', 'c13', 'c15', 'c4', 'c19', 'c20', 'c22', 'c10', 'c11'], 'hidden relays (site-wide, alias, tagged, channel-scoped, unresolvable owner scope) out; resolvable owner scope and global stay');
    assert.equal(page.nextCursor, null);
});

test('merged listing is chronological across tables and desc pages keyset correctly', async () => {
    assert.deepEqual(refs(await archive.messages({})), ['c1', 'r1', 'r4', 'c3', 'c13', 'c15', 'c4', 'c19', 'c20', 'c22', 'c10', 'c11']);
    const p1 = await archive.messages({ scope: 'global', order: 'desc', limit: 2 });
    assert.deepEqual(refs(p1), ['c11', 'c10']);
    const p2 = await archive.messages({ scope: 'global', order: 'desc', limit: 2, cursor: p1.nextCursor });
    assert.deepEqual(refs(p2), ['c22', 'c20']);
    const p3 = await archive.messages({ scope: 'global', order: 'desc', limit: 2, cursor: p2.nextCursor });
    assert.deepEqual(refs(p3), ['c19', 'c4']);
    const p4 = await archive.messages({ scope: 'global', order: 'desc', limit: 2, cursor: p3.nextCursor });
    assert.deepEqual(refs(p4), ['c15', 'c13']);
    const p5 = await archive.messages({ scope: 'global', order: 'desc', limit: 2, cursor: p4.nextCursor });
    assert.deepEqual(refs(p5), ['c3', 'c1']);
    assert.equal(p5.nextCursor, null);
});

test('channel scope is empty until stream publicity is confirmable', async () => {
    for (const channel of [SB, 'bob', 102]) assert.deepEqual(refs(await archive.messages({ scope: 'channel', channel })), [], `channel ${channel}`);
    assert.equal(await archive.message('c2'), null, 'a stream-scoped row has no permalink either');
});

test('room scope: only public rooms and public-server channels, never staff/private', async () => {
    assert.deepEqual(refs(await archive.messages({ scope: 'room' })), ['r1', 'r4']);
    assert.deepEqual(refs(await archive.messages({ scope: 'room', serverSlug: 'open-lab', channelSlug: 'open-general-chan' })), ['r4'], 'a server channel is addressed by server slug + channel slug');
    assert.deepEqual(refs(await archive.messages({ scope: 'room', roomSlug: 'open-general' })), [], 'a bare room slug is the standalone namespace, never a server channel');
    assert.deepEqual(refs(await archive.messages({ scope: 'room', serverSlug: 'closed-lab' })), [], 'a private server channel yields nothing');
});

test('platform filter keeps only that relay platform', async () => {
    assert.deepEqual(refs(await archive.messages({ platform: 'kick' })), ['c3']);
});



test('time bounds are inclusive and applied in both tables', async () => {
    assert.deepEqual(refs(await archive.messages({ scope: 'global', after: '2026-10-26T10:20:00.000Z' })), ['c20', 'c22', 'c10', 'c11']);
    assert.deepEqual(refs(await archive.messages({ scope: 'global', before: '2026-10-26T10:10:00.000Z' })), ['c1', 'c3']);
});

test('search: full-text over both tables under the same rules; blank query is empty', async () => {
    assert.deepEqual(refs(await archive.search({ q: 'archive' })), ['c1', 'c11']);
    assert.deepEqual(refs(await archive.search({ q: 'token' })), ['c10'], 'every other token row is deleted/filtered/expiring/opted-out/private/staff');
    assert.deepEqual(refs(await archive.search({ q: 'hello' })), ['c1', 'c4']);
    assert.deepEqual(refs(await archive.search({ q: '  ' })), []);
    assert.deepEqual(refs(await archive.search({ q: 'alpha archive' })), ['c1'], 'multi-word is a conjunction');
});

test('payload hygiene: relay badge, anon label only, deleted account, no ids beyond subject', async () => {
    const page = await archive.messages({ scope: 'global' });
    const byRef = Object.fromEntries(page.messages.map((m) => [m.ref, m]));
    assert.deepEqual(byRef.c3.author, { kind: 'relay', name: 'KickFan', platform: 'kick' });
    assert.deepEqual(byRef.c4.author, { kind: 'anon', name: 'guest' });
    assert.deepEqual(byRef.c15.author, { kind: 'relay', name: 'kickfan', platform: 'youtube' });
    assert.deepEqual(byRef.c13.author, { kind: 'account', name: 'kickfan', subjectId: SB });
    assert.deepEqual(byRef.c10.author, { kind: 'deleted', name: 'deleted account', subjectId: SD });
    assert.deepEqual(byRef.c1.author, { kind: 'account', name: 'alice', subjectId: SA });
    const wire = JSON.stringify(page);
    assert.ok(!wire.includes('anon_secret_1'), 'the anon id never leaves SQL');
    assert.ok(!wire.includes('"userId"'), 'no numeric user ids in the payload');
    assert.ok(!wire.includes('"streamId"') && !wire.includes('"channelUserId"'), 'no numeric stream/channel ids in the payload');
    assert.ok(!wire.includes('StreamFan'), 'hidden relay rows never reach the listing');
    assert.ok(!wire.includes('uniform scoped'), 'an owner-scoped relay with no resolvable channel fails closed');
    assert.ok(!wire.includes('xray stream owner'), 'the stream owner channel rule hides the row before the fallback owner');
    assert.ok(!wire.includes('yankee spaced'), 'platform whitespace is trimmed before rule matching');
    assert.ok(!wire.includes('edit_history') && !wire.includes('metadata'), 'no edit history or metadata');
});

test('person: account, relay, anon, deleted and opted-out identities with counts', async () => {
    assert.deepEqual(await archive.person('alice'), { ref: 'alice', kind: 'account', displayName: 'Alice A', subjectId: SA, platform: null, counts: { chat: 2, rooms: 1, relay: 0, total: 3 } });
    const relay = await archive.person('kickfan');
    assert.equal(relay.kind, 'relay'); assert.equal(relay.platform, 'kick'); assert.equal(relay.counts.total, 2, 'plain name matches relay rows across platforms');
    assert.equal(relay.displayName, 'KickFan');
    const ytKick = await archive.person('kickfan', { platform: 'youtube' });
    assert.equal(ytKick.platform, 'youtube'); assert.equal(ytKick.counts.total, 1, 'explicit platform resolves only that relay handle');
    assert.equal(ytKick.subjectId, null, 'a relay handle is never the same-named account');
    assert.equal((await archive.person('bob')).counts.chat, 2, 'bob: only his global rows count (stream row out, native kickfan snapshot and channel-tagged global in)');
    const sbRelay = await archive.person(SB, { platform: 'youtube' });
    assert.strictEqual(sbRelay.subjectId, null, 'a subject-shaped handle with an explicit platform is not a native subject');
    assert.strictEqual(sbRelay.counts.total, 0, '...and matches no native account rows');
    assert.equal((await archive.person('StreamFan', { platform: 'youtube' })).counts.total, 0, 'the hidden relay is out of person reads');
    const anon = await archive.person('anon-42');
    assert.equal(anon.kind, 'unknown', 'a known guest id reads exactly like an unknown name');
    assert.strictEqual(anon.displayName, null, 'unknown carries no name');
    assert.strictEqual(anon.subjectId, null, 'unknown carries no subject');
    assert.equal(anon.counts.total, 0, 'guest lookups confirm no counts');
    assert.deepEqual((await archive.messages({ person: 'anon-42' })).messages, [], 'person filters cannot group a guest history');
    assert.deepEqual((await archive.search({ q: 'anon', person: 'anon-42' })).messages, [], 'search person filters cannot group a guest either');
    const deleted = await archive.person(SD);
    assert.equal(deleted.kind, 'deleted'); assert.equal(deleted.displayName, 'deleted account'); assert.equal(deleted.counts.total, 1);
    const optedOut = await archive.person(SC);
    assert.equal(optedOut.counts.total, 0, 'opted out: every message hidden');
    assert.equal(optedOut.kind, 'unknown', 'opted out with no visible evidence is not an account (contracts person rule)');
    assert.strictEqual(optedOut.displayName, null, 'opted out exposes no account name');
    assert.strictEqual(optedOut.subjectId, null, 'opted out exposes no subject');
    const nobody = await archive.person('nobody');
    assert.equal(nobody.kind, 'unknown');
    assert.strictEqual(nobody.displayName, null);
    assert.strictEqual(nobody.platform, null);
});

test('personPage: identity, counts and messages agree; display name resolves', async () => {
    const page = await archive.personPage('alice');
    assert.equal(page.person.kind, 'account');
    assert.equal(page.person.counts.total, 3);
    assert.equal(page.messages.length, 3, 'the page carries the same visible set the counts claim');
    assert.ok(page.messages.map((m) => m.text).includes('mike room public'), 'the room row is on the page the counts claim');
    const byDisplay = await archive.person('Alice A');
    assert.equal(byDisplay.kind, 'account', 'a display name resolves its account');
    assert.equal(byDisplay.counts.total, 3);
    const opted = await archive.personPage('carol');
    assert.deepEqual([opted.person.kind, opted.person.displayName, opted.messages.length], ['unknown', null, 0], 'opted-out page exposes nobody');
});

test('display-name lookup resolves from visible evidence when a display name is shared', async () => {
    for (const [id, username, subject] of [[105, 'samone', SE], [106, 'samtwo', SF]]) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [id, username, 'Sam Twin', subject]);
    }
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (290, 'twin-room', 'Twin Room', 'community', 'public', 101, NULL)");
    const rmTwin = (row) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?)', row);
    await rmTwin([901, 290, 105, SE, 'twin visible orchid', T(40), 0]);
    await rmTwin([902, 290, 106, SF, 'twin deleted orchid', T(41), 1]);
    const twin = await archive.person('Sam Twin');
    assert.equal(twin.kind, 'account', 'the twin WITH visible evidence resolves');
    assert.equal(twin.subjectId, SE);
    assert.equal(twin.counts.total, 1);
    assert.equal(twin.displayName, 'Sam Twin');
});

test('room filters: a room slug never returns global rows', async () => {
    const room = await archive.messages({ roomSlug: 'town-square' });
    assert.ok(room.messages.length > 0, 'town-square has visible rows');
    assert.ok(room.messages.every((m) => m.source === 'room'), 'only room rows come back');
    const asserted = await archive.messages({ scope: 'global' });
    assert.ok(asserted.messages.every((m) => m.source === 'chat'), 'global stays chat-only');
});

test('message: one message with same-scope context; removed/private targets are null', async () => {
    const one = await archive.message('c1', { context: 1 });
    assert.equal(one.message.ref, 'c1');
    assert.deepEqual(one.before.map((m) => m.ref), []);
    assert.deepEqual(one.after.map((m) => m.ref), ['c3']);
    const room = await archive.message('r4');
    assert.equal(room.message.ref, 'r4');
    assert.deepEqual(room.before, []); assert.deepEqual(room.after, []);
    assert.equal(await archive.message(5), null, 'a deleted message has no permalink');
    assert.equal(await archive.message('r3'), null, 'a private-room message has no permalink');
    assert.equal(await archive.message('r2'), null, 'a staff-room message has no permalink');
    assert.equal(await archive.message('nope'), null);
    const around20 = await archive.message('c20', { context: 10 });
    assert.deepEqual(around20.before.map((m) => m.ref), ['c1', 'c3', 'c13', 'c15', 'c4', 'c19'], 'neighbors of a channel-tagged GLOBAL row stay global (no stream rows leak in)');
    assert.deepEqual(around20.after.map((m) => m.ref), ['c22', 'c10', 'c11']);
});

test('relay platform filters canonicalize like moderation: aliases, case and whitespace meet stored aliases', async () => {
    // A visible row whose STORED platform is itself an alias ('YT').
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [25, null, null, null, 'AliasOkFan', 'zelda aliasstored part', 'chat', 1, 0, 0, 'YT', null, null, T(15), null]);
    // Stored platforms wrapped in tab/newline and NBSP: JS trim() (moderation) strips
    // them all; SQL btrim strips only spaces unless given the same set.
    const NBSP = '\u00a0';
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [26, null, null, null, 'TabFan', 'zelda tabstored part', 'chat', 1, 0, 0, '\tYT\n', null, null, T(16), null]);
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [27, null, null, null, 'NbspFan', 'zelda nbspstored part', 'chat', 1, 0, 0, `${NBSP}YouTube${NBSP}`, null, null, T(17), null]);
    // Narrow NBSP + thin space and BOM wrappers (the rest of JS trim()'s set), plus a
    // hidden relay whose tag is followed by a narrow NBSP: moderation hides it (JS \s is
    // Unicode-wide), so the archive must hide it too — one whitespace set for both parsers.
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [28, null, null, null, 'NarrowFan', 'zelda narrowstored part', 'chat', 1, 0, 0, '\u202fYT\u2009', null, null, T(18), null]);
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [29, null, null, null, 'BomFan', 'zelda bomstored part', 'chat', 1, 0, 0, '\ufeffYouTube', null, null, T(18), null]);
    await db.run('INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (NULL, ?, ?)', ['youtube', 'HideNbspFan']);
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [30, null, null, null, '[YouTube]\u202fHideNbspFan', 'zelda nbsptagged hidden', 'chat', 1, 0, 0, 'youtube', null, null, T(20), null]);
    // The tag's platform and handle use the same normalized identity for all archive reads.
    for (const [id, name, source] of [[31, '\t[YouTube]\u202fHideNbspFan', 'youtube'], [32, '\u2009yt:HideNbspFan', null]]) {
        await db.run(`INSERT INTO chat_messages (id, username, message, message_type, is_global, source_platform, timestamp)
            VALUES (?, ?, ?, 'chat', 1, ?, ?)`, [id, name, 'relay policy fixture', source, T(20)]);
        assert.equal(await archive.message(id, { context: 0 }), null, 'permalink honors the normalized relay identity');
    }
    const globalRefs = refs(await archive.messages({ scope: 'global' }));
    assert.ok(!globalRefs.includes('c31') && !globalRefs.includes('c32'), 'global archive honors the normalized relay identity');
    const yt = ['c15', 'c25', 'c26', 'c27', 'c28', 'c29', 'c19', 'c22'];
    assert.deepEqual(refs(await archive.messages({ platform: 'youtube' })), yt, 'canonical filter meets stored aliases, tabs, newlines and NBSP');
    assert.deepEqual(refs(await archive.messages({ platform: 'YT' })), yt, 'filter alias folds case');
    assert.deepEqual(refs(await archive.messages({ platform: ' YouTube ' })), yt, 'filter whitespace and case fold');
    assert.deepEqual(refs(await archive.messages({ platform: '\tYouTube\n' })), yt, 'filter tab/newline folds like moderation');
    assert.deepEqual(refs(await archive.messages({ platform: `${NBSP}yt${NBSP}` })), yt, 'filter NBSP folds like moderation');
    assert.deepEqual(refs(await archive.messages({ platform: '\u202fyt\ufeff' })), yt, 'filter narrow-NBSP/BOM folds like moderation');
    assert.ok(!JSON.stringify(await archive.messages({ platform: 'youtube' })).includes('nbsptagged'), 'an NBSP-after-tag hidden relay stays hidden (visibility parity)');
    assert.equal((await archive.person('NarrowFan', { platform: 'youtube' })).counts.total, 1, 'person counts meet a narrow-NBSP/thin-space-wrapped stored platform');
    assert.equal((await archive.person('BomFan', { platform: 'yt' })).counts.total, 1, 'person counts meet a BOM-wrapped stored platform');
    assert.equal((await archive.person('TabFan', { platform: 'youtube' })).counts.total, 1, 'person counts meet a tab/newline-wrapped stored platform');
    assert.equal((await archive.person('NbspFan', { platform: 'yt' })).counts.total, 1, 'person counts meet an NBSP-wrapped stored platform');
    assert.deepEqual(refs(await archive.messages({ platform: 'robotstreamer' })), [], 'the rs alias family has no rows here, and never falls back to unfiltered');
    assert.deepEqual(refs(await archive.messages({ platform: 'myspace' })), [], 'an unknown platform matches nothing, never everything');
    const person = await archive.person('AliasOkFan', { platform: 'yt' });
    assert.equal(person.platform, 'youtube', 'person echoes the canonical platform');
    assert.equal(person.counts.total, 1, 'the person filter meets the stored alias');
});
