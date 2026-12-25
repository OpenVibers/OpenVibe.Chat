'use strict';
/**
 * Chat Home's friends and requests show each person's face by their subject (plan 06 ID-02, 12-23).
 * The side column's Friends and Requests rows (shell.sideHome, shell.personRow) and Activity's friend requests drew
 * letters unless the person had a Media picture of their own, so a face was never tied to the person. Now a person
 * with a subject and no picture of their own shows Network's picture by subject (/avatar/u/<subject>), which stays
 * theirs after a rename; a person without a known subject keeps their letters, never a picture guessed from a handle.
 *
 * Checked on the first draw and after a rename (someone else then takes the old handle), on /messages and /activity,
 * for: an ordinary renamed friend, an unknown subject (legacy), a decorated display name, a display name that reads
 * like an @mention of another friend, a friend with their own Media picture, a Network friend Chat has never seen, an
 * incoming request with and without a subject, and the agent row (not a person: no subject, no picture).
 *   node test/home-friends-by-subject.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const shell = require('../server/web/shell');

const t = suite('home-friends-by-subject');
let h, me, ana, legacy, deco, mimic, pic, asker, oldAsker, erin;
const NET = 'https://openvibe.network/avatar/u/';

const page = async (path, u) => {
    const r = await fetch(`${h.base}${path}`, { headers: { cookie: `ov_token=${u.token}` } });
    return { status: r.status, text: await r.text() };
};
/** The rows of one section (by its heading id), one string each. */
const sectionRows = (html, headingId) => {
    const at = html.indexOf(`aria-labelledby="${headingId}"`);
    assert.ok(at > 0, `the ${headingId} section is on the page`);
    const sec = html.slice(at, html.indexOf('</section>', at));
    return sec.match(/<li class="oc-row[^"]*">[\s\S]*?<\/li>/g) || [];
};
const rowOf = (rows, name) => {
    const row = rows.find((r) => r.includes(`>${name}</strong>`));
    assert.ok(row, `a row for ${name}:\n${rows.join('\n')}`);
    return row;
};
const byNetwork = (row, u) => row.includes(`<img src="${NET}${u.subject_id || u.subject}?s=80"`);
const sync = async (...users) => { for (const u of users) await h.ctx.upsertUser(h.live.users.get(u.id)); };

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    me = h.addUser('me', { subject: ids.newId('user') });
    ana = h.addUser('ana', { subject: ids.newId('user'), display_name: 'Ana' });
    legacy = h.addUser('legacy', { display_name: 'Old Timer' });
    deco = h.addUser('zed', { subject: ids.newId('user'), display_name: '✦ Zed ✦' });
    mimic = h.addUser('mimic', { subject: ids.newId('user'), display_name: '@ana' });
    pic = h.addUser('pic', { subject: ids.newId('user'), display_name: 'Pic' });
    asker = h.addUser('asker', { subject: ids.newId('user'), display_name: 'Asker' });
    oldAsker = h.addUser('oldasker', { display_name: 'Old Asker' });
    h.live.users.get(pic.id).avatar_url = 'https://openvibe.media/u/pic/face.webp';
    await sync(me, ana, legacy, deco, mimic, pic, asker, oldAsker);
    for (const u of [ana, legacy, deco, mimic, pic]) {
        await h.db.run("INSERT INTO dm_contacts (user_id, contact_id, status) VALUES (?, ?, 'friend') ON CONFLICT (user_id, contact_id) DO UPDATE SET status = 'friend'", [me.id, u.id]);
    }
    for (const u of [asker, oldAsker]) {
        await h.db.run("INSERT INTO dm_contacts (user_id, contact_id, status) VALUES (?, ?, 'incoming') ON CONFLICT (user_id, contact_id) DO UPDATE SET status = 'incoming'", [me.id, u.id]);
    }
    // A Network friend Chat has never talked to: Network knows the subject and the name.
    erin = { subject: ids.newId('user') };
    h.netFriends.names.set(erin.subject, { username: 'erin', display_name: 'Erin' });
    h.netFriends.circle.set(me.subject_id, [erin.subject]);
});

