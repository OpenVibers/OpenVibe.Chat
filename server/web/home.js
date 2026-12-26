'use strict';
/**
 * The front page's real activity (openvibe.chat /): what Chat's own tables say happened, read once a minute and shared
 * by every visitor. Nothing here is made up and nothing is about one reader: counts of chat messages this week and the
 * people who wrote them, every message ever kept, the stream chats on OpenVibe.Live that were busiest this week (the
 * live ones first), and the public servers and rooms. A part that is empty is left out of the page.
 *
 * Only chat lines count (no system lines, commands, tips or sounds), never deleted or filtered ones, and never the
 * channel of a banned account, nor a line said in an unlisted stream. A person is counted once per week, by account or by
 * anonymous id. An unlisted stream is never live here (not in the count, not in the list).
 *
 *   activity() → { weekMessages, weekPeople, totalMessages, streams: [...], rooms: [...], servers: [...] }
 *   sections(activity, { app }) → the HTML pieces the page places around global chat; app (someone signed in): the
 *                                    lists as compact rows and Ask Vibe as one line, no introduction
 *   peopleLine(activity)            → "4 people this week" for the room's header, or ''
 */
const db = require('../db/database');
const { esc } = require('./layout');
const ui = require('./ui');
const { ICONS } = require('./icons');
const { isSubject } = require('../chat/references');
const { listedSql } = require('../live-context');

const TTL_MS = 60_000;
const WEEK_MS = 7 * 24 * 3600 * 1000;
const STREAMS_MAX = 8;
const USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/;

const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const n = (v) => Number(v || 0).toLocaleString('en-US');
const plural = (v, one, many) => `${n(v)} ${Number(v) === 1 ? one : many}`;

/** "3 hours ago" for a 'YYYY-MM-DD HH:MM:SS' UTC time. */
function ago(ts) {
    const t = Date.parse(/[TZ]/.test(String(ts)) ? String(ts) : `${String(ts).replace(' ', 'T')}Z`);
    if (!Number.isFinite(t)) return '';
    const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (s < 3600) return `${Math.max(1, Math.floor(s / 60))} min ago`;
    if (s < 86400) { const h = Math.floor(s / 3600); return `${h} hour${h === 1 ? '' : 's'} ago`; }
    const d = Math.floor(s / 86400);
    return `${d} day${d === 1 ? '' : 's'} ago`;
}

let cached = null;   // { at, value }
let running = null;

