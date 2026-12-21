'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const { boot, suite } = require('./helpers');

const t = suite('archive-sitemap-removal');
const PATH = '/logs/sitemap.xml';
const SITE = 'https://openvibe.chat';
const SUBJECT = 'usr_' + 'A'.repeat(26);
const day = (offset) => new Date(Date.now() - offset * 86400000).toISOString().slice(0, 10);
const paths = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [i + 1, day(i + 1)]));
const visible = (xml, n) => xml.includes(`/logs/global/${paths[n]}`);
const deferred = () => { let resolve; const promise = new Promise((ok) => { resolve = ok; }); return { promise, resolve }; };
let h, db, removal;

function read(method = 'GET', etag) {
    // Fetch adds Cache-Control: no-cache to manually conditional requests; send the validator alone.
    return new Promise((resolve, reject) => {
        http.get(h.base + PATH, {
            method, headers: etag ? { 'If-None-Match': etag } : undefined, signal: AbortSignal.timeout(10000),
        }, (res) => {
            let xml = '';
            res.setEncoding('utf8').on('data', (chunk) => { xml += chunk; });
            res.on('error', reject).on('end', () => resolve({ status: res.statusCode, headers: new Headers(res.headers), xml }));
        }).on('error', reject);
    });
}
function decision(id, outcome) {
    return h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']), body: {
        key: `archive-sitemap-${id}-${outcome}`, action: 'archive-removal-decide', id, decision: outcome, decided_by: 'fixture-mod',
    } });
}
async function ask(messageId) {
    const r = await removal.request({ ref: `c${messageId}`, reason: 'mine', subject: SUBJECT });
    assert.equal(r.ok, true, JSON.stringify(r));
    return r.id;
}
async function remove(messageId) {
    const decisionId = await ask(messageId);
    const r = await decision(decisionId, 'remove');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.request.status, 'removed');
}
// The sitemap reads publicDays: its global-days query is the grouped chat_messages day read.
const isDayProbe = (sql) => sql.includes('SELECT substr(cm.timestamp, 1, 10) AS day FROM chat_messages cm')
    || (sql.startsWith('SELECT * FROM (') && sql.includes('FROM chat_messages cm') && sql.includes('ov_ts(cm.timestamp) >='));
const isRoomProbe = (sql) => sql.includes('SELECT substr(rm.created_at, 1, 10) AS day, r.slug AS room_slug');

async function holdProbe(target, check, probe = isDayProbe) {
    const arrived = deferred(), released = deferred();
    const original = db.all;
    let held = false;
    db.all = async (sql, args) => {
        const rows = await original(sql, args);
        if (!held && probe(sql) && rows.some((r) => r && r.day === paths[target])) {
            held = true;
            assert.ok(rows.length, 'the delayed sitemap query has already seen the old day');
            arrived.resolve();
            await released.promise;
        }
        return rows;
    };
    const old = read();
    const signal = Promise.race([arrived.promise, old.then(() => assert.fail('old sitemap returned before its held probe'))]);
    try { await signal; await check(old, released.resolve); }
    finally { db.all = original; released.resolve(); await old.catch(() => {}); }
}
const holdOldDayProbe = (target, check) => holdProbe(target, check, isDayProbe);
const holdOldRoomProbe = (target, check) => holdProbe(target, check, isRoomProbe);

t('boot and seed independent UTC days through the real archive predicates', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    db = require('../server/db/database');
    removal = require('../server/archive/removal').createRemovalRequests({ database: db });
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [9101, 'fixtureauthor', 'Fixture Author', SUBJECT]);
    for (const [id, offset] of [[9001,1],[9002,2],[9012,2],[9003,3],[9004,4],[9005,5],[9006,6],[9007,7],[9008,8],[9009,9]]) {
        await db.run(`INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
            VALUES (?, 9101, 'fixtureauthor', ?, 'chat', 1, 0, 0, ?, ?)`,
        [id, `Ordinary sitemap fixture ${id}`, SUBJECT, `${paths[offset]}T09:00:00.000Z`]);
    }
});

