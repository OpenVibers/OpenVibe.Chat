'use strict';
/**
 * The people in a server's voice channel show by their subject (plan 06 ID-02, 12-23).
 * The side column listed each person in a voice channel's call as a bare name: no link, no face, nothing that stays
 * with the person after a rename. Now a person with a subject links to openvibe.live/u/<subject> and shows their own
 * Media picture or Network's by that subject; a guest, an account without a subject, or someone in the call under a
 * support name is letters and a name only, never a /@ link or a picture guessed from a handle.
 *
 * The call is real call-server state (its rooms map), read by the same callOf the pages and the room API use. Checked
 * on the first draw and after a rename (someone else takes the old handle and joins too), on all three pages that draw
 * the side column (a channel, the welcome page, settings), for: an ordinary renamed member, an unknown subject
 * (legacy), a decorated display name, a display name that reads like an @mention of another member, a member's own
 * Media picture, a guest and a support name (not a person's own account).
 *   node test/voice-occupants-by-subject.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('voice-occupants-by-subject');
const LIVE = 'https://openvibe.live';
let h, callServer, owner, ana, legacy, deco, mimic, pic, helper, slug, lounge;

const sync = async (...users) => { for (const u of users) await h.ctx.upsertUser(h.live.users.get(u.id)); };
const page = async (path) => {
    const r = await fetch(`${h.base}${path}`, { headers: { cookie: `ov_token=${owner.token}` } });
    return { status: r.status, text: await r.text() };
};
/** The voice channel's people, one string each. */
const voiceRows = (html) => {
    const list = /<ul class="oc-voice-people">([\s\S]*?)<\/ul>/.exec(html);
    assert.ok(list, 'the voice channel lists who is in');
    return list[1].match(/<li>[\s\S]*?<\/li>/g) || [];
};
const rowOf = (rows, name) => {
    const row = rows.find((r) => r.includes(`>${name}</span></`));
    assert.ok(row, `a row for ${name}:\n${rows.join('\n')}`);
    return row;
};
/** Put people in the Lounge's call, as the call server holds them after they joined. */
const seat = async (people) => {
    const room = new Map();
    let n = 0;
    for (const p of people) {
        const user = p.user ? await h.ctx.getUserById(p.user.id) : null;
        room.set(`call-peer-${++n}`, { user, anonId: user ? null : 'anon5151', channelId: `room-${lounge.room}`, muted: false, cameraOff: true, speaking: false, ...(p.support ? { supportRole: 'agent', supportName: p.support } : {}) });
    }
    callServer.rooms.set(`room-${lounge.room}`, room);
};

t('boot (calls on)', async () => {
    h = await boot({ env: { CHAT_CALLS: '1' } });
    callServer = require('../server/calls/call-server');
    assert.strictEqual(require('../server/config').calls.enabled, true);
    owner = h.addUser('owner', { subject: ids.newId('user') });
    ana = h.addUser('ana', { subject: ids.newId('user'), display_name: 'Ana' });
    legacy = h.addUser('legacy', { display_name: 'Old Timer' });
    deco = h.addUser('zed', { subject: ids.newId('user'), display_name: '✦ Zed ✦' });
    mimic = h.addUser('mimic', { subject: ids.newId('user'), display_name: '@ana' });
    pic = h.addUser('pic', { subject: ids.newId('user'), display_name: 'Pic' });
    helper = h.addUser('helper', { subject: ids.newId('user'), display_name: 'Hidden Helper' });
    h.live.users.get(pic.id).avatar_url = 'https://openvibe.media/u/pic/face.webp';
    await sync(owner, ana, legacy, deco, mimic, pic, helper);
    const made = await h.http('POST', '/api/chat/servers/', { token: owner.token, body: { name: 'Voice Keepers' } });
    assert.ok(made.body && made.body.server, `server made: ${made.status} ${JSON.stringify(made.body)}`);
    slug = made.body.server.slug;
    lounge = (await require('../server/rooms/servers').channels(await require('../server/rooms/servers').bySlug(slug))).find((c) => c.kind === 'voice');
    assert.ok(lounge && lounge.room, 'the server has a voice Lounge');
});

