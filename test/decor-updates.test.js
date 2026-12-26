'use strict';
/**
 * Live's equip/unequip announcement through Chat's typed ingress: the person's cached decor is
 * replaced so their next message carries the new hat at once, and every eligible open chat gets
 * display-only `decor-updated` so existing messages redraw without a reload. Unrelated rooms and
 * channels, blocked people, voice settings and inventory ids never receive it. Swapping hats and
 * unequipping both announce the new state; a late `/decor` read cannot overwrite a newer equip,
 * swap or clear.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('decor updates');
const MEDIA = 'med_01JZ00000000000000000000B1';
let h, viewer, streamer, otherStreamer, blocker, streamId, otherStreamId, room, globalRoom, otherChat;
let blockedChat, otherStreamChat, unrelatedRoomChat, relevantRoomChat;
let roomCreated = false;

const invalidate = (body) => h.http('POST', '/internal/chat/invalidate', {
    body,
    token: h.serviceToken(['chat.cache.invalidate']),
});
const display = (d) => d;

t('boot', async () => {
    h = await boot();
    streamer = h.addUser('decor-streamer', { role: 'streamer' });
    viewer = h.addUser('decor-viewer', { subject: ids.newId('user') });
    otherStreamer = h.addUser('decor-other', { role: 'streamer' });
    blocker = h.addUser('decor-blocker', { subject: ids.newId('user') });
    for (const u of [streamer, viewer, otherStreamer, blocker]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const channelId = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channelId);
    const otherChannelId = h.addChannel(otherStreamer.id);
    otherStreamId = h.addStream(otherStreamer.id, otherChannelId);
    h.live.decor.set(Number(viewer.id), { cosmetic: { hatFX: { itemId: 'hat_basic_cap', hatChar: '🧢', cssClass: '🧢', animated: null } }, tag: null });

    // Two public rooms: the viewer's own room has visible chat; the other room has none of theirs.
    for (const [slug, name, owner] of [['decor-room', 'Decor Room', viewer], ['decor-unrelated', 'Unrelated Room', otherStreamer]]) {
        const r = await h.http('POST', '/api/chat/rooms', { token: owner.token, body: { name, slug } });
        assert.strictEqual(r.status, 201, r.text);
        const m = await h.http('POST', `/api/chat/rooms/${slug}/messages`, { token: owner.token, body: { message: `${slug} line` } });
        assert.strictEqual(m.status, 201, m.text);
    }
    roomCreated = true;

    room = await h.ws({ token: viewer.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
    otherChat = await h.ws();
    otherChat.sendJson({ type: 'join' });
    await otherChat.next((m) => m.type === 'auth');
    blockedChat = await h.ws({ token: blocker.token });
    blockedChat.sendJson({ type: 'join' });
    await blockedChat.next((m) => m.type === 'auth');
    otherStreamChat = await h.ws({ token: viewer.token });
    otherStreamChat.sendJson({ type: 'join', streamId: otherStreamId, token: viewer.token });
    await otherStreamChat.next((m) => m.type === 'auth');
    unrelatedRoomChat = await h.ws({ token: viewer.token });
    unrelatedRoomChat.sendJson({ type: 'join_room', room: 'decor-unrelated', token: viewer.token });
    await unrelatedRoomChat.next((m) => m.type === 'room_joined');
    relevantRoomChat = await h.ws({ token: viewer.token });
    relevantRoomChat.sendJson({ type: 'join_room', room: 'decor-room', token: viewer.token });
    await relevantRoomChat.next((m) => m.type === 'room_joined');

    // The blocker blocked the viewer on the Network.
    await h.db.run('INSERT INTO network_blocks (blocker_subject, blocked_subject, active, revision, updated_at) VALUES (?, ?, 1, 1, ?)',
        [blocker.subject_id, viewer.subject_id, Date.now()]);
});

t('equip -> next message has the new hat; eligible open chats and the viewer room are told; swap and unequip follow', async () => {
    room.sendJson({ type: 'chat', message: 'before the crown' });
    const before = await globalRoom.next((m) => m.type === 'chat' && m.message === 'before the crown');
    assert.strictEqual(before.hatFX && before.hatFX.hatChar, '🧢', 'old hat in the decor cache');

    const crown = {
        nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' },
        particleFX: { itemId: 'px_spark', cssClass: 'px-star', chars: '✦✦✦' },
        hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' },
        badgeFX: { mediaId: MEDIA },
        voiceFX: { itemId: 'voice_deep', pitch: 0.8, rate: 1 },
    };
    const crownDisplay = {
        nameFX: { cssClass: 'name-fx-rainbow' },
        particleFX: { cssClass: 'px-star', chars: '✦✦✦' },
        hatFX: { hatChar: '👑', animated: 'pulse' },
        badgeFX: { mediaId: MEDIA },
    };
    const equipped = await invalidate({ key: 'decor:equip:1', user: viewer.id, decor: crown });
    assert.strictEqual(equipped.status, 200, equipped.text);
    const frames = await Promise.all([room, globalRoom, otherChat, relevantRoomChat].map((ws) =>
        ws.next((m) => m.type === 'decor-updated' && Number(m.user_id) === Number(viewer.id))));
    for (const frame of frames) assert.deepStrictEqual(frame.decor, crownDisplay, 'eligible chats get display fields only');
    for (const frame of frames) {
        assert.ok(!('voiceFX' in frame.decor) && !JSON.stringify(frame.decor).includes('itemId'), 'no voice settings or inventory ids');
    }
    for (const ws of [blockedChat, otherStreamChat, unrelatedRoomChat]) {
        assert.ok(await ws.none((m) => m.type === 'decor-updated' && Number(m.user_id) === Number(viewer.id), 250),
            'blocked people, unrelated streams and unrelated rooms are not told');
    }

    await h.sleep(1050);
    room.sendJson({ type: 'chat', message: 'after the crown' });
    const after = await globalRoom.next((m) => m.type === 'chat' && m.message === 'after the crown');
    assert.strictEqual(after.hatFX && after.hatFX.hatChar, '👑', 'next message carries the new hat without waiting for TTL.decor');
    assert.strictEqual(after.nameFX && after.nameFX.cssClass, 'name-fx-rainbow');
    assert.deepStrictEqual(after.badgeFX, { mediaId: MEDIA });

    const wizard = { hatFX: { itemId: 'hat_wizard', hatChar: '🧙', cssClass: '🧙', animated: 'float' } };
    assert.strictEqual((await invalidate({ key: 'decor:swap:1', user: viewer.id, decor: wizard })).status, 200);
    const swapped = await room.next((m) => m.type === 'decor-updated' && Number(m.user_id) === Number(viewer.id) && m.decor.hatFX && m.decor.hatFX.hatChar === '🧙');
    assert.deepStrictEqual(swapped.decor, { hatFX: { hatChar: '🧙', animated: 'float' } }, 'swapping announces only the new display decor');
    await h.sleep(1050);
    room.sendJson({ type: 'chat', message: 'after the swap' });
    const wizardLine = await globalRoom.next((m) => m.type === 'chat' && m.message === 'after the swap');
    assert.strictEqual(wizardLine.hatFX && wizardLine.hatFX.hatChar, '🧙');

    assert.strictEqual((await invalidate({ key: 'decor:unequip:1', user: viewer.id, decor: {} })).status, 200);
    const cleared = await otherChat.next((m) => m.type === 'decor-updated' && Number(m.user_id) === Number(viewer.id) && Object.keys(m.decor || {}).length === 0);
    assert.deepStrictEqual(cleared.decor, {}, 'unequip announces the empty decor');
    await h.sleep(1050);
    room.sendJson({ type: 'chat', message: 'after unequip' });
    const plain = await globalRoom.next((m) => m.type === 'chat' && m.message === 'after unequip');
    assert.ok(!plain.hatFX, 'unequipped message carries no hat');
});

t('invalid decor hints are refused and the browser clients redraw the shared item classes in place', async () => {
    assert.strictEqual((await invalidate({ key: 'decor:bad:1', user: viewer.id, decor: { hatFX: { hatChar: 'x', animated: 'spin' } } })).status, 400);
    assert.strictEqual((await invalidate({ key: 'decor:bad:2', decor: {} })).status, 400);
    assert.strictEqual((await invalidate({ key: 'decor:bad:3', user: viewer.id, decor: { nameFX: { cssClass: 'evil" onload="x' } } })).status, 400);
    const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
    assert.ok(client.includes('function applyDecorUpdate(msg)'), 'the chat client applies decor updates');
    assert.ok(client.includes("m.type === 'decor-updated'"), 'the global and room sockets handle decor-updated');
    assert.strictEqual(client.split("m.type === 'decor-updated'").length - 1, 2, 'both global and room sockets handle it');
    assert.ok(client.includes('window.OpenVibeItems.apply(el, rendered.slots, rendered.defs)'), 'existing names redraw with the shared items renderer');
    assert.match(client, /li\.dataset\.user/);
    assert.match(client, /decorByUser\[id\] = decor/, 'new rows use the announced decor');
    const embed = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'room-embed.js'), 'utf8');
    assert.ok(embed.includes("m.type === 'decor-updated'"), 'room embeds handle decor-updated');
    assert.ok(embed.includes('window.OpenVibeItems.apply(nameEl, rendered.slots, rendered.defs)'), 'room embeds use the shared items renderer');
    assert.match(embed, /data-user/);
});

t('late decor reads cannot overwrite a newer equip, swap or clear', async () => {
    const racer = h.addUser('decor-racer', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(racer.id));
    h.live.decor.set(Number(racer.id), { cosmetic: { hatFX: { itemId: 'hat_basic_cap', hatChar: '🧢', cssClass: '🧢', animated: null } }, tag: null });
    const holdNext = () => {
        let hitResolve, releaseResolve;
        const hit = new Promise((resolve) => { hitResolve = resolve; });
        const release = new Promise((resolve) => { releaseResolve = resolve; });
        h.live.decorHold = async (snapshot) => { hitResolve(snapshot); await release; };
        return { hit, release: () => { h.live.decorHold = null; releaseResolve(); } };
    };
    const crown = { hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' } };
    const wizard = { hatFX: { itemId: 'hat_wizard', hatChar: '🧙', cssClass: '🧙', animated: 'float' } };

    // A late ensureDecor answer for the old cap loses to the announced crown.
    const first = holdNext();
    try {
        const pending = h.ctx.ensureDecor([racer.id]);
        const snapshot = await first.hit;
        assert.strictEqual(snapshot[racer.id].cosmetic.hatFX.hatChar, '🧢', 'the held read saw the old hat');
        assert.strictEqual((await invalidate({ key: 'decor:race:equip', user: racer.id, decor: crown })).status, 200);
        h.live.decor.set(Number(racer.id), { cosmetic: crown, tag: null });
        assert.strictEqual(h.ctx.getCosmeticProfile(racer.id).hatFX.hatChar, '👑');
        first.release();
        await pending;
    } finally { first.release(); }
    assert.strictEqual(h.ctx.getCosmeticProfile(racer.id).hatFX.hatChar, '👑', 'late old read did not overwrite the equip');

    // A late background refresh for the crown loses to the announced swap.
    const second = holdNext();
    try {
        h.ctx.invalidateUser(racer.id);
        const snapshot = await second.hit;
        assert.strictEqual(snapshot[racer.id].cosmetic.hatFX.hatChar, '👑', 'the held swap read saw the crown');
        assert.strictEqual((await invalidate({ key: 'decor:race:swap', user: racer.id, decor: wizard })).status, 200);
        h.live.decor.set(Number(racer.id), { cosmetic: wizard, tag: null });
        assert.strictEqual(h.ctx.getCosmeticProfile(racer.id).hatFX.hatChar, '🧙');
        second.release();
        await h.sleep(80);
    } finally { second.release(); }
    assert.strictEqual(h.ctx.getCosmeticProfile(racer.id).hatFX.hatChar, '🧙', 'late old read did not overwrite the swap');

    // A late read for the wizard loses to the announced unequip (empty decor).
    const third = holdNext();
    try {
        h.ctx.invalidateUser(racer.id);
        const snapshot = await third.hit;
        assert.strictEqual(snapshot[racer.id].cosmetic.hatFX.hatChar, '🧙', 'the held clear read saw the wizard');
        assert.strictEqual((await invalidate({ key: 'decor:race:clear', user: racer.id, decor: {} })).status, 200);
        h.live.decor.set(Number(racer.id), { cosmetic: {}, tag: null });
        assert.deepStrictEqual(h.ctx.getCosmeticProfile(racer.id), {});
        third.release();
        await h.sleep(80);
    } finally { third.release(); }
    assert.deepStrictEqual(h.ctx.getCosmeticProfile(racer.id), {}, 'late old read did not overwrite the clear');
});

// ensureDecor shares a read already on its way (a second caller, a peek) and still lets an announcement win over it.
t('a read two callers share asks Live once, and its late answer loses to the announcement', async () => {
    const sharer = h.addUser('decor-sharer', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(sharer.id));
    const SHARER = Number(sharer.id);
    h.live.decor.set(SHARER, { cosmetic: { hatFX: { itemId: 'hat_basic_cap', hatChar: '🧢', cssClass: '🧢', animated: null } }, tag: null });
    const crown = { hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' } };
    let reads = 0, hit, release;
    const asked = new Promise((resolve) => { hit = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    // Live's answer is taken (the old cap) before it is held, so a late answer really is the older set.
    h.live.decorHold = async (snapshot) => { if (!snapshot[SHARER]) return; reads++; hit(snapshot); await held; };
    try {
        const first = h.ctx.ensureDecor([sharer.id]);
        const snapshot = await asked;
        assert.strictEqual(snapshot[SHARER].cosmetic.hatFX.hatChar, '🧢', 'the held read saw the old cap');
        const second = h.ctx.ensureDecor([sharer.id]);
        assert.deepStrictEqual(h.ctx.getCosmeticProfile(sharer.id), {}, 'a peek during the read waits for it, it does not ask again');
        assert.strictEqual((await invalidate({ key: 'decor:shared:equip', user: sharer.id, decor: crown })).status, 200);
        release();
        await Promise.all([first, second]);
    } finally { h.live.decorHold = null; release(); }
    assert.strictEqual(reads, 1, 'Live was asked once for both callers and the peek');
    assert.strictEqual(h.ctx.getCosmeticProfile(sharer.id).hatFX.hatChar, '👑', 'the shared late answer did not overwrite the announced crown');
    assert.strictEqual(h.ctx.cachedCosmetic(sharer.id).hatFX.hatChar, '👑', 'and the rows rooms.js decorates wear the crown');
});

t.run(async () => {
    if (room) room.close();
    if (globalRoom) globalRoom.close();
    if (otherChat) otherChat.close();
    if (blockedChat) blockedChat.close();
    if (otherStreamChat) otherStreamChat.close();
    if (unrelatedRoomChat) unrelatedRoomChat.close();
    if (relevantRoomChat) relevantRoomChat.close();
    if (h) await h.close();
});
