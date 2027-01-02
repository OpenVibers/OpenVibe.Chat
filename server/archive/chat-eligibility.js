'use strict';

// Both halves of the moderation identity use one fully trimmed stored name.
// Tag fallback is for policy; the explicit filter still selects stored source_platform.
const WS_CHARS = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const wsSql = [...WS_CHARS].map((c) => `chr(${c.codePointAt(0)})`).join(' || ');
const wsClass = `[${WS_CHARS}]`;
const trim = (expr) => `btrim(${expr}, ${wsSql})`;
// A platform word as server/chat/platforms.js reads it: Live's own word (and a hidden name's) may be a platform a newer Live
// sends that is not listed yet (`unknown`); a "[Label] " or "label:" in front of a name counts only as a listed spelling.
const platform = (expr, unknown = false) => require('../chat/platforms').sqlCanon(`lower(${trim(expr)})`, { unknown });

// A relayed name's log switched back on (archive_name_offs.on_at): its chat copies stay out this many minutes longer, since a
// copy carries only its arrival time and Live's retries of a send end within about nine minutes (chat-client RETRY_MS).
const LOG_OFF_SETTLE_MIN = 15;
// "Switch the log off for this name" (/logs/mine, migration 0121): a relayed name's line said while its log was off
// stays out. A log line counts by the time it was sent and the time it was logged, so a late retry stays out too.
// A chat copy carries only the time it reached Chat: a copy of a line said while off can first arrive after the switch
// back on (Live retries a send for about nine minutes), so for a copy the time off ends LOG_OFF_SETTLE_MIN minutes later.
const offDuring = (ts, settle = '') => `(ov_ts(${ts}) >= ov_ts(nf.off_at) AND (nf.on_at IS NULL OR ov_ts(${ts}) < ov_ts(nf.on_at)${settle}))`;

// "Take the whole channel out" (/logs/mine, migration 0172): a relay log line `l` of a channel that is out now, or that was
// said or logged while it was out, is in no public read. The one rule for the log (archive.js LOG_ON), the bridge's chat
// copies of its lines (archiveChatPlace below) and the AI's reads (database.js _CHAT_AI_NOT_FORGOTTEN).
const roomOn = (l) => `NOT EXISTS (SELECT 1 FROM archive_room_offs nf WHERE nf.platform = ${l}.platform AND nf.channel = ${l}.external_channel
    AND (nf.on_at IS NULL OR ${offDuring(`${l}.sent_at`)} OR ${offDuring(`${l}.logged_at`)}))`;
// A chat copy of a relayed line (forget-words COPY_OF_LOG_LINE: same platform, name and text within a day) whose log line is
// of a channel that is out.
const copyOfRoomOut = (alias) => `${alias}.user_id IS NULL AND ${alias}.source_platform IS NOT NULL AND EXISTS (SELECT 1 FROM archive_room_offs ro
    JOIN relay_log l ON l.platform = ro.platform AND l.external_channel = ro.channel
    WHERE ${require('../ai/forget-words').COPY_OF_LOG_LINE.replace(/\bcm\./g, `${alias}.`)} AND NOT ${roomOn('l')})`;

// Your own OpenVibe.Live channel out of the public log (/logs/mine, no code): the same archive_room_offs, with platform
// 'openvibe' and Live's channel id as its channel, so one table holds every channel that is out, one open row per channel
// (its partial unique index), the sitemap revision already counts it and an account's deletion leaves it. A line of a
// channel (not Global) whose stream's channel, or its owner's channel, is out now, or that was said while it was out, is in
// no public read: by id, so a renamed channel stays out. A relayed copy into the channel counts 15 minutes longer after it
// is back in, as a relayed name's copies do (LOG_OFF_SETTLE_MIN). The archive (archiveChatPlace below) and the AI's reads
// (database.js _CHAT_AI_NOT_FORGOTTEN) take it; the live chat and its history never read it.
const OWN_CHANNELS = 'openvibe';
const liveChannelOn = (alias) => `(${alias}.is_global = 1 OR NOT EXISTS (SELECT 1 FROM archive_room_offs nf WHERE nf.platform = '${OWN_CHANNELS}'
    AND (nf.on_at IS NULL OR ${offDuring(`${alias}.timestamp`, ` + CASE WHEN ${alias}.user_id IS NULL AND ${alias}.source_platform IS NOT NULL THEN interval '${LOG_OFF_SETTLE_MIN} minutes' ELSE interval '0 minutes' END`)})
    AND (nf.channel = (SELECT s.channel_id::text FROM ctx_streams s WHERE s.id = ${alias}.stream_id)
        OR nf.channel = (SELECT c.id::text FROM ctx_channels c WHERE c.user_id = COALESCE((SELECT s.user_id FROM ctx_streams s WHERE s.id = ${alias}.stream_id), ${alias}.channel_user_id)))))`;

// The Chat user ids of the broadcasters whose own OpenVibe.Live channel is out now: the AI's notes kept by channel (a
// channel's insight, server/chat/room-insight-routes.js; person notes, server/ai/person-memory.js) read it. By the channel's
// id, so a renamed channel stays out.
const OUT_CHANNEL_USERS = `(SELECT oc.user_id FROM archive_room_offs ocf JOIN ctx_channels oc ON ocf.channel = oc.id::text
    WHERE ocf.platform = '${OWN_CHANNELS}' AND ocf.on_at IS NULL)`;
