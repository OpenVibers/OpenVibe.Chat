'use strict';
/**
 * An edit of a line in a stream's or a channel's room meets that channel's own rules, as a new line there does
 * (server/chat/room-text-rules.js, message-edits.js, chat-server _chatRulesBlock):
 *   - its longest line, links off and GIF hosts refuse the edit (422) and leave the row as it was;
 *   - a line of the channel's room said while it was offline meets the rules of the channel's latest stream;
 *   - Global's own lines are not the channel's: the same edit stands there; staff may still post a link where links are off;
 *   - a picked picture's bare address becomes its [gif:] tag before the rules read it, and the tag is kept, as at send;
 *   - links turned off while the edit waits (here: on its link card) stop it inside the write.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const t = suite('room edit rules');
let h, streamer, ann, mod, channel, streamId;
const chat = (method, path, user, body) => h.http(method, `/api/chat${path}`, { token: user && user.token, body });
const RULES = { max_message_length: 80, links_allowed: 0 };
const line = async (user, message, { stream = null, channelUser = null } = {}) => Number((await h.db.run(
    'INSERT INTO chat_messages (user_id, username, message, message_type, is_global, stream_id, channel_user_id, subject_id, timestamp) VALUES (?, ?, ?, \'chat\', ?, ?, ?, ?, ?)',
    [user.id, user.username, message, stream || channelUser ? 0 : 1, stream, channelUser, user.subject_id, new Date().toISOString()])).lastInsertRowid);
// Plain words of a given length (one letter repeated is spam on its own).
const said = (n) => 'that was a great round and I think the next one will be even better, well played all '.repeat(3).slice(0, n - 1) + '!';
const words = async (id) => (await h.db.get('SELECT message, edited_at FROM chat_messages WHERE id = ?', [id]));

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('streamer', { subject: ids.newId('user') });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    mod = h.addUser('moderator', { subject: ids.newId('user'), role: 'global_mod' });
    for (const u of [streamer, ann, mod]) await h.ctx.upsertUser(h.live.users.get(u.id));
    channel = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channel);
    await h.setChannelSettings(channel, RULES);
    await h.ctx.sync();
});

t('a stream line sent in the room cannot be edited past the channel\'s length, link or GIF rules', async () => {
    const room = await h.ws({ ip: '198.51.100.31', token: ann.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: ann.token });
    await room.next((m) => m.type === 'auth');
    room.sendJson({ type: 'chat', message: 'see https://example.com' });
    assert.match((await room.next((m) => m.type === 'system' && /Links/.test(m.message))).message, /Links are disabled in this channel chat/, 'sending still refuses a link');
    // Another socket for the next line: the room's flood limit is per address.
    const second = await h.ws({ ip: '198.51.100.32', token: ann.token, stream: streamId });
    second.sendJson({ type: 'join', streamId, token: ann.token });
    await second.next((m) => m.type === 'auth');
    second.sendJson({ type: 'chat', message: 'what a play' });
    const id = Number((await room.next((m) => m.type === 'chat' && m.message === 'what a play')).id);
    second.close();

    for (const [text, why] of [
        ['see https://example.com', /Links are disabled in this channel chat/],
        ['see www.example.com', /Links are disabled/],
        [said(81), /Max 80 characters/],
        ['[gif:https://gifs.example.net/a.gif]', /Only GIFs from/],
    ]) {
        const refused = await chat('PATCH', `/messages/${id}`, ann, { message: text });
        assert.strictEqual(refused.status, 422, `${text}: ${refused.text}`);
        assert.match(refused.body.error, why);
        const row = await words(id);
        assert.deepStrictEqual([row.message, row.edited_at], ['what a play', null], 'the row is unchanged');
    }
    const ok = await chat('PATCH', `/messages/${id}`, ann, { message: said(80) });
    assert.strictEqual(ok.status, 200, ok.text);
    assert.ok(!room.all.some((m) => m.type === 'chat_edited' && /example/.test(JSON.stringify(m))), 'no refused words reached the room');
    room.close();
});

t('a line of the channel\'s room said offline meets the rules of its latest stream', async () => {
    const id = await line(ann, 'hello channel', { channelUser: streamer.id });
    const refused = await chat('PATCH', `/messages/${id}`, ann, { message: 'go to https://example.com' });
    assert.strictEqual(refused.status, 422, refused.text);
    assert.strictEqual((await words(id)).message, 'hello channel');
});

t('Global keeps its own rules, and staff may post a link where links are off', async () => {
    const global = await line(ann, 'hello everyone');
    const there = await chat('PATCH', `/messages/${global}`, ann, { message: 'see https://example.com' });
    assert.strictEqual(there.status, 200, there.text);
    const staffLine = await line(mod, 'pinned soon', { stream: streamId });
    const staff = await chat('PATCH', `/messages/${staffLine}`, mod, { message: 'rules: https://example.com/rules' });
    assert.strictEqual(staff.status, 200, staff.text);
    const long = await chat('PATCH', `/messages/${staffLine}`, mod, { message: said(81) });
    assert.strictEqual(long.status, 422, 'the length is the channel\'s for staff too, as at send');
});

t('picked-gif: a picked picture\'s bare address is kept and drawn as the GIF it is at send, where links are off', async () => {
    const picture = 'https://media.tenor.com/demo.gif';
    const room = await h.ws({ ip: '198.51.100.33', token: ann.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: ann.token });
    await room.next((m) => m.type === 'auth');
    room.sendJson({ type: 'chat', message: picture });
    const sent = await room.next((m) => m.type === 'chat' && /demo\.gif/.test(m.message));
    assert.strictEqual(sent.message, `[gif:${picture}]`, 'send turns the picture into the tag');

    const id = await line(ann, 'what a play', { stream: streamId });
    const ordinary = await chat('PATCH', `/messages/${id}`, ann, { message: 'https://example.com' });
    assert.strictEqual(ordinary.status, 422, ordinary.text);
    assert.match(ordinary.body.error, /Links are disabled/);
    assert.deepStrictEqual(Object.values(await words(id)), ['what a play', null], 'an ordinary link leaves the row as it was');

    const edited = await chat('PATCH', `/messages/${id}`, ann, { message: picture });
    assert.strictEqual(edited.status, 200, edited.text);
    assert.strictEqual(edited.body.message.message, sent.message, 'the edit answers with what send keeps');
    assert.strictEqual((await words(id)).message, sent.message, 'the tag is stored, as at send');
    const shown = await room.next((m) => m.type === 'chat_edited' && Number(m.id) === id);
    assert.strictEqual(shown.message.message, sent.message, 'the room draws the GIF');
    room.close();
});

t('links turned off while the edit waits stop it inside the write', async () => {
    await h.setChannelSettings(channel, { max_message_length: 80, links_allowed: 1 });
    const id = await line(ann, 'soon a link', { stream: streamId });
    const linkCards = require('../server/chat/link-cards');
    const forSend = linkCards.forSend;
    let arrived, go;
    const here = new Promise((r) => { arrived = r; }), held = new Promise((r) => { go = r; });
    linkCards.forSend = async (...args) => { arrived(); await held; return forSend(...args); };
    try {
        const pending = chat('PATCH', `/messages/${id}`, ann, { message: 'see https://example.com' });
        await here;   // checked and allowed; now the streamer turns links off
        await h.setChannelSettings(channel, RULES);
        go();
        const edited = await pending;
        assert.strictEqual(edited.status, 422, edited.text);
        assert.match(edited.body.error, /Links are disabled/);
        assert.strictEqual((await words(id)).message, 'soon a link');
    } finally { linkCards.forSend = forSend; }
});
t.run(async () => { if (h) await h.close(); });
