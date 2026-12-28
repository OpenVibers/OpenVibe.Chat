'use strict';
/**
 * openvibe.chat's crawl artifacts (server/web/discovery.js): llms.txt, robots.txt and sitemap.xml,
 * plus the home page's JSON-LD. Everything they carry is public — a private room, a direct message
 * or a per-person path must never appear in any of them.
 */
const assert = require('assert');
const http = require('node:http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('discovery');
let h, alice;
const SITE = 'https://openvibe.chat';
const req = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control') || '', text: await r.text() };
};
// The Command line section names public API routes; every other artifact still stays free of private paths.
// With the archive on by default the text also names its public, anonymous JSON API by its one route;
// that exact route is public by design, so it alone is exempt from the /api/ check.
const withoutCli = (text) => text.replace(/## Command line[\s\S]*?(?=\n## )/, '').split('GET /api/v1/archive/search').join('GET <public archive API>');
// Anything that would only exist for one person, or that a crawler must not follow.
const PRIVATE = [/\/messages/, /\/settings/, /\/auth\//, /\/api\//, /\/internal\//, /\/ws\//, /private-room/, /token/, /secret/i];

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    alice = h.addUser('alice', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(alice.id));
    const rooms = require('../server/rooms/rooms');
    await rooms.create(alice, { name: 'Night Owls', topic: 'Late chats' });
    await rooms.create(alice, { name: 'Closed Room', slug: 'private-room', visibility: 'private' });
    await h.http('POST', '/api/chat/send', { token: alice.token, body: { message: 'hello from the test' } });
    // Backdate the message so "lastmod is the data's own day" is checkable against "not today".
    const db = require('../server/db/database');
    await db.run("UPDATE chat_messages SET timestamp = '2026-01-02 03:04:05' WHERE id = (SELECT MAX(id) FROM chat_messages)");
    await h.db.run("UPDATE rooms SET last_message_at = '2026-02-03 04:05:06' WHERE slug = 'night-owls'");
    require('../server/chat/history-store').invalidate('global');
});

