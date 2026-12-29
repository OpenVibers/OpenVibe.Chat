'use strict';
/**
 * A foreign line in Global has its translation under it, live, after a reload and in the page the server draws; said in a
 * room or in Global itself (the owner, 2026-12-26: "i do like the auto translations tho that is missing from latest version
 * of global"). And the composer has one emoji button.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('global translations');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
let h, ann, host, asked = [];
const join = async (ip, user, room = {}) => {
    const ws = await h.ws({ ip, token: user && user.token });
    ws.sendJson({ type: 'join', ...room, ...(user ? { token: user.token } : {}) });
    await ws.next((m) => m.type === 'auth');
    return ws;
};

t('boot', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    host = h.addUser('hosting', { subject: ids.newId('user'), role: 'streamer' });
    for (const u of [ann, host]) await h.ctx.upsertUser(h.live.users.get(u.id));
    h.addChannel(host.id);
    await h.ctx.sync();
    h.ctx.effects.translate = async (text, channel) => { asked.push([text, channel]); return /merci/.test(text) ? { from: 'fr', to: 'en', text: 'thanks <b>everyone</b>' } : null; };
});

t('said in Global itself: everybody in Global gets the translation, and it is kept', async () => {
    const [w, reader] = [await join('198.51.100.1', ann), await join('198.51.100.2')];
    w.sendJson({ type: 'chat', message: 'merci à tous' });
    const line = await reader.next((m) => m.type === 'chat' && m.message === 'merci à tous');
    const tr = await reader.next((m) => m.type === 'chat_translation');
    assert.deepStrictEqual([tr.id, tr.from, tr.to, tr.text], [line.id, 'fr', 'en', 'thanks <b>everyone</b>']);
    assert.deepStrictEqual(asked[0], ['merci à tous', null]);
    await h.tick(200);
    const page = await (await fetch(`${h.base}/`)).text();
    assert.ok(page.includes('class="oc-translation" lang="en" title="Translated from fr"') && page.includes('thanks &lt;b&gt;everyone&lt;/b&gt;'), 'in the page the server draws, as text');
    for (const ws of [w, reader]) ws.close();
});

t('said in a streamer\'s room: Global gets it with the mirrored line; an English line gets none', async () => {
    const [w, reader] = [await join('198.51.100.3', ann, { channelUserId: host.id }), await join('198.51.100.4')];
    w.sendJson({ type: 'chat', message: 'merci encore' });
    const line = await reader.next((m) => m.type === 'chat' && m.message === 'merci encore');
    assert.strictEqual((await reader.next((m) => m.type === 'chat_translation')).id, line.id);
    await h.tick(1100);
    w.sendJson({ type: 'chat', message: 'thank you all' });
    await reader.next((m) => m.type === 'chat' && m.message === 'thank you all');
    await h.settle(reader);
    assert.strictEqual(reader.all.filter((m) => m.type === 'chat_translation').length, 1);
    for (const ws of [w, reader]) ws.close();
});

t('a line that is held is not translated', async () => {
    const w = await join('198.51.100.5', ann), n = asked.length, word = [['ch', 'ild'].join(''), ['po', 'rn'].join('')].join(' ');   // held in every room
    await h.tick(1100);
    w.sendJson({ type: 'chat', message: `merci ${word}` });
    await w.next((m) => m.type === 'chat' && m.message === `merci ${word}`);
    await h.settle(w);
    assert.strictEqual(asked.length, n);
    w.close();
});

// Live's translation is slow: the line is deleted or edited before it comes. The stub hands back each chain it starts, so the
// test knows when the late answer has been dealt with.
const held = () => {
    let open; const gate = new Promise((r) => { open = r; }), chains = [];
    h.ctx.effects.translate = (text) => ({ then(ok, no) { const p = gate.then(() => ({ from: 'fr', to: 'en', text: `late: ${text}` })).then(ok, no); chains.push(p); return p; } });
    return { open, done: () => Promise.all(chains) };
};
const metaOf = async (id) => JSON.parse((await h.db.get('SELECT metadata FROM chat_messages WHERE id = ?', [id])).metadata || '{}');

t('a translation that comes after its line was deleted or edited goes to nobody and is not kept', async () => {
    const [w, reader] = [await join('198.51.100.6', ann), await join('198.51.100.7')];
    for (const [words, change] of [
        ['merci beaucoup', (id) => h.http('DELETE', `/api/chat/messages/${id}`, { token: ann.token })],
        ['merci bien', (id) => h.http('PATCH', `/api/chat/messages/${id}`, { token: ann.token, body: { message: 'thank you kindly' } })],
    ]) {
        const late = held();
        await h.tick(1100);
        w.sendJson({ type: 'chat', message: words });
        const id = (await reader.next((m) => m.type === 'chat' && m.message === words)).id;
        const changed = await change(id);
        assert.strictEqual(changed.status, 200, changed.text);
        late.open(); await late.done(); await h.settle(reader, w);
        assert.ok(!reader.all.some((m) => m.type === 'chat_translation' && m.id === id), `no translation of "${words}" after the change`);
        assert.ok(!(await metaOf(id)).translation, 'and none kept with the line');
    }
    for (const ws of [w, reader]) ws.close();
});

t('an edited line loses its translation: in the row, in the history, in the page; also one the release before left', async () => {
    h.ctx.effects.translate = async (text) => (/merci/.test(text) ? { from: 'fr', to: 'en', text: `tr: ${text}` } : null);
    const w = await join('198.51.100.8', ann);
    await h.tick(1100);
    w.sendJson({ type: 'chat', message: 'merci mes amis' });
    const id = (await w.next((m) => m.type === 'chat' && m.message === 'merci mes amis')).id;
    await w.next((m) => m.type === 'chat_translation' && m.id === id);
    await h.settle(w);
    for (let i = 0; i < 20 && !(await metaOf(id)).translation; i++) await h.settle(w);
    assert.strictEqual((await metaOf(id)).translation.text, 'tr: merci mes amis');
    assert.strictEqual((await h.http('PATCH', `/api/chat/messages/${id}`, { token: ann.token, body: { message: 'hello my friends' } })).status, 200);
    await h.settle(w);
    assert.ok(!(await metaOf(id)).translation, 'the row no longer carries the old words\' translation');
    const history = await h.http('GET', '/api/chat/global/history');
    const row = history.body.messages.find((m) => Number(m.id) === id);
    assert.ok(row && !JSON.stringify(row.metadata || '').includes('tr: merci'), 'nor the history');
    // A row the running release edited after its translation was kept: the page does not draw the old words' translation.
    const old = await h.db.get(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, metadata, edited_at)
        VALUES (?, 'ann', 'hello again', 'chat', 1, ?, ov_now()) RETURNING id`, [ann.id, JSON.stringify({ translation: { from: 'fr', to: 'en', text: 'stale words' } })]);
    require('../server/chat/history-store').invalidate();
    const page = await (await fetch(`${h.base}/`)).text();
    assert.ok(page.includes(`data-id="${old.id}"`) && !page.includes('stale words'), 'the page leaves an edited line\'s translation out');
    assert.ok(!page.includes('tr: merci mes amis'));
    const chat = read('public/web/chat.js');
    assert.match(chat, /function translationOf\(m\) \{\s+if \(!m \|\| m\.edited_at\) return null;/, 'the browser leaves it out of history rows too');
    assert.match(chat, /function applyEdit\(id, m\) \{[^]*?querySelectorAll\('[^']*\.oc-translation'\)/, 'and takes it away when the line is edited live');
    w.close();
});

t('the page hears of it, and the box has one emoji button', async () => {
    const chat = read('public/web/chat.js');
    assert.match(chat, /m\.type === 'chat_translation' && m\.id\) \{\s+translated\(/);
    assert.match(chat, /translated\(li, translationOf\(m\)\);/, 'a line from the history too');
    assert.match(read('public/web/emote-picker.js'), /if \(form\.__ovcComposer \|\| form\.querySelector\('\.ovt-c-tools'\)\) return;/, 'the shared box has the same emotes behind its own button');
});

t.run(async () => { if (h) await h.close(); });
