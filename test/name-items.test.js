'use strict';
/**
 * Names wear their items (12-16, the owner: "users are still missing their hats/equips/name effects … that needs to
 * applies to user's names everywhere across all sites"): Chat marks the element that holds a person's name with
 * data-ov-subject (or data-ov-user when only the username is known) so openvibe-shared 4.457.0's navbar dresses it:
 *   - Global lines (history-store subject + globalMessage + chat.js globalItem), room messages, DMs, member lists,
 *     who's here and the people lists;
 *   - a marked name does not also draw the old per-message nameFX/hatFX (the hat would show twice); the old drawing
 *     stays only for a sender that cannot be marked: anonymous, or a relayed platform name.
 *   node test/name-items.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const { globalMessage, dmMessage } = require('../server/web/pages');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const SUBJ = ids.newId('user');
const base = { id: 7, timestamp: '2026-12-16T08:00:00Z', message: 'hello', role: 'user' };
const FX = { nameFX: { cssClass: 'name-fx-galaxy' }, hatFX: { hatChar: '🎩', animated: 'float' }, badgeFX: { mediaId: 'med_' + '01JQ8Z6K6M0V8Y2Q3R4S5T6V7W' } };

// Global: the subject is on the span holding the name; the old hat and effect are not drawn beside it.
{
    const html = globalMessage({ ...base, user_id: 3, username: 'maticus', core_username: 'maticus', display_name: 'Maticus', subject: SUBJ, ...FX });
    assert.ok(html.includes(`<span class="oc-name-text" data-ov-subject="${SUBJ}">Maticus</span>`), 'the subject rides on the name span');
    assert.match(html, new RegExp(`<a class="oc-name"[^>]*><span class="oc-name-text" data-ov-subject="${SUBJ}">Maticus</span></a>`), 'nothing of the old hat sits beside it');
    assert.ok(!/ov-hat|ov-fx|ov-badge|🎩/.test(html), 'no old hat, badge or name effect beside a marked name');
}

// No subject: the username marks it (Navbar looks it up), still without the old drawing.
{
    const html = globalMessage({ ...base, user_id: 3, username: 'bob', core_username: 'bob', display_name: 'Bob', ...FX });
    assert.ok(html.includes('<span class="oc-name-text" data-ov-user="bob">Bob</span>'), 'data-ov-user when only the username is known');
    assert.ok(!/ov-hat|ov-fx|ov-badge|🎩/.test(html), 'no old hat beside a marked-by-username name');
}

// A sender that cannot be marked keeps the old drawing: a username that is not a Chat username (no subject).
{
    const html = globalMessage({ ...base, user_id: 3, username: 'name with space', display_name: 'Name With Space', nameFX: { cssClass: 'name-fx-galaxy' }, hatFX: { hatChar: '🎩', animated: 'float' } });
    assert.ok(!/data-ov-subject|data-ov-user/.test(html), 'nothing to mark');
    assert.ok(html.includes('ov-fx name-fx-galaxy') && html.includes('ov-hat'), 'the old drawing stays');
}

// A relayed platform name is not a Chat username: no attribute, the platform badge as before.
{
    const html = globalMessage({ ...base, id: 8, username: '[Twitch] someone', display_name: '[Twitch] someone' });
    assert.ok(!/data-ov-subject|data-ov-user/.test(html), 'a relayed platform name is left as it is');
    assert.match(html, /class="oc-plat"/);
}

// DMs: the sender's name carries the subject (or the username), in a room line and in a bubble; AI stays plain.
{
    const m = { id: 1, created_at: '2026-12-16T08:00:00Z', sender_id: 5, username: 'bob', display_name: 'Bob', subject: SUBJ, message: 'hi' };
    assert.ok(dmMessage(m, { id: 2 }, 'room').includes(`<span class="oc-name" data-ov-subject="${SUBJ}">Bob</span>`));
    assert.ok(dmMessage(m, { id: 2 }, 'bubbles').includes(`<span class="oc-bubble-author" data-ov-subject="${SUBJ}">Bob</span>`));
    const plain = { ...m, subject: null, sender_subject_id: null };
    assert.ok(dmMessage(plain, { id: 2 }, 'room').includes('<span class="oc-name" data-ov-user="bob">Bob</span>'), 'falls back to the username');
    const ai = { ...m, ai_name: 'Vibe', subject: null };
    assert.ok(!/data-ov-/.test(dmMessage(ai, { id: 2 }, 'room')), 'an AI answer is not a person');
}

// The data carries the subject: history-store, room and DM queries; dm-routes keeps `subject` on the row.
{
    const history = read('server/chat/history-store.js');
    assert.strictEqual(history.split('u.subject_id AS subject').length - 1, 2, 'GLOBAL_SELECT and CHANNEL_SELECT carry subject');
    assert.match(read('server/rooms/rooms.js'), /COALESCE\(m\.subject_id, u\.subject_id\) AS subject/);
    assert.match(read('server/chat/dm.js'), /m\.sender_subject_id AS subject/);
    const dmRoutes = read('server/chat/dm-routes.js');
    assert.match(dmRoutes, /if \(m\.subject == null && m\.sender_subject_id\) m\.subject = m\.sender_subject_id;/);
    const server = read('server/chat/chat-server.js');
    assert.ok((server.match(/subject: client\.user\?\.subject_id \|\| null/g) || []).length >= 5, 'live chat payloads send the sender\'s subject');
    assert.match(server, /subject: subject \|\| null,\n\s+\}\);/);
}

// Room messages, member lists, people lists and who's here carry the attribute too.
{
    const pages = read('server/web/pages.js');
    assert.match(pages, /<span class="oc-name-text"\$\{nameAttr\(m, m\.username\)\}>/);
    assert.match(pages, /<span class="oc-row-top"><strong\$\{nameAttr\(m, m\.username\)\}>/);
    assert.match(read('server/web/shell.js'), /<strong\$\{nameAttr\(p, p\.username\)\}/);
    assert.match(read('server/web/server-pages.js'), /subject: p\.subject_id \|\| null/);
    const js = read('public/web/chat.js');
    assert.ok(js.includes("wearing(m, name, handle)"), 'globalItem marks the name');
    assert.ok(js.includes("wearing(m, m.display_name || m.username || 'someone', m.username)"), 'roomItem marks the name');
    assert.ok(js.includes("wearing(u, u.display_name || u.username, u.username)"), 'who\'s here marks the name');
    assert.ok(js.includes("wearing(m, m.display_name || m.username, m.username)"), 'DMs mark the name');
    assert.match(js, /if \(meta\) \{\s+var marked = document\.createElement\('span'\);\s+marked\.setAttribute\(meta\[0\], meta\[1\]\);/);
    assert.match(read('public/web/party.js'), /setAttribute\('data-ov-subject', m\.subject\)/);
    assert.match(read('public/web/room-embed.js'), /setAttribute\('data-ov-subject', m\.subject\)/);
}

// Live history carries the subject on the row (the database join), and still strips the internal subject_id column.
const t = suite('name-items');
let h, alice;
t('boot', async () => {
    h = await boot();
    alice = h.addUser('alice', { subject: SUBJ, display_name: 'Alice' });
    await h.ctx.upsertUser(h.live.users.get(alice.id));
    await h.db.saveChatMessage({ stream_id: null, user_id: alice.id, username: alice.username, message: 'hello hats', message_type: 'chat', is_global: 1 });
});

t('Global history and search hand the page the sender\'s subject', async () => {
    const r = await h.http('GET', '/api/chat/global/history?limit=5');
    assert.strictEqual(r.status, 200, r.text);
    const row = r.body.messages.find((m) => m.message === 'hello hats');
    assert.strictEqual(row.subject, SUBJ, 'the row has the subject for the name attribute');
    assert.ok(!('subject_id' in row), 'the internal column stays stripped');
    const s = await h.http('GET', '/api/chat/global/search?q=hello');
    assert.strictEqual(s.status, 200, s.text);
    assert.strictEqual(s.body.messages[0].subject, SUBJ);
    assert.ok(globalMessage(row).includes(`data-ov-subject="${SUBJ}"`));
});

t.run();