t('/llms.txt describes the site, its public pages and its machine-readable endpoints', async () => {
    const r = await req('/llms.txt');
    assert.strictEqual(r.status, 200);
    assert.match(r.type, /^text\/plain/);
    assert.match(r.cache, /public/, 'cached like the site\'s other public answers');
    assert.match(r.text, /^# OpenVibe\.Chat/, 'llmstxt.org: the name first');
    for (const of_ of [`${SITE}/`, `${SITE}/rooms`, `${SITE}/updates`, `${SITE}/sitemap.xml`]) {
        assert.ok(r.text.includes(of_), `mentions ${of_}`);
    }
    for (const re of PRIVATE) assert.ok(!re.test(withoutCli(r.text)), `no private path in llms.txt (${re})`);
    // AGT-5: every page is linked at its twin; Optional last.
    assert.ok(r.text.includes(`(${SITE}/index.md)`) && r.text.includes(`(${SITE}/rooms.md)`), 'own pages link their twins');
    assert.ok(r.text.includes(`(${SITE}/vibe.md)`) && r.text.includes(`(${SITE}/updates.md)`) && r.text.includes(`(${SITE}/developers.md)`), 'Vibe, Developers and Updates have twins now');
    assert.ok(r.text.includes('\n## Optional\n') && r.text.lastIndexOf('\n## ') === r.text.indexOf('\n## Optional\n'), 'Optional is last');
});

t('every page that names a twin has one: /vibe, /developers and /updates too (11-03)', async () => {
    for (const p of ['/vibe', '/developers', '/updates', '/']) {
        const page = await fetch(`${h.base}${p}`, { headers: { accept: 'text/html' }, redirect: 'manual' });
        const named = /text\/markdown/.test(page.headers.get('link') || '');
        const twin = await req(p === '/' ? '/index.md' : `${p}.md`);
        assert.ok(named, `${p} names a twin`);
        assert.strictEqual(twin.status, 200, `${p}'s twin answers`);
        assert.match(twin.type, /^text\/markdown/);
    }
});

t('/llms-full.txt carries every public page and what it is, at least 500 characters', async () => {
    const r = await req('/llms-full.txt');
    assert.strictEqual(r.status, 200);
    assert.match(r.type, /^text\/plain/);
    assert.match(r.cache, /public/, 'cached like llms.txt');
    assert.match(r.text, /^# OpenVibe\.Chat/, 'llmstxt.org: the name first');
    assert.ok(r.text.length >= 500, `real content, not a stub (${r.text.length} characters)`);
    const sitemap = await req('/sitemap.xml');
    for (const m of sitemap.text.matchAll(/<loc>([^<]+)<\/loc>/g)) assert.ok(r.text.includes(m[1]), `llms-full.txt names ${m[1]}`);
    for (const p of ['/terms', '/privacy', '/dmca']) assert.ok(r.text.includes(`${SITE}${p}`), `llms-full.txt names ${p}`);
    for (const re of PRIVATE) assert.ok(!re.test(withoutCli(r.text)), `no private path in llms-full.txt (${re})`);
});

t('/robots.txt keeps every Disallow and welcomes the search and AI crawlers', async () => {
    const r = await req('/robots.txt');
    assert.strictEqual(r.status, 200);
    assert.match(r.type, /^text\/plain/);
    for (const d of ['/r/*/settings', '/messages', '/settings', '/auth/', '/api/', '/vibe/']) {
        assert.ok(r.text.includes(`Disallow: ${d}`), `still disallows ${d}`);
    }
    for (const a of ['/', '/vibe', '/updates', '/rooms', '/r/']) assert.ok(r.text.includes(`Allow: ${a}`), `allows ${a}`);
    assert.match(r.text, /Sitemap: https:\/\/openvibe\.chat\/sitemap\.xml/);
    assert.match(r.text, /User-agent: GPTBot/);
    assert.match(r.text, /User-agent: ClaudeBot/);
});

t('/sitemap.xml is the public pages with a real lastmod, never today', async () => {
    const r = await req('/sitemap.xml');
    assert.strictEqual(r.status, 200);
    assert.match(r.type, /^application\/xml/);
    assert.match(r.text, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
    for (const p of ['/', '/vibe', '/rooms', '/updates', '/r/night-owls']) {
        assert.ok(r.text.includes(`<loc>${SITE}${p === '/' ? '/' : p}</loc>`), `lists ${p}`);
    }
    assert.ok(!r.text.includes('private-room'), 'a private room is not in the sitemap');
    for (const re of PRIVATE) assert.ok(!re.test(r.text), `no private path in the sitemap (${re})`);
    const today = new Date().toISOString().slice(0, 10);
    const mods = [...r.text.matchAll(/<lastmod>([\d-]+)<\/lastmod>/g)].map((m) => m[1]);
    assert.ok(mods.length >= 2, 'at least the room and the global chat carry a lastmod');
    for (const m of mods) {
        assert.match(m, /^\d{4}-\d{2}-\d{2}$/);
        assert.notStrictEqual(m, today, 'lastmod is never the day the sitemap was fetched');
    }
    // The global chat's lastmod is the newest public message's own day, not the fetch day.
    const home = r.text.split('<url>').find((u) => u.includes(`<loc>${SITE}/</loc>`));
    assert.ok(home.includes('<lastmod>2026-01-02</lastmod>'), 'the home page lastmod is the message\'s own day');
    const room = r.text.split('<url>').find((u) => u.includes(`<loc>${SITE}/r/night-owls</loc>`));
    assert.ok(room.includes('<lastmod>2026-02-03</lastmod>'), 'the room lastmod is its last_message_at');
});

t('/.well-known/security.txt is RFC 9116, canonical to this site, valid for a year', async () => {
    const r = await req('/.well-known/security.txt');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.type, 'text/plain; charset=utf-8');
    assert.strictEqual(r.cache, 'public, max-age=86400');
    const fields = new Map();
    for (const line of r.text.split('\n')) if (line.trim()) {
        const m = line.match(/^([A-Za-z-]+): (.+)$/);
        assert.ok(m, `every security.txt line is "Name: value" (got "${line}")`);
        fields.set(m[1], m[2]);
    }
    for (const key of ['Contact', 'Expires', 'Preferred-Languages', 'Canonical', 'Policy']) assert.ok(fields.has(key), `security.txt names ${key}`);
    assert.strictEqual(fields.get('Contact'), 'mailto:security@openvibe.network');
    assert.ok(Date.parse(fields.get('Expires')) > Date.now(), 'Expires is in the future');
    const canonical = new URL(fields.get('Canonical'));
    assert.strictEqual(canonical.host, new URL(SITE).host, 'Canonical is this site\'s own host');
    assert.strictEqual(canonical.pathname, '/.well-known/security.txt');
});

t('the home page carries JSON-LD: WebSite plus the site\'s primary type', async () => {
    const r = await req('/');
    assert.strictEqual(r.status, 200);
    const blocks = [...r.text.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) => JSON.parse(m[1]));
    const types = blocks.flatMap((b) => [b['@type'], ...(b['@type'] === 'WebSite' ? [] : [])]).filter(Boolean);
    assert.ok(types.includes('WebSite'), 'WebSite');
    assert.ok(types.includes('WebApplication'), 'the chat itself (softwareApp)');
    const site = blocks.find((b) => b['@type'] === 'WebSite');
    assert.strictEqual(site.url, SITE);
    assert.strictEqual(site.name, 'OpenVibe.Chat');
    const app = blocks.find((b) => b['@type'] === 'WebApplication');
    assert.strictEqual(app.url, SITE);
    const ldOnly = blocks.map((b) => JSON.stringify(b)).join('\n');
    for (const re of PRIVATE) assert.ok(!re.test(ldOnly), `no private path in the JSON-LD (${re})`);
    assert.ok(!/alice|\/r\/night-owls/.test(ldOnly), 'no person and no room in the JSON-LD');
    // The reader's own identity never reaches the head: the same markup signed in or out.
    const me = await req('/');
    const asUser = await fetch(`${h.base}/`, { headers: { cookie: `ov_token=${alice.token}` } }).then((r) => r.text());
    assert.strictEqual([...asUser.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) => m[1]).join(''),
        [...me.text.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) => m[1]).join(''),
        'the JSON-LD is the same for every reader');
});

