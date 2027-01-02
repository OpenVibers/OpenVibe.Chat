'use strict';
/**
 * "Your lines in the log" (/logs/mine) over HTTP: a stranger with no account types a relayed name, gets a code, posts it
 * from that name (the relay's log action), the page learns it is proven, and the person takes one line, then all lines
 * out, and puts them back within a day. A code from another name or place, an old code, a code used twice and a second
 * person for the same name prove nothing. The code is never written to the log. Off by default: staff only.
 */
const assert = require('assert');
const { execFileSync } = require('child_process');
const path = require('path');
const { boot, suite } = require('./helpers');

const t = suite('archive-mine');
const SITE = 'https://openvibe.chat';
const day = (n) => new Date(Date.now() - n * 86400e3).toISOString().slice(0, 10);
let h, staff, plain, refs = [], otherRef, code, cookie;

const go = async (method, p, { who = null, form = null, jar = null, origin = SITE, base = null } = {}) => {
    const r = await fetch(`${base || h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(origin && method === 'POST' ? { origin } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
            ...(who ? { authorization: `Bearer ${who.token}`, cookie: `ov_token=${who.token}` } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', setCookie: r.headers.get('set-cookie') || '', cache: r.headers.get('cache-control') || '', text: await r.text() };
};
const relayLog = (username, message, platform = 'twitch', at = `${day(5)}T12:00:00Z`) => h.http('POST', '/internal/chat/moderation', {
    token: h.serviceToken(['chat.moderation.write']),
    body: { key: `log:${Math.random()}`, action: 'relay-log', platform, channel: '9747', channel_name: 'Desk Stream', username, message, sent_at: at } });
const state = async (jar, name = 'LoudFan') => JSON.parse((await go('GET', `/logs/mine/state?platform=twitch&name=${name}`, { jar })).text).state;
const codeOf = (html) => (/ov-claim-[A-Z2-9]{4}/.exec(html) || [])[0];
const jarOf = (r) => (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec(r.setCookie) || [])[0];
const visible = async (ref) => (await go('GET', `/logs/m/${ref}`)).status === 200;

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE: '1' } });
    staff = h.addUser('staffperson', { role: 'admin' });
    plain = h.addUser('plainperson', { role: 'user', subject: `usr_${'A'.repeat(26)}` });
    for (const [i, words] of ['orchid one', 'orchid two', 'orchid three'].entries()) await relayLog('LoudFan', words, 'twitch', `${day(3)}T12:0${i}:00Z`);
    await relayLog('OtherFan', 'orchid from another person', 'twitch', `${day(4)}T12:00:00Z`);
    refs = (await h.db.all("SELECT id FROM relay_log WHERE username_key = 'loudfan' ORDER BY id")).map((r) => `l${r.id}`);
    otherRef = `l${(await h.db.get("SELECT id FROM relay_log WHERE username_key = 'otherfan'")).id}`;
    assert.strictEqual(refs.length, 3);
});

t('on by default; switched off, only staff reach it, and nobody else sees a link to it', async () => {
    const env = { ...process.env }; delete env.CHAT_LOGS_MINE;
    const dflt = JSON.parse(execFileSync(process.execPath, ['-e', "process.stdout.write(JSON.stringify(require('./server/config').logsMine))"], { cwd: path.join(__dirname, '..'), env }).toString());
    assert.deepStrictEqual(dflt, { open: true, logOff: false, rooms: false });
    const express = require('express'), config = require('../server/config');
    const app = express(); app.use(require('cookie-parser')()); app.use(express.urlencoded({ extended: false }));
    app.use(require('../server/archive/pages').createLogRoutes({ config: { ...config, logsMine: { open: false } } }));
    app.use((req, res) => res.status(404).send('not found'));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        for (const who of [null, plain]) {
            assert.strictEqual((await go('GET', '/logs/mine', { who, base })).status, 404);
            assert.strictEqual((await go('POST', '/logs/mine', { who, base, form: { name: 'LoudFan', platform: 'twitch' } })).status, 404);
            assert.ok(!(await go('GET', `/logs/m/${refs[0]}`, { who, base })).text.includes('/logs/mine'), 'no link to a page that is not there');
        }
        assert.strictEqual((await go('GET', '/logs/mine', { who: staff, base })).status, 200);
        assert.ok((await go('GET', `/logs/m/${refs[0]}`, { who: staff, base })).text.includes('/logs/mine?platform=twitch&amp;name=LoudFan'));
    } finally { server.close(); }
});

t('"It is mine" on a relayed line opens the page with the name filled in; the other reasons stay a request', async () => {
    const line = (await go('GET', `/logs/m/${refs[0]}`)).text;
    assert.ok(line.includes(`/logs/mine?platform=twitch&amp;name=LoudFan&amp;ref=${refs[0]}`));
    assert.ok(!line.includes('value="mine"') && line.includes('value="about_me"') && line.includes('value="illegal"'));
    const page = await go('GET', `/logs/mine?platform=twitch&name=LoudFan&ref=${refs[0]}`);
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('value="LoudFan"') && /value="twitch" checked/.test(page.text));
});

t('a stranger gets a code; a code from another name or another place proves nothing', async () => {
    assert.strictEqual((await go('POST', '/logs/mine', { origin: 'https://evil.example', form: { name: 'LoudFan', platform: 'twitch' } })).status, 403);
    const r = await go('POST', '/logs/mine', { form: { name: 'LoudFan', platform: 'twitch' } });
    assert.strictEqual(r.status, 200);
    code = codeOf(r.text); cookie = jarOf(r);
    assert.ok(code && cookie, 'a code and the browser key');
    assert.ok(/30 minutes/.test(r.text) && r.text.includes('data-mine-wait="/logs/mine/state?platform=twitch&amp;name=LoudFan"'));
    assert.ok(!r.text.match(/(href|action|data-mine-[a-z]+)="[^"]*ov-claim/i), 'the code is in no address');
    assert.strictEqual(await state(cookie), 'waiting');
    assert.strictEqual(await state(null), 'none', 'nobody else learns anything');
    await relayLog('OtherFan', `mine ${code}`);
    await relayLog('LoudFan', `mine ${code}`, 'kick');
    assert.strictEqual(await state(cookie), 'waiting');
});

t('the code from exactly that name proves it, is never logged, and the page shows that name\'s lines', async () => {
    await relayLog('LoudFan', `here is ${code}`);
    assert.strictEqual(await state(cookie), 'proven');
    await relayLog('LoudFan', `again ${code}`);
    const logged = await h.db.all('SELECT message FROM relay_log WHERE platform = ? AND username_key = ? AND message ILIKE ?', ['twitch', 'loudfan', '%ov-claim%']);
    assert.strictEqual(logged.length, 0, 'the code from the name is never in the log, the first time or the second');
    const page = await go('GET', '/logs/mine/twitch/loudfan', { jar: cookie });
    assert.strictEqual(page.status, 200);
    assert.strictEqual(page.cache, 'no-store', 'the owner\'s page (their lines, their AI notes) is kept by no cache, not even this browser\'s');
    assert.strictEqual((await go('GET', '/logs/mine', { jar: cookie })).cache, 'no-store', 'the list of a person\'s names is never kept');
    for (const ref of refs) assert.ok(page.text.includes(`value="${ref}"`), ref);
    assert.ok(!page.text.includes(`value="${otherRef}"`) && !page.text.includes('another person'));
    const stranger = await go('GET', '/logs/mine/twitch/loudfan');
    assert.ok(/Prove this name first/.test(stranger.text) && !stranger.text.includes('orchid'));
});

t('second proof goes to staff for verified and pending names without replacing either claim', async () => {
    const queue = () => go('GET', '/logs/mine/reviews', { who: staff });
    const issue = name => go('POST', '/logs/mine', { form: { name, platform: 'twitch' } });
    const first = await issue('NewFan');
    assert.ok(codeOf(first.text));
    for (const name of ['loudfan', 'newfan']) {
        const incumbent = () => h.db.get('SELECT * FROM relay_name_claims WHERE platform = ? AND name_key = ?', ['twitch', name]);
        const before = await incumbent();
        const r = await issue(name);
        assert.strictEqual(r.status, 200, 'offer a separate proof rather than refusing the request');
        assert.strictEqual(r.cache, 'no-store');
        const review = (r.text.match(/ov-review-[A-F0-9]{12}/) || [])[0];
        assert.ok(review && !codeOf(r.text));
        assert.ok(!(await queue()).text.includes('data-review-name="' + name + '"'), 'issuing is not proof');
        await relayLog(name, review);
        await relayLog(name, review);
        const pending = await queue();
        assert.strictEqual(pending.status, 200);
        assert.strictEqual(pending.cache, 'no-store');
        assert.strictEqual(pending.text.split('data-review-name="' + name + '"').length - 1, 1);
        assert.ok(!pending.text.includes(review));
        assert.strictEqual((await go('GET', '/logs/mine/reviews', { who: plain })).status, 404);
        assert.ok(!(await go('GET', '/logs/mine', { who: plain })).text.includes('Waiting for staff review'));
        assert.ok((await go('GET', '/logs/mine', { jar: jarOf(r) })).text.includes('Waiting for staff review'));
        assert.deepStrictEqual(await incumbent(), before);
        assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM relay_log WHERE message = ?', [review])).n), 0);
        const entry = await h.db.get('SELECT id FROM relay_name_reviews WHERE name_key = ?', [name]);
        const close = await go('POST', '/logs/mine/reviews/' + entry.id + '/close', { who: staff, form: {} });
        assert.strictEqual(close.status, 303);
        await relayLog(name, review);
        assert.ok(!(await queue()).text.includes('data-review-name="' + name + '"'));
        assert.deepStrictEqual(await incumbent(), before);
    }
});

t('an old code proves nothing', async () => {
    const r = await go('POST', '/logs/mine', { form: { name: 'SlowFan', platform: 'twitch' } });
    const old = codeOf(r.text), jar = jarOf(r);
    await h.db.run("UPDATE relay_name_claims SET expires_at = ? WHERE name_key = 'slowfan'", [new Date(Date.now() - 60e3).toISOString()]);
    await relayLog('SlowFan', `late ${old}`);
    assert.strictEqual(await state(jar, 'SlowFan'), 'expired');
    assert.match((await go('GET', '/logs/mine', { jar })).text, /slowfan <span>The code ran out<\/span>/);
});

t('one line out: gone from the line page, the person page, the search and the API; nobody else can do it', async () => {
    assert.strictEqual((await go('POST', '/logs/mine/twitch/loudfan/remove', { form: { ref: refs[1] } })).loc, '/logs/mine/twitch/loudfan', 'without the key nothing happens');
    assert.strictEqual((await go('POST', '/logs/mine/twitch/loudfan/remove', { jar: cookie, origin: 'https://evil.example', form: { ref: refs[1] } })).status, 403);
    assert.ok(await visible(refs[1]));
    assert.match((await go('POST', '/logs/mine/twitch/loudfan/remove', { jar: cookie, form: { ref: otherRef } })).loc, /done=none/, 'another name\'s line is not yours');
    assert.ok(await visible(otherRef));
    assert.match((await go('POST', '/logs/mine/twitch/loudfan/remove', { jar: cookie, form: { ref: refs[0] } })).loc, /done=out&n=1/);
    assert.ok(!await visible(refs[0]));
    for (const p of ['/logs/u/LoudFan?platform=twitch', '/logs/search?q=orchid', `/logs/relay/twitch/${day(3)}`]) assert.ok(!new RegExp(`/logs/m/${refs[0]}["#?]`).test((await go('GET', p)).text), p);
    assert.strictEqual((await go('GET', `/api/v1/archive/messages/${refs[0]}`)).status, 404);
    assert.ok(await visible(refs[1]) && await visible(refs[2]));
});

t('all lines out leaves the sitemap; a second press takes nothing', async () => {
    assert.ok((await go('GET', '/logs/sitemap.xml')).text.includes(`/logs/relay/twitch/${day(3)}`));
    // Somebody also asked a person to take the third line out; that request is decided after the owner took it out.
    assert.match((await go('POST', `/logs/m/${refs[2]}/request-removal`, { form: { reason: 'about_me' } })).loc, /removal=requested/);
    const removal = require('../server/archive/removal').createRemovalRequests({});
    const revision = await removal.sitemapRevision();
    assert.match((await go('POST', '/logs/mine/twitch/loudfan/remove', { jar: cookie, form: { all: '1' } })).loc, /done=out&n=2/);
    assert.notStrictEqual(await removal.sitemapRevision(), revision, 'a sitemap build in flight is fenced off by the change');
    const asked = await h.db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [refs[2]]);
    assert.strictEqual((await removal.decide(asked.id, 'remove', { by: 'mod' })).status, 'removed');
    assert.match((await go('POST', '/logs/mine/twitch/loudfan/remove', { jar: cookie, form: { all: '1' } })).loc, /done=none/);
    for (const ref of refs) assert.ok(!await visible(ref));
    const map = (await go('GET', '/logs/sitemap.xml')).text;
    assert.ok(!map.includes(`/logs/relay/twitch/${day(3)}`) && map.includes(`/logs/relay/twitch/${day(4)}`));
    assert.ok(await visible(otherRef));
});

