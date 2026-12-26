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
    const owned = new Set(tables.map((e) => e.table)); const proven = new Set();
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
    // A button made for her linked account without her subject (openCallback's subject is optional), and one of someone else's.
    await d.prepare("INSERT INTO chat_app_callbacks (id, app, chat_id, user_id, subject, action, state, expires_at) VALUES ('cb-dana-unsigned', 'telegram', '123', '123', NULL, 'approve', 'open', ?), ('cb-other', 'telegram', '999', '999', NULL, 'approve', 'open', ?)").run(future, future);
    // A memory entry of otto's room learned from his messages that she corrected as a moderator, and a version she
    // wrote of a canvas in his room: both rooms stay, without her subject.
    await d.prepare("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, owner_subject) VALUES (9711, 'otto-room', 'otto-room', 'community', 'public', ?, ?)").run(otto.id, otto.subject_id);
    await d.prepare("INSERT INTO room_memory (room_id, text, learned_by, updated_at, updated_by) VALUES (9711, 'otto likes boats', ?, '2026-12-20T10:00:00Z', ?)").run(otto.subject_id, dana.subject_id);
    await d.prepare("INSERT INTO vibe_canvases (id, room_id, title, kind, content) VALUES ('cv_0123456789abcdef01234567', 9711, 'Boats', 'document', 'v2')").run();
    await d.prepare("INSERT INTO vibe_canvas_versions (canvas_id, version, content, created_by) VALUES ('cv_0123456789abcdef01234567', 1, 'v1', ?), ('cv_0123456789abcdef01234567', 2, 'v2', ?)").run(otto.subject_id, dana.subject_id);
    // The assistant's profile and timeline of her, her archive opt-out, a relayed name she proved, and a service's
    // ticket conversations: one she opened (with otto's staff reply), and otto's, where she replied as staff.
    await d.prepare("INSERT INTO chat_ai_summaries (scope, subject_id, \"window\", overview) VALUES ('user', ?, 'rolling', 'dana chats about trains'), ('user', ?, 'rolling', 'otto chats about boats')").run(dana.id, otto.id);
    await d.prepare("INSERT INTO chat_timeline_events (scope, subject_id, ts, label) VALUES ('user', ?, '2026-12-20T10:00:00Z', 'dana joined')").run(dana.id);
    await d.prepare('INSERT INTO archive_opt_outs (subject_id) VALUES (?)').run(dana.subject_id);
    await d.prepare("INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, expires_at, verified_at) VALUES ('twitch', 'dana_tw', ?, 'secret-hash', ?, ?)").run(dana.subject_id, future, future);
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
    assert.deepStrictEqual(files['room_memory.json'].map((r) => [r.room, r.text]), [['otto-room', 'otto likes boats']], 'the memory entry she corrected');
    assert.deepStrictEqual(files['dm_link_preview_settings.json'].map((r) => Boolean(r.enabled)), [false], 'her direct-message preview choice');
    assert.deepStrictEqual(files['room_opens.json'], [{ room: '7', day: '2026-12-15' }], 'her room opens: room and day only');
    assert.deepStrictEqual(files['ai_profile.json'].map((r) => r.overview), ['dana chats about trains'], "the assistant's profile of her, not otto's");
    assert.deepStrictEqual(files['ai_timeline.json'].map((r) => r.label), ['dana joined']);
    assert.strictEqual(files['archive_opt_out.json'].length, 1, 'her archive opt-out');
    assert.deepStrictEqual(files['relay_name_claims.json'].map((r) => [r.platform, r.name_key, Boolean(r.verified_at), 'code_hash' in r]), [['twitch', 'dana_tw', true, false]], 'her relayed name, never the code hash');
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
    assert.deepStrictEqual((await q('SELECT id FROM chat_app_callbacks')).map((r) => r.id), ['cb-other'], 'her approval buttons go, also one without her subject; another account\'s stays');
    assert.deepStrictEqual((await q('SELECT text, updated_by FROM room_memory')).map((r) => [r.text, r.updated_by]), [['otto likes boats', null]], 'the entry stays with the room, without who corrected it');
    assert.deepStrictEqual((await q('SELECT version, created_by FROM vibe_canvas_versions ORDER BY version')).map((r) => [Number(r.version), r.created_by]),
        [[1, otto.subject_id], [2, 'deleted']], 'the version she wrote stays with the canvas, without her subject');
    assert.strictEqual((await q('SELECT * FROM chat_app_deliveries')).length, 0, 'her queued chat text goes');
    assert.deepStrictEqual((await q('SELECT person FROM room_audience_opens')).map((r) => r.person), ['a:0123456789abcdef0123456789abcdef'], 'her and the alias\'s opens go; the anonymous hash stays untied');
    assert.strictEqual((await d.prepare('SELECT username FROM ctx_users WHERE id = ?').get(dana.id)).username, `deleted-${dana.id}`);
    assert.deepStrictEqual((await q("SELECT overview FROM chat_ai_summaries WHERE scope = 'user'")).map((r) => r.overview), ['otto chats about boats'], 'her profile goes');
    assert.strictEqual((await q("SELECT * FROM chat_timeline_events WHERE scope = 'user'")).length, 0, 'her timeline goes');
    assert.strictEqual((await q('SELECT * FROM archive_opt_outs WHERE subject_id = ?', dana.subject_id)).length, 1, 'her opt-out stays: what is left of her stays out of the archive');
    assert.strictEqual((await q('SELECT * FROM relay_name_claims WHERE subject_id = ?', dana.subject_id)).length, 1, 'her relayed name stays hers: its lines stay out of AI training');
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
    const proven = provenChildren(COVERAGE.taskKeyed, COVERAGE.tables, keys);
    for (const l of COVERAGE.taskKeyed) assert.ok(proven.has(l.table), `${l.table}.${l.key} is a cascading foreign key to ${l.parent}, and ${l.parent} is owned`);
    // Each table named in `tables` is one Chat's own export or erase picks a person's rows from, and each column it
    // says that code handles is named in one of those statements (openvibe-sdk 0.254.0 refuses a bare name).
    for (const e of COVERAGE.tables) {
        assert.ok(e && typeof e === 'object' && Array.isArray(e.handles) && e.handles.length, `${JSON.stringify(e)}: { table, handles }, not a bare name`);
        assert.ok(handles(STATEMENTS, e.table), `${e.table}: no export or erase statement in server/chat/account-data.js picks a person's rows from it`);
        const own = STATEMENTS.filter((text) => (TARGET.exec(text) || [])[1] === e.table && /@(?:s|ids|persons|authors)\b/.test(text));
        for (const c of e.handles) assert.ok(own.some((text) => new RegExp(`\\b${c}\\b`).test(text)), `${e.table}.${c}: no statement of this table goes by it`);
    }
    // Each table is covered one way only.
    const all = [...COVERAGE.tables.map((e) => e.table), ...COVERAGE.taskKeyed.map((l) => l.table), ...Object.keys(COVERAGE.exempt)];
    assert.deepStrictEqual(all.filter((x, i) => all.indexOf(x) !== i), [], 'covered one way only');
    for (const [table, why] of Object.entries(COVERAGE.exempt)) assert.ok(typeof why === 'string' && why.trim().length > 20, `${table}: an exemption says why`);

    // Controls. A real cascading key to a parent nobody owns (an exempt table) does not hold, nor does a link the
    // schema lacks, nor a chain whose first link is missing.
    assert.ok(keys.has('dm_view_preferences.conversation_id>dm_conversations'), 'the key exists');
    assert.strictEqual(provenChildren([{ table: 'dm_view_preferences', key: 'conversation_id', parent: 'dm_conversations' }], COVERAGE.tables, keys).size, 0, 'an unowned parent proves nothing');
    assert.strictEqual(provenChildren([{ table: 'vibe_memory', key: 'user_id', parent: 'rooms' }], COVERAGE.tables, keys).size, 0, 'no foreign key, no child');
    assert.strictEqual(provenChildren([{ table: 'vibe_canvas_versions', key: 'canvas_id', parent: 'vibe_canvases' }], COVERAGE.tables, keys).size, 0, 'a broken chain proves nothing');
    // dm_conversations is erased only when left empty, not by a person's rows: it could not pass as handled.
    assert.ok(!handles(STATEMENTS, 'dm_conversations') && 'dm_conversations' in COVERAGE.exempt, 'dm_conversations is exempted with its reason, not claimed');
    // The child is what the guard is about: the version table names a person and needs its cover; the canvas does not.
    const bare = await uncovered(d, {});
    assert.ok(bare.includes('vibe_canvas_versions') && !bare.includes('vibe_canvases'), 'a person column, and a non-person control');
    // A link covers its key, not a person: a child that also names a person (as a version's created_by does) is in
    // `tables`, where Chat's own export and erase handle it.
    for (const l of COVERAGE.taskKeyed) assert.ok(!bare.includes(l.table), `${l.table}: a task child with a person column of its own`);
});

t.run(async () => { if (h && h.close) await h.close(); });
