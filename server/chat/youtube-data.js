'use strict';
/**
 * A YouTube video's numbers on its link card (the owner, 12-28: "why isnt there … view count / description / comments … when
 * people link youtube"). oEmbed (link-previews.js) gives a title and a channel only; YouTube's Data API v3 gives the rest:
 *
 *   videos.list          1 unit  title, channel, length, when it came out, views, likes, comments, a live stream's viewers
 *   commentThreads.list  1 unit  the top comments (order=relevance), only when somebody opens the card (link-details)
 *
 * Off without YOUTUBE_API_KEY: then every card is exactly the oEmbed one. The key is put on the server by hand; it travels
 * in the x-goog-api-key header, never in an address, a log line or an error text. Every call goes to one fixed origin through
 * link-previews' guarded fetch (egress-checked, https, no redirect, 4 s, a small answer cap).
 *
 * Quota: YouTube gives 10,000 units a day and starts again at midnight Pacific time. We spend at most YOUTUBE_DAILY_UNITS
 * (8000) of them, counted in youtube_api_units per Pacific day; spent, a card is the oEmbed one again and nobody sees an
 * error. A quota or key error from YouTube rests the API for an hour. Twenty lines asking for one video at once are one call.
 *
 * What we keep (YouTube API Services Developer Policies III.E.4, data read with a key = Non-Authorized Data): a video's
 * answer lives in youtube_videos at most 30 days, then it is deleted (a card falls back to oEmbed). Its numbers are put on a
 * card only while they are under an hour old; an older card carries `details: true`, and opening it reads them again
 * (GET /api/chat/link-details), with `as_of`, the time they were read. Descriptions and comments are kept in this process
 * for an hour only. Nothing personal of ours is added: comments are YouTube's public text, never stored in the database.
 */
const db = require('../db/database');

const ORIGIN = 'https://youtube.googleapis.com/youtube/v3';
const NUMBERS_MS = 60 * 60_000;            // numbers on a card, and a description or comments, are kept an hour
const KEEP_MS = 30 * 86_400_000;           // anything from YouTube at most 30 days (III.E.4)
const REST_MS = 60 * 60_000;               // a quota or key error rests the API an hour
const MISS_MS = 10 * 60_000;
const MAX_ANSWER = 64 * 1024;
const MAX_ABOUT = 1500;
const MAX_COMMENT = 300;
const MAX_COMMENTS = 5;
const ID = /^[A-Za-z0-9_-]{11}$/;
const HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com']);
// Reasons YouTube gives for a used-up quota or a key it will not take (not commentsDisabled, which only says comments are off).
const REST_REASONS = new Set(['quotaExceeded', 'dailyLimitExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'keyInvalid',
    'keyExpired', 'accessNotConfigured', 'ipRefererBlocked', 'API_KEY_INVALID', 'API_KEY_SERVICE_BLOCKED', 'SERVICE_DISABLED',
    'RATE_LIMIT_EXCEEDED', 'RESOURCE_EXHAUSTED']);

let now = () => Date.now();
let restUntil = 0;
let spentDay = '';
let prunedAt = 0;
const memo = new Map();                    // id → { at, value } (value: the stored answer + its fetched_at, or null)
const comments = new Map();                // id → { at, value }
const inflight = new Map();                // 'v:id' | 'c:id' → promise

const key = () => String(process.env.YOUTUBE_API_KEY || '').trim();
const on = () => !!key();
const dailyUnits = () => { const n = parseInt(process.env.YOUTUBE_DAILY_UNITS, 10); return Number.isFinite(n) && n >= 0 ? n : 8000; };
const pacificDay = (at) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(at));
const text = (v, max) => require('./link-previews').textOf(v, max);
const count = (v) => { const n = Number(v); return v != null && v !== '' && Number.isSafeInteger(n) && n >= 0 ? n : null; };

