'use strict';
/**
 * An edit meets the Global standard a new line meets (server/chat/global-standard.js, message-edits.js, the PATCH route):
 *   - a stream line edited into a slur or a wall stays edited in its own room (the streamer's rules) and leaves Global
 *     live, like the run guard retracts a line: Global sockets get its id in delete-messages, never the new words;
 *   - an ordinary edit still reaches Global, and Global's history and front page hide the edited row;
 *   - a line said in Global itself cannot be edited into a slur or a wall (422, the row unchanged); staff may, as at send.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const t = suite('global edit standard');
const slur = ['k', 'y', 'k', 'e'].join('');   // a built-in pattern, spelled out at run time
let h, streamer, ann, mod, streamId;
const saved = async (user, message) => Number((await h.db.get('SELECT id FROM chat_messages WHERE user_id = ? AND message = ? ORDER BY id DESC LIMIT 1', [user.id, message]) || {}).id);
const chat = (method, path, user, body) => h.http(method, `/api/chat${path}`, { token: user && user.token, body });

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('streamer', { subject: ids.newId('user') });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    mod = h.addUser('moderator', { subject: ids.newId('user'), role: 'global_mod' });
    for (const u of [streamer, ann, mod]) await h.ctx.upsertUser(h.live.users.get(u.id));
    streamId = h.addStream(streamer.id, h.addChannel(streamer.id));
    await h.ctx.sync();
});

t('a mirrored line edited into a slur or a wall stays in its room and leaves Global', async () => {
    const room = await h.ws({ ip: '198.51.100.61', token: ann.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: ann.token });
    await room.next((m) => m.type === 'auth');
    const global = await h.ws({ ip: '198.51.100.62' });
    global.sendJson({ type: 'join' });
    await global.next((m) => m.type === 'auth');

    room.sendJson({ type: 'chat', message: 'what a play' });
    const id = (await room.next((m) => m.type === 'chat' && m.message === 'what a play')).id;
    await global.next((m) => m.type === 'chat' && m.id === id);

    const ok = await chat('PATCH', `/messages/${id}`, ann, { message: 'what a great play' });
    assert.strictEqual(ok.status, 200, ok.text);
    assert.ok(!('global_shown' in ok.body.message), 'the reply carries the message only');
    assert.strictEqual((await global.next((m) => m.type === 'chat_edited' && m.id === id)).message.message, 'what a great play', 'an ordinary edit reaches Global');

    for (const words of [`you ${slur}`, '░▒▓'.repeat(60)]) {
        const edited = await chat('PATCH', `/messages/${id}`, ann, { message: words });
        assert.strictEqual(edited.status, 200, edited.text);
        assert.strictEqual((await room.next((m) => m.type === 'chat_edited' && m.id === id && m.message.message === words)).message.message, words, 'the room keeps its own rules');
        const gone = await global.next((m) => m.type === 'delete-messages' && (m.ids || []).includes(id));
        assert.deepStrictEqual(gone.ids, [id]);
        assert.ok(!global.all.some((m) => m.type === 'chat_edited' && m.message && m.message.message === words), 'the new words never reach a Global socket');
    }

    const history = await chat('GET', '/global/history', null);
    assert.strictEqual(history.status, 200, history.text);
    assert.ok(!(history.body.messages || []).some((m) => Number(m.id) === id), 'Global history hides the edited row');
    const page = await h.http('GET', '/', {});
    assert.ok(!page.text.includes(`data-id="${id}"`), 'the front page hides it too');
    room.close(); global.close();
});

t('a Global line cannot be edited into a slur or a wall; staff can, as at send', async () => {
    const sent = await chat('POST', '/send', ann, { message: 'hello everyone' });
    assert.strictEqual(sent.status, 200, sent.text);
    const id = await saved(ann, 'hello everyone');
    assert.ok(id > 0, sent.text);
    for (const [words, rule] of [[`hello ${slur}`, /slurs/], ['[8]'.repeat(167), /walls/]]) {
        const refused = await chat('PATCH', `/messages/${id}`, ann, { message: words });
        assert.strictEqual(refused.status, 422, refused.text);
        assert.match(refused.body.error, rule);
    }
    assert.strictEqual((await h.db.get('SELECT message, edited_at FROM chat_messages WHERE id = ?', [id])).message, 'hello everyone', 'the row is unchanged');
    assert.strictEqual((await chat('PATCH', `/messages/${id}`, ann, { message: 'hello all' })).status, 200);

    assert.strictEqual((await chat('POST', '/send', mod, { message: 'staff line' })).status, 200);
    const staffId = await saved(mod, 'staff line');
    assert.strictEqual((await chat('PATCH', `/messages/${staffId}`, mod, { message: `quoting ${slur} for the rules` })).status, 200, 'staff bypass, as at send');
});
t.run(async () => { if (h) await h.close(); });
