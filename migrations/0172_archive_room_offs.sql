-- phase: expand
-- "Your channel" on /logs/mine (server/archive/room-claims.js, mine.js): the owner of a channel on an outside platform
-- takes the whole channel out of the public log. They get a room code (ov-room-7K2Q, 30 minutes, only its hash kept) for
-- their own name there and type it in their own channel; it counts only when the line comes from that exact name and the
-- platform says the sender owns the channel it was typed in (owns_channel on the relay log line or the bridge's chat copy).
-- One row per code. The copies of the one line arrive in any order: log_channel/log_stream are where the relay log copy
-- says it was typed, owns_stream the stream of a chat copy that carried owns_channel. channel is the proven room; a later
-- proof of the same room sets replaced_at on the earlier one. An old process never reads this table.
CREATE TABLE IF NOT EXISTS relay_room_claims (
    id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    subject_id   text COLLATE "C" NOT NULL,        -- the owner: a Network subject, or key:<sha256> of the browser's key
    platform     text COLLATE "C" NOT NULL,        -- rs | kick | twitch (the archive's platform words)
    name_key     text COLLATE "C" NOT NULL,        -- the name the code was made for, folded as relay_name_claims.name_key
    code_hash    text COLLATE "C" NOT NULL,        -- sha256 hex of the code
    created_at   text COLLATE "C" NOT NULL,
    expires_at   text COLLATE "C" NOT NULL,
    log_channel  text COLLATE "C",
    log_stream   bigint,
    owns_stream  bigint,
    elsewhere_at text COLLATE "C",                 -- the code came from the name, in a room the platform did not say is theirs
    channel      text COLLATE "C",                 -- relay_log.external_channel of the proven room
    channel_name text COLLATE "C",
    proven_at    text COLLATE "C",
    replaced_at  text COLLATE "C"
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_room_claims_waiting ON relay_room_claims (subject_id, platform, name_key) WHERE proven_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_relay_room_claims_room ON relay_room_claims (platform, channel) WHERE proven_at IS NOT NULL AND replaced_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_relay_room_claims_code ON relay_room_claims (platform, name_key, code_hash);
-- One row per time a channel was out of the public log: from off_at until on_at (NULL while it is out). While a row is
-- open every line of the channel is out; a line said or logged inside a closed row stays out (chat-eligibility.js roomOn).
CREATE TABLE IF NOT EXISTS archive_room_offs (
    id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    claim_id  bigint NOT NULL,                  -- relay_room_claims.id of the proof that switched it
    platform  text COLLATE "C" NOT NULL,
    channel   text COLLATE "C" NOT NULL,        -- relay_log.external_channel
    off_at    text COLLATE "C" NOT NULL,        -- ISO instant
    on_at     text COLLATE "C"
);
CREATE INDEX IF NOT EXISTS idx_archive_room_offs_room ON archive_room_offs (platform, channel);
CREATE UNIQUE INDEX IF NOT EXISTS idx_archive_room_offs_open ON archive_room_offs (platform, channel) WHERE on_at IS NULL;
