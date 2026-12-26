'use strict';
/**
 * The front page's "Stream chats" list opens each channel by its owner's stable subject (plan 06 ID-02, 12-23).
 * server/web/home.js linked every channel to openvibe.live/@<username>, read from the ctx_users projection, and merged
 * rows by that name. After a rename the old name can belong to someone else: the row then opened a different person's
 * channel, and two owners holding the same name for a moment (one rename synced, the other not yet) became one row.
 * The link is now Live's /u/<subject> (what Global's "said in" chip and a mention's notice already use), the face is
 * Network's /avatar/u/<subject>, and /@name stays only for an owner the projection has no subject for.
 *
 * Checked on the real page (GET /) and the signed-in compact rows, on the first render and again after the rename and
 * the cache's next read, for: an ordinary renamed owner, another person who took the old name, a decorated display
 * name, a display name that looks like an @mention, an owner with no subject (legacy) or a malformed one, and lines
 * that are not a channel's (Global, system lines). An unlisted stream stays out by subject as well as by name (main's
 * rule, #1106): its owner's /u/<subject> is not on the page while it is unlisted, and its lines do not make a row.
 *   node test/home-streams-by-subject.test.js
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('home streams by subject');
let h, db, home;

const RENAMED = 'usr_01KKCNDTNGJF6J0A5T9F902Z8A', TAKER = 'usr_01KKCNDTNGJF6J0A5T9F902Z8B';
const DECOR = 'usr_01KKCNDTNGJF6J0A5T9F902Z8C', MENTION = 'usr_01KKCNDTNGJF6J0A5T9F902Z8D';
const HIDDEN = 'usr_01KKCNDTNGJF6J0A5T9F902Z8F';
const LIVE = 'https://openvibe.live';
const now = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

async function owner(id, username, display_name, subject_id) {
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id, created_at) VALUES (?, ?, ?, ?, ?)', [id, username, display_name, subject_id, now()]);
}
async function lines(channelId, n, { global = 0, type = 'chat', stream = 1 } = {}) {
    for (let i = 0; i < n; i++) {
        await db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, timestamp, channel_user_id)
            VALUES (?, NULL, 'viewer', 'hi', ?, ?, ?, ?)`, [stream, type, global, now(), channelId]);
    }
}
const section = (html) => (/<section class="oc-home-sec" aria-labelledby="oc-h-streams">[\s\S]*?<\/section>/.exec(html) || [''])[0];
const rows = (html) => [...section(html).matchAll(/<a class="oc-stream" href="([^"]*)"><span class="oc-stream-name"><strong>([^<]*)<\/strong>/g)].map((m) => ({ href: m[1], name: m[2] }));
async function page() {
    home._reset();
    const r = await fetch(`${h.base}/`);
    assert.strictEqual(r.status, 200);
    return r.text();
}
async function compact() {
    home._reset();
    return home.sections(await home.activity(), { app: true }).streams;
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    db = require('../server/db/database');
    home = require('../server/web/home');
    // This file's own rows only, so a run on a kept database (plain node, data/pglite) starts from the same place.
    const ours = [9101, 9102, 9103, 9104, 9105, 9106, 9107, 9108];
    await db.run(`DELETE FROM chat_messages WHERE channel_user_id IN (${ours.join(',')})`);
    await db.run(`DELETE FROM ctx_streams WHERE user_id IN (${ours.join(',')})`);
    await db.run(`DELETE FROM ctx_users WHERE id IN (${ours.join(',')})`);
    await owner(9101, 'old_name', 'Old Name', RENAMED);
    await owner(9102, 'star_chan', '✦ Star ✦', DECOR);
    await owner(9103, 'quoter', '@someone', MENTION);
    await owner(9104, 'legacy_chan', 'Legacy Chan', null);
    await owner(9105, 'odd_chan', 'Odd Chan', 'usr_not_a_subject');
    await owner(9106, 'global_only', 'Global Only', 'usr_01KKCNDTNGJF6J0A5T9F902Z8E');
    await lines(9101, 5); await lines(9102, 4); await lines(9103, 4); await lines(9104, 3); await lines(9105, 3);
    // Not a channel's chat: Global lines and system lines name no stream chat, so they add no row.
    await lines(9106, 6, { global: 1 }); await lines(9106, 6, { type: 'system' });
});

t('first render: each channel opens by its owner\'s subject; no subject falls back to /@name; names are shown as they are', async () => {
    const got = rows(await page());
    const by = Object.fromEntries(got.map((r) => [r.name, r.href]));
    assert.strictEqual(by['Old Name'], `${LIVE}/u/${RENAMED}`, 'an ordinary owner opens by subject');
    assert.strictEqual(by['✦ Star ✦'], `${LIVE}/u/${DECOR}`, 'a decorated display name links by subject, its decoration kept');
    assert.strictEqual(by['@someone'], `${LIVE}/u/${MENTION}`, 'a name that looks like a mention is still its own owner, never a link to @someone');
    assert.strictEqual(by['Legacy Chan'], `${LIVE}/@legacy_chan`, 'an owner with no subject keeps the channel page by name');
    assert.strictEqual(by['Odd Chan'], `${LIVE}/@odd_chan`, 'a malformed subject is not used');
    assert.ok(!got.some((r) => r.name === 'Global Only'), 'Global and system lines add no stream chat');
    assert.ok(!section(await page()).includes('/@old_name'), 'no link by the owner\'s handle when the subject is known');
});

t('after a rename, and someone else taking the old name: the link and face stay with each person', async () => {
    // The order a sync can land in: the new holder of old_name arrives (live now) before the renamed owner's row.
    await owner(9107, 'old_name', 'Taker', TAKER);
    await db.run("INSERT INTO ctx_streams (user_id, title, is_live, started_at) VALUES (9107, 'New here', 1, ?)", [now()]);
    let got = rows(await page());
    assert.deepStrictEqual(got.filter((r) => r.href === `${LIVE}/u/${RENAMED}`).map((r) => r.name), ['Old Name'], 'the first owner keeps their own row');
    assert.deepStrictEqual(got.filter((r) => r.href === `${LIVE}/u/${TAKER}`).map((r) => r.name), ['Taker'], 'the new holder of the name is a row of their own, not merged in');
    // Now the rename itself lands: the same account, a new handle and a new public name.
    await db.run("UPDATE ctx_users SET username = 'new_name', display_name = 'New Name' WHERE id = 9101");
    got = rows(await page());
    const renamed = got.filter((r) => r.href === `${LIVE}/u/${RENAMED}`);
    assert.deepStrictEqual(renamed.map((r) => r.name), ['New Name'], 'the renamed owner: same link, current name');
    assert.strictEqual(got[0].href, `${LIVE}/u/${TAKER}`, 'a live channel still comes first');
    assert.ok(!got.some((r) => r.href.includes('/@old_name') || r.href.includes('/@new_name')), 'no handle link for an owner with a subject');

    // The signed-in compact rows: the same links, and the face by the same subject.
    const app = await compact();
    assert.ok(app.includes(`<a href="${LIVE}/u/${RENAMED}">`), 'compact row opens by subject');
    assert.ok(app.includes(`https://openvibe.network/avatar/u/${RENAMED}?s=80`), 'compact row draws the face by subject');
    assert.ok(app.includes(`<a href="${LIVE}/@legacy_chan">`), 'compact row falls back to the name without a subject');
    assert.ok(!/avatar\/u\/usr_not_a_subject|avatar\/(?!u\/)/.test(app), 'no face by name or by a malformed subject');
});

t('an unlisted stream of an owner with a subject stays out: no /u/<subject> row, its lines not counted', async () => {
    await owner(9108, 'hidden_chan', 'Hidden Chan', HIDDEN);
    await db.run("INSERT INTO ctx_streams (id, user_id, title, is_live, unlisted, started_at) VALUES (9801, 9108, 'Back room', 1, 1, ?)", [now()]);
    await lines(9108, 8, { stream: 9801 });
    const full = section(await page());
    assert.ok(!full.includes(`/u/${HIDDEN}`) && !full.includes('Hidden Chan') && !full.includes('Back room'), 'not on the page while unlisted');
    const app = await compact();
    assert.ok(!app.includes(`/u/${HIDDEN}`) && !app.includes(`avatar/u/${HIDDEN}`), 'not in the signed-in rows, not even its face');
    // Listed again: the same owner comes back, by subject.
    await db.run('UPDATE ctx_streams SET unlisted = 0 WHERE id = 9801');
    const back = rows(await page()).filter((r) => r.href === `${LIVE}/u/${HIDDEN}`);
    assert.deepStrictEqual(back.map((r) => r.name), ['Hidden Chan'], 'listed, it is one row opened by its subject');
});

t.run(async () => { if (h && h.close) await h.close(); });