const check = (rows, { anaName }) => {
    assert.ok(!rows.some((r) => /\/@/.test(r)), `nobody is linked by a /@name:\n${rows.join('\n')}`);
    assert.ok(!rows.some((r) => /openvibe\.network\/avatar\/(?!u\/)/.test(r)), 'no picture is addressed by a name');
    // The renamed member: their subject's link and picture, their current name, their items once.
    const a = rowOf(rows, anaName);
    assert.ok(a.includes(`<a class="oc-voice-person" href="${LIVE}/u/${ana.subject_id}" data-subject="${ana.subject_id}">`), a);
    assert.ok(a.includes(`<img src="https://openvibe.network/avatar/u/${ana.subject_id}?s=80"`), a);
    assert.strictEqual(a.split(`data-ov-subject="${ana.subject_id}"`).length, 2, a);
    // The unknown subject: letters and a name, no link, no picture.
    const l = rowOf(rows, 'Old Timer');
    assert.ok(l.includes('<span class="oc-voice-person">') && !/href=|<img|data-subject|data-ov-subject/.test(l), l);
    assert.match(l, />OT<\/span>/, 'the letters stand in');
    // The decorated name: by its subject, as the person set it.
    const d = rowOf(rows, '✦ Zed ✦');
    assert.ok(d.includes(`href="${LIVE}/u/${deco.subject_id}"`) && d.includes(`/avatar/u/${deco.subject_id}?s=80`), d);
    // A display name that reads like a mention of another member is still its own person, nobody else's.
    const m = rowOf(rows, '@ana');
    assert.ok(m.includes(`href="${LIVE}/u/${mimic.subject_id}"`) && !m.includes(ana.subject_id), m);
    // The person's own Media picture comes first.
    const p = rowOf(rows, 'Pic');
    assert.ok(p.includes('<img src="https://openvibe.media/u/pic/face.webp"') && !p.includes('openvibe.network/avatar'), p);
    // Not a person's own account: a guest and a support name carry nothing of anyone.
    const guest = rows.find((r) => !/>(Ana|Anabelle|Old Timer|✦ Zed ✦|@ana|Pic|Support|Not Ana)<\/span><\//.test(r));
    assert.ok(guest && guest.includes('<span class="oc-voice-person">') && !/href=|<img|data-subject|data-ov-subject/.test(guest), `the guest: ${guest}`);
    const s = rowOf(rows, 'Support');
    assert.ok(s.includes('<span class="oc-voice-person">') && !/href=|<img|data-subject|data-ov-subject|usr_/.test(s), `the support name gives away no account: ${s}`);
};

const pages = () => [`/s/${slug}`, `/s/${slug}/welcome`, `/s/${slug}/settings`];

t('the first draw: every person by their subject, the rest plain, on every page with the side column', async () => {
    await seat([{ user: ana }, { user: legacy }, { user: deco }, { user: mimic }, { user: pic }, { user: null }, { user: helper, support: 'Support' }]);
    for (const at of pages()) {
        const r = await page(at);
        assert.strictEqual(r.status, 200, at);
        const rows = voiceRows(r.text);
        assert.strictEqual(rows.length, 4, `the first four in the call on ${at}`);
    }
    // All seven, four at a time: the page shows the first four; check each person by seating them first.
    await seat([{ user: ana }, { user: legacy }, { user: deco }, { user: mimic }]);
    const first = voiceRows((await page(`/s/${slug}`)).text);
    await seat([{ user: pic }, { user: null }, { user: helper, support: 'Support' }, { user: ana }]);
    const second = voiceRows((await page(`/s/${slug}`)).text);
    check([...first, ...second], { anaName: 'Ana' });
    // The room's own call API carries the same subject, and none for the guest or the support name.
    const api = await h.http('GET', `/api/chat/rooms/${lounge.room}`, { token: owner.token });
    const people = api.body.call.people;
    assert.deepStrictEqual(people.map((p) => p.subject), [pic.subject_id, null, null, ana.subject_id], JSON.stringify(people));
    assert.ok(!JSON.stringify(people).includes(helper.subject_id), 'the support name gives away no account');
});

t('after a rename: the same link and face, the new name; whoever takes the old handle is themselves', async () => {
    const row = h.live.users.get(ana.id);
    row.username = 'anabelle';
    row.display_name = 'Anabelle';
    row.identity_revision = 2;
    await sync(ana);
    const taker = h.addUser('ana', { subject: ids.newId('user'), display_name: 'Not Ana' });
    await sync(taker);
    for (const at of pages()) {
        await seat([{ user: ana }, { user: taker }, { user: legacy }, { user: deco }]);
        const rows = voiceRows((await page(at)).text);
        assert.ok(!rows.some((r) => />Ana<\/span><\//.test(r)), 'the old name is gone');
        const a = rowOf(rows, 'Anabelle');
        assert.ok(a.includes(`href="${LIVE}/u/${ana.subject_id}"`) && a.includes(`/avatar/u/${ana.subject_id}?s=80`) && !a.includes(taker.subject_id), a);
        const n = rowOf(rows, 'Not Ana');
        assert.ok(n.includes(`href="${LIVE}/u/${taker.subject_id}"`) && !n.includes(ana.subject_id), n);
        assert.ok(!rows.some((r) => /\/@/.test(r)), at);
    }
});

t.run(async () => {
    if (callServer && lounge) callServer.rooms.delete(`room-${lounge.room}`);
    try { if (callServer) await callServer.close(); } catch { /* */ }
    if (h && h.close) await h.close();
});
