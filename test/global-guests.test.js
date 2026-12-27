'use strict';
/** A guest writes in Global on openvibe.chat as in Live's chats (the owner, 2026-12-26: "anons should be able to chat tho"). */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('global guests');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
// The page's own rule for what it shows above the box, taken from public/web/chat.js as it ships.
const client = read('public/web/chat.js');
const rule = client.slice(client.indexOf('    function saidToMe(m) {'), client.indexOf('    function historyGlobal(m) {'));
assert.ok(rule.includes('function saidToMe(m)'), 'the page names the rule');
const saidToMe = new Function(`${rule}\nreturn saidToMe;`)();
let h, ann, admin;
const page = async (cookie) => (await fetch(`${h.base}/`, { headers: cookie ? { cookie } : {} })).text();

t('boot', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    admin = h.addUser('globaladmin', { subject: ids.newId('user'), role: 'admin' });
    for (const u of [ann, admin]) await h.ctx.upsertUser(h.live.users.get(u.id));
    await h.ctx.sync();
});

t('the page has the box for a guest, their name to be filled in and a way to sign in; no files', async () => {
    const guest = await page(), form = /<form class="oc-compose"[^>]*>/.exec(guest);
    assert.ok(form && /data-oc-guest="1"/.test(form[0]) && !/data-ovc-media/.test(form[0]), form && form[0]);
    assert.match(guest, /You chat as <b data-oc-guest-name>an anon<\/b>\. <a href="\/auth\/login\?next=%2F">Sign in<\/a> to pick a name\./);
    const mine = await page(`ov_token=${ann.token}`);
    assert.ok(/<form class="oc-compose"/.test(mine) && !/data-oc-guest/.test(mine), 'somebody signed in has their own box');
});

t('a guest\'s line reaches everybody, under the name the chat gave them', async () => {
    const [guest, reader] = [await h.ws({ ip: '198.51.100.7' }), await h.ws({ ip: '198.51.100.8', token: ann.token })];
    guest.sendJson({ type: 'join' }); reader.sendJson({ type: 'join', token: ann.token });
    await reader.next((m) => m.type === 'auth');
    const auth = await guest.next((m) => m.type === 'auth');
    assert.ok(!auth.authenticated && /^anon\d+$/.test(auth.username));
    guest.sendJson({ type: 'chat', message: 'hello from a guest' });
    assert.strictEqual((await reader.next((m) => m.type === 'chat' && m.message === 'hello from a guest')).username, auth.username);
    await h.tick(1100);
    guest.sendJson({ type: 'chat', message: '#'.repeat(400) });
    const why = await guest.next((m) => m.type === 'system');
    assert.ok(why.message && why.private === true && saidToMe(why), 'why a line did not go is said to them alone, and the page shows it');
    for (const ws of [guest, reader]) ws.close();
});

t('what the whole room is told is not shown to everybody as their own error', async () => {
    const [mod, guest] = [await h.ws({ ip: '198.51.100.11', token: admin.token }), await h.ws({ ip: '198.51.100.12' })];
    mod.sendJson({ type: 'join', token: admin.token }); guest.sendJson({ type: 'join' });
    assert.strictEqual((await mod.next((m) => m.type === 'auth')).authenticated, true);
    await guest.next((m) => m.type === 'auth');
    mod.sendJson({ type: 'chat', message: '/ban ann' });
    const told = await guest.next((m) => m.type === 'system' && m.message === 'ann has been banned.');
    assert.strictEqual(saidToMe(told), false, 'a ban announced in Global is not a red alert above every reader\'s box');
    const own = await mod.next((m) => m.type === 'system' && m.message === 'ann has been banned.' && m.private);
    assert.strictEqual(saidToMe(own), true, 'the answer to the command is said to the one who gave it');
    for (const ws of [mod, guest]) ws.close();
});

t('the box keeps its guest mark, never posts without a socket, and shows why a line did not go', async () => {
    const chat = read('public/web/chat.js');
    assert.match(read('public/web/composer.js'), /if \(form\.hasAttribute\('data-oc-guest'\)\) c\.form\.setAttribute\('data-oc-guest', '1'\);/);
    assert.match(chat, /form\.hasAttribute\('data-oc-guest'\) && \(!ws \|\| ws\.readyState !== 1 \|\| !joined\)\) \{ e\.preventDefault\(\);/);
    assert.match(chat, /\} else if \(saidToMe\(m\)\) \{\s+showError\(m\.message\);/);
});

t.run(async () => { if (h) await h.close(); });
