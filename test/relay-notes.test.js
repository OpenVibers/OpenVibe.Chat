'use strict';
/**
 * A relayed name proven on /logs/mine picks who reads its AI notes (the relay insight): public, private or off. Over HTTP:
 * the relay insight answer (GET /api/chat/ai/relay/:platform/:username) as a stranger, a signed-in stranger and the owner;
 * a claim from before the choice; a code still waiting; a failed lookup; two saves at once; the AI worker skipping a name
 * that is off, also when it is turned off while the AI writes; back from off, the AI reading only the lines said after.
 */
const assert = require('assert');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('relay-notes');
const SITE = 'https://openvibe.chat';
let h, db, chatAi, aiClient, plain, other, keyJar;

const go = async (method, p, { who = null, form = null, jar = null, origin = SITE } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' && origin ? { origin } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
            ...(who ? { authorization: `Bearer ${who.token}`, cookie: `ov_token=${who.token}` } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', cache: r.headers.get('cache-control') || '', setCookie: r.headers.get('set-cookie') || '', text: await r.text() };
};
const relayLog = (username, message, platform) => h.http('POST', '/internal/chat/moderation', {
    token: h.serviceToken(['chat.moderation.write']),
    body: { key: `log:${Math.random()}`, action: 'relay-log', platform, channel: '9747', channel_name: 'Desk Stream', username, message } });
const notes = async (platform, name, who = null) => {
    const r = await fetch(`${h.base}/api/chat/ai/relay/${platform}/${name}`, { headers: who ? { authorization: `Bearer ${who.token}` } : {} });
    return { status: r.status, cache: r.headers.get('cache-control') || '', body: await r.json() };
};
const summary = async (platform, name) => {
    const ru = await db.getRelayUser(platform, name);
    return db.getChatAiSummary('relay', ru.id, 'rolling');
};
async function seed(platform, name, words) {
    await db.recordRelayUser(platform, name);
    const ru = await db.getRelayUser(platform, name);
    await db.upsertChatAiSummary({ scope: 'relay', subject_id: ru.id, window: 'rolling', timeline_json: '[]', message_count: 9,
        overview: JSON.stringify({ today: `${words} today`, alltime: `${words} all time`, has_24h: true }) });
    return ru;
}
// Prove a name the way a person does: get a code on /logs/mine and post it as that name there.
async function prove(platform, name, who = null) {
    const r = await go('POST', '/logs/mine', { who, form: { name, platform } });
    const code = (/ov-claim-[A-Z2-9]{4}/.exec(r.text) || [])[0];
    assert.ok(code, r.text);
    await relayLog(name, `mine ${code}`, platform);
    return (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec(r.setCookie) || [])[0] || null;
}
const save = (platform, name, choice, opts) => go('POST', `/logs/mine/${platform}/${name}/notes`, { ...opts, form: { notes: choice } });

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE: '1', CHAT_AI_ENABLED: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    plain = h.addUser('plainperson', { subject: `usr_${'A'.repeat(26)}` });
    other = h.addUser('otherperson', { subject: `usr_${'B'.repeat(26)}` });
    await seed('twitch', 'LoudFan', 'loud');
    await seed('kick', 'AcctFan', 'acct');
    await seed('twitch', 'OldFan', 'old');
    keyJar = await prove('twitch', 'LoudFan');
    await prove('kick', 'AcctFan', plain);
});

t('a claim from before the choice, a name nobody proved and a code still waiting stay public', async () => {
    await h.db.run("INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at, verified_at) VALUES ('twitch', 'oldfan', 'key:old', 'x', ?, ?)",
        [new Date(Date.now() + 60e3).toISOString(), new Date().toISOString()]);
    assert.strictEqual((await notes('twitch', 'OldFan')).body.insight.overview_alltime, 'old all time');
    const loud = await notes('twitch', 'LoudFan');
    assert.strictEqual(loud.body.insight.overview_alltime, 'loud all time');
    assert.strictEqual(loud.cache, 'private, no-store', 'the answer depends on who asks');
    await seed('twitch', 'WaitFan', 'wait');
    const waitJar = (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec((await go('POST', '/logs/mine', { form: { name: 'WaitFan', platform: 'twitch' } })).setCookie) || [])[0];
    assert.match((await save('twitch', 'waitfan', 'off', { jar: waitJar })).loc, /^\/logs\/mine\/twitch\/waitfan$/, 'a waiting code chooses nothing');
    assert.strictEqual((await notes('twitch', 'WaitFan')).body.insight.overview_alltime, 'wait all time');
});

