'use strict';
/**
 * The archive opt-out switch (plan-public-chat-1218 piece 5): Chat settings carries
 * "Show my public chat messages in the public archive"; turning it off writes the
 * archive_opt_outs row that hides every archived message of that subject at once, and
 * turning it back on removes the row. Anonymous and cross-origin posts are refused.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('archive-optout');
const SITE = 'https://openvibe.chat';
let h, alice, legacybob, publicAiRef, privateAiRef;
const cookie = (u) => ({ cookie: `ov_token=${u.token}` });
const req = async (method, path, { headers = {}, raw } = {}) => {
    const r = await fetch(`${h.base}${path}`, { method, headers, body: raw, redirect: 'manual' });
    return { status: r.status, loc: r.headers.get('location') || '', text: await r.text() };
};
const form = (u, fields, extra = {}) => ({ headers: { ...cookie(u), 'content-type': 'application/x-www-form-urlencoded', origin: SITE, ...extra }, raw: new URLSearchParams(fields).toString() });
const archive = () => require('../server/archive/archive').createChatArchive(require('../server/db/database'));

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    alice = h.addUser('alice', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(alice.id));
    legacybob = h.addUser('legacybob', {}); // signed-in account with NO Network subject
    await h.ctx.upsertUser(h.live.users.get(legacybob.id));
    const db = require('../server/db/database');
    const today = new Date().toISOString().slice(0, 10);
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [9101, null, alice.id, null, 'alice', 'orchid visible global', 'chat', 1, 0, 0, null, alice.subject_id, null, `${today}T10:00:00.000Z`, null]);
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [9102, null, legacybob.id, null, 'legacybob', 'unboundorchid visible', 'chat', 1, 0, 0, null, null, null, `${today}T10:01:00.000Z`, null]);
    // Native author id with NO ctx projection and no subject: still cannot opt out, still out.
    await db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [9103, null, 99999, null, 'orphanpub', 'orphanorchid visible', 'chat', 1, 0, 0, null, null, null, `${today}T10:02:00.000Z`, null]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9201, 'optout-room', 'optout-room', 'community', 'public', ?, NULL)", [alice.id]);
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?)', [9103, 9201, 99999, null, 'orphanroomorchid visible', `${today}T10:03:00.000Z`, 0]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9202, 'optout-private', 'optout-private', 'community', 'private', ?, NULL)", [alice.id]);
    await db.run("INSERT INTO room_ai_members (id, room_id, name, handle) VALUES (9301, 9201, 'Archive Bot', 'archivebot'), (9302, 9202, 'Private Bot', 'privatebot')");
    const postAsAi = require('../server/rooms/rooms').postAsAi;
    const room = { kind: 'community', link_previews: false };
    const publicAi = await postAsAi({ ...room, id: 9201, slug: 'optout-room', name: 'optout-room', visibility: 'public' },
        { id: 9301, name: 'Archive Bot', handle: 'archivebot' }, 'botorchid public reply');
    const privateAi = await postAsAi({ ...room, id: 9202, slug: 'optout-private', name: 'optout-private', visibility: 'private' },
        { id: 9302, name: 'Private Bot', handle: 'privatebot' }, 'botorchid private reply');
    publicAiRef = `r${publicAi.id}`;
    privateAiRef = `r${privateAi.id}`;
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?)', [9104, 9201, 0, null, 'botorchid unattributed row', `${today}T10:04:00.000Z`, 0]);
});

t('settings shows the archive switch on by default', async () => {
    const r = await req('GET', '/settings', { headers: cookie(alice) });
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('Show my public chat messages in the public archive'), 'the switch is named plainly');
    assert.ok(r.text.includes('name="archive_visible" value="1" checked'), 'on by default (no opt-out row)');
    assert.strictEqual((await archive().person('alice')).counts.total, 1, 'her message is in the archive');
});

t('turning it off hides her archive at once; turning it on brings it back', async () => {
    const off = await req('POST', '/settings/archive-visibility', form(alice, {}));
    assert.strictEqual(off.status, 303);
    assert.ok(off.loc.startsWith('/settings?saved=1'), 'saved redirect');
    assert.strictEqual((await archive().person('alice')).counts.total, 0, 'opt-out row hides the person');
    assert.deepStrictEqual((await archive().search({ q: 'orchid' })).messages, [], 'and search finds nothing');
    const settings = await req('GET', '/settings', { headers: cookie(alice) });
    assert.ok(!settings.text.includes('name="archive_visible" value="1" checked'), 'the switch renders off');
    const on = await req('POST', '/settings/archive-visibility', form(alice, { archive_visible: '1' }));
    assert.strictEqual(on.status, 303);
    assert.strictEqual((await archive().person('alice')).counts.total, 1, 'back on: visible again');
});

t('a subjectless account: messages stay out of the archive and the control shows unavailable', async () => {
    assert.deepStrictEqual((await archive().search({ q: 'unboundorchid' })).messages, [], 'unbound account rows are never published');
    assert.deepStrictEqual((await archive().search({ q: 'orphanorchid' })).messages, [], 'orphan native rows (no projection, no subject) stay out of global reads');
    assert.deepStrictEqual((await archive().search({ q: 'orphanroomorchid' })).messages, [], 'orphan native rows stay out of room reads too');
    assert.strictEqual((await archive().person('orphanpub')).counts.total, 0, 'orphan native person reads see none');
    assert.strictEqual((await archive().person('legacybob')).counts.total, 0, 'person reads see none of them');
    const settings = await req('GET', '/settings', { headers: cookie(legacybob) });
    assert.strictEqual(settings.status, 200, 'Settings itself still renders');
    assert.ok(settings.text.includes('Unavailable for this account'), 'the control says unavailable, not on');
    assert.ok(settings.text.includes('Your messages are not in the public archive meanwhile'), 'subjectless copy promises only what the exclusion guarantees');
    assert.ok(!settings.text.includes('name="archive_visible"'), 'no working-looking switch for an account that cannot opt out');
    const post = await req('POST', '/settings/archive-visibility', form(legacybob, {}));
    assert.strictEqual(post.status, 303);
    assert.ok(post.loc.includes('error='), 'the write is refused honestly');
});

t('public room AI replies survive the native-account guard without opening other rows', async () => {
    const refs = (await archive().search({ q: 'botorchid' })).messages.map((m) => m.ref);
    assert.deepStrictEqual(refs, [publicAiRef], 'only the explicitly authored public AI reply is searchable');
    assert.deepStrictEqual((await archive().messages({ scope: 'room', roomId: 9201 })).messages.map((m) => m.ref), [publicAiRef]);
    assert.strictEqual((await archive().message(publicAiRef, { context: 0 })).message.text, 'botorchid public reply');
    assert.strictEqual(await archive().message(privateAiRef), null, 'private AI room remains out');
    assert.strictEqual(await archive().message('r9104'), null, 'zero user ID alone does not prove an AI author');
});

t('refused callers: anonymous posts go to sign-in, cross-origin posts are refused, state unchanged', async () => {
    const anon = await req('POST', '/settings/archive-visibility', { headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE }, raw: '' });
    assert.strictEqual(anon.status, 303);
    assert.ok(anon.loc.includes('/auth/login'), 'anonymous is sent to sign in');
    const cross = await req('POST', '/settings/archive-visibility', form(alice, {}, { origin: 'https://evil.test' }));
    assert.strictEqual(cross.status, 403, 'cross-origin form refused');
    assert.strictEqual((await archive().person('alice')).counts.total, 1, 'her archive state did not change');
});

t.run(async () => { if (h && h.close) await h.close(); });
