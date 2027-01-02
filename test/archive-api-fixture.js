'use strict';
/**
 * The archive API fixture the archive-api*.test.js files share: one Chat boot with the public,
 * removed, opted-out, private-room and relay rows their checks read, the gate-respecting request
 * helper, and the SSE client the messages/stream files drive. The stream tests live in their own
 * files because the test runner gives each file 60 s and together they need more than that.
 */
const assert = require('assert');
const { boot } = require('./helpers');
const { fastHttp } = require('./security-crawl');

const SITE = 'https://openvibe.chat';
const SA = 'usr_' + 'A'.repeat(26), SC = 'usr_' + 'C'.repeat(26);
const SB = 'usr_' + 'B'.repeat(26), SD = 'usr_' + 'D'.repeat(26), SE = 'usr_' + 'E'.repeat(26);
const SN = 'usr_' + 'N'.repeat(26);
const DAY = '2026-10-26';
const T = (min) => `${DAY}T10:${String(min).padStart(2, '0')}:00.000Z`;

async function bootArchiveApi() {
    const h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LIMITS_MINUTE: '3', CHAT_LIMITS_HOUR: '100', CHAT_STREAM_SEEN_MAX: '1000' } });
    const fast = fastHttp(h); // same gate as the /logs pages; small person tier for the tier test
    const db = require('../server/db/database');
    for (const [id, username, display, subject] of [
        [9101, 'zedalpha', 'Zed Alpha', SA], [9103, 'zedcarol', 'Zed Carol', SC],
        [9102, 'zedb', 'Zed Alpha', SB], [9104, 'orchid-writer', 'ArchiveAlias', SD],
        [9105, 'archivealias', 'Another Author', SE],
    ]) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [id, username, display, subject]);
    }
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [SC]);
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id, archived_at) VALUES (301, 'open-lab', 'Open Lab', 'public', 9101, NULL)");
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (9201, 'orchid-room', 'orchid-room', 'community', 'public', 9101, NULL, NULL), (9202, 'orchid-private', 'orchid-private', 'community', 'private', 9101, NULL, NULL), (9203, 'orchid-server-room', 'orchid-server-room', 'community', 'public', 9101, 301, 'orchid-channel')");
    await db.run("INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9301, 9201, 9101, ?, 'roomorchid public', ?, 0), (9302, 9202, 9101, ?, 'roomorchid private', ?, 0), (9303, 9203, 9101, ?, 'serverorchid room', ?, 0)", [SA, T(30), SA, T(31), SA, T(32)]);
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await cm([9001, null, 9101, null, 'zedalpha', 'orchid visible global', 'chat', 1, 0, 0, null, SA, null, T(0), null]);
    await cm([9002, null, 9101, null, 'zedalpha', 'deletedorchid token', 'chat', 1, 1, 0, null, SA, null, T(1), null]);
    await cm([9003, null, 9103, null, 'zedcarol', 'optoutorchid token', 'chat', 1, 0, 0, null, SC, null, T(2), null]);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id) VALUES (9501, 9102, NULL)');
    await cm([9004, 9501, 9102, null, 'zedb', 'orchid staged stream line', 'chat', 0, 0, 0, null, SB, null, T(3), 9102]);
    await cm([9005, null, 9104, null, 'orchid-writer', 'orchid alias visible', 'chat', 1, 0, 0, null, SD, null, T(4), null]);
    await cm([9006, null, null, null, 'PublicRelay', 'relaycheck global line', 'chat', 1, 0, 0, 'kick', null, null, T(5), null]);
    await db.logRelayMessage({ platform: 'kick', channel: 'desk-fixture', channelName: 'Fixture Desk', username: 'PublicRelay', message: 'relaycheck external line', sentAt: T(6) });
    await db.logRelayMessage({ platform: 'kick', channel: 'desk-fixture', username: 'LogOnly', message: 'one public neighbour', sentAt: T(7) });
    await db.logRelayMessage({ platform: 'kick', channel: 'other-desk', username: 'OtherRelay', message: 'different public channel', sentAt: T(8) });
    await db.logRelayMessage({ platform: 'twitch', channel: 'desk-fixture', username: 'PlatformRelay', message: 'different public platform', sentAt: T(9) });
    const externalRef = 'l' + (await db.get("SELECT id FROM relay_log WHERE message = 'relaycheck external line'")).id;
    const neighbourRef = 'l' + (await db.get("SELECT id FROM relay_log WHERE message = 'one public neighbour'")).id;
    h.tierUser = h.addUser('tieruser', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1ZCCC' });
    const liveBot = h.addUser('tierbot', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1ZDDD', apiScopes: ['chat', 'read'] });
    h.liveBotToken = 'hbt_fixture_bot';
    h.live.tokens.set(h.liveBotToken, h.live.tokens.get(liveBot.token));
    await h.ctx.sync();
    return { h, fast, externalRef, neighbourRef };
}

// GET through the same gate as the /logs pages; onAnon counts reads that spend the shared
// anonymous per-address budget (no x-forwarded-for of their own).
function archiveRequester(fast, onAnon = () => {}) {
    return async (path, headers = {}) => {
        if (!headers['x-forwarded-for']) onAnon();
        const r = await fast('GET', path, { headers, followRedirects: false });
        const text = r.text;
        let body = null;
        try { body = JSON.parse(text); } catch { /* html or empty */ }
        return { status: r.status, cache: r.headers['cache-control'] || '', body, text };
    };
}

// The SSE client for the messages/stream files: row inserts, one connection per call (its own
// forwarded address per tag), incremental frame parsing and the readers.
function streamKit(h, tag) {
    const db2 = require('../server/db/database');
    const insert = (id, text, ts) => db2.run('INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [id, null, 9101, null, 'zedalpha', text, 'chat', 1, 0, 0, null, SA, null, ts, null]);
    const bulk = async (from, count, ts, prefix) => {
        for (let base = from; base < from + count; base += 500) {
            const n = Math.min(500, from + count - base);
            const rows = [], params = [];
            for (let i = 0; i < n; i++) {
                const id = base + i;
                rows.push('(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
                params.push(id, null, 9101, null, 'zedalpha', `${prefix}${id}`, 'chat', 1, 0, 0, null, SA, null, ts, null);
            }
            await db2.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id) VALUES ${rows.join(',')}`, params);
        }
    };
    const connect = async (qs) => {
        const ac = new AbortController();
        const r = await fetch(`${h.base}/api/v1/archive/messages/stream?${qs}`, { signal: ac.signal, headers: { 'x-forwarded-for': `${tag}-${Math.random()}` } });
        assert.strictEqual(r.status, 200, qs);
        return { ac, reader: r.body.getReader(), decoder: new TextDecoder(), buf: '', frames: [], pos: 0, inflight: null };
    };
    // One outstanding read per connection, shared by until() and drain(): a read abandoned by
    // drain's timeout still resolves later, and its chunk (often the very next frame) must not
    // be thrown away.
    const nextChunk = (s) => {
        if (!s.inflight) s.inflight = s.reader.read().then((r) => { s.inflight = null; return r; });
        return s.inflight;
    };
    // Incremental parsing: re-parsing the whole accumulated buffer per chunk is O(n^2) JSON
    // work and starves the deluge phase on a loaded machine; only complete blocks are parsed.
    const parseNew = (s) => {
        let idx;
        while ((idx = s.buf.indexOf('\n\n', s.pos)) >= 0) {
            const block = s.buf.slice(s.pos, idx);
            const ev = /^event: (.+)$/m.exec(block)?.[1];
            const data = /^data: (.+)$/m.exec(block)?.[1];
            if (ev && data) { try { s.frames.push({ event: ev, data: JSON.parse(data) }); } catch { /* partial block */ } }
            s.pos = idx + 2;
        }
    };
    const until = async (s, pred, ms = 60000) => {
        const end = Date.now() + ms;
        while (Date.now() < end && !pred(s)) {
            const { done, value } = await nextChunk(s);
            if (done) break;
            s.buf += s.decoder.decode(value, { stream: true });
            parseNew(s);
        }
        return pred(s);
    };
    const drain = async (s, ms) => {
        const end = Date.now() + ms;
        while (Date.now() < end) {
            const { done, value } = await Promise.race([nextChunk(s), new Promise((r) => setTimeout(() => r({ done: false, value: null }), 300))]);
            if (done) break;
            if (value) { s.buf += s.decoder.decode(value, { stream: true }); parseNew(s); }
        }
    };
    const refs = (s) => s.frames.flatMap((f) => f.event === 'messages' ? f.data.messages.map((m) => m.ref) : []);
    const texts = (s) => s.frames.flatMap((f) => f.event === 'messages' ? f.data.messages.map((m) => m.text) : []);
    const inRange = (r, lo, hi) => { const n = Number(r.slice(1)); return r.startsWith('c') && n >= lo && n < hi; };
    return { db2, insert, bulk, connect, nextChunk, parseNew, until, drain, refs, texts, inRange };
}

module.exports = { SITE, SA, SB, SC, SD, SE, SN, DAY, T, bootArchiveApi, archiveRequester, streamKit };
