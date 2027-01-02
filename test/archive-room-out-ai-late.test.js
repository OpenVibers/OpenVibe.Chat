'use strict';
/**
 * A channel taken out of the public log (server/ai/forget-room.js): a Live channel summary begun after the press reads no
 * line of the channel, but it is handed the summary's prior memory and recent moments, which still quote the channel's
 * lines until the worker reaches them. When the worker's batch empties that summary while the AI is answering, the write
 * that comes back after it must not put the words back (chat-ai.js _saveSummary): the answer echoes the prior memory (the
 * model keeps standing facts, the extractive fallback copies it word for word) and the moments it was shown.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('archive-room-out-ai-late');
const SITE = 'https://openvibe.chat';
let h, db, chatAi, aiClient, forgetRoom, owner, alice, A, n = 0;

const go = async (method, p, { form = null, jar = null } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' ? { origin: SITE, 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', text: await r.text() };
};
const sw = (log) => go('POST', '/logs/mine/room/kick/9747/log', { jar: owner, form: { log } });
async function said(room, who, text, { live = null, ago = 20 } = {}) {
    const at = sqliteNow(-ago * 60e3);
    await db.run(`INSERT INTO relay_log (platform, external_channel, external_channel_name, username, username_key, message, sent_at, logged_at, via_stream_id)
        VALUES ('kick', ?, ?, ?, ?, ?, ?, ?, ?)`, [room, `Room ${room}`, who, who.toLowerCase(), text, at, at, live ? live.stream : null]);
    await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, source_platform)
        VALUES (?, NULL, ?, ?, 'chat', 0, ?, ?, 'kick')`, [live.stream, `[Kick] ${who}`, text, live.id, at]);
}
const chat = (text, ago) => db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, subject_id)
    VALUES (?, ?, 'latealice', ?, 'chat', 0, ?, ?, ?)`, [A.stream, alice.id, text, A.id, sqliteNow(-ago * 60e3), alice.subject_id]);
const summary = () => db.get("SELECT overview, memory_json, timeline_json, last_message_id FROM chat_ai_summaries WHERE scope = 'channel' AND subject_id = ?", [A.id]);
const text = async () => JSON.stringify([await summary(), await db.all("SELECT label, detail FROM chat_timeline_events WHERE scope = 'channel' AND subject_id = ?", [A.id])]).toLowerCase();

t('boot: room 9747 (proven) is relayed into Live channel A, whose summary quotes its line', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    forgetRoom = require('../server/ai/forget-room');
    const mine = require('../server/archive/mine'), key = mine.newKey();
    const { code } = await require('../server/archive/room-claims').createRoomClaims(h.db).issue({ subjectId: mine.ownerOfKey(key), platform: 'kick', name: 'DeskOwner' });
    const r = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${++n}`, action: 'relay-log', platform: 'kick', channel: '9747', channel_name: 'Room 9747', username: 'DeskOwner', message: code, owns_channel: true } });
    assert.strictEqual(r.status, 200, r.text);
    owner = `ov_logs_key=${key}`;
    await db.run('UPDATE relay_log SET sent_at = ?, logged_at = ?', [sqliteNow(-30 * 60e3), sqliteNow(-30 * 60e3)]);
    alice = h.addUser('latealice', { subject: `usr_${'L'.repeat(26)}` });
    const sa = h.addUser('latestreamer', { role: 'streamer' });
    A = { id: sa.id, stream: h.addStream(sa.id, h.addChannel(sa.id)) };
    await h.ctx.sync();
    await said('9747', 'Viewer', 'my locker code is 4471 at the north gym', { live: A, ago: 20 });
    await chat('tomatoes are ripe in the garden today', 15);
    assert.ok(await chatAi._refreshChannel({ channel_id: A.id }), 'channel A summarised');
    await db.addChatTimelineEvents('channel', A.id, [{ ts: sqliteNow(-10 * 60e3), label: 'Viewer: my locker code is 4471', detail: 'shared a code' }]);
    await db.run("UPDATE chat_ai_summaries SET timeline_json = ? WHERE scope = 'channel' AND subject_id = ?",
        [JSON.stringify([{ ts: sqliteNow(-10 * 60e3), label: 'Viewer: my locker code is 4471', detail: 'shared a code' }]), A.id]);
    assert.ok(/4471/.test((await summary()).memory_json), 'the memory quotes the line');
    assert.match((await sw('off')).loc, /done=off/);
    await chat('the bus to the coast leaves at noon', 5);
});

t("a summary begun after the press, saved after the worker's batch: nothing of the room comes back", async () => {
    const structured = aiClient.structured;
    let input = null, batch = null;
    aiClient.structured = async (workflow, payload) => {
        input = payload;
        batch = await forgetRoom.step(db);   // the worker's batch lands while the AI answers
        // The model keeps the standing facts it was given and a moment it was shown.
        return { recent_overview: 'People talk about gardens and buses.', memory: payload.prior_memory,
            timeline: (payload.recent_labels || []).map((label) => ({ label, detail: 'again', ts: sqliteNow(-60e3) })) };
    };
    try { await chatAi._refreshChannel({ channel_id: A.id }); } finally { aiClient.structured = structured; }
    assert.ok(/4471/.test(input.prior_memory), 'the AI was handed the old memory');
    assert.ok(batch && batch.done, 'the worker went through the room meanwhile');
    const s = await text();
    assert.ok(!/4471|locker/.test(s), `channel A: ${s}`);
    // The next run makes it again from what is still readable.
    assert.ok(await chatAi._refreshChannel({ channel_id: A.id }), 'made again');
    const again = await text();
    assert.ok(/bus|tomatoes/.test(again) && !/4471|locker/.test(again), `channel A made again: ${again}`);
});

t('the same with the AI off: the fallback copies the prior memory word for word', async () => {
    await db.run('DELETE FROM archive_room_offs');
    await db.run("UPDATE chat_ai_summaries SET memory_json = 'Latest: my locker code is 4471 at the north gym', last_message_id = 1 WHERE scope = 'channel' AND subject_id = ?", [A.id]);
    assert.match((await sw('off')).loc, /done=off/);
    await chat('the ferry was late again this morning', 2);
    const structured = aiClient.structured;
    aiClient.structured = async () => { await forgetRoom.step(db); return null; };
    try { await chatAi._refreshChannel({ channel_id: A.id }); } finally { aiClient.structured = structured; }
    const s = await text();
    assert.ok(!/4471|locker/.test(s), `channel A: ${s}`);
});

t.run(() => h && h.close());
