-- phase: expand
-- The same person/hour keeps its row through growth and reconnects. Account erasure already removes subject_id rows.
ALTER TABLE chat_messages ADD COLUMN achievement_group text;
CREATE UNIQUE INDEX chat_messages_achievement_group ON chat_messages(achievement_group) WHERE achievement_group IS NOT NULL;
