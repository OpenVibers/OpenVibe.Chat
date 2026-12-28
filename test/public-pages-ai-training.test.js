'use strict';
/**
 * "Use my public posts for AI training" on the site's public pages with chat lines, not only the chat log
 * (server/archive/ai-training.js linesTrain, asked by server/web/pages.js page()): the front page (its Global lines and
 * its Markdown copy), a public room /r/… and a server channel /s/… say noai, noimageai when a person on them turned it
 * off, and nothing when everybody is on. Every line stays and every page stays indexed. A proven relayed name counts
 * as its account, as on the log.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('public-pages-ai-training');
let h, ann, bob, roomSlug, serverSlug;
const get = async (path, accept) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual', headers: accept ? { accept } : {} });
    return { status: r.status, xrobots: r.headers.get('x-robots-tag') || '', signal: r.headers.get('content-signal') || '', text: await r.text() };
};
const robotsOf = (html) => (/<meta name="robots" content="([^"]*)">/.exec(html) || [])[1] || '';
const saysNo = (r) => /\bnoai\b/.test(r.xrobots) && /\bnoimageai\b/.test(r.xrobots) && /\bnoai, noimageai\b/.test(robotsOf(r.text));
const saysNothing = (r) => !/noai/.test(r.xrobots) && !/noai/.test(robotsOf(r.text));
const api = (method, path, u, body) => h.http(method, path, { token: u && u.token, body });
let seq = 0;
const globalLine = (u, text) => h.db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
    VALUES (?, ?, ?, 'chat', 1, 0, 0, ?, ?)`, [u ? u.id : null, u ? u.username : 'guest', text, u ? u.subject_id : null, new Date(Date.now() - 60e3 + (++seq) * 1000).toISOString()]);

t('boot: two accounts, a public room and a public server', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    ann = h.addUser('annpages', { subject: ids.newId('user') });
    bob = h.addUser('bobpages', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const room = await api('POST', '/api/chat/rooms', ann, { name: 'Training Room', visibility: 'public' });
    assert.strictEqual(room.status, 201, room.text);
    roomSlug = room.body.room.slug;
    const server = await api('POST', '/api/chat/servers', ann, { name: 'Training Server', visibility: 'public' });
    assert.ok(server.status === 200 || server.status === 201, server.text);
    serverSlug = server.body.server.slug;
    await globalLine(ann, 'ann says hello to everyone on the network today');
    const said = await api('POST', `/api/chat/rooms/${roomSlug}/messages`, ann, { message: 'ann writes a line in the training room' });
    assert.strictEqual(said.status, 201, said.text);
    const channel = await h.db.get('SELECT slug FROM rooms WHERE server_id = (SELECT id FROM chat_servers WHERE slug = ?) ORDER BY id LIMIT 1', [serverSlug]);
    const inServer = await api('POST', `/api/chat/rooms/${channel.slug}/messages`, ann, { message: 'ann writes a line in the server channel' });
    assert.strictEqual(inServer.status, 201, inServer.text);
});

t('everybody on: the front page, its Markdown copy, the room and the server channel keep the default', async () => {
    for (const path of ['/', `/r/${roomSlug}`, `/s/${serverSlug}`]) {
        const r = await get(path);
        assert.strictEqual(r.status, 200, path);
        assert.ok(saysNothing(r), `${path}: ${r.xrobots} / ${robotsOf(r.text)}`);
        assert.ok(/^index, follow/.test(robotsOf(r.text)), `${path} is indexed`);
    }
    const md = await get('/?format=markdown');
    assert.strictEqual(md.status, 200, md.text.slice(0, 200));
    assert.ok(!/ai-train=no/.test(md.signal) && !/noai/.test(md.xrobots), `${md.signal} / ${md.xrobots}`);
    assert.ok(h.aiTraining.calls.some((c) => (c.subjects || []).includes(ann.subject_id)), 'Network was asked about the person on the page');
});

t('one person off: every public page with their lines says no, and keeps the lines and the index', async () => {
    h.aiTraining.people.set(ann.subject_id, { use: false, revision: 1 });
    h.aiTraining.calls.length = 0;
    // The reader keeps an answer a while; the event is how a change reaches Chat at once (archive-ai-training.test.js).
    require('../server/archive/ai-training')._reset();
    for (const [path, words] of [['/', 'ann says hello'], [`/r/${roomSlug}`, 'ann writes a line in the training room'], [`/s/${serverSlug}`, 'ann writes a line in the server channel']]) {
        const r = await get(path);
        assert.strictEqual(r.status, 200, path);
        assert.ok(saysNo(r), `${path}: ${r.xrobots} / ${robotsOf(r.text)}`);
        assert.ok(r.text.includes(words), `${path}: the line still shows`);
        assert.ok(/^index, follow/.test(robotsOf(r.text)), `${path} stays indexed`);
    }
    const md = await get('/?format=markdown');
    assert.strictEqual(md.status, 200);
    assert.ok(/ai-train=no/.test(md.signal), `the Markdown copy says no too: ${md.signal}`);
    assert.ok(/noai/.test(md.xrobots), md.xrobots);
});

t('a page without their lines says nothing', async () => {
    const other = await api('POST', '/api/chat/rooms', bob, { name: 'Bob Room', visibility: 'public' });
    assert.strictEqual(other.status, 201, other.text);
    await api('POST', `/api/chat/rooms/${other.body.room.slug}/messages`, bob, { message: 'bob writes in his own room' });
    assert.ok(saysNothing(await get(`/r/${other.body.room.slug}`)));
});

t('a proven relayed name on Global counts as its account', async () => {
    h.aiTraining.people.set(ann.subject_id, { use: true, revision: 2 });
    const subject = ids.newId('user');
    h.aiTraining.people.set(subject, { use: false, revision: 1 });
    require('../server/archive/ai-training')._reset();
    assert.ok(saysNothing(await get('/')), 'everybody on again');
    await h.db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, timestamp)
        VALUES (NULL, 'ProvenPagesFan', 'a relayed line from kick about the stream tonight', 'chat', 1, 0, 0, 'kick', ?)`, [new Date().toISOString()]);
    await h.db.run(`INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, created_at, expires_at, verified_at)
        VALUES ('kick', 'provenpagesfan', ?, 'x', ?, ?, ?)`, [subject, new Date().toISOString(), new Date(Date.now() + 600e3).toISOString(), new Date().toISOString()]);
    const r = await get('/');
    assert.ok(r.text.includes('a relayed line from kick'), 'the line shows');
    assert.ok(saysNo(r), `${r.xrobots} / ${robotsOf(r.text)}`);
});

t('a check that fails reads as no', async () => {
    require('../server/archive/ai-training')._reset();
    h.aiTraining.down = true;
    try {
        const r = await get(`/r/${roomSlug}`);
        assert.strictEqual(r.status, 200);
        assert.ok(saysNo(r), `${r.xrobots} / ${robotsOf(r.text)}`);
    } finally { h.aiTraining.down = false; }
});

t.run(async () => { if (h) await h.close(); });
