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
const relayLog = (username, message, platform = 'twitch', at = new Date(Date.now() - 3600e3).toISOString()) => h.http('POST', '/internal/chat/moderation', {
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

t('boot: LoudFan is relayed from Twitch, has notes, and proves the name', async () => {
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
        await relayLog('LoudFan', words, 'twitch', new Date(Date.now() - (30 - i) * 60e3).toISOString());
        await chatLine('Twitch', 'LoudFan', 'twitch', words, minutesAgo(30 - i));
    }
    refs = (await db.all("SELECT id FROM relay_log WHERE username_key = 'loudfan' ORDER BY id")).map((r) => `l${r.id}`);
    const ru = await relayUser('twitch', 'LoudFan');
    await notes(ru.id);
    assert.strictEqual((await insight('twitch', 'loudfan')).overview_alltime, 'notes about the name');

    const r = await go('POST', '/logs/mine', { form: { name: 'LoudFan', platform: 'twitch' } });
    const code = (/ov-claim-[A-Z2-9]{4}/.exec(r.text) || [])[0];
    cookie = (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec(r.setCookie) || [])[0];
    assert.ok(code && cookie);
    await relayLog('LoudFan', `here is ${code}`);
    assert.strictEqual(JSON.parse((await go('GET', '/logs/mine/state?platform=twitch&name=LoudFan', { jar: cookie })).text).state, 'proven');
});

t('rows made before this change: a name with no removal gets its notes from all its lines, as before', async () => {
    const ru = await db.getRelayUser('twitch', 'loudfan');
    assert.strictEqual(ru.ai_notes_from, null);
    reads.length = 0;
    assert.strictEqual(await chatAi._refreshRelayUser(ru), true);
    assert.deepStrictEqual(reads.filter((m) => m.startsWith('orchid')).sort(), ['orchid one', 'orchid three', 'orchid two']);
    assert.ok(await insight('twitch', 'loudfan'));
});

t('a failed forget is not a pass: the line stays in the log and the notes stay with it', async () => {
    const real = db.forgetRelayNotes;
    db.forgetRelayNotes = async () => { throw new Error('database away'); };
    try {
        const r = await go('POST', '/logs/mine/twitch/loudfan/remove', { jar: cookie, form: { ref: refs[0] } });
        assert.ok(r.status >= 500, `answered ${r.status}`);
    } finally { db.forgetRelayNotes = real; }
    assert.strictEqual((await go('GET', `/logs/m/${refs[0]}`)).status, 200, 'the removal rolled back with it');
    assert.ok(await insight('twitch', 'loudfan'));
});

t('one line out at /logs/mine: the notes about the name are gone at once', async () => {
    assert.match((await go('POST', '/logs/mine/twitch/loudfan/remove', { jar: cookie, form: { ref: refs[0] } })).loc, /done=out&n=1/);
    assert.strictEqual(await insight('twitch', 'loudfan'), null);
    assert.strictEqual(await db.getChatAiSummary('relay', (await db.getRelayUser('twitch', 'loudfan')).id, 'rolling'), null);
    assert.ok((await db.getRelayUser('twitch', 'loudfan')).ai_notes_from, 'the moment of the removal is kept');
});

t('the next pass makes no notes from lines said before the removal, and does not pick the name again', async () => {
    const lookbackIso = minutesAgo(7 * 24 * 60);
    assert.ok(!(await db.getRelayUsersNeedingChatAi({ lookbackIso, limit: 50 })).some((r) => r.username === 'loudfan'), 'no new lines, not a candidate');
    reads.length = 0;
    assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('twitch', 'loudfan')), false);
    assert.deepStrictEqual(reads.filter((m) => m.startsWith('orchid')), [], 'the old lines are never read again');
    assert.strictEqual(await insight('twitch', 'loudfan'), null);
});

