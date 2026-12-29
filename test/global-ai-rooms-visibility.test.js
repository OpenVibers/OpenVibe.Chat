'use strict';
/**
 * Ask 53, the people count behind Global's AI-room fold (review of #1079): a room comes out of the fold only for a
 * person's line Global itself shows this reader. A line Global hides (a hidden relay user's, one past its expiry, one
 * said in an unlisted stream of a room whose card is visible, a wall the global standard leaves out, a blocked person's)
 * neither brings the room out nor gives its time away in data-ai-heard. And the count covers every room, not only the
 * rooms of the first page: a room whose person's line is just off the page is listed, so its first AI line after load
 * does not fold it. A count that read too many lines or failed says so ("*=?"): nothing folds on a guess.
 * A slur spelled across one sender's short lines is hidden wherever its pieces were said (global-standard): a piece in a
 * room whose other pieces are Global's own lines, or started before the quiet while, does not count either, however long
 * before it the run began; a run longer than the count follows back makes its room not known. And a count cut short by
 * busy rooms still settles the page's own rooms (one read of them together, then each alone), so they still fold.
 */
const assert = require('node:assert/strict');
const { mark, peopleHeard, heardAttr, renderRows } = require('../server/web/global-room-feed');
const { boot } = require('./helpers');

const QUIET = 120_000;
const subject = (c) => 'usr_01KKCNDTNGJF6J0A5T9F902Z8' + c;
const sqlTime = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');

