-- phase: expand
-- "Private: only I see them" for a person's AI notes (the day/week/month notes and the rolling profile): the notes are still
-- made, but only the person reads them; every public read (name card, timeline, the people API that Live's search and AI read)
-- answers as if there were none. 0 is public, the default, and every row made before this column stays public.
ALTER TABLE person_chat_memory_settings ADD COLUMN IF NOT EXISTS private_notes bigint NOT NULL DEFAULT 0;
