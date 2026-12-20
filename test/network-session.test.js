'use strict';
/**
 * Network-token auth in Chat (WS-I task 3, server/auth/network-session.js): a Network session JWT is
 * verified with the Network's key and resolved through the ctx_users projection by subject, so a
 * signed-in person keeps chatting while Live is down; Live is asked only for hbt_ tokens, non-JWTs,
 * a key we do not hold, and subjects the projection cannot place. Staff powers come from the token's
 * staff_caps; a role in the token only ever raises the projection's.
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { boot, suite, b64url } = require('./helpers');

const t = suite('network session');
let h, session, alice, carol, modSubject;
const now = () => Math.floor(Date.now() / 1000);
const jwt = (claims, key = h.keys.privateKey, header = { alg: 'RS256', typ: 'JWT' }) => {
    const head = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
    return `${head}.${b64url(crypto.sign('RSA-SHA256', Buffer.from(head), key))}`;
};
const claimsFor = (u, extra = {}) => ({ iss: h.ISS, sub: String(u.id + 7000), subject_id: u.subject_id, username: u.username, role: u.role, iat: now(), exp: now() + 3600, ...extra });

t('boot', async () => {
    h = await boot();
    session = require('../server/auth/network-session');
    alice = h.addUser('alice', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user'), role: 'global_mod' });
    modSubject = ids.newId('user');
    for (const u of [alice, carol]) await h.ctx.upsertUser(h.live.users.get(u.id));
});

t('a Network token for a projected subject resolves here, without Live', async () => {
    const before = h.live.requests.filter((p) => p.endsWith('/auth')).length;
    const u = await session.authenticate(jwt(claimsFor(alice)));
    assert.deepStrictEqual([u.id, u.username, u.subject_id, u.auth_source, u.role], [alice.id, 'alice', alice.subject_id, 'network', 'user']);
    assert.strictEqual(h.live.requests.filter((p) => p.endsWith('/auth')).length, before, 'Live was not asked');
    assert.ok(session.stats().local >= 1);
});

t('staff_caps come from the token; its role only raises the projection\'s', async () => {
    const u = await session.authenticate(jwt(claimsFor(alice, { staff_caps: ['staff.moderation.chat'] })));
    assert.deepStrictEqual(u.staff_caps, ['staff.moderation.chat']);
    assert.strictEqual(require('../server/auth/permissions').can(u, 'staff.moderation.chat'), true);
    assert.strictEqual((await session.authenticate(jwt(claimsFor(alice, { role: 'global_mod' })))).role, 'global_mod', 'an upgrade applies at once');
    assert.strictEqual((await session.authenticate(jwt(claimsFor(carol, { role: 'user' })))).role, 'global_mod', 'a stale lower role is ignored');
});

t('expired, wrong-issuer, not-yet-valid and service tokens are refused here', async () => {
    const before = h.live.requests.filter((p) => p.endsWith('/auth')).length;
    for (const bad of [
        claimsFor(alice, { exp: now() - 60 }),          // past the 30 s clock skew every OpenVibe verifier allows
        claimsFor(alice, { iss: 'https://evil.example' }),
        claimsFor(alice, { nbf: now() + 600 }),
        claimsFor(alice, { typ: 'service' }),
        claimsFor(alice, { typ: 'realtime', purpose: 'realtime' }),
        claimsFor(alice, { typ: 'fedcm' }),
        claimsFor(alice, { actor_type: 'service' }),
        (() => { const c = claimsFor(alice); delete c.exp; return c; })(),
    ]) {
        const tok = jwt(bad);
        assert.strictEqual(await session.authenticate(tok), null, JSON.stringify(bad));
        assert.strictEqual(session.failureReason(tok), 'invalid');
    }
    assert.strictEqual((await session.verify(jwt(claimsFor(alice), h.keys.privateKey, { alg: 'none' }), { publicKey: h.keys.publicKey })).ok, false, 'alg none');
    assert.strictEqual((await session.verify(jwt(claimsFor(alice), h.keys.privateKey, { alg: 'HS256' }), { publicKey: h.keys.publicKey })).ok, false, 'RS256 only');
    assert.strictEqual((await session.verify(jwt(claimsFor(alice)), { publicKey: h.keys.publicKey })).ok, true, 'and the token itself verifies');
    assert.strictEqual(h.live.requests.filter((p) => p.endsWith('/auth')).length, before, 'no Live call for a token we can judge');
});

t('Live answers what the projection cannot: unknown subjects, other keys, hbt_ and opaque tokens', async () => {
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    const count = () => h.live.requests.filter((p) => p.endsWith('/auth')).length;
    let n = count();
    assert.strictEqual(await session.authenticate(jwt({ ...claimsFor(alice), subject_id: modSubject })), null, 'Live does not know this stub token');
    assert.strictEqual(count(), n + 1, 'unknown subject → Live (it creates first-time accounts)');
    n = count();
    await session.authenticate(jwt(claimsFor(alice), other.privateKey));
    assert.strictEqual(count(), n + 1, 'another key → Live');
    n = count();
    const bot = h.addUser('botty', { apiScopes: ['chat'] });
    const u = await session.authenticate(bot.token);
    assert.deepStrictEqual([u.id, u.auth_source], [bot.id, 'api_token'], 'API (and opaque) tokens still resolve through Live');
    assert.strictEqual(count(), n + 1);
});

t('REST and the WebSocket keep working for a Network token while Live is down', async () => {
    const tok = jwt(claimsFor(alice));
    h.live.down = true;
    try {
        const r = await h.http('GET', '/api/chat/search?q=hello', { token: tok });
        assert.notStrictEqual(r.status, 401, `REST authenticated without Live (${r.status})`);
        const ws = await h.ws({ token: tok });
        ws.sendJson({ type: 'join', token: tok });
        const auth = await ws.next((m) => m.type === 'auth');
        assert.deepStrictEqual([auth.authenticated, auth.core_username, auth.user_id], [true, 'alice', alice.id]);
        ws.close();
        assert.strictEqual((await h.http('GET', '/api/chat/search?q=hello', { token: jwt(claimsFor(alice, { exp: now() - 60 })) })).status, 401);
    } finally { h.live.down = false; }
});

t('a Live rename refreshes the next join and new messages, even with an older Network token', async () => {
    const person = h.addUser('old_handle', { subject: ids.newId('user') });
    const oldToken = jwt(claimsFor(person));
    h.live.users.get(person.id).identity_revision = 2;
    await h.ctx.upsertUser(h.live.users.get(person.id));
    const active = await h.ws({ token: oldToken, ip: '198.51.100.89' });
    active.sendJson({ type: 'join', token: oldToken });
    assert.strictEqual((await active.next(m => m.type === 'auth')).core_username, 'old_handle');

    const hint = key => h.http('POST', '/internal/chat/invalidate', {
        body: { key, user: person.id }, token: h.serviceToken(['chat.cache.invalidate']),
    });
    let releaseSnapshot, snapshotBegun;
    const held = new Promise((resolve) => { releaseSnapshot = resolve; });
    const started = new Promise((resolve) => { snapshotBegun = resolve; });
    h.live.onUserPage = async (rows, url) => {
        if (url.searchParams.get('after_id') === '0' && rows.some(row => row.id === person.id)) {
            snapshotBegun();
            await held;
        }
    };
    const slowSync = h.ctx.sync();
    await started;
    h.live.users.set(person.id, { ...h.live.users.get(person.id), username: 'new_handle', display_name: 'New_Handle', identity_revision: 3 });
    h.live.down = true;
    try {
        assert.strictEqual((await hint('profile:rename:1')).status, 503, 'a failed refresh is retryable');
        assert.strictEqual((await session.authenticate(oldToken)).username, 'old_handle', 'the old projection remains available');
    } finally { h.live.down = false; }
    try {
        assert.strictEqual((await hint('profile:rename:1')).status, 200);
    } finally {
        releaseSnapshot();
        await slowSync;
        delete h.live.onUserPage;
    }
    for (const revision of [null, 2, 3]) {
        await h.ctx.upsertUser({ ...h.live.users.get(person.id), identity_revision: revision, username: 'old_handle', display_name: 'Old_Handle' });
    }
    assert.deepStrictEqual(
        await h.db.get('SELECT username, display_name, identity_revision FROM ctx_users WHERE id = ?', [person.id]),
        { username: 'new_handle', display_name: 'New_Handle', identity_revision: 3 });

    const sendLine = async (ws, message) => {
        ws.sendJson({ type: 'chat', message });
        const sent = await ws.next(m => m.type === 'chat' && m.message === message);
        assert.deepStrictEqual([sent.username, sent.core_username, sent.subject], ['New_Handle', 'new_handle', person.subject_id]);
        const saved = await h.db.getChatMessageById(sent.id);
        assert.deepStrictEqual([saved.username, saved.user_id], ['New_Handle', person.id]);
    };
    const lateAdminHint = await h.http('POST', '/internal/chat/invalidate', {
        body: { key: 'profile:delayed-admin', user: person.id, user_data: { id: person.id, username: 'old_handle', display_name: 'Old_Handle', role: 'user' } },
        token: h.serviceToken(['chat.cache.invalidate']),
    });
    assert.strictEqual(lateAdminHint.status, 200);
    const accepted = await active.next(m => m.type === 'user-updated');
    assert.strictEqual(accepted.user.username, 'new_handle');
    const stillCurrent = await active.next(m => m.type === 'user-updated');
    assert.strictEqual(stillCurrent.user.username, 'new_handle', 'delayed admin payload cannot send a stale name to the socket');
    await sendLine(active, 'Sent from the already open socket after rename');
    active.close();

    const next = await h.ws({ ip: '198.51.100.90' });
    next.sendJson({ type: 'join', token: oldToken });
    const auth = await next.next(m => m.type === 'auth');
    assert.deepStrictEqual([auth.username, auth.core_username, auth.subject, auth.user_id],
        ['New_Handle', 'new_handle', person.subject_id, person.id]);
    await sendLine(next, 'Sent from the next join after rename');
    next.close();

    // A stale or mismatched bridge response cannot attach another subject's name to the account.
    h.live.users.set(person.id, { ...h.live.users.get(person.id), subject_id: carol.subject_id, username: 'other_name', display_name: 'Other_Name' });
    assert.strictEqual((await hint('profile:rename:mismatch')).status, 200);
    assert.strictEqual((await session.authenticate(oldToken)).username, 'new_handle');
});

t('one-time name repair previews, repairs only stale names on the same subject, and is idempotent', async () => {
    const person = h.addUser('pre_repair', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(person.id), identity_revision: 1 });
    h.live.users.set(person.id, { ...h.live.users.get(person.id), username: 'post_repair', display_name: 'Post_Repair', role: 'admin', identity_revision: 2 });
    const before = await h.ctx.reconcileUserNames();
    assert.ok(before.stale >= 1, 'the person is among the stale rows (earlier fixtures may add more)');
    assert.ok(before.unresolved >= 1, 'the previous fixture has a mismatched subject');
    assert.strictEqual(before.repaired, 0);
    assert.strictEqual((await h.ctx.getUserById(person.id)).username, 'pre_repair');
    const actual = await h.ctx.reconcileUserNames({ apply: true });
    assert.ok(actual.repaired >= 1, 'apply repairs the stale person');
    const row = await h.ctx.getUserById(person.id);
    assert.deepStrictEqual([row.username, row.display_name, row.role], ['post_repair', 'Post_Repair', 'user']);
    assert.strictEqual((await h.ctx.reconcileUserNames({ apply: true })).repaired, 0);
});

t('a flattened projection repairs its display label at the same revision, for the same verified subject only (02:17)', async () => {
    const flat = h.addUser('flat_name', { subject: ids.newId('user') });
    const subj = flat.subject_id;
    await h.ctx.upsertUser({ ...h.live.users.get(flat.id), display_name: 'flat_name', identity_revision: 7 });
    assert.strictEqual((await h.ctx.getUserById(flat.id)).display_name, 'flat_name', 'the projected row starts flattened');
    // Same subject, same username, same revision, real label: repaired in place.
    h.live.users.set(flat.id, { ...h.live.users.get(flat.id), display_name: 'Flat Name', identity_revision: 7 });
    await h.ctx.upsertUser(h.live.users.get(flat.id));
    let row = await h.ctx.getUserById(flat.id);
    assert.deepStrictEqual([row.display_name, row.username, row.subject_id], ['Flat Name', 'flat_name', subj], 'the label repaired; username and subject untouched');
    // A blank incoming label (flattened to the handle before bind) never overwrites a real one (02:28).
    await h.ctx.upsertUser({ ...h.live.users.get(flat.id), display_name: '', identity_revision: 7 });
    row = await h.ctx.getUserById(flat.id);
    assert.strictEqual(row.display_name, 'Flat Name', 'a blank label does not flatten a repaired one');
    // A different username at the same revision is a different pair: neither name moves.
    await h.ctx.upsertUser({ ...h.live.users.get(flat.id), username: 'flat_renamed', display_name: 'Renamed Label', identity_revision: 7 });
    row = await h.ctx.getUserById(flat.id);
    assert.deepStrictEqual([row.display_name, row.username], ['Flat Name', 'flat_name'], 'the same-revision pair guard holds');
    // The one-time backfill repairs the same flattened row (label only), idempotently.
    const flat2 = h.addUser('flat_two', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(flat2.id), display_name: 'flat_two', identity_revision: 3 });
    h.live.users.set(flat2.id, { ...h.live.users.get(flat2.id), display_name: 'Flat Two', identity_revision: 3 });
    const applied = await h.ctx.reconcileUserNames({ apply: true });
    assert.ok(applied.repaired >= 1, 'the backfill repaired the flattened label');
    row = await h.ctx.getUserById(flat2.id);
    assert.deepStrictEqual([row.display_name, row.username, row.subject_id], ['Flat Two', 'flat_two', flat2.subject_id], 'backfill repaired the label only');
    // Live goes blank at the same revision: the backfill must not flatten the repaired label back.
    h.live.users.set(flat2.id, { ...h.live.users.get(flat2.id), display_name: '', identity_revision: 3 });
    await h.ctx.reconcileUserNames({ apply: true });
    assert.strictEqual((await h.ctx.getUserById(flat2.id)).display_name, 'Flat Two', 'a blank incoming label never flattens a repaired one (02:28)');
});

t('both revisions missing: a flattened sync or backfill never replaces a real label (05:37)', async () => {
    const kid = h.addUser('kid_name', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(kid.id), display_name: 'Kid Real', identity_revision: undefined });
    let row = await h.ctx.getUserById(kid.id);
    assert.strictEqual(row.display_name, 'Kid Real');
    h.live.users.set(kid.id, { ...h.live.users.get(kid.id), display_name: 'kid_name', identity_revision: undefined });
    await h.ctx.upsertUser(h.live.users.get(kid.id));
    row = await h.ctx.getUserById(kid.id);
    assert.strictEqual(row.display_name, 'Kid Real', 'sync preserves the real label when both revisions are missing');
    await h.ctx.reconcileUserNames({ apply: true });
    row = await h.ctx.getUserById(kid.id);
    assert.strictEqual(row.display_name, 'Kid Real', 'backfill preserves the real label on flattened input');
    h.live.users.set(kid.id, { ...h.live.users.get(kid.id), display_name: '', identity_revision: undefined });
    await h.ctx.reconcileUserNames({ apply: true });
    row = await h.ctx.getUserById(kid.id);
    assert.strictEqual(row.display_name, 'Kid Real', 'backfill preserves the real label on blank input');
    const kid2 = h.addUser('kid_two', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(kid2.id), display_name: 'kid_two', identity_revision: undefined });
    h.live.users.set(kid2.id, { ...h.live.users.get(kid2.id), display_name: 'Kid Two', identity_revision: undefined });
    await h.ctx.reconcileUserNames({ apply: true });
    row = await h.ctx.getUserById(kid2.id);
    assert.strictEqual(row.display_name, 'Kid Two', 'both-missing repair still fills a flattened label');
});

t('a no-revision snapshot never splits the name pair; backfill repairs a mixed pair atomically (07:06)', async () => {
    const kid3 = h.addUser('kid_three', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(kid3.id), display_name: 'Kid Three', identity_revision: undefined });
    // Legacy snapshot after a rename: new handle, same real label, no revisions anywhere.
    await h.ctx.upsertUser({ ...h.live.users.get(kid3.id), username: 'kid_three_new', display_name: 'Kid Three', identity_revision: undefined });
    let row = await h.ctx.getUserById(kid3.id);
    assert.deepStrictEqual([row.username, row.display_name], ['kid_three', 'Kid Three'], 'sync keeps the pair unchanged without authority');
    // The backfill takes the incoming pair whole instead of leaving it mixed.
    h.live.users.set(kid3.id, { ...h.live.users.get(kid3.id), username: 'kid_three_new', display_name: 'Kid Three', identity_revision: undefined });
    await h.ctx.reconcileUserNames({ apply: true });
    row = await h.ctx.getUserById(kid3.id);
    assert.deepStrictEqual([row.username, row.display_name], ['kid_three_new', 'Kid Three'], 'backfill repairs the pair atomically');
    // Flattened stored label: an unversioned background snapshot never moves a linked handle; a versioned
    // rename still moves the flattened pair together.
    const kid4 = h.addUser('kid_four', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(kid4.id), display_name: 'kid_four', identity_revision: undefined });
    await h.ctx.upsertUser({ ...h.live.users.get(kid4.id), username: 'kid_four_new', display_name: 'Kid Four', identity_revision: undefined });
    row = await h.ctx.getUserById(kid4.id);
    assert.deepStrictEqual([row.username, row.display_name], ['kid_four', 'kid_four'], 'a linked handle never changes on an unversioned snapshot');
    await h.ctx.upsertUser({ ...h.live.users.get(kid4.id), username: 'kid_four_new', display_name: 'Kid Four', identity_revision: 1 });
    row = await h.ctx.getUserById(kid4.id);
    assert.deepStrictEqual([row.username, row.display_name], ['kid_four_new', 'Kid Four'], 'a versioned rename moves the flattened pair together');
});

t('one monotonic pair guard keeps newer handles/labels against older snapshots and links subjects atomically', async () => {
    const oldU = h.addUser('newer_handle', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(oldU.id), display_name: 'Newer Name' });
    await h.ctx.upsertUser({ ...h.live.users.get(oldU.id), username: 'older_handle', display_name: 'older_handle' });
    let row = await h.ctx.getUserById(oldU.id);
    assert.deepStrictEqual([row.username, row.display_name], ['newer_handle', 'Newer Name'], 'an older unversioned flattened response cannot overwrite a newer pair');
    const flatU = h.addUser('flat_newer', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(flatU.id), display_name: 'flat_newer' });
    await h.ctx.upsertUser({ ...h.live.users.get(flatU.id), username: 'flat_older', display_name: 'flat_older' });
    row = await h.ctx.getUserById(flatU.id);
    assert.deepStrictEqual([row.username, row.display_name], ['flat_newer', 'flat_newer'], 'an older unversioned flattened response cannot roll back a newer flattened pair');
    const revU = h.addUser('cat_like', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(revU.id), username: 'cat_like', display_name: 'Administrator', identity_revision: 7 });
    await h.ctx.upsertUser({ ...h.live.users.get(revU.id), username: 'cat_like', display_name: 'Old Label', identity_revision: 7 });
    row = await h.ctx.getUserById(revU.id);
    assert.deepStrictEqual([row.username, row.display_name], ['cat_like', 'Administrator'], 'an equal-revision response cannot replace the current label');
    const local = h.addUser('old_local', { subject: null });
    await h.ctx.upsertUser({ ...h.live.users.get(local.id), subject_id: null, display_name: 'Old Local' });
    await h.ctx.upsertUser({ ...h.live.users.get(local.id), subject_id: ids.newId('user'), username: 'linked_handle', display_name: 'Linked Label' });
    row = await h.ctx.getUserById(local.id);
    assert.deepStrictEqual([row.username, row.display_name, row.subject_id !== null], ['linked_handle', 'Linked Label', true], 'initial subject linking adopts the handle and label together, never a mixed pair');
    const tessy = h.addUser('tessy', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(tessy.id), username: 'tessy', display_name: 'Tessy' });
    await h.ctx.upsertUser({ ...h.live.users.get(tessy.id), username: 'moosely', display_name: 'Other Label' });
    row = await h.ctx.getUserById(tessy.id);
    assert.deepStrictEqual([row.username, row.display_name], ['tessy', 'Tessy'], 'a late unversioned snapshot never reverts a linked user');
    // The reverse repair: a verified same-revision capitalization label (Tessy) fixes a flattened tessy row,
    // while a later flattened payload still cannot flatten it back.
    const flatTessy = h.addUser('tessy', { subject: ids.newId('user') });
    await h.ctx.upsertUser({ ...h.live.users.get(flatTessy.id), username: 'tessy', display_name: 'tessy', identity_revision: 7 });
    await h.ctx.upsertUser({ ...h.live.users.get(flatTessy.id), username: 'tessy', display_name: 'Tessy', identity_revision: 7 });
    row = await h.ctx.getUserById(flatTessy.id);
    assert.deepStrictEqual([row.username, row.display_name], ['tessy', 'Tessy'], 'a verified same-revision Tessy repairs the flattened tessy label');
    await h.ctx.upsertUser({ ...h.live.users.get(flatTessy.id), username: 'tessy', display_name: 'tessy', identity_revision: 7 });
    row = await h.ctx.getUserById(flatTessy.id);
    assert.deepStrictEqual([row.username, row.display_name], ['tessy', 'Tessy'], 'the flattened payload cannot flatten the repaired label back');
    // A different capitalization chosen label still repairs; a different username at the same revision does not.
    assert.deepStrictEqual([row.subject_id, flatTessy.subject_id !== null], [flatTessy.subject_id, true]);
});

t('/metrics counts where sign-ins were decided', async () => {
    const m = (await h.http('GET', '/metrics')).text;
    for (const via of ['local', 'live', 'rejected']) assert.match(m, new RegExp(`chat_auth_resolutions\\{[^}]*via="${via}"[^}]*\\} [1-9]`), via);
});

t('a token in the WebSocket URL does not authenticate the socket (C-05 removed)', async () => {
    const ws = await h.ws({ query: `?token=${encodeURIComponent(jwt(claimsFor(alice)))}` });
    ws.sendJson({ type: 'join' });
    assert.strictEqual((await ws.next((m) => m.type === 'auth')).authenticated, false);
    ws.close();
    assert.doesNotMatch((await h.http('GET', '/metrics')).text, /chat_ws_url_token_uses|chat_ws_cookie_(uses|reliant)/);
});

t('a cookie does not authenticate a socket (C-06): the token in its join does', async () => {
    const token = jwt(claimsFor(alice));
    // The Network ov_token and Live's legacy `token` cookie both ride along on a browser's upgrade.
    const ws = await h.ws({ cookie: `token=${token}; ov_token=${token}` });
    ws.sendJson({ type: 'join' });
    assert.strictEqual((await ws.next((m) => m.type === 'auth')).authenticated, false, 'anonymous until it presents the token');
    ws.sendJson({ type: 'join', token });
    const auth = await ws.next((m) => m.type === 'auth');
    assert.deepStrictEqual([auth.authenticated, auth.core_username], [true, 'alice']);
    ws.close();
});

t('a socket that signs in with its join is listed under its account', async () => {
    const token = jwt(claimsFor(carol));
    const ws = await h.ws({ ip: '198.51.100.77' });
    await ws.next((m) => m.type === 'users-list');
    ws.sendJson({ type: 'join', token });
    await ws.next((m) => m.type === 'auth' && m.authenticated);
    await ws.next((m) => m.type === 'users-list' && m.users.logged.some((u) => u.username === 'carol'));
    ws.close();
});

t('bots authenticate the upgrade with an Authorization header', async () => {
    const ws = await h.ws({ bearer: jwt(claimsFor(carol)) });
    ws.sendJson({ type: 'join' });
    const auth = await ws.next((m) => m.type === 'auth');
    assert.deepStrictEqual([auth.authenticated, auth.core_username], [true, 'carol']);
    ws.close();
});

t.run(async () => { if (h && h.close) await h.close(); });
