'use strict';
const assert = require('node:assert/strict');
const { boot, suite } = require('./helpers');

const t = suite('viewer-style-reads');
const PATH = '/internal/chat/viewer-style/messages';
let h, creator, viewer, stream, channel, another, optedIn, optedOut, expires;
const required = [
    'anon_id', 'auto_delete_at', 'channel_user_id', 'id', 'is_deleted', 'is_filtered', 'is_global', 'message',
    'message_type', 'metadata', 'reply_to_id', 'source_platform', 'stream_id', 'timestamp', 'user_id', 'username',
].sort();
const token = (sub = 'svc:live', cap = 'chat.messages.read') => h.serviceToken([cap], { sub });
const url = () => PATH + '?stream_id=' + stream + '&channel_user_id=' + creator.id;
const call = (path = url(), bearer = token()) => h.http('GET', path, { token: bearer });
async function message(text, o = {}) {
    const row = await h.db.run("INSERT INTO chat_messages (stream_id,channel_user_id,user_id,anon_id,username,message,message_type,is_global,is_deleted,is_filtered,source_platform,metadata,auto_delete_at,timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,COALESCE(?,ov_now()))", [
        o.stream ?? stream, o.channel ?? creator.id, o.user === undefined ? viewer.id : o.user,
        o.anon ?? null, o.name ?? viewer.username, text, o.type ?? 'chat', o.global ?? 0,
        o.deleted ?? 0, o.filtered ?? 0, o.source ?? null, o.metadata ?? null, o.expiry ?? null, o.at ?? null,
    ]);
    return Number(row.lastInsertRowid);
}
function denied(response,status) { assert.equal(response.status,status,response.text); }
function ids(response) { assert.equal(response.status, 200, response.text); return response.body.messages.map((m) => m.id); }
function pref(id,on) {
    return h.db.run("INSERT INTO person_chat_memory_settings(user_id,opted_out) VALUES(?,?) ON CONFLICT(user_id) DO UPDATE SET opted_out=EXCLUDED.opted_out", [id,on]);
}

t('matched, live Chat context and ordinary messages', async () => {
    h=await boot();
    creator=h.addUser('style_creator',{role:'streamer'});
    viewer=h.addUser('style_ordinary_viewer');
    another=h.addUser('style_another_viewer');
    channel=h.addChannel(creator.id);
    stream=h.addStream(creator.id,channel);
    await h.ctx.sync();
    await h.ctx.ensureUsers([creator.id,viewer.id,another.id]);
    await h.db.run('UPDATE ctx_streams SET is_live=1,ended_at=NULL WHERE id=?',[stream]);
    optedIn=await message('ordinary allowed viewer');
    optedOut=await message('ordinary current preference viewer',{user:another.id,name:another.username});
    expires=await message('future explicit expiry',{user:null,anon:'fixture-anon',name:'Guest',expiry:new Date(Date.now()+60000).toISOString()});
});

t('off by default, then direct authorized service only; no cache on errors or success',async()=>{
    delete process.env.OV_CHAT_VIEWER_STYLE_READS;
    denied(await call(),503);
    process.env.OV_CHAT_VIEWER_STYLE_READS='1';
    denied(await call(undefined,null),401);
    denied(await call(url(),token('svc:live','chat.stats.read')),403);
    denied(await call(url(),token('svc:network')),403);
    const good=await call();
    assert.deepEqual(ids(good),[expires,optedOut,optedIn]);
    assert.match(good.headers.get('cache-control'),/private, no-store/);
    assert.match(good.headers.get('vary'),/Authorization/i);
    assert.deepEqual(good.body.messages.map((m)=>Object.keys(m).sort()),[required,required,required]);
    assert.ok(good.body.messages.every((m)=>m.metadata===null));
});

t('current Chat preference is not part of the ordinary history decision',async()=>{
    await pref(another.id,1);
    const out=await call();
    assert.deepEqual(ids(out),[expires,optedIn]);
    assert.equal(out.text.includes('ordinary current preference viewer'),false);
    assert.equal(out.text.includes('opted_out'),false);
    const history=await call('/internal/chat/messages?stream_id='+stream);
    assert.ok(ids(history).includes(optedOut));
    const point=await call('/internal/chat/messages?id='+optedOut);
    assert.deepEqual(ids(point),[optedOut]);
    await pref(another.id,0);
    assert.deepEqual(ids(await call()),[expires,optedOut,optedIn]);
});

t('bounded and stream-owner-specific; stopped or invalid scope returns nothing',async()=>{
    denied(await call(PATH+'?stream_id='+stream),400);
    denied(await call(url()+'&user_id='+viewer.id),400);
    denied(await call(url()+'&limit=0'),400);
    assert.deepEqual(ids(await call(PATH+'?stream_id='+stream+'&channel_user_id='+viewer.id)),[]);
    assert.deepEqual(ids(await call(url()+'&limit=1')),[expires]);
    await h.db.run("UPDATE ctx_streams SET ended_at=ov_now() WHERE id=?",[stream]);
    assert.deepEqual(ids(await call()),[]);
    await h.db.run("UPDATE ctx_streams SET ended_at=NULL WHERE id=?",[stream]);
});

