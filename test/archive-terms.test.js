'use strict';
/**
 * The public archive pages are wired to the shared registry terms linker (openvibe-shared/ov-terms-linker): the words
 * people wrote link on public, indexed pages, names do not, OpenVibe.Chat never links to itself, a noindex
 * page (search) stays as it is, and a permalink's JSON-LD names only the line's own terms. The linker's own rules and
 * registry handling are tested in OpenVibe.Shared.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-terms');
let h;
const get = async (path) => { const r = await fetch(`${h.base}${path}`); return { status: r.status, text: await r.text() }; };
const DAY = '2026-10-26';
const N = 900000 + Math.floor(Math.random() * 90000); // the database can outlive one run
const TS = `usr_${String(N).padStart(26, 'T')}`;
const TERMS = {
    version: 'terms-1', count: 3,
    terms: [
        { id: 'site:live', label: 'OpenVibe.Live', url: 'https://openvibe.live', summary: 'Watch streams live' },
        { id: 'site:chat', label: 'OpenVibe.Chat', url: 'https://openvibe.chat', summary: 'Chat itself' },
        { id: 'site:party', label: 'OpenVibe.Party', url: 'https://openvibe.party', summary: 'Watch together' },
    ],
};
const live = /data-ov-term="site:live"/g;

t('archive pages link registry terms in what people wrote', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    h.setTerms(TERMS);
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [N, `livefan${N}`, 'OpenVibe.Live fan', TS]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (?, ?, ?, 'community', 'public', ?, NULL)", [N, `term-room-${N}`, `term-room-${N}`, N]);
    const say = (id, text, at) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, 0)', [id, N, N, TS, text, `${DAY}T${at}:00.000Z`]);
    // The shared density rule allows one link per 60 words, so the first line is long.
    await say(N, `Meet me at OpenVibe.Party tonight ${'and bring snacks '.repeat(22)}`, '10:14');
    await say(N + 1, 'Watch OpenVibe.Live now, OpenVibe.Chat is home. <b>hi</b>', '10:15');

    // link() never waits on the network: the first page starts the registry read, a later one has the terms.
    const day = `/logs/rooms/term-room-${N}/${DAY}`;
    let r = await get(day);
    for (let i = 0; i < 40 && !r.text.includes('data-ov-term='); i++) { await new Promise((ok) => setTimeout(ok, 50)); r = await get(day); }
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('<span class="ov-logs-text">Watch <a class="ov-term" href="https://openvibe.live" data-ov-term="site:live"'), 'the line links OpenVibe.Live');
    assert.strictEqual((r.text.match(live) || []).length, 1, 'once: not in the author name');
    assert.ok(!r.text.includes('data-ov-term="site:chat"'), 'OpenVibe.Chat does not link to itself');
    assert.ok(r.text.includes('&lt;b&gt;hi&lt;/b&gt;'), 'what people wrote stays escaped');
    assert.ok(/"mentions":\[\{"@type":"DefinedTerm","name":"OpenVibe.Party"/.test(r.text), 'the day carries its terms as JSON-LD');

    const before = r.text.slice(0, r.text.indexOf('OpenVibe.Live</a> now'));
    const ref = /href="\/logs\/m\/([^"#?]+)"/.exec(before.slice(before.lastIndexOf('<li class="ov-logs-line')))[1];
    const line = await get(`/logs/m/${ref}`);
    assert.strictEqual(line.status, 200);
    assert.ok(line.text.includes('data-ov-term="site:party"'), 'the chat around a line links too');
    const ld = /"@type":"Comment".*?<\/script>/s.exec(line.text)[0];
    assert.ok(ld.includes('"name":"OpenVibe.Live"') && !ld.includes('"name":"OpenVibe.Party"'), 'the line names only its own terms');

    const search = await get('/logs/search?q=snacks');
    assert.strictEqual(search.status, 200);
    assert.ok(search.text.includes('<mark>snacks</mark>') && search.text.includes('OpenVibe.Party'), 'search finds the line');
    assert.ok(!search.text.includes('data-ov-term='), 'a noindex page gets no links');
    await Promise.all([get(day), get(day)]);
    assert.strictEqual(h.netTerms.calls, 1, 'one registry read for every page, two at once included');
});

t.run(async () => { if (h) await h.close(); });
