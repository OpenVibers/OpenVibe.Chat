'use strict';
/**
 * "Switch the log off for this name" on /logs/mine, over HTTP: a stranger proves a relayed name, switches the log off,
 * and from then on what that name says stays out of the public log (the relay log and the Global chat copy, every page,
 * the search, the API), a late retry of a line too, while what it said before stays in. Switched back on, new lines log
 * again and what it said while off stays out, a Global chat copy of it that first arrives after the switch back on too.
 * The raw name is the name: "[VIP] BoldFan" and "BoldFan" each switch only their own lines. Twice changes nothing;
 * nobody else can switch it; the claim is checked again in the write. Off by default: only staff see the switch, and a name already off can still switch it back on.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-mine-off');
const SITE = 'https://openvibe.chat';
const ago = (ms) => new Date(Date.now() - ms).toISOString();
let h, staff, plain, cookie, before, said = [];

const go = async (method, p, { who = null, form = null, jar = null, origin = SITE, base = null } = {}) => {
    const r = await fetch(`${base || h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(origin && method === 'POST' ? { origin } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
            ...(who ? { authorization: `Bearer ${who.token}`, cookie: `ov_token=${who.token}` } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', setCookie: r.headers.get('set-cookie') || '', text: await r.text() };
};
const relayLog = async (username, message, { platform = 'twitch', at } = {}) => {
    const res = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${Math.random()}`, action: 'relay-log', platform, channel: '9747', channel_name: 'Desk Stream', username, message, ...(at ? { sent_at: at } : {}) } });
    assert.strictEqual(res.status, 200, res.text);
    const row = await h.db.get('SELECT id FROM relay_log WHERE message = ? ORDER BY id DESC LIMIT 1', [message]);
    return row ? `l${row.id}` : null;   // a claim code is never logged
};
const chatCopy = async (username, message, platform = 'twitch') => {
    const r = await h.http('POST', '/internal/chat/messages', { token: h.serviceToken(['chat.message.send']),
        body: { key: `copy:${Math.random()}`, source_platform: platform, username, message } });
    assert.strictEqual(r.status, 200, r.text);
    return `c${r.body.id}`;
};
const visible = async (ref) => (await go('GET', `/logs/m/${ref}`)).status === 200;
const offRows = async () => h.db.all("SELECT off_at, on_at FROM archive_name_offs WHERE platform = 'twitch' AND name_key = 'loudfan' ORDER BY id");
// Lines are stamped to the second, and the second of a press counts as off: move every line 10 s into the past.
const back = (col, s = 10) => `${col} = to_char(ov_ts(${col}) - interval '${s} seconds', 'YYYY-MM-DD HH24:MI:SS')`;
const clockOn = async () => { await h.db.run(`UPDATE relay_log SET ${back('sent_at')}, ${back('logged_at')}`); await h.db.run(`UPDATE chat_messages SET ${back('timestamp')}`); };
// Everything so far, lines and switches alike, moves s seconds into the past.
const isoBack = (col, s) => `${col} = to_char(ov_ts(${col}) - interval '${s} seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const clockOnAll = async (s) => {
    await h.db.run(`UPDATE relay_log SET ${back('sent_at', s)}, ${back('logged_at', s)}`); await h.db.run(`UPDATE chat_messages SET ${back('timestamp', s)}`);
    await h.db.run(`UPDATE archive_name_offs SET ${isoBack('off_at', s)}, on_at = CASE WHEN on_at IS NULL THEN NULL ELSE to_char(ov_ts(on_at) - interval '${s} seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') END`);
};
const prove = async (name) => {
    const r = await go('POST', '/logs/mine', { form: { name, platform: 'twitch' } });
    const jar = (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec(r.setCookie) || [])[0];
    assert.strictEqual(await relayLog(name, `here ${(/ov-claim-[A-Z2-9]{4}/.exec(r.text) || [])[0]}`), null, 'the proof is not logged');
    return { jar, path: `/logs/mine/twitch/${encodeURIComponent(name.trim().toLowerCase())}` };
};
const hidden = async (ref) => !await visible(ref) && (await go('GET', `/api/v1/archive/messages/${ref}`)).status === 404;
const sw = (log, o = {}) => go('POST', '/logs/mine/twitch/loudfan/log', { jar: cookie, form: { log }, ...o });

t('boot: a stranger proves LoudFan on Twitch', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_OFF: '1' } });
    staff = h.addUser('staffperson', { role: 'admin', subject: `usr_${'C'.repeat(26)}` });
    plain = h.addUser('plainperson', { role: 'user', subject: `usr_${'B'.repeat(26)}` });
    before = [await relayLog('LoudFan', 'tulip before', { at: ago(3600e3) }), await chatCopy('[Twitch] LoudFan', 'tulip copy before')];
    const r = await go('POST', '/logs/mine', { form: { name: 'LoudFan', platform: 'twitch' } });
    cookie = (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec(r.setCookie) || [])[0];
    await relayLog('LoudFan', `here ${(/ov-claim-[A-Z2-9]{4}/.exec(r.text) || [])[0]}`);
    const page = await go('GET', '/logs/mine/twitch/loudfan', { jar: cookie });
    assert.ok(page.text.includes('Switch the log off for this name') && page.text.includes('action="/logs/mine/twitch/loudfan/log"'), 'the switch is on the page');
    for (const ref of before) assert.ok(await visible(ref), ref);
});

t('nobody else can switch it off; a cross-site POST is refused', async () => {
    assert.strictEqual((await sw('off', { jar: null })).loc, '/logs/mine/twitch/loudfan');
    assert.strictEqual((await sw('off', { origin: 'https://evil.example' })).status, 403);
    assert.strictEqual((await sw('maybe')).loc, '/logs/mine/twitch/loudfan');
    assert.strictEqual((await offRows()).length, 0);
});

t('switched off, twice at once: one row, and the sitemap revision moves', async () => {
    const removal = require('../server/archive/removal').createRemovalRequests({});
    const revision = await removal.sitemapRevision();
    await clockOn();
    const [a, b] = await Promise.all([sw('off'), sw('off')]);
    assert.match(a.loc, /done=off/); assert.match(b.loc, /done=off/);
    assert.match((await sw('off')).loc, /done=off&n=0/, 'a third press adds nothing');
    const rows = await offRows();
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].on_at, null);
    assert.notStrictEqual(await removal.sitemapRevision(), revision, 'a sitemap build in flight is redone');
    const page = (await go('GET', '/logs/mine/twitch/loudfan?done=off&n=1', { jar: cookie })).text;
    assert.ok(/The log is off for loudfan since/.test(page) && page.includes('Switch the log back on'));
});

t('while off: new lines stay out everywhere, a late retry too; lines from before and other names stay in', async () => {
    said = [await relayLog('LoudFan', 'tulip while off'), await chatCopy('[Twitch] LoudFan', 'tulip copy while off'),
        // a retry Live sends late: the platform says it was sent an hour ago, it reaches the log now
        await relayLog('LoudFan', 'tulip late retry', { at: ago(3600e3) })];
    for (const ref of said) {
        assert.ok(!await visible(ref), ref);
        assert.strictEqual((await go('GET', `/api/v1/archive/messages/${ref}`)).status, 404, ref);
    }
    for (const p of ['/logs/u/LoudFan?platform=twitch', '/logs/search?q=tulip', `/logs/relay/twitch/${new Date().toISOString().slice(0, 10)}`, '/logs/mine/twitch/loudfan']) {
        const text = (await go('GET', p, { jar: cookie })).text;
        assert.ok(!/tulip (copy )?while off|tulip late retry/.test(text), p);
    }
    for (const ref of before) assert.ok(await visible(ref), `said before: ${ref}`);
    assert.ok(await visible(await relayLog('OtherFan', 'tulip other name')), 'another name');
    assert.ok(await visible(await relayLog('LoudFan', 'tulip on kick', { platform: 'kick' })), 'the same name in another place');
    assert.ok(await visible(await chatCopy('[Kick] LoudFan', 'tulip copy on kick', 'kick')), 'its chat copy in another place');
});

t('back on: new lines log again; what was said while off stays out; twice changes nothing', async () => {
    assert.match((await sw('on')).loc, /done=on&n=1/);
    assert.match((await sw('on')).loc, /done=on&n=0/);
    const rows = await offRows();
    assert.strictEqual(rows.length, 1); assert.ok(rows[0].on_at);
    assert.ok(Date.parse(rows[0].on_at) % 1000 === 0 && Date.parse(rows[0].off_at) % 1000 === 0, 'whole seconds, like the lines');
    for (const ref of said) assert.ok(!await visible(ref), `said while off: ${ref}`);
    // The second it was switched back on still counts as off. The clock moves on: everything so far happened 10 s ago.
    await h.db.run(`UPDATE archive_name_offs SET off_at = to_char(ov_ts(off_at) - interval '10 seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), on_at = to_char(ov_ts(on_at) - interval '10 seconds', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`);
    await clockOn();
    for (const ref of said) assert.ok(!await visible(ref), `said while off: ${ref}`);
    for (const ref of before) assert.ok(await visible(ref), `said before: ${ref}`);
    // Lines said while off that first reach Chat now, after the switch back on: Live's retry of the Global chat copy (it
    // carries only the time it arrives) and of the relay log row (it carries the time it was sent).
    const [{ off_at: offAt }] = await offRows();
    const late = [await chatCopy('[Twitch] LoudFan', 'tulip copy late retry'), await relayLog('LoudFan', 'tulip log late retry', { at: offAt })];
    for (const ref of late) assert.ok(await hidden(ref), `said while off, arrived after: ${ref}`);
    assert.ok(await visible(await relayLog('LoudFan', 'tulip after')), 'a relay log line sent after shows at once');
    // The Global chat copy goes back in the log 15 minutes after the switch back on; the late copy stays out after that.
    await clockOnAll(16 * 60);
    for (const ref of [...late, ...said]) assert.ok(await hidden(ref), `said while off: ${ref}`);
    for (const ref of before) assert.ok(await visible(ref), `said before: ${ref}`);
    assert.ok(await visible(await chatCopy('[Twitch] LoudFan', 'tulip copy after')));
    assert.ok(!/tulip (copy|log) late retry/.test((await go('GET', '/logs/search?q=tulip')).text), 'search');
    assert.ok((await go('GET', '/logs/mine/twitch/loudfan', { jar: cookie })).text.includes('Switch the log off for this name'));
});

t('a raw name in brackets is its own name: "[VIP] BoldFan" and "BoldFan" each switch only their own lines off', async () => {
    // Twitch gives the raw name "[VIP] BoldFan" on the log and Live's copy "[Twitch] [VIP] BoldFan"; the log's shown
    // name loses the bracket, but the switch is the proven raw name's alone.
    const vip = await prove('[VIP] BoldFan'), plainName = await prove('BoldFan');
    const vipLines = async (tag) => [await relayLog('[VIP] BoldFan', `tulip vip ${tag}`), await chatCopy('[Twitch] [VIP] BoldFan', `tulip vip copy ${tag}`)];
    // A listener that passes Live's own "[Twitch] BoldFan" means BoldFan too.
    const plainLines = async (tag) => [await relayLog('BoldFan', `tulip bold ${tag}`), await relayLog('[Twitch] BoldFan', `tulip bold labelled ${tag}`), await chatCopy('[Twitch] BoldFan', `tulip bold copy ${tag}`)];
    assert.match((await go('POST', `${plainName.path}/log`, { jar: plainName.jar, form: { log: 'off' } })).loc, /done=off&n=1/);
    for (const ref of await plainLines('while bold off')) assert.ok(await hidden(ref), `BoldFan's own: ${ref}`);
    for (const ref of await vipLines('while bold off')) assert.ok(await visible(ref), `[VIP] BoldFan is someone else: ${ref}`);
    assert.match((await go('POST', `${vip.path}/log`, { jar: vip.jar, form: { log: 'off' } })).loc, /done=off&n=1/);
    for (const ref of await vipLines('while both off')) assert.ok(await hidden(ref), `[VIP] BoldFan's own: ${ref}`);
    const found = (await go('GET', '/logs/search?q=tulip')).text;
    assert.ok(!/tulip bold (copy |labelled )?while bold off|tulip vip (copy )?while both off/.test(found), 'search');
    assert.deepStrictEqual((await h.db.all("SELECT name_key FROM archive_name_offs WHERE name_key LIKE '%boldfan' ORDER BY id")).map((r) => r.name_key), ['boldfan', '[vip] boldfan']);
});

t('a name with capitals beyond ASCII: its Global chat copy stays out too', async () => {
    // The stored names are COLLATE "C", whose lower() folds ASCII only; the name key is folded like JavaScript does.
    const r = await go('POST', '/logs/mine', { form: { name: 'ÖlFan', platform: 'twitch' } });
    const jar = (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec(r.setCookie) || [])[0];
    await relayLog('ÖlFan', `here ${(/ov-claim-[A-Z2-9]{4}/.exec(r.text) || [])[0]}`);
    const p = `/logs/mine/twitch/${encodeURIComponent('ölfan')}`;
    assert.match((await go('POST', `${p}/log`, { jar, form: { log: 'off' } })).loc, /done=off&n=1/);
    assert.ok(!await visible(await relayLog('ÖlFan', 'tulip umlaut while off')), 'the log row');
    assert.ok(!await visible(await chatCopy('[Twitch] ÖlFan', 'tulip umlaut copy while off')), 'its Global chat copy');
    assert.ok(!/tulip umlaut/.test((await go('GET', '/logs/search?q=tulip')).text), 'search');
});

t('a claim taken back before the write switches nothing', async () => {
    await h.db.run("INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at, verified_at) VALUES ('twitch', 'gonefan', 'key:gone', 'x', ?, ?)",
        [ago(-60e3), ago(0)]);
    const archive = require('../server/archive/archive').createChatArchive(h.db);
    const mine = require('../server/archive/mine').createMine({ archive });
    await h.db.run("DELETE FROM relay_name_claims WHERE subject_id = 'key:gone'");
    assert.deepStrictEqual(await mine.setLog('key:gone', 'twitch', 'gonefan', false), { ok: false, error: 'claim' });
    assert.strictEqual(Number((await h.db.get("SELECT COUNT(*) AS n FROM archive_name_offs WHERE name_key = 'gonefan'")).n), 0);
});

t('off by default: only staff see the switch; a name already off can still switch it back on', async () => {
    const express = require('express'), config = require('../server/config');
    const app = express(); app.use(require('cookie-parser')()); app.use(express.urlencoded({ extended: false }));
    app.use(require('../server/archive/pages').createLogRoutes({ config: { ...config, logsMine: { open: true, logOff: false } } }));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        assert.ok(!(await go('GET', '/logs/mine/twitch/loudfan', { jar: cookie, base })).text.includes('/logs/mine/twitch/loudfan/log'), 'no switch');
        assert.strictEqual((await sw('off', { base })).loc, '/logs/mine/twitch/loudfan');
        assert.strictEqual((await offRows()).length, 1, 'nothing switched');
        const r = await go('POST', '/logs/mine', { who: staff, base, form: { name: 'StaffFan', platform: 'kick' } });
        await relayLog('StaffFan', `here ${(/ov-claim-[A-Z2-9]{4}/.exec(r.text) || [])[0]}`, { platform: 'kick' });
        assert.ok((await go('GET', '/logs/mine/kick/stafffan', { who: staff, base })).text.includes('Switch the log off for this name'), 'staff see it');
        // A name switched off while it was open keeps its way back.
        await h.db.run("INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at) VALUES (0, 'twitch', 'loudfan', ?)", [ago(0)]);
        assert.ok((await go('GET', '/logs/mine/twitch/loudfan', { jar: cookie, base })).text.includes('Switch the log back on'));
        assert.match((await sw('on', { base })).loc, /done=on&n=1/);
        assert.ok(!(await go('GET', '/logs/mine/twitch/loudfan', { who: plain, base })).text.includes('/log"'), 'and nobody else');
        // "Back on" and "off" pressed at once: the way back must not become a way to switch it off again. The "on" write
        // waits until the "off" press has been checked, then both finish.
        await h.db.run("INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at) VALUES (0, 'twitch', 'loudfan', ?)", [ago(0)]);
        const database = require('../server/db/database'), { get, transaction } = database;
        let checks = 0, held = false, release, atWrite;
        const checked = new Promise((r) => { release = r; }), writing = new Promise((r) => { atWrite = r; });
        database.get = (sql, ...a) => get(sql, ...a).then((row) => { if (/^SELECT off_at FROM archive_name_offs/.test(sql) && ++checks === 2) release(); return row; });
        database.transaction = async (fn, o) => {
            if (!held && /setLog/.test(new Error().stack)) { held = true; atWrite(); await checked; }
            return transaction(fn, o);
        };
        try {
            const on = sw('on', { base });
            await writing;
            await sw('off', { base });
            release();
            assert.match((await on).loc, /done=on&n=1/);
        } finally { Object.assign(database, { get, transaction }); }
        assert.deepStrictEqual((await offRows()).filter((row) => !row.on_at), [], 'the log is on, and stays on');
    } finally { server.close(); }
});

t.run(() => h && h.close());
