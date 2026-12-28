'use strict';
const assert = require('node:assert/strict');
const { boot, suite } = require('./helpers');
const t = suite('viewer-realism-cohorts');
const PATH = '/internal/chat/viewer-realism/cohorts';
const sql = (time) => new Date(time).toISOString().replace('T', ' ').replace(/Z$/, '');
const now = () => Date.now();
let h, host, viewer, another, channel, stream, other, start, matching;
const auth = (cap = 'chat.messages.read', sub = 'svc:live') => h.serviceToken([cap], { sub });
const request = (path = matching, token = auth()) => h.http('GET', path, { token });
const prefs = (who, opted, resume = 0) => h.db.run(
    'INSERT INTO person_chat_memory_settings (user_id,opted_out,resume_after_id) VALUES (?,?,?) ON CONFLICT(user_id) DO UPDATE SET opted_out=excluded.opted_out,resume_after_id=excluded.resume_after_id',
    [who, opted, resume]);
const got = (r) => { assert.equal(r.status, 200, r.text); return r.body; };
const pair = (r) => { const { humans, bots } = got(r); return [humans.map(m => m.id), bots.map(m => m.id)]; };
const deny = (r, status) => {
    assert.equal(r.status, status, r.text);
    assert.match(r.headers.get('cache-control'), /private, no-store/);
    assert.match(r.headers.get('vary'), /Authorization/i);
    assert.equal(r.body.humans, undefined);
    assert.equal(r.body.bots, undefined);
};
let msgNo = 0;
async function row(message, o = {}) {
    const r = await h.db.run('INSERT INTO chat_messages (stream_id,channel_user_id,user_id,anon_id,username,message,message_type,is_global,is_deleted,is_filtered,source_platform,metadata,auto_delete_at,timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
        o.stream ?? stream, o.owner ?? host.id, o.user === undefined ? viewer.id : o.user, o.anon ?? null,
        o.name ?? viewer.username, message, o.type ?? 'chat', o.global ?? 0, o.deleted ?? 0, o.filtered ?? 0,
        o.platform ?? null, o.meta ?? null, o.expires ?? null, o.at ?? sql(now() - 3000),
    ]);
    return Number(r.lastInsertRowid);
}
async function posted(body = {}) {
    const r = await h.http('POST', '/internal/chat/messages', { token: auth('chat.message.send'), body: {
        key: 'fixture-viewer-' + ++msgNo, stream_id: stream, channel_user_id: host.id, username: 'Vibe',
        message: 'ordinary generated line', message_type: 'chat', is_global: false, source_platform: 'ai',
        metadata: { bot: 1, bot_id: 304, source: 'clone', thread_id: 'fixture-thread' }, ...body,
    } });
    assert.equal(r.status, 200, r.text);
    return Number(r.body.id);
}

t('boot actual internal service mount and a current synthetic broadcast', async () => {
    delete process.env.OV_CHAT_VIEWER_REALISM_READS;
    h = await boot();
    if (process.env.OV_TEST_STORE === 'pg') {
        const backend = await h.db.get('SELECT inet_server_addr()::text AS address');
        assert.equal(backend.address.split('/')[0], '127.0.0.1');
    }
    host = h.addUser('cohort_host', { role: 'streamer' });
    viewer = h.addUser('Vibe');
    another = h.addUser('cohort_other');
    channel = h.addChannel(host.id);
    stream = h.addStream(host.id, channel);
    other = h.addStream(host.id, channel);
    start = Math.floor((now() - 12000) / 1000) * 1000 + 123;
    h.live.streams.get(stream).started_at = sql(start);
    await h.ctx.sync();
    await h.ctx.ensureUsers([host.id, viewer.id, another.id]);
    await h.db.run('UPDATE ctx_streams SET started_at=?, is_live=1, ended_at=NULL, synced_at=? WHERE id=?', [sql(start), now(), stream]);
    matching = PATH + '?stream_id=' + stream + '&channel_user_id=' + host.id + '&started_at_ms=' + start;
});