/** The video id of a YouTube address (youtu.be, watch, shorts, live, embed; www., m., music.), or null. */
function videoIdOf(raw) {
    let u;
    try { u = new URL(String(raw || '')); } catch { return null; }
    if (u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    let id = null;
    if (host === 'youtu.be') id = u.pathname.split('/')[1];
    else if (HOSTS.has(host)) {
        if (u.pathname === '/watch') id = u.searchParams.get('v');
        else { const m = /^\/(?:shorts|live|embed)\/([^/]+)\/?$/.exec(u.pathname); id = m && m[1]; }
    }
    return id && ID.test(id) ? id : null;
}

/** ISO 8601 length ("PT1H2M3S", "P1DT2H") in seconds, or null (a live stream's "P0D"). */
function seconds(iso) {
    const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(String(iso || ''));
    if (!m) return null;
    const s = (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600 + (Number(m[3]) || 0) * 60 + (Number(m[4]) || 0);
    return s > 0 && s <= 360000 ? s : null;
}
const isoOf = (v) => { const t = Date.parse(String(v || '')); return Number.isFinite(t) ? new Date(t).toISOString() : null; };

/** A videos.list item as we keep it: a hidden like count or comments that are off are left out, never 0. */
function shape(item) {
    const sn = (item && item.snippet) || {};
    const st = (item && item.statistics) || {};
    const live = sn.liveBroadcastContent === 'live';
    const stats = {};
    for (const [name, field] of [['views', 'viewCount'], ['likes', 'likeCount'], ['comments', 'commentCount']]) {
        const n = count(st[field]);
        if (n != null) stats[name] = n;
    }
    const out = { title: text(sn.title, 120), by: text(sn.channelTitle, 80), about: text(sn.description, MAX_ABOUT), stats };
    if (/^UC[A-Za-z0-9_-]{22}$/.test(String(sn.channelId || ''))) out.by_url = `https://www.youtube.com/channel/${sn.channelId}`;
    const duration = seconds(item && item.contentDetails && item.contentDetails.duration);
    if (duration && !live) out.duration = duration;
    const published = isoOf(sn.publishedAt);
    if (published) out.published_at = published;
    if (live) {
        out.live = true;
        const viewers = count(item.liveStreamingDetails && item.liveStreamingDetails.concurrentViewers);
        if (viewers) out.viewers = viewers;
    }
    return out;
}

/** Why YouTube refused, as its reason names. */
function reasons(res) {
    let body = null;
    try { body = JSON.parse(String(res.body || '')); } catch { return []; }
    const e = (body && body.error) || {};
    return [...(Array.isArray(e.errors) ? e.errors : []), ...(Array.isArray(e.details) ? e.details : [])]
        .map((x) => x && x.reason).concat(e.status).filter(Boolean).map(String);
}

/** A unit of today's budget, counted in the database per Pacific day; false when it is spent (or cannot be counted). */
async function spend() {
    const day = pacificDay(now());
    if (spentDay === day) return false;
    const row = await db.get(`INSERT INTO youtube_api_units (day, units) VALUES (?, 1)
        ON CONFLICT (day) DO UPDATE SET units = youtube_api_units.units + 1 RETURNING units`, [day]).catch(() => null);
    if (row && Number(row.units) <= dailyUnits()) return true;
    spentDay = day;
    return false;
}

/** One API call: its JSON, { refused: [reasons] } for an answer that is not a 200, or null (resting, spent, unreachable). */
async function call(path, params) {
    if (!on() || now() < restUntil || !(await spend())) return null;
    const url = `${ORIGIN}/${path}?${new URLSearchParams(params)}`;
    let res = null;
    try {
        res = await require('./link-previews').fetchFollowing(url, { redirects: 0, anyStatus: true, maxBytes: MAX_ANSWER, headers: { 'x-goog-api-key': key(), accept: 'application/json' } });
    } catch { return null; }
    if (!res) return null;
    if (Number(res.status) !== 200) {
        const why = reasons(res);
        if (Number(res.status) === 429 || why.some((r) => REST_REASONS.has(r))) restUntil = now() + REST_MS;
        return { refused: why };
    }
    try { return JSON.parse(String(res.body || '')); } catch { return null; }
}

function once(name, load) {
    if (inflight.has(name)) return inflight.get(name);
    const p = load().finally(() => inflight.delete(name));
    inflight.set(name, p);
    return p;
}

async function prune() {
    if (now() - prunedAt < NUMBERS_MS) return;
    prunedAt = now();
    await db.run('DELETE FROM youtube_videos WHERE fetched_at < ?', [now() - KEEP_MS]).catch(() => {});
}

const parse = (row) => { try { return { ...JSON.parse(row.data), fetched_at: Number(row.fetched_at) }; } catch { return null; } };

/**
 * A video as we keep it ({ title, by, by_url, about, duration, published_at, stats, live, viewers, fetched_at }), read again
 * when it is an hour old. Resting or spent, what we still keep (under 30 days) is answered with its fetched_at; null without
 * a key, for a video YouTube does not have, or when nothing is kept.
 */
function video(id) {
    if (!on() || !ID.test(String(id || ''))) return Promise.resolve(null);
    const mem = memo.get(id);
    if (mem && now() - mem.at < (mem.value ? NUMBERS_MS : MISS_MS)) return Promise.resolve(mem.value);
    return once(`v:${id}`, async () => {
        const row = await db.get('SELECT data, fetched_at FROM youtube_videos WHERE video_id = ?', [id]).catch(() => null);
        const kept = row && now() - Number(row.fetched_at) < KEEP_MS ? parse(row) : null;
        if (kept && now() - kept.fetched_at < NUMBERS_MS) { memo.set(id, { at: kept.fetched_at, value: kept }); return kept; }
        const answer = await call('videos', { part: 'snippet,contentDetails,statistics,liveStreamingDetails', id,
            fields: 'items(snippet(publishedAt,channelId,title,description,channelTitle,liveBroadcastContent),contentDetails(duration),statistics(viewCount,likeCount,commentCount),liveStreamingDetails(concurrentViewers))' });
        if (!answer || answer.refused) return kept;
        const item = Array.isArray(answer.items) ? answer.items[0] : null;
        if (!item) {
            // Gone or private: what we kept of it goes too (III.E.4: a stored video is checked, and deleted when it is gone).
            await db.run('DELETE FROM youtube_videos WHERE video_id = ?', [id]).catch(() => {});
            memo.set(id, { at: now(), value: null });
            return null;
        }
        const value = { ...shape(item), fetched_at: now() };
        const { fetched_at, ...data } = value;
        await db.run(`INSERT INTO youtube_videos (video_id, data, fetched_at) VALUES (?, ?, ?)
            ON CONFLICT (video_id) DO UPDATE SET data = EXCLUDED.data, fetched_at = EXCLUDED.fetched_at`, [id, JSON.stringify(data), fetched_at]).catch(() => {});
        memo.set(id, { at: now(), value });
        if (memo.size > 2000) memo.delete(memo.keys().next().value);
        await prune();
        return value;
    });
}

/** The top comments (up to five, through the word filters chat lines go through), kept an hour; [] when comments are off. */
function topComments(id) {
    const mem = comments.get(id);
    if (mem && now() - mem.at < NUMBERS_MS) return Promise.resolve(mem.value);
    return once(`c:${id}`, async () => {
        const answer = await call('commentThreads', { part: 'snippet', videoId: id, order: 'relevance', textFormat: 'plainText', maxResults: '10',
            fields: 'items(snippet(topLevelComment(snippet(authorDisplayName,textDisplay,likeCount,publishedAt))))' });
        if (!answer) return mem ? mem.value : [];
        const { lineOk } = require('./global-standard');
        const { hateful } = require('./moderation-utils');
        const wordFilter = require('./word-filter');
        const list = [];
        for (const t of answer.refused ? [] : (Array.isArray(answer.items) ? answer.items : [])) {
            const c = (t && t.snippet && t.snippet.topLevelComment && t.snippet.topLevelComment.snippet) || {};
            const said = text(c.textDisplay, MAX_COMMENT);
            const by = text(c.authorDisplayName, 80);
            if (!said || !lineOk(said) || (by && hateful(by))) continue;
            const one = { by, text: wordFilter.check(said).filtered };
            const likes = count(c.likeCount);
            if (likes != null) one.likes = likes;
            const at = isoOf(c.publishedAt);
            if (at) one.published_at = at;
            list.push(one);
            if (list.length >= MAX_COMMENTS) break;
        }
        comments.set(id, { at: now(), value: list });
        if (comments.size > 500) comments.delete(comments.keys().next().value);
        return list;
    });
}

/** What GET /api/chat/link-details answers for a video: { about, comments, stats, as_of }, or null without a key. */
async function details(id) {
    if (!on()) return null;
    const v = await video(id);
    const list = v ? await topComments(id) : [];
    const wordFilter = require('./word-filter');
    return {
        about: v ? wordFilter.check(v.about || '').filtered : '',
        comments: list,
        stats: v ? v.stats || {} : {},
        as_of: v ? new Date(v.fetched_at).toISOString() : null,
    };
}

/**
 * Put what we keep of each YouTube video on its card, in place (one read for all of them): by, by_url, duration, published_at,
 * and its numbers while they are under an hour old; `details: true` where GET /api/chat/link-details can answer. Without a
 * key the cards are left exactly as they are.
 */
async function decorate(previews, { details: withDetails = true } = {}) {
    await prune();   // with or without a key: nothing from YouTube stays past 30 days
    if (!on() || !Array.isArray(previews) || !previews.length) return previews;
    const wanted = previews.map((p) => (p && p.kind === 'video' ? videoIdOf(p.url) : null));
    const ids = [...new Set(wanted.filter(Boolean))];
    if (!ids.length) return previews;
    const rows = await db.all(`SELECT video_id, data, fetched_at FROM youtube_videos WHERE video_id IN (${ids.map(() => '?').join(',')}) AND fetched_at >= ?`,
        [...ids, now() - KEEP_MS]).catch(() => []);
    const byId = new Map(rows.map((r) => [r.video_id, parse(r)]));
    previews.forEach((p, i) => {
        if (!wanted[i]) return;
        const v = byId.get(wanted[i]);
        if (v) {
            if (v.by) p.by = v.by;
            if (v.by_url) p.by_url = v.by_url;
            if (v.duration) p.duration = v.duration;
            if (v.published_at) p.published_at = v.published_at;
            if (now() - v.fetched_at < NUMBERS_MS) {
                p.stats = { ...v.stats };
                if (v.live) p.live = true;
                if (v.viewers) p.viewers = v.viewers;
            }
        }
        if (withDetails) p.details = true;
    });
    return previews;
}

module.exports = {
    videoIdOf, seconds, shape, video, topComments, details, decorate, pacificDay,
    NUMBERS_MS, KEEP_MS, REST_MS,
    _setNow(fn) { now = typeof fn === 'function' ? fn : () => Date.now(); },
    _reset() { restUntil = 0; spentDay = ''; prunedAt = 0; memo.clear(); comments.clear(); inflight.clear(); now = () => Date.now(); },
};
