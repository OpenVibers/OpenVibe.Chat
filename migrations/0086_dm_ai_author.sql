-- phase: expand
-- Vibe answers in a direct conversation when someone there asks it (@vibe, 2026-11-29; the owner: "it said I could use
-- @vibe from anywhere … but it don't work like that"). Its answer is a dm_messages row whose ai_name names it ('Vibe');
-- sender_id stays the participant who asked (the row needs one, and only a participant can ask). NULL: a person's message.
ALTER TABLE dm_messages ADD COLUMN ai_name text COLLATE "C";