async function read() {
    const since = sqlTime(Date.now() - WEEK_MS);
    const chatLine = "m.message_type = 'chat' AND COALESCE(m.is_deleted, 0) = 0 AND COALESCE(m.is_filtered, 0) = 0";
    const week = await db.get(`SELECT COUNT(*) AS messages, COUNT(DISTINCT COALESCE(CAST(m.user_id AS text), m.anon_id)) AS people
        FROM chat_messages m WHERE m.timestamp >= ? AND ${chatLine}`, [since]) || {};
    const total = await db.get(`SELECT COUNT(*) AS n FROM chat_messages m WHERE ${chatLine}`) || {};
    // The stream chats on Live that people wrote in this week, by the channel's owner (channel_user_id). One entry per
    // owner account (its id), never per handle, and each carries the owner's Network subject for its link and face.
    // A line said in an unlisted stream is not counted, and an unlisted stream is not live here: only someone with its
    // link knows of it (Live #1887 says which; live-context.js listedSql).
    const unlistedLine = `EXISTS (SELECT 1 FROM ctx_streams s LEFT JOIN ctx_managed_streams ms ON ms.id = s.managed_stream_id
        WHERE s.id = m.stream_id AND NOT (${listedSql('s', 'ms')}))`;
    const busy = await db.all(`SELECT u.id, u.username, u.display_name, u.subject_id, COUNT(*) AS messages,
            COUNT(DISTINCT COALESCE(CAST(m.user_id AS text), m.anon_id)) AS people, MAX(m.timestamp) AS last
        FROM chat_messages m JOIN ctx_users u ON u.id = m.channel_user_id
        WHERE m.timestamp >= ? AND ${chatLine} AND COALESCE(m.is_global, 0) = 0 AND COALESCE(u.is_banned, 0) = 0 AND NOT ${unlistedLine}
        GROUP BY u.id, u.username, u.display_name, u.subject_id ORDER BY messages DESC LIMIT ?`, [since, STREAMS_MAX * 2]);
    const live = await db.all(`SELECT u.id, u.username, u.display_name, u.subject_id, s.title, s.started_at FROM ctx_streams s JOIN ctx_users u ON u.id = s.user_id
        LEFT JOIN ctx_managed_streams ms ON ms.id = s.managed_stream_id
        WHERE s.is_live = 1 AND COALESCE(u.is_banned, 0) = 0 AND ${listedSql('s', 'ms')} ORDER BY s.started_at DESC LIMIT ?`, [STREAMS_MAX]);
    const owner = (r) => ({ username: r.username, display_name: r.display_name || r.username, subject: isSubject(r.subject_id) ? r.subject_id : null });
    const byOwner = new Map();
    for (const r of live) {
        if (!USERNAME_RE.test(String(r.username || '')) || byOwner.has(r.id)) continue;
        byOwner.set(r.id, { ...owner(r), live: true, title: r.title || null, messages: 0, people: 0, last: null });
    }
    for (const r of busy) {
        if (!USERNAME_RE.test(String(r.username || ''))) continue;
        const row = byOwner.get(r.id) || { ...owner(r), live: false, title: null };
        byOwner.set(r.id, { ...row, messages: Number(r.messages) || 0, people: Number(r.people) || 0, last: r.last || null });
    }
    // Live ones first, then by messages; a quiet channel that is not live (one or two lines) is not a "busy chat".
    const streams = [...byOwner.values()].filter((s) => s.live || s.messages >= 3)
        .sort((a, b) => (Number(b.live) - Number(a.live)) || (b.messages - a.messages)).slice(0, STREAMS_MAX);
    let rooms = [];
    let servers = [];
    try { rooms = (await require('../rooms/rooms').list(null, { limit: 6 })).public.filter(Boolean); } catch { rooms = []; }
    try { servers = (await require('../rooms/servers').list(null, { limit: 6 })).public.filter(Boolean); } catch { servers = []; }
    return {
        weekMessages: Number(week.messages) || 0, weekPeople: Number(week.people) || 0, totalMessages: Number(total.n) || 0,
        streams, rooms, servers,
    };
}

/** The activity, at most a minute old; a failed read gives the last good one, or an empty one (the parts hide). */
async function activity() {
    if (cached && Date.now() - cached.at < TTL_MS) return cached.value;
    if (!running) {
        running = read().then((value) => { cached = { at: Date.now(), value }; return value; })
            .catch(() => (cached ? cached.value : { weekMessages: 0, weekPeople: 0, totalMessages: 0, streams: [], rooms: [], servers: [] }))
            .finally(() => { running = null; });
    }
    return running;
}

const LIVE = 'https://openvibe.live';

