-- phase: expand
-- Visibility at send time for the public archive (plan-relay-log-1219 launch blocker 3): a room
-- made public later must not expose its private past, and a room made private later must not hide
-- what was said while public. was_public snapshots the archive's room-visibility rule at INSERT
-- (room public and unarchived, and its server too when it has one) via trigger, so every writer
-- (user posts, AI members, agent streams, imports) is covered without touching call sites.
-- Pre-existing rows keep the default 0: their send-time visibility cannot be proven from today's
-- room state, so they stay out of the archive (the safe direction — over-hiding can be repaired
-- by a later backfill; a leak once indexed cannot). Numbered 0104, not 0103, so it never collides
-- with the relay_name_claims migration on the claims branch either way round.
ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS was_public bigint NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION room_messages_set_was_public() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE pub integer;
BEGIN
    SELECT CASE WHEN r.visibility = 'public' AND r.archived_at IS NULL
                 AND (r.server_id IS NULL OR (s.visibility = 'public' AND s.archived_at IS NULL))
                THEN 1 ELSE 0 END
      INTO pub
      FROM rooms r LEFT JOIN chat_servers s ON s.id = r.server_id
     WHERE r.id = NEW.room_id;
    NEW.was_public := COALESCE(pub, 0);
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS room_messages_was_public ON room_messages;
CREATE TRIGGER room_messages_was_public
    BEFORE INSERT ON room_messages
    FOR EACH ROW EXECUTE FUNCTION room_messages_set_was_public();
