-- phase: expand
-- A sourced Global moment belongs to a single public message, not to a model's
-- title, rounded timestamp or later retry. Keep the oldest event ID for links
-- and cursors already pointing at that message. Other scopes keep their keys.
LOCK TABLE chat_timeline_events IN SHARE ROW EXCLUSIVE MODE;
DELETE FROM chat_timeline_events duplicate
USING (
    SELECT message_id, min(id) AS id FROM chat_timeline_events
    WHERE scope = 'global' AND subject_id = 0 AND message_id IS NOT NULL
    GROUP BY message_id HAVING count(*) > 1
) earlier
WHERE duplicate.scope = 'global' AND duplicate.subject_id = 0
  AND duplicate.message_id = earlier.message_id AND duplicate.id <> earlier.id;

DROP INDEX idx_chat_tl_dedup;
CREATE UNIQUE INDEX idx_chat_tl_dedup ON chat_timeline_events(scope, subject_id, ts, label)
    WHERE scope <> 'global' OR subject_id <> 0 OR message_id IS NULL;
CREATE UNIQUE INDEX idx_chat_tl_global_source ON chat_timeline_events(message_id)
    WHERE scope = 'global' AND subject_id = 0 AND message_id IS NOT NULL;

UPDATE chat_timeline_events e SET ts = cm.timestamp
FROM chat_messages cm
WHERE e.scope = 'global' AND e.subject_id = 0 AND e.message_id = cm.id AND e.ts <> cm.timestamp;
