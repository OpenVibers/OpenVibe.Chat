'use strict';
/**
 * Live's equip/unequip announcement through Chat's typed ingress: the person's cached decor is
 * replaced so their next message carries the new hat at once, and every open chat socket gets
 * `decor-updated` so existing messages can redraw without a reload. Swapping hats and unequipping
 * both announce the new state.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('decor updates');
let h, viewer, streamer, streamId, channelId, room, globalRoom, otherChat;

const invalidate = (body) => h.http('POST', '/internal/chat/invalidate', {
    body,
    token: h.serviceToken(['chat.cache.invalidate']),
});

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('decor-streamer', { role: 'streamer' });
    viewer = h.addUser('decor-viewer', { subject: ids.newId('user') });
    channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    h.live.decor.set(Number(viewer.id), { cosmetic: { hatFX: { itemId: 'hat_basic_cap', hatChar: '🧢', cssClass: '🧢', animated: null } }, tag: null });
    await h.ctx.upsertUser(h.live.users.get(viewer.id));
    room = await h.ws({ token: viewer.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
    otherChat = await h.ws();
    otherChat.sendJson({ type: 'join' });
    await otherChat.next((m) => m.type === 'auth');
});

t('equip -> next message has the new hat; every open chat and overlay socket is told; swap and unequip follow', async () => {
    room.sendJson({ type: 'chat', message: 'before the crown' });
    const before = await globalRoom.next((m) => m.type === 'chat' && m.message === 'before the crown');
    assert.strictEqual(before.hatFX && before.hatFX.hatChar, '🧢', 'old hat in the decor cache');

    const crown = { hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' } };
    const equipped = await invalidate({ key: 'decor:equip:1', user: viewer.id, decor: crown });
    assert.strictEqual(equipped.status, 200, equipped.text);
    const frames = await Promise.all([room, globalRoom, otherChat].map((ws) => ws.next((m) => m.type === 'decor-updated' && m.user_id === viewer.id)));
    for (const frame of frames) assert.deepStrictEqual(frame.decor, crown, 'every open chat gets the new decor');

    await h.sleep(1050);
    room.sendJson({ type: 'chat', message: 'after the crown' });
    const after = await globalRoom.next((m) => m.type === 'chat' && m.message === 'after the crown');
    assert.strictEqual(after.hatFX && after.hatFX.hatChar, '👑', 'next message carries the new hat without waiting for TTL.decor');

    const wizard = { hatFX: { itemId: 'hat_wizard', hatChar: '🧙', cssClass: '🧙', animated: 'float' } };
    assert.strictEqual((await invalidate({ key: 'decor:swap:1', user: viewer.id, decor: wizard })).status, 200);
    const swapped = await room.next((m) => m.type === 'decor-updated' && m.user_id === viewer.id && m.decor.hatFX && m.decor.hatFX.hatChar === '🧙');
    assert.deepStrictEqual(swapped.decor, wizard, 'swapping back/around announces the new hat');
    await h.sleep(1050);
    room.sendJson({ type: 'chat', message: 'after the swap' });
    const wizardLine = await globalRoom.next((m) => m.type === 'chat' && m.message === 'after the swap');
    assert.strictEqual(wizardLine.hatFX && wizardLine.hatFX.hatChar, '🧙');

    assert.strictEqual((await invalidate({ key: 'decor:unequip:1', user: viewer.id, decor: {} })).status, 200);
    const cleared = await otherChat.next((m) => m.type === 'decor-updated' && m.user_id === viewer.id && Object.keys(m.decor || {}).length === 0);
    assert.deepStrictEqual(cleared.decor, {}, 'unequip announces the empty decor');
    await h.sleep(1050);
    room.sendJson({ type: 'chat', message: 'after unequip' });
    const plain = await globalRoom.next((m) => m.type === 'chat' && m.message === 'after unequip');
    assert.ok(!plain.hatFX, 'unequipped message carries no hat');
});

t('invalid decor hints are refused and the browser chat redraws the shared item classes in place', async () => {
    assert.strictEqual((await invalidate({ key: 'decor:bad:1', user: viewer.id, decor: { hatFX: { hatChar: 'x', animated: 'spin' } } })).status, 400);
    assert.strictEqual((await invalidate({ key: 'decor:bad:2', decor: {} })).status, 400);
    assert.strictEqual((await invalidate({ key: 'decor:bad:3', user: viewer.id, decor: { nameFX: { cssClass: 'evil" onload="x' } } })).status, 400);
    const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
    assert.ok(client.includes('function applyDecorUpdate(msg)'), 'the chat client applies decor updates');
    assert.ok(client.includes("m.type === 'decor-updated'"), 'the global and room sockets handle decor-updated');
    assert.strictEqual(client.split("m.type === 'decor-updated'").length - 1, 2, 'both global and room sockets handle it');
    assert.ok(client.includes('window.OpenVibeItems.apply(el, rendered.slots, rendered.defs)'), 'existing names redraw with the shared items renderer');
    assert.match(client, /li\.dataset\.user/);
});

t.run(async () => {
    if (room) room.close();
    if (globalRoom) globalRoom.close();
    if (otherChat) otherChat.close();
    if (h) await h.close();
});
