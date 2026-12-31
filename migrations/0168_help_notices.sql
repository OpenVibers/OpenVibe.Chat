-- phase: expand
-- The help notices of a room (server/chat/help-notice.js): what the room's owner and moderators read on their dashboard,
-- and who marked one Done and when. A notice goes by itself a week after it was made; an erased writer's notices go at
-- once, and an erased closer's id leaves the rows they closed (server/chat/account-data.js).
CREATE TABLE IF NOT EXISTS chat_help_notices (
    id text COLLATE "C" PRIMARY KEY,
    channel_user_id bigint NOT NULL,
    channel_id bigint,
    stream_id bigint,
    room_name text NOT NULL,
    writer_user_id bigint,
    writer_name text NOT NULL,
    writer_anon boolean NOT NULL DEFAULT false,
    writer_platform text,   -- the platform a relayed line came from (rs, twitch, kick, youtube); null: written here
    line text NOT NULL,
    before_lines jsonb NOT NULL DEFAULT '[]'::jsonb,
    link text NOT NULL,
    more integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL,
    done_at timestamptz,
    done_by bigint
);
CREATE INDEX IF NOT EXISTS chat_help_notices_room ON chat_help_notices (channel_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS chat_help_notices_writer ON chat_help_notices (writer_user_id);
CREATE INDEX IF NOT EXISTS chat_help_notices_age ON chat_help_notices (created_at);
