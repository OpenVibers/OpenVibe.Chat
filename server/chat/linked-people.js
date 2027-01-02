'use strict';
/**
 * One person, known everywhere (design "One system", idea 7), the part people see: a line from Twitch, Kick or YouTube
 * whose writer linked that account on OpenVibe and switched "Show as me in stream chats" on shows as them, with the
 * platform's mark beside the name. Off unless CHAT_LINKED_PEOPLE, with the lines of OpenRestream on (CHAT_OPENRE_LINES:
 * they carry the platform's own id of each writer).
 *
 *   Network answers POST /internal/identity/linked-people { platform, accounts: [{ id }] } (capability
 *   network.identity.linked.read, 100 accounts a call) with one entry for each account, in order: null, or
 *   { subject, username, display_name, avatar_url }. It knows an account by the platform's id only, so a name somebody
 *   else took over on the platform is somebody else here too. A line without an id is never asked about.
 *   Asked in batches: the accounts of the lines that came within WAIT_MS go in one request for each platform. A line never
 *   waits: it goes out as today, and a `line-person` frame with its id follows once the answer is there (at once when it is
 *   known already). The line keeps its place: only its name and picture change.
 *   An answer is kept 10 minutes. A person's answer older than a minute is asked again on their next line (the line still
 *   shows them), so a switch turned off shows within a minute even without the event; the event
 *   network.identity.linked_person.changed { platform, account_hash } asks again at once. When the answer differs from
 *   what the lines show, those lines follow: back to the platform's name, or the new name.
 *   Network away or an answer that cannot be read: nobody new is anybody for a minute, and a line the event asked about
 *   goes back to the platform's name. The line stays the platform's (source_platform, no user id), so none of the person's
 *   rights here act from there; what follows from who wrote it (the count, a ban's hold, the log's link) is ./linked-acts.js.
 *   Lines a page loads carry the person when it is known (forRows). No name or id is written to the console.
 */
const crypto = require('crypto');
const config = require('../config');
const auth = require('../net/service-auth');
const acts = require('./linked-acts');

const PLATFORMS = new Set(['twitch', 'kick', 'youtube']);
const KEEP_MS = 10 * 60_000;
const AWAY_MS = 60_000;
const MAX = 100;              // accounts in one request (Network's limit)
const LINES = 50;             // shown lines remembered for one account: their ids go with a change
const STREAMS = 20;           // rooms remembered for one account: a change goes to each, and to Global
const tuning = { waitMs: 250, checkMs: 60_000 };
const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const known = new Map();      // `${platform}:${id}` -> { person, at }
const shown = new Map();      // key -> { person, lines: [{ messageId, streamId, name }], streams: Map(streamId -> name) }
const waiting = new Map();    // key -> { platform, id, lines, recheck }
const asking = new Set();     // keys whose answer is on its way
const gens = new Map();       // key -> how many events came for it: an answer asked before the latest one is asked again
let timer = null;
let server = null;            // the chat server the waiting lines go to
let awayUntil = 0;
let lastWarn = '';
// The account as the browsers know it: a mark that stands for one platform account in this process and says nothing of it
// (keyed with a secret of this process, so the platform's id cannot be worked back from it). Each line-person frame carries
// it, the page stamps it on the lines, and a change gives every line of that account the page keeps the new look, not only
// the LINES whose ids Chat remembers (a busy writer's 51st line back on Global follows the rename too).
const MARK_KEY = crypto.randomBytes(32);
const markOf = (key) => crypto.createHmac('sha256', MARK_KEY).update(key).digest('hex').slice(0, 32);

const on = () => !!(config.events.linkedPeople && config.events.openreLines);
const str = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max;
const same = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);
const cap = (map, n) => { while (map.size > n) map.delete(map.keys().next().value); };