t('cold and warm GET/HEAD do not offer reusable freshness; stale validators receive new XML', async () => {
    const cold = await read();
    assert.equal(cold.status, 200);
    assert.match(cold.headers.get('Content-Type'), /^application\/xml\b/);
    assert.equal(cold.headers.get('Cache-Control'), 'no-store');
    assert.ok(cold.headers.get('ETag'));
    assert.ok(visible(cold.xml, 1));
    const warm = await read('HEAD');
    assert.deepEqual([warm.status, warm.xml, warm.headers.get('Cache-Control'), warm.headers.get('ETag')], [200, '', 'no-store', cold.headers.get('ETag')]);
    const unchanged = await read('GET', cold.headers.get('ETag'));
    assert.deepEqual([unchanged.status, unchanged.headers.get('Cache-Control'), unchanged.xml], [304, 'no-store', '']);

    await remove(9001);
    const old = cold.headers.get('ETag');
    const head = await read('HEAD', old);
    assert.deepEqual([head.status, head.xml, head.headers.get('Cache-Control')], [200, '', 'no-store']);
    assert.notEqual(head.headers.get('ETag'), old);
    const refreshed = await read('GET', old);
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.headers.get('ETag'), head.headers.get('ETag'));
    assert.equal(refreshed.headers.get('Cache-Control'), 'no-store');
    assert.equal(visible(refreshed.xml, 1), false, 'last accepted message removes the day');
    const freshTag = await read('HEAD', refreshed.headers.get('ETag'));
    assert.deepEqual([freshTag.status, freshTag.xml, freshTag.headers.get('Cache-Control')], [304, '', 'no-store']);
});

t('a remaining public message and a declined removal keep the day', async () => {
    await remove(9002);
    assert.ok(visible((await read()).xml, 2));
    const before = await read();
    const r = await decision(await ask(9003), 'decline');
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.request.status, 'declined');
    const after = await read();
    assert.ok(visible(after.xml, 3));
    assert.equal(after.headers.get('ETag'), before.headers.get('ETag'));
});

t('a failed outer moderation commit does not invalidate the warm document', async () => {
    const warm = await read();
    assert.ok(visible(warm.xml, 4));
    const id = await ask(9004);
    const originalRun = db.run;
    db.run = async (sql, args) => {
        if (sql.startsWith('UPDATE chat_ingress_applied SET result') && args?.[1] === 'svc:live' && args?.[2] === 'moderation') {
            throw new Error('fixture outer transaction failed after archive removal savepoint');
        }
        return originalRun(sql, args);
    };
    try { assert.equal((await decision(id, 'remove')).status, 503); }
    finally { db.run = originalRun; }
    assert.equal((await db.get('SELECT status FROM archive_removal_requests WHERE id = ?', [id])).status, 'open');
    assert.equal((await db.get('SELECT archive_removed_at FROM chat_messages WHERE id = 9004')).archive_removed_at, null);
    const originalAll = db.all;
    let rebuilds = 0;
    db.all = async (sql, args) => { if (isDayProbe(sql)) rebuilds++; return originalAll(sql, args); };
    try {
        const unchanged = await read();
        assert.equal(unchanged.headers.get('ETag'), warm.headers.get('ETag'));
        assert.ok(visible(unchanged.xml, 4));
        // The sitemap is deliberately never retained, so the same visibility yields the same XML/validator.
        assert.ok(rebuilds >= 1, 'a fresh request rebuilds the visibility-safe sitemap');
    } finally { db.all = originalAll; }
});

t('older cold rebuild is fenced when the newer post-commit request finishes first', async () => {
    await remove(9005); // invalidate the process cache before the controlled read
    await holdOldDayProbe(6, async (old, release) => {
        await remove(9006);
        const recent = await read();
        assert.equal(visible(recent.xml, 6), false);
        release();
        assert.equal(visible((await old).xml, 6), false, 'the delayed old result cannot overwrite or return its snapshot');
        assert.equal(visible((await read()).xml, 6), false);
    });
});

