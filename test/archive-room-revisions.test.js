'use strict';

const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const test = suite('archive room revisions');

let h;
const api = (path, address = '192.0.2.1') => h.http('GET', '/api/v1/archive' + path, { headers: { 'x-forwarded-for': address } });
const ref = (id) => 'r' + id;
const note = (id) => h.db.get('SELECT was_public, archive_revision_public FROM room_messages WHERE id = ?', [id]);
const editState = (id) => h.db.get('SELECT was_public, archive_revision_public, edited_at, edit_history FROM room_messages WHERE id = ?', [id]);
const eventText = async (id) => (await h.db.all("SELECT envelope FROM service_outbox WHERE envelope->>'event_type' = 'chat.room.message.edited' ORDER BY id"))
    .filter(({ envelope }) => Number(envelope.payload.message_id) === Number(id))
    .map(({ envelope }) => envelope.payload.text);

test('boot and confirm revision migration', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1' } });
    // Fail closed before any negative fixture on an older checkout.
    const col = await h.db.get("SELECT 1 AS installed FROM information_schema.columns WHERE table_name = 'room_messages' AND column_name = 'archive_revision_public' AND table_schema = current_schema()");
    assert.ok(col, 'database must have independent provenance for the current revision');
});

async function fixture(name, serverChannel) {
    const user = h.addUser(name, { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(user.id));
    let serverId = null;
    if (serverChannel) {
        ({ lastInsertRowid: serverId } = await h.db.run("INSERT INTO chat_servers (slug, name, visibility, owner_id) VALUES (?, ?, 'public', ?)", [name, name, user.id]));
        await h.db.run("INSERT INTO chat_server_members (server_id, user_id, role) VALUES (?, ?, 'owner')", [serverId, user.id]);
    }
    const { lastInsertRowid: roomId } = await h.db.run("INSERT INTO rooms (slug, name, kind, visibility, owner_id, server_id, channel_slug, link_previews) VALUES (?, ?, 'community', 'public', ?, ?, ?, false)", [name, name, user.id, serverId, serverChannel ? 'general' : null]);
    if (!serverChannel) await h.db.run("INSERT INTO room_members (room_id, user_id, role) VALUES (?, ?, 'owner')", [roomId, user.id]);
    const write = async (body) => (await h.db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message) VALUES (?, ?, ?, ?)', [roomId, user.id, user.subject_id, body])).lastInsertRowid;
    const request = (method, id, body) => h.http(method, '/api/chat/rooms/' + name + '/messages/' + id, { token: user.token, body });
    const edit = async (id, message, expected = message) => {
        const response = await request('PATCH', id, { message });
        assert.equal(response.status, 200, response.text);
        assert.equal(response.body.message.message, expected);
    };
    return { serverId, roomId, user, write, request, edit };
}

async function surfaces(f, target, anchor, word, publicText = null) {
    const room = f.serverId ? '&serverSlug=' + f.user.username + '&channelSlug=general' : '&roomSlug=' + f.user.username;
    const read = (path) => api(path, '198.51.100.' + (11 + f.user.id % 200));
    const [list, search, person, point, context] = await Promise.all([
        read('/messages?scope=room' + room), read('/search?q=' + word + '&scope=room' + room), read('/people/' + f.user.username),
        read('/messages/' + ref(target) + '?context=0'), read('/messages/' + ref(anchor)),
    ]);
    for (const result of [list, search, person, context]) assert.equal(result.status, 200, result.text);
    for (const result of [list.body.messages, search.body.messages, person.body.messages, [...context.body.before, ...context.body.after]]) {
        assert.deepEqual(result.filter((m) => m.ref === ref(target)).map((m) => m.text), publicText ? [publicText] : []);
    }
    assert.equal(person.body.person.counts.rooms, publicText ? 2 : 1);
    assert.equal(point.status, publicText ? 200 : 404, point.text);
    if (publicText) assert.equal(point.body.message.text, publicText);
}

for (const [name, targetScope] of [['revisionplain', 'standalone'], ['revisionparent', 'server'], ['revisionchild', 'channel']]) {
    test(targetScope + ' keeps the original era and verifies each text revision on all public readers', async () => {
        const f = await fixture(name, targetScope !== 'standalone');
        const close = (visibility) => targetScope === 'server'
            ? h.db.run('UPDATE chat_servers SET visibility = ? WHERE id = ?', [visibility, f.serverId])
            : h.db.run('UPDATE rooms SET visibility = ? WHERE id = ?', [visibility, f.roomId]);
        const anchor = await f.write('Anchor still visible');
        const target = await f.write('Novelmint first public');
        await f.edit(target, 'Novelmint public edit');
        await surfaces(f, target, anchor, 'novelmint', 'Novelmint public edit');
        const publiclyEdited = await editState(target);
        await f.edit(target, '  Novelmint public edit  ', 'Novelmint public edit'); // Normalizes to the same stored text.
        assert.deepEqual(await editState(target), publiclyEdited);

        await close('private');
        // Changing the room or saving the same text does not redetermine that revision.
        await surfaces(f, target, anchor, 'novelmint', 'Novelmint public edit');
        await f.edit(target, 'Novelmint public edit');
        assert.deepEqual(await editState(target), publiclyEdited);
        await h.db.run('UPDATE room_messages SET message = message WHERE id = ?', [target]);
        assert.deepEqual(await editState(target), publiclyEdited, 'direct writers preserve no-op provenance too');
        await surfaces(f, target, anchor, 'novelmint', 'Novelmint public edit');
        await f.edit(target, 'Novelmint member draft');
        assert.deepEqual(await note(target), { was_public: 1, archive_revision_public: false });
        const memberEdit = await editState(target);
        await f.edit(target, 'Novelmint member draft');
        assert.deepEqual(await editState(target), memberEdit);
        assert.deepEqual(await eventText(target), ['Novelmint public edit']);
        const originallyPrivate = await f.write('Independent member fixture');

        await close('public');
        await f.edit(target, 'Novelmint member draft');
        assert.deepEqual(await editState(target), memberEdit);
        await h.db.run('UPDATE room_messages SET message = message WHERE id = ?', [target]);
        assert.deepEqual(await editState(target), memberEdit, 'reopen cannot upgrade an unchanged direct save');
        await h.db.run('UPDATE room_messages SET embeds_hidden = true WHERE id = ?', [target]);
        await surfaces(f, target, anchor, 'novelmint');
        await f.edit(target, 'Novelmint republished edit');
        await surfaces(f, target, anchor, 'novelmint', 'Novelmint republished edit');
        assert.deepEqual(await eventText(target), ['Novelmint public edit', 'Novelmint republished edit']);

        await f.edit(originallyPrivate, 'Reworded then made public');
        assert.deepEqual(await note(originallyPrivate), { was_public: 0, archive_revision_public: true });
        assert.equal((await api('/messages/' + ref(originallyPrivate))).status, 404, 'public editing cannot rewrite the original private send era');
        assert.deepEqual(await eventText(originallyPrivate), [], 'private originals have no public edit event');
    });
}

test('legacy rows stay unproven; removal, deletion and opt-out still narrow', async () => {
    const f = await fixture('revisionlegacy', false);
    const owner = globalThis.__ovChatTestOwnerDb();
    await owner.tx(async () => {
        await owner.prepare('ALTER TABLE room_messages DISABLE TRIGGER room_messages_was_public').run();
        for (const wasPublic of [0, 1]) {
            await owner.prepare('INSERT INTO room_messages (room_id, user_id, subject_id, message, was_public) VALUES (?, ?, ?, ?, ?)')
                .run(f.roomId, f.user.id, f.user.subject_id, 'Unproven existing revision ' + wasPublic, wasPublic);
        }
        await owner.prepare('ALTER TABLE room_messages ENABLE TRIGGER room_messages_was_public').run();
    });
    for (const row of await h.db.all('SELECT id, message, was_public FROM room_messages WHERE room_id = ?', [f.roomId])) {
        assert.equal((await api('/messages/' + ref(row.id))).status, 404, 'neither legacy origin marker implies current text proof');
        const before = await editState(row.id);
        await f.edit(row.id, row.message);
        assert.deepEqual(await editState(row.id), before);
        assert.deepEqual(await eventText(row.id), []);
        const revision = 'Fresh edited placeholder ' + row.was_public;
        await f.edit(row.id, revision);
        assert.equal((await api('/messages/' + ref(row.id))).status, Number(row.was_public) ? 200 : 404);
        assert.deepEqual(await eventText(row.id), Number(row.was_public) ? [revision] : []);
    }
    const remove = await f.write('Remove only from the archive');
    await h.db.run('UPDATE room_messages SET archive_removed_at = ov_now() WHERE id = ?', [remove]);
    await f.edit(remove, 'This edit cannot undo archive removal');
    assert.equal((await api('/messages/' + ref(remove))).status, 404);

    const deleted = await f.write('Delete from room and archive');
    const result = await f.request('DELETE', deleted);
    assert.equal(result.status, 200, result.text);
    assert.equal((await api('/messages/' + ref(deleted))).status, 404);

    const optOut = await f.write('The author controls archive inclusion');
    assert.equal((await api('/messages/' + ref(optOut))).status, 200);
    await h.db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [f.user.subject_id]);
    await f.edit(optOut, 'Public room text with archive disabled');
    assert.equal((await api('/messages/' + ref(optOut))).status, 404);
    const person = await api('/people/' + f.user.username);
    assert.equal(person.body.person.kind, 'unknown');
    assert.deepEqual(person.body.messages, []);
});

