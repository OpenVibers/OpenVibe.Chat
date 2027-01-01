'use strict';
/**
 * A person's AI notes (chat_ai_summaries, scopes user, relay and anon) when a streamer takes their own OpenVibe.Live channel
 * out of the public log (/logs/mine, no code): what the AI learned there is no longer read anywhere, for everybody, the
 * person, the owner and staff too, at once; a job that began before the press writes nothing after it; the notes are
 * made again from the lines that are left (server/ai/out-channel-notes.js). Global's memory never read a channel's line.
 *
 * Every place that reads chat_ai_summaries or memory_json, and what it gives:
 *   reader                                               before      out           a late job       made again   back in
 *   the name card           GET /api/chat/ai/user/:id     both        nothing       writes nothing   birch only   both
 *   the channel timeline    GET /api/chat/ai/timeline/:u  both        nothing       writes nothing   birch only   both
 *   the anon card           GET /api/chat/ai/anon/:id     both        nothing       writes nothing   birch only   both
 *   the relay card          GET /api/chat/ai/relay/:p/:n  both        nothing       writes nothing   birch only   both
 *     (/logs/mine's "Your AI notes" reads the same getter, chat-ai.js getRelayUserInsight)
 *   the jobs' own prior     chat-ai.js _refreshUser, _refreshRelayUser, _refreshAnon: a note made before the press is
 *                           none, so no run merges it in again
 *   Global's insight        GET /api/chat/ai/global       Global's own lines only, at every step (it reads no channel)
 *   a channel's summary     test/archive-own-channel-ai.test.js; a room's summary: rooms are never a Live channel
 *   the person's own data export (chat/account-data.js) keeps what is stored until forgetOut() deletes it.
 * Another person's notes do not change. Nothing is deleted from the log.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-own-channel-notes');
const SITE = 'https://openvibe.chat';
let h, db, chatAi, outNotes, owner, other, viewer, staff, bystander, chA, streamA, streamB, hold = null;
const hoursAgo = (n) => new Date(Date.now() - n * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
const line = async ({ stream = null, channel = null, user = null, anon = null, relay = null, text, global = 0 }) => Number((await db.get(`INSERT INTO chat_messages
    (stream_id, channel_user_id, user_id, subject_id, anon_id, username, source_platform, message, message_type, is_global, is_deleted, is_filtered, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'chat', ?, 0, 0, ?) RETURNING id`, [stream, channel, user ? user.id : null, user ? user.subject_id : null, anon,
    user ? user.username : anon || `[Kick] ${relay}`, relay ? 'kick' : null, text, global, hoursAgo(3)])).id);
const sw = (log) => fetch(`${h.base}/logs/mine/room/openvibe/${chA}/log`, { method: 'POST', redirect: 'manual', body: `log=${log}`,
    headers: { origin: SITE, cookie: `ov_token=${owner.token}`, 'content-type': 'application/x-www-form-urlencoded' } });
const words = (x) => [...new Set(JSON.stringify(x || '').match(/\b(maple|birch|cedar) \w+/g) || [])].sort().join(', ');
const api = async (p, who) => { const r = await h.http('GET', p, { token: who ? who.token : undefined }); assert.strictEqual(r.status, 200, `${p}: ${r.text}`); return r.body; };
// Each reader and the words its person said: maple in the channel that goes out, birch in the other one.
const READERS = [
    ['the name card', (who) => api(`/api/chat/ai/user/${viewer.id}`, who), ['birch bark', 'maple syrup']],
    ['the channel timeline', (who) => api(`/api/chat/ai/timeline/${viewer.username}`, who), ['birch bark', 'maple syrup']],
    ['the anon card', (who) => api('/api/chat/ai/anon/anon7', who), ['birch cone', 'maple cone']],
    ['the relay card', (who) => api('/api/chat/ai/relay/kick/loudfan', who), ['birch twig', 'maple twig']],
];
const everyone = () => [[null, 'signed out'], [viewer, 'the person'], [owner, "the channel's owner"], [staff, 'staff']];
// which: 'both', 'none' or 'birch'.
const expect = async (step, which) => {
    for (const [name, at, all] of READERS) {
        const want = which === 'none' ? '' : all.filter((w) => which === 'both' || w.startsWith('birch')).join(', ');
        for (const [who, as] of everyone()) assert.strictEqual(words(await at(who)), want, `${step}: ${name}, ${as}`);
    }
    assert.strictEqual(words((await api('/api/chat/ai/global')).insight), 'cedar plank', `${step}: Global's insight, its own lines only`);
};
const jobs = async () => [await chatAi._refreshUser(viewer.id), await chatAi._refreshRelayUser(await db.getRelayUser('kick', 'loudfan')),
    await chatAi._refreshAnon('anon7')];
const kept = async () => JSON.stringify(await db.all("SELECT scope, subject_id, overview, memory_json, timeline_json FROM chat_ai_summaries WHERE scope IN ('user', 'relay', 'anon') ORDER BY scope, subject_id"));
let bystanderNote;

t('boot: a viewer, an anon and a relayed name talk in two Live channels; the AI keeps notes of each', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1', CHAT_AI_ENABLED: '1', CHAT_AI_TICK_MS: '3600000' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    outNotes = require('../server/ai/out-channel-notes');
    owner = h.addUser('notesowner', { subject: `usr_${'A'.repeat(26)}` });
    other = h.addUser('notesother', { subject: `usr_${'B'.repeat(26)}` });
    viewer = h.addUser('notesviewer', { subject: `usr_${'C'.repeat(26)}` });
    staff = h.addUser('notesstaff', { role: 'admin', subject: `usr_${'D'.repeat(26)}` });
    bystander = h.addUser('notesbystander', { subject: `usr_${'E'.repeat(26)}` });
    for (const u of [owner, other, viewer, bystander]) h.consent.allowed.add(u.subject_id);
    chA = h.addChannel(owner.id); const chB = h.addChannel(other.id);
    streamA = h.addStream(owner.id, chA); streamB = h.addStream(other.id, chB);
    await h.ctx.sync();
    // The model says back the words it was shown and the notes it began from: what a note holds is what it read.
    require('../server/ai/client')._setClient({ runs: { create: async (workflow, input) => {
        if (hold) { hold.in(); await hold.open; }
        const w = [words(input.messages), words(input.prior_memory)].filter(Boolean).join(', ');
        return { run: { status: 'succeeded', output: { overview_24h: `Talked of ${w}`, overview_alltime: `Talked of ${w}`, recent_overview: `The chat: ${w}`,
            memory: `Knows ${w}`, timeline: [{ label: `Moment: ${w}`, detail: '', mins_ago: 1 }] } } };
    } } });
    await line({ stream: streamA, channel: owner.id, user: viewer, text: 'maple syrup' });
    await line({ stream: streamB, channel: other.id, user: viewer, text: 'birch bark' });
    await line({ stream: streamA, channel: owner.id, anon: 'anon7', text: 'maple cone' });
    await line({ stream: streamB, channel: other.id, anon: 'anon7', text: 'birch cone' });
    await line({ stream: streamA, channel: owner.id, relay: 'LoudFan', text: 'maple twig' });
    await line({ stream: streamB, channel: other.id, relay: 'LoudFan', text: 'birch twig' });
    await line({ stream: streamB, channel: other.id, user: bystander, text: 'birch only' });
    await line({ user: bystander, text: 'cedar plank', global: 1 });
    for (let i = 0; i < 9; i++) await db.recordRelayUser('kick', 'LoudFan');
    assert.deepStrictEqual(await jobs(), [true, true, true]);
    assert.strictEqual(await chatAi._refreshUser(bystander.id), true);
    assert.strictEqual(await chatAi._refreshGlobal(), true);
    await db.run('UPDATE chat_ai_summaries SET updated_at = ?', [hoursAgo(2)]);   // made two hours ago, after the lines
    bystanderNote = JSON.stringify(await db.getChatAiSummary('user', bystander.id, 'rolling'));
    await expect('before', 'both');
});

t('out, with every job in flight: nothing of the channel is read anywhere, for anybody; the late jobs write nothing', async () => {
    await line({ user: bystander, text: 'cedar plank', global: 1 });   // Global has a new line, so its job runs too
    let arrived;
    const all = new Promise((r) => { arrived = r; });
    let n = 0;
    hold = { in: () => { if (++n === 4) arrived(); } };
    hold.open = new Promise((r) => { hold.go = r; });
    // Each job has read its note and its lines and waits on the AI: the owner presses now.
    const relayed = await db.getRelayUser('kick', 'loudfan');
    const running = Promise.all([chatAi._refreshUser(viewer.id), chatAi._refreshRelayUser(relayed), chatAi._refreshAnon('anon7'), chatAi._refreshGlobal()]);
    await all;
    const pressed = await sw('off');
    assert.match(pressed.headers.get('location') || '', /done=off/);
    // The press's second is in the past by the time the jobs write: without the check they would land after it.
    await db.run(`UPDATE archive_room_offs SET off_at = to_char(ov_ts(off_at) - interval '10 seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
    const stillStored = await kept();
    assert.ok(/maple/.test(stillStored), 'the notes are still stored: the press marks, it does not work through every writer');
    hold.go(); hold = null;
    const [user, relay, anon, global] = await running;
    assert.deepStrictEqual([user, relay, anon], [false, false, false], 'a late job writes nothing');
    assert.strictEqual(global, true, "Global's job writes: it read no line of the channel");
    assert.strictEqual(await kept(), stillStored, 'nothing was written over the notes');
    await expect('out', 'none');
    const page = await fetch(`${h.base}/logs/mine/room/openvibe/${chA}`, { headers: { cookie: `ov_token=${owner.token}` } });
    assert.ok((await page.text()).includes('The AI reads them no more, and the AI forgets what it read there.'), 'the page says so');
    assert.strictEqual(JSON.stringify(await db.getChatAiSummary('user', bystander.id, 'rolling')), bystanderNote, "another person's note does not change");
});

t('out: a card read while the background forgets the note shows nothing of the channel', async () => {
    const get = db.get, stored = db.getChatAiSummary; let between = null;
    // The first time the read has the note in hand, another worker forgets it (forgetOut) before the read goes on.
    const then = (ask) => async (...args) => {
        const row = await ask(...args);
        if (!between && row && row.scope === 'user') {
            between = await db.all("SELECT * FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ?", [viewer.id]);
            await db.run("DELETE FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ?", [viewer.id]);
        }
        return row;
    };
    db.get = then(get); db.getChatAiSummary = then(stored);
    try { assert.strictEqual(await chatAi.getUserInsight(viewer.id, { viewerId: viewer.id }), null, 'before, during or after: none'); } finally { db.get = get; db.getChatAiSummary = stored; }
    assert.ok(Array.isArray(between) && between.length === 1, 'the note went away during the read');
    const cols = Object.keys(between[0]);
    await db.run(`INSERT INTO chat_ai_summaries (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => (between[0][c] && typeof between[0][c] === 'object' && !(between[0][c] instanceof Date) ? JSON.stringify(between[0][c]) : between[0][c])));
});

t('made again: a job starts from the lines that are left, not the old note; forgetOut() deletes the rest a page at a time', async () => {
    assert.strictEqual(await chatAi._refreshUser(viewer.id), true, 'the old note is none to the job: it writes over it');
    assert.strictEqual(words(await READERS[0][1](viewer)), 'birch bark');
    // The first delete fails once (a time-out; a deadlock is tried again by the database layer itself): that note is asked for again, the others do not wait for it.
    const run = db.run; let broke = 0;
    db.run = async (sql, args) => { if (!broke && /^DELETE FROM chat_ai_summaries/.test(sql)) { broke++; throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }); } return run(sql, args); };
    try { assert.strictEqual(await outNotes.forgetOut({ page: 2 }), 0, 'the delete failed'); } finally { db.run = run; }
    assert.strictEqual(broke, 1);
    assert.strictEqual(await outNotes.forgetOut({ page: 2 }), 1, 'the next page goes on');
    assert.strictEqual(await outNotes.forgetOut({ page: 2 }), 1, 'and the walk comes back for the one that failed: the bystander kept, the relayed name owed');
    assert.strictEqual(await outNotes.forgetOut({ page: 2 }), 0);
    assert.strictEqual(await outNotes.forgetOut({ page: 2 }), 0, 'walked through: nothing owed');
    assert.ok(!/maple/.test(await kept()), 'no stored note holds the channel any more');
    assert.deepStrictEqual((await jobs()).slice(1), [true, true], 'made again in the background');
    await expect('made again', 'birch');
    assert.strictEqual(JSON.stringify(await db.getChatAiSummary('user', bystander.id, 'rolling')), bystanderNote, "another person's note does not change");
    assert.strictEqual(Number((await db.get("SELECT COUNT(*) AS n FROM chat_messages WHERE message LIKE 'maple%'")).n), 3, 'the lines stay');
});

t('back in: the AI reads the channel again; nothing is hidden', async () => {
    assert.strictEqual((await sw('on')).status, 303);
    assert.deepStrictEqual(await jobs(), [true, true, true]);
    await expect('back in', 'both');
    assert.strictEqual(await outNotes.forgetOut(), 0);
});

t.run(() => h && h.close());
