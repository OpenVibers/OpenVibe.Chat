'use strict';
/** A guest writes in Global on openvibe.chat as in Live's chats (the owner, 2026-12-26: "anons should be able to chat tho"). */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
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

// anon-no-js-no-dead-submit: a guest's line goes only over the socket (/send is for members and ends at sign-in), so the
// box as drawn, before any JavaScript, is closed and says how to write; a member's box posts without JavaScript.
const composeForms = (html) => [...html.matchAll(/<form class="oc-compose"[^>]*>[\s\S]*?<\/form>/g)].map((m) => m[0]);
const enabledPost = (f) => /<textarea\b(?![^>]*\bdisabled\b)[^>]*>/.test(f) || /<button type="submit"(?![^>]*\bdisabled\b)[^>]*>/.test(f);
t('anon-no-js-no-dead-submit: without JavaScript a guest has no Send that ends at sign-in, and is told how to write', async () => {
    const guest = await page(), forms = composeForms(guest);
    assert.strictEqual(forms.length, 1);
    assert.ok(/data-oc-guest="1"/.test(forms[0]));
    assert.strictEqual(forms.filter(enabledPost).length, 0, 'enabledAnonPostForms: ' + forms[0]);
    assert.match(guest, /<noscript><p class="oc-guest">Chatting as an anon needs JavaScript\. <a href="\/auth\/login\?next=%2F">Sign in<\/a> to chat without it\.<\/p><\/noscript>/);
    const mine = composeForms(await page(`ov_token=${ann.token}`));
    assert.strictEqual(mine.length, 1);
    assert.ok(enabledPost(mine[0]) && !/\bdisabled\b/.test(mine[0]), 'a member\'s box still posts without JavaScript: ' + mine[0]);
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

// reconnect-identity-matches-composer: Global's own startGlobal from public/web/chat.js as it ships, in a vm with a stub
// socket and a few stub elements. Each socket's auth frame says who it is; the box posts only as the page shows.
function globalPage({ me = null, guest = false, files = [] } = {}) {
    const posts = [];
    const byId = new Map(), sockets = [], timers = [], errors = [];
    const node = (tag, cls, text) => ({
        tag, className: cls || '', textContent: text == null ? '' : String(text), id: '', disabled: false, attrs: {}, kids: [],
        setAttribute(k, v) { this.attrs[k] = String(v); }, hasAttribute(k) { return k in this.attrs; },
        appendChild(k) { this.kids.push(k); return k; }, addEventListener(type, fn) { (this.on ||= {})[type] = fn; },
        remove() { if (byId.get(this.id) === this) byId.delete(this.id); },
        insertAdjacentElement(_, n) { if (n.id) byId.set(n.id, n); return n; },
        querySelector(sel) { return sel === 'button[type="submit"]' ? send : null; },
        querySelectorAll() { return []; }, dispatchEvent() { return true; }, focus() {},
    });
    const send = node('button'), input = node('textarea'), form = node('form'), label = node('b', '', 'an anon');
    if (guest) { send.disabled = input.disabled = true; form.setAttribute('data-oc-guest', '1'); }
    input.value = '';
    class FakeSocket {
        constructor() { this.readyState = 0; this.sent = []; sockets.push(this); }
        send(d) { this.sent.push(JSON.parse(d)); }
        open() { this.readyState = 1; this.onopen(); }
        frame(m) { this.onmessage({ data: JSON.stringify(m) }); }
        drop() { this.readyState = 3; this.onclose(); }
        chats() { return this.sent.filter((m) => m.type === 'chat').map((m) => m.message); }
    }
    const start = client.indexOf('  function startGlobal() {'), end = client.indexOf('  // ── A conversation ──');
    assert.ok(start > 0 && end > start, 'the page\'s own startGlobal');
    const ctx = vm.createContext({
        cfg: { view: 'global', me }, form, input, feed: node('ol'), roomFeed: null, replying: null, latest: 0, reads: null, people: null,
        el: node, showError: (text) => errors.push(text), sessionToken: () => undefined, recordChatView() {}, stopReply() {},
        globalReads: () => ({ seen() {} }), findPanel() {}, hereList: () => ({ ask() {}, update() {} }),
        window: { OvChatHistory: { attach() {} } }, location: { protocol: 'https:', host: 'openvibe.chat', reload() {} },
        document: { getElementById: (id) => byId.get(id) || null, querySelector: (sel) => (sel === '[data-oc-guest-name]' && guest ? label : null), hidden: false },
        WebSocket: FakeSocket, Event: class { constructor(type) { this.type = type; } },
        setTimeout: (fn) => { timers.push(fn); return timers.length; }, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
        fetch: (url) => { if (url === '/send') { let done; posts.push(() => done({ ok: true, json: async () => ({}) })); return new Promise((r) => { done = r; }); } return new Promise(() => {}); }, AbortSignal: undefined,
    });
    vm.runInContext(`${client.slice(start, end)}\nstartGlobal();`, ctx, { filename: 'public/web/chat.js' });
    const submit = (text) => { input.value = text; const e = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } }; form.on.submit(e); return e; };
    const reconnect = () => { timers.splice(0).forEach((fn) => fn.name === 'connect' && fn()); const s = sockets[sockets.length - 1]; s.open(); return s; };
    if (files.length) form.querySelectorAll = () => files.map((value) => ({ value }));
    return { posts, sockets, submit, reconnect, send, input, label, errors, note: () => byId.get('oc-as') || null, first: () => { sockets[0].open(); return sockets[0]; } };
}

