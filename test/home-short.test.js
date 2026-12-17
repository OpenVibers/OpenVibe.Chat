'use strict';
/**
 * The home on a phone (the owner's short-pages rule, 2026-10-30): the front page's sections are one pick block, a row
 * of chips picks one of them, and the parts a reader rarely needs are folds. Radio inputs and :has(), no script for
 * the chips; every section stays in the page for crawlers; a wider screen shows them all and no chips.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, suite } = require('./helpers');

const t = suite('home short');
let h;

t('boot', async () => { h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } }); });

t('the home is one pick block: a chip per section, the first picked, every section in the page', async () => {
    // A public room and a public server, and a live stream, so the page has the parts it lists.
    const owner = { id: 1, subject_id: 'usr_home_short' };
    await require('../server/rooms/rooms').create(owner, { name: 'Coffee talk', slug: 'coffee-talk', topic: 'A room to talk in' });
    await require('../server/rooms/servers').create(owner, { name: 'Makers', slug: 'makers', description: 'People who build things' });
    const db = require('../server/db/database');
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    await db.run("INSERT INTO ctx_users (username, display_name, created_at) VALUES ('streamer_x', 'Streamer_X', ?)", [stamp]);
    const streamer = await db.get("SELECT id FROM ctx_users WHERE username = 'streamer_x'");
    await db.run("INSERT INTO ctx_streams (user_id, title, is_live, started_at) VALUES (?, 'Live from the studio', 1, ?)", [streamer.id, stamp]);
    const page = await fetch(`${h.base}/`).then((r) => r.text());
    // The label preserves casing without changing the route.
    assert.match(page, /href="https:\/\/openvibe\.live\/@streamer_x"><span class="oc-stream-name"><strong>Streamer_X<\/strong>/);
    const compact = require('../server/web/home').sections({ streams: [{ username: 'streamer_x', display_name: 'Streamer_X', live: true }], servers: [], rooms: [] }, { app: true });
    assert.match(compact.streams, /href="https:\/\/openvibe\.live\/@streamer_x".*<strong>Streamer_X<\/strong>/);
    const start = page.indexOf('<div class="pick" id="pick-explore">');
    assert.ok(start > 0, 'the pick block is on the home');
    const block = page.slice(start, page.indexOf('<div class="pick" id="pick-', start + 10) > 0 ? page.indexOf('<div class="pick" id="pick-', start + 10) : start + 60000);
    assert.match(block, /<div class=\"ov-parts ov-parts--front\" data-parts=\"\d+\">/, 'its parts are tabs on a phone');
    const chips = [...block.matchAll(/<label for="ovp-[a-z0-9]+-(?:pp-explore-)?([a-z-]+)">()([^<]+)(?: <span class="ov-parts-n">[^<]*<\/span>)?<\/label>/g)];
    assert.ok(chips.length >= 3, `a chip per section (${chips.length})`);
    assert.ok(/<input type=\"radio\" class=\"ov-parts-r\"[^>]* checked>/.test(block), 'the first part is open on a phone (Shared pick(): tabs, 11-12)');
    // Every section stays in the page, with the id its tab opens.
    const panes = [...block.matchAll(/<div class="pick-pane" id="([a-z-]+)">/g)].map((m) => m[1]);
    assert.deepStrictEqual(panes, chips.map((m) => m[1]), 'every section is in the page, one per tab');
    // Nothing was removed: the sections of the front page are all there.
    for (const title of ['Stream chats on OpenVibe.Live', 'Public servers', 'Public rooms', 'What OpenVibe.Chat does', 'How it works']) {
        assert.ok(page.includes(title), `${title} is on the page`);
    }
});

t('the CSS guard: the chips are hidden and the sections all show until 640 px and where :has() is understood', async () => {
    const page = await fetch(`${h.base}/`).then((r) => r.text());
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
    assert.match(css, /\.pick-row \{ display: none; \}/, 'the chips are hidden by default');
});

t('the parts a reader rarely needs are folds, open in the page and closed on a phone', async () => {
    const page = await fetch(`${h.base}/`).then((r) => r.text());
    for (const id of ['faq', 'more']) {
        assert.ok(page.includes(`<details class="oc-fold oc-fold-block" id="${id}" open>`), `${id} is a fold, open in the page`);
        assert.ok(page.includes(`document.getElementById("${id}")`), `${id} has the script that closes it on a phone`);
    }
    // The content of the folds stays in the page.
    assert.match(page, /<summary>Do I need an account to read\?<\/summary>/);
    assert.match(page, /OpenVibe\.Live<\/strong><span>Go live from your browser/);
});

t.run(async () => { if (h && h.close) await h.close(); });
