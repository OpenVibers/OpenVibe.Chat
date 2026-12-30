'use strict';
/**
 * Where a reply reaches, and what it may name (12-27, the review of "reply to anything"):
 *   - a channel or stream line answers by reply_to_id only a line of its own room: another channel's words never come
 *     back as its quote, live or in history, also for an id stored before this check (an older release, a bridge);
 *   - a room message whose address preview landed after it (link_previews, no card stored with it) can be answered as a
 *     card, with the preview's own title, and its page names the same card; a preview taken back, a message whose
 *     previews were hidden or a room with previews off has no card to answer.
 *   node --import ./test/helpers/pg-preload.mjs test/reply-scope.test.js
 */
const assert = require('node:assert/strict');
const { boot } = require('./helpers');

(async () => {
    const h = await boot();
    try {
        const a = h.addUser('scopechannela', { role: 'streamer' });
        const b = h.addUser('scopechannelb', { role: 'streamer' });
        const viewer = h.addUser('scopeviewer');
        const streamA = h.addStream(a.id, h.addChannel(a.id));
        const streamB = h.addStream(b.id, h.addChannel(b.id));
        await h.ctx.sync();
        const db = require('../server/db/database');
        const ref = require('../server/chat/reply-ref');
        const said = async (stream, user, message, extra = {}) => (await db.saveChatMessage({ stream_id: stream, user_id: user.id, username: user.username, message, message_type: 'chat', ...extra })).lastInsertRowid;
        const elsewhere = await said(streamB, b, 'Words said only in channel B');
        const here = await said(streamA, a, 'Words said in channel A');

        // One socket per send (each its own address): the flood limit is per address and room, and no test waits it out.
        const joined = async (ip) => {
            const ws = await h.ws({ token: viewer.token, ip, stream: streamA });
            ws.sendJson({ type: 'join', streamId: streamA, token: viewer.token });
            await ws.next((m) => m.type === 'auth');
            return ws;
        };
        const send = async (ip, message, replyTo) => {
            const ws = await joined(ip);
            ws.sendJson({ type: 'chat', message, reply_to_id: replyTo });
            const frame = await ws.next((m) => m.type === 'chat' && m.message === message);
            ws.close();
            return frame;
        };
        const across = await send('203.0.113.41', 'A fixture reply across channels', elsewhere);
        assert.equal(across.reply_to, undefined, 'another channel\'s line is no quote');
        assert.equal((await db.get('SELECT reply_to_id FROM chat_messages WHERE id = ?', [across.id])).reply_to_id, null, 'nor kept as what it answers');
        const same = await send('203.0.113.42', 'A fixture reply in its own channel', here);
        assert.deepEqual([Number(same.reply_to && same.reply_to.id), same.reply_to && same.reply_to.message], [Number(here), 'Words said in channel A'], 'its own channel\'s line is quoted as before');

        // An id stored before the check: the channel's history quotes its own lines only.
        const older = await said(streamA, viewer, 'An older fixture reply across channels', { reply_to_id: elsewhere });
        const olderSame = await said(streamA, viewer, 'An older fixture reply in its channel', { reply_to_id: here });
        for (const path of [`/api/chat/channel/${a.id}/history`, `/api/chat/${streamA}/history`]) {
            const r = await h.http('GET', path, { token: viewer.token });
            assert.equal(r.status, 200, path + ' ' + r.text);
            const row = (id) => r.body.messages.find((m) => Number(m.id) === Number(id));
            assert.ok(row(older), path + ' has the older reply');
            assert.equal(row(older).reply_to, undefined, path + ': no quote of another channel');
            assert.ok(!r.text.includes('Words said only in channel B'), path + ': channel B\'s words are not in channel A\'s history');
            assert.equal(row(olderSame).reply_to && row(olderSame).reply_to.message, 'Words said in channel A', path + ': its own line is still quoted');
        }

        // A room message with an address and no stored card; its preview lands later (the job's link_previews row).
        const made = await h.http('POST', '/api/chat/rooms', { token: viewer.token, body: { name: 'Late Preview Hall' } });
        assert.equal(made.status, 201, made.text);
        const rooms = require('../server/rooms/rooms');
        const room = await rooms.bySlug('late-preview-hall');
        const msg = (await db.run('INSERT INTO room_messages (room_id, user_id, message) VALUES (?, ?, ?)', [room.id, viewer.id, 'Look at https://openvibe.video/v/31'])).lastInsertRowid;
        const asked = { kind: 'event', id: 'room:' + msg, title: 'A title the caller made up' };
        assert.equal(await ref.resolveRoom(asked, room.id), null, 'no preview yet, no card to answer');
        await db.run('INSERT INTO link_previews (message_scope, message_id, position, url, data) VALUES (?, ?, ?, ?, ?)',
            ['room', msg, 0, 'https://openvibe.video/v/31', JSON.stringify({ kind: 'video', title: 'A late fixture preview', url: 'https://openvibe.video/v/31' })]);
        assert.deepEqual(await ref.resolveRoom(asked, room.id), { kind: 'event', id: 'room:' + msg, title: 'A late fixture preview', url: 'https://openvibe.video/v/31' }, 'the preview that landed later is the card');
        const page = await h.http('GET', '/r/late-preview-hall', { headers: { cookie: 'ov_token=' + viewer.token } });
        assert.equal(page.status, 200);
        assert.ok(page.text.includes(`data-card-ref="1" data-event-ref="room:${msg}" data-event-title="A late fixture preview" data-event-url="https://openvibe.video/v/31"`), 'the page names the same card');
        const rw = await h.ws({ token: viewer.token, ip: '203.0.113.43' });
        rw.sendJson({ type: 'join_room', room: 'late-preview-hall' });
        await rw.next((m) => m.type === 'room_joined');
        rw.sendJson({ type: 'room_message', message: 'A fixture answer to the late preview', reply_ref: asked, ref: 'late1' });
        const frame = await rw.next((m) => m.type === 'room_message' && m.message && m.message.message === 'A fixture answer to the late preview');
        rw.close();
        assert.deepEqual(frame.message.reply_to, { ref: { kind: 'event', id: 'room:' + msg }, title: 'A late fixture preview', url: 'https://openvibe.video/v/31' });
        await db.run('UPDATE rooms SET link_previews = false WHERE id = ?', [room.id]);
        assert.equal(await ref.resolveRoom(asked, room.id), null, 'a room with previews off shows no preview to answer');
        await db.run('UPDATE rooms SET link_previews = true WHERE id = ?', [room.id]);
        await db.run('UPDATE room_messages SET embeds_hidden = true WHERE id = ?', [msg]);
        assert.equal(await ref.resolveRoom(asked, room.id), null, 'previews hidden: no card');
        await db.run('UPDATE room_messages SET embeds_hidden = false WHERE id = ?', [msg]);
        await db.run("UPDATE link_previews SET removed_at = '2026-12-27 00:00:00' WHERE message_scope = 'room' AND message_id = ?", [msg]);
        assert.equal(await ref.resolveRoom(asked, room.id), null, 'a preview taken back: no card');
        console.log('reply-scope: a channel line quotes its own room only (live and history); a late room preview is a card to answer');
    } finally { await h.close(); }
})().then(() => process.exit(0)).catch((e) => { console.error(e.stack || e); process.exit(1); });
