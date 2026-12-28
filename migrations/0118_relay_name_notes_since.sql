-- phase: expand
-- When a proven relay name's AI notes last came back from off (server/ai/relay-notes.js), in ov_now() text plus microseconds.
-- The AI reads only the name's lines after it, so nothing said while the notes were off is made into notes, and a write the AI
-- began before the off is deleted when it lands. NULL (every claim made before this column, and every name never turned off)
-- reads all lines, as before.
ALTER TABLE relay_name_claims ADD COLUMN IF NOT EXISTS notes_since text COLLATE "C";