t('the proven page offers the choice, public picked; only the owner, from the page itself, can change it', async () => {
    const page = (await go('GET', '/logs/mine/twitch/loudfan', { jar: keyJar })).text;
    assert.ok(page.includes('Your AI notes') && page.includes('loud all time'), 'the owner reads what the AI wrote');
    assert.ok(/value="public" checked/.test(page) && page.includes('value="private"') && page.includes('value="off"'));
    assert.ok(!(await go('GET', '/logs/mine/twitch/loudfan')).text.includes('loud all time'), 'nobody else reads it there');
    assert.strictEqual((await save('twitch', 'loudfan', 'private', { jar: keyJar, origin: 'https://evil.example' })).status, 403);
    assert.strictEqual((await save('twitch', 'loudfan', 'private')).loc, '/logs/mine/twitch/loudfan', 'without the key nothing changes');
    assert.strictEqual((await save('twitch', 'loudfan', 'private', { who: other })).loc, '/logs/mine/twitch/loudfan');
    assert.strictEqual((await save('twitch', 'loudfan', 'everyone', { jar: keyJar })).loc, '/logs/mine/twitch/loudfan', 'not one of the three');
    assert.strictEqual((await notes('twitch', 'LoudFan')).body.insight.overview_alltime, 'loud all time');
});

t('private: still kept, read only by the owner signed in; strangers get none, Live included', async () => {
    assert.match((await save('kick', 'acctfan', 'private', { who: plain })).loc, /done=notes/);
    assert.match((await go('GET', '/logs/mine/kick/acctfan', { who: plain })).text, /value="private" checked/);
    for (const who of [null, other]) {
        const r = await notes('kick', 'AcctFan', who);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.insight, null, who ? 'a signed-in stranger' : 'a stranger');
        assert.strictEqual(r.body.user.platform, 'kick', 'the name itself is still known');
    }
    assert.strictEqual((await notes('kick', 'AcctFan', plain)).body.insight.overview_alltime, 'acct all time');
    assert.ok(await summary('kick', 'acctfan'), 'still made');
    assert.match((await save('kick', 'acctfan', 'public', { who: plain })).loc, /done=notes/);
    assert.strictEqual((await notes('kick', 'AcctFan')).body.insight.overview_alltime, 'acct all time', 'public again');
});

t('off deletes the notes and the AI makes no more of them', async () => {
    await h.db.run("INSERT INTO chat_messages (stream_id, username, message, message_type, is_global, source_platform, timestamp) VALUES (NULL, '[Twitch] LoudFan', 'a loud line', 'chat', 0, 'twitch', ?)", [sqliteNow()]);
    await h.db.run("UPDATE relay_users SET message_count = 20, last_seen = ? WHERE username = 'loudfan'", [sqliteNow(60e3)]);
    const due = async () => (await db.getRelayUsersNeedingChatAi({ lookbackIso: sqliteNow(-86400e3), threshold: 1, limit: 50 })).map((r) => r.username);
    assert.ok((await due()).includes('loudfan'));
    assert.match((await save('twitch', 'loudfan', 'off', { jar: keyJar })).loc, /done=notes/);
    assert.strictEqual(await summary('twitch', 'loudfan'), null, 'deleted');
    assert.strictEqual((await notes('twitch', 'LoudFan', plain)).body.insight, null);
    assert.ok(!(await due()).includes('loudfan'), 'never picked again, so it does not hold up the others');
    let asked = 0;
    aiClient._setClient({ runs: { create: async () => { asked++; return { run: { status: 'succeeded', output: { overview_24h: 'x', overview_alltime: 'x', memory: '', timeline: [] } } }; } } });
    assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('twitch', 'loudfan')), false);
    assert.strictEqual(asked, 0, 'the AI is not even asked');
    assert.strictEqual(await summary('twitch', 'loudfan'), null);
});

t('turned off while the AI was writing: nothing is left behind', async () => {
    await h.db.run("INSERT INTO chat_messages (stream_id, username, message, message_type, is_global, source_platform, timestamp) VALUES (NULL, '[Kick] AcctFan', 'an acct line', 'chat', 0, 'kick', ?)", [sqliteNow()]);
    let asked = 0;
    aiClient._setClient({ runs: { create: async () => {
        asked++;
        assert.match((await save('kick', 'acctfan', 'off', { who: plain })).loc, /done=notes/);
        return { run: { status: 'succeeded', output: { overview_24h: 'late', overview_alltime: 'late', memory: 'late', timeline: [] } } };
    } } });
    assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('kick', 'acctfan')), false);
    aiClient._reset();
    assert.strictEqual(asked, 1, 'the AI was asked before the change');
    assert.strictEqual(await summary('kick', 'acctfan'), null, 'the late write was deleted');
    assert.strictEqual((await notes('kick', 'AcctFan', plain)).body.insight, null);
});

