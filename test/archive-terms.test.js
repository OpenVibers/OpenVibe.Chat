'use strict';
/**
 * Public archive pages link registry terms (plan-link-graph-1218, consumer 5: Chat archive pages,
 * server-side): plain message text becomes safe term links via openvibe-shared/ov-terms, page JSON-LD
 * carries the mentions, the page's own site is never linked to itself, and a registry outage leaves
 * plain escaped text rather than failing a page.
 */
const assert = require('assert');
const { boot } = require('./helpers');
const { createTermsLinker } = require('../server/archive/terms-linker');
const { suite } = require('./helpers');

const t = suite('archive-terms');
let h;
const req = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, type: r.headers.get('content-type') || '', text: await r.text() };
};
const TS = 'usr_' + 'T'.repeat(26);
const DAY = '2026-10-26';
const TEXT = 'Watch OpenVibe.Live now: OpenVibe.Live again; OpenVibe.Chat is home. Try Connect today. <script>alert(1)</script>';
const TERMS = {
    version: 'terms-1',
    terms: [
        { id: 'site:live', label: 'OpenVibe.Live', url: 'https://openvibe.live', summary: 'Watch streams live' },
        { id: 'site:chat', label: 'OpenVibe.Chat', url: 'https://openvibe.chat', summary: 'Chat itself' },
        { id: 'tool:connect', label: 'Connect', url: 'https://connect.openvibe.link', summary: 'A one-word alias with capitals only' },
    ],
};
const LIVE_ANCHOR = '<a class="ov-term" href="https://openvibe.live" data-ov-term="site:live" data-ov-tip="OpenVibe.Live" data-ov-tip-sub="Watch streams live">OpenVibe.Live</a>';

t('linker caches, refreshes and keeps stale terms', async () => {
    let calls = 0, now = 0, mode = 'ok';
    const fetchImpl = async () => {
        calls++;
        if (mode === 'down') throw new Error('registry down');
        return { ok: true, status: 200, json: async () => TERMS };
    };
    const l = createTermsLinker({ config: { networkInternalUrl: 'http://net.test' }, fetchImpl, now: () => now, ttlMs: 1000, retryMs: 100, log: null });
    const first = await l.matcher();
    assert.ok(first && first.size === 3);
    assert.strictEqual(await l.matcher(), first, 'within TTL: same compiled matcher');
    assert.strictEqual(calls, 1);
    now = 1500;
    const fresh = await l.matcher();
    assert.strictEqual(calls, 2, 'after TTL: refreshed once');
    assert.strictEqual(fresh.size, 3);
    mode = 'down';
    now = 4000;
    assert.strictEqual(await l.matcher(), fresh, 'failed refresh keeps the last good matcher');
    assert.strictEqual(calls, 3);
    now = 4050;
    assert.strictEqual(await l.matcher(), fresh, 'retry back-off avoids a fetch storm');
    assert.strictEqual(calls, 3);
    now = 4200;
    await l.matcher();
    assert.strictEqual(calls, 4, 'back-off ends and retries');

    let downCalls = 0;
    const cold = createTermsLinker({ config: { networkInternalUrl: 'http://net.test' }, fetchImpl: async () => { downCalls++; throw new Error('down'); }, now: () => 0, log: null });
    assert.strictEqual(await cold.matcher(), null, 'first failure returns no matcher');
    assert.strictEqual(await cold.matcher(), null, 'retry window returns null without another fetch');
    assert.strictEqual(downCalls, 1);
});

t('boot: archive pages link terms without touching profile text or self-hosted terms', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    h.setTerms(TERMS);
    const db = require('../server/db/database');
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9301, ?, ?, ?)', ['termsuser', 'Terms User', TS]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9301, 'term-room', 'term-room', 'community', 'public', 9301, NULL)");
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9301, 9301, 9301, ?, ?, ?, 0)', [TS, TEXT, `${DAY}T10:15:00.000Z`]);
});

t('day page links terms once, escapes HTML, skips self and carries mentions JSON-LD', async () => {
    const r = await req(`/logs/rooms/term-room/${DAY}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes(LIVE_ANCHOR), 'the first mention of OpenVibe.Live links');
    assert.strictEqual((r.text.match(/data-ov-term="site:live"/g) || []).length, 1, 'one link per term per message');
    assert.ok(!r.text.includes('data-ov-term="site:chat"'), 'the page does not link OpenVibe.Chat to itself');
    assert.ok(r.text.includes('data-ov-term="tool:connect"'), 'one-word alias matches with its own capitals mid-sentence');
    assert.ok(!r.text.includes('<script>alert(1)</script>'), 'message HTML stays escaped');
    assert.ok(r.text.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'escaped message markup is shown');
    assert.ok(r.text.includes('"mentions":[{"@type":"DefinedTerm","name":"OpenVibe.Live","url":"https://openvibe.live","description":"Watch streams live"'), 'page JSON-LD carries the mentions');
    assert.ok(r.text.includes('"name":"Connect"'), 'page JSON-LD carries every linked term');
    assert.strictEqual(h.netTerms.calls, 1, 'registry fetched once');
});

t('person, search and permalink pages link terms and keep marking', async () => {
    const person = await req('/logs/u/termsuser');
    assert.strictEqual(person.status, 200);
    assert.ok(person.text.includes(LIVE_ANCHOR));
    const search = await req('/logs/search?q=OpenVibe.Live');
    assert.strictEqual(search.status, 200);
    assert.ok(search.text.includes('data-ov-term="site:live"') && search.text.includes('<mark>OpenVibe.Live</mark>'), 'term link and query marking coexist');
    const day = await req(`/logs/rooms/term-room/${DAY}`);
    const m = /href="(\/logs\/m\/[^"]+)"/.exec(day.text);
    assert.ok(m, 'day page has a permalink');
    const permalink = await req(m[1]);
    assert.strictEqual(permalink.status, 200);
    assert.ok(permalink.text.includes(LIVE_ANCHOR), 'permalink context links the term');
    assert.ok(permalink.text.includes('"@type":"DefinedTerm"'), 'permalink JSON-LD carries mentions');
    assert.strictEqual(h.netTerms.calls, 1, 'registry stays cached across pages');
});

t('done', async () => { await h.close(); });
