-- phase: expand
-- Ban once (server/chat/ban-once.js, off unless CHAT_OPENRE_LINES): a streamer who switched it on, so a ban, a time-out
-- or a lift in their stream's room also counts on Twitch and Kick. An old process never reads the column. Default: off.
ALTER TABLE one_chat_settings ADD COLUMN IF NOT EXISTS ban_once boolean NOT NULL DEFAULT false;
