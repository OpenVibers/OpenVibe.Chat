'use strict';
/**
 * Logs, the rail's place (server/web/logs-tool.js): the public log as a tool inside the chat's own shell. The rail carries
 * it beside Home, Global and Vibe, with its own glyph, while the log is open to everybody; /logs/look is the page, in the
 * shell, with one search field; the newest public lines first, or the lines with the words, each word lit; the script's
 * ?part=1 answers walk the older lines to the start with none twice. Everything is read through the archive's rules:
 * held, removed, filtered and deleted lines, people who left the log, private rooms, direct messages and covered words
 * never show.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('logs-tool');
const SA = 'usr_' + 'P'.repeat(26), SC = 'usr_' + 'Q'.repeat(26);
const DAY = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const T = (m) => `${DAY}T10:${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}.000Z`;
let h;
const get = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    const text = await r.text();
    return { status: r.status, text, headers: r.headers, own: text.slice(text.indexOf('data-oc-logs>'), text.lastIndexOf('</main>') > 0 ? text.lastIndexOf('</main>') : undefined) };
};

t('boot and seed every kind of line', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9901, ?, ?, ?), (9902, ?, ?, ?)', ['alicepine', 'Alice Pine', SA, 'carolpine', 'Carol Pine', SC]);
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [SC]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9921, 'pine-room', 'Pine Room', 'community', 'public', 9901, NULL), (9922, 'pine-private', 'Pine Members', 'community', 'private', 9901, NULL)");
    await db.run("INSERT INTO archive_blackouts (words) VALUES ('Jane Pinewood')");
    const cm = (id, text, at, { user = 9901, name = 'alicepine', subject = SA, deleted = 0, held = null, removed = null, filtered = 0 } = {}) => db.run(
        `INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp, archive_removed_at, held)
         VALUES (?, ?, ?, ?, 'chat', 1, ?, ?, ?, ?, ?, ?)`, [id, user, name, text, deleted, filtered, subject, at, removed, held]);
    // 120 ordinary lines (more than two pages of the tool's 50), then one of each kind that must stay out.
    for (let i = 0; i < 120; i++) await cm(9000 + i, `fillerpine ${i}${i === 7 ? ' orchid and basil' : ''}${i === 8 ? ' basil only & amp' : ''}`, T(i));
    await cm(9201, 'heldpine orchid', T(130), { deleted: 1, held: 'automod' });
    await cm(9202, 'removedpine orchid', T(131), { removed: T(132) });
    await cm(9203, 'filteredpine orchid', T(133), { filtered: 1 });
    await cm(9204, 'optoutpine orchid', T(134), { user: 9902, name: 'carolpine', subject: SC });
    await cm(9205, 'call Jane Pinewood orchid', T(135));
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9301, 9921, 9901, ?, ?, ?, 0), (9302, 9922, 9901, ?, ?, ?, 0)',
        [SA, 'roompine orchid', T(136), SA, 'privatepine orchid', T(137)]);
    const conv = (await db.get('INSERT INTO dm_conversations (created_by) VALUES (?) RETURNING id', [9901])).id;
    await db.run('INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)', [conv, 9901, 'dmpine orchid', SA]);
});

t('the rail carries Logs beside Home, Global and Vibe, with its own glyph, only while the log is open', async () => {
    const r = await get('/servers');
    assert.equal(r.status, 200);
    const rail = r.text.slice(r.text.indexOf('<nav class="oc-rail"'), r.text.indexOf('</nav>', r.text.indexOf('<nav class="oc-rail"')));
    assert.match(rail, /<a class="oc-rail-icon oc-rail-logs" href="\/logs\/look"><span class="oc-rail-tile" aria-hidden="true"><svg[^>]*>[\s\S]*?<\/svg><\/span><span class="oc-rail-label">Logs<\/span><\/a>/);
    const at = (cls) => rail.indexOf(cls);
    assert.ok(at('oc-rail-global') < at('oc-rail-vibe') && at('oc-rail-vibe') < at('oc-rail-logs') && at('oc-rail-logs') < at('oc-rail-divider'), 'after Vibe, before the servers');
    const glyph = (cls) => rail.slice(at(cls), rail.indexOf('</svg>', at(cls)));
    assert.ok(['oc-rail-home', 'oc-rail-global', 'oc-rail-vibe', 'oc-rail-explore'].every((c) => glyph(c).replace(/^[^<]*<a[^>]*>/, '') !== glyph('oc-rail-logs').replace(/^[^<]*<a[^>]*>/, '')), 'a glyph of its own');
    // Before the log opens to everybody (CHAT_ARCHIVE_PAGES=staff or 0) there is no tile.
    const config = require('../server/config');
    const was = config.archivePages.enabled;
    config.archivePages.enabled = false;
    try { assert.ok(!require('../server/web/shell').rail({}).includes('oc-rail-logs')); } finally { config.archivePages.enabled = was; }
});

t('the page: inside the shell, Logs lit, one search field, the newest public lines first', async () => {
    const r = await get('/logs/look');
    assert.equal(r.status, 200);
    assert.match(r.text, /data-oc-app/, 'the app shell');
    assert.match(r.text, /class="oc-rail-icon oc-rail-logs is-active" href="\/logs\/look" aria-current="page"/);
    assert.match(r.text, /<meta name="robots" content="noindex, follow">/);
    assert.match(r.own, /<input type="search" name="q" value=""[^>]*aria-label="Search the log"/);
    assert.match(r.own, /<a class="oc-logs-pub" href="\/logs">/, 'the public pages stay, one press away');
    assert.match(r.text, /\/web\/logs-tool\.js\?v=/);
    assert.match(r.text, /\/web\/logs-tool\.css\?v=/);
    assert.ok(r.own.includes('roompine orchid') && r.own.includes('fillerpine 119'), 'the newest lines');
    assert.ok(r.own.indexOf('roompine orchid') < r.own.indexOf('fillerpine 119'), 'newest first');
    assert.ok(!r.own.includes('fillerpine 60 '), 'one page of lines');
    assert.match(r.own, /data-oc-logs-more href="\/logs\/look\?cursor=[^"]+" rel="next"/, 'older lines behind a link the script follows');
    for (const out of ['heldpine', 'removedpine', 'filteredpine', 'optoutpine', 'privatepine', 'dmpine', 'Jane Pinewood']) assert.ok(!r.text.includes(out), `${out} stays out`);
    assert.match(r.own, /call <span class="ov-logs-black"/, 'covered words are a bar');
});

t('a search: the lines with every word, each word lit; nothing out of the log comes back', async () => {
    const r = await get('/logs/look?q=orchid%20basil');
    assert.equal(r.status, 200);
    assert.match(r.own, /value="orchid basil"/);
    assert.match(r.own, /fillerpine 7 <mark>orchid<\/mark> and <mark>basil<\/mark>/, 'each word lit where it stands');
    assert.ok(!r.own.includes('fillerpine 8 '), 'a line without every word is not one');
    const one = await get('/logs/look?q=orchid');
    for (const out of ['heldpine', 'removedpine', 'filteredpine', 'optoutpine', 'privatepine', 'dmpine']) assert.ok(!one.text.includes(out), `${out} stays out`);
    assert.ok(one.own.includes('roompine <mark>orchid</mark>'));
    assert.match(one.own, /call <span class="ov-logs-black"[^>]*>[^<]*<\/span> <mark>orchid<\/mark>/);
    // A word is found in the words, never in how the page writes them.
    const amp = await get('/logs/look?q=basil%20amp');
    assert.match(amp.own, /<mark>basil<\/mark> only &amp; <mark>amp<\/mark>/);
    const none = await get('/logs/look?q=nowherepine');
    assert.match(none.own, /No public lines with these words/);
    assert.ok(!none.own.includes('data-oc-logs-more'));
});

t('the script\'s pages: older lines to the start, none twice, never kept', async () => {
    const seen = [];
    let cursor = null, pages = 0, last;
    do {
        const r = await fetch(`${h.base}/logs/look?part=1${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
        assert.equal(r.status, 200);
        assert.match(r.headers.get('cache-control') || '', /no-store/);
        last = await r.json();
        for (const m of last.html.matchAll(/class="ov-logs-line" id="([crl]\d+)"/g)) seen.push(m[1]);
        cursor = last.next;
        pages++;
    } while (cursor && pages < 10);
    assert.equal(pages, 3);
    assert.equal(seen.length, 122, '120 lines, the covered one and the room\'s');
    assert.equal(new Set(seen).size, seen.length, 'none twice');
    assert.match(last.foot, /That is where the log starts/);
    assert.match(last.say, /newest first/);
    const words = await (await fetch(`${h.base}/logs/look?part=1&q=orchid`)).json();
    assert.equal(words.n, 3);
    assert.match(words.say, /Lines with these words/);
});

t.run(async () => { if (h && h.close) await h.close(); });
