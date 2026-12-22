'use strict';
/**
 * A server's members column shows people by their subject (plan 06 ID-02, 12-22).
 * The column linked each person to openvibe.live/@<username> and showed letters unless they had a Media picture.
 * After a rename the old /@name can belong to someone else. Now a person with a subject links to /u/<subject> and,
 * without a picture of their own, shows Network's picture by subject; a person without a known subject is a plain
 * row (the card by id still opens), never a /@ link or a picture guessed from a handle.
 *
 * Checked on the first draw and after a rename, for: an ordinary renamed member, an unknown subject (legacy), a
 * decorated display name, a display name that reads like an @mention of another member, a member with their own
 * Media picture, and an agent row (not a person: its link stays the composer).
 *   node test/server-members-by-subject.test.js
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const shell = require('../server/web/shell');

const t = suite('server-members-by-subject');
let h, owner, ana, legacy, deco, mimic, pic, slug;
const LIVE = 'https://openvibe.live';
const page = async (path, u) => {
    const r = await fetch(`${h.base}${path}`, { headers: u ? { cookie: `ov_token=${u.token}` } : {} });
    return { status: r.status, text: await r.text() };
};
/** The members column's rows, one string each. */
const memberRows = (html) => {
    const at = html.indexOf('class="oc-members-head"');
    assert.ok(at > 0, 'the members column is on the page');
    return html.slice(at).match(/<li class="oc-row oc-member-row[^"]*">[\s\S]*?<\/li>/g) || [];
};
const rowOf = (rows, name) => {
    const row = rows.find((r) => r.includes(`>${name}</strong>`));
    assert.ok(row, `a row for ${name}: ${rows.join('\n')}`);
    return row;
};
const sync = async (...users) => { for (const u of users) await h.ctx.upsertUser(h.live.users.get(u.id)); };

t('boot', async () => {
    h = await boot();
    owner = h.addUser('owner', { subject: ids.newId('user') });
    ana = h.addUser('ana', { subject: ids.newId('user'), display_name: 'Ana' });
    legacy = h.addUser('legacy', { display_name: 'Old Timer' });
    deco = h.addUser('zed', { subject: ids.newId('user'), display_name: '✦ Zed ✦' });
    mimic = h.addUser('mimic', { subject: ids.newId('user'), display_name: '@ana' });
    pic = h.addUser('pic', { subject: ids.newId('user'), display_name: 'Pic' });
    h.live.users.get(pic.id).avatar_url = 'https://openvibe.media/u/pic/face.webp';
    await sync(owner, ana, legacy, deco, mimic, pic);
    const made = await h.http('POST', '/api/chat/servers/', { token: owner.token, body: { name: 'Name Keepers' } });
    assert.ok(made.body && made.body.server, `server made: ${made.status} ${JSON.stringify(made.body)}`);
    slug = made.body.server.slug;
    for (const u of [ana, legacy, deco, mimic, pic]) {
        const r = await h.http('POST', `/api/chat/servers/${slug}/join`, { token: u.token });
        assert.ok(r.status < 300, `join ${u.username}: ${r.status}`);
    }
});

const check = (rows, { anaName, anaHandle }) => {
    assert.ok(!rows.some((r) => /href="[^"]*\/@/.test(r)), `no row links anyone by a /@name:\n${rows.join('\n')}`);
    assert.ok(!rows.some((r) => /openvibe\.network\/avatar\/(?!u\/)/.test(r)), 'no picture is addressed by a name');
    // The renamed member: their subject's link and picture, their current name and handle.
    const a = rowOf(rows, anaName);
    assert.ok(a.includes(`href="${LIVE}/u/${ana.subject_id}" data-subject="${ana.subject_id}" data-oc-user="${ana.id}"`), a);
    assert.ok(a.includes(`<img src="https://openvibe.network/avatar/u/${ana.subject_id}?s=80"`), a);
    assert.ok(a.includes(`data-ov-subject="${ana.subject_id}"`), 'the name wears its items once');
    assert.strictEqual(a.split('data-ov-subject=').length, 2, 'once');
    assert.ok(a.includes(`>@${anaHandle} · `) || a.includes(`>@${anaHandle}<`), a);
    // The unknown subject: a plain row that still opens the card by id; letters, no link, no picture.
    const l = rowOf(rows, 'Old Timer');
    assert.ok(l.includes(`<span class="oc-member-plain" data-oc-user="${legacy.id}">`), l);
    assert.ok(!/href=|<img|data-subject|data-ov-subject/.test(l), l);
    assert.match(l, /aria-hidden="true">OT<\/span>/, 'the letters stand in');
    // The decorated name: by its subject, the name as the person set it.
    const d = rowOf(rows, '✦ Zed ✦');
    assert.ok(d.includes(`href="${LIVE}/u/${deco.subject_id}"`) && d.includes(`/avatar/u/${deco.subject_id}?s=80`), d);
    // A display name that reads like a mention of another member is still its own person, nobody else's.
    const m = rowOf(rows, '@ana');
    assert.ok(m.includes(`href="${LIVE}/u/${mimic.subject_id}"`) && m.includes(`/avatar/u/${mimic.subject_id}?s=80`), m);
    assert.ok(!m.includes(ana.subject_id), 'no attribution to the member it names');
    // The person's own Media picture comes first.
    const p = rowOf(rows, 'Pic');
    assert.ok(p.includes('<img src="https://openvibe.media/u/pic/face.webp"') && !p.includes('openvibe.network/avatar'), p);
};

t('the first draw: every person by their subject, the rest plain', async () => {
    const r = await page(`/s/${slug}`, owner);
    assert.strictEqual(r.status, 200);
    const rows = memberRows(r.text);
    assert.strictEqual(rows.length, 6, 'six members');
    check(rows, { anaName: 'Ana', anaHandle: 'ana' });
});

t('after a rename: the same link and face, the new name', async () => {
    const row = h.live.users.get(ana.id);
    row.username = 'anabelle';
    row.display_name = 'Anabelle';
    row.identity_revision = 2;   // a rename is a newer identity revision (the projection's guard)
    await sync(ana);
    // Someone else takes the old handle.
    const taker = h.addUser('ana', { subject: ids.newId('user'), display_name: 'Not Ana' });
    await sync(taker);
    const rows = memberRows((await page(`/s/${slug}`, owner)).text);
    check(rows, { anaName: 'Anabelle', anaHandle: 'anabelle' });
    assert.ok(!rows.some((r) => r.includes('>Ana</strong>')), 'the old name is gone');
    assert.ok(!rows.some((r) => r.includes(taker.subject_id)), 'nothing of whoever holds the old handle now');
});

t('an agent row is not a person: its own link, no subject, no picture', () => {
    const html = shell.membersColumn({ groups: [{ title: 'Agents', people: [{ username: '@helper', display_name: 'Helper', roles: ['gpt'], href: '/s/x/general#oc-compose' }] }] });
    const [row] = memberRows(html);
    assert.ok(row.includes('<a href="/s/x/general#oc-compose">'), row);
    assert.ok(!/data-subject|data-ov-subject|<img/.test(row), row);
});

t.run(async () => { if (h && h.close) await h.close(); });