t('older rebuild released first after commit refreshes before any new request', async () => {
    await remove(9007);
    await holdOldDayProbe(8, async (old, release) => {
        await remove(9008);
        release();
        assert.equal(visible((await old).xml, 8), false, 'the first in-flight request discards the pre-commit day');
        assert.equal(visible((await read()).xml, 8), false, 'the next warm read does not regain the day');
    });
});

t('another process’s committed approval also invalidates the warm document', async () => {
    const before = await read();
    assert.ok(visible(before.xml, 9));
    const id = await ask(9009);
    // Same atomic domain writes as a moderator on a different process, deliberately without the local notification.
    await db.tx(async () => {
        await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = ?', [9009]);
        await db.run("UPDATE archive_removal_requests SET status = 'removed', decided_at = ov_now() WHERE id = ?", [id]);
    });
    const result = await read('GET', before.headers.get('ETag'));
    assert.equal(result.status, 200);
    assert.equal(visible(result.xml, 9), false);
});

t('room, channel and opt-out visibility changes during a held build are fenced', async () => {
    const OTHER = 'usr_' + 'B'.repeat(26);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9102, ?, ?, ?)', ['fenceopt', 'Fence Opt', OTHER]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (99201, 'fence-room', 'Fence Room', 'community', 'public', 9101, NULL)");
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id, archived_at) VALUES (99303, 'fence-server', 'Fence Server', 'public', 9101, NULL)");
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (99202, 'fence-channel-int', 'Fence Channel', 'community', 'public', 9101, 99303, 'fence-general')");
    const roomMsg = (id, roomId, uid, subject, text, at) => db.run(`INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted)
        VALUES (?, ?, ?, ?, ?, ?, 0)`, [id, roomId, uid, subject, text, at]);
    await roomMsg(99001, 99201, 9101, SUBJECT, 'fence room day', `${paths[11]}T10:00:00.000Z`);
    await roomMsg(99002, 99202, 9101, SUBJECT, 'fence channel day', `${paths[12]}T10:00:00.000Z`);
    await db.run(`INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
        VALUES (9010, 9101, 'fixtureauthor', 'fence global hold day', 'chat', 1, 0, 0, ?, ?), (9011, 9102, 'fenceopt', 'fence optout day', 'chat', 1, 0, 0, ?, ?)`,
    [SUBJECT, `${paths[10]}T09:00:00.000Z`, OTHER, `${paths[13]}T09:00:00.000Z`]);
    const before = await read();
    assert.ok(before.xml.includes(`/logs/rooms/fence-room/${paths[11]}`), 'public room day listed before change');
    assert.ok(before.xml.includes(`/logs/rooms/fence-server/fence-general/${paths[12]}`), 'public channel day listed before change');
    assert.ok(visible(before.xml, 13), 'opt-out user day listed before opt-out');
    // The room/channel day query already returned the old rows; while it is held, the room goes private, the
    // server archives and the user opts out. The post-read fence must reject that stale build.
    await holdOldRoomProbe(11, async (old, release) => {
        await db.run("UPDATE rooms SET visibility = 'private' WHERE id = 99201");
        await db.run("UPDATE chat_servers SET archived_at = ov_now() WHERE id = 99303");
        await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [OTHER]);
        release();
        const stale = await old;
        assert.equal(stale.status, 200);
        assert.ok(!stale.xml.includes(`/logs/rooms/fence-room/${paths[11]}`), 'a room going private during the build cannot be served');
        assert.ok(!stale.xml.includes(`/logs/rooms/fence-server/fence-general/${paths[12]}`), 'a channel whose server archives during the build cannot be served');
        assert.ok(!visible(stale.xml, 13), 'an opt-out committed during the build cannot be served');
    });
    assert.ok(!(await read()).xml.includes(`/logs/rooms/fence-room/${paths[11]}`));
});

t.run(() => h?.close());
