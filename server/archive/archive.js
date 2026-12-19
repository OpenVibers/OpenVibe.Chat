'use strict';
/**
 * The public chat archive (plan-public-chat-1218, piece 1): the one layer every
 * surface (crawlable pages, the public API, the SDK) reads through, with the
 * owner's public rules applied in SQL in this one place:
 *
 *   - public chat only, as it was shown: global chat, public rooms and channels
 *     of public servers. Stream/channel chat stays OUT of every archive read
 *     until Live can confirm a stream is public (a stream or channel id alone
 *     proves nothing about visibility) -- the scope opens here deliberately
 *     closed. Staff 'system' rooms, 'call' rooms and 'agent_stream' rooms are
 *     not archive surfaces. Hidden relay identities (Chat's hidden-relay policy)
 *     never appear in text or counts.
 *   - never DMs or group DMs (their tables are never queried here), private
 *     rooms or servers, whispers, or the support inbox.
 *   - removed stays removed: is_deleted, is_filtered and any auto_delete_at row
 *     never appears; an opted-out person (archive_opt_outs, by subject) loses
 *     every message from reads at once. This layer caches nothing -- callers that
 *     cache past days must purge on delete/opt-out.
 *   - nothing private in the payload, by construction: anon ids are never even
 *     selected, numeric user ids never leave the SQL, and no edit history,
 *     mentions or metadata are read. Authors carry only the public subject (for
 *     accounts), the displayed name, and a relay platform badge.
 *
 * Identity refs (person/channel) accept a Network subject (usr_...), a numeric
 * user id, or a username (case-insensitive), resolved through ctx_users; relay
 * and guest names match the snapshot name chat showed. Deleted accounts (subject
 * known, no ctx row) read as 'deleted account'.
 *
 * Guests read as 'guest' in unfiltered listings: a guest's stored username can be
 * the raw anonymous id, which is not a name. Guests are excluded from person
 * lookup and person filters entirely -- a guest id must neither confirm itself
 * nor group a guest's history.
 *
 * Refs: chat_messages rows are 'c<id>', room_messages rows are 'r<id>'; a bare
 * number is a chat_messages id. Cursors are opaque keyset cursors on
 * (timestamp, ref); after/before are inclusive ISO timestamp bounds.
 */
const { platformOf } = require('../chat/relay-visibility');
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const ROOM_KINDS = "('community', 'party')";

