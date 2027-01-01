'use strict';
/**
 * "Your lines in the log" (/logs/mine): a relayed name, proven by its owner with a claim code (./claims.js), takes its own
 * lines out of the public log, and can put each batch back for a day. The owner is the signed-in Network subject, or
 * without an account the browser's own key (only its hash is kept, as `key:<sha256>`). Every read of the lines goes
 * through the archive (./archive.js), so only what is public shows and only that can be taken out; every write checks
 * again, in its own transaction, that this owner still holds the proven name. The owner can also switch the log off for
 * the name, so the lines it says from then on stay out too (archive_name_offs, read by every archive query).
 */
const crypto = require('crypto');
const { platformOf, nameKeyOf } = require('./claims');
const { canonicalRef } = require('./removal');
const forgetWords = require('../ai/forget-words');
const { OWN_CHANNELS } = require('./chat-eligibility');

const UNDO_MS = 24 * 60 * 60 * 1000;
const ALL_MAX = 5000;                    // one press of "take out all"; a larger history takes another press
const ALL_PAGE = 200;                    // the internal page "take out all" reads; the archive's own default stops at 100
const TABLE = { c: 'chat_messages', l: 'relay_log' };
// Every "[Label] " a chat copy of the name can carry (Live's labels and the other words platformOf reads), as saidBy takes them off.
const LABELS = ['twitch', 'kick', 'youtube', 'yt', 'rs', 'robotstreamer'];
const labelsOf = (platform, key) => LABELS.filter((l) => platformOf(l) === platform).map((l) => `[${l}] ${key}`);

const ownerOfKey = (key) => `key:${crypto.createHash('sha256').update(String(key), 'utf8').digest('hex')}`;
const newKey = () => crypto.randomBytes(32).toString('base64url');

/** The relayed name of an archive line, { platform, key }, or null when it is not a relayed line. A chat copy carries
 *  Live's "[Label] " for its platform. */
function relayNameOf(m) {
    const a = (m && m.author) || {};
    const platform = a.kind === 'relay' ? platformOf(a.platform) : null;
    if (!platform) return null;
    let name = String(a.name || '');
    const label = /^\[([^\]]{1,20})\] /.exec(name);
    if (label && platformOf(label[1]) === platform) name = name.slice(label[0].length);
    return { platform, key: nameKeyOf(name) };
}

/** Is this archive line said by exactly this name in this place? */
function saidBy(m, platform, key) {
    if (!TABLE[String((m && m.ref) || '')[0]]) return false;
    const said = relayNameOf(m);
    return !!said && said.platform === platform && said.key === key;
}

