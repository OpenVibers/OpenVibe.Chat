'use strict';
const assert = require('node:assert/strict');
const { boot } = require('./helpers');
const wireBytes=require('node:fs').readFileSync(require('node:path').join(__dirname,'fixtures/reply-ref-wire.json'));
assert.equal(require('node:crypto').createHash('sha256').update(wireBytes).digest('hex'),'855345ef77f51f2079ecf0cd2cfa2e95e76cf74755d0c5831005cc398cbd62da','same shared wire fixture bytes as Live');
const wire=JSON.parse(wireBytes);

(async () => {
    const h = await boot();
    try {
        const user = h.addUser('eventreader');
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
        assert.deepEqual(ref.display(stored.reply_ref), expected);
        const history = await h.http('GET', '/api/chat/global/history?limit=50', { token: user.token });
        assert.equal(history.status, 200);
        const row = history.body.messages.find(m => Number(m.id) === Number(live.id));
        assert.deepEqual(row.reply_to, expected, 'live and history exact');
        assert.equal(Object.hasOwn(row, 'reply_ref'), false, 'only public reply_to leaves');
        const edited=await h.http('PATCH','/api/chat/messages/'+live.id,{token:user.token,body:{message:'Useful fixture reply edited'}});
        assert.equal(edited.status,200);assert.deepEqual(edited.body.message.reply_to,expected);
        const editFrame=await ws.next(m=>m.type==='chat_edited'&&Number(m.id)===Number(live.id));assert.deepEqual(editFrame.message.reply_to,expected);
        await h.sleep(3300);
        const missing = await post('Another fixture reply', { kind: 'event', id: 'chat:9999999999999', title: 'Unknown fixture', url: 'https://example.invalid' });
        assert.equal(missing.reply_to, undefined, 'unknown parent is a plain message');
        await h.sleep(3300);
        ws.sendJson({type:'chat',message:wire.plain,...wire.old});
        const fallback=await ws.next(m=>m.type==='chat'&&m.message===wire.plain);
        assert.equal(fallback.reply_to,undefined,'old-server plain fallback stays a single plain answer');
        const fallbackStored=await db.get('SELECT reply_ref, reply_to_id FROM chat_messages WHERE id=?',[fallback.id]);
        assert.equal(fallbackStored.reply_ref,null);assert.equal(fallbackStored.reply_to_id,null);
        // Parent removed later: the already valid message snapshot remains. No new quote of the removed target.
        await db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [parent]);
        const retained = await h.http('GET', '/api/chat/global/history?limit=50', { token: user.token });
        assert.deepEqual(retained.body.messages.find(m => Number(m.id) === Number(live.id)).reply_to, expected);
        assert.equal((await ref.resolveChat({ kind: 'event', id: eventId, title: 'Late fixture' })), null);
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
        assert.deepEqual(await ref.resolveChat(supplied,{streamId:stream,channelUserId:author.id}),{kind:'event',id:'stream:'+fact.id,title:'A tall picture'});
        assert.equal(await ref.resolveChat(supplied,{streamId:null,channelUserId:author.id}),null);
        assert.equal(await ref.resolveChat({ ...supplied, id:'stream:9999999999999' },{streamId:stream}),null);
        assert.equal(ref.ownUrl('https://openvibe.live/@fixture'), 'https://openvibe.live/@fixture');
        assert.equal(ref.ownUrl('https://example.invalid/openvibe.live'),null);
        // Non-HTML text, a bounded title; the descriptor never contains raw extra fields.
        const short = ref.snapshot('stream:'+fact.id,'<fixture> ' + 'ordinary words '.repeat(20),'https://openvibe.live/');
        assert.equal(Array.from(short.title).length,140);
        const exportResult = await h.http('GET', '/api/chat/me/export', { token: user.token });
        assert.equal(exportResult.status,200);
        assert.deepEqual(exportResult.body.messages.find(m=>Number(m.id)===Number(live.id)).reply_to,expected);

        // A local fake room card is resolved from its stored title. Other scope and hidden card are absent.
        const made = await h.http('POST','/api/chat/rooms',{token:user.token,body:{name:'Reply Fixture Hall'}});
        assert.equal(made.status,201,made.text);
        const room = await require('../server/rooms/rooms').bySlug('reply-fixture-hall');
        const rm = await db.run('INSERT INTO room_messages (room_id,user_id,message,card) VALUES (?,?,?,?)',[room.id,user.id,'Fixture card',JSON.stringify({kind:'video',title:'Stored card title',url:'https://openvibe.video/v/9'})]);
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
        await db.run('UPDATE room_messages SET embeds_hidden = true WHERE id = ?',[rm.lastInsertRowid]);
        assert.equal(await ref.resolveRoom(roomRef,room.id),null);
        assert.equal((await require('../server/rooms/rooms').messageById(frame.message.id)).reply_to.title,'Stored card title');
        rw.close(); ws.close();
        console.log('event-replies: authoritative Global card, scoped timeline, room card, live/history/export, unknown and old rows');
    } finally { await h.close(); }
})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack||e);process.exit(1);});
