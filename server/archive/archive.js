'use strict';

const { archiveChatKept, archiveChatPlace, relaySourcePlatform, offDuring, roomOn, LOG_OFF_SETTLE_MIN } = require('./chat-eligibility');
const { archivePageQuery, archiveDaysQuery, readArchiveNeighbours } = require('./page-query');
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
 *   - removed stays removed: is_deleted, archive_removed_at (archive-only removal approval),
 *     is_filtered and any auto_delete_at row never appears; an opted-out person (archive_opt_outs, by subject) loses
 *     every message at once; a relayed name whose log was switched off (archive_name_offs) loses the lines it said
 *     while it was off. Native account messages with no subject stay out too —
 *     projection present or missing (neither table requires a matching ctx_users row):
 *     relay and guest rows (no user_id) and explicit AI room replies are unaffected.
 *     A deleted account's rows stay in under their stamped subject.
 *     This layer caches nothing -- callers that
 *     cache past days must purge on delete/opt-out.
 *   - nothing private in the payload, by construction: anon ids are never even
 *     selected, numeric user ids never leave the SQL, and no edit history,
 *     mentions or metadata are read. Authors carry only the public subject (for
 *     accounts), the displayed name, and a relay platform badge.
 *
 * Person refs accept a Network subject (usr_...), a case-insensitive username
 * or display name, or a relay name as shown in chat. Digits alone are a name,
 * never a private database user id. Deleted accounts (subject known, no ctx row)
 * read as 'deleted account'.
 *
 * Guests read as 'guest' in unfiltered listings: a guest's stored username can be
 * the raw anonymous id, which is not a name. Guests are excluded from person
 * lookup and person filters entirely -- a guest id must neither confirm itself
 * nor group a guest's history.
 *
 * Relay log (12-19, the owner: every public relay message, "even if the relay user is banned or blocked"):
 * relay_log rows are messages people sent in public on an outside platform (Twitch, Kick,
 * YouTube), logged where they were sent. They are their own source (refs 'l<id>', scope 'relay'), shown by
 * platform and platform channel; hidden or banned on OpenVibe does not remove them. Relay copies in
 * global chat stay in the chat branch as before; the log holds the relayed stream chat the archive never had,
 * so nothing shows twice.
 *
 * Refs: chat_messages rows are 'c<id>', room_messages rows are 'r<id>'; a bare
 * number is a chat_messages id; relay_log rows are 'l<id>'. Cursors are opaque keyset cursors on
 * (timestamp, ref); after/before are inclusive ISO timestamp bounds.
 */
const { platformOf } = require('../chat/relay-visibility');
const { createBlackouts, BAR } = require('./blackouts');
const { listedSql } = require('../live-context');
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const ROOM_KINDS = "('community', 'party')";

const PUBLIC_DAYS_MAX = 10000;
const LIST_PAGE_MAX = 100;
const DAYS_MAX = 1000, DAY_RE = /^\d{4}-\d{2}-\d{2}$/;   // days(): the most days one read answers (about three years)
const PLACES_DAYS = 7, PLACES_MAX = 500;   // places(): the /logs rooms list's window (this week) and the most of each kind
// LOG_OFF_SETTLE_MIN (server/archive/chat-eligibility.js): how long a relayed name's chat copies stay out after its log is back on.

// after/before (chat.archive-request@1): an ISO date or instant, read inclusively. A bare date as the
// upper bound runs to the end of that day, so "from 2026-12-22 to 2026-12-22" is that whole day, not
// its first millisecond. Anything else (a typo, 2026-13-45, "lastweek", an offset like +99:99) is
// undefined: callers refuse it, because ov_ts would read it as NULL and the answer would look like an
// empty archive. What ov_ts reads must pass: years 0001-0099, up to nine fraction digits (Go's
// RFC3339Nano, .NET's "o"), RFC 3339's lower-case t and z, and offsets up to PostgreSQL's +-15:59.
// Only ASCII spaces may stand before the zone: JavaScript's \s also takes a no-break or ideographic space,
// which ov_ts reads as NULL. An absent or empty bound is no bound; a bound of only spaces was supplied and is not
// a time, so it refuses too (it must never widen the read to every date). A date as the upper bound ends at the last
// microsecond of the day: ov_ts keeps microseconds, so a .999 cutoff would drop a message stored at .999500.
const BOUND_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?[ \t\n\v\f\r]*(?:Z|[+-](\d{2})(?::?(\d{2}))?)?)?$/;
function timeBound(value, edge) {
    if (value == null) return null;
    const raw = String(value);
    if (raw === '') return null;
    const s = raw.trim().toUpperCase();
    if (!s) return undefined;
    const m = BOUND_RE.exec(s);
    if (!m) return undefined;
    const [, y, mo, d, hh = '00', mi = '00', ss = '00', oh = '00', om = '00'] = m;
    const day = new Date(0);
    day.setUTCFullYear(Number(y), Number(mo) - 1, Number(d));   // Date.UTC would read years 0-99 as 1900-1999
    if (Number(y) < 1 || day.getUTCFullYear() !== Number(y) || day.getUTCMonth() !== Number(mo) - 1 || day.getUTCDate() !== Number(d)
        || Number(hh) > 23 || Number(mi) > 59 || Number(ss) > 59 || Number(oh) > 15 || Number(om) > 59) return undefined;
    if (m[4] === undefined) return `${s}T${edge === 'before' ? '23:59:59.999999' : '00:00:00.000000'}Z`;
    return s;
}

// A line's page asks for the same context again and again (crawlers, the API): for a minute the ids around a line are
// remembered, and each answer reads those ids again under every public rule, so a line taken out leaves at once.
const CONTEXT_MEMO_MS = 60 * 1000;
const CONTEXT_MEMO_MAX = 5000;

