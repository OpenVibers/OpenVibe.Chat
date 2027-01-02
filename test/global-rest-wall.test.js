'use strict';
/**
 * REST POST /api/chat/send (bots) refuses a wall in Global as the socket does (chat-server _chatRulesBlock), also for a line
 * without files: before 01-01 only a line carrying files was checked, so a bot's text-only wall was saved and reached every
 * Global socket. The line is not saved and no Global socket sees it; an ordinary line still goes out, and staff who may
 * bypass moderation still may.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const t = suite('global rest wall');
let h, bot, admin;
const send = (user, message) => h.http('POST', '/api/chat/send', { token: user.token, body: { message } });
const rows = async (user, message) => (await h.db.all('SELECT id FROM chat_messages WHERE user_id = ? AND message = ?', [user.id, message])).length;

t('boot', async () => {
    h = await boot();
    bot = h.addUser('wallbot', { subject: ids.newId('user') });
    admin = h.addUser('wallboss', { subject: ids.newId('user'), role: 'admin' });
    for (const u of [bot, admin]) await h.ctx.upsertUser(h.live.users.get(u.id));
    await h.ctx.sync();
});

t('a text-only wall is refused over REST: not saved, not on any Global socket', async () => {
    const reader = await h.ws({ ip: '198.51.100.140' });
    reader.sendJson({ type: 'join' });
    await reader.next((m) => m.type === 'auth');

    for (const wall of ['[8]'.repeat(167), '░▒▓'.repeat(60)]) {
        const refused = await send(bot, wall);
        assert.strictEqual(refused.status, 400, refused.text);
        assert.match(refused.body.error, /walls of symbols/);
        assert.strictEqual(await rows(bot, wall), 0, 'a refused wall is not saved');
    }

    const ok = await send(bot, 'the stream starts in ten minutes');
    assert.strictEqual(ok.status, 200, ok.text);
    await reader.next((m) => m.type === 'chat' && m.message === 'the stream starts in ten minutes');
    assert.ok(!reader.all.some((m) => m.type === 'chat' && m.user_id === bot.id && m.message !== 'the stream starts in ten minutes'),
        'no wall reached the Global socket before the ordinary line');
    reader.close();
});

t('staff who may bypass moderation may still post one', async () => {
    const wall = '=-'.repeat(80);
    const sent = await send(admin, wall);
    assert.strictEqual(sent.status, 200, sent.text);
    assert.strictEqual(await rows(admin, wall), 1);
});

t.run(async () => { if (h) await h.close(); });