t('undo puts a batch back for a day, once; a moderator\'s removal and an older batch stay out', async () => {
    const page = (await go('GET', '/logs/mine/twitch/loudfan', { jar: cookie })).text;
    const batches = [...page.matchAll(/name="batch" value="([0-9a-f-]{36})"/g)].map((m) => m[1]);
    assert.strictEqual(batches.length, 2, 'two presses, two batches');
    assert.strictEqual((await go('POST', `/logs/mine/twitch/loudfan/undo`, { form: { batch: batches[0] } })).loc, '/logs/mine/twitch/loudfan', 'nobody else can put it back');
    assert.match((await go('POST', '/logs/mine/twitch/loudfan/undo', { jar: cookie, form: { batch: batches[0] } })).loc, /done=back&n=1/);
    assert.match((await go('POST', '/logs/mine/twitch/loudfan/undo', { jar: cookie, form: { batch: batches[0] } })).loc, /done=back&n=0/, 'twice puts back nothing more');
    assert.ok(await visible(refs[1]) && !await visible(refs[0]));
    assert.ok(!await visible(refs[2]), 'a line a moderator removed stays out');
    assert.ok((await go('GET', '/logs/sitemap.xml')).text.includes(`/logs/relay/twitch/${day(3)}`));
    // A day and an hour later: the clock moved on for the other batch.
    const aged = new Date(Date.now() - 25 * 3600e3).toISOString();
    await h.db.run('UPDATE relay_log SET archive_removed_at = ? WHERE id = ?', [aged, Number(refs[0].slice(1))]);
    await h.db.run('UPDATE archive_self_removals SET removed_at = ? WHERE batch = ?', [aged, batches[1]]);
    assert.ok(!(await go('GET', '/logs/mine/twitch/loudfan', { jar: cookie })).text.includes(batches[1]), 'no longer offered');
    assert.match((await go('POST', '/logs/mine/twitch/loudfan/undo', { jar: cookie, form: { batch: batches[1] } })).loc, /done=back&n=0/);
    assert.ok(!await visible(refs[0]));
});

