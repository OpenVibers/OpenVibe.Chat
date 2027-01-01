'use strict';
/**
 * A refused /me, /tts or /shrug names the send it refuses (plan card 43, CHAT-UX-01). Their words are checked like a
 * chat line (_commandTextBlocked); when the rules say no, the private frame carries the send's `ref` as a refused chat
 * line does, so Global's box puts "/me …" back. Nothing refused is shown or read out. A command's own answer (its
 * usage line) and a send without a ref get the frame as before.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('global-command-refused');
let h, bob, reader, bobWs;

async function joined(opts) {
    const ws = await h.ws({ ip: opts.ip });
    ws.sendJson({ type: 'join', ...(opts.token ? { token: opts.token } : {}) });
    await ws.next((m) => m.type === 'auth' && (!opts.token || m.authenticated));
    return ws;
}
const WALL = /global chat does not allow walls/;

t('boot', async () => {
    h = await boot();
    bob = h.addUser('bobcmd', { subject: 'usr_01J9CMCMCMCMCMCMCMCMCMCMCM' });
    await h.ctx.sync();
    reader = await joined({ ip: '198.51.100.80' });
    bobWs = await joined({ ip: '198.51.100.81', token: bob.token });
    assert.ok(bobWs.all.some((m) => m.type === 'auth' && m.authenticated), 'bob is signed in');
});

t('/me with a wall: the reason comes back with the ref, and the room sees nothing', async () => {
    const wall = '[8]'.repeat(160);
    bobWs.sendJson({ type: 'chat', message: `/me ${wall}`, ref: 'gMe1' });
    const r = await bobWs.next((m) => m.type === 'system' && WALL.test(m.message));
    assert.strictEqual(r.ref, 'gMe1');
    assert.ok(await reader.quiet((m) => typeof m.message === 'string' && m.message.includes(wall)), 'the action was not shown');
    assert.ok(!reader.all.some((m) => m.ref), 'nobody else hears a ref');
});

t('/tts with a wall: refused by its ref, nothing is read out', async () => {
    await h.tick(1100);
    const wall = 'ab'.repeat(140);
    bobWs.sendJson({ type: 'chat', message: `/tts ${wall}`, ref: 'gTts-2' });
    const r = await bobWs.next((m) => m.type === 'system' && WALL.test(m.message));
    assert.strictEqual(r.ref, 'gTts-2');
    assert.ok(await reader.quiet((m) => (m.type === 'tts' || m.type === 'tts-audio') || (typeof m.message === 'string' && m.message.includes(wall))));
});

t('/shrug with a wall: refused by its ref', async () => {
    await h.tick(1100);
    bobWs.sendJson({ type: 'chat', message: `/shrug ${'xo'.repeat(150)}`, ref: 'gSh' });
    const r = await bobWs.next((m) => m.type === 'system' && WALL.test(m.message));
    assert.strictEqual(r.ref, 'gSh');
});

t('a refused /me without a ref: the frame as before', async () => {
    await h.tick(1100);
    const n = bobWs.all.length;
    bobWs.sendJson({ type: 'chat', message: `/me ${'lo'.repeat(150)}` });
    const r = await bobWs.next((m) => m.type === 'system' && WALL.test(m.message) && bobWs.all.indexOf(m) >= n);
    assert.ok(!('ref' in r));
});

t("/me's usage line is the command's answer: no ref", async () => {
    await h.tick(1100);
    bobWs.sendJson({ type: 'chat', message: '/me', ref: 'gU' });
    const r = await bobWs.next((m) => m.type === 'system' && m.message === 'Usage: /me <action>');
    assert.ok(!('ref' in r));
});

t('an allowed /me is shown and gets no refusal', async () => {
    await h.tick(1100);
    bobWs.sendJson({ type: 'chat', message: '/me waves', ref: 'gOk' });
    const line = await reader.next((m) => m.type === 'chat' && m.is_action && /waves$/.test(m.message));
    assert.ok(!('ref' in line));
    assert.ok(await bobWs.quiet((m) => m.ref === 'gOk'), 'no frame names an allowed send');
});

t.run(() => h && h.close());