t('GET/HEAD variants and 304: a guest page revalidates with a validator per representation; a signed-in one never (plan 142)', async () => {
    const vary = (r) => (r.headers.get('vary') || '').toLowerCase().split(/,\s*/);
    const call = (method, path, headers = {}) => fetch(`${h.base}${path}`, { method, redirect: 'manual', headers: { accept: 'text/html', ...headers } });
    for (const path of ['/', '/rooms', '/r/night-owls', '/updates']) {
        const get = await call('GET', path);
        const head = await call('HEAD', path);
        const etag = get.headers.get('etag');
        assert.deepStrictEqual([get.status, get.headers.get('cache-control')], [200, 'private, no-cache'], `GET ${path} for a guest`);
        assert.deepStrictEqual([head.status, head.headers.get('cache-control'), head.headers.get('etag')], [200, 'private, no-cache', etag], `HEAD ${path} answers as GET does`);
        assert.strictEqual(await head.text(), '', `HEAD ${path} has no body`);
        assert.ok(etag, `${path} has a validator`);
        for (const r of [get, head]) for (const v of ['accept', 'cookie', 'authorization']) assert.ok(vary(r).includes(v), `${r === get ? 'GET' : 'HEAD'} ${path} varies on ${v}`);
        // As a browser revalidates (fetch() alone would add Cache-Control: no-cache, which asks for the whole page).
        for (const method of ['GET', 'HEAD']) {
            const again = await call(method, path, { 'if-none-match': etag, 'cache-control': 'max-age=0' });
            assert.strictEqual(again.status, 304, `${method} ${path}: unchanged is a 304`);
            assert.strictEqual(again.headers.get('cache-control'), 'private, no-cache', `${method} ${path}: the 304 keeps the policy`);
            assert.ok(vary(again).includes('cookie'), `${method} ${path}: the 304 keeps the Vary`);
        }
        // Signed in, the same address is drawn for Alice: never kept, and the guest's validator never answers for it.
        for (const method of ['GET', 'HEAD']) {
            const mine = await call(method, path, { cookie: `ov_token=${alice.token}`, 'if-none-match': etag, 'cache-control': 'max-age=0' });
            assert.deepStrictEqual([mine.status, mine.headers.get('cache-control')], [200, 'private, no-store'], `${method} ${path} signed in`);
            assert.notStrictEqual(mine.headers.get('etag'), etag, `${method} ${path}: Alice's page is another representation`);
        }
        const bearer = await call('GET', path, { authorization: `Bearer ${alice.token}` });
        assert.strictEqual(bearer.headers.get('cache-control'), 'private, no-store', `GET ${path} with Authorization`);
    }
    // The Markdown twin at the same address is its own representation: its own type and validator, keyed on Accept.
    const html = await call('GET', '/');
    const md = await fetch(`${h.base}/`, { headers: { accept: 'text/markdown' } });
    assert.match(md.headers.get('content-type') || '', /^text\/markdown/);
    assert.ok(vary(md).includes('accept'), 'the twin varies on Accept');
    assert.notStrictEqual(md.headers.get('etag'), html.headers.get('etag'), 'one validator per representation');
    const cross = await call('GET', '/', { 'if-none-match': md.headers.get('etag'), 'cache-control': 'max-age=0' });
    assert.strictEqual(cross.status, 200, 'the twin\'s validator never answers for the HTML');
});