/** Questions and answers, each true of what runs today (the page shows them; the FAQPage JSON-LD repeats them). */
const FAQ = [
    { q: 'Do I need an account to read?', a: 'No. Global chat, public rooms and public servers read without an account. As a guest you can also write in global chat and in stream chats that allow guests, 20 messages a day. Sign in with your free OpenVibe account, the same one every OpenVibe site uses, to post in rooms and servers, send messages and keep chatting.' },
    { q: 'How do I start a server?', a: 'Sign in, open Servers and give it a name. It starts with text and voice channels; add more, give people roles, and share an invite link. A server can be public or private.' },
    { q: 'What is Vibe?', a: 'OpenVibe\'s own assistant, free with your account: it searches the web and all of OpenVibe, reads pages and pictures you share, remembers what you ask it to, and sets up work that runs every day for you. Your chats with it are private.' },
    { q: 'What are AI members?', a: 'An AI you add to a room or channel, with a name, a persona and a memory of that room. It answers when someone writes its @name, with OpenVibe\'s model, one from your own AI key, or a model on your own computer.' },
    { q: 'Can Vibe use my own model?', a: 'Yes. Under Your AI key in your settings, add a key from OpenAI, Anthropic or any OpenAI-compatible provider, or choose a model on your own computer (Ollama, LM Studio or llama.cpp through the OpenVibe Link: free, and no port is opened), then tick Vibe thinks with it too. Its answers then have no daily limit.' },
    { q: 'Can I send pictures?', a: 'Yes, in rooms and server channels. A picture goes to OpenVibe.Pics as yours, with its hidden location and camera details removed, and shows inline in the conversation.' },
    { q: 'How many people fit in a call?', a: 'Up to eight in a voice or video call, with mute, camera and kick controls. Call one person from your messages, or open a call room.' },
    { q: 'Who can message me?', a: 'You decide in your settings who may start a conversation with you and whether group conversations may add you. You can block anyone from a conversation.' },
];

/**
 * The numbers under the heading: only those that are known and say something, at most three so they sit in one row on
 * a phone (a fourth wrapped onto a row of its own). Streams live now lead when there are any; public servers count
 * from three ("1 public server" undersold the place).
 */