(async () => {
    // ── The count on its own: a read that found more lines than it reads, and one that failed ──
    const row = { id: 80, message_type: 'chat', message: 'Beep', is_global: false, channel_user_id: 8, stream_channel: 'botroom',
        stream_channel_subject: subject('A'), username: 'AI-Viewer-1', source_platform: 'ai', timestamp: sqlTime(Date.now()) };
    const render = (m) => '<li class="oc-msg">' + m.message + '</li>';
    for (const [why, read] of [
        ['more lines than it reads', async () => ({ rows: [], more: true })],
        ['a failed read', async () => { throw new Error('database away'); }],
        ['a cut-short read, then a failed read of the page\'s rooms', async (q) => { if (q.rooms) throw new Error('database away'); return { rows: [], more: true }; }],
        ['two cut-short reads, then a failed read of one room alone', (() => { let n = 0; return async () => {
            if (++n > 2) throw new Error('database away'); return { rows: [], more: true }; }; })()],
    ]) {
        const heard = await peopleHeard([row], { read, quietMs: QUIET });
        assert.equal(heard.get('o8'), null, why + ': the page\'s room is not known');
        assert.equal(heard.get('*'), null, why + ': nor is a room off the page');
        assert.match(heardAttr(heard), /(^| )\*=\?( |$)/, why);
        assert.doesNotMatch(renderRows([row], render, mark, { heardAt: heard, now: Date.now(), quietMs: QUIET }), /data-ai-folded/, why);
    }
    // Two busy rooms: the first fills the shared read, the second the read of the page's rooms together. The six quiet
    // rooms beside it are each read alone, and still fold.
    {
        const at = sqlTime(Date.now() - 1000);
        const roomRow = (id, extra) => ({ id: id * 10, message_type: 'chat', message: 'Lovely stream', is_global: false, channel_user_id: id,
            stream_channel: 'room' + id, stream_channel_subject: subject(String.fromCharCode(64 + id)), username: 'AI-Viewer-' + id, source_platform: 'ai', timestamp: at, ...extra });
        const person = (id) => roomRow(id, { username: 'speaker', source_platform: 'web', user_id: 99, message: 'I am here with you', id: id * 10 + 1 });
        const quietSix = [1, 2, 3, 4, 5, 6];
        const pageRows = [roomRow(20), ...quietSix.map((id) => roomRow(id))];
        const asked = [];
        const read = async (q) => {
            asked.push(q.rooms);
            if (!q.rooms) return { rows: [person(30)], more: true };
            if (q.rooms.owners.map(Number).includes(20)) return { rows: [person(20)], more: true };
            return { rows: [], more: false };
        };
        const heard = await peopleHeard(pageRows, { read, quietMs: QUIET });
        assert.ok(heard.get('o20') > 0, 'the second busy room: its person counted');
        for (const id of quietSix) assert.equal(heard.get('o' + id), 0, 'room ' + id + ': settled quiet by its own read');
        assert.ok(asked.some((r) => r && r.owners.length === 1 && Number(r.owners[0]) === 1), 'a quiet room was read alone');
        const html = renderRows(pageRows, render, mark, { heardAt: heard, now: Date.now(), quietMs: QUIET });
        assert.equal((html.match(/ data-ai-folded/g) || []).length, 6, 'the six quiet rooms fold');
        assert.match(html, /<summary class="oc-global-ai-fold-toggle">6 rooms with AI viewers<\/summary>/);
        // A room whose own read is cut short and found no person is not known; the others still settle.
        const cutAlone = await peopleHeard(pageRows, { read: async (q) => (!q.rooms || q.rooms.owners.length > 1 || Number(q.rooms.owners[0]) === 3
            ? { rows: [], more: true } : { rows: [], more: false }), quietMs: QUIET });
        assert.equal(cutAlone.get('o3'), null, 'a room its own read cannot settle is not known');
        assert.equal(cutAlone.get('o4'), 0);
    }
    const quiet = await peopleHeard([row], { read: async () => ({ rows: [], more: false }), quietMs: QUIET });
    assert.ok(!quiet.has('*') && quiet.get('o8') === 0, 'a complete read that found no person: the room is quiet');
    assert.match(renderRows([row], render, mark, { heardAt: quiet, now: Date.now(), quietMs: QUIET }), /data-ai-folded/);

    const h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_GLOBAL_AI_QUIET_MS: String(QUIET) } });
    try {
        const db = require('../server/db/database');
        const speaker = h.addUser('speaker');
        const blockedOne = h.addUser('pest', { subject: subject('Z') });
        const reader = h.addUser('reader', { subject: subject('Y') });
        const rooms = {};
        for (const [key, c] of [['relay', 'B'], ['expired', 'C'], ['unlisted', 'D'], ['wall', 'E'], ['blocked', 'F'], ['open', 'G'], ['off', 'H'],
            ['spelled', 'J'], ['early', 'K'], ['busy', 'M'], ['a1', 'N'], ['a2', 'P'], ['a3', 'Q'], ['a4', 'R'], ['a5', 'S'], ['a6', 'T'], ['cut', 'V'],
            ['long', 'W'], ['endless', 'X'], ['busy2', '1'], ['labelA', '2'], ['labelB', '3'], ['labelC', '4']]) {
            const user = h.addUser('room' + key, { subject: subject(c), role: 'streamer' });
            const channel = h.addChannel(user.id);
            await h.setChannelSettings(channel, { slur_filter_enabled: 1 });   // only then does Global leave out what is spelled there
            rooms[key] = { id: user.id, channel, subject: subject(c) };
        }
        const unlistedStream = h.addStream(rooms.unlisted.id, rooms.unlisted.channel, { title: 'Quiet stream' });
        h.live.streams.get(unlistedStream).unlisted = 1;
        await h.ctx.sync();
        const save = async (body) => Number((await db.saveChatMessage({ message_type: 'chat', is_global: false, ...body })).lastInsertRowid);
        const say = (r, extra) => save({ channel_user_id: r.id, user_id: speaker.id, username: 'speaker', message: 'I am here with you', ...extra });

        // Room "off": its person wrote a moment ago, then 50 Global lines pushed the room off the first page; it has no AI
        // line yet (that one arrives after load, test/global-ai-rooms-chrome.test.js).
        await say(rooms.off);
        for (let i = 0; i < 50; i++) await save({ is_global: true, user_id: speaker.id, username: 'speaker', message: 'A Global line number ' + i });

        // The only recent "person" in each of these rooms wrote a line Global does not show.
        await db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (NULL, 'kick', 'HiddenFan')");
        await save({ channel_user_id: rooms.relay.id, username: 'HiddenFan', source_platform: 'kick', message: 'Hello from Kick' });
        const gone = await say(rooms.expired, { auto_delete_at: new Date(Date.now() + 3_600_000).toISOString() });
        await db.run('UPDATE chat_messages SET auto_delete_at = ? WHERE id = ?', [new Date(Date.now() - 1000).toISOString(), gone]);
        await say(rooms.unlisted, { stream_id: unlistedStream });
        await say(rooms.wall, { message: '#'.repeat(200) });
        await save({ channel_user_id: rooms.blocked.id, user_id: blockedOne.id, username: 'pest', message: 'You cannot see me' });
        // A slur spelled one letter a line (global-standard.test.js's fixture): one piece in the room, the rest in Global.
        // The page hides every piece; the count must not keep the room's.
        const letters = ['k', 'y', 'k', 'e'];
        const speller = h.addUser('speller'), early = h.addUser('early');
        await save({ channel_user_id: rooms.spelled.id, user_id: speller.id, username: 'speller', message: letters[0] });
        for (const l of letters.slice(1)) await save({ is_global: true, user_id: speller.id, username: 'speller', message: l });
        // The same, but its first pieces were said in Global before the quiet while began.
        for (const [l, where, ago] of [[letters[0], 'g', QUIET + 20_000], [letters[1], 'g', QUIET + 10_000],
            [letters[2], 'room', QUIET - 40_000], [letters[3], 'g', QUIET - 50_000]]) {
            const id = await save(where === 'g' ? { is_global: true, user_id: early.id, username: 'early', message: l }
                : { channel_user_id: rooms.early.id, user_id: early.id, username: 'early', message: l });
            await db.run('UPDATE chat_messages SET timestamp = ? WHERE id = ?', [sqlTime(Date.now() - ago), id]);
        }
        // A person Global shows: the control, so the count is not simply empty.
        await say(rooms.open);
        for (const key of ['relay', 'expired', 'unlisted', 'wall', 'blocked', 'open', 'spelled', 'early']) {
            await save({ channel_user_id: rooms[key].id, username: 'AI-Viewer-' + key, source_platform: 'ai', message: 'The stream looks good' });
        }

        const page = async (headers) => {
            const html = await (await fetch(h.base + '/', { headers })).text();
            const heard = new Map((html.match(/data-ai-heard="([^"]*)"/)?.[1] || '').split(' ').filter(Boolean).map((p) => p.split('=')));
            const card = (r) => html.match(new RegExp('<li class="oc-global-room"[^>]*data-room-subject="' + r.subject + '"[^>]*>'))?.[0] || '';
            return { html, heard, folded: (r) => / data-ai-folded/.test(card(r)), card };
        };
        const guest = await page();
        assert.ok(guest.card(rooms.open), 'the open room has a card');
        assert.equal(guest.folded(rooms.open), false, 'a person Global shows brings the room out');
        assert.ok(Date.now() - Number(guest.heard.get('o' + rooms.open.id)) < QUIET, 'and says when');
        for (const key of ['relay', 'expired', 'unlisted', 'wall', 'spelled', 'early']) {
            assert.ok(guest.card(rooms[key]), key + ': the room has a card');
            assert.equal(guest.folded(rooms[key]), true, key + ': a line Global does not show does not bring the room out');
            assert.ok(!guest.heard.has('o' + rooms[key].id) && !guest.heard.has('s' + rooms[key].subject),
                key + ': nor does its time reach the page');
        }
        assert.ok(!guest.heard.has('*'), 'the count was complete');
        // A room off the first page is listed too: its first AI line after load does not fold it.
        assert.ok(!guest.html.includes('data-room-subject="' + rooms.off.subject + '"'), 'room "off" is not on the page');
        assert.ok(Date.now() - Number(guest.heard.get('o' + rooms.off.id)) < QUIET, 'room "off": when its person wrote');
        assert.equal(guest.heard.get('s' + rooms.off.subject), guest.heard.get('o' + rooms.off.id));
        // A guest sees the blocked one's line: the room is out. The reader who blocked them sees neither line nor time.
        assert.equal(guest.folded(rooms.blocked), false);
        await db.run('INSERT INTO network_blocks (blocker_subject, blocked_subject, active, revision, updated_at) VALUES (?, ?, 1, 1, 0)',
            [reader.subject_id, blockedOne.subject_id]);
        const signed = await page({ cookie: 'ov_token=' + reader.token });
        assert.ok(!signed.html.includes('href="/auth/login?next=%2F"'), 'the reader is signed in');
        assert.equal(signed.folded(rooms.blocked), true, 'blocked: the room folds for the reader who blocked its person');
        assert.ok(!signed.heard.has('o' + rooms.blocked.id), 'blocked: and its time is not on their page');
        assert.equal(signed.folded(rooms.open), false, 'the open room stays out for them too');

        // Guest labels on: a relay line under the same public label as a guest is the same sender on the page. The guest
        // spelled the first three letters before the quiet while and only the relay's last letter falls inside it: the
        // page hides all four, and the count has no guest anon id to look the label up by (its name read finds name-only
        // lines), so room "labelC" is not known; the relay line neither counts nor gives its time away.
        process.env.CHAT_GUEST_LABELS = '1';
        try {
            const { labelFor } = require('../server/chat/guest-labels');
            const label = labelFor('anon5353', 'c:' + rooms.labelC.id, sqlTime(Date.now()));
            for (const [l, ago] of [[letters[0], QUIET + 30_000], [letters[1], QUIET + 20_000], [letters[2], QUIET + 10_000]]) {
                const id = await save({ channel_user_id: rooms.labelC.id, anon_id: 'anon5353', username: 'anon5353', message: l });
                await db.run('UPDATE chat_messages SET timestamp = ? WHERE id = ?', [sqlTime(Date.now() - ago), id]);
            }
            const relayId = await save({ channel_user_id: rooms.labelC.id, username: label, source_platform: 'kick', message: letters[3] });
            await db.run('UPDATE chat_messages SET timestamp = ? WHERE id = ?', [sqlTime(Date.now() - QUIET + 20_000), relayId]);
            await save({ channel_user_id: rooms.labelC.id, username: 'AI-Viewer-labelC', source_platform: 'ai', message: 'The stream looks good' });
            const relayed = await page();
            assert.ok(!relayed.heard.has('*'), 'relay label: the shared count was complete');
            assert.ok(relayed.card(rooms.labelC), 'relay label: room C has a card');
            assert.ok(!relayed.html.includes(label), 'relay label: the page hides the guest\'s run and the relay line with it');
            for (const k of ['o' + rooms.labelC.id, 's' + rooms.labelC.subject]) {
                assert.equal(relayed.heard.get(k), '?', 'relay label: not known, and the hidden line\'s time does not reach the page (' + k + ')');
            }
            assert.equal(relayed.folded(rooms.labelC), false, 'relay label: a room the count cannot settle does not fold on a guess');
            // The read on its own, scoped to the room as the page's fallbacks read it: the relay line is unsure, not a person.
            const own = await require('../server/chat/history-store').roomPeopleSince({ since: sqlTime(Date.now() - QUIET),
                rooms: { owners: [rooms.labelC.id], subjects: [] } });
            assert.ok(!own.rows.some((r) => Number(r.id) === relayId), 'relay label: the room\'s own read does not count the relay line');
            assert.ok(own.unsure.some((r) => Number(r.id) === relayId), 'relay label: it reads as unsure');
        } finally {
            delete process.env.CHAT_GUEST_LABELS;
        }

        // A slur spelled at the start of a run of short lines that goes on, a line every 45 seconds, for 28 minutes, ending
        // with a short line in room "long": the whole run (43 lines) is on the 50-line page, which hides all of it; the
        // count reads 24 minutes back from the quiet while, and must follow the run further back to hide it too.
        // Room "endless": the same, but the run began before the count follows it (2 h 40 min): its room is not known.
        const backAt = async (who, where, message, ago) => {
            const id = await save(where === 'g' ? { is_global: true, user_id: who.id, username: who.username, message }
                : { channel_user_id: rooms[where].id, user_id: who.id, username: who.username, message });
            await db.run('UPDATE chat_messages SET timestamp = ? WHERE id = ?', [sqlTime(Date.now() - ago), id]);
        };
        const endless = h.addUser('endless');
        for (const [i, l] of letters.entries()) await backAt(endless, 'g', l, 9_600_000 - i * 30_000);
        await db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, timestamp)
            SELECT ?, 'endless', 'ok', 'chat', 1, to_char(?::timestamp - make_interval(secs => 9480 - g * 50), 'YYYY-MM-DD HH24:MI:SS')
            FROM generate_series(0, 188) AS g ORDER BY g`, [endless.id, sqlTime(Date.now())]);
        await backAt(endless, 'endless', 'hi', 30_000);
        for (let i = 0; i < 10; i++) await save({ is_global: true, user_id: speaker.id, username: 'speaker', message: 'Another Global line ' + i });
        const longRun = h.addUser('longrun');
        for (const [i, l] of letters.entries()) await backAt(longRun, 'g', l, QUIET + 1_680_000 - i * 30_000);
        for (let ago = QUIET + 1_560_000; ago >= 60_000; ago -= 45_000) await backAt(longRun, 'g', 'ok', ago);
        await backAt(longRun, 'long', 'hi', 30_000);
        await save({ channel_user_id: rooms.long.id, username: 'AI-Viewer-long', source_platform: 'ai', message: 'The stream looks good' });
        const backed = await page();
        assert.ok(backed.card(rooms.long), 'long: the room has a card');
        assert.ok(!backed.html.includes('>hi<'), 'long: the page hides the run');
        assert.equal(backed.folded(rooms.long), true, 'long: a run Global hides does not bring the room out');
        assert.ok(!backed.heard.has('o' + rooms.long.id) && !backed.heard.has('s' + rooms.long.subject), 'long: nor does its time reach the page');
        assert.equal(backed.heard.get('o' + rooms.endless.id), '?', 'endless: a run longer than the count follows is not known');
        assert.equal(backed.heard.get('s' + rooms.endless.subject), '?');

        // One busy room: 501 people's lines within the quiet while, more than the shared count reads, and a second, said
        // a little earlier, with an AI viewer's line on the page. Then six rooms where only AI viewers talk, newest, so
        // they are the page's. They fold all the same: one line, not six cards.
        await db.run(`INSERT INTO chat_messages (channel_user_id, user_id, username, message, message_type, is_global, timestamp)
            SELECT ?, ?, 'speaker', 'Busy room line ' || g, 'chat', 0, ? FROM generate_series(1, 501) AS g`,
        [rooms.busy2.id, speaker.id, sqlTime(Date.now() - 6000)]);
        await db.run(`INSERT INTO chat_messages (channel_user_id, user_id, username, message, message_type, is_global, timestamp)
            SELECT ?, ?, 'speaker', 'Busy room line ' || g, 'chat', 0, ? FROM generate_series(1, 501) AS g`,
        [rooms.busy.id, speaker.id, sqlTime(Date.now() - 1000)]);
        await save({ channel_user_id: rooms.busy2.id, username: 'AI-Viewer-busy2', source_platform: 'ai', message: 'Lovely stream' });
        const six = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
        for (const key of six) await save({ channel_user_id: rooms[key].id, username: 'AI-Viewer-' + key, source_platform: 'ai', message: 'Lovely stream' });
        const loaded = await page();
        assert.equal(loaded.heard.get('*'), '?', 'the shared count was cut short');
        assert.equal(loaded.folded(rooms.busy), false, 'the busy room has people');
        assert.ok(loaded.card(rooms.busy2), 'the second busy room is on the page');
        assert.equal(loaded.folded(rooms.busy2), false, 'the second busy room has people');
        assert.ok(Date.now() - Number(loaded.heard.get('o' + rooms.busy2.id)) < QUIET, 'and its own read says when');
        for (const key of six) {
            assert.ok(loaded.card(rooms[key]), key + ': on the page');
            assert.equal(loaded.folded(rooms[key]), true, key + ': only AI viewers there, though the shared count was cut short');
            assert.equal(loaded.heard.get('o' + rooms[key].id), '0', key + ': listed as quiet, so the browser folds it too');
        }
        assert.equal((loaded.html.match(/class="oc-global-ai-fold"/g) || []).length, 1, 'one line for all of them');
        assert.match(loaded.html, /<summary class="oc-global-ai-fold-toggle">6 rooms with AI viewers<\/summary>/);

        // A short line whose sender wrote more than the check reads: it cannot be checked, so its room is not known; it
        // neither counts nor gives its time away.
        const chatty = h.addUser('chatty');
        await save({ channel_user_id: rooms.cut.id, user_id: chatty.id, username: 'chatty', message: 'hi' });
        await db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, is_global, timestamp)
            SELECT ?, 'chatty', 'Global chatter number ' || g, 'chat', 1, ? FROM generate_series(1, 501) AS g`, [chatty.id, sqlTime(Date.now())]);
        const cut = await page();
        assert.equal(cut.heard.get('o' + rooms.cut.id), '?', 'cut: not known');
        assert.equal(cut.heard.get('s' + rooms.cut.subject), '?');

        // Guest labels on (CHAT_GUEST_LABELS=1): the page tells a guest apart by its label for the room and day, so a
        // guest's long line in room "labelB" does not split its slur spelled one letter a line in room "labelA", and the
        // page hides all four letters. The count must tell senders apart the same way: no person in A, no time of A.
        process.env.CHAT_GUEST_LABELS = '1';
        try {
            const guestSays = (r, message) => save({ channel_user_id: r.id, anon_id: 'anon4242', username: 'anon4242', message });
            await guestSays(rooms.labelA, letters[0]);
            await guestSays(rooms.labelA, letters[1]);
            await guestSays(rooms.labelB, 'I am here with you');
            await guestSays(rooms.labelA, letters[2]);
            await guestSays(rooms.labelA, letters[3]);
            await save({ channel_user_id: rooms.labelA.id, username: 'AI-Viewer-labelA', source_platform: 'ai', message: 'The stream looks good' });
            const labelled = await page();
            assert.ok(labelled.card(rooms.labelA), 'labels: room A has a card');
            assert.ok(!labelled.html.includes('anon4242'), 'labels: the page shows the label, not the anon id');
            for (const l of letters) assert.ok(!labelled.html.includes('>' + l + '<'), 'labels: the page hides the spelled run');
            assert.equal(labelled.folded(rooms.labelA), true, 'labels: a run the page hides does not bring room A out');
            // (The shared count was cut short by the busy rooms above, so a page room known to be quiet is listed as 0.)
            for (const k of ['o' + rooms.labelA.id, 's' + rooms.labelA.subject]) {
                assert.ok(!labelled.heard.has(k) || labelled.heard.get(k) === '0', 'labels: nor does its time reach the page (' + k + ')');
            }
            assert.ok(Date.now() - Number(labelled.heard.get('o' + rooms.labelB.id)) < QUIET, 'labels: the long line in B counts');

        } finally {
            delete process.env.CHAT_GUEST_LABELS;
        }
        console.log('global-ai-rooms-visibility: ok');
    } finally {
        await h.close();
    }
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
