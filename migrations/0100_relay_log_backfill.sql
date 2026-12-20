-- phase: migrate
-- Every relayed stream-chat message already in chat history (since the relays began) becomes a log row, the moderated
-- and hidden ones included (relayed messages in global chat are archived already, from chat_messages): they were sent in public on their platform. The platform channel is unknown for these (the relay knew
-- only the OpenVibe stream), so via_stream_id carries where it showed. Runs once: source_ref is unique.
-- Never copied: rows deleted, self-expiring (auto_delete_at set) or not chat at all
-- (system/donation/command/...): a historical relay copy must not resurrect what the archive's own
-- public predicate (CHAT_PUBLIC in server/archive/archive.js) keeps out. Archive-removed rows are
-- dropped by 0103 (archive_removed_at only arrives in 0102, after this file). Legitimately public
-- external messages (message_type 'chat', live, not removed) are preserved.
INSERT INTO relay_log (platform, username, username_key, message, sent_at, via_stream_id, source_ref)
SELECT lower(btrim(cm.source_platform)),
       btrim(regexp_replace(cm.username, '^\s*\[[A-Za-z]+\]\s*', '')),
       lower(btrim(regexp_replace(cm.username, '^\s*\[[A-Za-z]+\]\s*', ''))),
       cm.message, cm.timestamp, cm.stream_id, 'c' || cm.id
FROM chat_messages cm
WHERE cm.source_platform IS NOT NULL AND btrim(cm.source_platform) <> '' AND COALESCE(cm.is_global, 0) = 0
  AND cm.username IS NOT NULL AND btrim(regexp_replace(cm.username, '^\s*\[[A-Za-z]+\]\s*', '')) <> ''
  AND cm.message IS NOT NULL AND cm.timestamp IS NOT NULL
  AND COALESCE(cm.is_deleted, 0) = 0 AND cm.deleted_at IS NULL
  AND cm.auto_delete_at IS NULL
  AND COALESCE(cm.message_type, 'chat') = 'chat'
ON CONFLICT (source_ref) DO NOTHING;
