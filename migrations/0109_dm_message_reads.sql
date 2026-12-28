-- phase: expand
-- Item 36 (K-D2 cross-site unread), Chat#984: DM unread is exact per reader. It compared
-- dm_messages.created_at > dm_participants.last_read_at, and ov_now() is one-second text, so a reply in
-- the same second as the reader's last read never counted. A read cursor alone cannot fix it: messages
-- commit out of id order, a page acknowledges ids with gaps, and acks arrive in any order. So:
--   - dm_participants.last_read_message_id: the baseline taken here from the old reading (every message up
--     to it was read under last_read_at; the first one still unread under it sits just above). Nothing
--     moves it afterwards.
--   - dm_message_reads: one row per reader and message read above the baseline. Unread for a reader = the
--     others' messages above the baseline without a row. Rows are only added (ON CONFLICT DO NOTHING), so
--     repeats, reverse order and parallel acks give the same set, and nothing read is ever unread again.
--   - Writing last_read_at means "read everything I can see now" (the previous release's mark-read and its
--     send auto-mark write ov_now(); this release's explicit mark-all writes it too): the trigger records a
--     row for every message visible at that moment. A message committed later, even in the same second or
--     with a lower id, has no row and stays unread.
-- The previous release keeps reading last_read_at during a rollback; this release only writes it on an
-- explicit mark-all, and one second back, so it never hides a message that was not read.
ALTER TABLE dm_participants ADD COLUMN IF NOT EXISTS last_read_message_id bigint NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS dm_message_reads (
    participant_id bigint NOT NULL REFERENCES dm_participants(id) ON DELETE CASCADE,
    message_id     bigint NOT NULL REFERENCES dm_messages(id) ON DELETE CASCADE,
    PRIMARY KEY (participant_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_dm_message_reads_message ON dm_message_reads(message_id);
CREATE INDEX IF NOT EXISTS idx_dm_messages_conv_id ON dm_messages(conversation_id, id);

-- Baseline: just below the first message the old reading counts unread, or the newest message when none is.
UPDATE dm_participants p SET last_read_message_id = COALESCE(
    (SELECT MIN(m.id) - 1 FROM dm_messages m WHERE m.conversation_id = p.conversation_id AND m.sender_id <> p.user_id AND m.created_at > p.last_read_at),
    (SELECT MAX(m.id) FROM dm_messages m WHERE m.conversation_id = p.conversation_id),
    0);
-- Above the baseline, what the old reading counted read (at or before last_read_at) keeps a row.
INSERT INTO dm_message_reads (participant_id, message_id)
SELECT p.id, m.id FROM dm_participants p
JOIN dm_messages m ON m.conversation_id = p.conversation_id
WHERE m.id > p.last_read_message_id AND m.sender_id <> p.user_id AND m.created_at <= p.last_read_at
ON CONFLICT DO NOTHING;

CREATE OR REPLACE FUNCTION dm_participants_read_visible() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO dm_message_reads (participant_id, message_id)
    SELECT NEW.id, m.id FROM dm_messages m
    WHERE m.conversation_id = NEW.conversation_id AND m.sender_id <> NEW.user_id AND m.id > NEW.last_read_message_id
    ON CONFLICT DO NOTHING;
    RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS dm_participants_read_visible ON dm_participants;
CREATE TRIGGER dm_participants_read_visible AFTER UPDATE OF last_read_at ON dm_participants
    FOR EACH ROW EXECUTE FUNCTION dm_participants_read_visible();