function createChatArchive(db, { pageQuery = archivePageQuery, daysQuery = archiveDaysQuery, readNeighbours = readArchiveNeighbours, contextMemoMs = CONTEXT_MEMO_MS } = {}) {
    const blackouts = createBlackouts({ database: db });   // words covered with a black bar in every answer
    const clampLimit = (v, dflt = 50, max = LIST_PAGE_MAX) => {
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
        // A username wins over a display name only if that account actually has an
        // archived public row. The same scope and visibility predicates as the listing
        // decide the evidence; an excluded stream or a directory-only match is not proof.
        const candidates = await db.all(`SELECT cu.id, cu.username, cu.display_name, cu.subject_id,
                   lower(cu.username) = lower(?) AS username_match
              FROM ctx_users cu
             WHERE cu.subject_id IS NOT NULL AND (lower(cu.username) = lower(?) OR lower(cu.display_name) = lower(?))
               AND (EXISTS (
                   SELECT 1 FROM chat_messages cm
                    WHERE (cm.subject_id = cu.subject_id OR (cm.subject_id IS NULL AND cm.user_id = cu.id))
                      AND ${CHAT_PUBLIC}
               ) OR EXISTS (
                   SELECT 1 FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id
                    WHERE (rm.subject_id = cu.subject_id OR (rm.subject_id IS NULL AND rm.user_id = cu.id))
                      AND ${ROOM_PUBLIC}
               ))
             ORDER BY username_match DESC NULLS LAST, cu.id LIMIT 2`, [s, s, s]);
        const [first, second] = candidates;
        if (!first || (second && Boolean(second.username_match) === Boolean(first.username_match))) return null;
        return first;
    }

    // Person predicates per table (null side = that table can never match). With an
    // explicit relay platform the name resolves as that platform's relay handle
    // FIRST: a native account with the same username is a different person, and a
    // handle collision must never return the wrong account.
    // labels: the same relay name as Live's chat copies store it ("[Kick] name", lower case), matched in chat beside the
    // bare name. Only a caller that has proven the name passes them (server/archive/mine.js); public pages do not.
    async function personPredicates(person, { platform = null, relayOnly = false, labels = null } = {}) {
        if (person == null || person === '') return null;
        const ref = String(person);
        const external = relayOnly || !!platform;
        const user = external ? null : await resolveUser(ref);
        const subject = !external && SUBJECT_RE.test(ref) ? ref : (!external && user && user.subject_id) || null;
        // The resolved account's id still joins legacy rows without a stamped subject;
        // never interpret the public ref itself as a database id.
        const userId = user ? Number(user.id) : null;
        const nameLower = !subject && userId == null ? ref.toLowerCase() : null;
        const chatParts = [], chatParams = [], roomParts = [], roomParams = [], logParts = [], logParams = [];
        if (subject) { chatParts.push('cm.subject_id = ?'); chatParams.push(subject); roomParts.push('rm.subject_id = ?'); roomParams.push(subject); }
        if (userId != null) { chatParts.push('cm.user_id = ?'); chatParams.push(userId); roomParts.push('rm.user_id = ?'); roomParams.push(userId); }
        const chatNames = nameLower ? [nameLower, ...(external && Array.isArray(labels) ? labels.map((l) => String(l).toLowerCase()) : [])] : [];
        if (nameLower) { chatParts.push(`(lower(cm.username) IN (${chatNames.map(() => '?').join(', ')}) AND cm.subject_id IS NULL AND cm.anon_id IS NULL)`); chatParams.push(...chatNames); roomParts.push('1 = 0');
            logParts.push('rl.username_key = ?'); logParams.push(nameLower.replace(/^\s*\[[a-z]+\]\s*/, '').trim()); }
        return {
            user, subject, userId,
            chatSql: chatParts.length ? `(${chatParts.join(' OR ')})` : null, chatParams,
            roomSql: roomParts.length ? `(${roomParts.join(' OR ')})` : null, roomParams,
            logSql: logParts.length ? `(${logParts.join(' OR ')})` : null, logParams,
        };
    }

    const sourcePlatform = relaySourcePlatform('cm');
    // Live confirms which streams are public broadcasts (ctx_streams.archive_public = 1 from Live's
    // chat-context projection): global chat and confirmed stream-channel chat enter the archive,
    // unconfirmed stream rows stay out. A stream or channel id alone still proves no publicity.
    // An unlisted stream (its own row or its slot now, live-context listedSql, migration 0130) stays out
    // too, like everywhere else public: a slot switched to unlisted hides its chat from the next slot
    // sync, before Live's next read of the stream rows withdraws archive_public.
    const STREAM_OWNER = `COALESCE((SELECT s2.user_id FROM ctx_streams s2 WHERE s2.id = cm.stream_id), cm.channel_user_id)`;
    const CHANNEL_HANDLE = `lower(COALESCE((SELECT u2.username FROM ctx_users u2 WHERE u2.id = ${STREAM_OWNER}), ''))`;
    const CHAT_SCOPED = `(cm.is_global = 1 OR (cm.is_global = 0 AND cm.stream_id IS NOT NULL AND EXISTS (SELECT 1 FROM ctx_streams cs LEFT JOIN ctx_managed_streams cms ON cms.id = cs.managed_stream_id
        WHERE cs.id = cm.stream_id AND cs.archive_public = 1 AND ${listedSql('cs', 'cms')})))`;
    // The place and kept halves of a public line (server/archive/chat-eligibility.js); removed() asks them apart. The place
    // half carries CHAT_SCOPED, so every chat read here is held to Global plus Live-confirmed, listed stream chat.
    const CHAT_KEPT = archiveChatKept('cm', 'cu.subject_id');
    const CHAT_PLACE = `${archiveChatPlace('cm', 'cu.subject_id', CHAT_SCOPED)} AND cm.message_type = 'chat'`;
    const CHAT_PUBLIC = `${CHAT_KEPT} AND ${CHAT_PLACE}`;
    // Plain column tests that are part of CHAT_PUBLIC as it stands (archiveChatKept, archiveChatPlace, CHAT_PLACE above).
    const KEPT_COLUMNS = `cm.is_deleted = 0 AND cm.archive_removed_at IS NULL AND cm.auto_delete_at IS NULL AND cm.message_type = 'chat'`;
    const platformFilter = (v, parts, params) => {
        const want = platformOf(v);
        if (want) { parts.push(`${sourcePlatform} = ?`); params.push(want); } else parts.push('1 = 0');
    };
    // Room rules for an anonymous reader (server/rooms): never an assistant (Vibe) room,
    // never the staff room (workspace + slug 'staff' — staff's own, nobody else reads it).
    // postAsAi stores the reserved user id 0 plus ai_member_id, not a person's subject.
    // An original public post may stay archived after the room closes, but only when
    // its current text was also written publicly. Both proofs are set by database
    // triggers; reopening the room does not make private or legacy revisions public.
    const ROOM_KEPT = `rm.is_deleted = 0 AND rm.archive_removed_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM archive_opt_outs o WHERE o.subject_id = COALESCE(rm.subject_id, cu.subject_id))`;
    const ROOM_PLACE = `rm.was_public = 1 AND rm.archive_revision_public AND r.archived_at IS NULL AND r.kind IN ${ROOM_KINDS}
        AND COALESCE(r.assistant, 0) = 0 AND NOT (COALESCE(r.workspace, 0) = 1 AND r.slug = 'staff')
        AND (rm.user_id IS NULL OR (rm.user_id = 0 AND rm.ai_member_id IS NOT NULL) OR COALESCE(rm.subject_id, cu.subject_id) IS NOT NULL)`;
    const ROOM_PUBLIC = `${ROOM_KEPT} AND ${ROOM_PLACE}`;

    const CHAT_COLS = `SELECT 'c' || cm.id AS ref, cm.id AS numeric_id, 'chat' AS source, cm.timestamp AS ts,
            cm.stream_id AS stream_id, cm.channel_user_id AS channel_user_id, NULL::bigint AS room_id, NULL::bigint AS server_id,
            cm.user_id AS _uid, cm.subject_id AS _subject, cm.username AS _snap_name,
            cu.username AS _ctx_username, cu.display_name AS _ctx_display, cu.subject_id AS _ctx_subject,
            cm.source_platform AS _platform, (cm.anon_id IS NOT NULL) AS _is_anon,
            cm.is_global AS _is_global,
            cm.message AS text, cm.reply_to_id AS reply_to_id, cm.edited_at AS edited_at,
            NULL AS _relay_channel, NULL AS _relay_channel_name,
            CASE WHEN cm.is_global = 1 THEN NULL ELSE (SELECT u2.username FROM ctx_users u2 WHERE u2.id = ${STREAM_OWNER}) END AS _channel,
            cu.profile_color AS _ctx_color, CASE WHEN cm.is_global = 1 THEN NULL ELSE (SELECT u2.display_name FROM ctx_users u2 WHERE u2.id = ${STREAM_OWNER}) END AS _channel_display,
            NULL::jsonb AS _paid, NULL AS _linked_subject, NULL AS _linked_name`;
    const ROOM_COLS = `SELECT 'r' || rm.id AS ref, rm.id AS numeric_id, 'room' AS source, rm.created_at AS ts,
            NULL::bigint AS stream_id, NULL::bigint AS channel_user_id, rm.room_id AS room_id, r.server_id AS server_id,
            rm.user_id AS _uid, rm.subject_id AS _subject, NULL AS _snap_name,
            cu.username AS _ctx_username, cu.display_name AS _ctx_display, cu.subject_id AS _ctx_subject,
            NULL AS _platform, false AS _is_anon, NULL AS _is_global,
            rm.message AS text, NULL::bigint AS reply_to_id, rm.edited_at AS edited_at,
            NULL AS _relay_channel, NULL AS _relay_channel_name, NULL AS _channel, cu.profile_color AS _ctx_color, NULL AS _channel_display,
            NULL::jsonb AS _paid, NULL AS _linked_subject, NULL AS _linked_name`;

    const LOG_COLS = `SELECT 'l' || rl.id AS ref, rl.id AS numeric_id, 'log' AS source, rl.sent_at AS ts,
            rl.via_stream_id AS stream_id, NULL::bigint AS channel_user_id, NULL::bigint AS room_id, NULL::bigint AS server_id,
            NULL::bigint AS _uid, NULL AS _subject, rl.username AS _snap_name,
            NULL AS _ctx_username, NULL AS _ctx_display, NULL AS _ctx_subject,
            rl.platform AS _platform, false AS _is_anon, NULL AS _is_global,
            rl.message AS text, NULL::bigint AS reply_to_id, NULL AS edited_at,
            rl.external_channel AS _relay_channel, rl.external_channel_name AS _relay_channel_name, NULL AS _channel, NULL AS _ctx_color, NULL AS _channel_display,
            rl.paid AS _paid, lp.subject_id AS _linked_subject, lp.username AS _linked_name`;
    // The person a linked writer's row shows as (linked-acts.js), only while Network shows the link (the row goes when it
    // does not) and never for somebody who took themselves out of the public log.
    const LOG_FROM = `relay_log rl LEFT JOIN relay_log_people lp ON lp.log_id = rl.id
            AND NOT EXISTS (SELECT 1 FROM archive_opt_outs lo WHERE lo.subject_id = lp.subject_id)`;
    // A relay log row whose name's log was not off when it was sent or logged, of a channel that is not out (roomOn).
    const LOG_ON = `NOT EXISTS (SELECT 1 FROM archive_name_offs nf WHERE nf.platform = rl.platform AND nf.name_key = COALESCE(rl.sender_key, rl.username_key)
            AND (${offDuring('rl.sent_at')} OR ${offDuring('rl.logged_at')})) AND ${roomOn('rl')}`;
    const LOG_KEPT = 'rl.archive_removed_at IS NULL';
    // Every platform's lines (server/chat/platforms.js: each is logged as its one id), never a removed platform's left behind.
    const LOG_PLACE = `rl.platform NOT IN (${require('../db/frozen-rs').NAMES.map((n) => `'${n}'`).join(', ')}) AND ${LOG_ON}`;
    const LOG_PUBLIC = `${LOG_KEPT} AND ${LOG_PLACE}`;

    function authorOf(row) {
        if (row._ctx_username || row._ctx_display) {
            return { kind: 'account', name: row._snap_name || row._ctx_display || row._ctx_username, subjectId: row._subject || row._ctx_subject || null };
        }
        if (row._platform) return { kind: 'relay', name: row._snap_name, platform: row._platform };
        if (row._is_anon || row._uid == null) return { kind: 'anon', name: 'guest' };
        return { kind: 'deleted', name: 'deleted account', subjectId: row._subject || null };
    }
    function shape(row, cover) {
        if (!row) return null;
        const author = authorOf(row);
        const out = {
            ref: row.ref,
            source: row.source,
            scope: row.source === 'room' ? 'room' : row.source === 'log' ? 'relay' : (row._is_global ? 'global' : 'channel'),
            relayChannel: row.source === 'log' ? { platform: row._platform, id: row._relay_channel || null, name: cover(row._relay_channel_name || null) } : null,
            roomId: row.room_id != null ? Number(row.room_id) : null,
            serverId: row.server_id != null ? Number(row.server_id) : null,
            author: { ...author, name: cover(author.name) },
            text: cover(row.text),
            timestamp: row.ts,
            editedAt: row.edited_at || null,
            replyToRef: row.reply_to_id != null ? `c${row.reply_to_id}` : null,
        };
        // A stream's chat line: whose channel it was said in, for the pages' place headings (look.js placeOf). Not enumerable,
        // so the JSON API (chat.archive-message@1) answers exactly as before.
        if (row._channel) {
            Object.defineProperty(out, 'channel', { value: { username: String(row._channel), name: cover(String(row._channel)), shown: cover(String(row._channel_display || row._channel)) } });
        }
        // What the platform said was paid, gifted or a membership's months (relay_log.paid, migration 0185), in the contract's
        // shapes only, for the pages to draw (look.js). Not enumerable: the JSON API answers as before.
        const paid = row._paid ? require('openvibe-shared/ov-relay-lines').shape(typeof row._paid === 'string' ? JSON.parse(row._paid) : row._paid) : null;
        if (paid) Object.defineProperty(out, 'paid', { value: paid });
        // A linked writer's line (linked-acts.js): who they are on OpenVibe, beside the platform's name. Not enumerable either.
        if (author.kind === 'relay' && row._linked_subject && row._linked_name) {
            Object.defineProperty(out, 'linked', { value: { subjectId: String(row._linked_subject), name: cover(String(row._linked_name)) } });
        }
        // How the pages show an account's name, as the site's chat rows do: the display name in the person's own colour. Not
        // enumerable either; the account name stays in author.name (the API, the link's title, the search).
        if (author.kind === 'account') {
            const color = /^#[0-9a-f]{3,8}$/i.test(String(row._ctx_color || '')) ? String(row._ctx_color) : null;
            Object.defineProperty(out, 'shown', { value: { name: cover(row._ctx_display || author.name), color } });
        }
        return out;
    }

    // One listing over the three archive sources. Each branch carries the full public rules for
    // its table; scope/person/platform/time/search predicates layer on top.
    // The reads of one listing: a branch per source (chat, room, relay log) with every public rule and the place's filters.
    // list() pages through them; days() asks the same branches which days they have, so both answer one question.
    async function branchesOf(opts, { q = null, black = { source: null } } = {}) {
        const scope = opts.scope || null;
        // native: only what was said on OpenVibe itself (the start page's "OpenVibe" chip): no relayed copy, no relay log.
        const native = !!opts.native;
        const platform = !native && opts.platform ? (platformOf(opts.platform) || String(opts.platform)) : null;
        const personP = opts.person != null && opts.person !== '' ? await personPredicates(opts.person, { platform, relayOnly: scope === 'relay', labels: opts.personLabels }) : null;
        // Channel/stream scope: only streams Live confirms public (CHAT_SCOPED, in
        // CHAT_PUBLIC) -- a channel id alone proves no visibility.
        const searchPred = (expr, params) => {
            const t = q == null ? '' : String(q).trim();
            if (!t) return [];
            params.push(t);
            const found = [`to_tsvector('simple', ${expr}) @@ plainto_tsquery('simple', ?)`];
            // A line is not found by a word it covers: what is left of it must answer the search as well.
            if (black.source) { params.push(black.source, t); found.push(`to_tsvector('simple', regexp_replace(${expr}, ?, ' ', 'gi')) @@ plainto_tsquery('simple', ?)`); }
            return found;
        };

        const branches = [];
        // A room/server/channel filter names rooms only: returning global rows beside it
        // would answer a different question than the caller asked.
        const roomFilter = opts.roomId != null || opts.roomSlug || opts.serverSlug || opts.standalone || opts.channelSlug;
        const channelScope = scope === 'channel';
        const channelName = opts.channel != null && opts.channel !== '' ? String(opts.channel).toLowerCase() : null;
        // paid: only lines the platform says were paid for (money or bits; a gift or months alone is not). Only the relay log
        // keeps it (relay_log.paid), so the other sources have none.
        const paidOnly = !!opts.paid;
        const wantChat = !paidOnly && !roomFilter && (!scope || scope === 'global' || channelScope);
        const wantRoom = !paidOnly && !platform && (!scope || scope === 'room');
        const wantLog = !native && opts.includeRelay !== false && (!scope || scope === 'relay') && !roomFilter;
        if (wantChat) {
            const params = [];
            const parts = [CHAT_PUBLIC];
            if (channelScope) {
                parts.push('cm.is_global = 0');
                if (!channelName) parts.push('1 = 0');
                else { parts.push(`${CHANNEL_HANDLE} = ?`); params.push(channelName); }
            } else if (scope === 'global') {
                parts.push('cm.is_global = 1');
            }
            if (personP) { if (personP.chatSql) { parts.push(personP.chatSql); params.push(...personP.chatParams); } else parts.push('1 = 0'); }
            if (platform) platformFilter(platform, parts, params);
            if (native) parts.push(`${sourcePlatform} IS NULL`);
            parts.push(...searchPred('cm.message', params));
            branches.push({ cols: CHAT_COLS, from: 'chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id', parts, params, tsExpr: 'cm.timestamp', idExpr: 'cm.id', srcLit: `'chat'` });
        }
        if (wantRoom) {
            const params = [];
            const parts = [ROOM_PUBLIC];
            if (opts.roomId != null) { parts.push('rm.room_id = ?'); params.push(Number(opts.roomId)); }
            if (opts.roomSlug) { parts.push('r.slug = ?'); params.push(String(opts.roomSlug)); }
            // Documented namespaces (chat.archive-request@1): a room slug names a
            // STANDALONE room; a server channel is server slug + channel slug.
            if (opts.standalone || opts.roomSlug) parts.push('r.server_id IS NULL');
            if (opts.channelSlug && !opts.serverSlug) parts.push('1 = 0');
            if (opts.channelSlug) { parts.push('r.channel_slug = ?'); params.push(String(opts.channelSlug)); }
            if (opts.serverSlug) { parts.push('s.slug = ?'); params.push(String(opts.serverSlug)); }
            if (personP) { if (personP.roomSql) { parts.push(personP.roomSql); params.push(...personP.roomParams); } else parts.push('1 = 0'); }
            parts.push(...searchPred('rm.message', params));
            branches.push({ cols: ROOM_COLS, from: 'room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id', parts, params, tsExpr: 'rm.created_at', idExpr: 'rm.id', srcLit: `'room'` });
        }
        if (wantLog) {
            const params = [];
            const parts = [LOG_PUBLIC];
            if (platform) { const want = platformOf(platform); if (want) { parts.push('rl.platform = ?'); params.push(want); } else parts.push('1 = 0'); }
            if (opts.relayChannel != null && opts.relayChannel !== '') { parts.push('rl.external_channel = ?'); params.push(String(opts.relayChannel)); }
            if (paidOnly) parts.push(`(rl.paid -> 'paid') IS NOT NULL`);
            if (personP) { if (personP.logSql) { parts.push(personP.logSql); params.push(...personP.logParams); } else parts.push('1 = 0'); }
            parts.push(...searchPred('rl.message', params));
            branches.push({ cols: LOG_COLS, from: LOG_FROM, parts, params, tsExpr: 'rl.sent_at', idExpr: 'rl.id', srcLit: `'log'` });
        }
        return branches;
    }

    async function list(opts = {}, { q = null } = {}) {
        const dir = opts.order === 'desc' ? 'DESC' : 'ASC';
        const limit = clampLimit(opts.limit, 50, opts.limitMax || LIST_PAGE_MAX);
        const black = await blackouts.load();
        const after = timeBound(opts.after, 'after'), before = timeBound(opts.before, 'before');
        const branches = await branchesOf(opts, { q, black });
        if (!branches.length) return { messages: [], nextCursor: null };

        const cursor = decodeCursor(opts.cursor);
        const { sql, params } = pageQuery(branches, { after, before, cursor, dir, limit });
        const rows = await db.all(sql, params);
        const page = rows.slice(0, limit);
        return {
            messages: page.map((r) => shape(r, black.cover)),
            nextCursor: rows.length > limit && page.length ? encodeCursor({ ts: page[page.length - 1].ts, ref: page[page.length - 1].ref, n: Number(page[page.length - 1].numeric_id), s: page[page.length - 1].source }) : null,
        };
    }

    async function messages(opts = {}) {
        return list(opts, {});
    }

    // The UTC days (YYYY-MM-DD) on which a place has public lines, read through the very branches its day pages list, so a
    // day whose every line is private, removed, deleted, held or opted out is not one of them. `dir` 'desc' walks back from
    // `from` (the days before it, newest first), 'asc' forward from it (that day and later, oldest first), up to `limit` days,
    // never past `until`. One probe a day down the time index (page-query.js archiveDaysQuery); nothing is remembered, so a
    // line taken out leaves its day at once.
    async function days(opts = {}, { from, until = null, dir = 'desc', limit = 1 } = {}) {
        if (!DAY_RE.test(String(from || '')) || (until != null && !DAY_RE.test(String(until)))) return [];
        const max = Math.max(1, Math.min(DAYS_MAX, Number(limit) || 1));
        const branches = await branchesOf(opts);
        const found = new Set();
        for (const b of branches) {
            for (const { sql, params } of daysQuery(b, { from, until, dir, limit: max })) {
                for (const r of await db.all(sql, params)) if (r.day) found.add(String(r.day));
            }
        }
        const out = [...found].sort();
        return (dir === 'asc' ? out : out.reverse()).slice(0, max);
    }

    async function search(opts = {}) {
        const t = opts.q == null ? '' : String(opts.q).trim();
        // The paid filter alone is a question of its own: every paid line, newest first.
        if (!t) return opts.paid ? list(opts, {}) : { messages: [], nextCursor: null };
        return list(opts, { q: t });
    }

    // How many lines a place has between after and before (inclusive, as list() reads them) under the same rules, the
    // paid filter too. A count of lines only: no amount is ever read, let alone summed across currencies.
    async function count(opts = {}) {
        const after = timeBound(opts.after, 'after'), before = timeBound(opts.before, 'before');
        if (after === undefined || before === undefined) return 0;
        let n = 0;
        for (const b of await branchesOf(opts)) {
            const parts = [...b.parts], params = [...b.params];
            if (after) { parts.push(`ov_ts(${b.tsExpr}) >= ov_ts(?)`); params.push(after); }
            if (before) { parts.push(`ov_ts(${b.tsExpr}) <= ov_ts(?)`); params.push(before); }
            n += Number((await db.get(`SELECT COUNT(*) AS n FROM ${b.from} WHERE ${parts.join(' AND ')}`, params)).n) || 0;
        }
        return n;
    }

    // The public range under the default listing scope — global chat plus public rooms,
    // with the relay log only when a listing opts in (status never does, matching the
    // /messages default). One statement, so oldest and newest come from the same snapshot
    // and can never straddle a concurrent insert, removal or opt-out. Bounds aggregate
    // over ov_ts(...) — the same normalization the listing orders by — because raw text
    // MIN/MAX disagrees across stored formats (SQLite 'YYYY-MM-DD HH24:MI:SS', ISO Z,
    // ISO offsets): text order would call a noon SQLite row older than an 11:00Z row.
    // Returned canonical ISO-Z text. Empty archive: both bounds null; one visible row:
    // both bounds equal its timestamp.
    async function range() {
        const row = await db.get(`SELECT to_char(MIN(_u.ts), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS oldest_at, to_char(MAX(_u.ts), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS newest_at FROM (
            SELECT ov_ts(cm.timestamp) AS ts FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE ${CHAT_PUBLIC} AND ${CHAT_SCOPED}
            UNION ALL
            SELECT ov_ts(rm.created_at) AS ts FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE ${ROOM_PUBLIC}
        ) AS _u`);
        return { oldest_at: row?.oldest_at ?? null, newest_at: row?.newest_at ?? null };
    }

    function parseRef(ref) {
        if (typeof ref === 'number' && Number.isSafeInteger(ref)) return { source: 'chat', id: ref };
        const m = /^([crl])(\d+)$/.exec(String(ref || ''));
        if (!m) return null;
        return { source: m[1] === 'r' ? 'room' : m[1] === 'l' ? 'log' : 'chat', id: Number(m[2]) };
    }

    async function fetchRaw(source, id) {
        if (source === 'log') return (await db.get(`${LOG_COLS} FROM ${LOG_FROM} WHERE rl.id = ? AND ${LOG_PUBLIC}`, [id])) || null;
        if (source === 'room') {
            return (await db.get(`${ROOM_COLS} FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE rm.id = ? AND ${ROOM_PUBLIC}`, [id])) || null;
        }
        return (await db.get(`${CHAT_COLS} FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE cm.id = ? AND ${CHAT_PUBLIC}`, [id])) || null;
    }

    // The n lines on one side of a line. Within CONTEXT_MEMO_MS the same question reads the remembered ids by primary key
    // under the same rules (a line deleted, held, removed or opted out since is not there, its text is today's); if any of
    // them is gone, the full read runs again. A line that arrived or came back in that minute shows on the next full read.
    const contextMemo = new Map();
    async function neighbours(branch, at) {
        const key = `${branch.srcLit}:${at.id}:${at.dir}:${at.n}:${at.ts}:${branch.params.join(',')}`;
        const now = Date.now();
        const hit = contextMemo.get(key);
        if (hit && now - hit.at < contextMemoMs) {
            if (!hit.ids.length) return [];
            const rows = await db.all(`${branch.cols} FROM ${branch.from} WHERE ${branch.parts.join(' AND ')} AND ${branch.idExpr} IN (${hit.ids.map(() => '?').join(', ')})`,
                [...branch.params, ...hit.ids]);
            if (rows.length === hit.ids.length) {
                const byId = new Map(rows.map((r) => [Number(r.numeric_id), r]));
                return hit.ids.map((id) => byId.get(id));
            }
        }
        const rows = await readNeighbours(db, branch, at);
        contextMemo.delete(key);
        if (contextMemoMs > 0) {
            contextMemo.set(key, { at: now, ids: rows.map((r) => Number(r.numeric_id)) });
            if (contextMemo.size > CONTEXT_MEMO_MAX) contextMemo.delete(contextMemo.keys().next().value);
        }
        return rows;
    }

    // One visibility snapshot for target + neighbours: a concurrent opt-out or removal
    // must not leave a stale mix (target visible, context from after the removal).
    async function message(ref, opts = {}) {
        return db.transaction(() => messageSnapshot(ref, opts), { isolation: 'repeatable read' });
    }

    async function messageSnapshot(ref, { context = 10, origin = false } = {}) {
        const parsed = parseRef(ref);
        if (!parsed) return null;
        const target = await fetchRaw(parsed.source, parsed.id);
        if (!target) return null;
        const n = clampContext(context);
        let before = [], after = [];
        if (n > 0) {
            if (parsed.source === 'log') {
                // neighbours on the same platform channel (or the same OpenVibe stream for rows from before channels were known)
                const where = (target._relay_channel ? 'rl.platform = ? AND rl.external_channel = ?' : 'rl.platform = ? AND rl.external_channel IS NULL AND rl.via_stream_id IS NOT DISTINCT FROM ?') + ` AND ${LOG_PUBLIC}`;
                const key = [target._platform, target._relay_channel || (target.stream_id == null ? null : Number(target.stream_id))];
                before = await db.all(`${LOG_COLS} FROM ${LOG_FROM} WHERE ${where} AND (ov_ts(rl.sent_at) < ov_ts(?) OR (ov_ts(rl.sent_at) = ov_ts(?) AND rl.id < ?)) ORDER BY ov_ts(rl.sent_at) DESC, rl.id DESC LIMIT ?`, [...key, target.ts, target.ts, Number(target.numeric_id), n]);
                after = await db.all(`${LOG_COLS} FROM ${LOG_FROM} WHERE ${where} AND (ov_ts(rl.sent_at) > ov_ts(?) OR (ov_ts(rl.sent_at) = ov_ts(?) AND rl.id > ?)) ORDER BY ov_ts(rl.sent_at) ASC, rl.id ASC LIMIT ?`, [...key, target.ts, target.ts, Number(target.numeric_id), n]);
            } else if (parsed.source === 'room') {
                const where = `${ROOM_PUBLIC} AND rm.room_id = ?`;
                before = await db.all(`${ROOM_COLS} FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE ${where} AND (ov_ts(rm.created_at) < ov_ts(?) OR (ov_ts(rm.created_at) = ov_ts(?) AND rm.id < ?)) ORDER BY ov_ts(rm.created_at) DESC, rm.id DESC LIMIT ?`, [target.room_id, target.ts, target.ts, target.numeric_id, n]);
                after = await db.all(`${ROOM_COLS} FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE ${where} AND (ov_ts(rm.created_at) > ov_ts(?) OR (ov_ts(rm.created_at) = ov_ts(?) AND rm.id > ?)) ORDER BY ov_ts(rm.created_at) ASC, rm.id ASC LIMIT ?`, [target.room_id, target.ts, target.ts, target.numeric_id, n]);
            } else {
                // Neighbors stay in the target's PROVEN scope in both directions: a global
                // target sees only global rows; a channel target sees only its channel's
                // confirmed public rows (never Global or another channel).
                let scopeWhere;
                let scopeParams = [];
                // The plain column tests every public line of this place passes (readArchiveNeighbours walks the time index
                // with them): Global, or the streams this channel's lines can be in.
                let window = { sql: '1 = 0', params: [] };
                if (target._is_global) {
                    scopeWhere = 'cm.is_global = 1';
                    window = { sql: `cm.is_global = 1 AND ${KEPT_COLUMNS}`, params: [] };
                } else {
                    let ownerId = null;
                    if (target.stream_id != null) {
                        const srow = await db.get('SELECT user_id FROM ctx_streams WHERE id = ?', [Number(target.stream_id)]);
                        ownerId = srow && srow.user_id != null ? Number(srow.user_id) : null;
                    }
                    if (ownerId == null && target.channel_user_id != null) ownerId = Number(target.channel_user_id);
                    const urow = ownerId != null ? await db.get('SELECT username FROM ctx_users WHERE id = ?', [ownerId]) : null;
                    const handle = urow && urow.username ? String(urow.username).toLowerCase() : '';
                    if (handle) {
                        scopeWhere = `cm.is_global = 0 AND cm.stream_id IS NOT NULL AND ${CHANNEL_HANDLE} = ?`; scopeParams = [handle];
                        // A public channel line is in a confirmed stream (CHAT_SCOPED) whose owner has this handle, or has no
                        // owner (then the line's channel_user_id names it).
                        const streams = await db.all(`SELECT cs.id FROM ctx_streams cs LEFT JOIN ctx_users u ON u.id = cs.user_id
                            WHERE cs.archive_public = 1 AND (cs.user_id IS NULL OR lower(COALESCE(u.username, '')) = ?)`, [handle]);
                        window = { sql: `cm.is_global = 0 AND cm.stream_id = ANY(?::bigint[]) AND ${KEPT_COLUMNS}`, params: [streams.map((r) => Number(r.id))] };
                    }
                    else scopeWhere = '1 = 0';
                }
                const branch = { cols: CHAT_COLS, from: 'chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id', parts: [CHAT_PUBLIC, scopeWhere], params: scopeParams,
                    table: 'chat_messages cm', window, tsExpr: 'cm.timestamp', idExpr: 'cm.id', srcLit: `'chat'` };
                const at = { ts: target.ts, id: Number(target.numeric_id), n };
                before = await neighbours(branch, { ...at, dir: 'DESC' });
                after = await neighbours(branch, { ...at, dir: 'ASC' });
            }
        }
        const { cover } = await blackouts.load();
        return { message: shape(target, cover), before: before.reverse().map((r) => shape(r, cover)), after: after.map((r) => shape(r, cover)),
            ...(origin ? { origin: await originOf(target, cover) } : {}) };
    }

    // Where one line came from, for its own page, in the same snapshot as the line: the room's name (a room line), the
    // OpenVibe.Chat message a relay log row was copied from (source_ref; rows logged straight from a relay have none),
    // and whether a bar covers words in it, its name or its room. A bar the writer typed is not a cover.
    async function originOf(row, cover) {
        let room = null, copiedFrom = null;
        if (row.source === 'room') {
            const r = await db.get('SELECT r.name, r.slug, s.name AS server_name FROM rooms r LEFT JOIN chat_servers s ON s.id = r.server_id WHERE r.id = ?', [row.room_id]);
            if (r) room = { name: r.name || r.slug, server: r.server_name || null };
        } else if (row.source === 'log') {
            const l = await db.get('SELECT source_ref FROM relay_log WHERE id = ?', [row.numeric_id]);
            copiedFrom = l && /^c\d+$/.test(String(l.source_ref || '')) ? l.source_ref : null;
        }
        const bars = (t) => String(t).normalize('NFC').split(BAR).length;
        const covered = [row.text, authorOf(row).name, row._relay_channel_name, room && room.name, room && room.server]
            .some((t) => typeof t === 'string' && bars(cover(t)) > bars(t));
        return { covered, copiedFrom, room: room && { name: cover(room.name), server: room.server && cover(room.server) } };
    }

    // A line that was in the public log and was taken out: removed (a moderator, an approved request, "Your lines in the log"),
    // deleted, or its person left the log. Only the place rules are asked here, never the words, the name or the time, and
    // never for a line that was not public: a private room's line, a whisper, a filtered line or a relayed name's line said
    // while its log was off (archive_name_offs) reads as never there.
    async function removed(ref) {
        const p = parseRef(ref);
        if (!p) return false;
        // Every rule of the public log but the kept one, so a line that would not be public with its removal undone (an
        // account with no Network subject, a hidden relayed name, a relay copy from a stream that is not known, an edit
        // made while its room was private, a closed room) is never "taken out".
        if (p.source === 'log') return !!(await db.get(`SELECT 1 AS x FROM ${LOG_FROM} WHERE rl.id = ? AND ${LOG_PLACE} AND NOT (${LOG_KEPT})`, [p.id]));
        if (p.source === 'room') {
            return !!(await db.get(`SELECT 1 AS x FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id
                WHERE rm.id = ? AND ${ROOM_PLACE} AND NOT (${ROOM_KEPT})`, [p.id]));
        }
        return !!(await db.get(`SELECT 1 AS x FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id
            WHERE cm.id = ? AND ${CHAT_PLACE} AND NOT (${CHAT_KEPT})`, [p.id]));
    }

    async function person(name, opts = {}) {
        const platform = opts.platform ? (platformOf(opts.platform) || String(opts.platform)) : null;
        const pred = await personPredicates(name, { platform, labels: opts.personLabels });
        let chatCount = 0, roomCount = 0, logCount = 0, probe = null;
        if (pred && pred.chatSql) {
            const parts = [CHAT_PUBLIC, pred.chatSql];
            const params = [...pred.chatParams];
            if (platform) platformFilter(platform, parts, params);
            const where = parts.join(' AND ');
            chatCount = Number((await db.get(`SELECT COUNT(*) AS n FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE ${where}`, params)).n);
            probe = await db.get(`SELECT cm.username AS snap, cm.source_platform AS platform, (cm.anon_id IS NOT NULL) AS is_anon, cm.subject_id AS subject FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id WHERE ${where} ORDER BY cm.timestamp ASC LIMIT 1`, params);
        }
        if (!platform && pred && pred.roomSql) {
            roomCount = Number((await db.get(`SELECT COUNT(*) AS n FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id WHERE ${ROOM_PUBLIC} AND ${pred.roomSql}`, [...pred.roomParams])).n);
        }
        if (pred && pred.logSql) {
            const parts = [pred.logSql, LOG_PUBLIC]; const params = [...pred.logParams];
            if (platform) { const want = platformOf(platform); if (want) { parts.push('rl.platform = ?'); params.push(want); } else parts.push('1 = 0'); }
            logCount = Number((await db.get(`SELECT COUNT(*) AS n FROM relay_log rl WHERE ${parts.join(' AND ')}`, params)).n);
            if (!probe && logCount) probe = await db.get(`SELECT rl.username AS snap, rl.platform AS platform, false AS is_anon, NULL AS subject FROM relay_log rl WHERE ${parts.join(' AND ')} ORDER BY ov_ts(rl.sent_at) DESC LIMIT 1`, params);
        }
        // Known identities require currently VISIBLE archive evidence, not an account-directory
        // match alone (contracts chat.archive-person-result@1): a person with no visible
        // messages — never appeared, opted out, or removed — reads unknown with no name,
        // subject or platform, proving nothing about accounts.
        const total = chatCount + roomCount + logCount;
        let kind, displayName;
        const subjectId = (pred && pred.subject) || (probe && probe.subject) || null;
        if (total > 0 && pred && pred.user) { kind = 'account'; displayName = pred.user.display_name || pred.user.username || String(name); }
        else if (total > 0 && probe && (platform || probe.platform)) { kind = 'relay'; displayName = (probe && probe.snap) || String(name); }
        else if (total > 0) { kind = 'deleted'; displayName = 'deleted account'; }
        else { kind = 'unknown'; displayName = null; }
        return {
            ref: String(name),
            kind,
            displayName: (await blackouts.load()).cover(displayName),
            subjectId: kind === 'unknown' ? null : (pred && pred.user && pred.user.subject_id) || subjectId,
            platform: kind === 'unknown' ? null : platform || (probe && probe.platform) || null,
            counts: { chat: chatCount, rooms: roomCount, relay: logCount, total },
        };
    }

    // Identity, counts and the message page from ONE visibility snapshot (repeatable
    // read): a concurrent opt-out or removal cannot leave stale identity beside fresh
    // messages, or fresh identity beside stale ones.
    async function personPage(name, opts = {}) {
        return db.transaction(async () => {
            const found = await person(name, { platform: opts.platform || null });
            const page = found.kind === 'unknown'
                ? { messages: [], nextCursor: null }
                : await messages({ person: name, platform: opts.platform, order: opts.order || 'desc', limit: opts.limit, cursor: opts.cursor });
            return { person: found, messages: page.messages, nextCursor: page.nextCursor };
        }, { isolation: 'repeatable read' });
    }

    // The days each platform has logged messages, newest first (one grouped read for the /logs index).
    async function relayDays({ since } = {}) {
        const rows = await db.all(`SELECT platform, substr(sent_at, 1, 10) AS day FROM relay_log rl WHERE sent_at >= ? AND ${LOG_PUBLIC} GROUP BY 1, 2 ORDER BY 2 DESC`, [String(since || '')]);
        const out = {};
        rows.forEach((r) => { (out[r.platform] = out[r.platform] || []).push(r.day); });
        return out;
    }

    // The keyset cursor naming one shaped message's position (see list()), for resumable
    // stream clients that hold no archive internals of their own.
    function keysetCursor(message) {
        if (!message || !message.ref || !message.timestamp || !message.source) return null;
        const parsed = parseRef(message.ref);
        return parsed ? encodeCursor({ ts: message.timestamp, ref: message.ref, n: parsed.id, s: message.source }) : null;
    }

    // Every UTC day page with visible public messages in [since, until), for the crawlable sitemap: global
    // days, standalone public rooms, public server channels (by server + channel slug) and relay days.
    // The same public predicates as messages() decide what is listed; nothing private or removed appears.
    // The window ends at the next UTC midnight by default, so a future-dated record never enters the day
    // pages or consumes the row cap. Each grouped query is LIMITed to cap+1 and the combined result is capped
    // at `limit` entries (default PUBLIC_DAYS_MAX), reporting `truncated: true` when more pages exist.
    async function publicDays({ since, until, limit } = {}) {
        const from = String(since || '2000-01-01');
        const now = Date.now();
        const defaultUntil = new Date(Math.floor(now / 86400000) * 86400000 + 86400000).toISOString().slice(0, 10);
        const to = String(until || defaultUntil);
        const after = `${from}T00:00:00.000Z`;
        const before = `${to}T00:00:00.000Z`;
        const rawLimit = parseInt(limit, 10);
        const max = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(50000, rawLimit) : PUBLIC_DAYS_MAX;
        const fetchLimit = max + 1;
        // The raw text range keeps the btree timestamp indexes usable; ov_ts applies the exact UTC bounds
        // (stored timestamps are UTC text in either SQLite or ISO form).
        // Only Global messages create Global sitemap entries. CHAT_SCOPED also admits
        // confirmed stream-channel messages for archive reads, not for this grouping.
        const globalRows = await db.all(
            `SELECT substr(cm.timestamp, 1, 10) AS day FROM chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id
             WHERE ${CHAT_PUBLIC} AND cm.is_global = 1
               AND cm.timestamp >= ? AND cm.timestamp < ?
               AND ov_ts(cm.timestamp) >= ov_ts(?) AND ov_ts(cm.timestamp) < ov_ts(?)
             GROUP BY 1 ORDER BY 1 DESC LIMIT ?`, [from, to, after, before, fetchLimit]);
        const roomRows = await db.all(
            `SELECT substr(rm.created_at, 1, 10) AS day, r.slug AS room_slug, r.server_id AS server_id,
                    r.channel_slug AS channel_slug, s.slug AS server_slug
             FROM room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id
             LEFT JOIN ctx_users cu ON cu.id = rm.user_id
             WHERE ${ROOM_PUBLIC}
               AND r.visibility = 'public'
               AND (r.server_id IS NULL OR (s.visibility = 'public' AND s.archived_at IS NULL))
               AND rm.created_at >= ? AND rm.created_at < ?
               AND ov_ts(rm.created_at) >= ov_ts(?) AND ov_ts(rm.created_at) < ov_ts(?)
             GROUP BY 1, 2, 3, 4, 5 ORDER BY 1 DESC, 2 ASC, 4 ASC LIMIT ?`, [from, to, after, before, fetchLimit]);
        const relayRows = await db.all(
            `SELECT rl.platform AS platform, substr(rl.sent_at, 1, 10) AS day FROM relay_log rl
             WHERE ${LOG_PUBLIC}
               AND rl.sent_at >= ? AND rl.sent_at < ?
               AND ov_ts(rl.sent_at) >= ov_ts(?) AND ov_ts(rl.sent_at) < ov_ts(?)
             GROUP BY 1, 2 ORDER BY 2 DESC, 1 ASC LIMIT ?`, [from, to, after, before, fetchLimit]);
        let truncated = globalRows.length > max || roomRows.length > max || relayRows.length > max;
        let used = 0;
        const take = () => {
            if (used >= max) { truncated = true; return false; }
            used++;
            return true;
        };
        const global = [];
        for (const r of globalRows) {
            if (!r || !r.day) continue;
            if (!take()) break;
            global.push(r.day);
        }
        const rooms = [], channels = [];
        for (const r of roomRows) {
            if (!r || !r.day) continue;
            if (r.server_id == null) {
                if (!take()) break;
                rooms.push({ room: r.room_slug, day: r.day });
            } else if (r.server_slug && r.channel_slug) {
                if (!take()) break;
                channels.push({ server: r.server_slug, channel: r.channel_slug, day: r.day });
            }
        }
        const relays = [];
        for (const r of relayRows) {
            if (!r || !r.platform || !r.day) continue;
            if (!take()) break;
            relays.push({ platform: r.platform, day: r.day });
        }
        return { global, rooms, channels, relays, truncated };
    }

    // Every place with public lines in the last PLACES_DAYS UTC days (today and the six before), newest first, with its lines
    // today and in those days: Global, a stream's chat by its streamer, a public room or server channel, a channel on an outside
    // platform. Each count is read under the same public rules as the lines, so a place that is not public is not listed, not
    // even by its number. `base` is the place's day pages without the day; null when a bar covers a word of that address.
    async function places({ now = Date.now() } = {}) {
        const dayAt = (n) => new Date(Math.floor(now / 86400000) * 86400000 + n * 86400000).toISOString();
        const from = dayAt(1 - PLACES_DAYS), until = dayAt(1), today = dayAt(0), week = dayAt(-6);
        const { cover } = await blackouts.load();
        // Each line's time is read once: ov_ts is a function call, and OFFSET 0 keeps the planner from reading it again for every
        // use. The time indexes (archive_sort_ts, migrations 0146-0148) find the window's lines; the exact UTC bounds apply to that
        // time, so a line stored in an unusual form (no index key) is read and counted too.
        const lines = (cols, tables, where, ts) => `SELECT ${cols}, ov_ts(${ts}) AS t FROM ${tables}
            WHERE ${where} AND (archive_sort_ts(${ts}) >= ?::timestamp OR archive_sort_ts(${ts}) IS NULL) OFFSET 0`;
        const sums = `to_char(MAX(t), 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS newest, COUNT(*) FILTER (WHERE t >= ?::timestamp) AS today, COUNT(*) FILTER (WHERE t >= ?::timestamp) AS week`;
        const exact = 't >= ?::timestamp AND t < ?::timestamp';
        const bind = [today, week, from, from, until];
        const [chat, rooms, relays] = await Promise.all([
            // Grouped by the plain columns first; the streamer behind a stream is looked up once per stream, not per line.
            db.all(`SELECT g.is_global, CASE WHEN g.is_global = 1 THEN '' ELSE lower(COALESCE((SELECT u2.username FROM ctx_users u2
                    WHERE u2.id = COALESCE((SELECT s2.user_id FROM ctx_streams s2 WHERE s2.id = g.stream_id), g.channel_user_id)), '')) END AS handle,
                    MAX(g.newest) AS newest, SUM(g.today) AS today, SUM(g.week) AS week
                FROM (SELECT is_global, stream_id, channel_user_id, ${sums} FROM (${lines('cm.is_global, cm.stream_id, cm.channel_user_id',
                    'chat_messages cm LEFT JOIN ctx_users cu ON cu.id = cm.user_id', CHAT_PUBLIC, 'cm.timestamp')}) l WHERE ${exact} GROUP BY 1, 2, 3) g
                GROUP BY 1, 2 LIMIT ${PLACES_MAX}`, bind),
            db.all(`SELECT room_slug, channel_slug, room_name, server_slug, server_name, ${sums} FROM (${lines(
                'r.id AS room_id, r.slug AS room_slug, r.channel_slug AS channel_slug, r.name AS room_name, s.slug AS server_slug, s.name AS server_name',
                'room_messages rm JOIN rooms r ON r.id = rm.room_id LEFT JOIN chat_servers s ON s.id = r.server_id LEFT JOIN ctx_users cu ON cu.id = rm.user_id',
                `${ROOM_PUBLIC} AND r.visibility = 'public' AND (r.server_id IS NULL OR (s.visibility = 'public' AND s.archived_at IS NULL))`, 'rm.created_at')}) l
                WHERE ${exact} GROUP BY room_id, room_slug, channel_slug, room_name, server_slug, server_name LIMIT ${PLACES_MAX}`, bind),
            db.all(`SELECT platform, channel, (array_agg(channel_name ORDER BY id DESC))[1] AS channel_name, ${sums} FROM (${lines(
                'rl.id AS id, rl.platform AS platform, rl.external_channel AS channel, rl.external_channel_name AS channel_name', LOG_FROM, LOG_PUBLIC, 'rl.sent_at')}) l
                WHERE ${exact} GROUP BY platform, channel LIMIT ${PLACES_MAX}`, bind),
        ]);
        const handles = chat.filter((r) => Number(r.is_global) !== 1 && r.handle).map((r) => String(r.handle));
        const owners = handles.length ? await db.all('SELECT lower(username) AS handle, username, display_name FROM ctx_users WHERE lower(username) = ANY(?::text[])', [handles]) : [];
        const ownerOf = new Map(owners.map((u) => [String(u.handle), u]));
        const seg = (v) => (cover(String(v)) === String(v) ? encodeURIComponent(String(v)) : null);
        const at = (base, parts) => (parts.every((p) => p != null) ? `${base}/${parts.join('/')}` : null);
        const out = [];
        for (const r of chat) {
            if (Number(r.is_global) === 1) { out.push({ kind: 'global', name: 'Global chat', base: '/logs/global', ...r }); continue; }
            if (!r.handle) continue;   // a stream with no known owner has no channel page
            const u = ownerOf.get(String(r.handle));
            out.push({ kind: 'channel', name: (u && (u.display_name || u.username)) || r.handle, base: at('/logs', [seg(r.handle) && `@${seg(r.handle)}`]), ...r });
        }
        for (const r of rooms) {
            if (r.server_slug && !r.channel_slug) continue;   // a server channel is named by its channel slug
            const name = r.server_slug ? `${r.server_name || r.server_slug} · ${r.room_name || r.channel_slug}` : (r.room_name || r.room_slug);
            out.push({ kind: 'room', name, base: at('/logs/rooms', r.server_slug ? [seg(r.server_slug), seg(r.channel_slug)] : [seg(r.room_slug)]), ...r });
        }
        for (const r of relays) {
            out.push({ kind: 'relay', platform: r.platform, name: r.channel_name || (r.channel ? `channel ${r.channel}` : null), base: at(`/logs/relay/${r.platform}`, r.channel ? [seg(r.channel)] : []), ...r });
        }
        return out.filter((p) => p.newest).map((p) => ({ kind: p.kind, platform: p.platform || null, name: p.name == null ? null : cover(String(p.name)), base: p.base,
            newest: p.newest, today: Number(p.today) || 0, week: Number(p.week) || 0 }))
            .sort((a, b) => (a.newest < b.newest ? 1 : a.newest > b.newest ? -1 : b.week - a.week));
    }

    return { messages, days, search, count, range, message, removed, person, personPage, relayDays, publicDays, places, keysetCursor };
}

module.exports = { createChatArchive, timeBound, PUBLIC_DAYS_MAX, LOG_OFF_SETTLE_MIN };
