'use strict';
// A line's page (/logs/m/:ref, GET /api/archive/messages/:id) reads the lines around it from the time index, and asked
// again within a minute reads the same ids by key under every public rule. Same lines, same order as the old full sort.
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../server/db/database');
const { createChatArchive } = require('../server/archive/archive');
const { readArchiveNeighbours } = require('../server/archive/page-query');
const { legacyReadNeighbours, seedArchive } = require('./helpers/archive-union');

let reference;
const chatIds = async () => (await db.all('SELECT id FROM chat_messages ORDER BY id')).map((r) => Number(r.id));

test.before(async () => {
    await db.initDb();
    await seedArchive(db, 420, { legacy: true });
    // Mixed lines: held (kept from everybody but the writer: is_deleted = 1), a held line let through, deleted, removed
    // from the log, filtered, a person who left the log, an unlisted stream, a stream on an unlisted slot, a stream Live
    // has not confirmed public, and relayed lines from a hidden and a shown name in Global.
    await db.run("UPDATE chat_messages SET is_deleted = 1, held = 'word' WHERE id % 41 = 0");
    await db.run("UPDATE chat_messages SET held = 'ok' WHERE id % 43 = 0 AND is_deleted = 0");
    await db.run("UPDATE chat_messages SET archive_removed_at = '2026-12-27T00:00:00Z' WHERE id % 47 = 0");
    await db.run('UPDATE chat_messages SET is_filtered = 1 WHERE id % 53 = 0');
    await db.run("INSERT INTO archive_opt_outs (subject_id) VALUES (?)", ['usr_' + 'E'.repeat(26)]);
    await db.run('UPDATE ctx_streams SET unlisted = 1 WHERE id = 10007');
    await db.run('INSERT INTO ctx_managed_streams (id, user_id, slug, unlisted) VALUES (1, 10003, ?, 1)', ['fixture-slot']);
    await db.run('UPDATE ctx_streams SET managed_stream_id = 1 WHERE id = 10008');
    await db.run('UPDATE ctx_streams SET archive_public = 0 WHERE id = 10009');
    await db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (NULL, 'kick', 'fixture-hidden')");
    await db.run(`INSERT INTO chat_messages (id, user_id, username, source_platform, message, message_type, is_global, is_deleted, is_filtered, timestamp)
        SELECT 2000000 + g, NULL, CASE WHEN g % 2 = 0 THEN '[Kick] fixture-hidden' ELSE '[Kick] fixture-shown' END, 'kick', 'relayed line', 'chat', 1, 0, 0,
            to_char(timestamp '2026-12-26 00:00:00' + (g * 3) * interval '1 minute', 'YYYY-MM-DD HH24:MI:SS')
        FROM generate_series(1, 12) g`);
    await db.run('ANALYZE chat_messages');
    reference = createChatArchive(db, { readNeighbours: legacyReadNeighbours, contextMemoMs: 0 });
});
test.after(async () => { await db.close(); await globalThis.__ovChatTestDbClose?.(); });

test('a line\'s context walks the time index in windows of plain column tests, never sorting the whole side', async () => {
    const statements = [];
    const recorder = { all: (sql, params) => { statements.push(sql); return db.all(sql, params); } };
    const current = createChatArchive(db, { contextMemoMs: 0, readNeighbours: (d, b, at) => readArchiveNeighbours(recorder, b, at) });
    const row = await db.get("SELECT id FROM chat_messages WHERE is_global = 1 AND is_deleted = 0 AND archive_sort_ts(timestamp) IS NOT NULL ORDER BY id LIMIT 1 OFFSET 15");
    assert.deepEqual(await current.message(`c${row.id}`, { context: 3 }), await reference.message(`c${row.id}`, { context: 3 }));
    const windows = statements.filter((q) => q.startsWith('SELECT w.id'));
    assert.ok(windows.length >= 2, 'one window walk per side');
    for (const q of windows) {
        const inner = q.slice(q.indexOf('FROM (') + 6);
        assert.match(inner, /FROM chat_messages cm WHERE cm\.is_global = 1 AND cm\.is_deleted = 0 .* ORDER BY archive_sort_ts\(cm\.timestamp\) (ASC|DESC), cm\.id (ASC|DESC) LIMIT \?\) w/s);
        assert.doesNotMatch(inner.slice(0, inner.indexOf(') w ORDER BY')), /EXISTS|ov_ts\(cm\.timestamp\)/, 'the window carries no public rule the planner misreads');
    }
});

