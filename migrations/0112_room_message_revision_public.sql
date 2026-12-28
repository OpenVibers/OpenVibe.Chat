-- phase: expand
-- The original send and the current text revision need independent public provenance.
-- A row written before this migration may already have been edited. Never infer its
-- current revision's provenance from was_public, its edit timestamp or current settings.
ALTER TABLE room_messages ADD COLUMN IF NOT EXISTS archive_revision_public boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION room_messages_set_was_public() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    room_server bigint;
    revision_public boolean;
BEGIN
    IF TG_OP = 'UPDATE' THEN
        NEW.was_public := OLD.was_public;
        IF NEW.room_id IS DISTINCT FROM OLD.room_id THEN
            -- Moving a row cannot transfer provenance from the original audience.
            NEW.was_public := 0;
            NEW.archive_revision_public := false;
            RETURN NEW;
        END IF;
        IF NEW.message IS NOT DISTINCT FROM OLD.message THEN
            -- Saving the same stored text is not a revision, whatever the current audience.
            NEW.archive_revision_public := OLD.archive_revision_public;
            RETURN NEW;
        END IF;
    END IF;

    -- Keep public settings true through commit. The room's normal post path also
    -- updates its count, so take its write lock up front rather than upgrading it.
    SELECT server_id INTO room_server FROM rooms
      WHERE id = NEW.room_id AND visibility = 'public' AND archived_at IS NULL
        AND NOT (COALESCE(workspace, 0) = 1 AND slug = 'staff')
      FOR NO KEY UPDATE;
    revision_public := FOUND;
    IF revision_public AND room_server IS NOT NULL THEN
        PERFORM 1 FROM chat_servers
          WHERE id = room_server AND visibility = 'public' AND archived_at IS NULL
          FOR SHARE;
        revision_public := FOUND;
    END IF;

    IF TG_OP = 'INSERT' THEN
        NEW.was_public := CASE WHEN revision_public THEN 1 ELSE 0 END;
    END IF;
    NEW.archive_revision_public := revision_public;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS room_messages_was_public ON room_messages;
CREATE TRIGGER room_messages_was_public
    BEFORE INSERT OR UPDATE OF message, room_id ON room_messages
    FOR EACH ROW EXECUTE FUNCTION room_messages_set_was_public();
