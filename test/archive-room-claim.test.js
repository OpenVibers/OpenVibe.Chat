'use strict';
/**
 * "My channel" on /logs/mine: a room code (ov-room-…) proves a channel on an outside platform only when it comes from the
 * exact name it was made for and the platform says that sender owns the room it was typed in (owns_channel, on the relay
 * log line or the bridge's chat copy). Never from the text or the room's title. The copies of the one line arrive in any
 * order and only one may carry the field: a later copy with it completes the proof, one without it neither proves nor
 * spoils it. The code line is never logged or shown. A room code proves the name too; a name code never proves a room.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-room-claim');
const SITE = 'https://openvibe.chat';
let h, n = 0, rooms;
const mine = require('../server/archive/mine');

const go = async (method, p, { form = null, jar = null } = {}) => {
    const r = await fetch(`${h.base}${p}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(method === 'POST' ? { origin: SITE, 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(jar ? { cookie: jar } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', setCookie: r.headers.get('set-cookie') || '', text: await r.text() };
};
const log = (username, message, { channel = '9747', stream, owns, platform = 'twitch' } = {}) => h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
    body: { key: `log:${++n}`, action: 'relay-log', platform, channel, channel_name: `Room ${channel}`, username, message, ...(stream ? { stream_id: stream } : {}), ...(owns !== undefined ? { owns_channel: owns } : {}) } });
const copy = (username, message, { stream, owns } = {}) => h.http('POST', '/internal/chat/messages', { token: h.serviceToken(['chat.message.send']),
    body: { key: `copy:${++n}`, source_platform: 'twitch', username: `[Twitch] ${username}`, message, ...(stream ? { stream_id: stream } : {}), ...(owns !== undefined ? { owns_channel: owns } : {}) } });
const sound = (username, args) => h.http('POST', '/internal/chat/events', { token: h.serviceToken(['chat.event.publish']),
    body: { key: `snd:${++n}`, target: { kind: 'stream', id: 77 }, frame: { type: 'channel-sound', command: 'boop', args, relay: { sourcePlatform: 'twitch', username: `[Twitch] ${username}` } } } });
// A browser asks for a code for this name: over HTTP (the page allows 10 an hour from one address, so the rest of the
// codes here are made the way the page makes them, for a browser key of their own).
const code = async (name, kind = 'room', jar = null, http = false) => {
    if (http || kind !== 'room') {
        const r = await go('POST', '/logs/mine', { form: { kind, name, platform: 'twitch' }, jar });
        return { jar: jar || (/ov_logs_key=[A-Za-z0-9_-]{43}/.exec(r.setCookie) || [])[0], code: (/ov-(?:room|claim)-[A-Z2-9]{4}/.exec(r.text) || [])[0], page: r.text };
    }
    const key = jar ? jar.slice('ov_logs_key='.length) : mine.newKey();
    const out = await rooms.issue({ subjectId: mine.ownerOfKey(key), platform: 'twitch', name });
    return { jar: `ov_logs_key=${key}`, code: out.code };
};
const state = async (who, name) => JSON.parse((await go('GET', `/logs/mine/room?platform=twitch&name=${encodeURIComponent(name)}&json=1`, { jar: who.jar })).text);
// The wait page leaves a few seconds for the copy that says whose room it is (room-claims.js SETTLE_MS): here they pass.
const settle = (name) => h.db.run('UPDATE relay_room_claims SET elsewhere_at = ? WHERE name_key = ? AND elsewhere_at IS NOT NULL',
    [new Date(Date.now() - require('../server/archive/room-claims').SETTLE_MS - 1000).toISOString(), name.toLowerCase()]);
const logged = async (text) => Number((await h.db.get("SELECT COUNT(*) AS n FROM relay_log WHERE message LIKE '%' || ? || '%'", [text])).n)
    + Number((await h.db.get("SELECT COUNT(*) AS n FROM chat_messages WHERE message LIKE '%' || ? || '%'", [text])).n);

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    rooms = require('../server/archive/room-claims').createRoomClaims(h.db);
});

t('the first page offers "My name" and "My channel"; a room code is of its own kind', async () => {
    const page = (await go('GET', '/logs/mine')).text;
    assert.ok(page.includes('My name') && page.includes('My channel') && /value="name" checked/.test(page), 'two plain choices, name first');
    const no = await go('POST', '/logs/mine', { form: { kind: 'room', platform: 'youtube', name: 'Desk' } });
    assert.ok(no.text.includes('A channel there cannot be proven here') && no.text.includes('needs none: sign in'), no.text.slice(0, 200));
    const a = await code('DeskOwner', 'room', null, true);
    assert.match(a.code, /^ov-room-[A-Z2-9]{4}$/);
    assert.ok(a.page.includes('Type this code in your channel') && a.jar);
    assert.strictEqual((await h.db.get("SELECT code_hash FROM relay_room_claims WHERE name_key = 'deskowner'")).code_hash.length, 64, 'only its hash is kept');
});

t('proof by the owner: typed in their own room as themselves; the line is not logged; the name is proven too', async () => {
    const a = await code('OwnerOne', 'room', null, true);
    assert.strictEqual((await log('OwnerOne', `hi ${a.code}`, { owns: true })).status, 200);
    assert.deepStrictEqual(await state(a, 'OwnerOne'), { state: 'proven', go: '/logs/mine/room/twitch/9747' });
    assert.strictEqual(await logged(a.code), 0, 'the code line is never logged');
    const page = await go('GET', '/logs/mine/room/twitch/9747', { jar: a.jar });
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('In the public log') && page.text.includes('Out of the public log'));
    assert.ok((await go('GET', '/logs/mine', { jar: a.jar })).text.includes('/logs/mine/room/twitch/9747'), 'listed under Your channels');
    assert.ok((await go('GET', '/logs/mine/twitch/ownerone', { jar: a.jar })).text.includes('Your lines as ownerone'), 'the name is proven by the same line');
    // The other copies of the same line, later, without the field: kept out, and the proof stands.
    assert.strictEqual((await copy('OwnerOne', `hi ${a.code}`)).body.suppressed ?? true, true);
    await sound('OwnerOne', [a.code]);
    assert.strictEqual(await logged(a.code), 0);
    assert.strictEqual((await state(a, 'OwnerOne')).state, 'proven');
});

t('right name, wrong room: the page says so in one line and goes on waiting; then the own room proves it', async () => {
    const a = await code('OwnerTwo');
    await log('OwnerTwo', a.code, { channel: '5555' });
    assert.deepStrictEqual(await state(a, 'OwnerTwo'), { state: 'waiting' }, 'the copy that says whose room it is may still be on its way');
    await settle('OwnerTwo');
    assert.deepStrictEqual(await state(a, 'OwnerTwo'), { state: 'elsewhere' });
    const wait = (await go('GET', '/logs/mine/room?platform=twitch&name=OwnerTwo', { jar: a.jar })).text;
    assert.ok(wait.includes('That room belongs to somebody else. Type it in your own room.'));
    assert.strictEqual(await logged(a.code), 0, 'not logged in the other room either');
    await log('OwnerTwo', a.code, { channel: '6666', owns: true });
    assert.deepStrictEqual(await state(a, 'OwnerTwo'), { state: 'proven', go: '/logs/mine/room/twitch/6666' });
    assert.strictEqual((await go('GET', '/logs/mine/room/twitch/5555', { jar: a.jar })).status, 404, 'the other room is not theirs');
});

t('a copy that names no room (a sound command) says nothing about whose it is; the page warns of a code somebody else made', async () => {
    const a = await code('OwnerNine', 'room', null, true);
    assert.ok(a.page.includes('Type only a code you got on this page yourself.'));
    await sound('OwnerNine', [a.code]);
    await settle('OwnerNine');
    assert.deepStrictEqual(await state(a, 'OwnerNine'), { state: 'waiting' });
});

t('right room, wrong name: nothing is proven', async () => {
    const a = await code('OwnerThree');
    await log('LookAlike', `${a.code}`, { channel: '7000', owns: true });
    await log('OwnerThree ', `x ${a.code}`, { channel: '7000', owns: true, platform: 'kick' });
    assert.deepStrictEqual(await state(a, 'OwnerThree'), { state: 'waiting' });
    assert.strictEqual(Number((await h.db.get("SELECT COUNT(*) AS n FROM relay_room_claims WHERE channel = '7000'")).n), 0);
});

t('the field missing on every copy: never proven', async () => {
    const a = await code('OwnerFour');
    await log('OwnerFour', a.code, { channel: '7100', stream: 81 });
    await copy('OwnerFour', a.code, { stream: 81 });
    await sound('OwnerFour', [a.code]);
    await settle('OwnerFour');
    assert.deepStrictEqual(await state(a, 'OwnerFour'), { state: 'elsewhere' });
    assert.strictEqual(await logged(a.code), 0);
});

t('the field on the second copy only completes the proof, in either order', async () => {
    const a = await code('OwnerFive');
    await log('OwnerFive', a.code, { channel: '7200', stream: 82 });
    await copy('OwnerFive', a.code, { stream: 82, owns: true });
    assert.deepStrictEqual(await state(a, 'OwnerFive'), { state: 'proven', go: '/logs/mine/room/twitch/7200' });
    const b = await code('OwnerSix');
    await copy('OwnerSix', b.code, { stream: 83, owns: true });
    assert.deepStrictEqual(await state(b, 'OwnerSix'), { state: 'waiting' }, 'the room is not known yet');
    await log('OwnerSix', b.code, { channel: '7300', stream: 83 });
    assert.deepStrictEqual(await state(b, 'OwnerSix'), { state: 'proven', go: '/logs/mine/room/twitch/7300' });
    // A chat copy that owns stream 84 does not prove a room the log saw in stream 85.
    const c = await code('OwnerSeven');
    await copy('OwnerSeven', c.code, { stream: 84, owns: true });
    await log('OwnerSeven', c.code, { channel: '7400', stream: 85 });
    assert.notStrictEqual((await state(c, 'OwnerSeven')).state, 'proven');
});

t('an expired code proves nothing, and its line still stays out', async () => {
    const a = await code('OwnerEight');
    await h.db.run("UPDATE relay_room_claims SET expires_at = ? WHERE name_key = 'ownereight'", [new Date(Date.now() - 1000).toISOString()]);
    await log('OwnerEight', a.code, { channel: '7500', owns: true });
    assert.deepStrictEqual(await state(a, 'OwnerEight'), { state: 'expired' });
    assert.strictEqual(await logged(a.code), 0);
});

t("another person's code: it proves the room for them, never for this browser; a stranger's browser sees nothing", async () => {
    const mineCode = await code('OwnerNine'), theirs = await code('OwnerNine');
    await log('OwnerNine', theirs.code, { channel: '7600', owns: true });
    assert.strictEqual((await state(theirs, 'OwnerNine')).state, 'proven');
    assert.deepStrictEqual(await state(mineCode, 'OwnerNine'), { state: 'waiting' });
    assert.strictEqual((await go('GET', '/logs/mine/room/twitch/7600', { jar: mineCode.jar })).status, 404);
    assert.strictEqual((await go('GET', '/logs/mine/room/twitch/7600')).status, 404);
});

t('a name code never proves a room', async () => {
    const a = await code('OwnerTen', 'name');
    assert.match(a.code, /^ov-claim-/);
    await log('OwnerTen', a.code, { channel: '7700', owns: true });
    assert.ok((await go('GET', '/logs/mine/twitch/ownerten', { jar: a.jar })).text.includes('Your lines as ownerten'), 'the name is proven');
    assert.strictEqual(Number((await h.db.get("SELECT COUNT(*) AS n FROM relay_room_claims WHERE channel = '7700'")).n), 0);
    assert.strictEqual((await go('GET', '/logs/mine/room/twitch/7700', { jar: a.jar })).status, 404);
});

t('several rooms take a new code each; a later proof of the same room by its owner replaces the earlier one', async () => {
    const a = await code('OwnerEleven');
    await log('OwnerEleven', a.code, { channel: '7800', owns: true });
    await log('OwnerEleven', a.code, { channel: '7801', owns: true });
    assert.strictEqual((await go('GET', '/logs/mine/room/twitch/7801', { jar: a.jar })).status, 404, 'a spent code proves no second room');
    const again = await code('OwnerEleven', 'room', a.jar);
    await log('OwnerEleven', again.code, { channel: '7801', owns: true });
    assert.strictEqual((await go('GET', '/logs/mine/room/twitch/7801', { jar: a.jar })).status, 200);
    const next = await code('NewOwner');
    await log('NewOwner', next.code, { channel: '7800', owns: true });
    assert.strictEqual((await go('GET', '/logs/mine/room/twitch/7800', { jar: next.jar })).status, 200);
    assert.strictEqual((await go('GET', '/logs/mine/room/twitch/7800', { jar: a.jar })).status, 404, 'the earlier proof is replaced');
});

t('owns_channel is a boolean or absent, on both routes', async () => {
    for (const owns of ['true', 1, null]) {
        assert.strictEqual((await log('Someone', 'plain line', { owns })).status, 400, `relay-log ${JSON.stringify(owns)}`);
        assert.strictEqual((await copy('Someone', 'plain line', { owns })).status, 400, `chat copy ${JSON.stringify(owns)}`);
    }
    assert.strictEqual((await log('Someone', 'plain line owned', { owns: true })).status, 200);
    assert.strictEqual((await copy('Someone', 'plain copy owned', { owns: false })).status, 200);
});

t.run(() => h && h.close());
