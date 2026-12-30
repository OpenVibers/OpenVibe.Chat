'use strict';
/**
 * A channel's chat history spans all of its streams (server/chat/history-store.js slotLines): a line said in an unlisted
 * stream stays with its link (Live #1887). The listed slot's chat, the channel's history (a page and a delta) and the
 * channel's chat page leave it out; the unlisted slot's own readers keep it; the channel's owner, its moderators and
 * staff who moderate chat read every line, as before.
 *   node test/unlisted-slot-history.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite, sqliteNow } = require('./helpers');

const t = suite('unlisted-slot-history');
let h, db, streamer, chmod, staff, viewer, listed, hidden, offStream;
const ids_ = (r) => (r.body.messages || []).map((m) => Number(m.id));
const say = async (streamId, ownerId, message) => Number((await db.get(`INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, is_global, timestamp)
    VALUES (?, ?, NULL, 'guest', ?, 'chat', 0, ?) RETURNING id`, [streamId, ownerId, message, sqliteNow(-60e3)])).id);
const lines = {};

t('boot: one channel with a listed slot and an unlisted slot, a line in each and one off stream', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    db = require('../server/db/database');
    streamer = h.addUser('twoslotter', { subject: ids.newId('user'), role: 'streamer' });
    chmod = h.addUser('slotmod', { subject: ids.newId('user') });
    staff = h.addUser('slotstaff', { subject: ids.newId('user'), role: 'global_mod' });
    viewer = h.addUser('slotviewer', { subject: ids.newId('user') });
    for (const u of [streamer, chmod, staff, viewer]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const channel = h.addChannel(streamer.id, { moderators: [chmod.id] });
    listed = h.addStream(streamer.id, channel, { title: 'Main', managed: { id: 91, slug: 'main', title: 'Main', unlisted: 0 } });
    hidden = h.addStream(streamer.id, channel, { title: 'Back room', managed: { id: 92, slug: 'back-room', title: 'Back room', unlisted: 1 } });
    h.live.streams.get(listed).unlisted = 0;
    h.live.streams.get(hidden).unlisted = 1;
    await h.ctx.sync();
    await db.run('INSERT INTO channel_moderators (channel_id, user_id, added_by) VALUES (?, ?, ?)', [channel, chmod.id, streamer.id]);
    lines.main = await say(listed, streamer.id, 'hello from the main slot');
    lines.back = await say(hidden, streamer.id, 'whisper from the back room');
    lines.off = await say(null, streamer.id, 'a line while nobody was live');
});

t('the listed slot\'s chat leaves out the unlisted slot\'s lines; the unlisted slot keeps them', async () => {
    const main = await h.http('GET', `/api/chat/${listed}/history?limit=50`);
    assert.strictEqual(main.status, 200, main.text);
    assert.ok(ids_(main).includes(lines.main) && ids_(main).includes(lines.off), 'its own lines and the off-stream line');
    assert.ok(!ids_(main).includes(lines.back), 'not the back room\'s line');
    assert.ok(!main.body.messages.some((m) => m.source_slug === 'back-room' || m.source_stream_title === 'Back room'), 'the slot is not named');
    const cursor = await h.http('GET', `/api/chat/${listed}/history?after_id=${lines.main - 1}`);
    assert.ok(!ids_(cursor).includes(lines.back), 'nor in a cursor read');
    const back = await h.http('GET', `/api/chat/${hidden}/history?limit=50`);
    assert.deepStrictEqual([lines.main, lines.back, lines.off].every((id) => ids_(back).includes(id)), true, 'a reader in the back room reads the whole channel');
});

t('the channel\'s history and its chat page leave them out for a reader in no slot', async () => {
    for (const path of [`/api/chat/channel/${streamer.id}/history?limit=50`, `/api/chat/channel/by-subject/${streamer.subject_id}/history?limit=49`]) {
        const r = await h.http('GET', path);
        assert.strictEqual(r.status, 200, r.text);
        assert.ok(ids_(r).includes(lines.main) && ids_(r).includes(lines.off), path);
        assert.ok(!ids_(r).includes(lines.back), `${path}: not the back room's line`);
    }
    const delta = await h.http('GET', `/api/chat/channel/${streamer.id}/history?after_id=${lines.main - 1}`);
    assert.ok(ids_(delta).includes(lines.main) && !ids_(delta).includes(lines.back), 'nor in a delta');
    const signedIn = await h.http('GET', `/api/chat/channel/${streamer.id}/history?limit=48`, { token: viewer.token });
    assert.ok(!ids_(signedIn).includes(lines.back), 'a signed-in viewer is in no slot either');
    const page = await (await fetch(`${h.base}/channel/twoslotter`)).text();
    assert.ok(page.includes('hello from the main slot') && !page.includes('whisper from the back room'), 'the channel chat page');
});

t('a slot made unlisted after a reader had its line: the next delta drops it', async () => {
    const extra = await say(listed, streamer.id, 'main slot line before it was unlisted');
    h.live.managed.get(91).unlisted = 1;
    await h.ctx.sync();
    try {
        const away = await h.http('GET', `/api/chat/channel/${streamer.id}/history?after_id=${extra}`);
        assert.ok((away.body.deleted_ids || []).includes(extra), JSON.stringify(away.body.deleted_ids));
        const owner = await h.http('GET', `/api/chat/channel/${streamer.id}/history?after_id=${extra}`, { token: streamer.token });
        assert.ok(!(owner.body.deleted_ids || []).includes(extra), 'the owner keeps it');
    } finally {
        h.live.managed.get(91).unlisted = 0;
        await h.ctx.sync();
    }
});

t('the channel\'s owner, its moderator and staff who moderate chat still read every line', async () => {
    for (const u of [streamer, chmod, staff]) {
        const r = await h.http('GET', `/api/chat/channel/${streamer.id}/history?limit=47`, { token: u.token });
        assert.strictEqual(r.status, 200, r.text);
        assert.ok(ids_(r).includes(lines.back), `${u.username} reads the back room's line in the channel history`);
        const main = await h.http('GET', `/api/chat/${listed}/history?limit=46`, { token: u.token });
        assert.ok(ids_(main).includes(lines.back), `${u.username} reads it from the listed slot too`);
    }
    const page = await (await fetch(`${h.base}/channel/twoslotter`, { headers: { cookie: `ov_token=${streamer.token}` } })).text();
    assert.ok(page.includes('whisper from the back room'), 'the owner\'s channel chat page');
});

t.run(async () => { if (h) await h.close(); });
