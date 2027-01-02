-- phase: expand
-- "Hide what messages say" (server/chat/dm-cover.js, Chat settings under Direct messages): while a person is live, or
-- always, their conversation lists carry no last line. One row per person who chose; no row means 'live', the default.
-- Kept in Chat because Network's chat.dm_settings has no field for it. An old process never reads this table.
CREATE TABLE IF NOT EXISTS dm_cover_settings (
    user_id    bigint PRIMARY KEY,                   -- the Chat user id (dm_participants.user_id)
    mode       text COLLATE "C" NOT NULL DEFAULT 'live' CHECK (mode IN ('live', 'always', 'never')),
    updated_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