t('moderation, expiry, owner, no raw metadata, and relay hides are fresh',async()=>{
    await message('ignore deleted',{deleted:1});
    await message('ignore moderation',{filtered:1});
    await message('ignore expiry',{expiry:new Date(Date.now()-5000).toISOString()});
    await message('ignore window',{at:new Date(Date.now()-65000).toISOString().slice(0,19).replace('T',' ')});
    await message('ignore global',{global:1});
    await message('ignore donation',{type:'donation'});
    await message('ignore owner',{user:creator.id});
    await message('ignore AI',{source:'ai'});
    await message('ignore AI provenance',{metadata:'{"assistant":true}'});
    await message('ignore malformed provenance',{metadata:'unknown'});
    await message('ignore row opt-out marker',{metadata:'{"do_not_train":true}'});
    const relay=await message('ordinary relay',{user:null,source:'twitch',name:'[twitch] stylesFan'});
    const normal=await message('ordinary row with non-policy sidecar',{metadata:'{"badge":"nice"}'});
    const out=await call();
    assert.deepEqual(ids(out),[normal,relay,expires,optedOut,optedIn]);
    assert.equal(out.text.includes('badge'),false);
    await h.db.run("INSERT INTO hidden_relay_users (channel_id,platform,external_username) VALUES (?, 'twitch', 'stylesfan')",[channel]);
    await h.db.run('UPDATE chat_messages SET is_filtered=1 WHERE id=?',[normal]);
    await h.db.run('DELETE FROM chat_messages WHERE id=?',[expires]);
    assert.deepEqual(ids(await call()),[optedOut,optedIn]);
});
t('the final mounted style read uses current consent, text and relay visibility together', async () => {
    const edited = await message('original editable fixture');
    const deleted = await message('ordinary pending deletion fixture');
    const moderated = await message('ordinary pending moderation fixture');
    const expiring = await message('ordinary pending expiration fixture');
    const stillVisible = await message('ordinary untouched fixture');
    const channelRelay = await message('ordinary channel relay fixture', {
        user: null, source: 'youtube', name: '[YouTube] Κόσμος',
    });
    const globalRelay = await message('ordinary global relay fixture', {
        user: null, name: ' Twitch:anotherGuest',
    });
    const visibleRelay = await message('ordinary unaffected relay fixture', {
        user: null, source: 'kick', name: '[kick] stillHere',
    });
    await pref(viewer.id, 1);
    await pref(another.id, 0);
    // The stream's owner-channel fallback is part of the same visibility snapshot.
    await h.db.run('UPDATE ctx_streams SET channel_id=NULL WHERE id=?', [stream]);

    const get = h.db.get;
    let entered, release;
    const waiting = new Promise((resolve) => { entered = resolve; });
    const proceed = new Promise((resolve) => { release = resolve; });
    h.db.get = async function (sql, params) {
        if (sql.includes('eligible_style_messages AS')) {
            entered();
            await proceed;
        }
        return await get.call(this, sql, params);
    };
    const pending = call();
    try {
        // Queue an authorized read; the normal state transitions finish before its
        // single database snapshot is taken, rather than between policy reads.
        await Promise.race([waiting, pending.then(() => assert.fail('style read did not wait for its database snapshot'))]);
        await pref(viewer.id, 0);
        await pref(another.id, 1);
        await h.db.run('UPDATE chat_messages SET message=? WHERE id=?', ['updated editable fixture', edited]);
        await h.db.run('UPDATE chat_messages SET is_deleted=1 WHERE id=?', [deleted]);
        await h.db.run('UPDATE chat_messages SET is_filtered=1 WHERE id=?', [moderated]);
        await h.db.run('UPDATE chat_messages SET auto_delete_at=? WHERE id=?', [new Date(Date.now() - 5000).toISOString(), expiring]);
        await h.db.run('INSERT INTO hidden_relay_users (channel_id,platform,external_username) VALUES (?, ?, ?)', [channel, 'yt', 'κόσμος']);
        await h.db.run('INSERT INTO hidden_relay_users (channel_id,platform,external_username) VALUES (NULL, ?, ?)', ['twitch', 'anotherguest']);
    } finally {
        h.db.get = get;
        release();
    }

    const out = await pending;
    const current = ids(out);
    for (const id of [optedIn, edited, stillVisible, visibleRelay]) assert.ok(current.includes(id), `expected ${id}`);
    for (const id of [optedOut, deleted, moderated, expiring, channelRelay, globalRelay]) assert.ok(!current.includes(id), `unexpected ${id}`);
    assert.equal(out.body.messages.find((row) => row.id === edited).message, 'updated editable fixture');
    assert.ok(out.body.messages.every((row) => !Object.hasOwn(row, 'opted_out') && row.metadata === null));
    assert.ok(ids(await call('/internal/chat/messages?stream_id=' + stream)).includes(optedOut),
        'the ordinary history is not gated by AI opt-out');
});

t('close',async()=>{
    delete process.env.OV_CHAT_VIEWER_STYLE_READS;
    await h.close();
});
t.run();
