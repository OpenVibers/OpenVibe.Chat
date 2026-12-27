-- phase: expand
-- An optional event/card reference on a message. The old writer can omit both columns.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_ref jsonb;
ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS reply_ref jsonb;