function createMine({ database = require('../db/database'), archive, now = () => Date.now() } = {}) {
    const iso = (ms) => new Date(ms).toISOString();
    const claimRow = (owner, platform, key, lock = false) => database.get(`SELECT id, verified_at, expires_at FROM relay_name_claims
        WHERE platform = ? AND name_key = ? AND subject_id = ?${lock ? ' FOR UPDATE' : ''}`, [platform, key, owner]);

    /** 'proven' | 'waiting' | 'expired' | 'none' for this owner's claim on the name. */
    async function state(owner, platform, key) {
        const row = owner ? await claimRow(owner, platformOf(platform), nameKeyOf(key)) : null;
        if (!row) return 'none';
        if (row.verified_at) return 'proven';
        return String(row.expires_at) > iso(now()) ? 'waiting' : 'expired';
    }

    /** The public lines of the name, newest first, through the archive's own filters. */
    async function lines(platform, key, { limit = 100, limitMax, cursor } = {}) {
        const page = await archive.messages({ person: key, personLabels: labelsOf(platform, key), platform, order: 'desc', limit, limitMax, cursor });
        return { messages: page.messages.filter((m) => saidBy(m, platform, key)), nextCursor: page.nextCursor };
    }

    /** Which of these refs are public lines of the name now (each read again through the archive). */
    async function pick(platform, key, refs, all) {
        if (all) {
            const out = [];
            let cursor;
            do {
                const page = await lines(platform, key, { limit: ALL_PAGE, limitMax: ALL_PAGE, cursor });
                out.push(...page.messages.map((m) => m.ref));
                cursor = page.nextCursor;
            } while (cursor && out.length < ALL_MAX);
            return out.slice(0, ALL_MAX);
        }
        const out = [];
        for (const ref of [...new Set(refs)].slice(0, 200)) {
            const c = canonicalRef(ref);
            const found = c && TABLE[c.prefix] ? await archive.message(c.ref, { context: 0 }) : null;
            if (found && saidBy(found.message, platform, key)) out.push(found.message.ref);
        }
        return out;
    }

    async function remove(owner, platform, key, { refs = [], all = false } = {}) {
        const pf = platformOf(platform), k = nameKeyOf(key);
        if (!owner || (await state(owner, pf, k)) !== 'proven') return { ok: false, error: 'claim' };
        const chosen = await pick(pf, k, refs, all);
        const batch = crypto.randomUUID(), at = iso(now());
        const out = await database.transaction(async () => {
            const claim = await claimRow(owner, pf, k, true);
            if (!claim || !claim.verified_at) return { ok: false, error: 'claim' };
            let count = 0;
            const gone = { chat: [], relay: [] };
            for (const ref of chosen) {
                const c = canonicalRef(ref);
                const r = await database.run(`UPDATE ${TABLE[c.prefix]} SET archive_removed_at = ? WHERE id = ? AND archive_removed_at IS NULL`, [at, Number(c.digits)]);
                if (!r.changes) continue;
                await database.run('INSERT INTO archive_self_removals (claim_id, batch, ref, removed_at) VALUES (?, ?, ?, ?)', [claim.id, batch, c.ref, at]);
                gone[c.prefix === 'c' ? 'chat' : 'relay'].push(Number(c.digits));
                count++;
            }
            // The name's AI notes were made from these lines: they leave with them, in the same transaction.
            if (count) await database.forgetRelayNotes(pf, k);
            // Their words leave the AI summaries that quote them, in this transaction; putting them back does not return them.
            if (count) await forgetWords.lines(database, gone);
            return { ok: true, batch, count };
        });
        if (out.count) require('./pages').invalidateSitemap();
        return out;
    }

    /** Put one batch back, within a day of taking it out. A line a moderator removed on request since then stays out. */
    async function undo(owner, platform, key, batch) {
        const pf = platformOf(platform), k = nameKeyOf(key);
        const out = await database.transaction(async () => {
            const claim = owner ? await claimRow(owner, pf, k, true) : null;
            if (!claim || !claim.verified_at) return { ok: false, error: 'claim' };
            const rows = await database.all(`SELECT id, ref, removed_at FROM archive_self_removals
                WHERE claim_id = ? AND batch = ? AND undone_at IS NULL AND removed_at > ?`, [claim.id, String(batch || ''), iso(now() - UNDO_MS)]);
            let count = 0;
            for (const row of rows) {
                // Only the stamp this row wrote is cleared: a moderator's removal since then wrote its own and stays.
                const c = canonicalRef(row.ref);
                const r = await database.run(`UPDATE ${TABLE[c.prefix]} SET archive_removed_at = NULL WHERE id = ? AND archive_removed_at = ?`, [Number(c.digits), row.removed_at]);
                count += r.changes ? 1 : 0;
                await database.run('UPDATE archive_self_removals SET undone_at = ? WHERE id = ?', [iso(now()), row.id]);
            }
            return { ok: true, count };
        });
        if (out.count) require('./pages').invalidateSitemap();
        return out;
    }

    /** What this owner took out of the name in the last day and can still put back. */
    async function batches(owner, platform, key) {
        const claim = owner ? await claimRow(owner, platformOf(platform), nameKeyOf(key)) : null;
        if (!claim || !claim.verified_at) return [];
        const rows = await database.all(`SELECT batch, MIN(removed_at) AS at, COUNT(*) AS n FROM archive_self_removals
            WHERE claim_id = ? AND undone_at IS NULL AND removed_at > ? GROUP BY batch ORDER BY 2 DESC LIMIT 20`, [claim.id, iso(now() - UNDO_MS)]);
        return rows.map((r) => ({ batch: r.batch, at: r.at, count: Number(r.n) }));
    }

    /** Since when the log is off for this name, or null while its new lines go in the log. */
    async function logOffSince(platform, key) {
        const row = await database.get('SELECT off_at FROM archive_name_offs WHERE platform = ? AND name_key = ? AND on_at IS NULL',
            [platformOf(platform), nameKeyOf(key)]);
        return row ? row.off_at : null;
    }

    /** Switch the log off (on = false) or back on for the name. Off keeps the lines it says from now on out of every
     *  archive read; back on logs its new lines again, and what it said while off stays out. Asking twice changes nothing
     *  the second time. The write checks again, in its own transaction, that this owner still holds the proven name. */
    async function setLog(owner, platform, key, on) {
        const pf = platformOf(platform), k = nameKeyOf(key);
        const out = await database.transaction(async () => {
            const claim = owner ? await claimRow(owner, pf, k, true) : null;
            if (!claim || !claim.verified_at) return { ok: false, error: 'claim' };
            // Lines are stamped to the second (ov_now): the time off starts at its whole second and ends at the next one,
            // so a line in the same second as either press stays out.
            const r = on
                ? await database.run('UPDATE archive_name_offs SET on_at = ? WHERE platform = ? AND name_key = ? AND on_at IS NULL', [iso(Math.ceil(now() / 1000) * 1000), pf, k])
                : await database.run(`INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at) VALUES (?, ?, ?, ?)
                    ON CONFLICT (platform, name_key) WHERE on_at IS NULL DO NOTHING`, [claim.id, pf, k, iso(Math.floor(now() / 1000) * 1000)]);
            return { ok: true, count: r.changes ? 1 : 0 };
        });
        if (out.count) require('./pages').invalidateSitemap();
        return out;
    }

    /** Since when this channel is out of the public log, or null while it is in. */
    async function roomOffSince(platform, channel) {
        const pf = platform === OWN_CHANNELS ? OWN_CHANNELS : platformOf(platform);
        const row = await database.get('SELECT off_at FROM archive_room_offs WHERE platform = ? AND channel = ? AND on_at IS NULL', [pf, String(channel || '')]);
        return row ? row.off_at : null;
    }

    /** Take the whole channel out (on = false) or put it back. Out: every line of it, old and new, by everybody, leaves every
     *  public read at once. Back in: they show again, and what was said while it was out stays out. Asking twice changes
     *  nothing; the write checks again, in its own transaction, that this owner still holds the proven channel. */
    async function setRoom(owner, platform, channel, on) {
        const rooms = require('./room-claims').createRoomClaims(database);
        return switchRoom(platformOf(platform), String(channel || ''), on, async (pf, ch) => {
            const proof = owner ? await rooms.proofOf(owner, pf, ch, true) : null;
            return proof ? proof.id : null;
        });
    }

    /** The same switch for the signed-in person's own OpenVibe.Live channel, without a code: the owner is the channel's user
     *  id in the live context (ctx_channels.user_id, server/live-context.js), read again and locked in the write's own
     *  transaction. A moderator, staff or a name that looks alike is never the owner. The row's claim_id is 0: no code. */
    async function setOwnChannel(userId, channelId, on) {
        const uid = Number(userId), cid = Number(channelId);
        if (!Number.isSafeInteger(uid) || uid <= 0 || !Number.isSafeInteger(cid) || cid <= 0) return { ok: false, error: 'claim' };
        return switchRoom(OWN_CHANNELS, String(cid), on, async () => {
            if (!await database.get('SELECT id FROM ctx_channels WHERE id = ? AND user_id = ? FOR UPDATE', [cid, uid])) return null;
            // Out: a person's AI note the job is writing now lands before the press, or sees it (server/ai/out-channel-notes.js).
            if (!on) await require('../ai/out-channel-notes').lockPress(database);
            return 0;
        }, () => forgetChannelAi(uid));
    }

    // Out: what the AI made of the channel's lines goes at once, as it does for a channel on another platform (#1309): its
    // summary (overview, memory, topics, the moments its next run is shown) and its timeline. Under the summary's lock
    // (forget-words.js), so a summary the job began before the press and saves after it writes nothing (chat-ai.js
    // _saveSummary reads the channel as out). Back in, its next run makes a new one from the lines it may read.
    async function forgetChannelAi(channelUserId) {
        await forgetWords.lock(database, 'channel', channelUserId);
        await database.run(`UPDATE chat_ai_summaries SET overview = '', memory_json = '', timeline_json = '[]', topics_json = '[]', people = 0,
            window_message_count = 0, last_message_id = 0 WHERE scope = 'channel' AND subject_id = ?`, [channelUserId]);
        await database.run("DELETE FROM chat_timeline_events WHERE scope = 'channel' AND subject_id = ?", [channelUserId]);
    }

    async function switchRoom(pf, ch, on, proofOf, whenOut = async () => {}) {
        const out = await database.transaction(async () => {
            const claimId = await proofOf(pf, ch);
            if (claimId == null) return { ok: false, error: 'claim' };
            const r = on
                ? await database.run('UPDATE archive_room_offs SET on_at = ? WHERE platform = ? AND channel = ? AND on_at IS NULL', [iso(Math.ceil(now() / 1000) * 1000), pf, ch])
                : await database.run(`INSERT INTO archive_room_offs (claim_id, platform, channel, off_at) VALUES (?, ?, ?, ?)
                    ON CONFLICT (platform, channel) WHERE on_at IS NULL DO NOTHING`, [claimId, pf, ch, iso(Math.floor(now() / 1000) * 1000)]);
            if (!on && r.changes) await whenOut();
            return { ok: true, count: r.changes ? 1 : 0 };
        });
        if (out.count) require('./pages').invalidateSitemap();
        return out;
    }

    /** The name's identity and counts in the public log, its labelled chat copies counted with it. */
    const person = (platform, key) => archive.person(key, { platform, personLabels: labelsOf(platform, key) });

    return { state, lines, person, remove, undo, batches, logOffSince, setLog, roomOffSince, setRoom, setOwnChannel };
}

module.exports = { createMine, ownerOfKey, newKey, saidBy, relayNameOf, UNDO_MS };
