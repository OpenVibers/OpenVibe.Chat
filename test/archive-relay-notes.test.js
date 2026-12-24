'use strict';
/**
 * A relayed name's AI notes (chat_ai_summaries, scope 'relay') leave with its lines: when the proven owner takes lines out
 * at /logs/mine, or a person decides a removal request for one of its lines, the notes are gone from the insight answer
 * (GET /api/chat/ai/relay/:platform/:username, which Live caches for a minute) at once, and the notes job never makes them
 * again from lines said before the removal: not on its next pass, not from a read it started before the removal.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-relay-notes');
const SITE = 'https://openvibe.chat';
const minutesAgo = (n) => new Date(Date.now() - n * 60e3).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
let h, db, chatAi, cookie, refs = [];

const go = async (method, p, { form = null, jar = null } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' ? { origin: SITE } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', setCookie: r.headers.get('set-cookie') || '', text: await r.text() };
};
const relayLog = (username, message, platform = 'rs', at = new Date(Date.now() - 3600e3).toISOString()) => h.http('POST', '/internal/chat/moderation', {
    token: h.serviceToken(['chat.moderation.write']),
    body: { key: `log:${Math.random()}`, action: 'relay-log', platform, channel: '9747', channel_name: 'Desk Stream', username, message, sent_at: at } });
// The stream chat copy of a relayed line: what the notes job reads.
const chatLine = (label, name, platform, message, timestamp) => db.run(
    "INSERT INTO chat_messages (stream_id, username, message, message_type, is_global, source_platform, timestamp) VALUES (1, ?, ?, 'chat', 0, ?, ?)",
    [`[${label}] ${name}`, message, platform, timestamp]);
const insight = async (platform, name) => {
    const r = await h.http('GET', `/api/chat/ai/relay/${platform}/${name}`);
    assert.strictEqual(r.status, 200, r.text);
    return r.body.insight;
};
const notes = (id, overview = 'notes about the name') => db.upsertChatAiSummary({
    scope: 'relay', subject_id: id, window: 'rolling', message_count: 9,
    overview: JSON.stringify({ today: overview, alltime: overview, has_24h: true }), memory_json: 'remembers orchid', timeline_json: '[]' });
const relayUser = async (platform, name, lines = 9) => {
    for (let i = 0; i < lines; i++) await db.recordRelayUser(platform, name);
    return db.getRelayUser(platform, name);
};
// Every line the notes job reads, as it reads them.
const reads = [];
let onRead = null;

t('boot: LoudFan is relayed from RobotStreamer, has notes, and proves the name', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    const realRead = db.getRelayChatMessagesForAi;
    db.getRelayChatMessagesForAi = async (o) => {
        const rows = await realRead(o);
        reads.push(...rows.map((r) => r.message));
        if (onRead) { const fn = onRead; onRead = null; await fn(); }
        return rows;
    };
    for (const [i, words] of ['orchid one', 'orchid two', 'orchid three'].entries()) {
        await relayLog('LoudFan', words, 'rs', new Date(Date.now() - (30 - i) * 60e3).toISOString());
        await chatLine('RS', 'LoudFan', 'rs', words, minutesAgo(30 - i));
    }
    refs = (await db.all("SELECT id FROM relay_log WHERE username_key = 'loudfan' ORDER BY id")).map((r) => `l${r.id}`);
    const ru = await relayUser('rs', 'LoudFan');
    await notes(ru.id);
    assert.strictEqual((await insight('rs', 'loudfan')).overview_alltime, 'notes about the name');

    const r = await go('POST', '/logs/mine', { form: { name: 'LoudFan', platform: 'rs' } });
    const code = (/ov-claim-[A-Z2-9]{4}/.exec(r.text) || [])[0];
    cookie = (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec(r.setCookie) || [])[0];
    assert.ok(code && cookie);
    await relayLog('LoudFan', `here is ${code}`);
    assert.strictEqual(JSON.parse((await go('GET', '/logs/mine/state?platform=rs&name=LoudFan', { jar: cookie })).text).state, 'proven');
});

t('rows made before this change: a name with no removal gets its notes from all its lines, as before', async () => {
    const ru = await db.getRelayUser('rs', 'loudfan');
    assert.strictEqual(ru.ai_notes_from, null);
    reads.length = 0;
    assert.strictEqual(await chatAi._refreshRelayUser(ru), true);
    assert.deepStrictEqual(reads.filter((m) => m.startsWith('orchid')).sort(), ['orchid one', 'orchid three', 'orchid two']);
    assert.ok(await insight('rs', 'loudfan'));
});

t('a failed forget is not a pass: the line stays in the log and the notes stay with it', async () => {
    const real = db.forgetRelayNotes;
    db.forgetRelayNotes = async () => { throw new Error('database away'); };
    try {
        const r = await go('POST', '/logs/mine/rs/loudfan/remove', { jar: cookie, form: { ref: refs[0] } });
        assert.ok(r.status >= 500, `answered ${r.status}`);
    } finally { db.forgetRelayNotes = real; }
    assert.strictEqual((await go('GET', `/logs/m/${refs[0]}`)).status, 200, 'the removal rolled back with it');
    assert.ok(await insight('rs', 'loudfan'));
});

t('one line out at /logs/mine: the notes about the name are gone at once', async () => {
    assert.match((await go('POST', '/logs/mine/rs/loudfan/remove', { jar: cookie, form: { ref: refs[0] } })).loc, /done=out&n=1/);
    assert.strictEqual(await insight('rs', 'loudfan'), null);
    assert.strictEqual(await db.getChatAiSummary('relay', (await db.getRelayUser('rs', 'loudfan')).id, 'rolling'), null);
    assert.ok((await db.getRelayUser('rs', 'loudfan')).ai_notes_from, 'the moment of the removal is kept');
});

t('the next pass makes no notes from lines said before the removal, and does not pick the name again', async () => {
    const lookbackIso = minutesAgo(7 * 24 * 60);
    assert.ok(!(await db.getRelayUsersNeedingChatAi({ lookbackIso, limit: 50 })).some((r) => r.username === 'loudfan'), 'no new lines, not a candidate');
    reads.length = 0;
    assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('rs', 'loudfan')), false);
    assert.deepStrictEqual(reads.filter((m) => m.startsWith('orchid')), [], 'the old lines are never read again');
    assert.strictEqual(await insight('rs', 'loudfan'), null);
});

t('a line said after the removal makes new notes from that line only', async () => {
    const from = (await db.getRelayUser('rs', 'loudfan')).ai_notes_from;
    const later = new Date(Date.parse(`${from.replace(' ', 'T')}Z`) + 2000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    await chatLine('RS', 'LoudFan', 'rs', 'tulip after', later);
    await db.run("UPDATE relay_users SET last_seen = ? WHERE platform = 'rs' AND username = 'loudfan'", [later]);
    const ru = (await db.getRelayUsersNeedingChatAi({ lookbackIso: minutesAgo(7 * 24 * 60), limit: 50 })).find((r) => r.username === 'loudfan');
    assert.ok(ru, 'new activity since the removal makes it a candidate again');
    reads.length = 0;
    assert.strictEqual(await chatAi._refreshRelayUser(ru), true);
    assert.deepStrictEqual([...new Set(reads)], ['tulip after']);
    const now = await insight('rs', 'loudfan');
    assert.ok(now && !/orchid/.test(JSON.stringify(now)), 'nothing from the old notes or lines');
});

t('a removal while the job was reading: the notes it made from those lines are not kept', async () => {
    reads.length = 0;
    onRead = async () => {
        assert.match((await go('POST', '/logs/mine/rs/loudfan/remove', { jar: cookie, form: { all: '1' } })).loc, /done=out/);
    };
    assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('rs', 'loudfan')), false);
    assert.ok(reads.length, 'the job did read lines before the removal');
    assert.strictEqual(await insight('rs', 'loudfan'), null);
});

t('a person deciding a removal request: a relay log line and a relayed chat line each take their name\'s notes', async () => {
    const removal = require('../server/archive/removal').createRemovalRequests({ database: db });
    await relayLog('OtherFan', 'orchid from another person', 'kick');
    const otherRef = `l${(await db.get("SELECT id FROM relay_log WHERE username_key = 'otherfan'")).id}`;
    const other = await relayUser('kick', 'OtherFan');
    await notes(other.id);
    const bystander = await relayUser('kick', 'Bystander');
    await notes(bystander.id, 'notes about somebody else');
    assert.match((await go('POST', `/logs/m/${otherRef}/request-removal`, { form: { reason: 'about_me' } })).loc, /removal=requested/);
    const asked = await db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [otherRef]);
    assert.strictEqual((await removal.decide(asked.id, 'remove', { by: 'mod' })).status, 'removed');
    assert.strictEqual(await insight('kick', 'otherfan'), null);
    assert.ok(await insight('kick', 'bystander'), 'another name keeps its notes');

    const globalFan = await relayUser('twitch', 'GlobalFan');
    await notes(globalFan.id);
    const id = (await chatLine('Twitch', 'GlobalFan', 'twitch', 'orchid in global', minutesAgo(5))).lastInsertRowid;
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason) VALUES (?, 'chat', 'private')", [`c${id}`]);
    const req = await db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [`c${id}`]);
    assert.strictEqual((await removal.decide(req.id, 'remove', { by: 'mod' })).status, 'removed');
    assert.strictEqual(await insight('twitch', 'globalfan'), null);
    reads.length = 0;
    await chatAi._refreshRelayUser(await db.getRelayUser('twitch', 'globalfan'));
    assert.ok(!reads.includes('orchid in global'), 'a removed chat line is never read for notes');
});

t('a name with no relay_users row yet: the removal makes one carrying it, and its next lines never bring the old ones back', async () => {
    const removal = require('../server/archive/removal').createRemovalRequests({ database: db });
    await relayLog('GhostFan', 'ghost first', 'twitch', new Date(Date.now() - 90 * 60e3).toISOString());
    await relayLog('GhostFan', 'ghost secret', 'twitch');
    await chatLine('Twitch', 'GhostFan', 'twitch', 'ghost secret', minutesAgo(60));
    assert.strictEqual(await db.getRelayUser('twitch', 'ghostfan'), null, 'its relay-record never landed');
    const secret = await db.get("SELECT id, sent_at FROM relay_log WHERE username_key = 'ghostfan' AND message = 'ghost secret'");
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason) VALUES (?, 'relay', 'private')", [`l${secret.id}`]);
    const req = await db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [`l${secret.id}`]);
    assert.strictEqual((await removal.decide(req.id, 'remove', { by: 'mod' })).status, 'removed');
    const made = await db.getRelayUser('twitch', 'ghostfan');
    assert.ok(made && made.ai_notes_from, 'the row carries the removal');
    assert.strictEqual(Number(made.message_count), 0);
    assert.ok(made.first_seen < secret.sent_at, 'its join date is its first logged line');
    const ru = await relayUser('twitch', 'GhostFan');
    assert.strictEqual(ru.first_seen, made.first_seen, 'the next line keeps the join date');
    reads.length = 0;
    await chatAi._refreshRelayUser(ru);
    assert.ok(!reads.includes('ghost secret'), 'the chat copy of the removed line is never read for notes');
});

t('removed before this release: names whose lines left the log earlier lose their notes, and the job never reads those lines', async () => {
    const file = require('node:fs').readFileSync(require('node:path').join(__dirname, '../migrations/0120_relay_notes_forget_backfill.sql'), 'utf8');
    // As the release before 0119 left them: removals stamped, notes kept, ai_notes_from NULL.
    const chatOut = await relayUser('kick', 'ChatOutFan');
    await notes(chatOut.id, 'quotes the removed chat line');
    const c = (await chatLine('Kick', 'ChatOutFan', 'kick', 'removed chat line', minutesAgo(40))).lastInsertRowid;
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = ?', [c]);
    const logOut = await relayUser('youtube', 'Log Out_Fan');
    await notes(logOut.id, 'quotes the removed log line');
    await chatLine('YouTube', 'Log Out_Fan', 'youtube', 'removed log line', minutesAgo(40));
    await relayLog('Log Out_Fan', 'removed log line', 'youtube');
    await db.run("UPDATE relay_log SET archive_removed_at = ov_now() WHERE username_key = 'log out_fan'");
    await relayLog('NoRowFan', 'removed while unknown', 'kick');
    await db.run("UPDATE relay_log SET archive_removed_at = ov_now() WHERE username_key = 'norowfan'");
    await chatLine('Kick', 'NoRowFan', 'kick', 'removed while unknown', minutesAgo(40));
    const n = (await chatLine('Kick', 'NoChatRowFan', 'kick', 'removed chat line, no row', minutesAgo(40))).lastInsertRowid;
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = ?', [n]);
    const keeps = await relayUser('kick', 'KeepFan');
    await notes(keeps.id, 'nothing of this name was removed');
    await chatLine('Kick', 'KeepFan', 'kick', 'kept line', minutesAgo(40));
    for (const u of [chatOut, logOut, keeps]) await db.run('UPDATE relay_users SET ai_notes_from = NULL, ai_notes_forgets = 0 WHERE id = ?', [u.id]);

    for (const stmt of file.split(/;\s*\n/).map((x) => x.trim()).filter((x) => x.replace(/--.*$/gm, '').trim())) await db.run(stmt);

    assert.strictEqual(await insight('kick', 'chatoutfan'), null);
    assert.strictEqual(await insight('youtube', encodeURIComponent('log out_fan')), null);
    assert.ok(await insight('kick', 'keepfan'), 'a name with nothing removed keeps its notes');
    assert.strictEqual((await db.getRelayUser('kick', 'keepfan')).ai_notes_from, null);
    assert.ok((await db.getRelayUser('kick', 'norowfan')).ai_notes_from, 'a removed name with no row gets one carrying the removal');
    await relayUser('kick', 'NoRowFan');
    await relayUser('kick', 'NoChatRowFan');
    reads.length = 0;
    for (const [pf, name] of [['kick', 'chatoutfan'], ['youtube', 'log out_fan'], ['kick', 'norowfan'], ['kick', 'nochatrowfan']]) {
        await chatAi._refreshRelayUser(await db.getRelayUser(pf, name));
    }
    assert.deepStrictEqual(reads.filter((m) => /^removed/.test(m)), [], 'no removed line is read for notes');
});

t.run(() => h && h.close());
