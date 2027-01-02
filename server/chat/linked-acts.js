'use strict';
/**
 * One person, known everywhere (design "One system", idea 7), the part that acts. ./linked-people.js says who wrote a
 * Twitch, Kick or YouTube line; once it did, this module handles what follows from that:
 *
 *   counts   the line earns them what a line they type here earns: Live's chat bonus (ctx.effects.chatMessage with award,
 *            under Live's own limit of once a minute, keyed by the minute). It counts once for each line, and once for the
 *            same words said in two places within a minute (a multistream shows their Twitch and their YouTube line).
 *            Only the award goes to Live: never the words or the channel. So no Element press, no AI viewer and no
 *            PowerChat acts on it as them, and no command runs with their rights (the line stays the platform's).
 *   bans     when the person is banned or timed out in that stream (or everywhere), the line is held there, as a held
 *            line is (./held-lines.js). It leaves the room and Global for everybody, and the streamer and their
 *            moderators see it in red with Show and Delete. It counts for nothing. When Network's answer about the
 *            account is in hand already, the line is held before it goes out (bannedHere), so nobody else ever has it;
 *            only the first line of an account not known yet goes out before the answer, and is taken back then.
 *   the log  the line's chat log row links to the person (relay_log_people) while Network shows the link. The row itself
 *            stays as the line came. A switch-off, a link that lapsed or an account deletion takes the link away, so
 *            the log's pages stop naming them at their next read.
 * Nothing here writes a name, an id or words to the console.
 */
const crypto = require('crypto');
const db = require('../db/database');
const ctx = require('../live-context');

const SAME_MS = 60_000;
const said = new Map();      // sha256(subject, words) -> when they last counted
const counted = new Set();   // chat line ids that counted already (a redelivered line counts once)
const cap = (c, n) => { while (c.size > n) { const first = c.keys().next().value; c.delete(first); } };
const hashOf = (platform, id) => crypto.createHash('sha256').update(`${platform}:${id}`).digest('hex');
const words = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
const warn = (what, err) => console.warn(`[LinkedPeople] ${what}: ${err && err.message}`);

async function banned(user, streamId) {
    return !!user && (Number(user.is_banned) === 1 || user.is_banned === true || ctx.isUserBanned(user.id, streamId));
}

/** Before their line goes out (./linked-people.js heldBefore): is this person banned or timed out in that stream? */
async function bannedHere(person, streamId) {
    const user = person && await ctx.getUserBySubject(person.subject).catch(() => null);
    return banned(user, streamId);
}

/** Held in their stream's room, as a held line is: gone for everybody there and on Global, in red for who moderates. */
async function hold(chatServer, lines) {
    const byStream = new Map();
    for (const l of lines) byStream.set(l.streamId, [...(byStream.get(l.streamId) || []), l.messageId]);
    for (const [streamId, ids] of byStream) {
        const stream = await ctx.getStreamById(streamId).catch(() => null);
        const room = (stream && Number(stream.user_id)) || null;
        await require('./held-lines').hold(ids, 'banned');
        await chatServer.takeOff(ids, { why: 'banned', user_id: null, anon_id: null, room }, { channelUserId: room, streamId });
    }
}

function count(user, person, l) {
    if (counted.has(l.messageId)) return;
    counted.add(l.messageId); cap(counted, 5000);
    const key = crypto.createHash('sha256').update(`${person.subject}\n${words(l.text)}`).digest('hex'), now = Date.now();
    if (now - (said.get(key) || 0) < SAME_MS) return;
    said.delete(key); said.set(key, now); cap(said, 5000);
    ctx.effects.chatMessage({ award: true, ai: false, powerchat: false, stream_id: l.streamId, user_id: Number(user.id) }).catch(() => {});
}

/** Their log rows name them from now on (while the link is shown). */
async function link(platform, id, person, lines) {
    const logs = [...new Set(lines.map((l) => Number(l.logId)).filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (!logs.length) return;
    await db.run(`INSERT INTO relay_log_people (log_id, platform, account_id, account_hash, subject_id, username, linked_at)
        SELECT x, ?, ?, ?, ?, ?, ? FROM unnest(?::bigint[]) AS x WHERE EXISTS (SELECT 1 FROM relay_log WHERE id = x)
        ON CONFLICT (log_id) DO UPDATE SET subject_id = excluded.subject_id, username = excluded.username, linked_at = excluded.linked_at`,
    [platform, String(id), hashOf(platform, id), person.subject, person.username, Date.now(), logs]).catch((err) => warn('log link not kept', err));
}

/**
 * Lines of a linked person that just became them (in one stream or several) → those still shown. A banned or timed-out
 * person's are held instead. Never throws: the look of a line does not wait on the rest.
 */
async function arrived(chatServer, { platform, id, person, lines }) {
    await link(platform, id, person, lines);
    const user = await ctx.getUserBySubject(person.subject).catch(() => null);
    const held = [], shown = [];
    // A line a page loaded (`old`) only takes their look: it counted, or was held, when it came. A line held before it went
    // out (`held`, ./linked-people.js heldBefore) is held already: nobody had it, and it counts for nothing.
    for (const l of lines) if (!l.held) (!l.old && await banned(user, l.streamId) ? held : shown).push(l);
    if (held.length) await hold(chatServer, held).catch((err) => warn('lines not held', err));
    if (user) for (const l of shown) if (!l.old) count(user, person, l);
    return shown;
}

/**
 * Network answered about these accounts of one platform ([id, person|null]): a link it does not show any more leaves the log,
 * and a rename reaches it. Not called when Network could not be asked: then the links stay as they were.
 */
async function answered(platform, entries) {
    const gone = entries.filter(([, p]) => !p).map(([id]) => String(id));
    if (gone.length) await db.run('DELETE FROM relay_log_people WHERE platform = ? AND account_id = ANY(?)', [platform, gone]).catch((err) => warn('log links not cleared', err));
    for (const [id, p] of entries) {
        if (p) await db.run('UPDATE relay_log_people SET subject_id = ?, username = ? WHERE platform = ? AND account_id = ? AND (subject_id <> ? OR username <> ?)',
            [p.subject, p.username, platform, String(id), p.subject, p.username]).catch((err) => warn('log link not renamed', err));
    }
}

/** The platform's ids of the accounts the log links that carry this account_hash (the event's name for an account). */
async function accountsOf(platform, hash) {
    const rows = await db.all('SELECT DISTINCT account_id FROM relay_log_people WHERE platform = ? AND account_hash = ?', [platform, hash]);
    return rows.map((r) => r.account_id).filter((x) => hashOf(platform, x) === hash);
}

const _reset = () => { said.clear(); counted.clear(); };
module.exports = { arrived, answered, accountsOf, bannedHere, hashOf, _reset };
