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

t('a line automod holds is not translated in Global', async () => {
    const w = await join('198.51.100.5', ann), n = asked.length, word = ['k', 'y', 'k', 'e'].join('');
    await h.tick(1100);
    w.sendJson({ type: 'chat', message: `merci ${word}` });
    await w.next((m) => m.type === 'chat' && m.message === `merci ${word}`);
    await h.settle(w);
    assert.strictEqual(asked.length, n);
    w.close();
});

t('the page hears of it, and the box has one emoji button', async () => {
    const chat = read('public/web/chat.js');
    assert.match(chat, /m\.type === 'chat_translation' && m\.id\) \{\s+translated\(/);
    assert.match(chat, /translated\(li, translationOf\(m\)\);/, 'a line from the history too');
    assert.match(read('public/web/emote-picker.js'), /if \(form\.__ovcComposer \|\| form\.querySelector\('\.ovt-c-tools'\)\) return;/, 'the shared box has the same emotes behind its own button');
});

t.run(async () => { if (h) await h.close(); });
