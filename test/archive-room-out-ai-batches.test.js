'use strict';
/**
 * A channel taken out of the public log is forgotten a batch at a time (server/ai/forget-room.js). Each batch takes only
 * its own lines' words out of a Live channel summary, then empties the summary. A channel run hands the AI the summary's
 * last moments (timeline_json, as recent_labels), and until a later batch reaches a line its moment still quotes it. A run
 * begun between two batches was shown that moment and wrote it back after the next batch had passed the line: the save's
 * check (chat-ai.js _saveSummary) saw last_message_id stay 0 and updated_at unmoved. The worker now empties the moments
 * with the rest, so such a run is shown nothing of the room.
 *
 * The log copy of a line and the bridge's chat copy come in any order, each retried by Live for minutes. A copy the AI read
 * before the press whose log line lands after the worker went through the room kept its words in the summary for good: the
 * row was done and never taken again. It is taken again now for a log line that landed since, and forgets it when it was
 * said before the press; a line said while out only moves the position on.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('archive-room-out-ai-batches');
const SITE = 'https://openvibe.chat';
let h, db, chatAi, aiClient, forgetRoom, owner, alice, A, n = 0;

const go = async (method, p, { form = null, jar = null } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' ? { origin: SITE, 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', text: await r.text() };
};
const sw = (log) => go('POST', '/logs/mine/room/rs/9747/log', { jar: owner, form: { log } });
async function said(who, text, ago) {
    const at = sqliteNow(-ago * 60e3);
    await db.run(`INSERT INTO relay_log (platform, external_channel, external_channel_name, username, username_key, message, sent_at, logged_at, via_stream_id)
        VALUES ('rs', '9747', 'Room 9747', ?, ?, ?, ?, ?, ?)`, [who, who.toLowerCase(), text, at, at, A.stream]);
    await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, source_platform)
        VALUES (?, NULL, ?, ?, 'chat', 0, ?, ?, 'rs')`, [A.stream, `[RS] ${who}`, text, A.id, at]);
}
const chat = (text, ago) => db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id)
    VALUES (?, ?, 'batchalice', ?, 'chat', 0, ?, ?, ?)`, [A.stream, alice.id, text, A.id, sqliteNow(-ago * 60e3), alice.subject_id]);
const summary = () => db.get("SELECT overview, memory_json, timeline_json, last_message_id FROM chat_ai_summaries WHERE scope = 'channel' AND subject_id = ?", [A.id]);
const text = async () => JSON.stringify([await summary(), await db.all("SELECT label, detail FROM chat_timeline_events WHERE scope = 'channel' AND subject_id = ?", [A.id])]).toLowerCase();

t('boot: room 9747 (proven) is relayed into Live channel A; its moments quote two of its lines', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    forgetRoom = require('../server/ai/forget-room');
    const mine = require('../server/archive/mine'), key = mine.newKey();
    const { code } = await require('../server/archive/room-claims').createRoomClaims(h.db).issue({ subjectId: mine.ownerOfKey(key), platform: 'rs', name: 'BatchOwner' });
    const r = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${++n}`, action: 'relay-log', platform: 'rs', channel: '9747', channel_name: 'Room 9747', username: 'BatchOwner', message: code, owns_channel: true } });
    assert.strictEqual(r.status, 200, r.text);
    owner = `ov_logs_key=${key}`;
    await db.run('UPDATE relay_log SET sent_at = ?, logged_at = ?', [sqliteNow(-30 * 60e3), sqliteNow(-30 * 60e3)]);
    alice = h.addUser('batchalice', { subject: `usr_${'B'.repeat(26)}` });
    const sa = h.addUser('batchstreamer', { role: 'streamer' });
    A = { id: sa.id, stream: h.addStream(sa.id, h.addChannel(sa.id)) };
    await h.ctx.sync();
    await said('Viewer', 'my locker code is 4471 at the north gym', 25);
    await said('Walker', 'the side door keypad is 8812 after nine', 22);
    await chat('tomatoes are ripe in the garden today', 15);
    assert.ok(await chatAi._refreshChannel({ channel_id: A.id }), 'channel A summarised');
    const moments = [
        { ts: sqliteNow(-24 * 60e3), label: 'Viewer: my locker code is 4471', detail: 'shared a code' },
        { ts: sqliteNow(-21 * 60e3), label: 'Walker: the side door keypad is 8812', detail: 'shared a keypad' },
    ];
    await db.addChatTimelineEvents('channel', A.id, moments);
    await db.run("UPDATE chat_ai_summaries SET timeline_json = ? WHERE scope = 'channel' AND subject_id = ?", [JSON.stringify(moments), A.id]);
    assert.match((await sw('off')).loc, /done=off/);
    await chat('the bus to the coast leaves at noon', 5);
});

t('a run begun between two batches, saved after the second: no moment of the room comes back', async () => {
    // The first batch: Viewer's line. Channel A is emptied; Walker's line is not reached yet (its event still quotes it).
    const first = await forgetRoom.step(db, { batch: 1 });
    assert.ok(first && first.lines === 1 && !first.done, 'one batch, more to go');
    assert.ok(/8812/.test(await text()), 'the later batch\'s line is still quoted');
    const structured = aiClient.structured;
    let input = null, second = null;
    aiClient.structured = async (workflow, payload) => {
        input = payload;
        second = await forgetRoom.step(db, { batch: 1 });   // the next batch lands while the AI answers
        return { recent_overview: 'People talk about gardens and buses.', memory: (payload.recent_labels || []).join('. '),
            timeline: (payload.recent_labels || []).map((label) => ({ label, detail: 'again', ts: sqliteNow(-60e3) })) };
    };
    try { await chatAi._refreshChannel({ channel_id: A.id }); } finally { aiClient.structured = structured; }
    assert.ok(input, 'the AI was asked');
    assert.ok(second && second.lines === 1, 'the worker reached Walker\'s line meanwhile');
    const s = await text();
    assert.ok(!/8812|keypad|4471|locker/.test(s), `channel A: ${s}`);
    assert.ok(!(input.recent_labels || []).some((l) => /8812|4471/.test(l)), `the AI was shown: ${JSON.stringify(input.recent_labels)}`);
    // The next run makes it again from what is still readable.
    assert.ok(await chatAi._refreshChannel({ channel_id: A.id }), 'made again');
    const again = await text();
    assert.ok(/bus|tomatoes/.test(again) && !/8812|keypad|4471|locker/.test(again), `channel A made again: ${again}`);
});

t('a log line that lands after the worker is done (a retry) takes its words out, though the AI read its copy before the press', async () => {
    let x;
    while ((x = await forgetRoom.step(db, { batch: 1 }))) { /* the room is gone through */ }
    const B = { id: h.addUser('retrystreamer', { role: 'streamer' }).id };
    B.stream = h.addStream(B.id, h.addChannel(B.id));
    await h.ctx.sync();
    const copy = (who, text, ago, pf = 'rs') => db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, source_platform)
        VALUES (?, NULL, ?, ?, 'chat', 0, ?, ?, ?)`, [B.stream, `[${pf === 'rs' ? 'RS' : 'Kick'}] ${who}`, text, B.id, sqliteNow(-ago * 60e3), pf]);
    // Before the press (now some minutes ago in the room's row), the bridge's copy of Slowpoke's line reached channel B,
    // and the AI summarised it; its log copy is still being retried.
    const off = await db.get("SELECT off_at FROM archive_room_offs WHERE on_at IS NULL");
    const said = new Date(Date.parse(off.off_at) - 60e3);
    await copy('Slowpoke', 'my alarm code is 90210 at the back door', (Date.now() - said.getTime()) / 60e3);
    for (let i = 0; i < 3; i++) await copy(`lakefan${i}`, `the weather is nice by the lake ${i}`, 1, 'kick');
    assert.ok(await chatAi._refreshChannel({ channel_id: B.id }), 'channel B summarised');
    const quoted = async () => /90210|alarm code/.test(JSON.stringify([
        await db.get("SELECT overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = 'channel' AND subject_id = ?", [B.id]),
        await db.all("SELECT label, detail FROM chat_timeline_events WHERE scope = 'channel' AND subject_id = ?", [B.id])]).toLowerCase());
    assert.ok(await quoted(), 'channel B quotes the line');
    // A line said while out lands too: it only moves the worker on, and channel B's summary of the lake stays.
    const r1 = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${++n}`, action: 'relay-log', platform: 'rs', channel: '9747', channel_name: 'Room 9747', username: 'Chatty', message: 'still chatting while out', stream_id: B.stream } });
    assert.strictEqual(r1.status, 200, r1.text);
    const kept = await forgetRoom.step(db);
    assert.ok(kept && kept.lines === 0 && kept.done, JSON.stringify(kept));
    assert.ok(await quoted(), 'nothing forgotten for a line said while out');
    assert.strictEqual(await forgetRoom.step(db), null, 'nothing owed');
    // Live's retry of the log copy lands now.
    const r = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${++n}`, action: 'relay-log', platform: 'rs', channel: '9747', channel_name: 'Room 9747', username: 'Slowpoke',
            message: 'my alarm code is 90210 at the back door', sent_at: said.toISOString(), stream_id: B.stream } });
    assert.strictEqual(r.status, 200, r.text);
    const late = await forgetRoom.step(db);
    assert.ok(late && late.lines === 1, JSON.stringify(late));
    assert.ok(!(await quoted()), 'channel B no longer quotes it');
    assert.strictEqual(await forgetRoom.step(db), null, 'nothing owed');
    assert.ok(!(await db.getChannelMessagesForAi({ channelUserId: B.id, limit: 50 })).some((m) => /90210/.test(m.message)), 'nor is it read again');
});

t.run(() => h && h.close());
