-- phase: migrate
-- RobotStreamer support is removed. Its rows leave the tables Chat serves from and are kept, untouched, in tables of
-- their own in the schema frozen_rs, which nothing reads. This migration only makes those empty tables (column for column
-- as the live ones, without keys, defaults or indexes), so it takes no time at a start. The rows are moved afterwards by
-- server/db/frozen-rs.js, a batch per transaction in the background, and nothing is deleted: a batch inserts what it
-- takes out of the live table, in the same transaction.
CREATE SCHEMA IF NOT EXISTS frozen_rs;
CREATE TABLE IF NOT EXISTS frozen_rs.relay_log (LIKE public.relay_log);
CREATE TABLE IF NOT EXISTS frozen_rs.chat_messages (LIKE public.chat_messages);
CREATE TABLE IF NOT EXISTS frozen_rs.global_message_attachments (LIKE public.global_message_attachments);
CREATE TABLE IF NOT EXISTS frozen_rs.channel_send_receipts (LIKE public.channel_send_receipts);
CREATE TABLE IF NOT EXISTS frozen_rs.link_previews (LIKE public.link_previews);
CREATE TABLE IF NOT EXISTS frozen_rs.chat_timeline_events (LIKE public.chat_timeline_events);
CREATE TABLE IF NOT EXISTS frozen_rs.chat_ai_summaries (LIKE public.chat_ai_summaries);
CREATE TABLE IF NOT EXISTS frozen_rs.chat_help_notices (LIKE public.chat_help_notices);
CREATE TABLE IF NOT EXISTS frozen_rs.stream_first_chats (LIKE public.stream_first_chats);
CREATE TABLE IF NOT EXISTS frozen_rs.relay_users (LIKE public.relay_users);
CREATE TABLE IF NOT EXISTS frozen_rs.hidden_relay_users (LIKE public.hidden_relay_users);
CREATE TABLE IF NOT EXISTS frozen_rs.relay_name_claims (LIKE public.relay_name_claims);
CREATE TABLE IF NOT EXISTS frozen_rs.relay_room_claims (LIKE public.relay_room_claims);
CREATE TABLE IF NOT EXISTS frozen_rs.archive_name_offs (LIKE public.archive_name_offs);
CREATE TABLE IF NOT EXISTS frozen_rs.archive_room_offs (LIKE public.archive_room_offs);
-- The app's runtime role writes here and nothing else: it may insert (the move), never read, change or delete. Every
-- role that may write chat_messages gets it (the host's data role names it per service; tests run as the owner).
REVOKE ALL ON SCHEMA frozen_rs FROM PUBLIC;
DO $$
DECLARE r text;
BEGIN
    FOR r IN SELECT DISTINCT grantee FROM information_schema.role_table_grants
        WHERE table_schema = 'public' AND table_name = 'chat_messages' AND privilege_type = 'INSERT'
          AND grantee NOT IN (current_user, 'PUBLIC')
    LOOP
        EXECUTE format('GRANT USAGE ON SCHEMA frozen_rs TO %I', r);
        EXECUTE format('GRANT INSERT ON ALL TABLES IN SCHEMA frozen_rs TO %I', r);
    END LOOP;
END $$;