t('a claim taken back while the lines were read takes nothing out', async () => {
    await h.db.run("INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at, verified_at) VALUES ('twitch', 'otherfan', 'key:gone', 'x', ?, ?)",
        [new Date(Date.now() + 60e3).toISOString(), new Date().toISOString()]);
    const archive = require('../server/archive/archive').createChatArchive(h.db);
    const slow = { ...archive, messages: async (o) => { const page = await archive.messages(o); await h.db.run("DELETE FROM relay_name_claims WHERE subject_id = 'key:gone'"); return page; } };
    const out = await require('../server/archive/mine').createMine({ archive: slow }).remove('key:gone', 'twitch', 'otherfan', { all: true });
    assert.deepStrictEqual(out, { ok: false, error: 'claim' });
    assert.ok(await visible(otherRef));
});

t('with an account the claim is the person\'s; a guest name and YouTube say plainly they cannot be proven', async () => {
    const r = await go('POST', '/logs/mine', { who: plain, form: { name: 'AcctFan', platform: 'kick' } });
    assert.ok(codeOf(r.text));
    assert.strictEqual((await h.db.get("SELECT subject_id FROM relay_name_claims WHERE name_key = 'acctfan'")).subject_id, plain.subject_id);
    for (const platform of ['guest', 'youtube']) {
        const g = await go('POST', '/logs/mine', { form: { name: 'guest-4821', platform, ref: refs[1] } });
        assert.strictEqual(g.status, 200);
        assert.ok(/cannot be proven/.test(g.text) && g.text.includes(`/logs/m/${refs[1]}#request-removal`) && !codeOf(g.text));
    }
});

