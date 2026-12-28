'use strict';
/**
 * The archive SSE tail's keys (server/archive/api.js, GET /api/v1/archive/messages/stream):
 * a reconnect from any frame keeps rows still waiting for the late walk, the stream orders
 * timestamps to the microsecond as ov_ts does, and a cursor naming a date ov_ts cannot read
 * (February 30) refuses before headers on GET and HEAD alike. A row whose lower id commits after a
 * walk passed a higher one still arrives on a resume, and a person's sparse seed (every other id)
 * is not sent again on a resume from its first frame.
 */
const assert = require('assert');
const { suite } = require('./helpers');
const { SA, SB, DAY, T, bootArchiveApi, archiveRequester, streamKit } = require('./archive-api-fixture');

const t = suite('archive-api-stream-resume');
let h, req, kit;

t('boot', async () => {
    let fast;
    ({ h, fast } = await bootArchiveApi());
    req = archiveRequester(fast);
    kit = streamKit(h, 'streamresume');
});

// One statement, so one poll sees every row at once (a forward row and late rows together).
const insertAll = (rows) => kit.db2.run(
    `INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id) VALUES ${rows.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}`,
    rows.flatMap(([id, text, ts]) => [id, null, 9101, null, 'zedalpha', text, 'chat', 1, 0, 0, null, SA, null, ts, null]));
// Waits for a keep-alive written after this point: a whole poll found nothing new, so the walk
// cycle that followed the last delivery has ended.
const idleTick = (s) => { const from = s.buf.length; return kit.until(s, (x) => x.buf.indexOf(': keep-alive', from) >= 0); };
const close = async (s) => { s.ac.abort(); await s.reader.cancel().catch(() => {}); };
const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');

t('messages/stream: a cursor naming February 30 refuses on GET and HEAD, bare or wrapped', async () => {
    const feb30 = b64({ t: '2026-02-30T10:00:00.000Z', r: 'c9001', n: 9001, s: 'chat' });
    const good = b64({ t: T(0), r: 'c9001', n: 9001, s: 'chat' });
    for (const [label, cursor] of [['bare', feb30], ['wrapped', b64({ c: feb30 })], ['wrapped floor', b64({ c: good, f: feb30 })], ['year 0', b64({ t: '0000-01-01T00:00:00Z', r: 'c9001', n: 9001, s: 'chat' })]]) {
        const get = await req(`/api/v1/archive/messages/stream?scope=global&cursor=${cursor}`, { 'x-forwarded-for': `resume-feb30-get-${label}` });
        assert.deepStrictEqual([get.status, get.body && get.body.error], [400, 'cursor is invalid'], `GET ${label}`);
        const head = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global&cursor=${cursor}`, { method: 'HEAD', headers: { 'x-forwarded-for': `resume-feb30-head-${label}` } });
        assert.strictEqual(head.status, 400, `HEAD ${label}`);
    }
    const head = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global&cursor=${good}`, { method: 'HEAD', headers: { 'x-forwarded-for': 'resume-feb30-head-good' } });
    assert.strictEqual(head.status, 200, 'a real date still resumes');
});

t('messages/stream: delivered-id runs that do not unpack refuse on GET and HEAD', async () => {
    const good = b64({ t: T(0), r: 'c9001', n: 9001, s: 'chat' });
    const runs = (d) => b64({ c: good, d });
    for (const [label, cursor] of [
        ['array runs', runs({ chat: [[1, 2]] })], ['truncated varint', runs({ chat: Buffer.from([0x80]).toString('base64url') })],
        ['padded', runs({ chat: 'AAA=' })], ['unknown source', runs({ dm: 'AAA' })],
        ['over budget', runs({ chat: Buffer.alloc(2050).toString('base64url') })],
    ]) {
        const get = await req(`/api/v1/archive/messages/stream?scope=global&cursor=${cursor}`, { 'x-forwarded-for': `resume-runs-get-${label}` });
        assert.deepStrictEqual([get.status, get.body && get.body.error], [400, 'cursor is invalid'], `GET ${label}`);
        const head = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global&cursor=${cursor}`, { method: 'HEAD', headers: { 'x-forwarded-for': `resume-runs-head-${label}` } });
        assert.strictEqual(head.status, 400, `HEAD ${label}`);
    }
    const ok = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global&cursor=${runs({ chat: 'AAA' })}`, { method: 'HEAD', headers: { 'x-forwarded-for': 'resume-runs-head-good' } });
    assert.strictEqual(ok.status, 200, 'packed runs resume');
});