/** Is the OpenVibe.Live channel of this broadcaster (a Chat user id) out of the public log now? */
async function liveChannelOut(database, channelUserId) {
    const id = Number(channelUserId);
    return Number.isSafeInteger(id) && id > 0 && !!(await database.get(`SELECT 1 AS out WHERE ? IN ${OUT_CHANNEL_USERS}`, [id]));
}

const relaySourcePlatform = (alias) => platform(`coalesce(${alias}.source_platform, '')`, true);

const ctxSubjectOf = (alias) => `(SELECT u.subject_id FROM ctx_users u WHERE u.id = ${alias}.user_id)`;

// A public Global line is one the place rules let in (archiveChatPlace) and that was not taken out (archiveChatKept): not
// deleted, not removed, its person did not leave the log. The archive's removed() asks the place rules unchanged and the kept
// rule negated, so the two halves stay separate here.
function archiveChatKept(alias, contextSubject = ctxSubjectOf(alias)) {
    return `${alias}.is_deleted = 0 AND ${alias}.archive_removed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM archive_opt_outs o WHERE o.subject_id = COALESCE(${alias}.subject_id, ${contextSubject}))`;
}

// The scope defaults to Global chat only: a channel/stream ID does not prove publicity. The public archive passes its own
// scope (server/archive/archive.js CHAT_SCOPED: Global plus the streams Live confirms public); the Global timeline keeps
// the default.
function archiveChatPlace(alias, contextSubject = ctxSubjectOf(alias), scope = `${alias}.is_global = 1`) {
    const sourcePlatform = relaySourcePlatform(alias);
    const relayName = trim(`coalesce(${alias}.username, '')`);
    const bracketPlatform = platform(`substring(${relayName} from '^\\[([A-Za-z]+)\\]')`);
    const colonPlatform = platform(`substring(${relayName} from '^([A-Za-z]+):')`);
    const relayPlatform = `COALESCE(${sourcePlatform}, ${bracketPlatform}, ${colonPlatform})`;
    const relayHandle = `CASE WHEN ${bracketPlatform} IS NOT NULL THEN substring(${relayName} from '^\\[[A-Za-z]+\\]${wsClass}*(.*)$') WHEN ${colonPlatform} IS NOT NULL THEN substring(${relayName} from '^[A-Za-z]+:(.*)$') ELSE ${relayName} END`;
    const relayChannel = `COALESCE((SELECT s.channel_id FROM ctx_streams s WHERE s.id = ${alias}.stream_id), (SELECT c.id FROM ctx_channels c WHERE c.user_id = COALESCE((SELECT s.user_id FROM ctx_streams s WHERE s.id = ${alias}.stream_id), ${alias}.channel_user_id)))`;
    // name_key is folded by JavaScript (nameKeyOf, logRelayMessage); username is COLLATE "C", whose lower() folds ASCII
    // only, so the chat copy's handle is folded with the ICU root collation (as server/chat/internal-reads.js does).
    const relayKey = `lower((${trim(relayHandle)}) COLLATE "und-x-icu")`;
    // A line of the platform whose support was removed is no platform's line here (platforms.js canon() is '' for it), so
    // the hidden-name test below would pass it as OpenVibe's own: it stays out until the mover takes it (frozen-rs.js).
    return `COALESCE(${alias}.is_filtered, 0) = 0 AND ${alias}.auto_delete_at IS NULL AND (${scope})
        AND NOT ${require('../db/frozen-rs').lineSql(alias)}
        AND (${alias}.user_id IS NULL OR COALESCE(${alias}.subject_id, ${contextSubject}) IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM hidden_relay_users hr
            WHERE (hr.channel_id IS NULL OR hr.channel_id = ${relayChannel})
              AND ${platform('hr.platform', true)} = ${relayPlatform}
              AND lower(${trim('hr.external_username')}) = lower(${trim(relayHandle)}))
        AND (${relayPlatform} IS NULL OR (${alias}.stream_id IS NULL AND ${alias}.channel_user_id IS NULL) OR ${relayChannel} IS NOT NULL)
        AND (${alias}.user_id IS NOT NULL OR NOT EXISTS (SELECT 1 FROM archive_name_offs nf
            WHERE nf.platform = ${relayPlatform} AND nf.name_key = ${relayKey} AND ${offDuring(`${alias}.timestamp`, ` + interval '${LOG_OFF_SETTLE_MIN} minutes'`)}))
        AND NOT (${copyOfRoomOut(alias)}) AND ${liveChannelOn(alias)}`;
}

function publicArchiveChat(alias, contextSubject = ctxSubjectOf(alias)) {
    return `${archiveChatKept(alias, contextSubject)} AND ${archiveChatPlace(alias, contextSubject)}`;
}

module.exports = { publicArchiveChat, archiveChatKept, archiveChatPlace, relaySourcePlatform, offDuring, roomOn, copyOfRoomOut, liveChannelOn, liveChannelOut, OUT_CHANNEL_USERS, OWN_CHANNELS, LOG_OFF_SETTLE_MIN };