function stats(a) {
    const live = a.streams.filter((s) => s.live).length;
    const items = [
        live ? [n(live), live === 1 ? 'stream live now' : 'streams live now'] : null,
        a.weekMessages ? [n(a.weekMessages), 'messages this week'] : null,
        a.weekPeople ? [n(a.weekPeople), 'chatting this week'] : null,
        a.totalMessages ? [n(a.totalMessages), 'messages in all'] : null,
        a.servers.length >= 3 ? [n(a.servers.length), 'public servers'] : null,
    ].filter(Boolean).slice(0, 3);
    if (!items.length) return '';
    return `<dl class="oc-stats">${items.map(([v, l]) => `<div><dt>${esc(l)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>`;
}

/** One place in a compact list: its mark, the name with a badge, one muted line. */
const row = (href, name, mark, badge, sub) => `<li class="oc-row"><a href="${href}">${mark}<span class="oc-row-main"><span class="oc-row-top"><strong>${esc(name)}</strong>${badge}</span><span class="oc-row-sub">${sub}</span></span></a></li>`;
const listSection = (id, title, more, rows) => `<section class="oc-home-sec oc-home-list" aria-labelledby="${id}"><div class="oc-home-head"><h2 id="${id}" class="oc-list-head">${title}</h2>${more}</div><ul class="oc-list">${rows.join('')}</ul></section>`;

const streamPersonName = (stream) => stream.display_name || '@' + stream.username;
/**
 * A stream chat's channel page on Live, by its owner's immutable subject (/u/<subject>, the same link Global's "said
 * in" chip and a mention's notice use), so the link still opens that person's channel after a rename and never a
 * later owner of the old name. /@name is the fallback only for an owner the projection has no subject for.
 */
const streamHref = (stream) => (isSubject(stream.subject) ? `${LIVE}/u/${stream.subject}` : `${LIVE}/@${esc(stream.username)}`);

function streamsSection(a, app) {
    if (!a.streams.length) return '';
    if (app) {
        return listSection('oc-h-streams', 'Stream chats', `<a href="${LIVE}/">Who is live</a>`, a.streams.map((s) => row(streamHref(s), streamPersonName(s), ui.initials(streamPersonName(s), null, { subject: s.subject || '' }), s.live ? '<span class="oc-badge oc-badge-live">Live</span>' : '',
            s.live && s.title ? esc(s.title) : `${s.messages ? `${plural(s.messages, 'message', 'messages')} this week` : ''}${s.last ? `${s.messages ? ' · ' : ''}last ${esc(ago(s.last))}` : ''}`)));
    }
    const item = (s) => `<li><a class="oc-stream" href="${streamHref(s)}"><span class="oc-stream-name"><strong>${esc(streamPersonName(s))}</strong>${s.live ? ' <span class="oc-badge oc-badge-live">Live now</span>' : ''}</span>
<span class="oc-muted">${s.live && s.title ? `${esc(s.title)}${s.messages ? ' · ' : ''}` : ''}${s.messages ? `${plural(s.messages, 'message', 'messages')} from ${plural(s.people, 'person', 'people')} this week` : ''}${s.last && !s.live ? ` · last ${esc(ago(s.last))}` : ''}</span></a></li>`;
    return `<section class="oc-home-sec" aria-labelledby="oc-h-streams"><div class="oc-home-head"><h2 id="oc-h-streams">Stream chats on OpenVibe.Live</h2><a href="${LIVE}/">Who is live</a></div>
<p class="oc-muted">Every channel on OpenVibe.Live has its own chat, run by OpenVibe.Chat. The busiest this week:</p>
<ul class="oc-streams" role="list">${a.streams.map(item).join('')}</ul></section>`;
}

/** The public servers and the public rooms, one part each: on a phone each is a chip of its own. */
function serversSection(a, app) {
    if (!a.servers.length) return '';
    if (app) {
        return listSection('oc-h-servers', 'Public servers', '<a href="/servers">All</a>', a.servers.map((s) => row(`/s/${esc(s.slug)}`, s.name, ui.serverMark(s), s.official ? '<span class="oc-badge oc-badge-official">official</span>' : '', esc(s.description || plural(s.members, 'member', 'members')))));
    }
    const servers = a.servers.map((s) => `<li><a class="oc-stream" href="/s/${esc(s.slug)}"><span class="oc-stream-name"><strong>${esc(s.name)}</strong>${s.official ? ' <span class="oc-badge oc-badge-official">official</span>' : ''}</span><span class="oc-muted">${esc(s.description || plural(s.members, 'member', 'members'))}</span></a></li>`);
    return `<section class="oc-home-sec" aria-labelledby="oc-h-servers"><div class="oc-home-head"><h2 id="oc-h-servers">Public servers</h2><a href="/servers">All servers</a></div><ul class="oc-streams" role="list">${servers.join('')}</ul></section>`;
}

function roomsSection(a, app) {
    if (!a.rooms.length) return '';
    if (app) {
        return listSection('oc-h-rooms', 'Public rooms', '<a href="/rooms">All</a>', a.rooms.map((r) => row(`/r/${esc(r.slug)}`, r.name, ui.initials(r.name), '', `${esc(r.topic || plural(r.members, 'member', 'members'))}${r.last_message_at ? ` · last ${esc(ago(r.last_message_at))}` : ''}`)));
    }
    const rooms = a.rooms.map((r) => `<li><a class="oc-stream" href="/r/${esc(r.slug)}"><span class="oc-stream-name"><strong>${esc(r.name)}</strong></span><span class="oc-muted">${esc(r.topic || plural(r.members, 'member', 'members'))}${r.last_message_at ? ` · last ${esc(ago(r.last_message_at))}` : ''}</span></a></li>`);
    return `<section class="oc-home-sec" aria-labelledby="oc-h-rooms"><div class="oc-home-head"><h2 id="oc-h-rooms">Public rooms</h2><a href="/rooms">All rooms</a></div><ul class="oc-streams" role="list">${rooms.join('')}</ul></section>`;
}

/** Ask Vibe from the front page: the question opens a new Vibe chat with it in the box (never sent for you). */
function vibeSection(app) {
    if (app) {
        return `<section class="oc-home-sec oc-vibe-mini" aria-labelledby="oc-h-vibe"><h2 id="oc-h-vibe" class="oc-sr">Ask Actor</h2>
<form class="oc-find oc-vibe-ask" action="/vibe" method="get" role="search">${ICONS.spark}<label for="oc-vibe-q" class="oc-sr">Ask Actor</label><input id="oc-vibe-q" name="ask" type="text" maxlength="1200" placeholder="Ask Actor anything" autocomplete="off" enterkeyhint="go" required><button type="submit" class="oc-send" aria-label="Ask Vibe" title="Ask Vibe">${ICONS.send}</button></form></section>`;
    }
    return `<section class="oc-home-sec oc-vibe-card" aria-labelledby="oc-h-vibe"><h2 id="oc-h-vibe">Ask Actor, your agent</h2>
<p class="oc-muted">Free with your account. It searches the web and all of OpenVibe, reads the pages and pictures you share, remembers what you ask it to, and sets up work that runs every day for you. Your chats with it are private.</p>
<form class="oc-vibe-ask" action="/vibe" method="get" role="search"><label for="oc-vibe-q" class="oc-sr">Ask Actor</label><input id="oc-vibe-q" name="ask" type="text" maxlength="1200" placeholder="Ask Actor anything" autocomplete="off" enterkeyhint="go" required><button type="submit" class="oc-button">Ask</button></form></section>`;
}

function stepsSection() {
    const steps = [
        ['Sign in once', 'Your OpenVibe account works on every OpenVibe site, and your chat settings follow it.'],
        ['Start a server or a room', 'Name it, add text and voice channels, and choose public or invite only.'],
        ['Bring people in', 'Share an invite link, give people roles, add an AI member, or start a call.'],
    ];
    return `<section class="oc-home-sec" aria-labelledby="oc-h-how"><h2 id="oc-h-how">How it works</h2><ol class="oc-steps">${steps.map(([t, d]) => `<li><h3>${esc(t)}</h3><p>${esc(d)}</p></li>`).join('')}</ol></section>`;
}

/** The questions: the heading sits in the fold that holds them, so the fold's summary names the part. */
function faqSection() {
    return `<section class="oc-home-sec" aria-labelledby="oc-h-faq"><div class="oc-faq">${FAQ.map((f) => `<details><summary>${esc(f.q)}</summary><p>${esc(f.a)}</p></details>`).join('')}</div></section>`;
}

function moreSection() {
    const more = [
        [LIVE, 'OpenVibe.Live', 'Go live from your browser, and chat with your viewers.'],
        ['https://openvibe.community', 'OpenVibe.Community', 'Forums and pastes for longer conversations.'],
        ['https://openvibe.pics', 'OpenVibe.Pics', 'Where the pictures you send in chat live.'],
        ['https://openvibe.games', 'OpenVibe.Games', 'Games to play with the people you chat with.'],
    ];
    return `<section class="oc-home-sec" aria-labelledby="oc-h-more"><ul class="oc-more" role="list">${more.map(([href, name, text]) => `<li><a href="${href}/"><strong>${esc(name)}</strong><span>${esc(text)}</span></a></li>`).join('')}</ul></section>`;
}

/** Everything around global chat: the numbers, Ask Vibe, then stream chats, servers and rooms, how it works, questions, more. */
function sections(a, { app = false } = {}) {
    return {
        stats: app ? '' : stats(a), vibe: vibeSection(app), streams: streamsSection(a, app),
        servers: serversSection(a, app), rooms: roomsSection(a, app),
        steps: app ? '' : stepsSection(), faq: app ? '' : faqSection(), more: app ? '' : moreSection(),
    };
}

/** The room's header line for someone signed in: how many people wrote this week. */
const peopleLine = (a) => (a.weekPeople ? ` · ${plural(a.weekPeople, 'person', 'people')} this week` : '');

module.exports = { activity, sections, peopleLine, FAQ, _reset: () => { cached = null; } };