t('a public global chat line stored as Live labels it ("[Kick] Name") is listed, counted and taken out with the name\'s other lines', async () => {
    const at = `${day(2)}T10:00:00Z`;
    await h.db.run(`INSERT INTO chat_messages (id, stream_id, username, message, message_type, is_global, source_platform, timestamp)
        VALUES (990001, NULL, '[Kick] CopyFan', 'tulip in global chat', 'chat', 1, 'kick', ?)`, [at]);
    await relayLog('CopyFan', 'tulip on the relay', 'kick');
    assert.ok(await visible('c990001'), 'the labelled line is public');
    const r = await go('POST', '/logs/mine', { form: { name: 'CopyFan', platform: 'kick' } });
    const jar = jarOf(r);
    await relayLog('CopyFan', `proof ${codeOf(r.text)}`, 'kick');
    const page = (await go('GET', '/logs/mine/kick/copyfan', { jar })).text;
    assert.ok(page.includes('value="c990001"'), 'the labelled chat line is offered');
    assert.match(page, /2 lines in the public log/);
    assert.match((await go('POST', '/logs/mine/kick/copyfan/remove', { jar, form: { all: '1' } })).loc, /done=out&n=2/);
    assert.ok(!await visible('c990001'), '"take out all" takes the labelled line out too');
});

t('a key in use is renewed on each visit, so the browser does not drop it 30 days after it was made', async () => {
    for (const p of ['/logs/mine', '/logs/mine/twitch/loudfan', '/logs/mine/state?platform=twitch&name=LoudFan']) {
        const r = await go('GET', p, { jar: cookie });
        assert.ok(r.setCookie.includes(cookie) && /Max-Age=2592000/.test(r.setCookie) && /HttpOnly/.test(r.setCookie) && /Path=\/logs\/mine/.test(r.setCookie), p);
    }
    assert.ok(!(await go('GET', '/logs/mine')).setCookie.includes('ov_logs_key'), 'a visit without a key gets none');
});

t('codes are rate-limited per address', async () => {
    let last;
    for (let i = 0; i < 12 && (!last || last.status !== 429); i++) last = await go('POST', '/logs/mine', { form: { name: `Many${i}`, platform: 'twitch' } });
    assert.strictEqual(last.status, 429);
});

t.run(() => h && h.close());
