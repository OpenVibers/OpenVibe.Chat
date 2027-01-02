'use strict';
/**
 * Account export and deletion in Chat (roadmap WS-B task 7, ADR-033):
 *   - network.account.export_requested sends Chat's part to Network: their messages, DMs they sent, conversations,
 *     blocks, and moderation taken on them without who acted.
 *   - network.account.deleted erases what the subject and its merged-in aliases wrote or set up: chat, room and DM
 *     messages, DM memberships (a conversation left empty goes), blocks both ways, the channel's first-chat stats, their
 *     tags, and the Live mirrors (the user mirror as a tombstone). Moderation history stays. The six chat tables are
 *     Chat's (C-04 done) and are erased here.
 * Chat confirms with counts; a failed confirmation is retried without erasing again, and a redelivery sends nothing
 * twice. Chat subscribes to both.
 */
const assert = require('assert');
const { ids, validate } = require('openvibe-contracts');
const { uncovered } = require('openvibe-sdk/account-data');
const { boot, suite } = require('./helpers');
const t = suite('account-data');
let h, dana, otto, old;
const ev = (type, payload) => ({ event_id: ids.newId('event'), event_type: type, version: 1, source: 'network', actor: { type: 'user', id: payload.subject },
    timestamp: new Date().toISOString(), visibility: 'internal', subject: { type: 'user', id: payload.subject }, payload });

// The single-column foreign keys of the current schema declared ON DELETE CASCADE, as 'table.column>parent': the link a
// task child must have before it may say so (the proof the stricter openvibe-sdk uncovered() asks for).
async function cascadingKeys(d) {
    const rows = await d.prepare(`SELECT cl.relname AS t, a.attname AS c, p.relname AS parent
        FROM pg_constraint con
        JOIN pg_class cl ON cl.oid = con.conrelid
        JOIN pg_class p ON p.oid = con.confrelid
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = con.conkey[1]
        WHERE con.contype = 'f' AND con.confdeltype = 'c' AND array_length(con.conkey, 1) = 1
          AND cl.relnamespace = current_schema()::regnamespace AND p.relnamespace = cl.relnamespace`).all();
    return new Set(rows.map((r) => `${r.t}.${r.c}>${r.parent}`));
}
// The task children that hold: a cascading key to a parent in `tables` or to another child that holds.
function provenChildren(links, tables, keys) {
    const owned = new Set(tables); const proven = new Set();
    for (let grew = true; grew;) {
        grew = false;
        for (const l of links) {
            if (proven.has(l.table) || !keys.has(`${l.table}.${l.key}>${l.parent}`) || !owned.has(l.parent)) continue;
            proven.add(l.table); owned.add(l.table); grew = true;
        }
    }
    return proven;
}
// Whether one of Chat's own export or erase statements targets this table and picks a person's rows.
const TARGET = /^\s*(?:SELECT\b[\s\S]*?\bFROM|DELETE\s+FROM|UPDATE)\s+([a-z_][a-z0-9_]*)/i;
const handles = (statements, table) => statements.some((text) => (TARGET.exec(text) || [])[1] === table && /@(?:s|ids|persons|authors)\b/.test(text));
// Whether one of those statements on this table goes by this column.
const goesBy = (statements, table, column) => statements.some((text) => (TARGET.exec(text) || [])[1] === table && new RegExp(`\\b${column}\\b`).test(text));

t('boot', async () => {
    h = await boot();
    dana = h.addUser('dana', { subject: ids.newId('user') });
    old = h.addUser('dana_old', { subject: ids.newId('user') });
    otto = h.addUser('otto', { subject: ids.newId('user') });
    await h.ctx.sync();
    assert.ok(require('../server/events/consumer').TOPICS.includes('network.account.deleted'), 'Chat subscribes');
});

