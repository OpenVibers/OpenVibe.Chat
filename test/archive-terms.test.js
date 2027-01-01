'use strict';
/**
 * The public archive pages are wired to the shared registry terms linker (openvibe-shared/ov-terms-linker), and only the
 * prose people wrote goes to it: a name with no profile link, a place name, inline code and a link label never link,
 * OpenVibe.Chat never links to itself, a noindex page (search) stays as it is, and a permalink's JSON-LD names only the
 * line's own terms. A Markdown heading (#) or quote (>) line is not prose either: the linker skips <h1>-<h6> and
 * <blockquote>, and the archive draws them as typed, so they never link. The linker's own rules and registry handling are tested in OpenVibe.Shared.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-terms');
let h, server, linker, base, say, refOf;
const get = async (path) => { const r = await fetch(`${base}${path}`); return { status: r.status, text: await r.text() }; };
const DAY = '2026-10-26';
const N = 900000 + Math.floor(Math.random() * 90000); // the database can outlive one run
const COVER = `Qz${N}x`;
const TERMS = {
    version: 'terms-1', count: 3,
    terms: [
        { id: 'site:live', label: 'OpenVibe.Live', url: 'https://openvibe.live', summary: 'Watch streams live' },
        { id: 'site:chat', label: 'OpenVibe.Chat', url: 'https://openvibe.chat', summary: 'Chat itself' },
        { id: 'site:party', label: 'OpenVibe.Party', url: 'https://openvibe.party', summary: 'Watch together' },
    ],
};
const count = (text, id) => (text.match(new RegExp(`data-ov-term="${id}"`, 'g')) || []).length;
const textOf = (html) => [...html.matchAll(/<span class="ov-logs-text">(.*?)<\/span><\/div>/gs)].map((m) => m[1]);

t('archive pages link registry terms in what people wrote, and nowhere else', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    h.setTerms(TERMS);
    const db = require('../server/db/database');
    // A covered word in a relayed name: the name draws as plain text (no profile link), so only the prose rule keeps it out.
    await db.run('INSERT INTO archive_blackouts (words) VALUES (?)', [COVER]);
    say = (channel, username, message, at) => db.logRelayMessage({ platform: 'kick', channel, channelName: 'Desk', username, message, sentAt: `${DAY}T${at}:00Z` });
    const main = `tm${N}`, code = `tc${N}`, label = `tl${N}`;
    // The shared density rule allows one link per 60 words, so the first line is long.
    await say(main, `[Kick] PartyHost${N}`, `Meet me at OpenVibe.Party tonight ${'and bring snacks '.repeat(22)}`, '10:14');
    await say(main, `[Kick] Fan of OpenVibe.Live ${COVER}`, 'Watch OpenVibe.Live now, OpenVibe.Chat is home. <b>hi</b>', '10:15');
    await say(code, `[Kick] Coder${N}`, 'Try `OpenVibe.Live` or ```OpenVibe.Live``` today, OpenVibe.Party later', '11:00');
    await say(label, `[Kick] Linker${N}`, 'See [OpenVibe.Live](https://example.test/x) then OpenVibe.Party', '11:05');
    refOf = async (like) => `l${(await db.get('SELECT id FROM relay_log WHERE message LIKE ?', [like])).id}`;
    const watchRef = await refOf('Watch OpenVibe.Live now%');

    // The routes with a linker whose first registry read is held: link() never waits on the network, so pages draw plain.
    const { createLinker } = require('openvibe-shared/ov-terms-linker');
    const config = require('../server/config');
    let open, reads = 0;
    const gate = new Promise((ok) => { open = ok; });
    linker = createLinker({ url: config.networkInternalUrl, site: 'chat', fetch: async (...a) => { reads++; await gate; return fetch(...a); } });
    const express = require('express');
    const app = express(); app.use(require('cookie-parser')()); app.use(express.urlencoded({ extended: false }));
    app.use(require('../server/archive/pages').createLogRoutes({ config, terms: linker }));
    app.use((req, res) => res.status(404).send('not found'));
    server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
    base = `http://127.0.0.1:${server.address().port}`;

    const day = `/logs/relay/kick/${main}/${DAY}`;
    const slow = await Promise.all([get(day), get(day)]);
    for (const r of slow) {
        assert.strictEqual(r.status, 200);
        assert.ok(r.text.includes('Watch OpenVibe.Live now') && !r.text.includes('data-ov-term='), 'before the registry answers the text stays plain');
    }
    assert.strictEqual(reads, 1, 'pages at once share one registry read');
    open();
    await linker.refresh();   // the read already under way, not another

    let r = await get(day);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes(`Fan of OpenVibe.Live <span class="ov-logs-black"`), 'the covered name draws plain');
    assert.ok(r.text.includes('<span class="ov-logs-text">Watch <a class="ov-term" href="https://openvibe.live" data-ov-term="site:live"'), 'the line links OpenVibe.Live, not its author');
    assert.strictEqual(count(r.text, 'site:live'), 1, 'once: not in the name');
    assert.strictEqual(count(r.text, 'site:party'), 1);
    assert.ok(!r.text.includes('data-ov-term="site:chat"'), 'OpenVibe.Chat does not link to itself');
    assert.ok(r.text.includes('&lt;b&gt;hi&lt;/b&gt;'), 'what people wrote stays escaped');
    assert.ok(/"mentions":\[\{"@type":"DefinedTerm","name":"OpenVibe.Party"/.test(r.text), 'the day carries its terms as JSON-LD');
    for (const html of textOf(r.text)) assert.ok(!/<a (?!class="ov-term")/.test(html), 'only term anchors inside a line');

    r = await get(`/logs/relay/kick/${code}/${DAY}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('Try `OpenVibe.Live` or ```OpenVibe.Live``` today, <a class="ov-term" href="https://openvibe.party"'), 'inline code stays as typed; the prose after it links');
    assert.strictEqual(count(r.text, 'site:live'), 0, 'nothing in code links');

    r = await get(`/logs/relay/kick/${label}/${DAY}`);
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('See [OpenVibe.Live](https://example.test/x) then <a class="ov-term" href="https://openvibe.party"'), 'a link label stays as typed; the prose after it links');
    assert.strictEqual(count(r.text, 'site:live'), 0, 'a link label does not link');

    const person = await get(`/logs/u/PartyHost${N}?platform=kick`);
    assert.strictEqual(person.status, 200);
    assert.ok(person.text.includes('Meet me at <a class="ov-term" href="https://openvibe.party"'), 'a person page links the prose too');

    const line = await get(`/logs/m/${watchRef}`);
    assert.strictEqual(line.status, 200);
    assert.ok(line.text.includes('data-ov-term="site:party"'), 'the chat around a line links too');
    assert.strictEqual(count(line.text, 'site:live'), 1, 'the line itself, not the name in its heading or the list');
    const ld = /"@type":"Comment".*?<\/script>/s.exec(line.text)[0];
    assert.ok(ld.includes('"name":"OpenVibe.Live"') && !ld.includes('"name":"OpenVibe.Party"'), 'the line names only its own terms');
    const coded = await get(`/logs/m/${await refOf('Try %')}`);
    const codedLd = /"@type":"Comment".*?<\/script>/s.exec(coded.text)[0];
    assert.ok(codedLd.includes('"name":"OpenVibe.Party"') && !codedLd.includes('"name":"OpenVibe.Live"'), 'code is not a mention in JSON-LD either');

    const search = await get('/logs/search?q=snacks');
    assert.strictEqual(search.status, 200);
    assert.ok(search.text.includes('<mark>snacks</mark>') && search.text.includes('OpenVibe.Party'), 'search finds the line');
    assert.ok(!search.text.includes('data-ov-term='), 'a noindex page gets no links');
    await Promise.all([get(day), get(day)]);
    assert.strictEqual(reads, 1, 'one registry read for every page');
    assert.strictEqual(h.netTerms.calls, 1);
});

t('markdown-heading-not-prose: a heading or quote line as typed never links; the prose after it does', async () => {
    const ch = `th${N}`;
    await say(ch, `[Kick] Header${N}`, '# OpenVibe.Party', '12:00');
    await say(ch, `[Kick] Header${N}`, '> OpenVibe.Party is where we watch', '12:01');
    await say(ch, `[Kick] Header${N}`, 'first line\n  ### OpenVibe.Party\n>OpenVibe.Party', '12:02');
    await say(ch, `[Kick] Header${N}`, '#OpenVibe.Party then OpenVibe.Party tonight', '12:03');
    const r = await get(`/logs/relay/kick/${ch}/${DAY}`);
    assert.strictEqual(r.status, 200);
    const lines = textOf(r.text);
    assert.strictEqual(lines.length, 4);
    assert.strictEqual(lines[0], '# OpenVibe.Party', 'a heading stays literal, no anchor');
    assert.strictEqual(lines[1], '&gt; OpenVibe.Party is where we watch', 'a quote stays literal, no anchor');
    assert.strictEqual(lines[2], 'first line\n  ### OpenVibe.Party\n&gt;OpenVibe.Party', 'heading and quote lines inside a message stay literal');
    assert.ok(lines[3].startsWith('#OpenVibe.Party then <a class="ov-term" href="https://openvibe.party"'), 'a hashtag is not a heading; the prose after it links');
    assert.strictEqual(count(r.text, 'site:party'), 1, 'only the prose line links');
    const heading = await get(`/logs/m/${await refOf('# OpenVibe.Party')}`);
    assert.strictEqual(heading.status, 200);
    const ld = /"@type":"Comment".*?<\/script>/s.exec(heading.text)[0];
    assert.ok(!ld.includes('"mentions"'), 'a heading is not a mention in JSON-LD either');
});

t.run(async () => {
    if (linker) linker.close();
    if (server) await new Promise((ok) => server.close(ok));
    if (h) await h.close();
});
