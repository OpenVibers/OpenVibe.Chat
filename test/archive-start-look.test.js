'use strict';
/**
 * The /logs start page, the second look: names as the site's chat rows show them (an account's display name in its own
 * colour, the account name in the link's title, a stream's chat by its streamer's display name), the rooms with their lines
 * today (the week in the tooltip), a phone line whose time sits on its first row and whose flag opens on a tap, and a box
 * that says it takes words and names. The JSON API answers as before, and a covered word stays covered in a display name.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-start-look');
const SITE = 'https://openvibe.chat';
const DAY = new Date().toISOString().slice(0, 10);
const T = (s) => `${DAY}T00:00:${String(s).padStart(2, '0')}.000Z`;
const SM = 'usr_' + 'M'.repeat(26), SS = 'usr_' + 'S'.repeat(26), SX = 'usr_' + 'X'.repeat(26);
let h;
const page = async (path) => {
    const text = await (await fetch(`${h.base}${path}`)).text();
    return text.slice(text.indexOf('<div class="ov-logs'), text.lastIndexOf('</main>') > 0 ? text.lastIndexOf('</main>') : undefined);
};

t('boot and seed', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    for (const [id, username, display, subject, color] of [[9701, 'marlowfern', 'Marlow Fern', SM, '#ff6b6b'], [9702, 'starfern', 'Star Fern', SS, null],
        [9703, 'oddfern', 'Odd Wickerbaum', SX, 'red;background:url(x)']]) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id, profile_color) VALUES (?, ?, ?, ?, ?)', [id, username, display, subject, color]);
    }
    await db.run('INSERT INTO ctx_streams (id, user_id, channel_id, archive_public) VALUES (9711, 9702, 81, 1)');
    await db.run("INSERT INTO archive_blackouts (words) VALUES ('Wickerbaum')");
    const cm = (id, user, name, subject, text, at, stream = null) => db.run(
        `INSERT INTO chat_messages (id, stream_id, channel_user_id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
         VALUES (?, ?, ?, ?, ?, ?, 'chat', ?, 0, 0, ?, ?)`, [id, stream, stream ? 9702 : null, user, name, text, stream ? 0 : 1, subject, at]);
    await cm(9751, 9701, 'marlowfern', SM, 'fernglobal said', T(1));
    await cm(9752, 9701, 'marlowfern', SM, 'fernstream said', T(2), 9711);
    await cm(9753, 9703, 'oddfern', SX, 'fernodd said', T(3));
});

t('a line shows the display name in the person\'s colour; the account name stays in the link', async () => {
    const own = await page('/logs');
    assert.ok(own.includes(`<a href="/logs/u/${SM}" class="nc" style="--nc:#ff6b6b" title="@marlowfern">Marlow Fern</a>`), 'display name, colour, account name in the title');
    assert.ok(!/>marlowfern</.test(own), 'the account name is not the shown name');
    assert.ok(own.includes('Star Fern&#39;s stream chat'), "a stream's chat by its streamer's display name");
    assert.ok(own.includes(`href="/logs/@starfern/${DAY}"`), 'its address keeps the account name');
});

t('a covered word stays covered in a display name, and a colour that is not a colour is not written', async () => {
    const own = await page('/logs');
    assert.ok(!own.includes('Wickerbaum'), 'the covered word never shows');
    const odd = own.slice(own.lastIndexOf(`/logs/u/${SX}`) - 10, own.indexOf('fernodd said'));
    assert.ok(odd.includes('ov-logs-black') && odd.includes('class="nc"') && !odd.includes('--nc'), odd);
    assert.ok(!own.includes('url(x)'), 'nothing of it reaches the page');
});

t('the JSON API answers as before: the account name, and no look of the pages', async () => {
    const one = await (await fetch(`${h.base}/api/v1/archive/messages/c9752?context=0`)).json();
    const m = one.message || one;
    assert.deepStrictEqual(m.author, { kind: 'account', name: 'marlowfern', subjectId: SM });
    assert.ok(!JSON.stringify(one).includes('Marlow Fern') && !JSON.stringify(one).includes('ff6b6b') && !JSON.stringify(one).includes('Star Fern'), 'no display name or colour');
});

t('the rooms show their lines today; the week is in the tooltip and read out whole', async () => {
    const own = await page('/logs');
    const rooms = own.slice(own.indexOf('id="ov-logs-rooms"'));
    assert.ok(rooms.includes(`title="1 today · 1 this week">`) && rooms.includes('<small aria-hidden="true">1 today</small>'), rooms.slice(0, 800));
    assert.ok(rooms.includes('Star Fern</b> <span>1 today · 1 this week</span>'), 'the whole count stays for a screen reader');
});

t('the box says it takes words and names in every text it walks through', async () => {
    const own = await page('/logs');
    const box = /<input type="search"[^>]*>/.exec(own)[0];
    assert.ok(/placeholder="Search words or a name"/.test(box), box);
    const examples = /data-ov-examples="([^"]+)"/.exec(box)[1].split('|');
    assert.ok(examples.length >= 2 && examples.every((e) => /\bor\b/.test(e) && /name|person/.test(e)), examples.join(' / '));
});

t('phone: the time on the line\'s first row, the flag on a tap with its 44 px target, the sentence\'s link without a taller row', async () => {
    const r = await fetch(`${h.base}/logs`);
    const html = await r.text();
    const phone = /@media \(max-width:480px\)\{:not\(\.ov-logs-words\)>\.ov-logs-line\{display:block[^}]*\}[\s\S]*?\}\}/.exec(html);
    assert.ok(phone, 'a phone line is one block, not a grid that puts the time on a row of its own');
    assert.ok(/\.ov-logs-line>\.ov-logs-at\{float:right/.test(phone[0]), 'the time floats to the end of the first row');
    assert.ok(/\.ov-logs-remove-link\{display:none;[^}]*width:2\.75rem;height:2\.75rem/.test(phone[0]) && /\.ov-logs-open>\.ov-logs-remove-link\{display:grid\}/.test(phone[0]), 'the flag opens, 44 px');
    assert.ok(html.includes("li.classList.toggle('ov-logs-open')"), 'a tap on a line opens it');
    assert.ok(!/a\.ov-logs-quiet\{[^}]*min-height/.test(html) && /a\.ov-logs-quiet::after,[^{]*\{[^}]*height:2\.75rem/.test(html), 'the link\'s target reaches past its row');
});

t.run(async () => { if (h) await h.close(); });