t('messages/stream: reconnecting from a forward frame keeps the late rows its poll had not walked yet', async () => {
    const { connect, until, refs, texts } = kit;
    const s = await connect('scope=global');
    assert.ok(await until(s, (x) => texts(x).includes('orchid visible global')), 'seed arrives');
    await insertAll([[50001, 'resumeahead0 line', T(20)]]);
    assert.ok(await until(s, (x) => texts(x).includes('resumeahead0 line')), 'cursor moves to 10:20');
    assert.ok(await idleTick(s), 'an idle poll follows');
    // c50002 and c50004 land behind the cursor, c50003 ahead of it, in one commit: the forward
    // frame carrying c50003 is written before the walk sends c50002 and c50004.
    await insertAll([[50002, 'resumelate1 line', T(10)], [50003, 'resumeahead1 line', T(30)], [50004, 'resumelate2 line', T(15)]]);
    assert.ok(await until(s, (x) => texts(x).includes('resumeahead1 line')), 'the forward row arrives');
    const forward = s.frames.find((f) => f.event === 'messages' && f.data.messages.some((m) => m.ref === 'c50003'));
    assert.ok(forward && !forward.data.late && !forward.data.messages.some((m) => m.ref === 'c50002' || m.ref === 'c50004'), 'the forward frame comes before the late rows');
    await close(s);

    // The reader went away holding only that forward frame. A later late row is the sentinel:
    // the walk reaches it (10:16) only after passing 10:10 and 10:15.
    await insertAll([[50005, 'resumelate3 line', T(16)]]);
    const again = await connect(`scope=global&cursor=${encodeURIComponent(forward.data.cursor)}`);
    assert.ok(await until(again, (x) => texts(x).includes('resumelate3 line')), 'the resumed walk runs');
    const got = refs(again);
    assert.ok(got.includes('c50002') && got.includes('c50004'), `rows pending when the frame was written still arrive (got ${got.join(',')})`);
    for (const ref of ['c9001', 'c50001', 'c50003']) assert.ok(!got.includes(ref), `${ref} was sent before that frame and does not come again`);
    assert.strictEqual(new Set(got).size, got.length, 'nothing arrives twice');
    await close(again);
});

t('messages/stream: microseconds order like ov_ts, so a late row in the same millisecond as the cursor reconciles', async () => {
    const { connect, until, texts } = kit;
    const s = await connect('scope=global');
    assert.ok(await until(s, (x) => texts(x).includes('resumeahead1 line')), 'seed arrives');
    await insertAll([[60001, 'microahead line', '2026-10-26T11:00:00.000900Z']]);
    assert.ok(await until(s, (x) => texts(x).includes('microahead line')), 'cursor moves to 11:00:00.000900');
    assert.ok(await idleTick(s), 'an idle poll follows');
    // c60002 is 800 microseconds behind the cursor (same millisecond, higher id); c60003 is a
    // plainly late row the walk meets first, in the same page.
    await insertAll([[60002, 'microlate line', '2026-10-26T11:00:00.000100Z'], [60003, 'secondlate line', '2026-10-26T10:59:59.000000Z']]);
    const lateTexts = (x) => x.frames.filter((f) => f.event === 'messages' && f.data.late === true).flatMap((f) => f.data.messages.map((m) => m.text));
    assert.ok(await until(s, (x) => lateTexts(x).includes('secondlate line')), 'the walk reaches the late rows');
    assert.ok(lateTexts(s).includes('microlate line'), `the row 800 microseconds behind the cursor reconciles (late: ${lateTexts(s).join(', ')})`);
    await close(s);
});