t('a line said after the removal makes new notes from that line only', async () => {
    const from = (await db.getRelayUser('twitch', 'loudfan')).ai_notes_from;
    const later = new Date(Date.parse(`${from.replace(' ', 'T')}Z`) + 2000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    await chatLine('Twitch', 'LoudFan', 'twitch', 'tulip after', later);
    await db.run("UPDATE relay_users SET last_seen = ? WHERE platform = 'twitch' AND username = 'loudfan'", [later]);
    const ru = (await db.getRelayUsersNeedingChatAi({ lookbackIso: minutesAgo(7 * 24 * 60), limit: 50 })).find((r) => r.username === 'loudfan');
    assert.ok(ru, 'new activity since the removal makes it a candidate again');
    reads.length = 0;
    assert.strictEqual(await chatAi._refreshRelayUser(ru), true);
    assert.deepStrictEqual([...new Set(reads)], ['tulip after']);
    const now = await insight('twitch', 'loudfan');
    assert.ok(now && !/orchid/.test(JSON.stringify(now)), 'nothing from the old notes or lines');
});

t('a removal while the job was reading: the notes it made from those lines are not kept', async () => {
    reads.length = 0;
    onRead = async () => {
        assert.match((await go('POST', '/logs/mine/twitch/loudfan/remove', { jar: cookie, form: { all: '1' } })).loc, /done=out/);
    };
    assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('twitch', 'loudfan')), false);
    assert.ok(reads.length, 'the job did read lines before the removal');
    assert.strictEqual(await insight('twitch', 'loudfan'), null);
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

// A name can itself start with "[YT] ": its historical chat copy reads "[YouTube] [YT] Bob", and migration 0100 kept the log
// line's key as "[yt] bob". Deciding a removal of either takes that name's notes, never those of "Bob".
t('a name that starts with a label: a decided removal takes its own notes, not those of the name without it', async () => {
    const removal = require('../server/archive/removal').createRemovalRequests({ database: db });
    const summary = async (pf, name) => db.getChatAiSummary('relay', (await db.getRelayUser(pf, name)).id, 'rolling');
    const bracket = await relayUser('youtube', '[YT] Bob');
    await notes(bracket.id, 'notes about [YT] Bob');
    const bob = await relayUser('youtube', 'Bob');
    await notes(bob.id, 'notes about Bob');
    const c = (await chatLine('YouTube', '[YT] Bob', 'youtube', 'bracket line', minutesAgo(50))).lastInsertRowid;
    // As migration 0100 copied it: one label off, the rest of the name as it is.
    const l = (await db.get(`INSERT INTO relay_log (platform, username, username_key, message, sent_at, via_stream_id, source_ref)
        VALUES ('youtube', '[YT] Bob', '[yt] bob', 'bracket line', ?, 1, ?) RETURNING id`, [minutesAgo(50), `c${c}`])).id;
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason) VALUES (?, 'relay', 'private')", [`l${l}`]);
    const req = await db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [`l${l}`]);
    assert.strictEqual((await removal.decide(req.id, 'remove', { by: 'mod' })).status, 'removed');
    assert.strictEqual(await summary('youtube', '[yt] bob'), null, 'the author\'s notes are gone');
    assert.ok(await summary('youtube', 'bob'), 'Bob keeps his notes');
    assert.ok((await db.getRelayUser('youtube', '[yt] bob')).ai_notes_from);
    assert.strictEqual((await db.getRelayUser('youtube', 'bob')).ai_notes_from, null);

    // The chat copy's own request: Live's one label comes off, the name's own stays.
    const twin = await relayUser('youtube', '[YT] Ann');
    await notes(twin.id, 'notes about [YT] Ann');
    const ann = await relayUser('youtube', 'Ann');
    await notes(ann.id, 'notes about Ann');
    const c2 = (await chatLine('YouTube', '[YT] Ann', 'youtube', 'ann line', minutesAgo(50))).lastInsertRowid;
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason) VALUES (?, 'chat', 'private')", [`c${c2}`]);
    const req2 = await db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [`c${c2}`]);
    assert.strictEqual((await removal.decide(req2.id, 'remove', { by: 'mod' })).status, 'removed');
    assert.strictEqual(await summary('youtube', '[yt] ann'), null);
    assert.ok(await summary('youtube', 'ann'), 'Ann keeps her notes');
});