test('every line\'s context matches the old full sort on mixed data', async () => {
    const current = createChatArchive(db, { contextMemoMs: 0 });
    // Windows of 1 and 3 rows: the walk widens, and past its last window falls back to the one full read.
    const tight = createChatArchive(db, { contextMemoMs: 0, readNeighbours: (d, b, at) => readArchiveNeighbours(d, b, at, { windows: [1, 3] }) });
    const contexts = [1, 3, 10, 0];
    let shown = 0, channel = 0, hidden = 0;
    for (const id of await chatIds()) {
        if (id < 2000000 && id % 4 !== 0 && id % 41 !== 0 && id % 47 !== 0) continue;
        const context = contexts[id % contexts.length];
        const want = await reference.message(`c${id}`, { context });
        assert.deepEqual(await current.message(`c${id}`, { context }), want, `c${id} context ${context}`);
        if (id % 8 === 0) assert.deepEqual(await tight.message(`c${id}`, { context }), want, `c${id} context ${context}, small windows`);
        if (!want) { hidden++; continue; }
        shown++;
        if (want.message.scope === 'channel' && want.before.length + want.after.length) channel++;
    }
    assert.ok(shown > 50 && channel > 20 && hidden > 20, `shown ${shown}, channel ${channel}, hidden ${hidden}`);
    // Nothing held, deleted, removed, from an unlisted or unconfirmed stream, or from a hidden relayed name is ever a neighbour.
    const around = await current.message('c2000003', { context: 10 });
    assert.ok(around.before.length + around.after.length > 0);
    assert.ok([...around.before, ...around.after].every((m) => m.author.name !== '[Kick] fixture-hidden'));
});

test('the same question within a minute is read once; a line taken out leaves at once', async () => {
    const built = [];
    const current = createChatArchive(db, { readNeighbours: (d, b, at) => { built.push(at.dir); return readArchiveNeighbours(d, b, at); } });
    const row = await db.get(`SELECT id FROM chat_messages WHERE is_global = 1 AND is_deleted = 0 AND archive_removed_at IS NULL
        AND COALESCE(is_filtered, 0) = 0 AND user_id IS NOT NULL AND subject_id <> ? AND archive_sort_ts(timestamp) IS NOT NULL
        ORDER BY id LIMIT 1 OFFSET 12`, ['usr_' + 'E'.repeat(26)]);
    const ref = `c${row.id}`;
    const first = await current.message(ref, { context: 3 });
    assert.equal(first.before.length, 3);
    assert.deepEqual(await current.message(ref, { context: 3 }), first);
    assert.deepEqual(built, ['DESC', 'ASC'], 'the second answer reads the remembered ids only');

    // An edit shows at once (the remembered ids are read again, not their text).
    const edited = Number(first.after[0].ref.slice(1));
    await db.run("UPDATE chat_messages SET message = 'edited words' WHERE id = ?", [edited]);
    assert.equal((await current.message(ref, { context: 3 })).after[0].text, 'edited words');
    assert.equal(built.length, 2);

    // Held, deleted or opted out within the minute: gone from the next answer, and the next line fills its place.
    const gone = Number(first.before[1].ref.slice(1));
    await db.run("UPDATE chat_messages SET is_deleted = 1, held = 'word' WHERE id = ?", [gone]);
    const after = await current.message(ref, { context: 3 });
    assert.ok(![...after.before, ...after.after].some((m) => m.ref === `c${gone}`));
    assert.deepEqual(after, await reference.message(ref, { context: 3 }));
    assert.equal(after.before.length, 3);
    assert.deepEqual(built.slice(2), ['DESC']);
});