t('export, then erase and confirm', async () => {
    const accountData = require('../server/chat/account-data');
    const d = require('../server/db/database').getDb();
    {
        const missing = await uncovered(d, accountData.COVERAGE);
        assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
    }
    await d.prepare("INSERT INTO chat_messages (user_id, username, message, channel_user_id, subject_id) VALUES (?, 'dana', 'hi otto', ?, ?), (?, 'otto', 'hi dana', ?, ?), (?, 'dana_old', 'old me', ?, ?)")
        .run(dana.id, otto.id, dana.subject_id, otto.id, dana.id, otto.subject_id, old.id, otto.id, old.subject_id);
    await d.prepare("INSERT INTO room_audience_opens (room_key, day, person) VALUES ('7', '2026-12-15', ?), ('7', '2026-12-14', ?), ('7', '2026-12-15', 'a:0123456789abcdef0123456789abcdef')").run(`u:${dana.subject_id}`, `u:${old.subject_id}`);
    const lines = await d.prepare('SELECT id, user_id, channel_user_id FROM chat_messages ORDER BY id').all();
    for (const row of lines) await d.prepare('INSERT INTO channel_send_receipts (channel_user_id,user_id,send_id,message_id) VALUES (?,?,?,?)')
        .run(row.channel_user_id, row.user_id, require('node:crypto').randomUUID(), row.id);
    const pair = (await h.http('POST', '/api/dm/conversations', { token: dana.token, body: { user_ids: [otto.id] } })).body.conversation.id;
    assert.ok((await h.http('POST', `/api/dm/conversations/${pair}/messages`, { token: dana.token, body: { message: 'psst' } })).status < 300);
    assert.ok((await h.http('POST', `/api/dm/conversations/${pair}/messages`, { token: otto.token, body: { message: 'what' } })).status < 300);
    require('../server/chat/network-blocks').ensureSchema && require('../server/chat/network-blocks').ensureSchema();
    await d.prepare('INSERT INTO network_blocks (blocker_subject, blocked_subject, active, revision, updated_at) VALUES (?, ?, 1, 1, 0), (?, ?, 1, 1, 0)').run(dana.subject_id, otto.subject_id, otto.subject_id, dana.subject_id);
    await d.prepare("INSERT INTO moderation_actions (action_type, actor_user_id, target_user_id, actor_subject_id) VALUES ('timeout', ?, ?, ?)").run(otto.id, dana.id, otto.subject_id);
    await d.prepare("INSERT INTO user_tags (user_id, tag_id) VALUES (?, 'veteran')").run(dana.id);
    await d.prepare('INSERT INTO dm_link_preview_settings (user_id, enabled) VALUES (?, false)').run(dana.id);
    // Chat-app rows (migrations/0037_chat_apps.sql): her linked chat account, a button and a queued delivery.
    const future = new Date(Date.now() + 600000).toISOString();
    await d.prepare("INSERT INTO chat_app_link_tokens (token_hash, app, service_user_id, service_username, state, subject, expires_at) VALUES ('h-dana', 'telegram', '123', 'dana_tg', 'used', ?, ?)").run(dana.subject_id, future);
    await d.prepare("INSERT INTO chat_app_callbacks (id, app, chat_id, user_id, subject, action, approval_id, state, expires_at) VALUES ('cb-dana', 'telegram', '123', '123', ?, 'approve', 'apr1', 'used', ?)").run(dana.subject_id, future);
    // The assistant's profile and timeline of her, her archive opt-out, a relayed name she proved, and a service's
    // ticket conversations: one she opened (with otto's staff reply), and otto's, where she replied as staff.
    await d.prepare("INSERT INTO chat_ai_summaries (scope, subject_id, \"window\", overview) VALUES ('user', ?, 'rolling', 'dana chats about trains'), ('user', ?, 'rolling', 'otto chats about boats')").run(dana.id, otto.id);
    await d.prepare("INSERT INTO chat_timeline_events (scope, subject_id, ts, label) VALUES ('user', ?, '2026-12-20T10:00:00Z', 'dana joined')").run(dana.id);
    await d.prepare('INSERT INTO archive_opt_outs (subject_id) VALUES (?)').run(dana.subject_id);
    await d.prepare("INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at, verified_at) VALUES ('twitch', 'dana_tw', ?, 'secret-hash', ?, ?)").run(dana.subject_id, future, future);
    // A channel she proved with a room code and took out of the public log.
    await d.prepare("INSERT INTO relay_name_reviews (subject_id, platform, name_key, code_hash, created_at, expires_at, proven_at) VALUES (?, 'kick', 'example', 'review-hash', ?, ?, ?)").run(dana.subject_id, future, future, future);
    const roomClaim = (await d.prepare("INSERT INTO relay_room_claims (subject_id, platform, name_key, code_hash, created_at, expires_at, channel, proven_at) VALUES (?, 'kick', 'dana_tw', 'secret-hash', ?, ?, 'danaroom', ?) RETURNING id").get(dana.subject_id, future, future, future)).id;
    await d.prepare("INSERT INTO archive_room_offs (claim_id, platform, channel, off_at) VALUES (?, 'kick', 'danaroom', ?)").run(roomClaim, future);
    const t1 = (await d.prepare("INSERT INTO ticket_conversations (ticket_id, service) VALUES ('tk-dana', 'help') RETURNING id").get()).id;
    const t2 = (await d.prepare("INSERT INTO ticket_conversations (ticket_id, service) VALUES ('tk-otto', 'help') RETURNING id").get()).id;
    await d.prepare("INSERT INTO ticket_messages (conversation_id, author_kind, author, body, created_at) VALUES (?, 'person', ?, 'my export is missing', '2026-12-20T10:00:00Z'), (?, 'staff', ?, 'looking into it', '2026-12-20T10:01:00Z'), (?, 'person', ?, 'my sound is off', '2026-12-20T10:02:00Z'), (?, 'staff', ?, 'try again now', '2026-12-20T10:03:00Z')")
        .run(t1, `user:${dana.subject_id}`, t1, `user:${otto.subject_id}`, t2, `user:${otto.subject_id}`, t2, `user:${dana.subject_id}`);
    await d.prepare("INSERT INTO chat_app_deliveries (app, id, message, state) VALUES ('telegram', 'd-dana', ?::jsonb, 'done')").run(JSON.stringify({ app: 'telegram', userId: '123', text: 'her queued text' }));

    const sent = [];
    let failNext = false;
    const send = async (p, body) => { if (failNext) { failNext = false; return { ok: false, status: 503 }; } sent.push({ path: p, body }); return { ok: true, status: 200 }; };

    // ── Export ──
    const exp = ev('network.account.export_requested', { export_id: `exp_${ids.ulid()}`, subject: dana.subject_id, requested_at: new Date().toISOString(), deadline: new Date(Date.now() + 1800000).toISOString() });
    assert.strictEqual(await accountData.apply({ ...exp, source: 'live' }, { send }), 'ignored:source');
    assert.strictEqual(await accountData.apply(exp, { send }), 'exported');
    const part = sent[0].body;
    assert.ok(validate('network.account-export-part@1', part).valid, JSON.stringify(validate('network.account-export-part@1', part).errors));
    const files = Object.fromEntries(part.files.map((f) => [f.name, f.content]));
    assert.deepStrictEqual(files['chat_messages.json'].map((m) => m.message), ['hi otto']);
    assert.deepStrictEqual(files['channel_send_receipts.json'].map((r) => [Number(r.channel_user_id), Number(r.message_id), Object.hasOwn(r, 'send_id')]),
        [[otto.id, Number(lines.find((r) => Number(r.user_id) === dana.id).id), false]], 'only the sender’s receipt, without its retry token');
    assert.deepStrictEqual(files['direct_messages.json'].map((m) => m.message), ['psst']);
    assert.ok(files['moderation_on_you.json'][0] && !('actor_user_id' in files['moderation_on_you.json'][0]), "moderation on them, without who acted");
    assert.deepStrictEqual(files['chat_app_links.json'].map((l) => l.service_user_id), ['123'], 'her linked chat account');
    assert.deepStrictEqual(files['chat_app_approvals.json'].map((c) => c.approval_id), ['apr1'], 'the button made for her');
    assert.deepStrictEqual(files['dm_link_preview_settings.json'].map((r) => Boolean(r.enabled)), [false], 'her direct-message preview choice');
    assert.deepStrictEqual(files['room_opens.json'], [{ room: '7', day: '2026-12-15' }], 'her room opens: room and day only');
    assert.deepStrictEqual(files['ai_profile.json'].map((r) => r.overview), ['dana chats about trains'], "the assistant's profile of her, not otto's");
    assert.deepStrictEqual(files['ai_timeline.json'].map((r) => r.label), ['dana joined']);
    assert.strictEqual(files['archive_opt_out.json'].length, 1, 'her archive opt-out');
    assert.deepStrictEqual(files['relay_name_claims.json'].map((r) => [r.platform, r.name_key, Boolean(r.verified_at), 'code_hash' in r]), [['twitch', 'dana_tw', true, false]], 'her relayed name, never the code hash');
    assert.deepStrictEqual(files['relay_name_reviews.json'].map((r) => [r.name_key, Boolean(r.proven_at), 'code_hash' in r]), [['example', true, false]]);
    assert.deepStrictEqual(files['relay_room_claims.json'].map((r) => [r.platform, r.channel, Boolean(r.proven_at), 'code_hash' in r]), [['kick', 'danaroom', true, false]], 'her channel, never the code hash');
    assert.deepStrictEqual(files['ticket_messages.json'].map((r) => [r.ticket_id, r.author_kind, r.body]), [['tk-otto', 'staff', 'try again now'], ['tk-dana', 'person', 'my export is missing']], 'what she wrote in tickets, nobody else');
    assert.strictEqual(await accountData.apply(exp, { send }), 'unchanged');
    assert.strictEqual(sent.length, 1);

    // ── Deletion ──
    const del = ev('network.account.deleted', { deletion_id: `del_${ids.ulid()}`, subject: dana.subject_id, aliases: [old.subject_id], requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
    failNext = true;
    await assert.rejects(accountData.apply(del, { send }), /confirmation refused: 503/);
    const q = async (sql, ...a) => await d.prepare(sql).all(...a);
    assert.equal((await q('SELECT * FROM channel_send_receipts')).length, 0, 'erase own and alias receipts plus receipts targeting the deleted channel');
    assert.deepStrictEqual((await q('SELECT message FROM chat_messages ORDER BY id')).map((m) => m.message), ['hi dana'], "hers and the alias's gone; otto's stays");
    assert.deepStrictEqual((await q('SELECT message FROM dm_messages ORDER BY id')).map((m) => m.message), ['what'], 'the DM she sent goes, his reply stays');
    assert.deepStrictEqual((await q('SELECT user_id FROM dm_participants WHERE conversation_id = ?', pair)).map((p) => p.user_id), [otto.id]);
    assert.strictEqual((await q('SELECT * FROM network_blocks')).length, 0, 'blocks both ways');
    assert.strictEqual((await q('SELECT * FROM moderation_actions')).length, 1, 'moderation history stays');
    assert.strictEqual((await q('SELECT * FROM user_tags')).length, 0, 'the tags table is Chat’s and goes');
    assert.strictEqual((await q('SELECT * FROM dm_link_preview_settings')).length, 0, 'her preview choice goes');
    assert.strictEqual((await q('SELECT * FROM chat_app_link_tokens')).length, 0, 'her chat-app link goes');
    assert.strictEqual((await q('SELECT * FROM chat_app_callbacks')).length, 0, 'her approval buttons go');
    assert.strictEqual((await q('SELECT * FROM chat_app_deliveries')).length, 0, 'her queued chat text goes');
    assert.deepStrictEqual((await q('SELECT person FROM room_audience_opens')).map((r) => r.person), ['a:0123456789abcdef0123456789abcdef'], 'her and the alias\'s opens go; the anonymous hash stays untied');
    assert.strictEqual((await d.prepare('SELECT username FROM ctx_users WHERE id = ?').get(dana.id)).username, `deleted-${dana.id}`);
    assert.deepStrictEqual((await q("SELECT overview FROM chat_ai_summaries WHERE scope = 'user'")).map((r) => r.overview), ['otto chats about boats'], 'her profile goes');
    assert.strictEqual((await q("SELECT * FROM chat_timeline_events WHERE scope = 'user'")).length, 0, 'her timeline goes');
    assert.strictEqual((await q('SELECT * FROM archive_opt_outs WHERE subject_id = ?', dana.subject_id)).length, 1, 'her opt-out stays: what is left of her stays out of the archive');
    assert.strictEqual((await q('SELECT * FROM relay_name_claims WHERE subject_id = ?', dana.subject_id)).length, 1, 'her relayed name stays hers: its lines stay out of AI training');
    assert.strictEqual((await q('SELECT * FROM relay_name_reviews WHERE subject_id = ?', dana.subject_id)).length, 0);
    assert.strictEqual((await q('SELECT * FROM relay_room_claims WHERE subject_id = ?', dana.subject_id)).length, 0, 'her room codes and channels go');
    assert.strictEqual((await q("SELECT * FROM archive_room_offs WHERE channel = 'danaroom' AND on_at IS NULL")).length, 1, 'the channel she took out stays out');
    assert.deepStrictEqual((await q('SELECT ticket_id FROM ticket_conversations ORDER BY id')).map((r) => r.ticket_id), ['tk-otto'], 'the ticket she opened goes with every message in it');
    assert.deepStrictEqual((await q('SELECT author, body FROM ticket_messages ORDER BY id')).map((r) => [r.author, r.body]),
        [[`user:${otto.subject_id}`, 'my sound is off'], ['user:deleted', 'try again now']], "her reply in otto's ticket stays for him, without her subject");
    assert.strictEqual(await accountData.apply(del, { send }), 'confirmed', 'the retry confirms without erasing again');
    const conf = sent[1];
    assert.ok(validate('network.account-deletion-confirmation@1', conf.body).valid, JSON.stringify(validate('network.account-deletion-confirmation@1', conf.body).errors));
    assert.deepStrictEqual([conf.body.erased.messages, conf.body.erased.direct_messages, conf.body.erased.tags, conf.body.retained.moderation_actions], [2, 1, 1, 1]);
    assert.deepStrictEqual([conf.body.erased.ticket_conversations, conf.body.retained.archive_opt_out, conf.body.retained.relay_name_claims], [1, 1, 1]);
    assert.strictEqual(await accountData.apply(del, { send }), 'unchanged');
    assert.strictEqual(sent.length, 2);
});

t('a task child is declared only where the schema proves it, never by name alone', async () => {
    const { COVERAGE, STATEMENTS } = require('../server/chat/account-data');
    const d = require('../server/db/database').getDb();
    const keys = await cascadingKeys(d);
    assert.ok(COVERAGE.taskKeyed.length > 0, 'at least one proven task child');
    for (const l of COVERAGE.taskKeyed) assert.deepStrictEqual(typeof l === 'object' && Object.keys(l).sort(), ['key', 'parent', 'table'], `${JSON.stringify(l)}: { table, key, parent }, not a bare name`);
    const owned = COVERAGE.tables.map((e) => e.table);
    const proven = provenChildren(COVERAGE.taskKeyed, owned, keys);
    for (const l of COVERAGE.taskKeyed) assert.ok(proven.has(l.table), `${l.table}.${l.key} is a cascading foreign key to ${l.parent}, and ${l.parent} is owned`);
    // Each table named in `tables` is one Chat's own export or erase picks a person's rows from.
    for (const table of owned) assert.ok(handles(STATEMENTS, table), `${table}: no export or erase statement in server/chat/account-data.js picks a person's rows from it`);
    // Each entry names the columns it is handled by (openvibe-sdk refuses a bare name), and a statement on that table
    // goes by each of them; a column it exempts is not also claimed as handled.
    for (const e of COVERAGE.tables) {
        assert.ok(e && typeof e === 'object' && Array.isArray(e.handles) && e.handles.length && !('subject' in e), `${JSON.stringify(e)}: { table, handles: [columns] }, not a bare name`);
        for (const c of e.handles) assert.ok(goesBy(STATEMENTS, e.table, c), `${e.table}.${c}: no export or erase statement on ${e.table} goes by it`);
        for (const c of e.handles) assert.ok(!(`${e.table}.${c}` in COVERAGE.exempt), `${e.table}.${c}: handled and exempted both`);
    }
    // Each table is covered one way only.
    const all = [...owned, ...COVERAGE.taskKeyed.map((l) => l.table), ...Object.keys(COVERAGE.exempt)];
    assert.deepStrictEqual(all.filter((x, i) => all.indexOf(x) !== i), [], 'covered one way only');
    for (const [table, why] of Object.entries(COVERAGE.exempt)) assert.ok(typeof why === 'string' && why.trim().length > 20, `${table}: an exemption says why`);

    // Controls. A real cascading key to a parent nobody owns (an exempt table) does not hold, nor does a link the
    // schema lacks, nor a chain whose first link is missing.
    assert.ok(keys.has('dm_view_preferences.conversation_id>dm_conversations'), 'the key exists');
    assert.strictEqual(provenChildren([{ table: 'dm_view_preferences', key: 'conversation_id', parent: 'dm_conversations' }], owned, keys).size, 0, 'an unowned parent proves nothing');
    assert.strictEqual(provenChildren([{ table: 'vibe_memory', key: 'user_id', parent: 'rooms' }], owned, keys).size, 0, 'no foreign key, no child');
    assert.strictEqual(provenChildren([{ table: 'vibe_canvas_versions', key: 'canvas_id', parent: 'vibe_canvases' }], owned, keys).size, 0, 'a broken chain proves nothing');
    // dm_conversations is erased only when left empty, not by a person's rows: it could not pass as handled.
    assert.ok(!handles(STATEMENTS, 'dm_conversations') && 'dm_conversations' in COVERAGE.exempt, 'dm_conversations is exempted with its reason, not claimed');
    // The child is what the guard is about: the version table names a person and needs its cover; the canvas does not.
    const bare = await uncovered(d, {});
    assert.ok(bare.includes('vibe_canvas_versions') && !bare.includes('vibe_canvases'), 'a person column, and a non-person control');
    // A link covers its key, not a person: a child that also names a person (as a version's created_by does) is in
    // `tables`, where Chat's own export and erase handle it.
    for (const l of COVERAGE.taskKeyed) assert.ok(!bare.includes(l.table), `${l.table}: a task child with a person column of its own`);
});

t('a chat with Vibe and its canvases go with its owner, even when staff joined it', async () => {
    const accountData = require('../server/chat/account-data');
    const d = require('../server/db/database').getDb();
    const ann = h.addUser('canvas_ann', { subject: ids.newId('user') });
    const sam = h.addUser('canvas_sam', { role: 'admin', subject: ids.newId('user') });
    await h.ctx.sync();
    const me = { ...h.live.users.get(ann.id) };
    const room = await require('../server/rooms/vibe').createRoom(me, 'Her plan');
    const canvases = require('../server/rooms/vibe-canvas');
    const doc = await canvases.write(room, me, { title: 'Plan', kind: 'document', content: 'her notes' });
    await canvases.write(room, me, { title: 'Plan', kind: 'document', content: 'her notes, again' }, doc.id);
    // Staff may join any private room: the chat now has a member besides its owner.
    const joined = await h.http('POST', `/api/chat/rooms/${room.slug}/join`, { token: sam.token });
    assert.strictEqual(joined.status, 200, JSON.stringify(joined.body));
    // The control: an ordinary private room of hers that staff joined stays for them, only without her as owner.
    const club = await require('../server/rooms/rooms').create(me, { name: 'Her club', visibility: 'private' });
    assert.strictEqual((await h.http('POST', `/api/chat/rooms/${club.slug}/join`, { token: sam.token })).status, 200);
    const del = ev('network.account.deleted', { deletion_id: `del_${ids.ulid()}`, subject: ann.subject_id, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() });
    assert.strictEqual(await accountData.apply(del, { send: async () => ({ ok: true, status: 200 }), log: { log() {} } }), 'erased');
    assert.strictEqual(await d.prepare('SELECT id FROM rooms WHERE id = ?').get(room.id), undefined, 'her chat with Vibe goes');
    assert.deepStrictEqual(await d.prepare('SELECT id FROM vibe_canvases WHERE room_id = ?').all(room.id), [], 'its canvases go with it');
    assert.deepStrictEqual(await d.prepare('SELECT version FROM vibe_canvas_versions WHERE created_by = ?').all(ann.subject_id), [], 'no version keeps her subject');
    assert.deepStrictEqual(await d.prepare('SELECT user_id FROM room_members WHERE room_id = ?').all(room.id), [], 'no member row outlives the room');
    const kept = await d.prepare('SELECT owner_subject FROM rooms WHERE slug = ?').get(club.slug);
    assert.ok(kept, 'a room someone else is in stays');
    assert.strictEqual(kept.owner_subject, null, 'without her as its owner');
    assert.strictEqual((await d.prepare('SELECT COUNT(*) AS n FROM room_members WHERE room_id = (SELECT id FROM rooms WHERE slug = ?)').get(club.slug)).n, 1, 'its other member stays in it');
});

t('erased before this release: a chat with Vibe kept without its owner goes, with her canvases (migration 0163)', async () => {
    const d = require('../server/db/database').getDb();
    const vibe = require('../server/rooms/vibe');
    const canvases = require('../server/rooms/vibe-canvas');
    const gail = h.addUser('canvas_gail', { subject: ids.newId('user') });
    const pat = h.addUser('canvas_pat', { subject: ids.newId('user') });
    const sid = h.addUser('canvas_sid', { role: 'admin', subject: ids.newId('user') });
    await h.ctx.sync();
    const me = { ...h.live.users.get(gail.id) };
    const room = await vibe.createRoom(me, 'Her diary');
    const doc = await canvases.write(room, me, { title: 'Diary', kind: 'document', content: 'her diary' });
    await canvases.write(room, me, { title: 'Diary', kind: 'document', content: 'her diary, again' }, doc.id);
    await d.prepare("INSERT INTO room_messages (room_id, user_id, subject_id, message) VALUES (?, 0, NULL, 'Vibe answers her')").run(room.id);
    assert.strictEqual((await h.http('POST', `/api/chat/rooms/${room.slug}/join`, { token: sid.token })).status, 200);
    const club = await require('../server/rooms/rooms').create(me, { name: 'Her old club', visibility: 'private' });
    assert.strictEqual((await h.http('POST', `/api/chat/rooms/${club.slug}/join`, { token: sid.token })).status, 200);
    // The control: a person whose chat with Vibe has no owner subject (an account without one) keeps it, and its canvas.
    const hers = { ...h.live.users.get(pat.id) };
    const kept = await vibe.createRoom(hers, 'Still mine');
    await canvases.write(kept, hers, { title: 'Mine', kind: 'document', content: 'still mine' });
    await d.prepare('UPDATE rooms SET owner_subject = NULL WHERE id = ?').run(kept.id);
    // As the previous release's erase() left her: her member rows and lines gone, her rooms kept without an owner while
    // someone else had a row in them, her name tombstoned. No redelivery erases again (the deletion is recorded).
    await d.prepare('DELETE FROM room_members WHERE user_id = ?').run(gail.id);
    await d.prepare('DELETE FROM room_messages WHERE user_id = ?').run(gail.id);
    await d.prepare('UPDATE rooms SET owner_subject = NULL WHERE owner_id = ?').run(gail.id);
    await d.prepare("UPDATE ctx_users SET username = 'deleted-' || id, display_name = NULL WHERE id = ?").run(gail.id);
    const file = require('node:fs').readFileSync(require('node:path').join(__dirname, '../migrations/0163_erased_vibe_chats.sql'), 'utf8');
    const statements = file.split(/;\s*\n/).map((x) => x.trim()).filter((x) => x.replace(/--.*$/gm, '').trim());
    for (let pass = 0; pass < 2; pass++) for (const stmt of statements) await d.prepare(stmt).run();   // twice: a rerun finds nothing
    assert.strictEqual(await d.prepare('SELECT id FROM rooms WHERE id = ?').get(room.id), undefined, 'her chat with Vibe goes');
    assert.deepStrictEqual(await d.prepare('SELECT id FROM vibe_canvases WHERE room_id = ?').all(room.id), [], 'its canvases go with it');
    assert.deepStrictEqual(await d.prepare('SELECT version FROM vibe_canvas_versions WHERE created_by = ?').all(gail.subject_id), [], 'no version keeps her subject');
    assert.deepStrictEqual(await d.prepare('SELECT id FROM room_messages WHERE room_id = ?').all(room.id), [], "Vibe's answers to her go");
    assert.deepStrictEqual(await d.prepare('SELECT user_id FROM room_members WHERE room_id = ?').all(room.id), [], 'no member row outlives the room');
    const club2 = await d.prepare('SELECT id, owner_subject FROM rooms WHERE slug = ?').get(club.slug);
    assert.ok(club2, 'an ordinary room someone else is in stays');
    assert.strictEqual(Number((await d.prepare('SELECT COUNT(*) AS n FROM room_members WHERE room_id = ?').get(club2.id)).n), 1, 'with its other member');
    assert.ok(await d.prepare('SELECT id FROM rooms WHERE id = ?').get(kept.id), 'a living chat with Vibe without an owner subject stays');
    assert.strictEqual((await d.prepare('SELECT id FROM vibe_canvases WHERE room_id = ?').all(kept.id)).length, 1, 'with its canvas');
});

t.run(async () => { if (h && h.close) await h.close(); });
