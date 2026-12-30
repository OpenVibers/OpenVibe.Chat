'use strict';
/**
 * A reply never shows words whose original is gone (the first review of #1172: a reply to a donation, a clip or a sound
 * carried a copy of that line's words, and the copy stayed after a moderator deleted the line or its writer deleted the
 * account). The words are read from the original on every read (server/chat/reply-ref.js): once it is gone the reply says
 * "Removed item", in a stream's chat, in Global and in a room, through each way the words could leave:
 * history, search, the live frame of a new reply and of an edit, the page's HTML, its Markdown twin, the person's export
 * (JSON and CSV) and their account archive.
 *   node --import ./test/helpers/pg-preload.mjs test/reply-withdrawn.test.js
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');

(async () => {
    const h = await boot();
    try {
        const owner = h.addUser('withdrawowner', { role: 'streamer', subject: ids.newId('user') });
        const donor = h.addUser('withdrawdonor', { subject: ids.newId('user') });
        const leaver = h.addUser('withdrawleaver', { subject: ids.newId('user') });
        const viewer = h.addUser('withdrawviewer', { subject: ids.newId('user') });
        const channel = h.addChannel(owner.id);
        const stream = h.addStream(owner.id, channel);
        await h.ctx.sync();
        const db = require('../server/db/database');
        const history = require('../server/chat/history-store');
        const removed = (id) => ({ ref: { kind: 'event', id }, title: 'Removed item' });

        // The originals, each with words of its own.
        const said = async (over) => Number((await db.saveChatMessage({ message_type: 'chat', ...over })).lastInsertRowid);
        const donation = await said({ stream_id: stream, channel_user_id: owner.id, user_id: donor.id, username: donor.username, message_type: 'donation', message: 'Donation words call 555 0100' });
        const sound = await said({ is_global: true, user_id: donor.id, username: donor.username, message_type: 'soundboard', message: 'played a sound', metadata: { title: 'Sound words of the donor' } });
        const clip = await said({ stream_id: stream, channel_user_id: owner.id, user_id: leaver.id, username: leaver.username, message_type: 'clip', message: 'made a clip', metadata: { title: 'Clip words of the leaver' } });
        const leaverSound = await said({ is_global: true, user_id: leaver.id, username: leaver.username, message_type: 'soundboard', message: 'played a sound', metadata: { title: 'Global words of the leaver' } });
        const made = await h.http('POST', '/api/chat/rooms', { token: owner.token, body: { name: 'Withdrawn Quote Hall' } });
        assert.equal(made.status, 201, made.text);
        const room = await require('../server/rooms/rooms').bySlug('withdrawn-quote-hall');
        for (const who of [donor, leaver, viewer]) assert.equal((await h.http('POST', `/api/chat/rooms/${room.slug}/join`, { token: who.token })).status, 200);
        const card = async (who, title) => Number((await db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message, card) VALUES (?, ?, ?, ?, ?)',
            [room.id, who.id, who.subject_id, 'a card', JSON.stringify({ kind: 'video', title, url: 'https://openvibe.video/v/7', at: Date.now() })])).lastInsertRowid);
        const roomCard = await card(donor, 'Room card words of the donor');
        const leaverCard = await card(leaver, 'Room card words of the leaver');
        const WORDS = ['555 0100', 'Sound words of the donor', 'Clip words of the leaver', 'Global words of the leaver', 'Room card words of the donor', 'Room card words of the leaver'];

        // Replies, live: each socket its own address (the flood limit is per address and room).
        let ip = 40;
        const streamSocket = async () => {
            const ws = await h.ws({ token: viewer.token, ip: `203.0.113.${ip++}`, stream });
            ws.sendJson({ type: 'join', streamId: stream, token: viewer.token });
            await ws.next((m) => m.type === 'auth');
            return ws;
        };
        const globalSocket = async () => {
            const ws = await h.ws({ token: viewer.token, ip: `203.0.113.${ip++}` });
            ws.sendJson({ type: 'join', token: viewer.token });
            await ws.next((m) => m.type === 'auth');
            return ws;
        };
        const roomSocket = async () => {
            const ws = await h.ws({ token: viewer.token, ip: `203.0.113.${ip++}` });
            ws.sendJson({ type: 'join_room', room: room.slug });
            await ws.next((m) => m.type === 'room_joined');
            return ws;
        };
        const reply = async (open, target, message) => {
            const ws = await open();
            const isRoom = target.startsWith('room:');
            ws.sendJson(isRoom ? { type: 'room_message', message, reply_ref: { kind: 'event', id: target }, ref: 'w' + ip } : { type: 'chat', message, reply_ref: { kind: 'event', id: target } });
            const frame = await ws.next((m) => (isRoom ? m.type === 'room_message' && m.message?.message === message : m.type === 'chat' && m.message === message));
            ws.close();
            return isRoom ? frame.message : frame;
        };
        const replies = {
            donation: await reply(streamSocket, 'chat:' + donation, 'Thanks for the donation'),
            sound: await reply(globalSocket, 'chat:' + sound, 'Nice sound'),
            clip: await reply(streamSocket, 'chat:' + clip, 'Great clip'),
            leaverSound: await reply(globalSocket, 'chat:' + leaverSound, 'Another nice sound'),
            roomCard: await reply(roomSocket, 'room:' + roomCard, 'Good card'),
            leaverCard: await reply(roomSocket, 'room:' + leaverCard, 'Another good card'),
        };
        // While the originals are there, each reply quotes them.
        assert.match(replies.donation.reply_to.title, /555 0100/);
        assert.equal(replies.sound.reply_to.title, 'Sound words of the donor');
        assert.equal(replies.clip.reply_to.title, 'Clip words of the leaver');
        assert.equal(replies.leaverSound.reply_to.title, 'Global words of the leaver');
        assert.equal(replies.roomCard.reply_to.title, 'Room card words of the donor');
        assert.equal(replies.leaverCard.reply_to.title, 'Room card words of the leaver');

        // Every place a quote can leave from, read anew; `gone` are the words that must not be in any of them.
        async function everywhere(gone, expect) {
            history.invalidate();
            const reads = {
                'Global history (anon)': await h.http('GET', '/api/chat/global/history?limit=100'),
                'Global history (signed in)': await h.http('GET', '/api/chat/global/history?limit=100', { token: viewer.token }),
                'Global search': await h.http('GET', '/api/chat/global/search?q=' + encodeURIComponent('nice sound'), { token: viewer.token }),
                'stream history': await h.http('GET', `/api/chat/${stream}/history`, { token: viewer.token }),
                'channel history': await h.http('GET', `/api/chat/channel/${owner.id}/history`, { token: viewer.token }),
                'room history': await h.http('GET', `/api/chat/rooms/${room.slug}/messages`, { token: viewer.token }),
                'Global page': await h.http('GET', '/', { headers: { accept: 'text/html' } }),
                'Global page, Markdown': await h.http('GET', '/index.md'),
                'room page': await h.http('GET', `/r/${room.slug}`, { headers: { accept: 'text/html' } }),
                'room page, Markdown': await h.http('GET', `/r/${room.slug}.md`),
            };
            // The export answers 5 a minute: read after each removal only (the account archive below is read every time).
            if (gone.length) {
                reads.export = await h.http('GET', '/api/chat/me/export', { token: viewer.token });
                reads['export CSV'] = await h.http('GET', '/api/chat/me/export?format=csv', { token: viewer.token });
            }
            const archive = await require('../server/chat/account-data').exportPart(db.getDb(), viewer.subject_id);
            reads['account archive'] = { status: 200, text: JSON.stringify(archive.files) };
            for (const [where, r] of Object.entries(reads)) {
                assert.equal(r.status, 200, `${where}: ${r.status} ${String(r.text).slice(0, 200)}`);
                for (const w of gone) assert.ok(!r.text.includes(w), `${where} shows "${w}", whose original is gone`);
            }
            const rowIn = (r, id) => (r.body.messages || []).find((m) => Number(m.id) === Number(id));
            const archived = (name, id) => archive.files.find((f) => f.name === name).content.find((m) => Number(m.id) === Number(id));
            for (const [key, title] of Object.entries(expect)) {
                const id = replies[key].id, target = replies[key].reply_to.ref.id;
                const want = title ? { ...replies[key].reply_to } : removed(target);
                const isRoom = target.startsWith('room:'), isGlobal = key.toLowerCase().includes('sound');
                const sources = isRoom ? [['room history', reads['room history']]]
                    : isGlobal ? [['Global history (anon)', reads['Global history (anon)']], ['Global history (signed in)', reads['Global history (signed in)']], ['Global search', reads['Global search']]]
                        : [['stream history', reads['stream history']], ['channel history', reads['channel history']]];
                for (const [where, r] of sources) assert.deepEqual(rowIn(r, id)?.reply_to, want, `${where}: the reply to ${key}`);
                if (!isRoom && reads.export) assert.deepEqual(rowIn(reads.export, id)?.reply_to, want, `export: the reply to ${key}`);
                assert.deepEqual(archived(isRoom ? 'room_messages.json' : 'chat_messages.json', id)?.reply_to, want, `account archive: the reply to ${key}`);
                if (!title) assert.ok(reads['export CSV'].text.includes('Removed item'), 'the CSV says the original was removed');
                if (isGlobal && !title) assert.ok(reads['Global page'].text.includes(`data-reply-event="${target}" data-reply-title="Removed item"`), `the Global page says the original of ${key} was removed`);
                if (isRoom && !title) assert.ok(reads['room page'].text.includes(`data-reply-event="${target}" data-reply-title="Removed item"`), `the room page says the original of ${key} was removed`);
            }
            return reads;
        }
        const before = await everywhere([], { donation: true, sound: true, clip: true, leaverSound: true, roomCard: true, leaverCard: true });
        assert.ok(before['Global page'].text.includes('Sound words of the donor'), 'the check reads the very page the words would be on');

        // 1. A moderator deletes the donation in the stream's chat, the donor takes back their own sound in Global, the room's
        //    owner deletes the donor's card.
        assert.equal((await h.http('POST', `/api/chat/channels/${channel}/moderation/messages/${donation}/delete`, { token: owner.token })).status, 200);
        assert.equal((await h.http('DELETE', `/api/chat/messages/${sound}`, { token: donor.token })).status, 200);
        assert.equal((await h.http('DELETE', `/api/chat/rooms/${room.slug}/messages/${roomCard}`, { token: owner.token })).status, 200);
        await everywhere(['555 0100', 'Sound words of the donor', 'Room card words of the donor'], { donation: false, sound: false, roomCard: false, clip: true, leaverSound: true, leaverCard: true });

        // Live: a new reply to a deleted line is a plain message, and an edit of an old reply carries no words either.
        const late = await reply(streamSocket, 'chat:' + donation, 'A late thanks');
        assert.equal(late.reply_to, undefined, 'a new reply to the deleted donation quotes nothing');
        const lateRoom = await reply(roomSocket, 'room:' + roomCard, 'A late word on the card');
        assert.equal(lateRoom.reply_to, undefined, 'a new reply to the deleted card quotes nothing');
        const watch = await streamSocket();
        const edited = await h.http('PATCH', `/api/chat/messages/${replies.donation.id}`, { token: viewer.token, body: { message: 'Thanks for the donation, edited' } });
        assert.equal(edited.status, 200, edited.text);
        assert.deepEqual(edited.body.message.reply_to, removed('chat:' + donation), 'the edit answer says the original was removed');
        const editFrame = await watch.next((m) => m.type === 'chat_edited' && Number(m.id) === Number(replies.donation.id));
        assert.deepEqual(editFrame.message.reply_to, removed('chat:' + donation), 'the live edit says the original was removed');
        assert.ok(!JSON.stringify(editFrame).includes('555 0100'));
        watch.close();

        // 2. The leaver deletes their account: their clip, their Global sound and their room card go with it.
        const accountData = require('../server/chat/account-data');
        const del = { event_id: ids.newId('event'), event_type: 'network.account.deleted', version: 1, source: 'network', actor: { type: 'user', id: leaver.subject_id },
            timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: leaver.subject_id },
            payload: { deletion_id: `del_${ids.ulid()}`, subject: leaver.subject_id, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() } };
        assert.equal(await accountData.apply(del, { send: async () => ({ ok: true, status: 200 }), log: { log() {} } }), 'erased');
        await everywhere(WORDS, { donation: false, sound: false, roomCard: false, clip: false, leaverSound: false, leaverCard: false });

        console.log('reply-withdrawn: deleted by a moderator, by its writer, with an account: no words left anywhere, "Removed item" instead');
    } finally { await h.close(); }
})().then(() => process.exit(0)).catch((e) => { console.error(e.stack || e); process.exit(1); });
