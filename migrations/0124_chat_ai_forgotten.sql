-- phase: expand
-- A chat line taken out of the public log (or the chat copy of a relayed log line taken out) is forgotten by the AI
-- summaries (server/ai/forget-words.js): ai_forgotten_at, in ov_now() text, keeps the chat-AI job from reading it again.
-- It stays when the line is put back on /logs/mine: its words are already gone from the summaries. NULL (every row made
-- before this column) reads as before; a line already removed from the log is left out by its archive_removed_at.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS ai_forgotten_at text COLLATE "C";
