-- phase: migrate
-- Every relayed stream-chat message already in chat history (since the relays began) becomes a log row, the moderated
-- and hidden ones included (relayed messages in global chat are archived already, from chat_messages): they were sent in public on their platform. The platform channel is unknown for these (the relay knew
-- only the OpenVibe stream), so via_stream_id carries where it showed. Runs once: source_ref is unique.
INSERT INTO relay_log (platform, username, username_key, message, sent_at, via_stream_id, source_ref)
SELECT lower(btrim(cm.source_platform)),
       btrim(regexp_replace(cm.username, '^\s*\[[A-Za-z]+\]\s*', '')),
       lower(btrim(regexp_replace(cm.username, '^\s*\[[A-Za-z]+\]\s*', ''))),
       cm.message, cm.timestamp, cm.stream_id, 'c' || cm.id
FROM chat_messages cm
WHERE cm.source_platform IS NOT NULL AND btrim(cm.source_platform) <> '' AND COALESCE(cm.is_global, 0) = 0
  AND cm.username IS NOT NULL AND btrim(regexp_replace(cm.username, '^\s*\[[A-Za-z]+\]\s*', '')) <> ''
  AND cm.message IS NOT NULL AND cm.timestamp IS NOT NULL
ON CONFLICT (source_ref) DO NOTHING;