function clean(p) {
    if (!p || typeof p !== 'object' || !SUBJECT_RE.test(String(p.subject || '')) || !str(p.username, 80)) return null;
    return { subject: p.subject, username: p.username, display_name: str(p.display_name, 120) ? p.display_name : null,
        avatar_url: str(p.avatar_url, 500) && /^https:\/\/[^\s"')]+$/.test(p.avatar_url) ? p.avatar_url : null };
}

async function ask(platform, ids) {
    const headers = await auth.headers('openvibe.network', 'network.identity.linked.read');
    const res = await fetch(`${config.networkInternalUrl}/internal/identity/linked-people`, { method: 'POST',
        headers: { ...headers, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify({ platform, accounts: ids.map((id) => ({ id })) }), signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`answered ${res.status}`);
    const data = await res.json().catch(() => null);
    if (!data || !Array.isArray(data.people) || data.people.length !== ids.length) throw new Error('answered without its people');
    return data.people.map(clean);
}

/**
 * The lines' rooms are told who wrote them: the stream's room and Global (person null: the platform's name again). `every`
 * (a change of the person): each room the account wrote in is told, and the page gives all its lines of that account the
 * new look, beyond the ids sent.
 */
function tell(chatServer, key, platform, lines, person, streams = null) {
    const byStream = new Map();
    if (streams) for (const [streamId, name] of streams) byStream.set(streamId, { ls: [], name });
    for (const l of lines) { const b = byStream.get(l.streamId) || { ls: [] }; b.ls.push(l); b.name = l.name; byStream.set(l.streamId, b); }
    for (const [streamId, { ls, name }] of byStream) {
        const frame = { type: 'line-person', ids: ls.map((l) => l.messageId), account: markOf(key), ...(streams ? { every: true } : {}), person,
            ...(person ? { as: { platform, name } } : {}) };
        chatServer.broadcastToChannelRoom(null, streamId, frame).catch(() => {});
        chatServer.forwardToGlobal(streamId, frame).catch(() => {});
    }
}

function answered(chatServer, key, w, person) {
    const s = shown.get(key);
    if (s && !same(s.person, person)) {
        tell(chatServer, key, w.platform, s.lines, person, s.streams);
        if (person) s.person = person; else shown.delete(key);
    }
    if (!person || !w.lines.length) return;
    const now = shown.get(key) || { person, lines: [], streams: new Map() };
    now.lines = [...now.lines, ...w.lines].slice(-LINES);
    for (const l of w.lines) { now.streams.delete(l.streamId); now.streams.set(l.streamId, l.name); }
    cap(now.streams, STREAMS);
    shown.delete(key); shown.set(key, now); cap(shown, 2000);
    // What follows from who wrote them (linked-acts.js: the count, a ban's hold, the log's link), then the look of those
    // still shown, unless the answer changed meanwhile (then its own frame went out already).
    acts.arrived(chatServer, { platform: w.platform, id: w.id, person, lines: w.lines }).then((ls) => {
        const cur = shown.get(key);
        if (ls.length && cur && same(cur.person, person)) tell(chatServer, key, w.platform, ls, person);
    }, () => {});
}

async function flush(chatServer) {
    timer = null;
    const batches = [];
    const byPlatform = new Map();
    for (const [key, w] of waiting) {
        let b = byPlatform.get(w.platform);
        if (!b || b.length >= MAX) { b = []; byPlatform.set(w.platform, b); batches.push(b); }
        w.gen = gens.get(key) || 0;
        b.push([key, w]);
    }
    waiting.clear();
    await Promise.all(batches.map(async (batch) => {
        let people;
        for (const [key] of batch) asking.add(key);
        try { people = await ask(batch[0][1].platform, batch.map(([, w]) => w.id)); } catch (err) {
            awayUntil = Date.now() + AWAY_MS;
            if (err.message !== lastWarn) { lastWarn = err.message; console.warn(`[LinkedPeople] Network not asked: ${err.message}`); }
            for (const [key, w] of batch) { asking.delete(key); if (w.recheck) answered(chatServer, key, w, null); }
            return;
        }
        lastWarn = '';
        const at = Date.now(), settled = [];
        batch.forEach(([key, w], i) => {
            asking.delete(key);
            if ((gens.get(key) || 0) !== w.gen) return wait(chatServer, key, w.platform, w.id, w.lines, true);
            known.delete(key); known.set(key, { person: people[i], at });
            settled.push([w.id, people[i]]);
            answered(chatServer, key, w, people[i]);
        });
        cap(known, 20_000);
        await acts.answered(batch[0][1].platform, settled);
    }));
}

function wait(chatServer, key, platform, id, lines, recheck = false) {
    const w = waiting.get(key) || { platform, id, lines: [], recheck: false };
    w.lines.push(...lines);
    w.recheck = w.recheck || recheck;
    waiting.set(key, w);
    server = chatServer;
    if (!timer) { timer = setTimeout(() => flush(chatServer).catch(() => {}), tuning.waitMs); if (timer.unref) timer.unref(); }
}

/** A line from an outside platform is in its room: it becomes its person once Network said who that is. Never awaited. */
function line(chatServer, { platform, id, name, messageId, streamId, text = '', logId = null, old = false, held = false }) {
    if (!on() || !chatServer || !PLATFORMS.has(platform) || !str(id, 100) || !Number(messageId) || !Number(streamId)) return;
    const key = `${platform}:${id}`, now = Date.now(), k = known.get(key);
    const l = { messageId: Number(messageId), streamId: Number(streamId), name: String(name || '').slice(0, 100), text: String(text || '').slice(0, 500), logId: Number(logId) || null, old: !!old, held: !!held };
    const fresh = k && now - k.at < KEEP_MS;
    if (fresh && k.person) answered(chatServer, key, { platform, id, lines: [l] }, k.person);
    if ((fresh && (!k.person || now - k.at < tuning.checkMs)) || now < awayUntil || waiting.size >= 5000) return;
    wait(chatServer, key, platform, id, fresh && k.person ? [] : [l]);
}

/**
 * Before a line goes out: its writer is a linked person Network answered about already (the answer Chat shows them by) and
 * they are banned or timed out in that stream (./linked-acts.js). Then the line is saved held and nobody but who moderates
 * there has it. Never asks Network and never waits for it: an account not known yet is not held here (its line goes out,
 * and linked-acts.js takes it back once the answer says who it is). Never throws.
 */
async function heldBefore({ platform, id, streamId }) {
    if (!on() || !PLATFORMS.has(platform) || !str(id, 100) || !Number(streamId)) return false;
    const k = known.get(`${platform}:${id}`);
    if (!k || !k.person || Date.now() - k.at >= KEEP_MS) return false;
    return acts.bannedHere(k.person, Number(streamId)).catch(() => false);
}

/**
 * network.identity.linked_person.changed: that account is asked again at once; its lines follow the answer. An account only
 * the log still links (this process never saw its lines: a restart) is asked too, so its log rows follow as well.
 */
async function changed(chatServer, platform, hash) {
    if (!PLATFORMS.has(platform) || !/^[0-9a-f]{64}$/.test(String(hash || ''))) return 'ignored:payload';
    let outcome = 'unchanged';
    const seen = new Set();
    for (const key of new Set([...known.keys(), ...shown.keys(), ...waiting.keys(), ...asking])) {
        if (!key.startsWith(`${platform}:`) || crypto.createHash('sha256').update(key).digest('hex') !== hash) continue;
        known.delete(key); seen.add(key);
        const gen = (gens.get(key) || 0) + 1;
        gens.delete(key); gens.set(key, gen); cap(gens, 20_000);
        if (shown.has(key) && chatServer) wait(chatServer, key, platform, key.slice(platform.length + 1), [], true);
        outcome = 'forgotten';
    }
    for (const id of await acts.accountsOf(platform, hash)) {
        const key = `${platform}:${id}`;
        if (seen.has(key) || !chatServer) continue;
        wait(chatServer, key, platform, id, [], true);
        outcome = 'forgotten';
    }
    return outcome;
}

/**
 * Lines a page or a history answer carries (Global's rows): those of a linked person already known get `line_person`
 * ({ person, as }) to be drawn as them at once; the others are asked about as a new line is, and a `line-person` frame
 * follows. One read of the rows' platform ids (openre_lines, kept a day); never a request to Network while it waits.
 */
async function forRows(chatServer, rows) {
    if (!on() || !Array.isArray(rows)) return rows;
    const byId = new Map(rows.filter((m) => m && !m.user_id && PLATFORMS.has(m.source_platform) && Number(m.id)).map((m) => [Number(m.id), m]));
    if (!byId.size) return rows;
    let found = [];
    try { found = await require('../db/database').all('SELECT message_id, stream_id, platform, writer_id FROM openre_lines WHERE message_id = ANY(?) AND writer_id IS NOT NULL', [[...byId.keys()]]); } catch { return rows; }
    const now = Date.now();
    for (const f of found) {
        const m = byId.get(Number(f.message_id)), key = `${f.platform}:${f.writer_id}`, k = known.get(key);
        if (!m || m.source_platform !== f.platform) continue;
        const name = String(m.username || '').replace(/^\[[^\]]{1,20}\] /, '');
        if (k && now - k.at < KEEP_MS) { if (k.person) m.line_person = { person: k.person, as: { platform: f.platform, name } }; continue; }
        line(chatServer, { platform: f.platform, id: f.writer_id, name, messageId: m.id, streamId: f.stream_id, old: true });
    }
    return rows;
}

const TOPICS = ['network.identity.linked_person.changed'];
/** Tests: the waiting batch goes now (as when its WAIT_MS is over). */
const _flushNow = () => { if (timer) clearTimeout(timer); return flush(server); };
const _reset = () => { acts._reset(); known.clear(); shown.clear(); waiting.clear(); gens.clear(); asking.clear(); if (timer) clearTimeout(timer); timer = null; awayUntil = 0; };
module.exports = { line, heldBefore, changed, forRows, on, TOPICS, tuning, _flushNow, _reset };
