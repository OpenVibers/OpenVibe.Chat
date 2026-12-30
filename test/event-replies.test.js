'use strict';
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const wireBytes=require('node:fs').readFileSync(require('node:path').join(__dirname,'fixtures/reply-ref-wire.json'));
assert.equal(require('node:crypto').createHash('sha256').update(wireBytes).digest('hex'),'855345ef77f51f2079ecf0cd2cfa2e95e76cf74755d0c5831005cc398cbd62da','same shared wire fixture bytes as Live');
const wire=JSON.parse(wireBytes);

(async () => {
    const h = await boot();
    try {
        const user = h.addUser('eventreader', { subject: ids.newId('user') });
        const author = h.addUser('eventauthor');
        const channel = h.addChannel(author.id);
        const stream = h.addStream(author.id, channel);
        await h.ctx.sync();
        const db = require('../server/db/database');
        const ref = require('../server/chat/reply-ref');
        const parent = (await db.saveChatMessage({ user_id: author.id, username: 'Event author', message: 'Fixture updates',
            is_global: true, message_type: 'system', metadata: { kind: 'deploy', commits: [{ subject: 'A small change' }, { subject: 'Another change' }] } })).lastInsertRowid;
        const eventId = 'chat:' + parent;
        const expected = { ...wire.reply_to, ref:{...wire.reply_to.ref,id:eventId} }; // local database allocates the durable id
        const ws = await h.ws({ token: user.token });
        ws.sendJson({ type: 'join', token: user.token });
        assert.equal((await ws.next(m => m.type === 'auth')).reply_ref_supported, wire.capable.reply_ref_supported, 'a current joined socket advertises support');
        const post = async (message, reply_ref) => {
            ws.sendJson({ type: 'chat', message, reply_ref });
            return ws.next(m => m.type === 'chat' && m.message === message);
        };
        // A known Global release takes its own title/address, never a caller's made-up words.
        const live = await post(wire.answer, { ...wire.event, id:eventId, title:'Made up fixture title', url:'https://example.invalid/wrong' });
        assert.equal(live.message,wire.answer);
        assert.deepEqual(live.reply_to, expected);
        const stored = await db.get('SELECT reply_ref, reply_to_id FROM chat_messages WHERE id = ?', [live.id]);
        assert.equal(stored.reply_to_id, null);
        assert.deepEqual(stored.reply_ref, expected.ref, 'persisted event identity only');
        const history = await h.http('GET', '/api/chat/global/history?limit=50', { token: user.token });
        assert.equal(history.status, 200);
        const row = history.body.messages.find(m => Number(m.id) === Number(live.id));
        assert.deepEqual(row.reply_to, expected, 'live and history exact');
        assert.equal(Object.hasOwn(row, 'reply_ref'), false, 'only public reply_to leaves');
        const edited=await h.http('PATCH','/api/chat/messages/'+live.id,{token:user.token,body:{message:'Useful fixture reply edited'}});
        assert.equal(edited.status,200);assert.deepEqual(edited.body.message.reply_to,expected);
        const editFrame=await ws.next(m=>m.type==='chat_edited'&&Number(m.id)===Number(live.id));assert.deepEqual(editFrame.message.reply_to,expected);
        // main's held lines (server/chat/held-lines.js, Anti-Slur Nudge since #1246) also hold a reply to a card in a streamer's
        // room: nobody else has it, its writer and the streamer have it with its quote, and once the streamer lets it through
        // everybody has the quote too.
        await h.setChannelSettings(channel, { slur_filter_enabled: 1 });
        const slur = 'the ' + ['w', 'e', 't', 'b', 'a', 'c', 'k'].join('') + 's fixture reply';   // built at run time, as global-held-lines.test.js does
        const heldId = (await db.saveChatMessage({ stream_id: stream, channel_user_id: author.id, user_id: user.id, username: 'eventreader', message: slur, message_type: 'chat', reply_ref: ref.stored(stored.reply_ref) })).lastInsertRowid;
        const heldRow = await db.get('SELECT held, is_deleted FROM chat_messages WHERE id = ?', [heldId]);
        assert.deepEqual([heldRow.held, Number(heldRow.is_deleted)], ['word', 1], 'held as main holds any such line');
        require('../server/chat/history-store').invalidate();
        const rowIn = async (token) => (await h.http('GET', `/api/chat/channel/${author.id}/history`, { token })).body.messages.find(m => Number(m.id) === Number(heldId));
        assert.equal(await rowIn(undefined), undefined, 'nobody else has the held reply');
        assert.deepEqual((await rowIn(user.token)).reply_to, expected, 'its writer has it with the quote');
        const forStreamer = await rowIn(author.token);
        assert.deepEqual([forStreamer.held, forStreamer.reply_to], [{ why: 'word' }, expected], 'red for the streamer, with the quote');
        const other = await h.ws({ ip: '198.51.100.77', stream });
        other.sendJson({ type: 'join', streamId: stream });
        await other.next(m => m.type === 'auth');
        const shown = await h.http('POST', '/api/chat/held/' + heldId, { token: author.token, body: { do: 'show' } });
        assert.equal(shown.status, 200, shown.text);
        const released = await other.next(m => m.type === 'chat' && Number(m.id) === Number(heldId));
        other.close();
        assert.deepEqual(released.reply_to, expected, 'the let-through line goes out with its quote');
        assert.deepEqual((await rowIn(undefined)).reply_to, expected, 'and everybody\'s history has the quote');
        await h.setChannelSettings(channel, { slur_filter_enabled: 0 });
        await h.sleep(3300);
        const missing = await post('Another fixture reply', { kind: 'event', id: 'chat:9999999999999', title: 'Unknown fixture', url: 'https://example.invalid' });
        assert.equal(missing.reply_to, undefined, 'unknown parent is a plain message');
        await h.sleep(3300);
        ws.sendJson({type:'chat',message:wire.plain,...wire.old});
        const fallback=await ws.next(m=>m.type==='chat'&&m.message===wire.plain);
        assert.equal(fallback.reply_to,undefined,'old-server plain fallback stays a single plain answer');
        const fallbackStored=await db.get('SELECT reply_ref, reply_to_id FROM chat_messages WHERE id=?',[fallback.id]);
        assert.equal(fallbackStored.reply_ref,null);assert.equal(fallbackStored.reply_to_id,null);
        // Parent removed later: the reply stands, but its removed words and destination do not.
        await db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [parent]);
        const retained = await h.http('GET', '/api/chat/global/history?limit=50', { token: user.token });
        const removed = { ref: { kind: 'event', id: eventId }, title: 'Removed item' };
        assert.deepEqual(retained.body.messages.find(m => Number(m.id) === Number(live.id)).reply_to, removed);
        assert.equal((await ref.resolveChat({ kind: 'event', id: eventId, title: 'Late fixture' })), null);
        // Legacy stored snapshots must not resurrect removed words; test separately from freshly persisted refs.
        const legacy = [{ reply_ref: { ...expected.ref, title: expected.title, url: expected.url } }];
        await ref.hydrateRows(legacy, { global: true });
        assert.deepEqual(legacy[0], { reply_to: removed });
        const oldHtml = require('../server/web/pages').globalMessage({ id: 12345, username: 'Fixture reader', timestamp: new Date().toISOString(), message_type: 'chat', message: 'Fixture reply', reply_ref: { ...expected.ref, title: expected.title, url: expected.url } });
        assert.match(oldHtml, /data-reply-title="Removed item"/);
        assert.ok(!oldHtml.includes(expected.title) && !oldHtml.includes(expected.url), 'SSR raw row is neutral too');
        // A quest card (quest-notice.js) has no title of its own: a reply quotes it as its row's link says it, with its address.
        const questCard = { id: 'f:quest:achievement:fixture', kind: 'quest', title: 'Finished 2 quests', actor: { name: 'Quest fixture' }, url: 'https://openvibe.quest/achievements/fixture',
            achievements: [{ id: 'qcp_1', kind: 'quest', title: 'Go live', url: 'https://openvibe.quest/quests/go-live', rewards: [] }, { id: 'qcp_2', kind: 'quest', title: 'Say hi', url: 'https://openvibe.quest/quests/say-hi', rewards: [] }] };
        const quest = (await db.saveChatMessage({ username: 'OpenVibe.Quest', message: 'Quest fixture finished 2 quests', message_type: 'system', is_global: true, metadata: { kind: 'quest', card: questCard } })).lastInsertRowid;
        assert.deepEqual(await ref.resolveChat({ kind: 'event', id: 'chat:' + quest, title: 'Made up' }), { kind: 'event', id: 'chat:' + quest, title: 'Quest fixture finished 2 quests', url: questCard.url }, 'a quest card can be answered');
        const questRow = require('../server/web/pages').globalMessage({ id: quest, username: 'OpenVibe.Quest', timestamp: new Date().toISOString(), message_type: 'system', message: 'x', metadata: { kind: 'quest', card: questCard } });
        assert.match(questRow, /data-event-ref="chat:\d+" data-event-title="Quest fixture finished 2 quests" data-event-url="https:\/\/openvibe\.quest\/achievements\/fixture"/, 'its row names the same words');
        for (const type of ['donation', 'clip', 'channel-sound', 'soundboard']) {
            const id = (await db.saveChatMessage({ stream_id: stream, channel_user_id: author.id, user_id: author.id, username: 'Fixture author',
                message: 'Sample ' + type, message_type: type, metadata: { title: 'Sample ' + type } })).lastInsertRowid;
            const identity = { kind: 'event', id: 'chat:' + id };
            const lines = [{ reply_ref: identity, stream_id: stream, channel_user_id: author.id }];
            await ref.hydrateRows(lines);
            assert.equal(lines[0].reply_to.title, 'Sample ' + type, type + ' fresh authorized words');
            await db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [id]);
            await ref.hydrateRows(lines);
            assert.deepEqual(lines[0].reply_to, { ref: identity, title: 'Removed item' }, type + ' removed words');
        }
        const plain = (await db.saveChatMessage({ user_id: author.id, username: 'Fixture author', is_global: true, message: 'An old message', message_type: 'chat' })).lastInsertRowid;
        const plainRow = (await h.http('GET', '/api/chat/global/history?limit=50')).body.messages.find(m => Number(m.id) === Number(plain));
        assert.ok(!Object.hasOwn(plainRow,'reply_ref') && !Object.hasOwn(plainRow,'reply_to'), 'old row unchanged');
        await h.sleep(3300);
        assert.equal(typeof wire.legacy.reply_to_id,'number');
        ws.sendJson({type:'chat',message:'Numeric legacy fixture reply',reply_to_id:Number(plain)});
        const numeric=await ws.next(m=>m.type==='chat'&&m.message==='Numeric legacy fixture reply');
        assert.equal(Number(numeric.reply_to.id),Number(plain));assert.equal(numeric.reply_to.message,'An old message');assert.equal(numeric.reply_to.ref,undefined);

        // Current scoped stream timeline: a real stored synthetic fact authorizes its plain snapshot.
        const fact = await require('../server/chat/stream-events').record(stream, { kind: 'orientation', orientation: 'portrait', timestamp: new Date().toISOString() });
        assert.ok(fact && fact.id);
        const supplied = {kind:'event',id:'stream:'+fact.id,title:'A tall picture',url:'https://example.invalid/not-ours'};
        assert.deepEqual(await ref.resolveChat(supplied,{streamId:stream,channelUserId:author.id}),{kind:'event',id:'stream:'+fact.id,title:'Portrait orientation'});
        assert.equal(await ref.resolveChat(supplied,{streamId:null,channelUserId:author.id}),null);
        assert.equal(await ref.resolveChat({ ...supplied, id:'stream:9999999999999' },{streamId:stream}),null);
        assert.equal(ref.ownUrl('https://openvibe.live/@fixture'), 'https://openvibe.live/@fixture');
        assert.equal(ref.ownUrl('https://example.invalid/openvibe.live'),null);
        // Non-HTML text, a bounded title; the descriptor never contains raw extra fields.
        const short = ref.snapshot('stream:'+fact.id,'<fixture> ' + 'ordinary words '.repeat(20),'https://openvibe.live/');
        assert.equal(Array.from(short.title).length,140);
        // Export the reply with the scope of its own stored line: a reconnect and a chat event still exist in its stream.
        const reconnect = await require('../server/chat/stream-events').record(stream, { kind: 'reconnect', gap_s: 5, timestamp: new Date().toISOString() });
        assert.ok(reconnect?.id);
        const chatEvent = (await db.saveChatMessage({ stream_id: stream, channel_user_id: author.id, user_id: author.id, username: 'Fixture author', message_type: 'donation', message: 'A synthetic event line' })).lastInsertRowid;
        const writeReply = async (target, message) => (await db.saveChatMessage({ stream_id: stream, channel_user_id: author.id, user_id: user.id, username: 'eventreader', message_type: 'chat', message, reply_ref: { kind: 'event', id: target } })).lastInsertRowid;
        const reconnectReply = await writeReply('stream:' + reconnect.id, 'Reconnected fixture reply');
        const chatEventReply = await writeReply('chat:' + chatEvent, 'Event fixture reply');
        const expectedReconnect = { ref: { kind: 'event', id: 'stream:' + reconnect.id }, title: 'Stream reconnected' };
        const expectedChatEvent = { ref: { kind: 'event', id: 'chat:' + chatEvent }, title: 'A synthetic event line' };
        const assertExport = messages => {
            assert.deepEqual(messages.find(m=>Number(m.id)===Number(reconnectReply)).reply_to, expectedReconnect, 'export keeps an existing reconnect quote');
            assert.deepEqual(messages.find(m=>Number(m.id)===Number(chatEventReply)).reply_to, expectedChatEvent, 'export keeps an existing scoped chat quote');
            assert.deepEqual(messages.find(m=>Number(m.id)===Number(live.id)).reply_to, removed, 'removed source remains neutral');
        };
        const exportResult = await h.http('GET', '/api/chat/me/export', { token: user.token });
        assert.equal(exportResult.status,200);
        assertExport(exportResult.body.messages);
        const csv = await h.http('GET', '/api/chat/me/export?format=csv', { token: user.token });
        assert.equal(csv.status,200); assert.match(csv.text,/Stream reconnected/); assert.match(csv.text,/A synthetic event line/); assert.match(csv.text,/Removed item/);
        const exportedPart = await require('../server/chat/account-data').exportPart(db.getDb(), user.subject_id);
        assertExport(exportedPart.files.find(f=>f.name==='chat_messages.json').content);

        // A local fake room card is resolved from its stored title. Other scope and hidden card are absent.
        const made = await h.http('POST','/api/chat/rooms',{token:user.token,body:{name:'Reply Fixture Hall'}});
        assert.equal(made.status,201,made.text);
        const room = await require('../server/rooms/rooms').bySlug('reply-fixture-hall');
        const rm = await db.run('INSERT INTO room_messages (room_id,user_id,message,card) VALUES (?,?,?,?)',[room.id,user.id,'Fixture card',JSON.stringify({kind:'video',title:'Stored card title',url:'https://openvibe.video/v/9',at:Date.now()})]);
        const roomRef = {kind:'event',id:'room:'+rm.lastInsertRowid,title:'Caller made up title'};
        const found = await ref.resolveRoom(roomRef,room.id);
        assert.equal(found?.title,'Stored card title');
        assert.equal(await ref.resolveRoom(roomRef,Number(room.id)+1),null);
        const rw = await h.ws({token:user.token});
        rw.sendJson({type:'join_room',room:'reply-fixture-hall'});
        assert.equal((await rw.next(m=>m.type==='room_joined')).reply_ref_supported,true);
        rw.sendJson({type:'room_message',message:'Local room reply',reply_ref:roomRef,ref:'event1'});
        const frame=await rw.next(m=>m.type==='room_message'&&m.message?.message==='Local room reply');
        assert.equal(frame.message.reply_to.title,'Stored card title');
        assert.deepEqual((await db.get('SELECT reply_ref FROM room_messages WHERE id = ?', [frame.message.id])).reply_ref, { kind: 'event', id: roomRef.id });
        assert.equal((await require('../server/rooms/rooms').historyPage(room)).messages.find(m=>m.id===frame.message.id).reply_to.title,'Stored card title');
        const roomExport = async () => (await require('../server/chat/account-data').exportPart(db.getDb(), user.subject_id)).files.find(f=>f.name==='room_messages.json').content.find(m=>Number(m.id)===Number(frame.message.id)).reply_to;
        assert.deepEqual(await roomExport(), {ref:{kind:'event',id:roomRef.id},title:'Stored card title',url:'https://openvibe.video/v/9'},'account export retains a currently readable room quote');
        await db.run("UPDATE rooms SET visibility = 'private' WHERE id = ?", [room.id]);
        await db.run('DELETE FROM room_members WHERE room_id = ? AND user_id = ?', [room.id, user.id]);
        assert.deepEqual(await roomExport(), {ref:{kind:'event',id:roomRef.id},title:'Removed item'},'own export does not disclose quote from no-longer-readable room');
        await db.run("INSERT INTO room_members (room_id,user_id,role) VALUES (?,?,'owner')", [room.id,user.id]);
        assert.deepEqual(await roomExport(), {ref:{kind:'event',id:roomRef.id},title:'Stored card title',url:'https://openvibe.video/v/9'},'readable again resolves the same quote');
        await db.run('UPDATE room_messages SET embeds_hidden = true WHERE id = ?',[rm.lastInsertRowid]);
        assert.equal(await ref.resolveRoom(roomRef,room.id),null);
        assert.equal((await require('../server/rooms/rooms').messageById(frame.message.id)).reply_to.title,'Removed item');
        await db.run('UPDATE room_messages SET is_deleted = 1 WHERE id = ?', [rm.lastInsertRowid]);
        assert.deepEqual((await require('../server/rooms/rooms').historyPage(room)).messages.find(m=>m.id===frame.message.id).reply_to,{ref:{kind:'event',id:roomRef.id},title:'Removed item'});
        assert.deepEqual(await roomExport(), {ref:{kind:'event',id:roomRef.id},title:'Removed item'},'account export does not retain deleted room quote');
        rw.close(); ws.close();
        console.log('event-replies: authoritative Global card, scoped timeline, room card, live/history/export, unknown and old rows');
    } finally { await h.close(); }
})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack||e);process.exit(1);});
