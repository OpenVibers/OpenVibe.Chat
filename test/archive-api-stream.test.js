'use strict';
/**
 * The archive SSE tail (GET /api/v1/archive/messages/stream, server/archive/api.js; the
 * public-chat piece 3): frames carry new public messages oldest-first with the listing's
 * exclusions, tied bursts arrive whole and once, late rows reconcile, withdrawals never replay,
 * backpressure never duplicates a frame, cursors refuse unless complete, and a reconnect
 * resumes the late walk. The seen-cap and connection-cap checks have files of their own.
 */
const assert = require('assert');
const { suite } = require('./helpers');
const { SA, T, bootArchiveApi, archiveRequester, streamKit } = require('./archive-api-fixture');

const t = suite('archive-api-stream');
let h, fast, req;

t('boot', async () => {
    ({ h, fast } = await bootArchiveApi());
    req = archiveRequester(fast);
});

t('messages/stream: SSE frames carry new public messages oldest-first; exclusions hold; bad filters refuse before any frame', async () => {
    const badStream = await req('/api/v1/archive/messages/stream?scope=channel&channel=zedalpha&roomSlug=orchid-room');
    assert.strictEqual(badStream.status, 400);
    assert.deepStrictEqual([badStream.body.ok, typeof badStream.body.error], [false, 'string']);
    // main's time-bound rule (#1052) holds on the stream too: a bound that is not a time refuses
    // before headers instead of opening a stream that reads as an empty archive.
    for (const bound of ['after=garbage', 'before=2026-02-30', 'before=%20']) {
        const acBound = new AbortController();
        const rb = await fetch(`${h.base}/api/v1/archive/messages/stream?scope=global&${bound}`, { signal: acBound.signal, headers: { 'x-forwarded-for': 'stream-test-bound' } });
        const body = rb.status === 400 ? await rb.json() : null;
        acBound.abort();
        assert.strictEqual(rb.status, 400, `${bound} must refuse, not stream an empty archive`);
        assert.deepStrictEqual([body.ok, typeof body.error], [false, 'string'], bound);
    }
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

t('messages/stream: backpressure never duplicates, mixed-format late rows land, empty-seed floor, reconnect resumes late walk', async () => {
    const { db2, insert, bulk, connect, until, refs, texts, inRange } = streamKit(h, 'streamfix2');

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
});

t.run();