t('/terms, /privacy and /dmca are this site\'s own documents (the Frame\'s footer links them)', async () => {
    for (const p of ['/terms', '/privacy', '/dmca']) {
        const r = await req(p);
        assert.strictEqual(r.status, 200, p);
        assert.match(r.type, /^text\/html/);
        assert.ok(r.text.includes('openvibe.chat'), `${p} names openvibe.chat`);
    }
});

t('the public archive is mounted by default: its settings opt-out write path exists', async () => {
    assert.strictEqual((await req('/logs')).status, 200, '/logs is mounted while CHAT_ARCHIVE_PAGES is unset');
    assert.strictEqual((await req('/logs/sitemap.xml')).status, 200, 'the archive sitemap is mounted too');
    const robots = await req('/robots.txt');
    assert.ok(robots.text.includes('/logs/sitemap.xml'), 'robots names the mounted archive sitemap');
    const sm = await req('/sitemap.xml');
    assert.ok(sm.text.includes(`${SITE}/logs`), 'the main sitemap lists /logs while it is mounted');
});

// With the archive on by default, a member's private room, a private server's channel and a DM must still
// reach no archive surface: not anonymously, and not for the signed-in owner/participant either (the archive
// is the public view; membership opens nothing in it). Pages, permalinks, search, the person page, the v1 API
// and the archive sitemap are all checked. The sitemap and every not-found answer are no-store; a guest's 200 page is
// `private, no-cache` (plan 142: this browser only, never a shared cache, asked again each time), a signed-in
// reader's is no-store (it carries their account), and a private
// room's or gated channel's day page answers exactly like a room that does not exist, so its headers name nothing.
t('private and access-gated rooms and DMs stay out of the default-on archive, for anonymous and members alike', async () => {
    const db = require('../server/db/database');
    const bob = h.addUser('bobpriv', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(bob.id));
    if (h.netModules && h.netModules.subjects) for (const u of [alice, bob]) h.netModules.subjects.add(u.subject_id);
    const WORDS = { room: 'closedroomword', channel: 'gatedchannelword', dm: 'directmessageword' };
    const posted = await h.http('POST', '/api/chat/rooms/private-room/messages', { token: alice.token, body: { message: WORDS.room } });
    assert.strictEqual(posted.status, 201, posted.text);
    const roomRef = `r${posted.body.message.id}`;
    const today = new Date().toISOString().slice(0, 10);
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id, archived_at) VALUES (97301, 'gated-server', 'Gated Server', 'private', ?, NULL)", [alice.id]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (97201, 'gated-server-general', 'General', 'community', 'public', ?, 97301, 'general')", [alice.id]);
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (97001, 97201, ?, ?, ?, ?, 0)',
        [alice.id, alice.subject_id, WORDS.channel, `${today}T00:00:01.000Z`]);
    const conv = await h.http('POST', '/api/dm/conversations', { token: alice.token, body: { user_ids: [bob.id] } });
    assert.ok([200, 201].includes(conv.status), conv.text);
    const convId = conv.body.conversation ? conv.body.conversation.id : (conv.body.id || conv.body.conversation_id);
    const dm = await h.http('POST', `/api/dm/conversations/${convId}/messages`, { token: bob.token, body: { message: WORDS.dm } });
    assert.ok([200, 201].includes(dm.status), dm.text);

    const as = (u) => async (path) => {
        const headers = u ? { cookie: `ov_token=${u.token}`, authorization: `Bearer ${u.token}` } : {};
        const r = await fetch(`${h.base}${path}`, { headers, redirect: 'manual' });
        return { status: r.status, cache: r.headers.get('cache-control') || '', text: await r.text() };
    };
    // Control: the same reads do list public content (Alice's public global message), so empty answers below mean excluded.
    assert.ok((await as(null)('/logs/search?q=hello')).text.includes('<ul class="ov-logs-list">'), 'control: search lists a public message');
    for (const [who, get] of [['anonymous', as(null)], ['owner', as(alice)], ['dm participant', as(bob)]]) {
        const sitemap = await get('/logs/sitemap.xml');
        assert.strictEqual(sitemap.status, 200);
        assert.strictEqual(sitemap.cache, 'no-store', `${who}: the archive sitemap is never retained`);
        for (const never of ['/logs/rooms/private-room', '/logs/rooms/gated-server', '/messages']) assert.ok(!sitemap.text.includes(never), `${who}: sitemap lists ${never}`);
        for (const path of [`/logs/rooms/private-room/${today}`, `/logs/rooms/gated-server/general/${today}`, `/logs/m/${roomRef}`, '/logs/m/r97001', '/logs/u/alice', '/logs/u/bobpriv', '/logs']) {
            const page = await get(path);
            // A signed-in reader's page carries their account, so only the guest's copy is kept to revalidate.
            const policy = page.status === 200 && who === 'anonymous' ? 'private, no-cache' : 'no-store';
            assert.strictEqual(page.cache, policy, `${who}: ${path} (${page.status}) is ${policy}, never shared-cacheable`);
            for (const w of Object.values(WORDS)) assert.ok(!page.text.includes(w), `${who}: ${path} carries ${w}`);
        }
        for (const [closed, none] of [[`/logs/rooms/private-room/${today}`, `/logs/rooms/no-such-room/${today}`],
            [`/logs/rooms/gated-server/general/${today}`, `/logs/rooms/no-such-server/general/${today}`]]) {
            const [a, b] = [await get(closed), await get(none)];
            assert.deepStrictEqual([a.status, a.cache], [b.status, b.cache], `${who}: ${closed} answers like a room that does not exist`);
        }
        for (const ref of [roomRef, 'r97001']) assert.strictEqual((await get(`/logs/m/${ref}`)).status, 404, `${who}: /logs/m/${ref} is not a public permalink`);
        for (const w of Object.values(WORDS)) {
            const found = await get(`/logs/search?q=${w}`);
            assert.strictEqual(found.status, 200);
            assert.ok(!found.text.includes('<ul class="ov-logs-list">'), `${who}: search for ${w} lists results`);
            const api = await get(`/api/v1/archive/search?q=${w}`);
            assert.strictEqual(api.status, 200, api.text);
            assert.deepStrictEqual(JSON.parse(api.text).messages, [], `${who}: API search for ${w}`);
        }
        for (const ref of [roomRef, 'r97001']) assert.strictEqual((await get(`/api/v1/archive/messages/${ref}`)).status, 404, `${who}: API message ${ref}`);
    }
});