t('member-reconnect-before-auth: a member\'s line waits until the socket says who they are, and stays in the box', async () => {
    const p = globalPage({ me: 7 });
    const s1 = p.first();
    s1.frame({ type: 'auth', authenticated: true, username: 'ann', user_id: 7 });
    s1.drop();
    assert.strictEqual(p.submit('while away').defaultPrevented, false, 'not connected: the form posts by itself, as the signed-in member');
    const s2 = p.reconnect();
    assert.strictEqual(p.submit('a moment too soon').defaultPrevented, true);
    assert.deepStrictEqual([s2.chats(), p.input.value], [[], 'a moment too soon'], 'nothing goes before the auth frame, and the text is kept');
    s2.frame({ type: 'auth', authenticated: true, username: 'ann', user_id: 7 });
    p.submit('a moment too soon');
    assert.deepStrictEqual(s2.chats(), ['a moment too soon']);
    assert.ok(!p.input.disabled && !p.send.disabled && !p.note(), 'the box never closed: a dropped connection takes no keyboard away in the middle of a word');

    s2.drop();
    const s3 = p.reconnect();
    p.submit('whose is this');
    s3.frame({ type: 'auth', authenticated: true, username: 'bob', user_id: 8 });
    assert.ok(p.send.disabled && /signed in as bob now/.test(p.note().textContent), 'somebody else: the box closes, and says why');
    assert.deepStrictEqual(s3.chats(), []);
});

t('member-reconnect-before-auth: an anon\'s line waits too, and goes under the name the new connection gives', async () => {
    const p = globalPage({ guest: true });
    const s1 = p.first();
    s1.frame({ type: 'auth', authenticated: false, username: 'anon12', user_id: null });
    s1.drop();
    assert.strictEqual(p.submit('nobody there').defaultPrevented, true, 'not connected: an anon has no page to post to');
    const s2 = p.reconnect();
    p.submit('too soon');
    assert.deepStrictEqual([s2.chats(), p.input.value], [[], 'too soon']);
    s2.frame({ type: 'auth', authenticated: false, username: 'anon13', user_id: null });
    p.submit('too soon');
    assert.deepStrictEqual([s2.chats(), p.label.textContent], [['too soon'], 'anon13']);
});

t('reconnect-identity-matches-composer: a guest\'s tab that comes back signed in does not post under the anon name it shows', async () => {
    const p = globalPage({ guest: true });
    assert.ok(p.input.disabled && p.send.disabled, 'closed until the socket says who it is');
    const s1 = p.first();
    assert.strictEqual(p.submit('too soon').defaultPrevented, true);
    assert.deepStrictEqual(s1.chats(), [], 'nothing goes before the auth frame');
    s1.frame({ type: 'auth', authenticated: false, username: 'anon12', user_id: null });
    assert.strictEqual(p.label.textContent, 'anon12');
    assert.ok(!p.input.disabled && !p.send.disabled, 'open as the anon the page names');
    p.submit('hi as anon12');
    assert.deepStrictEqual(s1.chats(), ['hi as anon12']);

    // Signed in in another tab: the next socket presents the cookie's token and comes back as ann.
    s1.drop();
    const s2 = p.reconnect();
    s2.frame({ type: 'auth', authenticated: true, username: 'ann', user_id: 7 });
    assert.ok(p.input.disabled && p.send.disabled, 'Send is closed while the page still says anon12');
    assert.match(p.note() && p.note().textContent, /You are signed in as ann now\. Reload the page to chat as ann\./);
    const e = p.submit('would go out as ann');
    assert.strictEqual(e.defaultPrevented, true, 'no native post either');
    assert.deepStrictEqual(s2.chats(), [], 'nothing is posted as ann under the anon12 label');
    s1.frame({ type: 'auth', authenticated: false, username: 'anon12', user_id: null });   // late, from the socket that closed
    assert.ok(p.input.disabled && p.note(), 'a late frame from the old socket does not reopen it');

    // Signed out again: an anon socket matches the page once more, under its new name.
    s2.drop();
    const s3 = p.reconnect();
    s3.frame({ type: 'auth', authenticated: false, username: 'anon99', user_id: null });
    assert.ok(!p.input.disabled && !p.note() && p.label.textContent === 'anon99');
    p.submit('back as an anon');
    assert.deepStrictEqual(s3.chats(), ['back as an anon']);
});

