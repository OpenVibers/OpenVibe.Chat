-- phase: expand
-- New writes only. Unknown historical text must never be linked by looking up today's owner.
-- NULL = no verified identity references. No message rewrite, trigger or per-mention lookup.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS mentions jsonb;
ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS mentions jsonb;
ALTER TABLE dm_messages ADD COLUMN IF NOT EXISTS mentions jsonb;
