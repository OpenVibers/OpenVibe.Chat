-- phase: expand
-- A proven relay name's AI notes (the relay insight, server/ai/relay-notes.js): public, private (still made, read only by the
-- name's owner) or off (deleted, none made), chosen on /logs/mine. Kept on the proven claim; every claim made before this
-- column stays public, as the notes were.
ALTER TABLE relay_name_claims ADD COLUMN IF NOT EXISTS notes text COLLATE "C" NOT NULL DEFAULT 'public'
    CHECK (notes IN ('public', 'private', 'off'));