t('only direct authorized Live; cold and all errors never return private data', async () => {
    deny(await request(), 503);
    process.env.OV_CHAT_VIEWER_REALISM_READS = '1';
    deny(await request(matching, null), 401);
    deny(await request(matching, auth('chat.stats.read')), 403);
    deny(await request(matching, auth('chat.messages.read', 'svc:network')), 403);
    deny(await request(matching + '&limit=501'), 400);
    deny(await request(matching + '&limit=1&limit=2'), 400);
    deny(await request(matching + '&toString=room'), 400);
    deny(await request(PATH + '?stream_id=' + stream + '&channel_user_id=' + host.id), 400);
    deny(await request(matching.replace('started_at_ms=' + start, 'started_at_ms=' + (start - 1))), 404);
    deny(await request(matching.replace('channel_user_id=' + host.id, 'channel_user_id=' + another.id)), 404);
    assert.deepEqual(got(await request()), { ok: true, stream_id: stream, channel_user_id: host.id, started_at_ms: start, humans: [], bots: [] });
});
let human1, human2, clone, ambient;
t('same-moment cohorts from the live Chat writer distinguish an ordinary Vibe name, clone and Voice', async () => {
    human1 = await row('synthetic native human called Vibe');
    human2 = await row('synthetic relay human', { user: null, platform: 'yt', name: '[YouTube] FixtureFan' });
    clone = await posted();
    ambient = await posted({ username: 'Neutral sample bot', metadata: { bot: 1, bot_id: 305, source: 'ambient' } });
    const moment = sql(now() - 500);
    for (const x of [human1, human2, clone, ambient]) await h.db.run('UPDATE chat_messages SET timestamp=? WHERE id=?', [moment, x]);
    await posted({ metadata: { source: 'vibe-voice' } });
    await row('old ambiguous producer', { user: null, name: 'legacy', platform: 'ai', meta: '{"bot":1,"bot_id":306,"source":"ambient"}' });
    await row('ordinary non-chat donation', { user: null, type: 'donation' });
    await row('unknown producer', { user: null, platform: 'unknown', name: 'sample' });
    await row('malformed metadata', { meta: '[' });
    await row('ambiguous producer marker', { meta: '{"bot_id":101}' });
    await row('ordinary channel owner', { user: host.id, name: host.username });
    await row('known excluded start edge', { at: sql(start - 1) });
    await row('other stream', { stream: other });
    await row('not the channel', { owner: another.id });
    await row('global copy', { global: 1 });
    await row('future timestamp', { at: sql(now() + 10000) });
    assert.deepEqual(pair(await request()), [[human2, human1], [ambient, clone]]);
    const out = got(await request(matching + '&limit=1'));
    assert.equal(out.humans[0].id, human2);
    assert.equal(out.humans[0].source_platform, 'youtube');
    assert.equal(out.bots[0].id, ambient);
    assert.deepEqual(out.bots[0].metadata, { bot: 1, bot_id: 305, source: 'ambient' });
    const cloneRow = got(await request()).bots.find(m => m.id === clone);
    assert.deepEqual(cloneRow.metadata, { bot: 1, bot_id: 304, source: 'clone' });
    assert.deepEqual(Object.keys(cloneRow).sort(), ['channel_user_id', 'id', 'message', 'message_type', 'metadata', 'source_platform', 'stream_id', 'timestamp', 'username']);
    assert.ok(!JSON.stringify(cloneRow).includes('fixture-thread'));
    assert.equal(out.humans.length, 1); assert.equal(out.bots.length, 1);
});
t('a receipt pending confirmed delivery is not verified, and later delivery can become verified', async () => {
    const value = await posted({ metadata: { bot: 1, bot_id: 401, source: 'ambient' } });
    const key = 'fixture-viewer-' + msgNo;
    await h.db.run("UPDATE chat_ingress_applied SET delivered=2 WHERE principal='svc:live' AND family='messages' AND key=?", [key]);
    assert.ok(!pair(await request())[1].includes(value));
    await h.db.run("UPDATE chat_ingress_applied SET delivered=1 WHERE principal='svc:live' AND family='messages' AND key=?", [key]);
    assert.ok(pair(await request())[1].includes(value));
});
t('one snapshot sees current preference, edits, deletion, moderation, relay policy and expiry together', async () => {
    const escapedHistory = await row('ordinary intentionally forgotten line', { user: another.id });
    const editable = await row('ordinary prior content', { user: another.id, name: another.username });
    const expiring = await row('ordinary ephemeral line', { user: another.id, name: another.username, expires: sql(now() + 60000) });
    const deletedBot = await posted({ metadata: { bot: 1, bot_id: 707, source: 'ambient' } });
    const moderated = await row('ordinary moderation fixture', { user: another.id, name: another.username });
    const get = h.db.get;
    let entered, release, reads = 0;
    const waiting = new Promise(resolve => { entered = resolve; });
    const proceed = new Promise(resolve => { release = resolve; });
    h.db.get = async (...args) => {
        if (args[0].includes('classified AS (')) { reads++; entered(); await proceed; }
        return await get(...args);
    };
    const pending = request();
    try {
        await Promise.race([waiting, pending.then(r => assert.fail('returned before the one snapshot: ' + r.status))]);
        await prefs(viewer.id, 1);
        await prefs(another.id, 0, escapedHistory);
        await h.db.run("UPDATE chat_messages SET message='new eligible words' WHERE id=?", [editable]);
        await h.db.run('UPDATE chat_messages SET is_deleted=1 WHERE id=?', [deletedBot]);
        await h.db.run('UPDATE chat_messages SET is_filtered=1 WHERE id=?', [moderated]);
        await h.db.run('UPDATE chat_messages SET auto_delete_at=? WHERE id=?', [sql(now() - 1000), expiring]);
        await h.db.run('INSERT INTO hidden_relay_users (channel_id,platform,external_username) VALUES (?,?,?)', [channel, 'youtube', 'fixturefan']);
    } finally { h.db.get = get; release(); }
    const out = got(await pending);
    assert.equal(reads, 1);
    assert.equal(out.humans.find(m => m.id === editable)?.message, 'new eligible words');
    assert.ok([human1,human2,escapedHistory,expiring,moderated,deletedBot].every(id => [...out.humans, ...out.bots].every(m => m.id !== id)));
    // New rows after re-consent are allowed; the forgotten boundary never comes back.
    const fresh = await row('ordinary new consented content', { user: another.id, name: another.username });
    assert.ok(pair(await request())[0].includes(fresh));
    assert.ok(got(await request('/internal/chat/messages?stream_id=' + stream)).messages.some(m => m.id === human1), 'ordinary history is unchanged');
});
t('stale/missing/ended scope and outage never return last good; recovery needs a fresh policy read', async () => {
    await h.db.run('UPDATE ctx_streams SET synced_at=NULL WHERE id=?', [stream]);
    deny(await request(), 503);
    await h.db.run('UPDATE ctx_streams SET synced_at=? WHERE id=?', [now() - 31000, stream]);
    deny(await request(), 503);
    await h.db.run('UPDATE ctx_streams SET synced_at=?, ended_at=ov_now() WHERE id=?', [now(), stream]);
    deny(await request(), 404);
    await h.db.run('UPDATE ctx_streams SET ended_at=NULL WHERE id=?', [stream]);
    const get = h.db.get;
    h.db.get = async (...args) => {
        if (args[0].includes('classified AS (')) throw new Error('Synthetic DB read failure');
        return await get(...args);
    };
    try { deny(await request(), 503); }
    finally { h.db.get = get; }
    assert.equal(got(await request()).stream_id, stream);
});
t('close', async () => { delete process.env.OV_CHAT_VIEWER_REALISM_READS; await h.close(); });
t.run();
