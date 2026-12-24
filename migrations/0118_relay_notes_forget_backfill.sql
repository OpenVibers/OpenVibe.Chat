-- phase: migrate
-- Lines taken out of the public log before migration 0117 (a removal request decided since 12-19, or the owner at
-- /logs/mine) left the name's AI notes in place, and those rows have ai_notes_from NULL: the notes job would go on making
-- notes from all of the name's lines. Each such name is forgotten now, as db.forgetRelayNotes does at a removal: its
-- relay notes are deleted and ai_notes_from is this moment. A name with a removed log line and no relay_users row gets
-- one carrying the removal (no messages counted, its join date its first logged line), so the row its next line updates
-- still starts its notes here. A name matches its removed lines as the job reads them: a log line by platform and
-- username_key, a relayed chat line by source platform and its "[Label] name".
INSERT INTO relay_users (platform, username, display_name, first_seen, last_seen, message_count, ai_notes_from, ai_notes_forgets)
SELECT l.platform, l.username_key, l.username_key, MIN(l.sent_at), ov_now(), 0, ov_now(), 0
FROM relay_log l
WHERE l.archive_removed_at IS NOT NULL AND l.platform IN ('rs', 'twitch', 'kick', 'youtube')
  AND NOT EXISTS (SELECT 1 FROM relay_users r WHERE r.username = l.username_key
      AND (CASE r.platform WHEN 'robotstreamer' THEN 'rs' WHEN 'yt' THEN 'youtube' ELSE r.platform END) = l.platform)
GROUP BY l.platform, l.username_key
ON CONFLICT (platform, username) DO NOTHING;

WITH removed AS (
    SELECT r.id FROM relay_users r
    WHERE EXISTS (SELECT 1 FROM relay_log l WHERE l.archive_removed_at IS NOT NULL AND l.username_key = r.username
              AND l.platform = (CASE r.platform WHEN 'robotstreamer' THEN 'rs' WHEN 'yt' THEN 'youtube' ELSE r.platform END))
       OR EXISTS (SELECT 1 FROM chat_messages cm WHERE cm.archive_removed_at IS NOT NULL AND cm.user_id IS NULL
              AND cm.source_platform = r.platform
              AND cm.username ILIKE '%] ' || replace(replace(replace(r.username, '\', '\\'), '%', '\%'), '_', '\_') ESCAPE '\')
), forgot AS (
    UPDATE relay_users r SET ai_notes_from = ov_now(), ai_notes_forgets = r.ai_notes_forgets + 1
    FROM removed WHERE r.id = removed.id
    RETURNING r.id
)
DELETE FROM chat_ai_summaries s USING forgot WHERE s.scope = 'relay' AND s.subject_id = forgot.id;
