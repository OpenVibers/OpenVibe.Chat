'use strict';
/**
 * A server's members column shows people by their subject (plan 06 ID-02, 12-22).
 * The column linked each person to openvibe.live/@<username> and showed letters unless they had a Media picture.
 * After a rename the old /@name can belong to someone else. Now a person with a subject links to /u/<subject> and,
 * without a picture of their own, shows Network's picture by subject; a person without a known subject is a plain
 * row, never a /@ link or a picture guessed from a handle.
 *
 * Review of 85ef7821: the card opens by the same subject as the link (Chat's numeric id is not a Network id, so a plain
 * row carries none and is honestly static: nothing to focus, click or open), and a picture that does not load gives way
 * to the person's letters, never a broken face. The mounted check runs the page in Chrome (phone width) with every
 * openvibe.network and openvibe.media request failed at once and the shared card stubbed: no account or card request
 * leaves the machine.
 *
 * Checked on the first draw and after a rename, for: an ordinary renamed member, an unknown subject (legacy), a
 * decorated display name, a display name that reads like an @mention of another member, a member with their own
 * Media picture, and an agent row (not a person: its link stays the composer).
 *   node test/server-members-by-subject.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const fast = require('./helpers/browser');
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
    assert.ok(!rows.some((r) => /data-oc-user="(?!usr_)/.test(r)), `no card opens by Chat's numeric id:\n${rows.join('\n')}`);
    // The renamed member: their subject's link and picture, their current name and handle.
    const a = rowOf(rows, anaName);
    // The link and the card are the same person: both by the subject.
    assert.ok(a.includes(`href="${LIVE}/u/${ana.subject_id}" data-subject="${ana.subject_id}" data-oc-user="${ana.subject_id}">`), a);
    assert.ok(a.includes(`<img src="https://openvibe.network/avatar/u/${ana.subject_id}?s=80"`), a);
    assert.ok(a.includes(`data-oc-av-letters="AN"`), 'the picture carries the letters that stand in when it does not load');
    assert.ok(a.includes(`data-ov-subject="${ana.subject_id}"`), 'the name wears its items once');
    assert.strictEqual(a.split('data-ov-subject=').length, 2, 'once');
    assert.ok(a.includes(`>@${anaHandle} · `) || a.includes(`>@${anaHandle}<`), a);
    // The unknown subject: an honest static row: letters, no link, no picture, no card.
    const l = rowOf(rows, 'Old Timer');
    assert.ok(l.includes('<span class="oc-member-plain">'), l);
    assert.ok(!/href=|<img|data-subject|data-ov-subject|data-oc-user|tabindex|role="button"/.test(l), l);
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
    assert.ok(p.includes('data-oc-av-letters="PI"'), p);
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

// The shared card, stubbed before any script runs (user-card.js's own assignment is ignored): every open is recorded,
// nothing is fetched.
const CARD_STUB = `(() => {
    const rec = { inits: [], shows: [], attached: [] };
    const stub = {
        init(o) { rec.inits.push(o && o.token ? 'token' : 'anon'); },
        attach(el, id) { rec.attached.push({ id: String(id), member: !!(el.closest && el.closest('.oc-member-row')) }); },
        show(key, x, y, opts) { rec.shows.push({ key: String(key), subject: (opts && opts.subject) || null }); return Promise.resolve(); },
        close() {},
    };
    window.__ovCards = rec;
    Object.defineProperty(window, 'OpenVibeUserCard', { configurable: false, get() { return stub; }, set() {} });
})();`;

t('mounted-card-keyboard-and-avatar-fallback: the card by the link\'s subject, by tap and by Enter; the legacy row static; letters for a picture that does not load', async () => {
    if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('    (skipped: no Chrome)'); return; }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-members-subject-'));
    let browser = null, p = null;
    try {
        browser = await b.launch({ tmpDir: tmp });
        p = await fast.openPage(browser, null, { width: 390, height: 844, initScript: CARD_STUB, block: [...fast.EXTERNAL_BLOCK, '*://openvibe.media/*', '*://*.openvibe.media/*'] });
        await p.send('Network.setCookie', { name: 'ov_token', value: owner.token, url: h.base });
        const at = `/s/${slug}`;
        assert.strictEqual(await p.goto(`${h.base}${at}`), true, 'the server page commits');
        assert.ok(await fast.waitFor(p, `window.__ovCards && window.__ovCards.inits.includes('token') && document.querySelector('.oc-members-toggle')`, { timeout: 15000 }), 'chat-shell.js wired the cards');
        // Open the people panel the way a person does; its pictures load (and fail: blocked) once it is shown.
        await p.evaluate(`document.querySelector('.oc-members-toggle').click()`);
        const rowJs = (name) => `[...document.querySelectorAll('.oc-member-row')].find((li) => li.querySelector('strong') && li.querySelector('strong').textContent === ${JSON.stringify(name)})`;
        // A picture that does not load leaves the person's letters, never a broken face (Network's by subject, and Media's).
        const faces = await fast.waitFor(p, `(() => {
            const col = document.querySelector('.oc-col-members');
            if (!col || col.querySelector('.oc-member-row img')) return false;
            const face = (li) => li && li.querySelector('.oc-av') && li.querySelector('.oc-av').textContent;
            return JSON.stringify({ ana: face(${rowJs('Anabelle')}), pic: face(${rowJs('Pic')}), zed: face(${rowJs('✦ Zed ✦')}), old: face(${rowJs('Old Timer')}) });
        })()`, { timeout: 15000 });
        assert.ok(faces, 'every picture that did not load is gone from the column');
        assert.deepStrictEqual(JSON.parse(faces), { ana: 'AN', pic: 'PI', zed: 'ZE', old: 'OT' }, 'the letters stand in');
        // Every member's card is keyed by their subject; nobody by a number.
        const attached = await p.evaluate(`JSON.stringify(window.__ovCards.attached.filter((a) => a.member))`);
        assert.deepStrictEqual(JSON.parse(attached), [], 'on a phone a tap opens the card, nothing is attached');
        // A tap on a member: the card by the subject the link goes to, the page stays.
        await p.evaluate(`${rowJs('Anabelle')}.querySelector('a').click()`);
        let shows = JSON.parse(await p.evaluate(`JSON.stringify(window.__ovCards.shows)`));
        assert.deepStrictEqual(shows, [{ key: ana.subject_id, subject: ana.subject_id }], 'the tap opens the card by subject');
        // The link goes to the same person (Shared's frame may wrap a cross-site link in a silent sign-in hop: its next).
        const href = decodeURIComponent(await p.evaluate(`${rowJs('Anabelle')}.querySelector('a').getAttribute('href')`));
        assert.ok(href.startsWith(`${LIVE}/u/${ana.subject_id}`) || href.includes(`next=${LIVE}/u/${ana.subject_id}?`) || href.endsWith(`next=${LIVE}/u/${ana.subject_id}`), `the same person as the link: ${href.slice(0, 120)}`);
        // The keyboard: focus the row and press Enter (a real key through Chrome): the same card.
        await p.evaluate(`${rowJs('@ana')}.querySelector('a').focus()`);
        assert.strictEqual(await p.evaluate(`document.activeElement === ${rowJs('@ana')}.querySelector('a')`), true, 'the member row takes the focus');
        await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
        await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
        assert.ok(await fast.waitFor(p, `window.__ovCards.shows.length === 2`, { timeout: 5000 }), 'Enter opens the card');
        shows = JSON.parse(await p.evaluate(`JSON.stringify(window.__ovCards.shows)`));
        assert.deepStrictEqual(shows[1], { key: mimic.subject_id, subject: mimic.subject_id }, 'the mimic\'s own card, not the member it names');
        assert.strictEqual(await p.evaluate('location.pathname'), at, 'the page stayed: the card opened instead');
        // The legacy row is honest static: nothing to focus, nothing pointing, a tap opens nothing.
        const legacyRow = JSON.parse(await p.evaluate(`(() => {
            const li = ${rowJs('Old Timer')};
            const plain = li.querySelector('.oc-member-plain');
            return JSON.stringify({ plain: !!plain, focusable: !!li.querySelector('a, button, input, [tabindex], [data-oc-user]'), tab: plain.tabIndex, cursor: getComputedStyle(plain).cursor });
        })()`));
        assert.deepStrictEqual(legacyRow, { plain: true, focusable: false, tab: -1, cursor: 'auto' }, 'a static row, no control');
        await p.evaluate(`${rowJs('Old Timer')}.querySelector('.oc-member-plain').click()`);
        assert.strictEqual(await p.evaluate('window.__ovCards.shows.length'), 2, 'a tap on the legacy row opens no card');
        assert.strictEqual(await p.evaluate('location.pathname'), at);
        // A wide screen: the cards are attached by subject only, and the legacy row has none.
        await p.setViewport(1280, 900);
        assert.strictEqual(await p.goto(`${h.base}${at}`), true, 'the page again, wide');
        assert.ok(await fast.waitFor(p, `window.__ovCards && window.__ovCards.inits.includes('token') && window.__ovCards.attached.some((a) => a.member)`, { timeout: 15000 }), 'the cards are attached');
        const keys = JSON.parse(await p.evaluate(`JSON.stringify(window.__ovCards.attached.filter((a) => a.member).map((a) => a.id).sort())`));
        assert.deepStrictEqual(keys, [owner, ana, deco, mimic, pic].map((u) => u.subject_id).sort(), 'every person by subject, the legacy row not at all');
    } finally {
        await fast.teardown(p, browser);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

t.run(async () => { if (h && h.close) await h.close(); });
