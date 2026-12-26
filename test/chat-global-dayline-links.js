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
        await db.addChatTimelineEvents('global', 0, [{ ts, label: 'Dayline moment', detail: 'today', kind: 'moment' }]);
    });

    t(`Full day shows exactly where /logs opens (${mode == null ? 'archive on' : `CHAT_ARCHIVE_PAGES=${mode}`})`, async () => {
        const day = new Date().toISOString().slice(0, 10);
        for (const [person, linked] of Object.entries(expect)) {
            const page = await get('/', who[person]);
            assert.strictEqual(page.status, 200, `${person}: home page`);
            assert.ok(page.text.includes('class="oc-global-dayline"') && page.text.includes('Dayline moment'), `${person}: the strip renders`);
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
