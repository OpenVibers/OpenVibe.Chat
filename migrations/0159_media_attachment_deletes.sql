-- phase: expand
-- The files of a deleted message that Media has not confirmed gone yet (server/media/attachment-deletes.js). A direct
-- message or a room message that is deleted writes its files here in the same transaction; each is asked of Media at
-- once and again until Media answers that it is gone (404 counts), so a Media outage or a lost answer never leaves the
-- file kept for Media's whole kept window behind a message its sender took back.
CREATE TABLE IF NOT EXISTS media_attachment_deletes (
    attachment_id text COLLATE "C" PRIMARY KEY,
    owner_subject text COLLATE "C" NOT NULL,
    tries integer NOT NULL DEFAULT 0,
    next_at timestamptz NOT NULL DEFAULT now(),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS media_attachment_deletes_due ON media_attachment_deletes (next_at);
