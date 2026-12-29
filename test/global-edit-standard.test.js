'use strict';
/**
 * An edit meets the Global standard a new line meets (server/chat/global-standard.js, message-edits.js, the PATCH route):
 *   - a stream line edited into a slur or a wall stays edited in its own room (the streamer's rules) and leaves Global
 *     live, like the run guard retracts a line: Global sockets get its id in delete-messages, never the new words;
 *   - an ordinary edit still reaches Global, and Global's history and front page hide the edited row;
 *   - a line said in Global itself cannot be edited into a wall (422, the row unchanged); edited into a slur it is held back.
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
    const channel = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channel);
    await h.setChannelSettings(channel, { slur_filter_enabled: 1 });   // without it Global shows the room's lines as they are (global-held-lines.test.js)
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

t('a Global line cannot be edited into a wall; Global has no word rule, so any other edit stands', async () => {
    const sent = await chat('POST', '/send', ann, { message: 'hello everyone' });
    assert.strictEqual(sent.status, 200, sent.text);
    const id = await saved(ann, 'hello everyone');
    assert.ok(id > 0, sent.text);
    const refused = await chat('PATCH', `/messages/${id}`, ann, { message: '[8]'.repeat(167) });
    assert.strictEqual(refused.status, 422, refused.text);
    assert.match(refused.body.error, /walls/);
    assert.strictEqual((await h.db.get('SELECT message, edited_at FROM chat_messages WHERE id = ?', [id])).message, 'hello everyone', 'the row is unchanged');
    assert.strictEqual((await chat('PATCH', `/messages/${id}`, ann, { message: 'hello all' })).status, 200);

    const reader = await h.ws({ ip: '198.51.100.70' });
    reader.sendJson({ type: 'join' });
    await reader.next((m) => m.type === 'auth');
    assert.strictEqual((await chat('PATCH', `/messages/${id}`, ann, { message: `hello ${slur}` })).status, 200);
    assert.strictEqual((await reader.next((m) => m.type === 'chat_edited' && m.id === id)).message.message, `hello ${slur}`);
    assert.strictEqual((await chat('GET', '/global/history', null)).body.messages.find((m) => m.id === id).message, `hello ${slur}`);
    reader.close();
});
/** One line by this person in the stream's room (Anti-Slur Nudge is on there). One socket a line: the flood limit is per address. */
let seat = 100;
const inRoom = async (user, message) => {
    const s = await h.ws({ ip: `198.51.100.${++seat}`, token: user.token, stream: streamId });
    s.sendJson({ type: 'join', streamId, token: user.token });
    await s.next((m) => m.type === 'auth');
    s.sendJson({ type: 'chat', message });
    const { id } = await s.next((m) => m.type === 'chat' && m.message === message && m.user_id === user.id);
    s.close();
    return Number(id);
};
// A slur spelled one letter a line is one too in such a room (global-standard's runs): an edit that turns the last line of such
// a run into the last letter must not put the spelled slur there, nor on Global.
const letters = ['k', 'y', 'k', 'e'];
t('a mirrored edit that completes a slur spelled across short lines takes the run off Global', async () => {
    const room = await h.ws({ ip: '198.51.100.81', token: ann.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: ann.token });
    await room.next((m) => m.type === 'auth');
    const global = await h.ws({ ip: '198.51.100.82' });
    global.sendJson({ type: 'join' });
    await global.next((m) => m.type === 'auth');
    const run = [];
    for (const [i, w] of ['k', 'y', 'k', 'x'].entries()) {
        // One socket a line: the room's flood limit is per address, and a run is a few lines within a minute.
        const s = await h.ws({ ip: `198.51.100.${90 + i}`, token: ann.token, stream: streamId });
        s.sendJson({ type: 'join', streamId, token: ann.token });
        await s.next((m) => m.type === 'auth');
        s.sendJson({ type: 'chat', message: w });
        const id = (await room.next((m) => m.type === 'chat' && m.message === w && !run.includes(m.id))).id;
        run.push(id);
        await global.next((m) => m.type === 'chat' && m.id === id);
        s.close();
    }
    const last = run[run.length - 1];
    const edited = await chat('PATCH', `/messages/${last}`, ann, { message: 'e' });
    assert.strictEqual(edited.status, 200, edited.text);
    assert.ok(!('global_retract' in edited.body.message), 'the reply carries the message only');
    await room.next((m) => m.type === 'chat_edited' && m.id === last && m.message.message === 'e');
    const gone = await global.next((m) => m.type === 'delete-messages' && (m.ids || []).includes(last));
    assert.deepStrictEqual([...gone.ids].sort((a, b) => a - b), run, 'the whole run leaves Global, as the run guard retracts it');
    assert.ok(!global.all.some((m) => m.type === 'chat_edited' && m.id === last), 'the completing letter never reaches a Global socket');
    const history = await chat('GET', '/global/history', null);
    assert.ok(!(history.body.messages || []).some((m) => run.includes(Number(m.id))), 'Global history hides the run as well');
    room.close(); global.close();
});

t('edited into the last letter of a spelled slur: the whole run is held, quietly', async () => {
    const cat = h.addUser('cat', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(cat.id));
    const run = [];
    for (const w of ['k', 'y', 'k', 'x']) {
        run.push(await inRoom(cat, w));
    }
    assert.strictEqual((await chat('PATCH', `/messages/${run[3]}`, cat, { message: 'z' })).status, 200, 'another letter is fine');
    const held = await chat('PATCH', `/messages/${run[3]}`, cat, { message: 'e' });
    assert.strictEqual(held.status, 200, held.text);
    const rows = await h.db.all('SELECT held, is_deleted FROM chat_messages WHERE id = ANY(?) ORDER BY id', [run]);
    assert.deepStrictEqual(rows.map((r) => [r.held, Number(r.is_deleted)]), run.map(() => ['word', 1]), 'all four are held');
    const seen = (who) => chat('GET', '/global/history', who).then((r) => r.body.messages.filter((m) => run.includes(Number(m.id))).length);
    assert.deepStrictEqual([await seen(null), await seen(cat)], [0, 4], 'its writer sees them all, nobody else any');
});

t('two edits at once cannot each complete half of a spelled slur', async () => {
    const author = h.addUser('twice', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(author.id));
    await h.ctx.sync();
    const run = [];
    for (const w of ['k', 'y', 'x', 'w']) {
        run.push(await inRoom(author, w));
    }
    // Both edits have read and checked before either writes: each must look again at the other's words inside its write.
    const tx = h.db.tx;
    let release;
    const bothHere = new Promise((r) => { release = r; });
    let arrived = 0;
    h.db.tx = async (...args) => {
        if (++arrived === 2) { h.db.tx = tx; release(); }
        await bothHere;
        return tx(...args);
    };
    const [a, b] = await Promise.all([
        chat('PATCH', `/messages/${run[2]}`, author, { message: letters[2] }),
        chat('PATCH', `/messages/${run[3]}`, author, { message: letters[3] }),
    ]).finally(() => { h.db.tx = tx; });
    assert.deepStrictEqual([a.status, b.status], [200, 200], `${a.text} ${b.text}`);
    const left = (await h.db.all('SELECT message FROM chat_messages WHERE id = ANY(?) AND is_deleted = 0 ORDER BY id', [run])).map((r) => r.message);
    assert.strictEqual(left.length, 0, 'the one that came second saw the other\'s words: the run is held whole');
});
t.run(async () => { if (h) await h.close(); });
