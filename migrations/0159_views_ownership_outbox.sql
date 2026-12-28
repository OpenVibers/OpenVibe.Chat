-- phase: expand
-- Media's trusted owner of a chat view ref (server, channel, room) must follow what Chat holds. A change that can end
-- or move it (a server or room withdrawn, archived, erased) writes its row here in the same transaction, and
-- server/web/server-views.js sends the ref's current owner to Media at once and again, from a timer and at startup,
-- until Media accepts it; only then is the row deleted. A ref names a public item (a server slug, a room id,
-- "<slug>/<channel>"), never a person.
-- Numbered after 0158 (main) and the numbers open changes hold (0155-0157): the runner refuses a file numbered below
-- an applied one, so as 0156 a database that already ran 0158 never booted.
CREATE TABLE views_ownership_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text COLLATE "C" NOT NULL,
    ref_id text COLLATE "C" NOT NULL,
    queued_at text COLLATE "C" NOT NULL DEFAULT ov_now()
);
CREATE INDEX views_ownership_outbox_ref ON views_ownership_outbox (kind, ref_id);
-- The version every ownership send carries (one row). A send takes the next one before it reads the owners, so a send
-- that read an owner before a change committed always carries a lower version than the send that read it after; Media
-- applies a ref only over a lower version, so a send it gets late (Chat timed out, the reply was lost) never writes an
-- owner back over a later clear. Microseconds of the database clock, never below the last one plus one: a database
-- restored from an older copy still goes on above what Media holds.
CREATE TABLE views_ownership_clock (
    id smallint PRIMARY KEY CHECK (id = 1),
    version bigint NOT NULL
);
INSERT INTO views_ownership_clock (id, version) VALUES (1, 0);