const kickLine = (text, ts) => h.db.run("INSERT INTO chat_messages (stream_id, username, message, message_type, is_global, source_platform, timestamp) VALUES (NULL, '[Kick] AcctFan', ?, 'chat', 0, 'kick', ?)", [text, ts]);
const dueNames = async () => (await db.getRelayUsersNeedingChatAi({ lookbackIso: sqliteNow(-86400e3), threshold: 1, limit: 50 })).map((r) => r.username);

t('back from off: the AI reads nothing said while it was off, and waits for a new line', async () => {
    await kickLine('said while off', sqliteNow(-2000));
    await h.db.run("UPDATE relay_users SET message_count = 20, last_seen = ? WHERE platform = 'kick' AND username = 'acctfan'", [sqliteNow(-2000)]);
    assert.match((await save('kick', 'acctfan', 'public', { who: plain })).loc, /done=notes/);
    assert.ok(!(await dueNames()).includes('acctfan'), 'no line since it came back: not picked on every tick');
    const sent = [];
    aiClient._setClient({ runs: { create: async (...args) => { sent.push(JSON.stringify(args)); return { run: { status: 'succeeded', output: { overview_24h: 'n', overview_alltime: 'back again', memory: '', timeline: [] } } }; } } });
    try {
        assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('kick', 'acctfan')), false, 'nothing to read yet');
        assert.strictEqual(sent.length, 0, 'the AI is not asked about lines from before');
        assert.strictEqual(await summary('kick', 'acctfan'), null);
        await kickLine('said after', sqliteNow(2000));
        await h.db.run("UPDATE relay_users SET last_seen = ? WHERE platform = 'kick' AND username = 'acctfan'", [sqliteNow(2000)]);
        assert.ok((await dueNames()).includes('acctfan'), 'a new line: picked again');
        assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('kick', 'acctfan')), true);
        assert.strictEqual(sent.length, 1);
        assert.ok(sent[0].includes('said after'), 'the new line is read');
        assert.ok(!sent[0].includes('said while off') && !sent[0].includes('an acct line'), 'no line from before it came back');
    } finally { aiClient._reset(); }
    assert.strictEqual((await notes('kick', 'AcctFan')).body.insight.overview_alltime, 'back again');
});

t('off and back again while the AI was writing: the notes off deleted do not come back', async () => {
    const ru = await db.getRelayUser('kick', 'acctfan');
    await h.db.run("UPDATE chat_ai_summaries SET memory_json = 'remembered before off' WHERE scope = 'relay' AND subject_id = ?", [ru.id]);
    await kickLine('another line', sqliteNow(3000));
    aiClient._setClient({ runs: { create: async () => {
        assert.match((await save('kick', 'acctfan', 'off', { who: plain })).loc, /done=notes/);
        assert.match((await save('kick', 'acctfan', 'public', { who: plain })).loc, /done=notes/);
        return { run: { status: 'succeeded', output: { overview_24h: 'late', overview_alltime: 'late', memory: '', timeline: [] } } };
    } } });
    try { assert.strictEqual(await chatAi._refreshRelayUser(ru), false); } finally { aiClient._reset(); }
    assert.strictEqual(await summary('kick', 'acctfan'), null, 'the write that began before the off was deleted');
    assert.strictEqual((await notes('kick', 'AcctFan')).body.insight, null);
});

t('two saves at once end on one choice, and the answer follows it', async () => {
    const [a, b] = await Promise.all([save('twitch', 'loudfan', 'private', { jar: keyJar }), save('twitch', 'loudfan', 'public', { jar: keyJar })]);
    assert.ok(/done=notes/.test(a.loc) && /done=notes/.test(b.loc));
    const now = (await h.db.get("SELECT notes FROM relay_name_claims WHERE platform = 'twitch' AND name_key = 'loudfan'")).notes;
    assert.ok(['private', 'public'].includes(now), now);
    await seed('twitch', 'LoudFan', 'again');
    assert.strictEqual((await notes('twitch', 'LoudFan')).body.insight === null, now === 'private');
});

t('a lookup that fails is never read as public', async () => {
    assert.match((await save('twitch', 'loudfan', 'private', { jar: keyJar })).loc, /done=notes/);
    const get = db.get;
    db.get = async (sql, params) => (/relay_name_claims/.test(sql) ? Promise.reject(new Error('down')) : get(sql, params));
    try {
        const r = await notes('twitch', 'LoudFan');
        assert.strictEqual(r.status, 500);
        assert.ok(!JSON.stringify(r.body).includes('again'));
        assert.strictEqual(await chatAi._refreshRelayUser(await db.getRelayUser('twitch', 'loudfan')).catch(() => 'threw'), 'threw', 'nothing made');
    } finally { db.get = get; }
});

t.run(() => h && h.close());
