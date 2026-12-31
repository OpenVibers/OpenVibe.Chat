'use strict';
/**
 * A day on Global is the whole day (12-31: the owner pressed the mood line, "Full day", and got an empty page):
 *   - today's mood in full, then what happened (escaped, with its link), then the lines;
 *   - a day with lines of Global's own shows those alone, as before, and is indexed;
 *   - a day nobody wrote in Global itself shows every public room under its name, never a private one, and stays out of the index;
 *   - a day with nothing at all says so; the mood is today's and stands on no other day.
 *   node --import ./test/helpers/pg-preload.mjs test/archive-global-day.test.js
 */
const assert = require('assert');
const { boot } = require('./helpers');

const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
const TODAY = day(0), OWN = day(2), ROOMS = day(4), EMPTY = day(6);
const MOOD = 'Chill and lighthearted: <b>folks</b> share playful banter, and nobody cuts this sentence off before its very last word, which is orchidend.';

(async () => {
    const h = await boot({ env: { CHAT_WEB_URL: 'https://chat.test', CHAT_ARCHIVE_PAGES: '1' } });
    try {
        const db = require('../server/db/database');
        await db.run("INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9101, 'zedalpha', 'Zed Alpha', ?)", ['usr_' + 'A'.repeat(26)]);
        await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id) VALUES (9201, 'orchid-room', 'Orchid Room', 'community', 'public', 9101), (9202, 'orchid-private', 'Orchid Private', 'community', 'private', 9101)");
        const global = (id, text, at) => db.run(`INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, subject_id, timestamp) VALUES (?, 9101, 'zedalpha', ?, 'chat', 1, ?, ?)`, [id, text, 'usr_' + 'A'.repeat(26), at]);
        const room = (id, where, text, at) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, 9101, ?, ?, ?, 0)', [id, where, 'usr_' + 'A'.repeat(26), text, at]);
        await global(9001, 'ownorchid line', `${OWN}T10:00:00.000Z`);
        await room(9001, 9201, 'besideorchid room', `${OWN}T11:00:00.000Z`);
        await room(9002, 9201, 'roomorchid line', `${ROOMS}T11:00:00.000Z`);
        await room(9003, 9202, 'secretorchid line', `${ROOMS}T12:00:00.000Z`);
        await room(9004, 9201, 'todayorchid line', `${TODAY}T00:00:01.000Z`);

        // The mood and the moments as the front page reads them.
        require('../server/chat/room-insight').global = async () => ({ state: 'ready', overview: { text: MOOD }, timeline: [] });
        const asked = [];
        require('../server/chat/global-timeline').dayEvents = async ({ since }) => {
            const d = new Date(since).toISOString().slice(0, 10); asked.push(d);
            if (d === EMPTY) return [];
            return [{ id: 1, ts: `${d}T08:15:00Z`, label: 'Ann went <live>', detail: 'orchid tour', href: 'https://openvibe.live/@ann' },
                { id: 2, ts: `${d}T09:30:00Z`, label: 'A clip', detail: '', href: 'javascript:alert(1)' },
                { id: 3, ts: `${d}T09:40:00Z`, label: 'Elsewhere', detail: '', href: '/\\evil.example' }];
        };
        const get = async (d) => { const r = await fetch(`${h.base}/logs/global/${d}`, { headers: { Accept: 'text/html' } }); return { status: r.status, text: await r.text(), robots: r.headers.get('x-robots-tag') }; };
        const main = (t) => t.slice(t.indexOf('class="ov-logs'));

        const today = await get(TODAY), body = main(today.text);
        assert.strictEqual(today.status, 200);
        assert.ok(body.includes('&lt;b&gt;folks&lt;/b&gt;') && body.includes('orchidend.'), "today's mood in full, escaped");
        assert.ok(/<time data-clock datetime="[^"]+T08:15:00\.000Z">/.test(body) && body.includes('<a href="https://openvibe.live/@ann">Ann went &lt;live&gt;</a>') && body.includes('orchid tour'), 'what happened, with its time and link');
        assert.ok(body.includes('A clip') && !body.includes('javascript:') && body.includes('Elsewhere') && !body.includes('evil.example'), 'only a real address is a link');
        assert.ok(body.indexOf('ov-logs-mood') < body.indexOf('ov-logs-moments') && body.indexOf('ov-logs-moments') < body.indexOf('todayorchid'), 'the mood, what happened, the lines');

        const rooms = main((await get(ROOMS)).text);
        assert.ok(rooms.includes('Every public chat this day') && rooms.includes('roomorchid line') && rooms.includes('ov-logs-in'), 'nobody in Global itself: every public room, under its name');
        assert.ok(!rooms.includes('secretorchid'), 'never a private room');
        assert.ok(!rooms.includes('ov-logs-mood'), 'the mood is of today');
        assert.match((await get(ROOMS)).text, /<meta name="robots" content="noindex/, 'the same lines stand on their rooms\' own pages: this one stays out of the index');

        assert.ok(rooms.includes(`href="/logs/global/${OWN}" rel="next"`), 'the arrows go to the nearest day of what is shown');

        const own = await get(OWN);
        assert.ok(own.text.includes('ownorchid line') && !own.text.includes('besideorchid') && !own.text.includes('Every public chat this day'), "Global's own lines alone, as before");
        assert.match(own.text, /<meta name="robots" content="index/, 'and indexed');

        const none = main((await get(EMPTY)).text);
        assert.ok(none.includes('No public archived messages this day.') && !none.includes('ov-logs-moments'), 'a day with nothing says so');
        assert.ok(asked.includes(EMPTY) && asked.includes(TODAY), 'each day asks for its own moments');
        console.log('archive-global-day: ok');
    } finally { await h.close(); }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
