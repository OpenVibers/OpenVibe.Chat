-- phase: expand
-- Automod (server/chat/held-lines.js, global-standard.js): why a line is kept from everybody but its writer and who moderates
-- there ('word', 'name', 'sender'), or that it was let through ('ok' everywhere, 'room' in its own room). Empty for every
-- other line. A streamer can turn it off for their room; it is on by itself.
ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS held text COLLATE "C";
ALTER TABLE channel_moderation_settings ADD COLUMN IF NOT EXISTS automod_off bigint NOT NULL DEFAULT 0;