t('reconnect-identity-matches-composer: a member\'s tab posts only as that member', async () => {
    const p = globalPage({ me: 7 });
    assert.ok(!p.input.disabled && !p.send.disabled, 'a member\'s box is open as drawn');
    const s1 = p.first();
    s1.frame({ type: 'auth', authenticated: true, username: 'ann', user_id: 7 });
    p.submit('hi from ann');
    assert.deepStrictEqual(s1.chats(), ['hi from ann']);
    s1.frame({ type: 'auth_revoked', reason: 'signed_out' });
    assert.ok(p.input.disabled && /signed out/.test(p.note().textContent), 'signed out everywhere: closed at once');
    assert.strictEqual(p.submit('after the revoke').defaultPrevented, true);
    s1.drop();
    const s2 = p.reconnect();
    s2.frame({ type: 'auth', authenticated: false, username: 'anon3', user_id: null });
    assert.ok(p.input.disabled && /not signed in here any more/.test(p.note().textContent));
    p.submit('would go out as anon3');
    assert.deepStrictEqual(s2.chats(), [], 'nothing is posted as an anon from ann\'s page');
    s2.drop();
    const s3 = p.reconnect();
    s3.frame({ type: 'auth', authenticated: true, username: 'bob', user_id: 8 });
    assert.ok(p.input.disabled && /signed in as bob now/.test(p.note().textContent));
    p.submit('would go out as bob');
    assert.deepStrictEqual(s3.chats(), [], 'nothing is posted as bob from ann\'s page');
    s3.drop();
    const s4 = p.reconnect();
    s4.frame({ type: 'auth', authenticated: true, username: 'ann', user_id: 7 });
    assert.ok(!p.input.disabled && !p.note());
    p.submit('ann again');
    assert.deepStrictEqual(s4.chats(), ['ann again']);
});

t('attachment-reconnect: a file goes once, also when the connection drops and comes back while it is on its way', async () => {
    const p = globalPage({ me: 7, files: ['med_1'] });
    const me = { type: 'auth', authenticated: true, username: 'ann', user_id: 7 };
    p.first().frame(me);
    p.submit('with a picture');
    assert.strictEqual(p.posts.length, 1);
    p.sockets[0].drop();
    const s2 = p.reconnect();
    p.submit('with a picture');
    assert.strictEqual(p.posts.length, 1, 'not before the chat knows who this is');
    s2.frame(me);
    assert.strictEqual(p.send.disabled, true, 'Send shows that it waits');
    p.submit('with a picture');
    assert.strictEqual(p.posts.length, 1, 'and not again while the first is on its way');
    p.posts[0](); await new Promise((r) => setImmediate(() => setImmediate(r)));
    assert.strictEqual(p.send.disabled, false);
    p.submit('the next one');
    assert.strictEqual(p.posts.length, 2, 'then the next one goes');
});

t('member-reconnect-before-auth: a member whose socket never opened keeps the box as the page drew it', async () => {
    const p = globalPage({ me: 7 });
    p.sockets[0].drop();
    assert.ok(!p.input.disabled && !p.send.disabled, 'no socket ever said otherwise: the box posts as drawn (/send, the page\'s own session)');
    assert.strictEqual(p.submit('by the form').defaultPrevented, false, 'the form posts as without JavaScript');
});

t('the box keeps its guest mark, never posts without a socket, and shows why a line did not go', async () => {
    const chat = read('public/web/chat.js');
    assert.match(read('public/web/composer.js'), /if \(form\.hasAttribute\('data-oc-guest'\)\) c\.form\.setAttribute\('data-oc-guest', '1'\);/);
    assert.match(chat, /if \(!ws \|\| ws\.readyState !== 1\) \{ showError\('Connecting\. Try again in a moment\.'\); return; \}/);
    // CHAT-UX-01: a line said to me goes through refused(), which shows the reason (and, for a line this box sent, gives
    // its words back); a repeat of an answered refusal leaves the notice as it is.
    assert.match(chat, /\} else if \(saidToMe\(m\) \|\| \(m\.type === 'error' && m\.message\)\) \{\s+refused\(m\.ref, String\(m\.message\)\);/);
    const refusedFn = chat.slice(chat.indexOf('    function refused(ref, why) {'), chat.indexOf('    function connect() {'));
    assert.match(refusedFn, /if \(!line \|\| !input \|\| Date\.now\(\) - line\.at > 60000\) \{ showError\(why\); return; \}/, 'an unknown or old refusal still shows why');
});

t.run(async () => { if (h) await h.close(); });
