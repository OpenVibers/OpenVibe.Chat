-- phase: expand
-- Public Global messages keep only the authenticated sender’s Media attachments.
CREATE TABLE global_message_attachments (
    message_id bigint NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
    attachment_id text COLLATE "C" NOT NULL,
    position integer NOT NULL DEFAULT 0,
    owner_subject text COLLATE "C" NOT NULL,
    name text COLLATE "C" NOT NULL,
    mime text COLLATE "C" NOT NULL,
    size_bytes bigint NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    kind text COLLATE "C" NOT NULL CHECK (kind IN ('image', 'video', 'audio', 'file')),
    url text COLLATE "C",
    poster text COLLATE "C",
    playback_url text COLLATE "C",
    playback_mime text COLLATE "C",
    playback_ready integer NOT NULL DEFAULT 0,
    duration_s double precision,
    width bigint,
    height bigint,
    created_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    PRIMARY KEY (message_id, attachment_id),
    UNIQUE (attachment_id)
);
CREATE INDEX global_message_attachments_id ON global_message_attachments(attachment_id);
CREATE INDEX global_message_attachments_message ON global_message_attachments(message_id, position);
