-- phase: migrate
-- The 0100 backfill took every chat row with a source platform, and the AI viewers' lines carry source_platform 'ai':
-- they are OpenVibe's own, not messages sent on an outside platform. The log keeps the four outside platforms only
-- (db.logRelayMessage refuses any other, and the archive reads only these).
DELETE FROM relay_log WHERE platform NOT IN ('rs', 'twitch', 'kick', 'youtube');