t('messages/stream: a lower id committed after a whole walk passed a higher one still arrives on a resume', async () => {
    const { connect, until, refs, texts } = kit;
    const s = await connect('scope=global');
    assert.ok(await until(s, (x) => texts(x).includes('microahead line')), 'seed arrives');
    // c70102 is archived and whole walk cycles pass it while c70101 (a lower id, its
    // transaction still open) is not in the archive yet.
    await insertAll([[70102, 'commitahead line', `${DAY}T12:00:00.000Z`]]);
    assert.ok(await until(s, (x) => texts(x).includes('commitahead line')), 'c70102 streams forward');
    assert.ok(await idleTick(s), 'the walk cycle that saw c70102 ends');
    assert.ok(await idleTick(s), 'and one more');
    // c70101 commits now, behind the cursor, with c70103 ahead of it in the same commit: the
    // forward frame carrying c70103 is written before the walk reaches c70101.
    await insertAll([[70101, 'commitlate line', `${DAY}T11:30:00.000Z`], [70103, 'commitahead2 line', `${DAY}T12:10:00.000Z`]]);
    assert.ok(await until(s, (x) => texts(x).includes('commitahead2 line')), 'c70103 streams forward');
    const forward = s.frames.find((f) => f.event === 'messages' && f.data.messages.some((m) => m.ref === 'c70103'));
    assert.ok(forward && !forward.data.late && !forward.data.messages.some((m) => m.ref === 'c70101'), 'the forward frame comes before the late row');
    await close(s);

    await insertAll([[70104, 'commitsentinel line', `${DAY}T11:45:00.000Z`]]);
    const again = await connect(`scope=global&cursor=${encodeURIComponent(forward.data.cursor)}`);
    assert.ok(await until(again, (x) => texts(x).includes('commitsentinel line')), 'the resumed walk runs');
    const got = refs(again);
    assert.ok(got.includes('c70101'), `the row committed after the walk passed c70102 arrives (got ${got.join(',')})`);
    for (const ref of ['c70102', 'c70103']) assert.ok(!got.includes(ref), `${ref} was sent before that frame and does not come again`);
    assert.strictEqual(new Set(got).size, got.length, 'nothing arrives twice');
    await close(again);
});

t('messages/stream: a person whose seed is every other id gets none of it again on a resume from the seed frame', async () => {
    const { connect, until, refs, texts } = kit;
    const base = Date.parse(`${DAY}T13:00:00.000Z`);
    const at = (i) => new Date(base + i * 1000).toISOString();
    // Ids 80001..80100: zedb writes the even ones, zedalpha the odd ones in between.
    const rows = [];
    for (let i = 1; i <= 100; i++) rows.push(i % 2 ? [80000 + i, `sparseother${i}`, at(i), 9101, 'zedalpha', SA] : [80000 + i, `sparseseed${i}`, at(i), 9102, 'zedb', SB]);
    const insertPeople = (list) => kit.db2.run(
        `INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id) VALUES ${list.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}`,
        list.flatMap(([id, text, ts, user, name, subject]) => [id, null, user, null, name, text, 'chat', 1, 0, 0, null, subject, null, ts, null]));
    await insertPeople(rows);
    const seedRefs = rows.filter((r) => r[4] === 'zedb').map((r) => `c${r[0]}`);
    const s = await connect('person=zedb');
    assert.ok(await until(s, (x) => seedRefs.every((r) => refs(x).includes(r))), 'the 50-row seed arrives');
    const seedFrame = s.frames.find((f) => f.event === 'messages' && f.data.messages.some((m) => m.ref === 'c80100'));
    assert.deepStrictEqual(seedFrame.data.messages.map((m) => m.ref).sort(), [...seedRefs].sort(), 'one seed frame holds the 50 even ids');
    await close(s);

    // A late row behind the seed cursor, after every seed row the walk passes: once it
    // arrives the resumed walk has passed the whole seed.
    await insertPeople([[80202, 'sparselate line', new Date(base + 99500).toISOString(), 9102, 'zedb', SB]]);
    const again = await connect(`person=zedb&cursor=${encodeURIComponent(seedFrame.data.cursor)}`);
    assert.ok(await until(again, (x) => texts(x).includes('sparselate line')), 'the resumed walk reaches the late row');
    const replayed = refs(again).filter((r) => seedRefs.includes(r));
    assert.deepStrictEqual(replayed, [], `no seed row comes again (replayed ${replayed.length}: ${replayed.join(',')})`);
    await close(again);
});

t.run();
