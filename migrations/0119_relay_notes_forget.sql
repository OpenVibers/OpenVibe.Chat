-- phase: expand
-- A relayed name's AI notes leave with its lines: when lines of the name are taken out of the public log (by the proven
-- owner at /logs/mine, or by a person deciding a removal request), its chat_ai_summaries 'relay' row is deleted and
-- ai_notes_from is set to that moment, so the notes job makes new notes only from lines said after it. NULL, the value of
-- every row made before this column, means no removal yet: the notes are made as before. ai_notes_forgets counts the
-- removals: the job keeps notes only when it is unchanged since the job began reading (two removals can share a second).
ALTER TABLE relay_users ADD COLUMN IF NOT EXISTS ai_notes_from text COLLATE "C";
ALTER TABLE relay_users ADD COLUMN IF NOT EXISTS ai_notes_forgets bigint NOT NULL DEFAULT 0;
