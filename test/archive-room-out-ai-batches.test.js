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
 * said before the press or in its second (both are stamped to the second), or when a summary read its chat copy before the
 * log line came; any other line said while out only moves the position on.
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
const sw = (log) => go('POST', '/logs/mine/room/twitch/9747/log', { jar: owner, form: { log } });
async function said(who, text, ago) {
    const at = sqliteNow(-ago * 60e3);
    await db.run(`INSERT INTO relay_log (platform, external_channel, external_channel_name, username, username_key, message, sent_at, logged_at, via_stream_id)
        VALUES ('twitch', '9747', 'Room 9747', ?, ?, ?, ?, ?, ?)`, [who, who.toLowerCase(), text, at, at, A.stream]);
    await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, source_platform)
        VALUES (?, NULL, ?, ?, 'chat', 0, ?, ?, 'twitch')`, [A.stream, `[Twitch] ${who}`, text, A.id, at]);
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
    const { code } = await require('../server/archive/room-claims').createRoomClaims(h.db).issue({ subjectId: mine.ownerOfKey(key), platform: 'twitch', name: 'BatchOwner' });
    const r = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${++n}`, action: 'relay-log', platform: 'twitch', channel: '9747', channel_name: 'Room 9747', username: 'BatchOwner', message: code, owns_channel: true } });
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

const cursors = async (B) => JSON.stringify(await db.all("SELECT scope, subject_id, \"window\", last_message_id FROM chat_ai_summaries WHERE (scope = 'global' AND subject_id = 0) OR (scope = 'channel' AND subject_id = ?) ORDER BY scope, \"window\"", [B.id]));
const relayLog = (username, message, stream, sentAt = null) => h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
    body: { key: `log:${++n}`, action: 'relay-log', platform: 'twitch', channel: '9747', channel_name: 'Room 9747', username, message, stream_id: stream, ...(sentAt ? { sent_at: sentAt } : {}) } });
const sqlOf = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
let B, copy, quotedIn;

