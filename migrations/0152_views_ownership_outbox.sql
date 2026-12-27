-- phase: expand
-- Media's trusted owner of a chat view ref (server, channel, room) must follow what Chat holds. A change that can end
-- or move it (a server or room withdrawn, archived, erased) writes its row here in the same transaction, and
-- server/web/server-views.js sends the ref's current owner to Media at once and again, from a timer and at startup,
-- until Media accepts it; only then is the row deleted. A ref names a public item (a server slug, a room id,
-- "<slug>/<channel>"), never a person.
-- hold_until (epoch ms): a send that got no answer (timed out, reply lost) may still be applied by Media after a later
-- change was acknowledged, so its refs come back as a held row: sent again with every pass, and deleted only by an
-- acknowledged send that started after the hold ran out.
CREATE TABLE views_ownership_outbox (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text COLLATE "C" NOT NULL,
    ref_id text COLLATE "C" NOT NULL,
    queued_at text COLLATE "C" NOT NULL DEFAULT ov_now(),
    hold_until bigint
);
CREATE INDEX views_ownership_outbox_ref ON views_ownership_outbox (kind, ref_id);
