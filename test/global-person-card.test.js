'use strict';
/**
 * A name in Global opens a card about the person (12-16, Maticus: "the click on name is still cut off and very limited").
 * Global took over from Live's global chat, where a name opened a card; on Global a name only followed its link, and
 * inside Live's /chat frame that loaded a whole Live page into the chat.
 *
 *   - the server's and the live feed's names carry the handle the card needs, and a picture only when it is ours;
 *   - a plain click opens the card; a click with a modifier key or the middle button still opens the profile;
 *   - the card is fixed to the window (no scroll box clips it), a sheet from the bottom on a phone, and closes on
 *     Escape, a click outside, a scroll of the feed or a resize;
 *   - Profile opens in a new tab, Message only for someone signed in and never to themselves, Mention fills the box;
 *   - every action is at least 44 px tall.
 * Checked in a browser on 12-16 at 1280 and 390 px (card inside the window, labels whole, Mention fills the box).
 *   node test/global-person-card.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { globalMessage, dmMessage } = require('../server/web/pages');

const subject = ids.newId('user');
const base = { id: 7, timestamp: '2026-12-16T08:00:00Z', message: 'gm', role: 'user', user_id: 3, subject, username: 'maticus', display_name: 'Maticus' };
const named = globalMessage({ ...base, avatar_url: 'https://openvibe.network/avatar/maticus?s=80' });
assert.ok(named.includes('<a class="oc-name" href="https://openvibe.live/u/' + subject + '" data-subject="' + subject + '" data-handle="maticus" data-av="https://openvibe.network/avatar/maticus?s=80"'), 'the server marks the card with the stable subject and current label');
const legacy = globalMessage({ ...base, subject: null });
assert.match(legacy, /Maticus/);
assert.doesNotMatch(legacy, /href=|data-handle=|data-subject=/, 'unlinked history is readable, never links to the current holder');
assert.ok(!/data-av=/.test(globalMessage({ ...base, avatar_url: 'javascript:alert(1)' })), 'a picture that is not ours is left out');
assert.ok(!/data-av=/.test(globalMessage({ ...base, avatar_url: '//evil.example/x.png' })), 'a protocol-relative picture is left out');
assert.ok(!/data-handle=/.test(globalMessage({ ...base, user_id: null, subject: null, username: '[Kick] someone', display_name: '[Kick] someone' })), 'a relayed name has no account and no card');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const card = js.slice(js.indexOf("if (feed && ['global', 'room', 'dm'].includes(cfg.view)) (function () {"), js.indexOf('  hydrateFeed();'));
assert.ok(card.length > 500, 'the card block is there');
assert.ok(/who\.setAttribute\('data-handle', handle\);/.test(js), 'the live feed marks names too');
assert.ok(/e\.button !== 0 \|\| e\.ctrlKey \|\| e\.metaKey \|\| e\.shiftKey \|\| e\.altKey\) return;/.test(card), 'a modified click still opens the profile');
assert.ok(/matchMedia\('\(max-width: 640px\)'\)\.matches\) \{ card\.classList\.add\('is-sheet'\)/.test(card), 'a sheet on a phone');
assert.ok(/Math\.min\(Math\.max\(m, r\.left\), Math\.max\(m, window\.innerWidth - w - m\)\)/.test(card), 'kept inside the window sideways');
assert.ok(/if \(top \+ h > window\.innerHeight - m\) top = Math\.max\(m, r\.top - gap - h\);/.test(card), 'above the name when there is no room below');
assert.ok(/e\.key === 'Escape'/.test(card) && /addEventListener\('pointerdown', onOutside, true\)/.test(card) && /feed\.addEventListener\('scroll', close/.test(card), 'Escape, outside and scroll close it');
assert.ok(/profile\.target = '_blank'; profile\.rel = 'noopener';/.test(card), 'Profile opens in a new tab, never inside the frame');
assert.ok(/if \(cfg\.me && !mine && cfg\.view !== 'dm'\)/.test(card) && /f\.action = '\/messages\/new'/.test(card), 'Message only when signed in, never to yourself');
assert.ok(/'@' \+ handle \+ ' '/.test(card), 'Mention fills the box');
assert.ok(!/innerHTML/.test(card), 'built from nodes, never markup');

const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\.oc-pcard \{ position: fixed;/);
assert.match(css, /\.oc-pcard\.is-sheet \{ top: auto; left: 0; right: 0; bottom: 0;/);
const minH = Number((/\.oc-pcard-act \{[^}]*min-height: (\d+)px/.exec(css) || [])[1]);
assert.ok(minH >= 44, `actions are at least 44 px (${minH})`);
assert.match(css, /html\[data-ov-motion="off"\] \.oc-pcard \{ animation: none; \}/, 'Off stops its motion');
console.log('global person card: all checks passed');
const { parseHTML } = require('linkedom');
const vm = require('node:vm');
for (const [view, touch] of [['room', false], ['dm', true]]) {
    const html = dmMessage({ ...base, sender_id: 3, created_at: base.timestamp }, 99, touch ? 'bubbles' : 'room');
    const { document, window } = parseHTML('<html><body><ol id="feed">' + html + '</ol></body></html>');
    window.matchMedia = () => ({ matches: touch });
    const feed = document.getElementById('feed');
    const author = feed.querySelector('a[data-subject]');
    assert.equal(author.getAttribute('href'), 'https://openvibe.live/u/' + subject);
    author.getBoundingClientRect = () => ({ left: 40, top: 40, bottom: 60 });
    author.setAttribute('href', 'https://wrong.invalid/recycled-username');
    vm.runInNewContext(card, {
        document, window, feed, cfg: { view, me: 99 }, form: null, input: null,
        LIVE: 'https://openvibe.live', OV_SUBJECT: /^usr_[0-9A-HJKMNP-TV-Z]{26}$/,
        el(tag, cls, label) {
            const n = document.createElement(tag);
            if (cls) n.className = cls;
            if (label != null) n.textContent = label;
            return n;
        },
    });
    function click(ctrlKey) {
        const event = new window.Event('click', { bubbles: true, cancelable: true });
        Object.assign(event, { button: 0, ctrlKey });
        author.dispatchEvent(event);
        return event;
    }
    assert.equal(click(true).defaultPrevented, false, 'desktop modifier keeps native link behavior');
    assert.equal(click(false).defaultPrevented, true, 'primary click/tap opens the card without navigating');
    const menu = document.querySelector('.oc-pcard');
    assert.equal(menu.classList.contains('is-sheet'), touch);
    assert.equal(menu.querySelector('.oc-pcard-profile').getAttribute('href'), 'https://openvibe.live/u/' + subject);
    if (view === 'room') assert.equal(menu.querySelector('input[name="subject_id"]').value, subject);
    else assert.equal(menu.querySelector('.oc-pcard-message'), null, 'already in the conversation');
    click(false);
    assert.equal(document.querySelector('.oc-pcard'), null, 'tap again closes');
}
assert.doesNotMatch(dmMessage({ ...base, subject: 'bad', sender_id: 3 }, 99, 'bubbles'), /data-subject=|href=/);