// plan-public-chat piece 5's precondition for default-on: a withdrawal (the settings opt-out, the real write
// path) is timely on every archive surface and stays withdrawn. A sitemap build already in flight when the
// opt-out commits (it has read the day and is still running) is superseded: it may not answer, nor leave a
// cached copy that a later request is served, with the withdrawn days in it.
t('withdrawal-stays-withdrawn: an opt-out during an in-flight sitemap build leaves every archive surface at once and for good', async () => {
    const db = require('../server/db/database');
    const day = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const GID = 96001;
    const WORD = 'withdrawnorchid';
    await db.run(`INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
        VALUES (?, ?, 'alice', ?, 'chat', 1, 0, 0, ?, ?)`, [GID, alice.id, `${WORD} global`, alice.subject_id, `${day}T09:00:00.000Z`]);
    const room = await db.get("SELECT id FROM rooms WHERE slug = 'night-owls'");
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (96002, ?, ?, ?, ?, ?, 0)',
        [room.id, alice.id, alice.subject_id, `${WORD} room`, `${day}T10:00:00.000Z`]);
    const globalDay = `${SITE}/logs/global/${day}`;
    const roomDay = `${SITE}/logs/rooms/night-owls/${day}`;
    const sitemap = async (etag) => {
        const r = await fetch(`${h.base}/logs/sitemap.xml`, { headers: etag ? { 'if-none-match': etag } : {} });
        return { status: r.status, etag: r.headers.get('etag'), cache: r.headers.get('cache-control') || '', xml: await r.text() };
    };
    const surfaces = [`/logs/global/${day}`, `/logs/rooms/night-owls/${day}`, `/logs/m/c${GID}`, '/logs/m/r96002', '/logs/u/alice', '/logs'];
    const apiSearch = async () => JSON.parse((await req(`/api/v1/archive/search?q=${WORD}`)).text).messages;
    // A browser revalidating its kept copy sends the validator alone (fetch would add Cache-Control: no-cache, never a 304).
    const revalidate = (path, etag) => new Promise((resolve, reject) => {
        http.get(h.base + path, { headers: { accept: 'text/html', 'if-none-match': etag }, signal: AbortSignal.timeout(10000) }, (res) => {
            let text = '';
            res.setEncoding('utf8').on('data', (chunk) => { text += chunk; });
            res.on('error', reject).on('end', () => resolve({ status: res.statusCode, text }));
        }).on('error', reject);
    });
    // Plan 142: a public page is `private, no-cache`, so this browser keeps it; what it kept before the opt-out must not be confirmed after.
    const kept = new Map();
    for (const p of surfaces) {
        const r = await fetch(`${h.base}${p}`, { headers: { accept: 'text/html' } });
        kept.set(p, { etag: r.headers.get('etag'), had: (await r.text()).includes(WORD) });
    }
    assert.ok(kept.get(`/logs/global/${day}`).had && kept.get(`/logs/global/${day}`).etag, 'control: her day page is public and carries a validator');

    const before = await sitemap();
    assert.ok(before.xml.includes(globalDay) && before.xml.includes(roomDay), 'control: both days are listed while she is visible');
    assert.strictEqual((await req(`/logs/m/c${GID}`)).status, 200, 'control: the permalink is public');
    assert.strictEqual((await apiSearch()).length, 2, 'control: the API finds both');

    // Hold the build's chat_messages day read once it has returned her day, opt out through settings,
    // then let the old build finish.
    const original = db.all;
    let held = false, arrived, release;
    const reached = new Promise((ok) => { arrived = ok; });
    const gate = new Promise((ok) => { release = ok; });
    db.all = async (sql, args) => {
        const rows = await original(sql, args);
        if (!held && String(sql).includes('FROM chat_messages cm')
            && rows.some((r) => r && (r.day === day || String(r.ref) === `c${GID}` || Number(r.numeric_id) === GID))) {
            held = true;
            arrived();
            await gate;
        }
        return rows;
    };
    let inFlight;
    try {
        inFlight = sitemap();
        await Promise.race([reached, inFlight.then(() => assert.fail('the sitemap answered without reading her day'))]);
        const off = await fetch(`${h.base}/settings/archive-visibility`, {
            method: 'POST', redirect: 'manual', body: '',
            headers: { cookie: `ov_token=${alice.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE },
        });
        assert.strictEqual(off.status, 303);
        assert.ok((off.headers.get('location') || '').startsWith('/settings?saved=1'), 'the opt-out saved');
    } finally { release(); }
    const superseded = await inFlight;
    db.all = original;
    assert.strictEqual(superseded.status, 200);
    assert.ok(!superseded.xml.includes(globalDay), 'the superseded in-flight build does not answer with her global day');
    assert.ok(!superseded.xml.includes(roomDay), 'the superseded in-flight build does not answer with her room day');

    // Stays withdrawn: later reads, HEAD and a revalidation with the pre-opt-out validator get no copy of it.
    for (let i = 0; i < 3; i++) {
        const later = await sitemap();
        assert.strictEqual(later.cache, 'no-store', 'the sitemap is never retained downstream');
        assert.ok(!later.xml.includes(globalDay) && !later.xml.includes(roomDay), `read ${i + 1} after the opt-out lists none of her days`);
    }
    const revalidated = await sitemap(before.etag);
    assert.strictEqual(revalidated.status, 200, 'the old validator is not confirmed as current');
    assert.ok(!revalidated.xml.includes(globalDay) && !revalidated.xml.includes(roomDay));
    for (const p of surfaces) {
        const page = await req(p);
        const policy = page.status === 200 ? 'private, no-cache' : 'no-store';
        assert.strictEqual(page.cache, policy, `${p} (${page.status}) is ${policy}, never shared-cacheable`);
        assert.ok(!page.text.includes(WORD), `${p} still carries her withdrawn words`);
        if (!kept.get(p).had) continue;
        const again = await revalidate(p, kept.get(p).etag);
        assert.notStrictEqual(again.status, 304, `${p}: the copy kept before the opt-out is not confirmed`);
        assert.ok(!again.text.includes(WORD), `${p}: the revalidated answer carries her withdrawn words`);
    }
    for (const p of [`/logs/m/c${GID}`, '/logs/m/r96002']) assert.strictEqual((await req(p)).status, 404, `${p} is gone`);
    assert.ok(!(await req(`/logs/search?q=${WORD}`)).text.includes('<ul class="ov-logs-list">'), 'search lists nothing of hers');
    assert.deepStrictEqual(await apiSearch(), [], 'the API finds nothing of hers');
    assert.strictEqual((await req(`/api/v1/archive/messages/c${GID}`)).status, 404);
});

t.run(async () => { if (h && h.close) await h.close(); });
