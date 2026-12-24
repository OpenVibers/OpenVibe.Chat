'use strict';
/**
 * Private rooms and direct messages reach nobody outside them, on any path (roadmap WS-R task 5, the
 * private-room class). rooms.test.js, room-kinds.test.js and dm-inbox.test.js pin the rules route
 * by route; this suite covers the class: it seeds a private community room, a private call room and
 * a DM, each with words found nowhere else, then GETs EVERY route the booted app has (listed from
 * Express's router stack, test/security-crawl.js), with the private rooms' slugs and message ids,
 * the DM's id and its participants' names in every parameter, plus the pages, as anonymous, a
 * signed-in stranger and someone the room blocked. None of those words may appear. Chat staff may
 * look into private rooms (the moderation rule) but are strangers to DMs.
 *
 * Then the paths the crawl cannot reach: the WebSocket (joining the private room, and a message
 * posted while a stranger listens on every room they can), the events outbox (nothing about a
 * private room or a DM leaves Chat), and message ids swapped into a room the stranger owns.
 *
 *   node test/security-private.test.js
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');
const { ids } = require('openvibe-contracts');
const { getPaths, crawl, noNetwork, fastHttp, assertCoverage, unavailable, checkDependencies, outbound } = require('./security-crawl');
const { runPartitionWorker } = require('./helpers/partition-worker');

// Partitioned across forked worker processes (OV_M3_PART set): each worker boots its own seeded
// world and crawls the full ordered path list as one of the four people, so per-person request
// sequences and outcomes match the unpartitioned crawl; the parent forks the workers, merges
// their crawl summaries and re-asserts the totals. Every path x every person is requested once, and each
// worker holds its own share to complete, expected replies; the parent checks the dependencies over all of them.
const WORKERS = 4;
const PART = process.env.OV_M3_PART === undefined ? null : Number(process.env.OV_M3_PART);
const OF = Number(process.env.OV_M3_OF || WORKERS);
const slice = (list) => list.filter((_, i) => i % OF === PART);
let crawlResult = null, crawlTotalPaths = 0, crawlPaths = null;

noNetwork();

const t = suite('security: private rooms and DMs');
let h, ann, bob, cat, dan, mod, request;
const rooms = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u && u.token, body });
const dms = (method, path, u, body) => h.http(method, `/api/dm${path}`, { token: u && u.token, body });
const SECRET = { roomName: 'Hidden Den', roomWords: 'whisper-in-the-den', callWords: 'backstage-secret-line', dmWords: 'dm-secret-words', topic: 'den-topic-words' };
const seeded = {};

if (PART !== null) {
t('boot and seed: a private room, a private call room, a DM', async () => {
    // The crawl GETs every route as the same few people, far past one person's per-actor read budget
    // (server/net/actor-limits.js); this suite reads privacy, test/actor-limits.test.js the limits.
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_LIMITS_MINUTE: '100000', CHAT_LIMITS_HOUR: '100000' } });
    request = fastHttp(h); h.http = request;
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    cat = h.addUser('cat', { subject: ids.newId('user') });
    dan = h.addUser('dan', { subject: ids.newId('user') });
    mod = h.addUser('staffmod', { subject: ids.newId('user'), role: 'global_mod' });
    for (const u of [ann, bob, cat, dan, mod]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }

    let r = await rooms('POST', '/', ann, { name: SECRET.roomName, visibility: 'private', topic: SECRET.topic });
    assert.strictEqual(r.status, 201, r.text);
    seeded.slug = r.body.room.slug;
    assert.strictEqual((await rooms('POST', `/${seeded.slug}/members`, ann, { username: 'bob', role: 'member' })).status, 200);
    assert.strictEqual((await rooms('POST', `/${seeded.slug}/members`, ann, { username: 'dan', role: 'blocked' })).status, 200);
    r = await rooms('POST', `/${seeded.slug}/messages`, bob, { message: SECRET.roomWords });
    assert.strictEqual(r.status, 201, r.text);
    seeded.msg = r.body.message.id;

    r = await rooms('POST', '/', ann, { name: 'Back Stage Call', kind: 'call', visibility: 'private' });
    assert.strictEqual(r.status, 201, r.text);
    seeded.call = r.body.room.slug;
    r = await rooms('POST', `/${seeded.call}/messages`, ann, { message: SECRET.callWords });
    assert.strictEqual(r.status, 201, r.text);
    seeded.callMsg = r.body.message.id;

    // Cat owns a public room of her own (for the id-swap checks).
    r = await rooms('POST', '/', cat, { name: 'Open Lounge', visibility: 'public' });
    seeded.open = r.body.room.slug;
    r = await rooms('POST', `/${seeded.open}/messages`, cat, { message: 'hello lounge' });
    seeded.openMsg = r.body.message.id;

    r = await dms('POST', '/conversations', ann, { user_ids: [bob.id] });
    assert.ok([200, 201].includes(r.status), r.text);
    seeded.conv = r.body.conversation ? r.body.conversation.id : (r.body.id || r.body.conversation_id);
    assert.ok(seeded.conv, r.text);
    r = await dms('POST', `/conversations/${seeded.conv}/messages`, bob, { message: SECRET.dmWords });
    assert.ok([200, 201].includes(r.status), r.text);
    seeded.dmMsg = (r.body.message && r.body.message.id) || r.body.id;
});

t('control: members see all of it (the seeded words are live)', async () => {
    assert.ok((await rooms('GET', `/${seeded.slug}/messages`, bob)).text.includes(SECRET.roomWords));
    assert.ok((await rooms('GET', `/${seeded.call}/messages`, ann)).text.includes(SECRET.callWords));
    assert.ok((await dms('GET', `/conversations/${seeded.conv}/messages`, ann)).text.includes(SECRET.dmWords));
    assert.ok((await rooms('GET', `/${seeded.slug}/messages`, mod)).text.includes(SECRET.roomWords), 'chat staff may look into a private room');
});

t('every GET route and page: nothing of the private rooms or the DM reaches anonymous, a stranger, a blocked person; staff get no DM', async () => {
    const values = (name) => {
        if (/slug|room/i.test(name)) return [seeded.slug, seeded.call, seeded.open];
        if (/user(name)?$|^name$|handle/i.test(name)) return ['ann', 'bob', ann.id, bob.id];
        if (/userId|user_id/.test(name)) return [ann.id, bob.id];
        return [seeded.msg, seeded.conv, seeded.callMsg, seeded.dmMsg, ann.id, 1];
    };
    const q = `q=${SECRET.roomWords}&room=${seeded.slug}&conversation=${seeded.conv}&user=ann&before=999999&after=0`;
    const paths = getPaths(h.server, values, {
        query: `q=${SECRET.roomWords}&room=${seeded.slug}&conversation=${seeded.conv}&user=ann&before=999999&after=0`,
        extra: ['/', '/rooms', `/r/${seeded.slug}`, `/r/${seeded.call}`, `/r/${seeded.slug}/settings`, `/messages/${seeded.conv}`, '/messages',
            '/sitemap.xml', '/robots.txt', '/updates', `/api/chat/search?q=${SECRET.roomWords}`, `/api/chat/search?q=${SECRET.dmWords}`,
            '/api/chat/rooms?q=Hidden', '/api/chat/rooms?visibility=private', '/api/chat/global/history', '/api/chat/online',
            `/r/${seeded.slug}?${q}`, `/messages/${seeded.conv}?${q}`, `/rooms?${q}`, `/api/chat/rooms?${q}`, `/api/chat/global/history?${q}`, `/settings?${q}`],
    });
    const everything = { roomName: SECRET.roomName, roomWords: SECRET.roomWords, callWords: SECRET.callWords, dmWords: SECRET.dmWords, topic: SECRET.topic };
    // Pages echo the submitted q back into their search input (and pagination hrefs): that is the
    // asker's own words reflected, not a stored private result. Scrub exactly those reflections so
    // the crawl still catches the secret words anywhere else on the page.
    const scrubReflected = (body) => body.split(`value="${SECRET.roomWords}"`).join('value=""').split(`q=${SECRET.roomWords}`).join('q=').split(`Search: ${SECRET.roomWords}`).join('Search:');
    crawlTotalPaths = paths.length;
    crawlPaths = paths;
    const allPeople = { anonymous: null, stranger: cat, blocked: dan, staff: mod };
    const myPeople = Object.fromEntries(Object.entries(allPeople).filter((_, i) => i % OF === PART));
    const expected = paths.length * Object.keys(myPeople).length;
    // The routes whose dependency is down here answer their own "unavailable" reply, named whole; any other 5xx fails.
    const config = require('../server/config');
    const down = [
        { path: /^\/api\/chat\/gif\/(trending|search)(\?|$)/, status: 503, body: { error: 'klipy API key not configured' } },
        { path: /^\/api\/emotes\/search\?/, status: 502, body: { error: 'Search failed', emotes: [] }, origin: 'https://api.frankerfacez.com' },
        { path: /^\/api\/vibe\/models(\?|$)/, status: 503, body: { error: 'Models are unavailable right now' }, origin: new URL(config.ai.internalUrl).origin },
        { path: /^\/api\/vibe\/choices(\?|$)/, status: 503, body: { detail: 'Models are unavailable right now.' }, origin: new URL(config.ai.internalUrl).origin },
        { path: /^\/api\/vibe\/import(\?|$)/, status: 503, body: { error: 'Exchange chat import is unavailable' }, origin: new URL(config.exchange.internalUrl).origin },
        { path: /^\/api\/chat\/me\/ai-key(\?|$)/, status: 502, body: { error: 'OpenVibe.AI did not answer. Try again in a minute.', code: 'credentials.unreachable' }, origin: new URL(config.ai.internalUrl).origin },
    ];
    const r = await crawl(h, paths, myPeople, (who) => (who === 'staff' ? { dmWords: SECRET.dmWords } : everything), { expect: unavailable(down), scrub: scrubReflected });
    crawlResult = { ...r, expected, dependencies: down.filter((d) => d.origin).map((d) => ({ path: String(d.path), origin: d.origin })) };
    process.stdout.write(`    (${paths.length} paths × ${Object.keys(myPeople).length} of 4 people; ${r.answered}/${expected} answers ${JSON.stringify(r.statuses)})\n`);
    assert.ok(r.answered > 0, `${r.answered} answers`);
    assertCoverage(r, expected, `private GET matrix (part ${PART + 1} of ${OF})`);
    assert.deepStrictEqual(r.found, []);
});

t('WebSocket: a stranger cannot join the private room, and hears nothing posted in it', async () => {
    const strangerWs = await h.ws({ token: cat.token });
    strangerWs.sendJson = (o) => strangerWs.send(JSON.stringify(o));
    strangerWs.sendJson({ type: 'join', token: cat.token });
    await strangerWs.next((m) => m.type === 'auth');
    strangerWs.sendJson({ type: 'join_room', room: seeded.slug });
    strangerWs.sendJson({ type: 'join_room', room: seeded.call });
    strangerWs.sendJson({ type: 'join_room', room: seeded.open });
    await strangerWs.next((m) => m.type === 'room_joined' && m.room === seeded.open);
    const bobWs = await h.ws({ token: bob.token });
    bobWs.send(JSON.stringify({ type: 'join_room', room: seeded.slug }));
    await bobWs.next((m) => m.type === 'room_joined');
    bobWs.send(JSON.stringify({ type: 'room_message', message: 'live-private-words' }));
    await bobWs.next((m) => m.type === 'room_message' && m.message && m.message.message === 'live-private-words');
    await dms('POST', `/conversations/${seeded.conv}/messages`, ann, { message: 'live-dm-words' });
    await h.settle(strangerWs);
    const heard = JSON.stringify(strangerWs.all);
    assert.ok(!strangerWs.all.some((m) => m.type === 'room_joined' && (m.room === seeded.slug || m.room === seeded.call)), 'joined a private room');
    for (const w of ['live-private-words', 'live-dm-words', SECRET.roomWords, SECRET.callWords, SECRET.dmWords, SECRET.roomName]) assert.ok(!heard.includes(w), `the stranger's socket heard "${w}"`);
    strangerWs.close(); bobWs.close();
});

t('events outbox: nothing about a private room or a DM leaves Chat', async () => {
    // (The staff member's own log searches above are audited with the words they typed: their query, not the room's content.)
    const rows = JSON.stringify((await h.db.all('SELECT * FROM service_outbox')).filter((r) => !/"action_type":"chat_log_search"/.test(JSON.stringify(r.envelope))));
    for (const w of ['live-private-words', 'live-dm-words', SECRET.roomWords, SECRET.callWords, SECRET.dmWords, SECRET.roomName, SECRET.topic]) assert.ok(!rows.includes(w), `outbox carries "${w}"`);
});

t('ids swapped into the stranger\'s own room reach nothing of the private room', async () => {
    const before = await h.db.all('SELECT id, is_deleted FROM room_messages ORDER BY id');
    let r = await rooms('DELETE', `/${seeded.open}/messages/${seeded.msg}`, cat);
    assert.strictEqual(r.status, 404, r.text);
    r = await rooms('DELETE', `/${seeded.open}/messages/${seeded.callMsg}`, cat);
    assert.strictEqual(r.status, 404, r.text);
    r = await rooms('GET', `/${seeded.open}/messages?after=${seeded.msg - 1}&limit=100`, cat);
    assert.strictEqual(r.status, 200);
    assert.ok(!r.text.includes(SECRET.roomWords) && !r.text.includes(SECRET.callWords));
    r = await dms('DELETE', `/conversations/${seeded.conv}/messages/${seeded.dmMsg}`, cat);
    assert.ok([403, 404].includes(r.status), r.text);
    assert.deepStrictEqual(await h.db.all('SELECT id, is_deleted FROM room_messages ORDER BY id'), before);
    assert.ok((await dms('GET', `/conversations/${seeded.conv}/messages`, ann)).text.includes(SECRET.dmWords), 'the DM is intact');
});

t('a stranger\'s every write to the private room or the DM is refused and changes nothing', async () => {
    const snap = async () => JSON.stringify([await h.db.all('SELECT * FROM rooms ORDER BY id'), await h.db.all('SELECT room_id, user_id, role FROM room_members ORDER BY room_id, user_id'),
        await h.db.all('SELECT id, is_deleted FROM room_messages ORDER BY id'), await h.db.all('SELECT * FROM dm_participants ORDER BY conversation_id, user_id')]);
    const before = await snap();
    for (const [m, p, body] of [
        ['PATCH', `/${seeded.slug}`, { name: 'pwned', visibility: 'public' }], ['POST', `/${seeded.slug}/join`], ['POST', `/${seeded.slug}/messages`, { message: 'x' }],
        ['DELETE', `/${seeded.slug}/messages/${seeded.msg}`], ['POST', `/${seeded.slug}/members`, { username: 'cat', role: 'mod' }], ['POST', `/${seeded.slug}/read`],
        ['GET', `/${seeded.slug}/members`], ['GET', `/${seeded.slug}/attachments`], ['POST', `/${seeded.slug}/attachments`, { service: 'community', resource: 'x' }],
    ]) {
        for (const who of [cat, dan]) {
            const r = await rooms(m, p, who, body);
            assert.ok([401, 403, 404].includes(r.status), `${who.username}: ${m} ${p} → ${r.status} ${r.text.slice(0, 120)}`);
            assert.ok(!r.text.includes(SECRET.roomWords) && !r.text.includes(SECRET.roomName), `${m} ${p} carries the room`);
        }
    }
    for (const [m, p, body] of [
        ['GET', `/conversations/${seeded.conv}`], ['GET', `/conversations/${seeded.conv}/messages`], ['POST', `/conversations/${seeded.conv}/messages`, { message: 'x' }],
        ['POST', `/conversations/${seeded.conv}/read`], ['PATCH', `/conversations/${seeded.conv}`, { name: 'x' }],
        ['POST', `/conversations/${seeded.conv}/participants`, { user_id: cat.id }], ['DELETE', `/conversations/${seeded.conv}/participants/${bob.id}`],
    ]) {
        for (const who of [cat, mod]) {
            const r = await dms(m, p, who, body);
            assert.ok([401, 403, 404].includes(r.status), `${who.username}: ${m} /api/dm${p} → ${r.status} ${r.text.slice(0, 120)}`);
            assert.ok(!r.text.includes(SECRET.dmWords), `${m} ${p} carries the DM`);
        }
    }
    assert.strictEqual(await snap(), before);
});

t.run(async () => {
    if (process.send && crawlResult) await new Promise((resolve) => process.send({ asked: crawlResult.asked, answered: crawlResult.answered, expected: crawlResult.expected, statuses: crawlResult.statuses, totalPaths: crawlTotalPaths, paths: crawlPaths || [], outbound: [...outbound], dependencies: crawlResult.dependencies }, () => { process.disconnect(); resolve(); }));
    if (request) request.close(); if (h) await h.close();
});
} else {
    // Parent: fork the workers, wait for every one to settle, merge crawl summaries and re-assert totals.
    const children = [];
    const jobs = Array.from({ length: OF }, (_, i) => {
        const { child, done } = runPartitionWorker({ script: __filename, part: i, of: OF });
        children.push(child);
        return done;
    });
    const cleanup = () => { for (const c of children) { try { c.kill('SIGKILL'); } catch { /* */ } } };
    process.on('exit', cleanup);
    process.on('SIGTERM', () => { cleanup(); process.exit(1); });
    process.on('SIGINT', () => { cleanup(); process.exit(1); });
    Promise.allSettled(jobs).then((settled) => {
        try {
            const bad = settled.find((x) => x.status === 'rejected');
            if (bad) throw bad.reason;
            const parts = settled.map((x) => x.value);
            const totalPaths = parts[0].totalPaths;
            for (const part of parts) assert.strictEqual(part.totalPaths, totalPaths, 'workers agree on the full path list');
            // Compare the path inventory itself, not just its size.
            const basePaths = JSON.stringify(parts[0].paths || []);
            for (const part of parts) assert.strictEqual(JSON.stringify(part.paths || []), basePaths, 'workers agree on the path inventory');
            const statuses = {};
            let asked = 0, answered = 0;
            for (const part of parts) {
                asked += part.asked;
                answered += part.answered;
                assert.strictEqual(part.answered, part.expected, 'each worker had every one of its requests answered as expected');
                for (const [k, v] of Object.entries(part.statuses)) statuses[k] = (statuses[k] || 0) + v;
                for (const origin of part.outbound || []) outbound.add(origin);
            }
            process.stdout.write(`    (${totalPaths} paths × 4 people; ${answered}/${totalPaths * 4} answers ${JSON.stringify(statuses)})\n`);
            // Every path as every person, each one answered with the reply the fixture expected (no 5xx, no missing reply).
            assert.strictEqual(asked, totalPaths * 4, `${asked} requests asked for ${totalPaths * 4}`);
            assert.strictEqual(answered, totalPaths * 4, `${answered} expected answers for ${totalPaths * 4} requests`);
            // A dependency some person's requests reach (anonymous may be refused before it) was asked by one of the workers.
            for (const part of parts) assert.deepStrictEqual(part.dependencies, parts[0].dependencies, 'workers agree on the dependencies');
            assert.ok(Array.isArray(parts[0].dependencies) && parts[0].dependencies.length > 0, 'the workers name the dependencies they answered as down');
            checkDependencies(parts[0].dependencies);
            console.log('security: private rooms and DMs: 7 checks passed (4 workers)');
            cleanup();
            process.exit(0);
        } catch (e) { cleanup(); console.error(e); process.exit(1); }
    });
}