function createChatArchive(db) {
    const clampLimit = (v, dflt = 50, max = 200) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : dflt;
    };
    const clampContext = (v) => {
        const n = Number(v === undefined ? 10 : v);
        return Number.isFinite(n) && n >= 0 ? Math.min(50, Math.floor(n)) : 10;
    };
    const encodeCursor = (row) => Buffer.from(JSON.stringify({ t: row.ts, r: row.ref, n: row.n, s: row.s }), 'utf8').toString('base64url');
    const decodeCursor = (c) => {
        try {
            const o = JSON.parse(Buffer.from(String(c || ''), 'base64url').toString('utf8'));
            return o && typeof o.t === 'string' && typeof o.r === 'string' && Number.isSafeInteger(o.n) && typeof o.s === 'string' ? o : null;
        } catch { return null; }
    };

    async function resolveUser(ref) {
        if (ref == null || ref === '') return null;
        const s = String(ref);
        if (SUBJECT_RE.test(s)) return (await db.get('SELECT id, username, display_name, subject_id FROM ctx_users WHERE subject_id = ?', [s])) || null;
        if (/^\d+$/.test(s)) return (await db.get('SELECT id, username, display_name, subject_id FROM ctx_users WHERE id = ?', [Number(s)])) || null;
        return (await db.get('SELECT id, username, display_name, subject_id FROM ctx_users WHERE lower(username) = lower(?) LIMIT 1', [s])) || null;
    }

    // Person predicates per table (null side = that table can never match). With an
    // explicit relay platform the name resolves as that platform's relay handle
    // FIRST: a native account with the same username is a different person, and a
    // handle collision must never return the wrong account.
    async function personPredicates(person, { platform = null } = {}) {
        if (person == null || person === '') return null;
        const ref = String(person);
        const user = platform ? null : await resolveUser(ref);
        const subject = !platform && SUBJECT_RE.test(ref) ? ref : (!platform && user && user.subject_id) || null;
        const userId = !platform && user ? Number(user.id) : (!platform && /^\d+$/.test(ref) ? Number(ref) : null);
        const nameLower = !subject && userId == null ? ref.toLowerCase() : null;
        const chatParts = [], chatParams = [], roomParts = [], roomParams = [];
        if (subject) { chatParts.push('cm.subject_id = ?'); chatParams.push(subject); roomParts.push('rm.subject_id = ?'); roomParams.push(subject); }
        if (userId != null) { chatParts.push('cm.user_id = ?'); chatParams.push(userId); roomParts.push('rm.user_id = ?'); roomParams.push(userId); }
        if (nameLower) { chatParts.push('(lower(cm.username) = ? AND cm.subject_id IS NULL AND cm.anon_id IS NULL)'); chatParams.push(nameLower); roomParts.push('1 = 0'); }
        return {
            user, subject, userId,
            chatSql: chatParts.length ? `(${chatParts.join(' OR ')})` : null, chatParams,
            roomSql: roomParts.length ? `(${roomParts.join(' OR ')})` : null, roomParams,
        };
    }

    // The hidden-relay clause mirrors server/chat/relay-visibility.js identity and
    // scope rules in SQL: platform aliases (yt, robotstreamer), [tag]/tag: prefixes,
    // site-wide and channel-scoped rules; an unresolvable stream scope fails closed.
    // One whitespace definition for every parser below: JS trim()'s full set (WhiteSpace + Zs +
    // line terminators + BOM), used identically by the platform CASEs, the username parsers and
    // the bracket-tag regex (JS \s is Unicode-wide; PG \s is ASCII-only, so it is spelled out).
    const WS_CHARS = ' \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
    const WS_CLASS = `[${WS_CHARS}]`;
    const CHAT_PUBLIC = `cm.is_deleted = 0 AND COALESCE(cm.is_filtered, 0) = 0 AND cm.auto_delete_at IS NULL AND cm.message_type = 'chat'
        AND NOT EXISTS (SELECT 1 FROM archive_opt_outs o WHERE o.subject_id = COALESCE(cm.subject_id, cu.subject_id))
        AND NOT EXISTS (SELECT 1 FROM hidden_relay_users hr
            WHERE (hr.channel_id IS NULL OR hr.channel_id = COALESCE((SELECT s.channel_id FROM ctx_streams s WHERE s.id = cm.stream_id), (SELECT c.id FROM ctx_channels c WHERE c.user_id = COALESCE((SELECT s.user_id FROM ctx_streams s WHERE s.id = cm.stream_id), cm.channel_user_id))))
              AND CASE lower(btrim(hr.platform, ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279))) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END = COALESCE(CASE lower(btrim(coalesce(cm.source_platform, ''), ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279))) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END, CASE lower(substring(btrim(coalesce(cm.username, ''), ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)) from '^\\[([A-Za-z]+)\\]')) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END, CASE lower(substring(btrim(coalesce(cm.username, ''), ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)) from '^([A-Za-z]+):')) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END)
              AND lower(btrim(hr.external_username, ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279))) = lower(btrim(CASE WHEN CASE lower(substring(btrim(coalesce(cm.username, '')) from '^\\[([A-Za-z]+)\\]')) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END IS NOT NULL THEN substring(btrim(coalesce(cm.username, '')) from '^\\[[A-Za-z]+\\]${WS_CLASS}*(.*)$') WHEN CASE lower(substring(btrim(coalesce(cm.username, '')) from '^([A-Za-z]+):')) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END IS NOT NULL THEN substring(btrim(coalesce(cm.username, '')) from '^[A-Za-z]+:(.*)$') ELSE btrim(coalesce(cm.username, '')) END, ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279))))
        AND (COALESCE(CASE lower(btrim(coalesce(cm.source_platform, ''), ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279))) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END, CASE lower(substring(btrim(coalesce(cm.username, ''), ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)) from '^\\[([A-Za-z]+)\\]')) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END, CASE lower(substring(btrim(coalesce(cm.username, ''), ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279)) from '^([A-Za-z]+):')) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END) IS NULL OR (cm.stream_id IS NULL AND cm.channel_user_id IS NULL) OR COALESCE((SELECT s.channel_id FROM ctx_streams s WHERE s.id = cm.stream_id), (SELECT c.id FROM ctx_channels c WHERE c.user_id = COALESCE((SELECT s.user_id FROM ctx_streams s WHERE s.id = cm.stream_id), cm.channel_user_id))) IS NOT NULL)`;
    // Only global chat is archived today: a stream or channel id does not prove the
    // stream is public, so unverified stream chat stays out of every read (listings,
    // counts, permalinks) until Live can confirm publicity. The channel scope opens
    // in this one place when that confirmation exists.
    const CHAT_SCOPED = '(cm.is_global = 1)';
    // Every btrim below carries that same full set: SQL btrim alone strips only ordinary
    // spaces, so a stored tab/NBSP/thin-space/BOM-wrapped platform must still canonicalize
    // exactly as moderation's fold does — in filters and in the hidden-relay clause alike.
    // Explicit relay-platform filters canonicalize exactly like moderation's
    // platformOf (trim/case-fold, yt->youtube, robotstreamer->rs), on BOTH the
    // stored value and the filter value: a stored alias and a filter alias must
    // meet. An unknown platform matches nothing (1 = 0), never unfiltered rows.
    const PLATFORM_SQL = "CASE lower(btrim(coalesce(cm.source_platform, ''), ' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13) || chr(160) || chr(5760) || chr(8192) || chr(8193) || chr(8194) || chr(8195) || chr(8196) || chr(8197) || chr(8198) || chr(8199) || chr(8200) || chr(8201) || chr(8202) || chr(8232) || chr(8233) || chr(8239) || chr(8287) || chr(12288) || chr(65279))) WHEN 'twitch' THEN 'twitch' WHEN 'kick' THEN 'kick' WHEN 'youtube' THEN 'youtube' WHEN 'yt' THEN 'youtube' WHEN 'rs' THEN 'rs' WHEN 'robotstreamer' THEN 'rs' END";
    const platformFilter = (v, parts, params) => {
        const want = platformOf(v) || null;
        if (want) { parts.push(`${PLATFORM_SQL} = ?`); params.push(want); } else parts.push('1 = 0');
    };
    const ROOM_PUBLIC = `rm.is_deleted = 0 AND r.visibility = 'public' AND r.archived_at IS NULL AND r.kind IN ${ROOM_KINDS}
        AND (r.server_id IS NULL OR s.visibility = 'public')
        AND NOT EXISTS (SELECT 1 FROM archive_opt_outs o WHERE o.subject_id = COALESCE(rm.subject_id, cu.subject_id))`;

    const CHAT_COLS = `SELECT 'c' || cm.id AS ref, cm.id AS numeric_id, 'chat' AS source, cm.timestamp AS ts,
            cm.stream_id AS stream_id, cm.channel_user_id AS channel_user_id, NULL::bigint AS room_id, NULL::bigint AS server_id,
            cm.user_id AS _uid, cm.subject_id AS _subject, cm.username AS _snap_name,
            cu.username AS _ctx_username, cu.display_name AS _ctx_display, cu.subject_id AS _ctx_subject,
            cm.source_platform AS _platform, (cm.anon_id IS NOT NULL) AS _is_anon,
            cm.is_global AS _is_global,
            cm.message AS text, cm.reply_to_id AS reply_to_id, cm.edited_at AS edited_at`;
    const ROOM_COLS = `SELECT 'r' || rm.id AS ref, rm.id AS numeric_id, 'room' AS source, rm.created_at AS ts,
            NULL::bigint AS stream_id, NULL::bigint AS channel_user_id, rm.room_id AS room_id, r.server_id AS server_id,
            rm.user_id AS _uid, rm.subject_id AS _subject, NULL AS _snap_name,
            cu.username AS _ctx_username, cu.display_name AS _ctx_display, cu.subject_id AS _ctx_subject,
            NULL AS _platform, false AS _is_anon, NULL AS _is_global,
            rm.message AS text, NULL::bigint AS reply_to_id, NULL AS edited_at`;

    function authorOf(row) {
        if (row._ctx_username || row._ctx_display) {
            return { kind: 'account', name: row._snap_name || row._ctx_display || row._ctx_username, subjectId: row._subject || row._ctx_subject || null };
        }
        if (row._platform) return { kind: 'relay', name: row._snap_name, platform: row._platform };
        if (row._is_anon || row._uid == null) return { kind: 'anon', name: 'guest' };
        return { kind: 'deleted', name: 'deleted account', subjectId: row._subject || null };
    }
    function shape(row) {
        if (!row) return null;
        return {
            ref: row.ref,
            source: row.source,
            scope: row.source === 'room' ? 'room' : (row._is_global ? 'global' : 'channel'),
            roomId: row.room_id != null ? Number(row.room_id) : null,
            serverId: row.server_id != null ? Number(row.server_id) : null,
            author: authorOf(row),
            text: row.text,
            timestamp: row.ts,
            editedAt: row.edited_at || null,
            replyToRef: row.reply_to_id != null ? `c${row.reply_to_id}` : null,
        };
    }

    // One listing over both tables. Each branch carries the full public rules for
    // its table; scope/person/platform/time/search predicates layer on top.
    async function list(opts = {}, { q = null } = {}) {
        const scope = opts.scope || null;
        const dir = opts.order === 'desc' ? 'DESC' : 'ASC';
        const limit = clampLimit(opts.limit);
        const platform = opts.platform ? (platformOf(opts.platform) || String(opts.platform)) : null;
        const personP = opts.person != null && opts.person !== '' ? await personPredicates(opts.person, { platform }) : null;
        // Channel/stream scope: deliberately empty until Live confirms a stream is
        // public (see CHAT_SCOPED) -- a channel id alone proves no visibility.
        const timePred = (expr, params) => {
            const parts = [];
            if (opts.after) { parts.push(`ov_ts(${expr}) >= ov_ts(?)`); params.push(String(opts.after)); }
            if (opts.before) { parts.push(`ov_ts(${expr}) <= ov_ts(?)`); params.push(String(opts.before)); }
            return parts;
        };
        const searchPred = (expr, params) => {
            const t = q == null ? '' : String(q).trim();
            if (!t) return [];
            params.push(t);
            return [`to_tsvector('simple', ${expr}) @@ plainto_tsquery('simple', ?)`];
        };

        const branches = [];
        const wantChat = scope !== 'room';
        const wantRoom = !platform && (!scope || scope === 'room');
        if (wantChat) {
            const params = [];
            const parts = [CHAT_PUBLIC];
            if (scope === 'global') parts.push('cm.is_global = 1');
            else if (scope === 'channel') parts.push('1 = 0');
            else parts.push(CHAT_SCOPED);
            if (personP) { if (personP.chatSql) { parts.push(personP.chatSql); params.push(...personP.chatParams); } else parts.push('1 = 0'); }
            if (platform) platformFilter(platform, parts, params);
            parts.push(...timePred('cm.timestamp', params), ...searchPred('cm.message', params));
            branches.push({ cols: CHAT_COLS, from: 'chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id', parts, params, tsExpr: 'cm.timestamp', idExpr: 'cm.id', srcLit: `'chat'` });
        }
        if (wantRoom) {
            const params = [];
            const parts = [ROOM_PUBLIC];
            if (opts.roomId != null) { parts.push('rm.room_id = ?'); params.push(Number(opts.roomId)); }
            if (opts.roomSlug) { parts.push('r.slug = ?'); params.push(String(opts.roomSlug)); }
            if (opts.serverSlug) { parts.push('s.slug = ?'); params.push(String(opts.serverSlug)); }
            if (personP) { if (personP.roomSql) { parts.push(personP.roomSql); params.push(...personP.roomParams); } else parts.push('1 = 0'); }
            parts.push(...timePred('rm.created_at', params), ...searchPred('rm.message', params));
            branches.push({ cols: ROOM_COLS, from: 'room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id', parts, params, tsExpr: 'rm.created_at', idExpr: 'rm.id', srcLit: `'room'` });
        }
        if (!branches.length) return { messages: [], nextCursor: null };

        const cursor = decodeCursor(opts.cursor);
        const cmp = dir === 'ASC' ? '>' : '<';
        const sqlParts = [];
        const allParams = [];
        for (const b of branches) {
            const parts = [...b.parts];
            const params = [...b.params];
            if (cursor) {
                parts.push(`(ov_ts(${b.tsExpr}) ${cmp} ov_ts(?) OR (ov_ts(${b.tsExpr}) = ov_ts(?) AND (${b.idExpr} ${cmp} ? OR (${b.idExpr} = ? AND ${b.srcLit} ${cmp} ?))))`);
                params.push(cursor.t, cursor.t, cursor.n, cursor.n, cursor.s);
            }
            sqlParts.push(`${b.cols} FROM ${b.from} WHERE ${parts.join(' AND ')}`);
            allParams.push(...params);
        }
        const sql = `SELECT * FROM (${sqlParts.join(' UNION ALL ')}) AS _u ORDER BY ov_ts(_u.ts) ${dir}, _u.numeric_id ${dir}, _u.source ${dir} LIMIT ?`;
        allParams.push(limit + 1);
        const rows = await db.all(sql, allParams);
        const page = rows.slice(0, limit);
        return {
            messages: page.map(shape),
            nextCursor: rows.length > limit && page.length ? encodeCursor({ ts: page[page.length - 1].ts, ref: page[page.length - 1].ref, n: Number(page[page.length - 1].numeric_id), s: page[page.length - 1].source }) : null,
        };
    }

    async function messages(opts = {}) {
        return list(opts, {});
    }

    async function search(opts = {}) {
        const t = opts.q == null ? '' : String(opts.q).trim();
        if (!t) return { messages: [], nextCursor: null };
        return list(opts, { q: t });
    }

    function parseRef(ref) {
        if (typeof ref === 'number' && Number.isSafeInteger(ref)) return { source: 'chat', id: ref };
        const m = /^([cr])(\d+)$/.exec(String(ref || ''));
        if (!m) return null;
        return { source: m[1] === 'r' ? 'room' : 'chat', id: Number(m[2]) };
    }

    async function fetchRaw(source, id) {
        if (source === 'room') {
            return (await db.get(`${ROOM_COLS} FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE rm.id = ? AND ${ROOM_PUBLIC}`, [id])) || null;
        }
        return (await db.get(`${CHAT_COLS} FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE cm.id = ? AND ${CHAT_PUBLIC} AND ${CHAT_SCOPED}`, [id])) || null;
    }

    async function message(ref, { context = 10 } = {}) {
        const parsed = parseRef(ref);
        if (!parsed) return null;
        const target = await fetchRaw(parsed.source, parsed.id);
        if (!target) return null;
        const n = clampContext(context);
        let before = [], after = [];
        if (n > 0) {
            if (parsed.source === 'room') {
                const where = `${ROOM_PUBLIC} AND rm.room_id = ?`;
                before = await db.all(`${ROOM_COLS} FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE ${where} AND (ov_ts(rm.created_at) < ov_ts(?) OR (ov_ts(rm.created_at) = ov_ts(?) AND rm.id < ?)) ORDER BY ov_ts(rm.created_at) DESC, rm.id DESC LIMIT ?`, [target.room_id, target.ts, target.ts, target.numeric_id, n]);
                after = await db.all(`${ROOM_COLS} FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE ${where} AND (ov_ts(rm.created_at) > ov_ts(?) OR (ov_ts(rm.created_at) = ov_ts(?) AND rm.id > ?)) ORDER BY ov_ts(rm.created_at) ASC, rm.id ASC LIMIT ?`, [target.room_id, target.ts, target.ts, target.numeric_id, n]);
            } else {
                // Neighbors stay in the target's PROVEN scope: fetchRaw already
                // required CHAT_SCOPED (global), so a global target's channel/stream
                // ids never widen the context to unverified stream chat.
                const where = `${CHAT_PUBLIC} AND ${CHAT_SCOPED}`;
                before = await db.all(`${CHAT_COLS} FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE ${where} AND (ov_ts(cm.timestamp) < ov_ts(?) OR (ov_ts(cm.timestamp) = ov_ts(?) AND cm.id < ?)) ORDER BY ov_ts(cm.timestamp) DESC, cm.id DESC LIMIT ?`, [target.ts, target.ts, target.numeric_id, n]);
                after = await db.all(`${CHAT_COLS} FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE ${where} AND (ov_ts(cm.timestamp) > ov_ts(?) OR (ov_ts(cm.timestamp) = ov_ts(?) AND cm.id > ?)) ORDER BY ov_ts(cm.timestamp) ASC, cm.id ASC LIMIT ?`, [target.ts, target.ts, target.numeric_id, n]);
            }
        }
        return { message: shape(target), before: before.reverse().map(shape), after: after.map(shape) };
    }

    async function person(name, opts = {}) {
        const platform = opts.platform ? (platformOf(opts.platform) || String(opts.platform)) : null;
        const pred = await personPredicates(name, { platform });
        let chatCount = 0, roomCount = 0, probe = null;
        if (pred && pred.chatSql) {
            const parts = [CHAT_PUBLIC, CHAT_SCOPED, pred.chatSql];
            const params = [...pred.chatParams];
            if (platform) platformFilter(platform, parts, params);
            const where = parts.join(' AND ');
            chatCount = Number((await db.get(`SELECT COUNT(*) AS n FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE ${where}`, params)).n);
            probe = await db.get(`SELECT cm.username AS snap, cm.source_platform AS platform, (cm.anon_id IS NOT NULL) AS is_anon, cm.subject_id AS subject FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE ${where} ORDER BY cm.timestamp ASC LIMIT 1`, params);
        }
        if (!platform && pred && pred.roomSql) {
            roomCount = Number((await db.get(`SELECT COUNT(*) AS n FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE ${ROOM_PUBLIC} AND ${pred.roomSql}`, [...pred.roomParams])).n);
        }
        const total = chatCount + roomCount;
        let kind, displayName;
        const subjectId = (pred && pred.subject) || (probe && probe.subject) || null;
        if (pred && pred.user) { kind = 'account'; displayName = pred.user.display_name || pred.user.username || String(name); }
        else if (platform || (probe && probe.platform)) { kind = 'relay'; displayName = (probe && probe.snap) || String(name); }
        else if (subjectId) { kind = 'deleted'; displayName = 'deleted account'; }
        else if (total > 0) { kind = 'deleted'; displayName = 'deleted account'; }
        else { kind = 'unknown'; displayName = String(name); }
        return {
            ref: String(name),
            kind,
            displayName,
            subjectId: (pred && pred.user && pred.user.subject_id) || subjectId,
            platform: platform || (probe && probe.platform) || null,
            counts: { chat: chatCount, rooms: roomCount, total },
        };
    }

    return { messages, search, message, person };
}

module.exports = { createChatArchive };