t('the same name taken out by its proven owner at /logs/mine: its own notes go, not those of the name without the label', async () => {
    const { createMine } = require('../server/archive/mine');
    const zedBracket = await relayUser('twitch', '[Twitch] Zed');
    await notes(zedBracket.id, 'notes about [Twitch] Zed');
    const zed = await relayUser('twitch', 'Zed');
    await notes(zed.id, 'notes about Zed');
    const c = (await chatLine('Twitch', '[Twitch] Zed', 'twitch', 'zed line', minutesAgo(50))).lastInsertRowid;
    await db.run(`INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, created_at, expires_at, verified_at)
        VALUES ('twitch', '[twitch] zed', 'key:zed-owner', 'x', ?, ?, ?)`, [new Date().toISOString(), new Date(Date.now() + 60e3).toISOString(), new Date().toISOString()]);
    // The archive's answer for the chat copy, as archive.message gives it: Live's label, then the name's own.
    const archive = { message: async (ref) => ({ message: { ref, author: { kind: 'relay', platform: 'twitch', name: '[Twitch] [Twitch] Zed' } } }) };
    const out = await createMine({ database: db, archive }).remove('key:zed-owner', 'twitch', '[Twitch] Zed', { refs: [`c${c}`] });
    assert.deepStrictEqual([out.ok, out.count], [true, 1]);
    assert.strictEqual(await db.getChatAiSummary('relay', zedBracket.id, 'rolling'), null, 'the owner\'s notes are gone');
    assert.ok(await db.getChatAiSummary('relay', zed.id, 'rolling'), 'Zed keeps his notes');
});

t('a removal recorded under "youtube" before any row: a later "yt" row of the name starts its notes after it', async () => {
    const removal = require('../server/archive/removal').createRemovalRequests({ database: db });
    await chatLine('YT', 'LateYt', 'yt', 'lateyt older line', minutesAgo(80));
    await relayLog('LateYt', 'lateyt secret', 'youtube');
    const line = await db.get("SELECT id FROM relay_log WHERE username_key = 'lateyt'");
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason) VALUES (?, 'relay', 'private')", [`l${line.id}`]);
    const req = await db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [`l${line.id}`]);
    assert.strictEqual((await removal.decide(req.id, 'remove', { by: 'mod' })).status, 'removed');
    assert.ok((await db.getRelayUser('youtube', 'lateyt')).ai_notes_from);
    const yt = await relayUser('yt', 'LateYt');
    assert.strictEqual(yt.ai_notes_from, null, 'a fresh row under the other spelling');
    reads.length = 0;
    assert.strictEqual(await chatAi._refreshRelayUser(yt), false);
    assert.deepStrictEqual(reads.filter((m) => m.startsWith('lateyt')), [], 'no line said before the removal is read');
    assert.strictEqual(await db.getChatAiSummary('relay', yt.id, 'rolling'), null);
});

t('a chat copy that lands after its log line was taken out: never read for notes, though stamped after the cutoff', async () => {
    const removal = require('../server/archive/removal').createRemovalRequests({ database: db });
    const ru = await relayUser('kick', 'DelayFan');
    await relayLog('DelayFan', 'delay secret', 'kick');
    const line = await db.get("SELECT id FROM relay_log WHERE username_key = 'delayfan'");
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason) VALUES (?, 'relay', 'private')", [`l${line.id}`]);
    const req = await db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [`l${line.id}`]);
    assert.strictEqual((await removal.decide(req.id, 'remove', { by: 'mod' })).status, 'removed');
    const from = (await db.getRelayUser('kick', 'delayfan')).ai_notes_from;
    const later = new Date(Date.parse(`${from.replace(' ', 'T')}Z`) + 2000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, '');
    // The copy is stamped when it lands (chat_messages.timestamp DEFAULT ov_now()), after the removal.
    await chatLine('Kick', 'DelayFan', 'kick', 'delay secret', later);
    await chatLine('Kick', 'DelayFan', 'kick', 'delay fresh', later);
    reads.length = 0;
    assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('kick', 'delayfan')), true);
    assert.deepStrictEqual([...new Set(reads.filter((m) => m.startsWith('delay')))], ['delay fresh'], 'only the line said after');
    assert.ok(!/delay secret/.test(JSON.stringify(await db.getChatAiSummary('relay', ru.id, 'rolling'))));
});

t.run(() => h && h.close());