t('a log line that lands after the worker is done (a retry) takes its words out, though the AI read its copy in the press\'s second', async () => {
    let x;
    while ((x = await forgetRoom.step(db, { batch: 1 }))) { /* the room is gone through */ }
    B = { id: h.addUser('retrystreamer', { role: 'streamer' }).id };
    B.stream = h.addStream(B.id, h.addChannel(B.id));
    await h.ctx.sync();
    copy = (who, text, at, pf = 'twitch') => db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, source_platform)
        VALUES (?, NULL, ?, ?, 'chat', 0, ?, ?, ?)`, [B.stream, `[${pf === 'twitch' ? 'Twitch' : 'Kick'}] ${who}`, text, B.id, at, pf]);
    quotedIn = async (re) => re.test(JSON.stringify([
        await db.get("SELECT overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = 'channel' AND subject_id = ?", [B.id]),
        await db.all("SELECT label, detail FROM chat_timeline_events WHERE scope = 'channel' AND subject_id = ?", [B.id])]).toLowerCase());
    // The press was three minutes ago, at its whole second (mine.js setRoom floors it): "in its second" and "after" are exact.
    const pressed = Math.floor(Date.now() / 1000) * 1000 - 3 * 60e3;
    await db.run('UPDATE archive_room_offs SET off_at = ? WHERE on_at IS NULL', [new Date(pressed).toISOString()]);
    // In the press's second, before it, the bridge's copy of Slowpoke's line reached channel B, and the AI summarised it; its
    // log copy is still being retried. Both are stamped to the second, so the log line's sent_at is the press's own.
    await copy('Slowpoke', 'my alarm code is 90210 at the back door', sqlOf(pressed));
    for (let i = 0; i < 3; i++) await copy(`lakefan${i}`, `the weather is nice by the lake ${i}`, sqliteNow(-60e3), 'kick');
    assert.ok(await chatAi._refreshChannel({ channel_id: B.id }), 'channel B summarised');
    const quoted = () => quotedIn(/90210|alarm code/);
    assert.ok(await quoted(), 'channel B quotes the line');
    // A line said while out, with no chat copy, lands too: it only moves the worker on. Channel B's summary of the lake
    // stays, and no summary is asked again.
    const before = await cursors(B);
    const r1 = await relayLog('Chatty', 'still chatting while out', B.stream);
    assert.strictEqual(r1.status, 200, r1.text);
    const kept = await forgetRoom.step(db);
    assert.ok(kept && kept.lines === 0 && kept.done, JSON.stringify(kept));
    assert.ok(await quoted(), 'nothing forgotten for a line said while out');
    assert.strictEqual(await cursors(B), before, 'no summary was reset');
    assert.strictEqual(await forgetRoom.step(db), null, 'nothing owed');
    // Live's retry of the log copy lands now, sent in the press's second.
    const r = await relayLog('Slowpoke', 'my alarm code is 90210 at the back door', B.stream, new Date(pressed).toISOString());
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual((await db.get("SELECT sent_at FROM relay_log WHERE username_key = 'slowpoke'")).sent_at, sqlOf(pressed), 'the same second as the press');
    const late = await forgetRoom.step(db);
    assert.ok(late && late.lines === 1, JSON.stringify(late));
    assert.ok(!(await quoted()), 'channel B no longer quotes it');
    assert.strictEqual(await forgetRoom.step(db), null, 'nothing owed');
    assert.ok(!(await db.getChannelMessagesForAi({ channelUserId: B.id, limit: 50 })).some((m) => /90210/.test(m.message)), 'nor is it read again');
});

t('a line said after the press whose chat copy the AI read before its log line came is forgotten; one whose log line came first is not', async () => {
    // The copy comes first: nothing marks it out yet (the save's check, readOut, finds no log line), so channel B learns it.
    await copy('Latecomer', 'the safe combination is 3319 behind the poster', sqliteNow(-2e3));
    assert.ok(await chatAi._refreshChannel({ channel_id: B.id }), 'channel B summarised again');
    assert.ok(await quotedIn(/3319|safe combination/), 'channel B quotes the copy');
    const r = await relayLog('Latecomer', 'the safe combination is 3319 behind the poster', B.stream, new Date(Date.now() - 2e3).toISOString());
    assert.strictEqual(r.status, 200, r.text);
    const late = await forgetRoom.step(db);
    assert.ok(late && late.lines === 1, JSON.stringify(late));
    assert.ok(!(await quotedIn(/3319|safe combination/)), 'channel B no longer quotes it');
    assert.ok(!(await db.getChannelMessagesForAi({ channelUserId: B.id, limit: 50 })).some((m) => /3319/.test(m.message)), 'nor is it read again');
    // The log line comes first, its copy after: no read ever sees the copy, and the worker only moves on.
    for (let i = 3; i < 6; i++) await copy(`lakefan${i}`, `the weather is nice by the lake ${i}`, sqliteNow(-60e3), 'kick');
    assert.ok(await chatAi._refreshChannel({ channel_id: B.id }), 'channel B made again');
    const r2 = await relayLog('Punctual', 'the gate opens with 5521 at night', B.stream);
    assert.strictEqual(r2.status, 200, r2.text);
    await copy('Punctual', 'the gate opens with 5521 at night', sqliteNow(2e3));
    const before = await cursors(B);
    const kept = await forgetRoom.step(db);
    assert.ok(kept && kept.lines === 0, JSON.stringify(kept));
    assert.strictEqual(await cursors(B), before, 'no summary was reset');
    assert.strictEqual(await forgetRoom.step(db), null, 'nothing owed');
    assert.ok(!(await db.getChannelMessagesForAi({ channelUserId: B.id, limit: 50 })).some((m) => /5521/.test(m.message)), 'the copy is not read');
});

// A relayed name's notes (chat-ai.js _refreshRelayUser) read its chat copies, and a copy is left out only once its log line
// is in. In a quiet channel the channel and Global runs may not come round before the log line does, but the notes can: the
// worker's check of what was read (SUMMARISED_COPY) took in only the Global and channel cursors, so a late line only the
// notes had read moved the worker on and its words stayed in the notes, which the notes routes serve.
const notesOf = async (name) => {
    const ru = await db.get("SELECT id FROM relay_users WHERE platform = 'twitch' AND username = ?", [name]);
    const s = ru && await db.get("SELECT overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope = 'relay' AND subject_id = ?", [ru.id]);
    return JSON.stringify(s || null).toLowerCase();
};
const relayUser = (name) => db.get("SELECT id, platform, username, display_name, message_count FROM relay_users WHERE platform = 'twitch' AND username = ?", [name]);

t('a line said after the press that only the name\'s notes read, before its log line came, leaves the notes', async () => {
    await db.recordRelayUser('twitch', 'Murmur');
    await db.run("UPDATE relay_users SET message_count = 10 WHERE platform = 'twitch' AND username = 'murmur'");
    await copy('Murmur', 'my bike lock code is 6604 by the shed', sqliteNow(-2e3));
    assert.ok(await chatAi._refreshRelayUser(await relayUser('murmur')), 'the notes were made');
    assert.ok(/6604|bike lock/.test(await notesOf('murmur')), 'the notes quote the copy');
    // Neither Global nor channel B has read that far: only the notes did.
    const id = Number((await db.get("SELECT MAX(id) AS id FROM chat_messages WHERE message LIKE '%6604%'")).id);
    const far = await db.get("SELECT COALESCE(MAX(last_message_id), 0) AS m FROM chat_ai_summaries WHERE (scope = 'global' AND subject_id = 0) OR (scope = 'channel' AND subject_id = ?)", [B.id]);
    assert.ok(Number(far.m) < id, 'no Global or channel summary read the copy');
    const r = await relayLog('Murmur', 'my bike lock code is 6604 by the shed', B.stream, new Date(Date.now() - 2e3).toISOString());
    assert.strictEqual(r.status, 200, r.text);
    const late = await forgetRoom.step(db);
    assert.ok(late && late.lines === 1, JSON.stringify(late));
    assert.ok(!/6604|bike lock/.test(await notesOf('murmur')), `the notes: ${await notesOf('murmur')}`);
    assert.strictEqual(await forgetRoom.step(db), null, 'nothing owed');
    // Made again, they read nothing of it.
    await chatAi._refreshRelayUser(await relayUser('murmur'));
    assert.ok(!/6604|bike lock/.test(await notesOf('murmur')), 'nor is it read again');
});

t('notes that read a copy whose log line of the channel out comes while the AI answers are not saved', async () => {
    await db.recordRelayUser('twitch', 'Hush');
    await db.run("UPDATE relay_users SET message_count = 10 WHERE platform = 'twitch' AND username = 'hush'");
    await copy('Hush', 'the storage unit code is 7730 on floor two', sqliteNow(-2e3));
    const structured = aiClient.structured;
    let asked = false;
    aiClient.structured = async () => {
        asked = true;
        const r = await relayLog('Hush', 'the storage unit code is 7730 on floor two', B.stream, new Date(Date.now() - 2e3).toISOString());
        assert.strictEqual(r.status, 200, r.text);
        return null;   // the fallback copies the lines it read
    };
    let wrote;
    try { wrote = await chatAi._refreshRelayUser(await relayUser('hush')); } finally { aiClient.structured = structured; }
    assert.ok(asked, 'the notes job read the copy and asked');
    assert.strictEqual(wrote, false, 'nothing written');
    assert.ok(!/7730|storage unit/.test(await notesOf('hush')), `the notes: ${await notesOf('hush')}`);
    while (await forgetRoom.step(db)) { /* the late line is gone through */ }
    assert.ok(!/7730|storage unit/.test(await notesOf('hush')), 'still not there');
});

// Two lines said after the press whose chat copies channel B and Global read before their log lines came. The log lines land
// and the worker goes through them a batch apart (the 100th line of a batch in production). The first batch forgets its line
// and empties the channel's cursor and Global's: the second batch's check of what was read (the cursors) then saw nothing,
// moved on, and the second line's moments stayed for good, served by the channel's and Global's timelines. What was read is
// now also what the summaries still keep: a moment that names the copy or quotes its words.
t('two late lines read before their log lines, gone through a batch apart: the second leaves the timelines too', async () => {
    const lines = [['Dusk', 'the van key is under mat 4127 by the porch'], ['Dawn', 'my wifi password is 5580 orchard lane']];
    const globalCopy = (who, text, at) => db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, channel_user_id, timestamp, source_platform)
        VALUES (?, NULL, ?, ?, 'chat', 1, NULL, ?, 'twitch')`, [B.stream, `[Twitch] ${who}`, text, at]);
    const at = [sqliteNow(-4e3), sqliteNow(-3e3)];
    for (let i = 0; i < 2; i++) { await copy(lines[i][0], lines[i][1], at[i]); await globalCopy(lines[i][0], lines[i][1], at[i]); }
    assert.ok(await chatAi._refreshChannel({ channel_id: B.id }), 'channel B summarised');
    const gIds = (await db.all("SELECT id FROM chat_messages WHERE is_global = 1 AND username IN ('[Twitch] Dusk', '[Twitch] Dawn') ORDER BY id")).map((r) => Number(r.id));
    // Channel B's moments and Global's (chat-ai.js _saveSummary adds them), the Global ones naming their source line.
    await db.addChatTimelineEvents('channel', B.id, lines.map(([who, text], i) => ({ ts: at[i], label: `${who}: ${text}`, detail: 'shared a secret' })));
    await db.addChatTimelineEvents('global', 0, lines.map(([who], i) => ({ ts: at[i], label: `${who} shared something`, detail: 'a moment', message_id: gIds[i] })));
    const g = await db.getChatAiSummary('global', 0, 'global');
    await db.upsertChatAiSummary({ ...(g || {}), scope: 'global', subject_id: 0, window: 'global', last_message_id: Number((await db.get('SELECT MAX(id) AS m FROM chat_messages')).m) });
    const globalEvents = async () => (await db.all("SELECT message_id FROM chat_timeline_events WHERE scope = 'global' AND subject_id = 0 AND message_id = ANY(?)", [gIds])).map((r) => Number(r.message_id));
    assert.ok(await quotedIn(/5580|wifi password/) && await quotedIn(/4127|van key/), 'channel B quotes both');
    assert.strictEqual((await globalEvents()).length, 2, 'Global has a moment of each');
    for (let i = 0; i < 2; i++) {
        const r = await relayLog(lines[i][0], lines[i][1], B.stream, new Date(Date.parse(at[i].replace(' ', 'T') + 'Z')).toISOString());
        assert.strictEqual(r.status, 200, r.text);
    }
    const first = await forgetRoom.step(db, { batch: 1 });
    assert.ok(first && first.lines === 1, JSON.stringify(first));
    assert.ok(!(await quotedIn(/4127|van key/)), 'the first line is gone');
    const second = await forgetRoom.step(db, { batch: 1 });
    assert.ok(second && second.lines === 1, `the second batch forgets its line: ${JSON.stringify(second)}`);
    while (await forgetRoom.step(db, { batch: 1 })) { /* the rest */ }
    assert.ok(!(await quotedIn(/5580|wifi password/)), 'channel B no longer quotes the second line');
    assert.deepStrictEqual(await globalEvents(), [], 'nor does Global keep a moment of either');
    assert.ok(!(await db.getChannelMessagesForAi({ channelUserId: B.id, limit: 50 })).some((m) => /5580|4127/.test(m.message)), 'nor is either read again');
});

t.run(() => h && h.close());
