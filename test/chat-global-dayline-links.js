'use strict';
/**
 * Shared by the chat-global-dayline-archive-*.test.js files (one archive mode per process, since config is read once):
 * Global's home page, in both layouts (a guest gets the public page, a signed-in reader the app shell), always shows
 * today's AI timeline strip, and offers its Full day link only to a viewer /logs/global/<day> actually opens for.
 * Every Full day link the page offers is followed and must answer 200, never the 404 of a closed archive.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

function runDaylineLinks(name, { mode, expect }) {
    const t = suite(name);
    let h;
    const who = {};
    // This run's moments: a database another run left rows in (data/pglite outside npm test) does not answer for them.
    const tag = require('crypto').randomBytes(4).toString('hex');
    const text = { kept: `Dayline moment ${tag}`, removed: `Dayline removed line ${tag}`, unsourced: `Dayline unsourced moment ${tag}` };
    const get = async (path, person = null) => {
        const r = await fetch(`${h.base}${path}`, { redirect: 'manual', headers: { accept: 'text/html', ...(person ? { cookie: `ov_token=${person.token}` } : {}) } });
        return { status: r.status, text: await r.text() };
    };

    t('boot', async () => {
        h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', ...(mode == null ? {} : { CHAT_ARCHIVE_PAGES: mode }) } });
        who.guest = null;
        who.plain = h.addUser('daylineplain', { role: 'user' });
        who.staff = h.addUser('daylinestaff', { role: 'admin' });
        who.bannedStaff = h.addUser('daylinebanned', { role: 'admin' });
        h.live.users.get(who.bannedStaff.id).is_banned = 1;
        const db = require('../server/db/database');
        const ts = new Date().toISOString().slice(0, 19).replace('T', ' '); // stored form: UTC, no zone
        // A Global moment shows only while its source is a public Global line (server/chat/global-timeline.js), with
        // the line's current text: one that stays, one a moderator takes out of the log, and an old one with no source.
        const author = h.addUser('daylineauthor', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2D1' });
        const line = async (message) => Number((await db.run(
            `INSERT INTO chat_messages (user_id, subject_id, username, message, message_type, is_global, timestamp)
             VALUES (?, ?, ?, ?, 'chat', 1, ?)`, [author.id, author.subject_id, author.username, message, ts])).lastInsertRowid);
        const kept = await line(text.kept), removed = await line(text.removed);
        const written = await db.addChatTimelineEvents('global', 0, [
            { ts, label: text.kept, detail: 'today', kind: 'moment', message_id: kept },
            { ts, label: text.removed, detail: 'today', kind: 'moment', message_id: removed },
            { ts, label: text.unsourced, detail: 'today', kind: 'moment' },
        ]);
        assert.strictEqual(written.mirror.length, 3, 'all three moments are stored');
        await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = ?', [removed]);
    });

    t(`Full day shows exactly where /logs opens (${mode == null ? 'archive on' : `CHAT_ARCHIVE_PAGES=${mode}`})`, async () => {
        const day = new Date().toISOString().slice(0, 10);
        for (const [person, linked] of Object.entries(expect)) {
            const page = await get('/', who[person]);
            assert.strictEqual(page.status, 200, `${person}: home page`);
            const strip = page.text.match(/<nav class="oc-global-dayline"[\s\S]*?<\/nav>/)?.[0] || '';
            assert.ok(strip.includes(text.kept), `${person}: the strip renders`);
            // (The room's own history below may still show the line: only the public log and its moments leave it out.)
            assert.ok(!strip.includes(text.removed), `${person}: a moment whose line left the public log is not shown`);
            assert.ok(!strip.includes(text.unsourced), `${person}: a moment with no public source is not shown`);
            const layout = who[person] ? 'app shell' : 'public page';
            const href = `href="/logs/global/${day}"`;
            assert.strictEqual(page.text.includes(href), linked, `${person} (${layout}): Full day link ${linked ? 'offered' : 'not offered'}`);
            assert.strictEqual(page.text.includes('>Full day</a>'), linked, `${person} (${layout}): no stray Full day text`);
            const target = await get(`/logs/global/${day}`, who[person]);
            assert.strictEqual(target.status === 200, linked, `${person}: the link is offered exactly when /logs/global/${day} opens (got ${target.status})`);
        }
    });

    return t;
}

module.exports = { runDaylineLinks };
