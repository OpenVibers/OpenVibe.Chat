'use strict';
/**
 * The PostgreSQL schema (plan T3, decision 1). migrations/0001_initial.sql opens a real PostgreSQL
 * (PGlite in-process, or the containers with OV_TEST_STORE=pg) and is checked here: every Chat table
 * exists, the keys/indexes the queries rely on are present, and the retired Live read mirror captures
 * nothing any more (0006 dropped its twelve triggers and 0009 drops the live_mirror_outbox table).
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');
const { suite } = require('./helpers');

const t = suite('pg-schema');
const MIGRATIONS = path.join(__dirname, '..', 'migrations');
const quiet = { log() {}, info() {}, warn() {}, error() {} };

let db, close;
async function all(sql, params) { return await db.prepare(sql).all(...(params || [])); }
async function get(sql, params) { return await db.prepare(sql).get(...(params || [])); }

// Every table Chat owns, including the Chat ingress retry ledger and runtime-created modules.
const TABLES = [
    'vibe_model_turns', 'vibe_chat_settings', 'vibe_model_preferences', 'vibe_import_notices',   // 0048: multi-model Vibe and the Exchange import
    'vibe_personas', 'vibe_persona_spend',   // 0078: Vibe personas
    'chat_messages', 'person_chat_memory', 'person_chat_memory_settings', 'person_chat_memory_spend',
    'dm_conversations', 'dm_participants', 'dm_messages', 'dm_blocks', 'dm_view_counts', 'tts_voice_overrides',
    'channel_sounds', 'relay_users', 'hidden_relay_users', 'pending_ip_messages', 'stream_first_chats', 'moderation_actions',
    'relay_log',   // 0099: every public relay message, logged where it was sent
    'channel_moderators', 'channel_moderation_settings', 'emotes', 'user_tags', 'chat_ai_summaries', 'chat_timeline_events',
    'ctx_users', 'ctx_streams', 'ctx_managed_streams', 'ctx_channels', 'ctx_sync', 'events_outbox', 'service_outbox',
    'chat_ingress_applied', 'audio_requests', 'import_hold', 'import_runs', 'chat_meta', 'deploy_releases',
    'chat_event_inbox', 'calls', 'rooms', 'room_members', 'global_reads', 'room_messages', 'room_attachments', 'room_ai_members', 'room_ai_usage', 'room_tasks', 'room_hooks', 'vibe_usage', 'vibe_memory', 'vibe_memory_off', 'vibe_own_engine', 'vibe_asks', 'vibe_deliveries', 'vibe_canvases', 'vibe_canvas_versions', 'inboxes', 'inbox_members', 'inbox_conversations', 'inbox_messages', 'inbox_ai_usage', 'inbox_visitor_turns', 'inbox_saved_replies', 'inbox_webhooks', 'inbox_actions', 'inbox_translations', 'feeds', 'feed_sessions', 'feed_events', 'chat_servers', 'chat_server_members', 'chat_server_invites', 'token_revocations', 'chat_control_log',
    'network_blocks', 'account_data_events', 'ticket_conversations', 'ticket_messages', 'telemetry_samples',
    'dm_contacts', 'dm_view_defaults', 'dm_view_preferences',
    'chat_app_link_tokens', 'chat_app_settings', 'chat_app_callbacks', 'chat_app_deliveries', 'chat_app_rates',
    'agent_room_reads', 'agent_room_polls', 'agent_room_poll_votes', 'agent_room_identities', 'agent_room_controls', 'room_parties', 'chat_stage_sessions', 'chat_stage_speakers',
    'room_sync_clocks', 'room_control_leases',
    'room_message_reactions', 'room_member_timeouts', 'config_snapshots', 'config_keys', 'chat_activity',
    'agent_play_requests', 'agent_play_votes', 'agent_play_log',
    'party_pool_settings', 'party_pool_machines', 'party_pool_holds',   // 0064: OpenVibe's own computers for parties
    'link_previews', 'link_preview_cache',   // 0065: address previews beside the message, and the address cache
    'dm_link_preview_settings',              // 0070: a person's link previews in DMs (on unless they say otherwise)
    'dm_cover_settings',                     // 0176: hide what messages say (while live, always, never)
    'chat_server_timeouts', 'chat_command_polls', 'chat_command_poll_votes', 'chat_command_reminders', 'chat_registered_commands',
    'archive_gone_refs',                     // 0179: the addresses of lines that left the log with a removed platform
    'chat_line_translations', 'chat_translation_budgets',   // 0180: a line in a reader's language, and each stream's budget
    'openre_streams', 'openre_lines',        // 0181: the Live slot of an OpenRestream stream; the chat line each platform line became
    'one_chat_settings', 'one_chat_keep_home', 'one_chat_out', 'openre_log_lines',   // 0182: One chat everywhere; the log row of each platform line
    'relay_twins',                           // 0183: the two copies of a relayed line, kept across a restart
    'relay_log_people',                      // 0186: the person a log row of a linked platform account shows as, while shown
    'archive_opt_outs',                      // 0096: public-archive per-person opt-outs (R1218-1642-1)
    'archive_removal_requests',              // 0102: public-archive message removal requests
    'channel_send_receipts',                 // 0133: private send acknowledgement keys
    'archive_self_removals',                 // 0115: lines a proven name took out by itself (undo for a day)
    'archive_room_offs', 'relay_room_claims',   // 0172: a channel proven by its owner, and the times it was out of the public log
    'archive_name_offs',                     // 0121: times a proven name switched the log off for its new lines
    'relay_name_claims',                     // 0114: relayed-name claims (one-time code hashes only)
    'archive_blackouts',                     // 0113: words the public log covers
    'room_memory',                           // 0071: what a room keeps between summaries
    'room_message_attachments',              // 0081: the files a room message carries (Media's composer attachments)
    'global_message_attachments',            // 0092: the verified files carried by a Global message
    'broadcast_card_projections', 'broadcast_card_receipts',   // 0093: broadcast cards and event receipts
    'room_audience_opens',                   // 0090: who opened a room each day (signed-in subject key or anonymous day hash)
    'dm_message_attachments',                // 0083: the files a direct message carries (any kind Media keeps)
    'dm_message_reads',                      // 0109: which DM messages each reader has read (exact unread, Chat#984)
    'chat_activity_notifications',            // 0082: the activity rows Chat told the Network about
    'tts_provider_usage',                     // 0089: paid voices' characters per provider and month (the Google cap)
    'chat_speech_allowance',                  // 0154: when a person's spent AI allowance lets paid voices speak again
    'chat_ai_user_checks',                    // 0155: where the profile job last found nothing of a chatter's it may use
    'views_ownership_outbox',                 // 0164: view refs whose owner Media must be told again until it accepts
    'views_ownership_clock',                  // 0164: the version each ownership send carries (Media keeps the newest)
    'youtube_videos', 'youtube_api_units',    // 0161: a YouTube video's card numbers (30 days at most) and the day's units
    'media_attachment_deletes',               // 0165: deleted messages' files Media has not confirmed gone yet
    'chat_help_notices',                      // 0168: a room's help notices for its owner and moderators (a week)
];
const INDEXES = [
    'idx_chat_ts_deleted', 'idx_chat_page_live', 'idx_chat_channel_user_ts', 'idx_chat_stream_ts', 'idx_emotes_channel_code', 'idx_chat_tl_dedup',
    'idx_calls_open', 'idx_ctx_users_subject', 'idx_ctx_users_username', 'idx_audio_requests_room_state', 'idx_events_outbox_unsent', 'service_outbox_due', 'service_outbox_sent',
    'idx_room_messages_room', 'idx_room_members_user', 'idx_network_blocks_blocked', 'idx_mod_actions_created',
    'idx_dm_contacts_user', 'idx_rooms_forum_space',
    'chat_app_link_tokens_by_person', 'chat_app_link_tokens_expiry', 'chat_app_callbacks_by_chat', 'chat_app_callbacks_expiry',
    'idx_chat_messages_archive_tsv', 'idx_room_messages_archive_tsv',   // 0097/0098: archive full-text search
    'idx_relay_log_person', 'idx_relay_log_channel', 'idx_relay_log_sent', 'idx_relay_log_tsv',   // 0099: the relay log
    'idx_archive_removal_ref', 'idx_archive_removal_status',   // 0102: archive removal requests
    'idx_archive_removal_open_ref', 'idx_archive_removal_ref_reason',   // 0131: one open request per message, each reason once
    'channel_send_receipts_message',   // 0133: private send acknowledgement keys
    'idx_chat_tl_global_source', 'idx_chat_messages_reply_to', 'idx_chat_messages_global_vod_notices',
    'idx_link_previews_message', 'idx_link_previews_url', 'idx_youtube_videos_fetched',
    'global_message_attachments_id', 'global_message_attachments_message',
    'idx_dm_message_reads_message', 'idx_dm_messages_conv_id',   // 0109: DM read rows
    'views_ownership_outbox_ref',   // 0164: the ownership outbox by ref
    'idx_relay_room_claims_waiting', 'idx_relay_room_claims_room', 'idx_relay_room_claims_code', 'idx_archive_room_offs_room', 'idx_archive_room_offs_open',   // 0172
    'idx_chat_messages_deleted_unforgotten', 'idx_room_messages_deleted_unforgotten',   // 0169/0170: deleted lines the AI summaries still owe a forget
    'idx_relay_log_channel_id',   // 0174: a channel taken out of the log, forgotten by the AI a batch of its lines at a time
];
const MIRRORED = ['chat_messages', 'dm_conversations', 'dm_participants', 'dm_messages', 'dm_blocks', 'tts_voice_overrides',
    'channel_sounds', 'relay_users', 'hidden_relay_users', 'pending_ip_messages', 'stream_first_chats', 'moderation_actions'];

t('migrate', async () => {
    const tst = await createTestDb({ migrations: MIGRATIONS, service: 'chat' });
    db = tst.db; close = tst.close;
    // createTestDb migrates the production way, so a contract migration (ADR-028) stays held for its
    // N-1 window. This test wants the final schema: apply it now, windowDays 0, on the owner under
    // store 'pg' (the handle createTestDb returns is DML only) or on the handle itself on PGlite.
    const owner = tst.directUrl ? createDb({ url: tst.directUrl, service: 'chat-test-migrate', max: 1, log: quiet }) : db;
    try { await owner.migrate({ dir: MIGRATIONS, windowDays: 0, log: quiet }); }
    finally { if (owner !== db) await owner.close(); }
    assert.ok(db, 'a database handle');
});

t('every migration has its own number (two with one number stop the boot)', async () => {
    const numbers = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).map((f) => f.slice(0, f.indexOf('_')));
    const twice = numbers.filter((n, i) => numbers.indexOf(n) !== i);
    assert.deepStrictEqual(twice, [], `migration numbers used twice: ${twice.join(', ')}`);
});

// A database that already ran main's migrations (through 0133, the channel send receipts) must take the Global timeline's
// after them: the runner refuses a file numbered below an applied one, so they cannot keep 0104-0108, 0114-0118,
// 0117-0121, 0119-0123, 0122-0126, 0125-0129 or 0133-0137. The earlier database holds only the files numbered below the
// first timeline migration: a migration anyone numbers after these is new to it too, and does not make this test fail.
t('a database migrated without the Global timeline takes its migrations afterwards', async () => {
    const TIMELINE = /_(global_insight_sources|global_timeline_[a-z_]+)\.sql$/;
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const timeline = files.filter((f) => TIMELINE.test(f));
    assert.strictEqual(timeline.length, 5, 'the five Global timeline migrations');
    const first = Math.min(...timeline.map(num));
    const earlier = files.filter((f) => num(f) < first);
    const last = Math.max(...earlier.map(num));
    assert.ok(last >= 133, `main's migrations through 0133 come before the timeline's (the last one below ${first} is ${last})`);
    const before = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-chat-n1-migrations-'));
    for (const f of earlier) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const tst = await createTestDb({ migrations: before, service: 'chat' });
    try {
        const owner = tst.directUrl ? createDb({ url: tst.directUrl, service: 'chat-test-migrate', max: 1, log: quiet }) : tst.db;
        try {
            await owner.migrate({ dir: before, windowDays: 0, log: quiet });
            const r = await owner.migrate({ dir: MIGRATIONS, windowDays: 0, log: quiet });
            const ids = r.applied.map((a) => a.id);
            const want = timeline.map((f) => f.slice(0, f.indexOf('_')));
            assert.deepStrictEqual(ids.filter((id) => want.includes(id)), want, 'every timeline migration applies, in order');
            assert.ok(ids.every((id) => Number(id) > last), `only migrations after ${last} are new: ${ids.join(', ')}`);
        } finally { if (owner !== tst.db) await owner.close(); }
    } finally {
        await tst.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
});

// The broadcast chain migrations were first written as 0131-0134, then 0133-0135 and 0134-0136, each time beside numbers
// main took (0131 archive removal reopen, 0132 model refusals, 0133 channel send receipts, 0134-0138 the Global
// timeline): the runner throws on a duplicate and refuses a file numbered below an applied one, so Chat never boots. A
// database that already ran main's migrations takes them afterwards. The earlier database holds only the files numbered
// below the first chain migration: a migration anyone numbers after these is new to it too, and does not make this fail.
t('a database migrated without the broadcast chain takes its migrations afterwards', async () => {
    const CHAIN = /_(ctx_streams_broadcast_id|chat_timeline_broadcast_idx|ctx_streams_broadcast_idx)\.sql$/;
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const chain = files.filter((f) => CHAIN.test(f));
    assert.strictEqual(chain.length, 3, 'the broadcast_id columns and their two indexes');
    const first = Math.min(...chain.map(num));
    const earlier = files.filter((f) => num(f) < first);
    const last = Math.max(...earlier.map(num));
    assert.ok(last >= 138, `main's migrations through 0138 come before the chain's (the last one below ${first} is ${last})`);
    const before = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-chat-n1-chain-'));
    for (const f of earlier) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const tst = await createTestDb({ migrations: before, service: 'chat' });
    try {
        const owner = tst.directUrl ? createDb({ url: tst.directUrl, service: 'chat-test-migrate', max: 1, log: quiet }) : tst.db;
        try {
            await owner.migrate({ dir: before, windowDays: 0, log: quiet });
            const r = await owner.migrate({ dir: MIGRATIONS, windowDays: 0, log: quiet });
            const ids = r.applied.map((x) => x.id);
            const want = chain.map((f) => f.slice(0, f.indexOf('_')));
            assert.deepStrictEqual(ids.filter((id) => want.includes(id)), want, 'every chain migration applies, in order');
            assert.ok(ids.every((id) => Number(id) > last), `only migrations after ${last} are new: ${ids.join(', ')}`);
            for (const table of ['ctx_streams', 'chat_timeline_events']) {
                const col = await owner.prepare(`SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = ? AND column_name = 'broadcast_id'`).get(table);
                assert.ok(col && col.ok, `${table}.broadcast_id exists`);
            }
            const idx = (await owner.prepare(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname IN ('idx_chat_tl_broadcast', 'idx_ctx_streams_broadcast')`).all()).map((x) => x.indexname).sort();
            assert.deepStrictEqual(idx, ['idx_chat_tl_broadcast', 'idx_ctx_streams_broadcast']);
        } finally { if (owner !== tst.db) await owner.close(); }
    } finally {
        await tst.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
});

// The view ownership outbox was first written as 0156, below 0158 (the archive's global order index) that main had
// already applied: the runner refuses a file numbered below an applied one, so an upgraded Chat never booted, and a fresh
// database (CI) could not see it. A database that already ran main's migrations through 0158 takes it afterwards. The
// earlier database holds only the files numbered below it: a migration anyone numbers after it is new to it too.
t('a database migrated through 0158 takes the view ownership outbox afterwards', async () => {
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const mine = files.filter((f) => /_views_ownership_outbox\.sql$/.test(f));
    assert.strictEqual(mine.length, 1, 'one view ownership outbox migration');
    const earlier = files.filter((f) => num(f) < num(mine[0]));
    const last = Math.max(...earlier.map(num));
    assert.ok(last >= 158, `main's migrations through 0158 come before the outbox's (the last one below ${mine[0]} is ${last})`);
    const before = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-chat-n1-views-'));
    for (const f of earlier) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const tst = await createTestDb({ migrations: before, service: 'chat' });
    try {
        const owner = tst.directUrl ? createDb({ url: tst.directUrl, service: 'chat-test-migrate', max: 1, log: quiet }) : tst.db;
        try {
            await owner.migrate({ dir: before, windowDays: 0, log: quiet });
            const r = await owner.migrate({ dir: MIGRATIONS, windowDays: 0, log: quiet });
            const ids = r.applied.map((x) => x.id);
            assert.ok(ids.includes(mine[0].slice(0, mine[0].indexOf('_'))), `the outbox migration applies: ${ids.join(', ')}`);
            assert.ok(ids.every((id) => Number(id) > last), `only migrations after ${last} are new: ${ids.join(', ')}`);
            for (const name of ['views_ownership_outbox', 'views_ownership_clock']) {
                assert.ok((await owner.prepare(`SELECT to_regclass('${name}') AS t`).get()).t, `${name} exists`);
            }
        } finally { if (owner !== tst.db) await owner.close(); }
    } finally {
        await tst.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
});

// The deleted messages' files queue was first written as 0157, below main's 0158 (the Global archive order index), then
// as 0159, which main gave to speech pauses before main reached 0164 (the view ownership outbox): the runner refuses a file
// numbered below an applied one, so a database that already ran main's migrations would stop Chat's boot. The
// earlier database holds only the files numbered below the queue's migration: a migration anyone numbers after it is new
// to it too, and does not make this fail.
t('a database migrated without the deleted files queue takes its migration afterwards', async () => {
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const queue = files.filter((f) => /_media_attachment_deletes\.sql$/.test(f));
    assert.strictEqual(queue.length, 1, 'one media_attachment_deletes migration');
    const earlier = files.filter((f) => num(f) < num(queue[0]));
    const last = Math.max(...earlier.map(num));
    assert.ok(last >= 164, `main's migrations through 0164 come before the queue's (the last one below ${queue[0]} is ${last})`);
    const before = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-chat-n1-deletes-'));
    for (const f of earlier) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const tst = await createTestDb({ migrations: before, service: 'chat' });
    try {
        const owner = tst.directUrl ? createDb({ url: tst.directUrl, service: 'chat-test-migrate', max: 1, log: quiet }) : tst.db;
        try {
            await owner.migrate({ dir: before, windowDays: 0, log: quiet });
            const r = await owner.migrate({ dir: MIGRATIONS, windowDays: 0, log: quiet });
            const ids = r.applied.map((x) => x.id);
            assert.ok(ids.includes(queue[0].slice(0, queue[0].indexOf('_'))), `the queue's migration applies: ${ids.join(', ')}`);
            assert.ok(ids.every((id) => Number(id) > last), `only migrations after ${last} are new: ${ids.join(', ')}`);
            assert.ok((await owner.prepare("SELECT to_regclass('media_attachment_deletes') AS t").get()).t, 'media_attachment_deletes exists');
        } finally { if (owner !== tst.db) await owner.close(); }
    } finally {
        await tst.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
});

// The relayed name's shared-summary mark was first written as 0171, below main's 0172-0174 (a channel taken out of the
// log): the runner refuses a file numbered below an applied one, so a database that already ran main's migrations would
// stop Chat's boot. The earlier database holds only the files numbered below it: a migration anyone numbers after it is
// new to it too, and does not make this fail.
t('a database migrated through 0174 takes the relayed names\' shared-summary mark afterwards', async () => {
    const num = (f) => Number(f.slice(0, f.indexOf('_')));
    const files = fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort();
    const mark = files.filter((f) => /_relay_name_shared_forgotten\.sql$/.test(f));
    assert.strictEqual(mark.length, 1, 'one relay_name_shared_forgotten migration');
    const earlier = files.filter((f) => num(f) < num(mark[0]));
    const last = Math.max(...earlier.map(num));
    assert.ok(last >= 174, `main's migrations through 0174 come before the mark's (the last one below ${mark[0]} is ${last})`);
    const before = fs.mkdtempSync(path.join(require('os').tmpdir(), 'ov-chat-n1-relay-mark-'));
    for (const f of earlier) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(before, f));
    const tst = await createTestDb({ migrations: before, service: 'chat' });
    try {
        const owner = tst.directUrl ? createDb({ url: tst.directUrl, service: 'chat-test-migrate', max: 1, log: quiet }) : tst.db;
        try {
            await owner.migrate({ dir: before, windowDays: 0, log: quiet });
            const r = await owner.migrate({ dir: MIGRATIONS, windowDays: 0, log: quiet });
            const ids = r.applied.map((x) => x.id);
            assert.ok(ids.includes(mark[0].slice(0, mark[0].indexOf('_'))), `the mark's migration applies: ${ids.join(', ')}`);
            assert.ok(ids.every((id) => Number(id) > last), `only migrations after ${last} are new: ${ids.join(', ')}`);
            const col = await owner.prepare(`SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'relay_name_claims' AND column_name = 'shared_forgotten_since'`).get();
            assert.ok(col && col.ok, 'relay_name_claims.shared_forgotten_since exists');
        } finally { if (owner !== tst.db) await owner.close(); }
    } finally {
        await tst.close();
        fs.rmSync(before, { recursive: true, force: true });
    }
});

t('every table exists', async () => {
    const rows = await all(`SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema() AND table_type = 'BASE TABLE'`);
    const have = new Set(rows.map((r) => r.table_name));
    for (const name of TABLES) assert.ok(have.has(name), `table ${name} exists`);
    assert.strictEqual(have.size, TABLES.length + 1, 'exactly the Chat tables plus ov_migrations');
});

// 0005 (contract) drops the retired Live chat bridge: the tables exist on an N-1 database, but
// this release migrates them away (ADR-028).
t('the retired bridge tables are gone', async () => {
    for (const name of ['bridge_applied', 'bridge_refs']) {
        assert.strictEqual((await get(`SELECT to_regclass('${name}') AS t`)).t, null, `${name} is dropped`);
    }
});

t('every index exists', async () => {
    const rows = await all(`SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()`);
    const have = new Set(rows.map((r) => r.indexname));
    for (const name of INDEXES) assert.ok(have.has(name), `index ${name} exists`);
});

t('SDK migration copies pending legacy envelopes and preserves UTC milliseconds', async () => {
    const env = { event_id: 'evt_01J9AAAAAAAAAAAAAAAAAAAAAA', event_type: 'chat.message.created',
        source: 'chat', timestamp: '2026-09-29T10:00:00.123Z' };
    await db.query(`INSERT INTO events_outbox (event_id, event_type, event, created_at, attempts)
        VALUES ($1, $2, $3, $4, $5)`, [env.event_id, env.event_type, JSON.stringify(env), env.timestamp, 2]);
    await db.query(`INSERT INTO events_outbox (event_id, event_type, event, created_at)
        VALUES ($1, $2, $3, $4)`, ['evt_01J9BBBBBBBBBBBBBBBBBBBBBB', env.event_type,
        JSON.stringify({ ...env, event_id: 'evt_01J9BBBBBBBBBBBBBBBBBBBBBB' }), 'bad-date']);
    await db.query(`INSERT INTO events_outbox (event_id, event_type, event, created_at, sent_at)
        VALUES ($1, $2, $3, $4, $5)`, ['evt_01J9CCCCCCCCCCCCCCCCCCCCCC', env.event_type,
        JSON.stringify({ ...env, event_id: 'evt_01J9CCCCCCCCCCCCCCCCCCCCCC' }), env.timestamp, env.timestamp]);
    // The test database already ran the migration as the owner; re-run its copy step, the only DML in it (the CI
    // containers give the runtime role no CREATE on the schema).
    const full = fs.readFileSync(path.join(MIGRATIONS, '0008_sdk_outbox.sql'), 'utf8');
    const sql = full.slice(full.indexOf('INSERT INTO service_outbox'));
    assert.match(sql, /^INSERT INTO service_outbox[\s\S]*ON CONFLICT \(event_id\) DO NOTHING;/);
    await db.query(sql);
    await db.query(sql);
    const copied = await db.maybe('SELECT envelope, created_at, attempts FROM service_outbox WHERE event_id = $1', [env.event_id]);
    assert.deepStrictEqual(copied.envelope, env);
    assert.strictEqual(Number(copied.created_at), Date.parse(env.timestamp));
    assert.strictEqual(copied.attempts, 2);
    assert.strictEqual(Number(await db.value('SELECT created_at FROM service_outbox WHERE event_id = $1', ['evt_01J9BBBBBBBBBBBBBBBBBBBBBB'])), 0);
    assert.strictEqual(await db.maybe('SELECT id FROM service_outbox WHERE event_id = $1', ['evt_01J9CCCCCCCCCCCCCCCCCCCCCC']), null);
});

t('the SQLite-compat functions exist', async () => {
    const r = await get(`SELECT ov_now() AS now, datetime('2026-09-29 10:00:00', '+1 hour') AS later, json_valid('{}') AS j`);
    assert.match(r.now, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'ov_now is SQLite-format text');
    assert.strictEqual(r.later, '2026-09-29 11:00:00');
    assert.strictEqual(r.j, true);
});

t('relay_users has a real identity id', async () => {
    const r = await get(`SELECT is_identity FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'relay_users' AND column_name = 'id'`);
    assert.strictEqual(r.is_identity, 'YES', 'id is an identity column');
});

t('the retired Live mirror is gone (0006 dropped its triggers, 0009 its table)', async () => {
    const triggers = await all("SELECT tgname FROM pg_trigger WHERE NOT tgisinternal AND tgname LIKE 'mirror\\_%'");
    assert.deepStrictEqual(triggers, [], 'no mirror_* capture trigger remains');
    assert.strictEqual((await get("SELECT to_regclass('live_mirror_outbox') AS t")).t, null, 'live_mirror_outbox is dropped');
    await db.prepare('INSERT INTO chat_messages (message) VALUES (?)').run('hello');
    assert.ok((await get("SELECT COUNT(*) AS n FROM chat_messages WHERE message = 'hello'")).n >= 1, 'a Chat write still lands');
});

t('cleanup', async () => { await close(); });

t.run();
