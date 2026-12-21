'use strict';

// Both halves of the moderation identity use one fully trimmed stored name.
// Tag fallback is for policy; the explicit filter still selects stored source_platform.
const WS_CHARS = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
const wsSql = [...WS_CHARS].map((c) => `chr(${c.codePointAt(0)})`).join(' || ');
const wsClass = `[${WS_CHARS}]`;
const trim = (expr) => `btrim(${expr}, ${wsSql})`;
const platform = (expr) => `CASE lower(${trim(expr)}) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END`;

const relaySourcePlatform = (alias) => platform(`coalesce(${alias}.source_platform, '')`);

function publicArchiveChat(alias, contextSubject = `(SELECT u.subject_id FROM ctx_users u WHERE u.id = ${alias}.user_id)`) {
    const sourcePlatform = relaySourcePlatform(alias);
    const relayName = trim(`coalesce(${alias}.username, '')`);
    const bracketPlatform = platform(`substring(${relayName} from '^\\[([A-Za-z]+)\\]')`);
    const colonPlatform = platform(`substring(${relayName} from '^([A-Za-z]+):')`);
    const relayPlatform = `COALESCE(${sourcePlatform}, ${bracketPlatform}, ${colonPlatform})`;
    const relayHandle = `CASE WHEN ${bracketPlatform} IS NOT NULL THEN substring(${relayName} from '^\\[[A-Za-z]+\\]${wsClass}*(.*)$') WHEN ${colonPlatform} IS NOT NULL THEN substring(${relayName} from '^[A-Za-z]+:(.*)$') ELSE ${relayName} END`;
    const relayChannel = `COALESCE((SELECT s.channel_id FROM ctx_streams s WHERE s.id = ${alias}.stream_id), (SELECT c.id FROM ctx_channels c WHERE c.user_id = COALESCE((SELECT s.user_id FROM ctx_streams s WHERE s.id = ${alias}.stream_id), ${alias}.channel_user_id)))`;
    return `${alias}.is_deleted = 0 AND ${alias}.archive_removed_at IS NULL AND COALESCE(${alias}.is_filtered, 0) = 0 AND ${alias}.auto_delete_at IS NULL AND ${alias}.is_global = 1
        AND NOT EXISTS (SELECT 1 FROM archive_opt_outs o WHERE o.subject_id = COALESCE(${alias}.subject_id, ${contextSubject}))
        AND (${alias}.user_id IS NULL OR COALESCE(${alias}.subject_id, ${contextSubject}) IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM hidden_relay_users hr
            WHERE (hr.channel_id IS NULL OR hr.channel_id = ${relayChannel})
              AND ${platform('hr.platform')} = ${relayPlatform}
              AND lower(${trim('hr.external_username')}) = lower(${trim(relayHandle)}))
        AND (${relayPlatform} IS NULL OR (${alias}.stream_id IS NULL AND ${alias}.channel_user_id IS NULL) OR ${relayChannel} IS NOT NULL)`;
}

module.exports = { publicArchiveChat, relaySourcePlatform };
