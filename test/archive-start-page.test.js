'use strict';
/**
 * The /logs start page (server/archive/pages.js): one search box that takes words and names, where as one row of chips,
 * the newest public lines in the first answer (the older ones behind a link the page follows by itself) and every place
 * with public lines, streams' chats by their streamer included, with its lines today and this week. Everything on it is
 * read through the archive's rules: private rooms, direct messages, removed and deleted lines, covered words, people who
 * left the log and relayed names whose log is off never show, in the lines, the rooms or their counts.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-start-page');
const SITE = 'https://openvibe.chat';
const DAY = new Date().toISOString().slice(0, 10);
const YESTERDAY = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const T = (s) => `${DAY}T00:00:${String(s).padStart(2, '0')}.000Z`;
const SA = 'usr_' + 'P'.repeat(26), SC = 'usr_' + 'Q'.repeat(26), SS = 'usr_' + 'R'.repeat(26), SH = 'usr_' + 'T'.repeat(26);
let h;
const get = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    const text = await r.text();
    // Only what the page says (the archive's own part), so the site's frame cannot hide or fake a word.
    const own = text.slice(text.indexOf('<div class="ov-logs'), text.lastIndexOf('</main>') > 0 ? text.lastIndexOf('</main>') : undefined);
    return { status: r.status, text, own };
};

t('boot and seed every kind of line', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    for (const [id, username, display, subject] of [[9901, 'alicepine', 'Alice Pine', SA], [9902, 'carolpine', 'Carol Pine', SC], [9903, 'streamstar', 'Stream Star', SS], [9904, 'hiddenstar', 'Hidden Star', SH]]) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [id, username, display, subject]);
    }
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [SC]);
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id, archive_public) VALUES (9911, 9903, 71, 1), (9912, 9904, 72, 0)');
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9921, 'pine-room', 'Pine Room', 'community', 'public', 9901, NULL), (9922, 'pine-private', 'Pine Members', 'community', 'private', 9901, NULL)");
    await db.run("INSERT INTO archive_blackouts (words) VALUES ('Jane Pinewood')");
    const cm = (id, { stream = null, owner = null, user = 9901, anon = null, name = 'alicepine', text, global = 1, deleted = 0, subject = SA, at, removed = null, held = null }) => db.run(
        `INSERT INTO chat_messages (id, stream_id, channel_user_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp, archive_removed_at, held)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'chat', ?, ?, 0, ?, ?, ?, ?)`, [id, stream, owner, user, anon, name, text, global, deleted, subject, at, removed, held]);
    for (let i = 0; i < 45; i++) await cm(9800 + i, { text: `fillerpine ${i}`, at: `${YESTERDAY}T10:${String(i).padStart(2, '0')}:00.000Z` });
    await cm(9851, { text: 'globalpine said', at: T(1) });
    await cm(9852, { stream: 9911, owner: 9903, global: 0, text: 'streampine said', at: T(2) });
    await cm(9853, { stream: 9912, owner: 9904, global: 0, text: 'secretpine unconfirmed stream', at: T(3) });
    await cm(9854, { text: 'removedpine line', at: T(4), removed: T(5) });
    await cm(9855, { text: 'quietpine line', at: T(5), deleted: 1, held: 'automod' });
    await cm(9856, { user: 9902, name: 'carolpine', subject: SC, text: 'optoutpine line', at: T(6) });
    await cm(9857, { text: 'call Jane Pinewood now', at: T(7) });
    await cm(9858, { user: null, anon: 'anon777', name: 'anon777', subject: null, text: 'anonpine said', at: T(8) });
    const rm = (id, room, text, at) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, 9901, ?, ?, ?, 0)', [id, room, SA, text, at]);
    await rm(9861, 9921, 'roompine said', T(9));
    for (let i = 0; i < 5; i++) await rm(9870 + i, 9922, `privatepine ${i}`, T(10 + i));
    const conv = (await db.get('INSERT INTO dm_conversations (created_by) VALUES (?) RETURNING id', [9901])).id;
    await db.run('INSERT INTO dm_messages (conversation_id, sender_id, message, sender_subject_id) VALUES (?, ?, ?, ?)', [conv, 9901, 'dmpine secret', SA]);
    await db.logRelayMessage({ platform: 'kick', channel: 'pinechan', channelName: 'Pine Channel', username: 'KickPal', message: 'kickpine said', sentAt: T(20) });
    await db.run("INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at) VALUES (0, 'kick', 'offfan', ?)", [`${DAY}T00:00:00.000Z`]);
    await db.logRelayMessage({ platform: 'kick', channel: 'pinechan', channelName: 'Pine Channel', username: 'OffFan', message: 'namedoffpine said', sentAt: T(21) });
});

t('the first answer carries the newest public lines, newest first, under one search box and one row of chips', async () => {
    const r = await get('/logs');
    assert.strictEqual(r.status, 200);
    const order = ['kickpine said', 'roompine said', 'anonpine said', 'streampine said', 'globalpine said'].map((w) => r.own.indexOf(w));
    assert.ok(order.every((at) => at > 0), `every public line is in the HTML: ${order}`);
    assert.deepStrictEqual([...order].sort((a, b) => a - b), order, 'newest first');
    assert.strictEqual((r.own.match(/<form /g) || []).length, 1, 'one form');
    assert.ok(r.own.includes('data-ov-searchbox="/logs/suggest"'), 'the shared search box, which offers names');
    for (const label of ['Everywhere', 'OpenVibe', 'Kick']) assert.ok(r.own.includes(`>${label}</a>`), `${label} chip`);
    // A platform is offered once the log has a line of it (server/chat/platforms.js seen), the big three like any other.
    for (const label of ['Twitch', 'YouTube']) assert.ok(!r.own.includes(`>${label}</a>`), `no ${label} chip without a line of it`);
    assert.ok(r.own.includes("Stream Star's stream chat") || r.own.includes('streamstar'), 'a stream line says whose stream it was');
    assert.ok(r.own.includes('href="/settings"') && r.own.includes('Take out your own lines'), 'the quiet way out');
    assert.ok(r.text.includes(`<link rel="canonical" href="${SITE}/logs"`), 'canonical stays');
    assert.ok(/<title>Chat logs archive/.test(r.text), 'title stays');
});

t('nothing that is not public shows on the start page, in its lines or by its name', async () => {
    const r = await get('/logs');
    for (const word of ['secretpine', 'removedpine', 'quietpine', 'optoutpine', 'carolpine', 'Pinewood', 'privatepine', 'pine-private', 'Pine Members',
        'dmpine', 'namedoffpine', 'OffFan', 'anon777', 'hiddenstar', 'Hidden Star']) {
        assert.ok(!r.text.includes(word), `${word} never on the start page`);
    }
    assert.ok(r.own.includes('call ') && r.own.includes('ov-logs-black'), 'covered words stay covered with a bar');
    assert.ok(!/>\s*guest\s*</i.test(r.own) && r.own.includes('>anon<'), 'an anon line says anon');
    assert.ok(!/\bheld\b|\bhold\b/i.test(r.own), 'the page says nothing of lines kept from it');
});

t('rooms: every place with public lines, newest first, with its lines today and this week; counts follow the same rules', async () => {
    const r = await get('/logs');
    const rooms = r.own.slice(r.own.indexOf('id="ov-logs-rooms"'));
    const at = (href) => rooms.indexOf(href);
    for (const href of [`/logs/relay/kick/pinechan/${DAY}`, `/logs/rooms/pine-room/${DAY}`, `/logs/@streamstar/${DAY}`, `/logs/global/${DAY}`]) assert.ok(at(href) > 0, `${href} listed`);
    assert.ok(at(`/logs/relay/kick/pinechan/${DAY}`) < at(`/logs/rooms/pine-room/${DAY}`) && at(`/logs/rooms/pine-room/${DAY}`) < at(`/logs/@streamstar/${DAY}`), 'newest first');
    // Global today: globalpine, the covered line and anonpine. The other Global lines are not public and not counted.
    assert.ok(/Global chat<\/b> <span>3 today · 48 this week</.test(rooms), 'Global counts only its public lines');
    assert.ok(rooms.includes('Stream Star</b> <span>1 today · 1 this week<'), 'a stream chat by its streamer, its unconfirmed stream not counted');
    assert.ok(rooms.includes('Pine Channel</b> <span>1 today · 1 this week<'), 'a relayed channel without the name whose log is off');
    assert.ok(!rooms.includes('5 today'), 'the private room does not show by its number');
});

t('a platform gets its chip with its first line', async () => {
    await require('../server/db/database').logRelayMessage({ platform: 'twitch', channel: 'pinechan', channelName: 'Pine Channel', username: 'TwitchFan', message: 'twitchpine said', sentAt: T(1) });
    require('../server/chat/platforms').seen.reset();
    const r = await get('/logs');
    assert.ok(r.own.includes('>Twitch</a>') && r.own.includes('>Kick</a>') && !r.own.includes('>YouTube</a>'), 'Twitch is there now, YouTube still not');
});

t('the chips apply at once: a platform, or OpenVibe itself', async () => {
    const kick = await get('/logs?platform=kick');
    assert.ok(kick.own.includes('kickpine said') && !kick.own.includes('globalpine said') && !kick.own.includes('roompine said'), 'Kick only');
    assert.ok(/href="\/logs\?platform=kick" aria-current="true"/.test(kick.own), 'the chosen chip says so');
    assert.ok(kick.own.includes('name="platform" value="kick"'), 'a search from there stays on Kick');
    const ov = await get('/logs?platform=openvibe');
    assert.ok(ov.own.includes('globalpine said') && ov.own.includes('roompine said') && !ov.own.includes('kickpine said'), 'OpenVibe: no relayed line');
    const found = await get('/logs/search?q=globalpine&platform=openvibe');
    assert.ok(found.own.includes('globalpine'), 'search on OpenVibe finds its lines');
    assert.ok(!(await get('/logs/search?q=kickpine&platform=openvibe')).own.includes('kickpine said'), 'and no relayed one');
});

t('the older lines follow, behind a link the page follows by itself', async () => {
    const r = await get('/logs');
    const more = /<a data-more rel="next" class="ov-logs-chip" href="([^"]+)"/.exec(r.own);
    assert.ok(more, 'a link to the older lines');
    assert.ok(r.text.includes('IntersectionObserver'), 'the page reads them as the end comes near');
    const next = await get(more[1].replace(/&amp;/g, '&'));
    assert.ok(next.own.includes('fillerpine 0') && !next.own.includes('kickpine said'), 'the next page carries the older lines only');
    assert.ok(/<meta name="robots" content="noindex, follow"/.test(next.text), 'an older page stays out of the index');
});

t('one box for words and names: a name the log shows is offered, nobody else', async () => {
    const offer = async (q) => (await (await fetch(`${h.base}/logs/suggest?q=${encodeURIComponent(q)}`)).json()).sections;
    const alice = await offer('alicepine');
    assert.deepStrictEqual(alice[0].items[0], { label: 'Everything Alice Pine said', url: `/logs/u/${SA}`, icon: 'person' });
    assert.strictEqual(alice[1].items[0].url, '/logs/search?q=alicepine', 'the words as a search');
    assert.ok(!JSON.stringify(await offer('pinewords-typed')).replace('q=pinewords-typed', '').includes('pinewords-typed'), 'the typed words are never said back');
    const kick = await offer('KickPal');
    assert.strictEqual(kick[0].items[0].url, '/logs/u/KickPal?platform=kick', 'a relayed name opens on its platform');
    for (const q of ['carolpine', 'anon777', 'OffFan', 'hiddenstar', 'nobodypine']) {
        assert.ok(!(await offer(q)).some((s) => s.id === 'people'), `${q} is not offered`);
    }
    const page = await get('/logs/search?q=alicepine');
    assert.ok(page.own.includes(`href="/logs/u/${SA}"`) && page.own.includes('Everything Alice Pine said'), 'without script the results page offers the name too');
    assert.ok(!(await get('/logs/search?q=carolpine')).own.includes('Everything'), 'not for a person who left the log');
});

t.run(async () => { if (h) await h.close(); });
