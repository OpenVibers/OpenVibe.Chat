'use strict';
/**
 * Plan card 44 (CHAT-UX-02): relay continuity on the ordinary signed-in path. Live's bridge relays three Twitch lines into
 * a stream's chat (mirrored to Global): a real one, one from a name the channel hid, and one already past its expiry. A
 * signed-in member must see only the real line, labelled as a Twitch line said in that streamer's room, everywhere it
 * can show up: the live sockets (the stream room Live's chat uses, and Global), the Global page on openvibe.chat and in
 * Live's frame, and the history API (stream, channel, Global page and cursor read).
 *   node test/relay-history-continuity.test.js
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const t = suite('relay-history-continuity');

const RUN = `${process.pid}${Date.now() % 100000}`;
const TEXT = { native: `native line ${RUN}`, real: `real relay ${RUN}`, hidden: `hidden relay ${RUN}`, expired: `expired relay ${RUN}` };
const ours = (m) => m && typeof m.message === 'string' && m.message.endsWith(` ${RUN}`);
const which = (m) => Object.keys(TEXT).find((k) => TEXT[k] === m.message);
let h, viewer, streamer, channelId, streamId, globalRoom, streamRoom;
const ids = {};

const send = (key, body) => h.http('POST', '/internal/chat/messages', {
    body: { key: `p44-relay:${key}:${RUN}`, stream_id: streamId, mirror: true, message: TEXT[key], ...body },
    token: h.serviceToken(['chat.message.send']),
});
// A retired line keeps only its settlement metadata (id, room, type, time, expiry, the deletion): every other column
// is empty, and nothing it said (text, name, metadata, edits) is left anywhere in the row.
const RETIRED_KEEPS = ['id', 'stream_id', 'channel_user_id', 'is_global', 'message_type', 'is_filtered', 'timestamp', 'auto_delete_at', 'is_deleted', 'deleted_at'];
async function holdsOnlySettlement(id, said, label) {
    const row = await h.db.get('SELECT * FROM chat_messages WHERE id = ?', [id]);
    assert.ok(row, `${label}: the settlement row is kept`);
    assert.strictEqual(Number(row.is_deleted), 1, `${label}: retired`);
    for (const [col, v] of Object.entries(row)) {
        if (RETIRED_KEEPS.includes(col)) continue;
        const empty = v == null || v === '' || v === '[]' || (Array.isArray(v) && v.length === 0);
        assert.ok(empty, `${label}: ${col} is cleared (${JSON.stringify(v)})`);
    }
    const text = JSON.stringify(row);
    for (const x of said) assert.ok(!text.includes(x), `${label}: ${JSON.stringify(x)} is not kept`);
}
const page = (cookie) => fetch(`${h.base}/`, { redirect: 'manual', headers: { cookie } })
    .then(async (r) => ({ status: r.status, text: await r.text() }));

t('boot: a signed-in member in a stream room and in Global', async () => {
    h = await boot();
    viewer = h.addUser('p44viewer', { display_name: 'P44 Viewer' });
    streamer = h.addUser('p44streamer', { role: 'streamer', display_name: 'P44 Streamer' });
    for (const u of [streamer, viewer]) await h.ctx.upsertUser(h.live.users.get(u.id));
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId, { title: 'Relay fixture' });
    await h.ctx.sync();
    await h.db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username, action, created_by) VALUES (?, 'twitch', 'HiddenGuy', 'hide', ?)", [channelId, streamer.id]);

    globalRoom = await h.ws({ token: viewer.token });
    globalRoom.sendJson({ type: 'join', token: viewer.token });
    await globalRoom.next((m) => m.type === 'auth');
    streamRoom = await h.ws({ token: viewer.token, stream: streamId });
    streamRoom.sendJson({ type: 'join', streamId, token: viewer.token });
    await streamRoom.next((m) => m.type === 'auth');

    // The controls first, so the real line arriving proves they had their turn.
    const past = new Date(Date.now() - 60000).toISOString();
    for (const [key, body] of [
        ['native', { user_id: viewer.id, username: viewer.username }],
        ['hidden', { username: '[Twitch] HiddenGuy', source_platform: 'twitch' }],
        ['expired', { username: '[Twitch] OldGuy', source_platform: 'twitch', auto_delete_at: past }],
        ['real', { username: '[Twitch] RealGuy', source_platform: 'twitch' }],
    ]) {
        const r = await send(key, body);
        assert.strictEqual(r.status, 200, `${key}: ${r.text}`);
        ids[key] = Number(r.body.id);
    }
});

t('live: only the real relay reaches the stream room and Global, with its Twitch label', async () => {
    const inRoom = await streamRoom.next((m) => m.type === 'chat' && m.message === TEXT.real);
    const inGlobal = await globalRoom.next((m) => m.type === 'chat' && m.message === TEXT.real);
    await h.settle(streamRoom, globalRoom);
    for (const [name, ws] of [['stream room', streamRoom], ['Global', globalRoom]]) {
        const got = ws.all.filter((m) => m.type === 'chat' && ours(m)).map(which);
        assert.deepStrictEqual(got, ['native', 'real'], `${name} gets the native and the real relay line only (${JSON.stringify(got)})`);
    }
    for (const frame of [inRoom, inGlobal]) {
        assert.strictEqual(frame.id, ids.real);
        assert.strictEqual(frame.source_platform, 'twitch');
        assert.strictEqual(frame.username, '[Twitch] RealGuy');
    }
    assert.strictEqual(inGlobal.stream_channel, streamer.username, 'the Global copy says whose room it was said in');
});

t('history API: stream, channel, Global page and cursor read carry only the real relay', async () => {
    const reads = [
        `/api/chat/${streamId}/history?limit=100`,
        `/api/chat/channel/${streamer.id}/history?limit=100`,
        '/api/chat/global/history?limit=100',
        `/api/chat/global/history?after_id=${ids.native - 1}&limit=100`,
        `/api/chat/${streamId}/history?after_id=${ids.native - 1}&limit=100`,
    ];
    for (const path of reads) {
        const r = await h.http('GET', path, { token: viewer.token });
        assert.strictEqual(r.status, 200, `${path}: ${r.text}`);
        const rows = r.body.messages.filter(ours);
        assert.deepStrictEqual(rows.map(which).sort(), ['native', 'real'], `${path}: ${JSON.stringify(rows.map(which))}`);
        const real = rows.find((m) => m.message === TEXT.real);
        assert.strictEqual(Number(real.id), ids.real, path);
        assert.strictEqual(real.source_platform, 'twitch', `${path}: the source label`);
        assert.strictEqual(real.username, '[Twitch] RealGuy', path);
        assert.strictEqual(real.stream_channel || real.source_channel, streamer.username, `${path}: the room it was said in`);
    }
});

t('Global page, on its own and in Live\'s frame: the real relay with its Twitch mark and room name only', async () => {
    const embed = `ov_embed=${encodeURIComponent('https://openvibe.live')}; `;
    for (const [name, cookie] of [['openvibe.chat', ''], ['Live frame', embed]]) {
        const r = await page(`${cookie}ov_token=${viewer.token}`);
        assert.strictEqual(r.status, 200, `${name}: ${r.text.slice(0, 200)}`);
        if (cookie) assert.ok(!r.text.includes('Sign in with OpenVibe</a> to chat'), 'the framed page is signed in');
        for (const gone of ['hidden', 'expired']) assert.ok(!r.text.includes(TEXT[gone]), `${name}: the ${gone} relay line is not drawn`);
        const row = r.text.split('<li class="oc-msg"').find((x) => x.includes(TEXT.real));
        assert.ok(row, `${name}: the real relay line is drawn`);
        assert.match(row, new RegExp(`^ data-id="${ids.real}"`), name);
        assert.match(row, /data-relay-id="twitch:realguy"/, `${name}: keyed as a Twitch relay`);
        assert.match(row, /title="From Twitch"/, `${name}: the Twitch mark`);
        // Global draws a run of one room's lines under that room's name ("in P44 Streamer’s room").
        const group = r.text.split('<li class="oc-global-room"').find((x) => x.includes(TEXT.real));
        assert.ok(group, `${name}: the real relay line sits in its room's group`);
        assert.match(group, /^ data-room-owner="[^"]*" data-room-subject="[^"]*" data-room-label="P44 Streamer">/, `${name}: the room it was said in`);
        assert.ok(group.includes('in P44 Streamer’s room</a>') || group.includes('in P44 Streamer’s room</span>'), `${name}: the room is named`);
    }
});

// One expiry for every reader: the save stores it once as the UTC ISO instant, the live fanout reads that value,
// a line already past it takes no welcome and emits no created event (its request still settles), and the sweep
// retires a due ISO expiry on the day it falls due without retiring a later one early.
t('current-expired-and-settlement-controls: one normalized expiry for publication, welcome, retirement and deferred readers', async () => {
    const svc = h.serviceToken(['chat.message.send']);
    const post = (key, body) => h.http('POST', '/internal/chat/messages', {
        body: { key: `p44-expiry:${key}:${RUN}`, stream_id: streamId, mirror: true, ...body }, token: svc,
    });
    const late = `[Twitch] LateGuy${RUN}`;
    const created = async (id) => (await h.db.all("SELECT envelope FROM service_outbox WHERE envelope->>'event_type' = 'chat.message.created'"))
        .some((r) => Number(r.envelope.payload.message_id) === Number(id));

    // Settlement: an already-expired relay line answers 200 with its id, settles, and a retry answers the same.
    const expiredBody = { username: late, source_platform: 'twitch', message: `late expired ${RUN}`, auto_delete_at: new Date(Date.now() - 60e3).toISOString() };
    const first = await post('expired', expiredBody);
    assert.strictEqual(first.status, 200, first.text);
    assert.strictEqual(first.body.first_chat, false, 'an expired line takes no first-chat welcome');
    const again = await post('expired', expiredBody);
    assert.strictEqual(again.status, 200, again.text);
    assert.deepStrictEqual(again.body, first.body, 'the retry answers the settled result');
    const applied = await h.db.get("SELECT delivered, result FROM chat_ingress_applied WHERE family = 'messages' AND key = ?", [`p44-expiry:expired:${RUN}`]);
    assert.strictEqual(Number(applied.delivered), 1, 'the expired line settles as delivered');
    assert.deepStrictEqual(Object.keys(JSON.parse(applied.result)).sort(), ['channel_user_id', 'first_chat', 'id', 'stream_id'], 'the settlement record keeps the answer only');
    // Data minimization: nothing the expired line said is stored, only what the settlement answers from.
    await holdsOnlySettlement(first.body.id, [`late expired ${RUN}`, late, 'LateGuy'], 'an already-expired ingress line');
    await holdsOnlySettlement(ids.expired, [TEXT.expired, 'OldGuy'], 'the boot fixture\'s expired relay line');
    const kept = await h.db.get('SELECT stream_id, channel_user_id FROM chat_messages WHERE id = ?', [first.body.id]);
    assert.deepStrictEqual([Number(kept.stream_id), Number(kept.channel_user_id)], [Number(first.body.stream_id), Number(first.body.channel_user_id)], 'the room the settlement names is kept');
    assert.strictEqual(await created(first.body.id), false, 'no chat.message.created carries an expired line to Events');

    // Current line from the same relay name, with an offset expiry: the welcome is still unused, the row and the
    // live frame carry the one normalized UTC instant, and the created event goes out.
    const future = new Date(Math.ceil(Date.now() / 1000) * 1000 + 3600e3);
    const offset = new Date(future.getTime() + 2 * 3600e3).toISOString().slice(0, 19) + '+02:00';
    const current = await post('current', { username: late, source_platform: 'twitch', message: `late current ${RUN}`, auto_delete_at: offset, metadata: { note: `late meta ${RUN}` } });
    assert.strictEqual(current.status, 200, current.text);
    assert.strictEqual(current.body.first_chat, true, 'the first visible line gets the welcome');
    const frame = await streamRoom.next((m) => m.type === 'chat' && m.message === `late current ${RUN}`);
    assert.strictEqual(frame.auto_delete_at, future.toISOString(), 'the live frame carries the normalized expiry');
    assert.strictEqual((await h.db.getChatMessageById(current.body.id)).auto_delete_at, future.toISOString(), 'stored as the UTC ISO instant');
    assert.strictEqual(await created(current.body.id), true, 'a current line is announced');
    await h.settle(streamRoom, globalRoom);
    for (const ws of [streamRoom, globalRoom]) assert.ok(!ws.all.some((m) => m.type === 'chat' && m.message === `late expired ${RUN}`), 'the expired line is never pushed');

    // An expiry the database cannot read is refused rather than stored.
    const rfc = await post('rfc', { username: late, source_platform: 'twitch', message: `late rfc ${RUN}`, auto_delete_at: future.toUTCString() });
    assert.strictEqual(rfc.status, 400, rfc.text);

    // Retirement: an ISO expiry that fell due a moment ago is swept now; a later time today in the older
    // 'YYYY-MM-DD HH:MM:SS' shape is not swept early.
    await h.db.run('UPDATE chat_messages SET auto_delete_at = ? WHERE id = ?', [new Date(Date.now() - 2000).toISOString(), current.body.id]);
    // What a retiring line may carry beyond its text: an earlier edit, a link card, mentions and a Global file.
    await h.db.run(`UPDATE chat_messages SET edit_history = ?::jsonb, edited_at = ov_now(), card = ?, mentions = ?::jsonb, reply_to_id = ? WHERE id = ?`,
        [JSON.stringify([{ message: `late before edit ${RUN}` }]), JSON.stringify({ url: `https://example.com/${RUN}` }), JSON.stringify([{ subject: `usr_${RUN}` }]), ids.native, current.body.id]);
    await h.db.run(`INSERT INTO global_message_attachments (message_id, attachment_id, owner_subject, name, mime, kind) VALUES (?, ?, ?, ?, 'image/png', 'image')`,
        [current.body.id, `att_${RUN}`, `usr_${RUN}`, `late file ${RUN}.png`]);
    const notYet = Number((await h.db.saveChatMessage({ stream_id: streamId, username: late, source_platform: 'twitch', message: `late later ${RUN}`, message_type: 'chat' })).lastInsertRowid);
    await h.db.run('UPDATE chat_messages SET auto_delete_at = ? WHERE id = ?', [h.sqliteNow(3600e3), notYet]);
    const swept = (await h.db.deleteExpiredChatMessages(500)).map((r) => Number(r.id));
    assert.ok(swept.includes(Number(current.body.id)), `a due ISO expiry is retired (${JSON.stringify(swept)})`);
    assert.ok(!swept.includes(Number(first.body.id)), 'the already-expired line was stored retired; the sweep has nothing left of it');
    // Retirement keeps only the settlement metadata: the text, name, metadata, edits, card, mentions and files are gone.
    await holdsOnlySettlement(current.body.id, [`late current ${RUN}`, `late meta ${RUN}`, `late before edit ${RUN}`, late, 'LateGuy', `usr_${RUN}`], 'a line the sweep retired');
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM global_message_attachments WHERE message_id = ?', [current.body.id])).n), 0, 'its Global files go with it');
    assert.ok(!(await h.http('GET', `/api/chat/${streamId}/history?limit=100`, { token: viewer.token })).body.messages.some((m) => Number(m.id) === Number(current.body.id)), 'a retired line is not read back');
    assert.ok(!swept.includes(notYet), 'a later expiry is not retired early');
    assert.ok(!(await h.db.getChatMessageById(notYet)).is_deleted);

    // The JavaScript readers (the reply parent, the edit check, the fanout) read a stored zone-less expiry as UTC,
    // as datetime() does, even on a host that is not on UTC (Date.parse read it as local time there).
    const probe = `const e = require(${JSON.stringify(require.resolve('../server/chat/expiry'))});
        const iso = (ms) => new Date(Date.now() + ms).toISOString().replace('T', ' ').slice(0, 19);
        process.stdout.write(JSON.stringify([e.expired(iso(-3600e3)), e.expired(iso(3600e3)), Date.parse(iso(3600e3)) <= Date.now()]));`;
    const out = require('child_process').execFileSync(process.execPath, ['-e', probe], { env: { ...process.env, TZ: 'Pacific/Kiritimati' } }).toString();
    assert.deepStrictEqual(JSON.parse(out), [true, false, true], `a zone-less expiry is UTC for every reader (${out})`);
});

t.run(async () => {
    for (const ws of [globalRoom, streamRoom]) if (ws) ws.close();
    if (h) await h.close();
});