test('an authorized staff workspace edit is not a public revision or event', async () => {
    const staff = h.addUser('revisionstaff', { role: 'global_mod', subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(staff.id));
    // Like the archive-page test, set the public bit on the real staff-workspace
    // record. The workspace's explicit membership policy still wins.
    const workspace = await h.db.get("UPDATE rooms SET visibility = 'public', workspace = 1, link_previews = false WHERE slug = 'staff' RETURNING id");
    assert.ok(workspace);
    const original = 'First authorized workspace fixture';
    const { lastInsertRowid: id } = await h.db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message) VALUES (?, ?, ?, ?)', [workspace.id, staff.id, staff.subject_id, original]);
    assert.deepEqual(await note(id), { was_public: 0, archive_revision_public: false });
    const response = await h.http('PATCH', '/api/chat/rooms/staff/messages/' + id, { token: staff.token, body: { message: 'Updated authorized workspace fixture' } });
    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.message.message, 'Updated authorized workspace fixture');
    assert.deepEqual(await note(id), { was_public: 0, archive_revision_public: false });
    assert.deepEqual(await eventText(id), []);
});

if (process.env.OV_TEST_STORE === 'pg') {
    test('PostgreSQL orders public text commits against both kinds of visibility changes', async () => {
        const gate = () => {
            let release;
            const promise = new Promise((resolve) => { release = resolve; });
            return { promise, release };
        };
        async function blocked(sql, blocker, contender) {
            const ready = gate(), finish = gate();
            const a = h.db.tx(async () => {
                await blocker();
                ready.release();
                await finish.promise;
            });
            let b;
            try {
                await Promise.race([ready.promise, a]);
                b = contender();
                b.catch(() => {});
                let sawLock = false;
                for (let i = 0; i < 100 && !sawLock; i++) {
                    sawLock = Boolean(await h.db.get("SELECT 1 FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND wait_event_type = 'Lock' AND query LIKE ?", [sql]));
                    if (!sawLock) await h.sleep(10);
                }
                assert.ok(sawLock, 'the other transaction waits for the visibility decision through commit');
            } finally {
                finish.release();
                await Promise.all([a, b]);
            }
        }
        for (const [name, server] of [['raceplain', false], ['raceserver', true]]) {
            const f = await fixture(name, server);
            const id = await f.write('Initial public version');
            const table = server ? 'chat_servers' : 'rooms';
            const close = (visibility) => h.db.run('UPDATE ' + table + ' SET visibility = ? WHERE id = ?', [visibility, server ? f.serverId : f.roomId]);
            const update = (text) => h.db.run('UPDATE room_messages SET message = ? WHERE id = ?', [text, id]);
            await blocked('UPDATE room_messages SET message = %', () => close('private'), () => update('Committed in private'));
            assert.equal((await note(id)).archive_revision_public, false);
            await close('public');
            await blocked('UPDATE ' + table + ' SET visibility = %', () => update('Committed in public'), () => close('private'));
            assert.equal((await note(id)).archive_revision_public, true);
        }
    });
}

test.run(async () => { if (h) await h.close(); });
