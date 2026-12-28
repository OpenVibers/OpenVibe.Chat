'use strict';
/**
 * Global's refusals name the send they refuse (plan card 43, CHAT-UX-01). A `chat` send that carries its own `ref` and
 * is refused (too fast, said already, a wall, the guest limit, not saved, banned) gets the same private frame as before
 * plus that `ref`, so Global's box can put the words back. Nothing refused is stored or shown. A send without a ref
 * (Live's chat, bots), a ref that is not a short word, and a command's own answer get no ref.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const { createGuestCaps } = require('../server/chat/guest-caps');

const t = suite('global-chat-refused');
let h, bob, reader, bobWs, since = 0;

async function joined(opts) {
    const ws = await h.ws({ ip: opts.ip });
    ws.sendJson({ type: 'join', ...(opts.token ? { token: opts.token } : {}) });
    await ws.next((m) => m.type === 'auth' && (!opts.token || m.authenticated));
    return ws;
}
const stored = async (text) => Number((await h.db.get('SELECT COUNT(*) AS c FROM chat_messages WHERE message = ? AND id > ?', [text, since])).c);
const strip = ({ __taken, ...frame }) => frame;

t('boot', async () => {
    h = await boot();
    bob = h.addUser('bobref', { subject: 'usr_01J9RFRFRFRFRFRFRFRFRFRFRF' });
    await h.ctx.sync();
    since = Number((await h.db.get('SELECT COALESCE(MAX(id), 0) AS m FROM chat_messages')).m);
    reader = await joined({ ip: '198.51.100.70' });
    bobWs = await joined({ ip: '198.51.100.71', token: bob.token });
    const auth = bobWs.all.find((m) => m.type === 'auth' && m.authenticated);
    assert.ok(auth && Number(auth.user_id) === Number(bob.id), 'bob is signed in: ' + JSON.stringify(auth));
});

t('too fast: the reason comes back with the ref, nothing is stored or shown', async () => {
    bobWs.sendJson({ type: 'chat', message: 'first line', ref: 'gA1' });
    await reader.next((m) => m.type === 'chat' && m.message === 'first line');
    bobWs.sendJson({ type: 'chat', message: 'second line', ref: 'gA2' });
    const r = await bobWs.next((m) => m.type === 'system' && m.ref === 'gA2');
    assert.deepStrictEqual(strip(r), { type: 'system', message: 'Slow down! You are sending messages too fast.', ref: 'gA2', private: true });
    assert.ok(await reader.quiet((m) => m.message === 'second line'), 'the refused line was not shown');
    assert.ok(!reader.all.some((m) => m.ref), 'nobody else hears a ref');
    assert.strictEqual(await stored('second line'), 0);
});

t('a wall: refused by its ref', async () => {
    await h.tick(1100);
    const wall = '[8]'.repeat(167);
    bobWs.sendJson({ type: 'chat', message: wall, ref: 'g-wall_3' });
    const r = await bobWs.next((m) => m.type === 'system' && m.ref === 'g-wall_3');
    assert.match(r.message, /global chat does not allow walls/);
    assert.ok(await reader.quiet((m) => m.message === wall));
    assert.strictEqual(await stored(wall), 0);
});

t('said already: refused by its ref', async () => {
    for (const line of ['same', 'same', 'same']) {
        await h.tick(1100);
        bobWs.sendJson({ type: 'chat', message: line, ref: 'gS' });
        await reader.next((m) => m.type === 'chat' && m.message === line);
    }
    await h.tick(1100);
    bobWs.sendJson({ type: 'chat', message: 'same', ref: 'gS4' });
    const r = await bobWs.next((m) => m.type === 'system' && m.ref === 'gS4');
    assert.strictEqual(r.message, 'You already said that. Try something new.');
});

t('not saved: the error names the ref, and nothing goes out', async () => {
    await h.tick(1100);
    const orig = h.db.saveChatMessage;
    h.db.saveChatMessage = async () => { throw new Error('disk full'); };
    try {
        bobWs.sendJson({ type: 'chat', message: 'lost to the disk', ref: 'gD' });
        const r = await bobWs.next((m) => m.type === 'error' && m.ref === 'gD');
        assert.strictEqual(r.message, 'Your message could not be sent. Please try again.');
        assert.ok(await reader.quiet((m) => m.message === 'lost to the disk'));
    } finally { h.db.saveChatMessage = orig; }
});

t('no ref, or a ref that is not a short word: the frame as before', async () => {
    for (const [i, ref] of [undefined, '<b>x</b>', 'x'.repeat(41), 7].entries()) {
        await h.tick(1100);
        const wall = ['ha', 'xo', 'lo', 'ab'][i].repeat(150);   // each its own: one wall a fourth time is "said already"
        const n = bobWs.all.length;
        bobWs.sendJson({ type: 'chat', message: wall, ...(ref === undefined ? {} : { ref }) });
        const r = await bobWs.next((m) => m.type === 'system' && /global chat does not allow walls/.test(m.message) && bobWs.all.indexOf(m) >= n);
        assert.ok(!('ref' in r), 'no ref for ' + JSON.stringify(ref));
    }
});

t("a command's answer is not a refusal: it carries no ref", async () => {
    await h.tick(1100);
    bobWs.sendJson({ type: 'chat', message: '/spoiler', ref: 'gC' });
    const r = await bobWs.next((m) => m.type === 'system' && /Usage: \/spoiler/.test(m.message));
    assert.ok(!('ref' in r));
});

t("a guest's day is full: refused by its ref", async () => {
    const was = h.chatServer.guestCaps;
    h.chatServer.guestCaps = createGuestCaps({ perDay: 1, linksPerDay: 1, allPerDay: 100 });
    try {
        const guest = await joined({ ip: '198.51.100.72' });
        guest.sendJson({ type: 'chat', message: 'a guest says hi', ref: 'gG1' });
        await reader.next((m) => m.type === 'chat' && m.message === 'a guest says hi');
        await h.tick(1100);
        guest.sendJson({ type: 'chat', message: 'and again', ref: 'gG2' });
        const r = await guest.next((m) => m.type === 'system' && m.ref === 'gG2');
        assert.match(r.message, /anon messages\. Sign in \(free\)/);
        assert.strictEqual(await stored('and again'), 0);
    } finally { h.chatServer.guestCaps = was; }
});

t('banned site-wide: refused by its ref', async () => {
    await h.tick(1100);
    h.live.addBan({ user_id: bob.id });
    await h.ctx.invalidateBans();
    bobWs.sendJson({ type: 'chat', message: 'let me in', ref: 'gB' });
    const r = await bobWs.next((m) => m.type === 'system' && m.ref === 'gB');
    assert.strictEqual(r.message, 'You are banned from this chat.');
    assert.strictEqual(await stored('let me in'), 0);
});

t.run(() => h && h.close());
