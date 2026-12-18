-- phase: expand
-- DMs for participants only (views plan step 5): a conversation's numbers are its opens and its seen messages,
-- visible only to the people in it. One counter row per conversation; nothing names or counts a person and nothing
-- is sent to Media or listed in Report. A DM never writes room_audience_opens.
CREATE TABLE IF NOT EXISTS dm_view_counts (
    conversation_id bigint PRIMARY KEY REFERENCES dm_conversations(id) ON DELETE CASCADE,
    opens bigint NOT NULL DEFAULT 0,
    updated_at text COLLATE "C" DEFAULT ov_now()
);
-- A message is seen once a participant other than its sender reads the conversation. The marker keeps no actor.
ALTER TABLE dm_messages ADD COLUMN IF NOT EXISTS seen_at text COLLATE "C";