const checkFriends = (rows, { anaName }) => {
    assert.ok(!rows.some((r) => /openvibe\.network\/avatar\/(?!u\/usr_)/.test(r)), 'no picture is addressed by a name');
    const a = rowOf(rows, anaName);
    assert.ok(byNetwork(a, ana), `the renamed friend's face by subject:\n${a}`);
    assert.strictEqual(a.split('<img').length, 2, 'one face');
    const l = rowOf(rows, 'Old Timer');
    assert.ok(!/<img/.test(l), `the unknown subject keeps its letters:\n${l}`);
    assert.match(l, />OT<\/span>/, 'the letters stand in');
    assert.ok(byNetwork(rowOf(rows, '✦ Zed ✦'), deco), 'the decorated name by its subject');
    const m = rowOf(rows, '@ana');
    assert.ok(byNetwork(m, mimic) && !m.includes(ana.subject_id), `a name that reads like a mention is its own person:\n${m}`);
    const p = rowOf(rows, 'Pic');
    assert.ok(p.includes('<img src="https://openvibe.media/u/pic/face.webp"') && !p.includes('openvibe.network/avatar'), 'their own picture first');
    assert.ok(byNetwork(rowOf(rows, 'Erin'), erin), 'a Network friend Chat has never seen, by subject');
};
const checkRequests = (rows) => {
    assert.strictEqual(rows.length, 2, 'two requests');
    assert.ok(byNetwork(rowOf(rows, 'Asker'), asker), 'a request by subject');
    const o = rowOf(rows, 'Old Asker');
    assert.ok(!/<img/.test(o) && />OA<\/span>/.test(o), `a legacy request keeps its letters:\n${o}`);
};

const drawn = async (anaName) => {
    for (const path of ['/messages', '/activity']) {
        const r = await page(path, me);
        assert.strictEqual(r.status, 200, `${path}: ${r.status}`);
        checkFriends(sectionRows(r.text, 'oc-side-friends'), { anaName });
        checkRequests(sectionRows(r.text, 'oc-side-requests'));
        // The agent row is not a person: no subject, no picture.
        const at = r.text.indexOf('oc-side-agent');
        const agent = at > 0 ? r.text.slice(at, r.text.indexOf('</ul>', at)) : '';
        assert.ok(agent.includes('href="/vibe"') && !/<img|usr_/.test(agent), `the agent row: ${agent}`);
        if (path === '/activity') checkRequests(sectionRows(r.text, 'oc-act-requests'));
    }
};

t('the first draw: friends and requests by subject, the rest by letters', async () => {
    await drawn('Ana');
});

t('after a rename: the same face, the new name, nothing of whoever took the old handle', async () => {
    const row = h.live.users.get(ana.id);
    row.username = 'anabelle';
    row.display_name = 'Anabelle';
    row.identity_revision = 2;   // a rename is a newer identity revision (the projection's guard)
    await sync(ana);
    const taker = h.addUser('ana', { subject: ids.newId('user'), display_name: 'Not Ana' });
    await sync(taker);
    await drawn('Anabelle');
    const html = (await page('/messages', me)).text;
    assert.ok(!html.includes('>Ana</strong>'), 'the old name is gone');
    assert.ok(!html.includes(taker.subject_id), 'nothing of whoever holds the old handle now');
});

t('personRow: a subject that is not one is no picture', () => {
    const row = shell.personRow({ id: 9, username: 'x', display_name: 'X Y', subject_id: 'ana' });
    assert.ok(!/<img/.test(row) && />XY<\/span>/.test(row), row);
    assert.strictEqual(shell.subjectOf({ subject: ana.subject_id }), ana.subject_id);
    assert.strictEqual(shell.subjectOf({ subject_id: '../avatar/ana' }), '');
});

t.run(async () => { if (h && h.close) await h.close(); });
