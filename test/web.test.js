'use strict';
/**
 * openvibe.chat, the site (server/web/): global chat reads without JavaScript and posts through the same
 * handler as the API; messages, a conversation (participants only) and settings need a signed-in
 * person; forms from another origin are refused; user text is escaped; sign-in goes to the Network with
 * the site's callback; the Frame's files, robots, sitemap and /updates are served.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('web');
let h, alice, bob, carol;
const SITE = 'https://openvibe.chat';
const cookie = (u) => ({ cookie: `ov_token=${u.token}` });
// Like h.http, but redirects are answers here, not followed.
const req = async (method, path, { headers = {}, raw } = {}) => {
    const r = await fetch(`${h.base}${path}`, { method, headers, body: raw, redirect: 'manual' });
    return { status: r.status, headers: r.headers, text: await r.text() };
};
// The Network stores a settings page shows (its hidden `stores` field): every one, when Network answers.
const ALL = { stores: 'preferences dm presence tts' };
const form = (u, fields, extra = {}) => ({ headers: { ...cookie(u), 'content-type': 'application/x-www-form-urlencoded', origin: SITE, ...extra }, raw: new URLSearchParams(fields).toString() });
const view = (subject, state, extra = {}) => ({ subject, state, status_text: extra.status_text || null, emoji: null, live: !!extra.live, updated_at: '2026-11-07T09:00:00.000Z' });

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    alice = h.addUser('alice', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user') });
    for (const u of [alice, bob, carol]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
});

t('global chat reads without JavaScript; signing in shows the composer', async () => {
    const r = await req('GET', '/');
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /<h2 id="oc-h">Global<span class="oc-global-title-tail"> chat<\/span> <span class="oc-live"/);
    assert.strictEqual((r.text.match(/<h1[\s>]/g) || []).length, 1, 'one h1: what the site is');
    assert.match(r.text, /<title>OpenVibe\.Chat: global chat, servers, rooms and calls<\/title>/);
    assert.match(r.text, /Sign in with OpenVibe/);
    assert.match(r.text, /<meta name="robots" content="index, follow">/);
    assert.match(r.text, /\/shared\/navbar\.js\?v=/, 'the Frame from this site\'s own /shared/');
    // The first HTML carries the site's navigation for a crawler, not only the scripts that draw it.
    const serverNav = /<div id="navbar-mount"><nav class="openvibe-navbar"[^>]*data-ov-server-nav="true"[\s\S]*?<\/nav><\/div>/.exec(r.text);
    assert.ok(serverNav, 'the first HTML has the server navigation');
    assert.match(serverNav[0], /href="\/rooms"[^>]*>Rooms</, 'and its places');
    // A Content-Security-Policy naming every inline script by its hash (plan 7.2, 12-09: a nonce made every response
    // new, so the page's ETag never held), and the navbar's prefetch rules from the Speculation-Rules header.
    const csp = r.headers.get('content-security-policy') || '';
    const scriptSrc = csp.split(';').find((d) => /script-src/.test(d)) || '';
    assert.ok(/script-src 'self' 'sha256-/.test(scriptSrc) && !/'nonce-|'unsafe-inline'|'inline-speculation-rules'/.test(scriptSrc), csp);
    assert.ok(/object-src 'none'/.test(csp) && /frame-ancestors 'self'/.test(csp) && /base-uri 'self'/.test(csp));
    const inline = [...r.text.matchAll(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi)].filter((m) => !/\ssrc=/.test(m[1] || '') && !/type="application\/(?:ld\+)?json"/.test(m[1] || ''));
    assert.ok(inline.length >= 1, 'the page has inline scripts to name');
    const named = inline.map((m) => `'sha256-${require('crypto').createHash('sha256').update(m[2], 'utf8').digest('base64')}'`);
    assert.deepStrictEqual(named.filter((h) => !scriptSrc.includes(h)), [], 'the policy names every inline script');
    assert.ok(!/ nonce="/.test(r.text), 'no nonce left in the page');
    const again = await req('GET', '/');
    assert.strictEqual(again.headers.get('content-security-policy'), csp, 'the same page, the same policy');
    // 12-09 (Codex's recheck): the browser keeps the page (private: never Cloudflare) and asks again every time, so an
    // unchanged page is a 304; a signed-in person's own pages are never kept.
    assert.strictEqual(r.headers.get('cache-control'), 'private, no-cache', 'a guest\'s page revalidates');
    const etag = r.headers.get('etag');
    assert.ok(etag && etag === again.headers.get('etag'), 'the same page, the same ETag');
    // As a browser revalidates (max-age=0); fetch() would otherwise add its own Cache-Control: no-cache, which asks for
    // the whole page.
    assert.strictEqual((await req('GET', '/', { headers: { 'if-none-match': etag, 'cache-control': 'max-age=0' } })).status, 304, 'an unchanged page is a 304');
    // Plan 142: signed in, the global room carries the person's conversations and counts, so it is never kept either.
    assert.strictEqual((await req('GET', '/', { headers: cookie(alice) })).headers.get('cache-control'), 'private, no-store', 'the global room, signed in');
    assert.strictEqual((await req('GET', '/settings', { headers: cookie(alice) })).headers.get('cache-control'), 'private, no-store', 'your own settings are never kept');
    assert.strictEqual((await req('GET', '/messages', { headers: cookie(alice) })).headers.get('cache-control'), 'private, no-store', 'nor your messages');
    assert.strictEqual(r.headers.get('speculation-rules'), '"/speculation-rules.json"', 'the prefetch rules by header');
    assert.match(r.text, /"speculate":false/, 'and the navbar adds none inline');
    const rules = await req('GET', '/speculation-rules.json');
    assert.strictEqual(rules.status, 200);
    assert.match(rules.headers.get('content-type') || '', /^application\/speculationrules\+json/);
    const ruleSet = JSON.parse(rules.text);
    assert.ok(ruleSet.prefetch.length === 2 && ruleSet.prerender.length === 1 && ruleSet.prefetch.every((x) => x.source === 'document'), rules.text);
    const card = /<meta property="og:image" content="([^"]+)">/.exec(r.text);
    assert.ok(card && /\/shared\/social\/chat\.jpg\?v=/.test(card[1]), 'global chat shares the site card');
    const img = await req('GET', new URL(card[1]).pathname + new URL(card[1]).search);
    assert.strictEqual(img.status, 200);
    assert.strictEqual(img.headers.get('content-type'), 'image/jpeg');
    // 12-26 (#1169, the owner: "anons should be able to chat tho"): a guest has the box too, marked as a guest's, with no
    // files, and a way to sign in to pick a name.
    const guestForm = /<form class="oc-compose"[^>]*>/.exec(r.text);
    assert.ok(guestForm && /id="oc-compose"/.test(guestForm[0]) && /data-oc-guest="1"/.test(guestForm[0]) && !/data-ovc-media/.test(guestForm[0]), 'a guest\'s composer: ' + (guestForm && guestForm[0]));
    assert.match(r.text, /<a href="\/auth\/login\?next=%2F">Sign in<\/a> to pick a name\./, 'and the guest is shown where to sign in');
    const me = await req('GET', '/', { headers: cookie(alice) });
    assert.match(me.text, /id="oc-compose"/);
    assert.match(me.text, /data-ov-guide="chat.message"/, 'public composer exposes its quest control');
    // Under the room, what openvibe.chat does: six cards, each a place to go, with the showcase stylesheet. A guest's
    // messages and settings cards go through sign-in; a signed-in person's go straight there.
    const what = (/<section class="sc-sec" id="what-chat-does"[\s\S]*?<\/section>/.exec(r.text) || [''])[0];
    assert.strictEqual((what.match(/class="sc-card"/g) || []).length, 6, 'six cards');
    assert.ok(what.includes('href="/rooms"') && what.includes('href="/auth/login?next=%2Fmessages"'), what.slice(0, 300));
    assert.match(r.text, /<link rel="stylesheet" href="\/shared\/showcase\.css\?v=/);
    assert.ok(me.text.includes('href="/messages"') && me.text.includes('href="/settings"'), 'signed in: straight to messages and settings');
});

t('the composer posts without JavaScript, through the API\'s checks; other origins are refused', async () => {
    let r = await req('POST', '/send', form(alice, { message: 'hello <script>alert(1)</script> https://example.org/x' }));
    assert.strictEqual(r.status, 303);
    assert.strictEqual(r.headers.get('location'), '/#oc-compose');
    const page = (await req('GET', '/')).text;
    assert.ok(page.includes('hello &lt;script&gt;alert(1)&lt;/script&gt;'), 'escaped');
    assert.ok(page.includes('<a href="https://example.org/x" rel="nofollow ugc noopener"'), 'links are links');
    assert.ok(!page.includes('<script>alert(1)</script>'));
    r = await req('POST', '/send', form(alice, { message: 'from elsewhere' }, { origin: 'https://evil.example' }));
    assert.strictEqual(r.status, 403);
    r = await req('POST', '/send', form(alice, { message: '' }));
    assert.strictEqual(r.status, 303);
    assert.match(r.headers.get('location'), /^\/\?error=/, 'the API\'s refusal comes back as a notice');
    r = await req('POST', '/send', { headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE }, raw: 'message=hi' });
    assert.strictEqual(r.status, 303);
    assert.match(r.headers.get('location'), /^\/auth\/login\?next=/, 'signed out: sign in first');
});

t('SEO-7: a gated page answers on this origin with noindex, a public page keeps its own canonical', async () => {
    // /inbox is in the menus: it answers 200 with a line on what it is (signin-pages.test.js); still a gated page.
    const gated = await req('GET', '/inbox');
    assert.strictEqual(gated.status, 200);
    assert.match(gated.text, /<meta name="robots" content="noindex, nofollow">/);
    assert.match(gated.text, /href="\/auth\/login\?next=%2Finbox"/, 'one click from signing in');
    // The rule: a gated page never names another origin as its canonical. It used to be a redirect whose
    // destination carried openvibe.network/login as the canonical, so a crawler read that as this page's.
    const canon = (/<link rel="canonical" href="([^"]+)"/.exec(gated.text) || [])[1];
    assert.ok(!canon || new URL(canon).origin !== 'https://openvibe.network', `canonical ${canon}`);
    const pub = await req('GET', '/');
    assert.strictEqual(pub.status, 200);
    assert.match(pub.text, /<meta name="robots" content="index, follow">/);
    const pubCanon = (/<link rel="canonical" href="([^"]+)"/.exec(pub.text) || [])[1];
    assert.ok(pubCanon && pubCanon.endsWith('/') && !pubCanon.includes('openvibe.network'), `public canonical ${pubCanon}`);
});

t('messages: start a conversation by username, reply without JavaScript, participants only', async () => {
    const gate = await req('GET', '/messages');
    assert.strictEqual(gate.status, 401, 'signed out: a gate page here, noindex (SEO-7)');
    assert.match(gate.text, /href="\/auth\/login\?next=%2Fmessages"/);
    let r = await req('POST', '/messages/new', form(alice, { username: 'bob' }));
    assert.strictEqual(r.status, 303);
    const m = /^\/messages\/(\d+)$/.exec(r.headers.get('location'));
    assert.ok(m, r.headers.get('location'));
    r = await req('POST', `/messages/${m[1]}`, form(alice, { message: 'hi bob' }));
    assert.strictEqual(r.status, 303);
    const thread = await req('GET', `/messages/${m[1]}`, { headers: cookie(bob) });
    assert.strictEqual(thread.status, 200);
    assert.ok(thread.text.includes('hi bob'));
    assert.match(thread.text, /noindex, nofollow/);
    const inbox = await req('GET', '/messages', { headers: cookie(bob) });
    assert.ok(inbox.text.includes(`/messages/${m[1]}`));
    assert.strictEqual((await req('GET', `/messages/${m[1]}`, { headers: cookie(carol) })).status, 404, 'not a participant');
    r = await req('POST', `/messages/${m[1]}`, form(carol, { message: 'let me in' }));
    assert.match(r.headers.get('location'), /error=/, 'the API refuses a non-participant');
    r = await req('POST', '/messages/new', form(alice, { username: 'nobody_like_this' }));
    assert.match(r.headers.get('location'), /^\/messages\?error=/);
});

t('settings save to the chat.preferences record', async () => {
    let r = await req('GET', '/settings', { headers: cookie(alice) });
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /name="timestamps"/);
    assert.match(r.text, /<input type="hidden" name="stores" value="preferences dm presence tts">/, 'every store loaded, every store saved');
    const agentsSwitch = (text) => /name="agents_skip_me" value="1"( checked)?>/.exec(text)[1] === ' checked';
    assert.match(r.text, /Agents don't read my messages/);
    assert.strictEqual(agentsSwitch(r.text), false, 'off until the person turns it on: agents may read by default');
    assert.match(r.text, /name="dm_link_previews" value="1" checked/, 'link previews in DMs are on by default');
    r = await req('POST', '/settings', form(alice, { ...ALL, timestamps: '1', compact: '1', font_size: 'large', agents_form: '2', agents_skip_me: '1' }));
    assert.strictEqual(r.headers.get('location'), '/settings?saved=1');
    const rec = h.netModules.records.get(h.netModules.key('chat.preferences', alice.subject_id));
    assert.deepStrictEqual(rec && rec.data, { timestamps: true, compact: true, show_badges: false, font_scale: 1.18, agents_read_messages: false });
    assert.strictEqual(agentsSwitch((await req('GET', '/settings', { headers: cookie(alice) })).text), true, 'on means agents do not read');
    await req('POST', '/settings', form(alice, { ...ALL, timestamps: '1', compact: '1', font_size: 'large' }));
    assert.strictEqual(h.netModules.records.get(h.netModules.key('chat.preferences', alice.subject_id)).data.agents_read_messages, false, 'a page from before the fix does not let agents in');
    await req('POST', '/settings', form(alice, { ...ALL, timestamps: '1', compact: '1', font_size: 'large', agents_form: '2' }));
    assert.notStrictEqual(h.netModules.records.get(h.netModules.key('chat.preferences', alice.subject_id)).data.agents_read_messages, false, 'off lets them read again');
    await req('POST', '/settings', form(alice, { ...ALL, timestamps: '1', compact: '1', font_size: 'large', agents_form: '2', agents_skip_me: '1' }));
    const page = await req('GET', '/', { headers: cookie(alice) });
    assert.match(page.text, /<body class="oc-compact oc-times oc-nobadges" style="--oc-scale:1.18">/, 'the site follows them too');
});

t('the direct-message link preview switch is on by default, saves off, and shows its state', async () => {
    const settings = require('../server/chat/dm-preview-settings');
    await settings.setEnabled(alice.id, true);
    assert.strictEqual(await settings.enabledFor(alice.id), true);
    let r = await req('GET', '/settings', { headers: cookie(alice) });
    assert.match(r.text, /name="dm_link_previews" value="1" checked/, 'the switch is on on the page');
    r = await req('POST', '/settings', form(alice, { ...ALL, timestamps: '1' }));
    assert.strictEqual(r.headers.get('location'), '/settings?saved=1');
    assert.strictEqual(await settings.enabledFor(alice.id), false, 'absent from the form means off');
    r = await req('GET', '/settings', { headers: cookie(alice) });
    assert.ok(!/name="dm_link_previews" value="1" checked/.test(r.text), 'the page shows it off');
    r = await req('POST', '/settings', form(alice, { ...ALL, timestamps: '1', dm_link_previews: '1' }));
    assert.strictEqual(await settings.enabledFor(alice.id), true, 'and on again');
});

// What a browser sends for the settings form: hidden fields, ticked boxes and radios, a select's chosen option, ranges.
function settingsFormOf(html) {
    const f = /<form class="oc-settings"[\s\S]*?<\/form>/.exec(html)[0];
    const out = {};
    for (const [tag] of f.matchAll(/<input\b[^>]*>/g)) {
        const name = /name="([^"]+)"/.exec(tag), value = /value="([^"]*)"/.exec(tag), type = (/type="([^"]+)"/.exec(tag) || [])[1];
        if (!name || ((type === 'checkbox' || type === 'radio') && !/ checked/.test(tag))) continue;
        out[name[1]] = value ? value[1] : '';
    }
    for (const [, name, opts] of f.matchAll(/<select name="([^"]+)">([\s\S]*?)<\/select>/g)) out[name] = (/<option value="([^"]+)" selected/.exec(opts) || /<option value="([^"]+)"/.exec(opts))[1];
    return out;
}
const sectionOf = (html, id) => new RegExp(`<section class="oc-set" aria-labelledby="${id}">[\\s\\S]*?</section>`).exec(html)[0];

t('a settings store Network cannot read is shown unavailable, and saving the page leaves it as it was', async () => {
    const dora = h.addUser('dora', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(dora.id)); h.netModules.subjects.add(dora.subject_id);
    h.netModules.set('chat.dm_settings', dora.subject_id, { new_conversations: 'nobody' });
    h.netModules.set('chat.preferences', dora.subject_id, { agents_read_messages: false });
    const dmRec = () => h.netModules.records.get(h.netModules.key('chat.dm_settings', dora.subject_id)).data;
    const dmWrites = () => h.netModules.calls.filter((c) => c.ns === 'chat.dm_settings' && c.subject === dora.subject_id && c.method !== 'GET').length;

    // chat.dm_settings fails and nothing is cached: no "Everyone" default to save, only a row that says so.
    h.netModules.failGet.add('chat.dm_settings');
    let r = await req('GET', '/settings', { headers: cookie(dora) });
    assert.strictEqual(r.status, 200);
    const dmSection = sectionOf(r.text, 'oc-set-dm');
    assert.match(dmSection, /Who can start one with you, group invites and message text in notifications<small>We could not load these right now/);
    assert.match(dmSection, /aria-disabled="true">Unavailable</);
    assert.ok(!/name="(new_conversations|group_invites|previews)"/.test(dmSection), 'none of chat.dm_settings\'s fields are on the page');
    assert.match(dmSection, /name="show_in_user_list"/, 'the stores that did load keep their fields');
    const fields = settingsFormOf(r.text);
    assert.strictEqual(fields.stores, 'preferences presence tts');
    assert.strictEqual(fields.agents_skip_me, '1', 'the agents switch shows what was chosen');

    // Saving that page, while Network still fails and once it is back: the other stores save, DMs stay "nobody".
    fields.font_size = 'large';
    r = await req('POST', '/settings', form(dora, fields));
    assert.strictEqual(r.headers.get('location'), '/settings?saved=partial');
    h.netModules.failGet.clear();
    r = await req('POST', '/settings', form(dora, fields));
    assert.strictEqual(r.headers.get('location'), '/settings?saved=partial');
    assert.deepStrictEqual(dmRec(), { new_conversations: 'nobody' }, 'who can start a conversation is still nobody');
    assert.strictEqual(dmWrites(), 0, 'chat.dm_settings is never written');
    const prefsRec = h.netModules.records.get(h.netModules.key('chat.preferences', dora.subject_id)).data;
    assert.strictEqual(prefsRec.font_scale, 1.18, 'the text size was saved');
    assert.strictEqual(prefsRec.agents_read_messages, false, 'agents still leave her out');
    r = await req('GET', '/settings?saved=partial', { headers: cookie(dora) });
    assert.match(r.text, /Saved\. The parts marked unavailable were left as they were\./);
    assert.match(r.text, /<option value="nobody" selected>Nobody<\/option>/, 'back: the real choice shows');

    // The same for chat.preferences: the agents switch is not on the page, and the save does not turn it off.
    require('../server/prefs/stores').preferences.invalidate(dora.subject_id);
    h.netModules.failGet.add('chat.preferences');
    r = await req('GET', '/settings', { headers: cookie(dora) });
    assert.ok(!/name="(agents_skip_me|agents_form|timestamps|font_size)"/.test(r.text), 'no chat.preferences fields');
    assert.match(sectionOf(r.text, 'oc-set-agents'), /Agents don't read my messages<small>We could not load these right now/);
    h.netModules.failGet.clear();
    r = await req('POST', '/settings', form(dora, settingsFormOf(r.text)));
    assert.strictEqual(h.netModules.records.get(h.netModules.key('chat.preferences', dora.subject_id)).data.agents_read_messages, false);
    assert.strictEqual(h.netModules.records.get(h.netModules.key('chat.preferences', dora.subject_id)).data.font_scale, 1.18);

    // A page from before the `stores` field (all fields, maybe defaults) saves nothing and says so.
    r = await req('POST', '/settings', form(dora, { new_conversations: 'everyone', font_size: 'default', agents_form: '2' }));
    assert.match(r.headers.get('location'), /^\/settings\?error=This%20page%20was%20out%20of%20date/);
    assert.deepStrictEqual(dmRec(), { new_conversations: 'nobody' });
    assert.strictEqual(h.netModules.records.get(h.netModules.key('chat.preferences', dora.subject_id)).data.agents_read_messages, false);
});

t('rooms: start one, post and join without JavaScript, private rooms stay private, owners manage', async () => {
    let r = await req('GET', '/rooms');
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /Sign in to start or join a room/);
    r = await req('POST', '/rooms/new', form(alice, { name: 'Coffee Talk', topic: 'Beans and brews' }));
    assert.deepStrictEqual([r.status, r.headers.get('location')], [303, '/r/coffee-talk']);
    r = await req('POST', '/r/coffee-talk', form(alice, { message: 'first cup <b>hot</b>' }));
    assert.strictEqual(r.status, 303);
    let page = await req('GET', '/r/coffee-talk');
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('first cup &lt;b&gt;hot&lt;/b&gt;'), 'escaped');
    assert.match(page.text, /Beans and brews/);
    assert.match(page.text, /index, follow/);
    page = await req('GET', '/r/coffee-talk', { headers: cookie(bob) });
    assert.match(page.text, /Join this room/);
    assert.strictEqual((await req('POST', '/r/coffee-talk', form(bob, { message: 'can I?' }))).headers.get('location').includes('error='), true, 'join first');
    assert.strictEqual((await req('POST', '/r/coffee-talk/join', form(bob, {}))).headers.get('location'), '/r/coffee-talk');
    assert.strictEqual((await req('POST', '/r/coffee-talk', form(bob, { message: 'now I can' }))).headers.get('location'), '/r/coffee-talk#oc-compose');
    const rooms = (await req('GET', '/rooms', { headers: cookie(bob) })).text;
    assert.match(rooms, /Your rooms/);

    r = await req('POST', '/rooms/new', form(alice, { name: 'Inner Circle', private: '1' }));
    assert.strictEqual(r.headers.get('location'), '/r/inner-circle');
    assert.strictEqual((await req('GET', '/r/inner-circle', { headers: cookie(bob) })).status, 404, 'private');
    assert.strictEqual((await req('GET', '/r/inner-circle')).status, 404);
    assert.ok(!(await req('GET', '/rooms')).text.includes('inner-circle'), 'not listed');
    assert.match((await req('GET', '/r/inner-circle', { headers: cookie(alice) })).text, /noindex, nofollow/);
    r = await req('POST', '/r/inner-circle/members', form(alice, { username: 'bob', role: 'member' }));
    assert.strictEqual(r.headers.get('location'), '/r/inner-circle/settings?saved=1');
    assert.strictEqual((await req('GET', '/r/inner-circle', { headers: cookie(bob) })).status, 200, 'invited');
    // UI note #642 (12-12): two rooms of one name used to read the same twice; a room whose topic is only its name says who is
    // in it and when it moved instead.
    r = await req('POST', '/rooms/new', form(alice, { name: 'Inner Circle Two', private: '1' }));
    const twin = String(r.headers.get('location') || '').replace('/r/', '');
    assert.ok(twin && twin !== 'inner-circle', 'a second room: ' + twin);
    r = await req('POST', `/r/${twin}/settings`, form(alice, { name: 'Inner Circle', topic: 'Inner Circle', visibility: 'private', slow_seconds: '0' }));
    const mineList = (await req('GET', '/rooms', { headers: cookie(alice) })).text;
    const subOf = (slug) => { const m = new RegExp(`<li class="oc-row[^"]*"><a href="/r/${slug}">[\\s\\S]*?<span class="oc-row-sub">([^<]*)`).exec(mineList); return m ? m[1] : null; };
    assert.strictEqual(subOf('inner-circle'), '2 members · started today', 'who is in it, not the name again');
    assert.strictEqual(subOf(twin), '1 member · started today', 'so the two can be told apart');
    assert.strictEqual((await req('GET', '/r/inner-circle/settings', { headers: cookie(bob) })).headers.get('location'), '/r/inner-circle', 'members are not managers');
    const settings = await req('GET', '/r/inner-circle/settings', { headers: cookie(alice) });
    assert.match(settings.text, /Room settings/);
    r = await req('POST', '/r/inner-circle/settings', form(alice, { name: 'Inner Circle', topic: 'Quiet', visibility: 'private', slow_seconds: '5' }));
    assert.strictEqual(r.headers.get('location'), '/r/inner-circle/settings?saved=1');
    assert.match((await req('GET', '/r/inner-circle', { headers: cookie(alice) })).text, /slow mode 5s/);

    const sitemap = (await req('GET', '/sitemap.xml')).text;
    assert.ok(sitemap.includes('/r/coffee-talk') && !sitemap.includes('inner-circle'), 'public rooms only');
});

t('a room member list draws presence: online first, then away, a count line and no dot for offline', async () => {
    const presence = require('../server/presence');
    let r = await req('POST', '/r/coffee-talk/members', form(alice, { username: 'carol', role: 'member' }));
    assert.strictEqual(r.headers.get('location'), '/r/coffee-talk/settings?saved=1');
    h.netPresence.rows.set(bob.subject_id, view(bob.subject_id, 'online'));
    h.netPresence.rows.set(carol.subject_id, view(carol.subject_id, 'away'));
    presence.clearCache();
    const settings = await req('GET', '/r/coffee-talk/settings', { headers: cookie(alice) });
    assert.strictEqual(settings.status, 200);
    assert.match(settings.text, /<p class="oc-muted oc-members-online">1 online<\/p>/);
    const list = (/<ul class="oc-list oc-list-flush">([\s\S]*?)<\/ul>/.exec(settings.text) || [])[1] || '';
    const order = ['Bob', 'Carol', 'Alice'].map((name) => list.search(new RegExp(`<strong(?: data-ov-(?:subject|user)="[^"]*")?>${name}</strong>`)));
    assert.ok(order.every((i) => i > 0) && order[0] < order[1] && order[1] < order[2], `online, then away, then offline: ${order}`);
    assert.match(list, /aria-label="Bob, online"/);
    assert.match(list, /aria-label="Carol, away"/);
    assert.match(list, /<span class="oc-pdot" data-state="online"/);
    assert.match(list, /<span class="oc-pdot" data-state="away"/);
    assert.doesNotMatch(list, /aria-label="Alice, /, 'offline is the absence of a dot');
    assert.doesNotMatch(list, /data-state="(offline|invisible)"/);
});

t('the session probe: a guest is signed out (200 { user: null }), a bad credential is 401', async () => {
    const guest = await req('GET', '/auth/me');
    assert.strictEqual(guest.status, 200, 'no cookie or token at all: not an error');
    assert.deepStrictEqual(JSON.parse(guest.text), { user: null });
    assert.strictEqual(guest.headers.get('cache-control'), 'private, no-store');
    assert.strictEqual((await req('GET', '/auth/me', { headers: { cookie: 'ov_token=expired.or.forged' } })).status, 401, 'a present but invalid cookie');
    assert.strictEqual((await req('GET', '/auth/me', { headers: { authorization: 'Bearer nope' } })).status, 401, 'a present but invalid bearer token');
    const me = await req('GET', '/auth/me', { headers: cookie(alice) });
    assert.strictEqual(me.status, 200);
    assert.strictEqual(JSON.parse(me.text).user.username, 'alice');
});

t('sign-in, the Frame, robots, sitemap and /updates', async () => {
    const r = await req('GET', '/auth/login?next=%2Fmessages');
    assert.strictEqual(r.status, 302);
    const u = new URL(r.headers.get('location'));
    assert.deepStrictEqual([u.pathname, u.searchParams.get('client_id'), u.searchParams.get('redirect_uri')], ['/oauth/authorize', 'chat', `${SITE}/auth/callback`]);
    assert.strictEqual(u.searchParams.get('code_challenge_method'), 'S256');
    assert.match(u.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/, 'PKCE S256 from openvibe-sdk/sso');
    assert.match(r.headers.getSetCookie().join('; '), /ov_oauth_verifier=[^;]+; .*Path=\/auth/i, 'the verifier stays in its own flow cookie');
    // GET /auth/health: no refusal from the Network here, so not a 503.
    const health = await req('GET', '/auth/health');
    assert.strictEqual(health.status, 200);
    const reported = JSON.parse(health.text);
    assert.strictEqual(reported.ok, true);
    assert.ok(['ok', 'unknown'].includes(reported.client), reported.client);
    assert.strictEqual((await req('GET', '/shared/navbar.js')).status, 200);
    assert.strictEqual((await req('GET', '/web/chat.css')).status, 200);
    assert.match((await req('GET', '/robots.txt')).text, /Disallow: \/messages/);
    assert.match((await req('GET', '/sitemap.xml')).text, /<loc>https:\/\/openvibe\.chat\/updates<\/loc>/);
    const up = await req('GET', '/updates');
    assert.strictEqual(up.status, 200);
    assert.match(up.text, /data-ov-shipped/);
    // A crawlable icon and the installable app's manifest (the shared set, which this site serves).
    const icon = /<link rel="apple-touch-icon" href="(\/shared\/icons\/[^"]+)">/.exec(up.text);
    const manifest = /<link rel="manifest" href="(\/shared\/manifest\/chat\.webmanifest[^"]*)">/.exec(up.text);
    assert.ok(icon && manifest, 'apple-touch-icon and manifest links');
    assert.strictEqual((await req('GET', icon[1])).status, 200);
    assert.strictEqual((await req('GET', manifest[1])).status, 200);
    assert.strictEqual((await req('GET', '/api/nope')).status, 404, 'the API keeps its JSON 404');
});

t('unknown pages: a browser gets the site\'s HTML 404 page, the API and other clients keep JSON', async () => {
    const html = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' };
    const r = await req('GET', '/__ovcheck-404', { headers: html });
    assert.strictEqual(r.status, 404);
    assert.match(r.headers.get('content-type'), /^text\/html/);
    assert.match(r.text, /<h1 id="ovk-gone-h" class="ovk-gone-title">Page not found<\/h1>/, 'the shared not-found card (12-13)');
    assert.match(r.text, /<meta name="robots" content="noindex">/);
    assert.ok(r.text.includes('There is no page at /__ovcheck-404.'), 'it names the address');
    assert.ok(!/og:image/.test(r.text), 'a noindex page advertises no card');
    assert.match(r.text, /\/shared\/navbar\.js\?v=/, 'inside the Frame, like every page');
    const x = await req('GET', '/%3Cscript%3Ex', { headers: html });
    assert.strictEqual(x.status, 404);
    assert.ok(!x.text.includes('<script>x'), 'the path is escaped');
    for (const [path, headers] of [['/api/nope', html], ['/internal/nope', html], ['/nope', {}], ['/nope', { accept: 'application/json' }]]) {
        const j = await req('GET', path, { headers });
        assert.strictEqual(j.status, 404, path);
        assert.match(j.headers.get('content-type'), /^application\/json/, `${path} ${JSON.stringify(headers)}: JSON`);
    }
    const post = await req('POST', '/nope', { headers: html });
    assert.strictEqual(post.status, 404);
    assert.match(post.headers.get('content-type'), /^application\/json/, 'a form post to nowhere keeps JSON');
});

// Run a page script (public/web/) in a sandbox with fake elements and sockets: the sockets it opened
// (each with what it sent) and the listeners it added to elements ('<id>:<event>').
const runClient = (file, page, docCookie) => {
    const sockets = [];
    const listeners = {};
    const element = (id) => ({ hidden: false, textContent: '', appendChild() {}, setAttribute() {}, getAttribute: () => null, removeAttribute() {}, hasAttribute: () => false, querySelector: () => null, closest: () => null, addEventListener: (ev, fn) => { listeners[`${id}:${ev}`] = fn; } });
    function WebSocket(url) { this.url = url; this.readyState = 1; this.sent = []; sockets.push(this); }
    WebSocket.prototype.send = function (d) { this.sent.push(JSON.parse(d)); };
    WebSocket.prototype.close = function () {};
    const context = {
        window: { __OV_PAGE: { chat: page }, RTCPeerConnection: function () {}, WebSocket, addEventListener() {} },
        WebSocket, navigator: {}, location: { protocol: 'https:', host: 'openvibe.chat' },
        document: { cookie: docCookie, hidden: false, querySelector: () => null, getElementById: element, createElement: () => element(null), addEventListener() {} },
        fetch: async (url) => (/ice-servers/.test(String(url)) ? { ok: true, json: async () => ({ iceServers: [{ urls: 'turn:relay.test:3478', username: 'u', credential: 'c' }] }) } : { ok: false }), setTimeout: () => 0, setInterval: () => 0,   // relay-only calls need a TURN server (12-18)
    };
    if (file === 'chat.js') require('vm').runInNewContext(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'web', 'chat-history.js'), 'utf8'), context);
    require('vm').runInNewContext(require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'web', file), 'utf8'), context);
    return { sockets, listeners };
};

t('the page scripts present the session token in the first message of every socket (C-06)', async () => {
    const signedIn = `ov_sso_hint=account; ov_token=${encodeURIComponent(alice.token)}`;
    for (const [page, first] of [[{ view: 'global' }, { type: 'join' }], [{ view: 'room', room: 'lobby' }, { type: 'join_room', room: 'lobby' }]]) {
        for (const [docCookie, token] of [[signedIn, alice.token], ['ov_sso_hint=guest', undefined]]) {
            const { sockets } = runClient('chat.js', page, docCookie);
            sockets[0].onopen();
            assert.deepStrictEqual(sockets[0].sent[0], { ...first, ...(token ? { token } : {}) }, `${page.view}, ${token ? 'signed in' : 'guest'}`);
        }
    }
    // The call socket opens on Join; a member's first message is auth-update with the token.
    for (const [docCookie, sent] of [[signedIn, [{ type: 'auth-update', token: alice.token }]], ['', []]]) {
        const { sockets, listeners } = runClient('call.js', { view: 'room', room: 'lobby', call: { join: true, talk: false, channel: 'room-lobby' } }, docCookie);
        listeners['oc-call-join:click']();
        await new Promise((r) => setImmediate(r));
        sockets[0].onopen();
        assert.deepStrictEqual(sockets[0].sent, sent, docCookie ? 'call, signed in' : 'call, guest');
    }
});

t('what people wear: a name effect from Live\'s decor is drawn on the name, with the shared stylesheet; a bad token never is', async () => {
    // Two people this suite has not seen yet, so nothing of theirs is in the decor cache.
    const dave = h.addUser('dave', { subject: ids.newId('user') });
    const erin = h.addUser('erin', { subject: ids.newId('user') });
    for (const u of [dave, erin]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    h.live.decor.set(Number(dave.id), { cosmetic: { nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' }, hatFX: { itemId: 'hat_crown', hatChar: '👑', animated: 'pulse' }, badgeFX: { mediaId: 'med_01JZ00000000000000000000B1' } }, tag: null });
    h.live.decor.set(Number(erin.id), { cosmetic: { nameFX: { itemId: 'x', cssClass: 'evil" onload="x' }, hatFX: { itemId: 'y', hatChar: '<b>', animated: 'spin" x="' } }, tag: null });
    assert.strictEqual((await req('POST', '/send', form(dave, { message: 'wearing my rainbow' }))).status, 303);
    assert.strictEqual((await req('POST', '/send', form(erin, { message: 'and mine' }))).status, 303);
    const r = await req('GET', '/');
    // 12-16: the name is marked for openvibe-shared 4.457.0's navbar, which draws what the person wears; the old
    // per-message badge, hat and name effect are not drawn beside a marked name (the hat would show twice).
    assert.ok(r.text.includes(`<span class="oc-name-text" data-ov-subject="${dave.subject_id}">Dave</span>`), 'dave\'s name is marked with his subject');
    assert.ok(r.text.includes(`<span class="oc-name-text" data-ov-subject="${erin.subject_id}">Erin</span>`), 'erin\'s name is marked too');
    assert.ok(!/med_01JZ00000000000000000000B1|ov-hat|ov-fx|👑/.test(r.text), 'no old hat, badge or name effect beside a marked name');
    assert.ok(!/onload=/.test(r.text), 'a token of the wrong shape is never a class');
    assert.match(r.text, /<link rel="stylesheet" href="\/shared\/items\.css\?v=[A-Za-z0-9_-]+">/);
    assert.strictEqual((await req('GET', '/shared/items.css')).status, 200);
    const { nameFxClass } = require('../server/web/pages');
    assert.strictEqual(nameFxClass({ nameFX: { cssClass: 'name-fx-galaxy' } }), 'name-fx-galaxy');
    assert.strictEqual(nameFxClass({ nameFX: { cssClass: 'NAME-fx-x' } }), null);
    assert.strictEqual(nameFxClass({}), null);
});

t('||spoilers|| render hidden on the pages: split before escaping, links inside stay inside, no marker in an attribute', async () => {
    const { linkify } = require('../server/web/pages');
    const html = linkify('the end: ||he was the ghost https://spoil.er/x <b>|| ok');
    assert.strictEqual(html, 'the end: <span class="oc-spoiler" tabindex="0" role="button" aria-label="Spoiler, select to show">he was the ghost <a href="https://spoil.er/x" rel="nofollow ugc noopener" target="_blank">https://spoil.er/x</a> &lt;b&gt;</span> ok');
    assert.strictEqual(linkify('a || b'), 'a || b', 'an unmatched pair stays text');
    const tricky = linkify('https://x.com/a||b" onmouseover="x||');
    assert.ok(!/href="[^"]*(<|\|\|)/.test(tricky) && !/onmouseover="x/.test(tricky), 'nothing from a spoiler reaches an attribute');
    const css = require('fs').readFileSync(require('path').join(__dirname, '../public/web/chat.css'), 'utf8');
    assert.match(css, /\.oc-spoiler:not\(\.revealed\):not\(:focus\) \* \{ visibility: hidden; \}/);
});

t('the front page shows real activity: this week\'s numbers, the busiest stream chats (live first), questions with their FAQPage', async () => {
    const db = require('../server/db/database');
    require('../server/web/home')._reset();
    const streamer = h.addUser('streamer_one', { subject: ids.newId('user') });
    const quiet = h.addUser('quiet_one', { subject: ids.newId('user') });
    const banned = h.addUser('banned_one', { subject: ids.newId('user') });
    for (const u of [streamer, quiet, banned]) await h.ctx.upsertUser(h.live.users.get(u.id));
    await db.run('UPDATE ctx_users SET is_banned = 1 WHERE id = ?', [banned.id]);
    const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const old = new Date(Date.now() - 9 * 86400000).toISOString().replace('T', ' ').slice(0, 19);
    const line = (channel, user, ts, extra = {}) => db.run(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, timestamp, channel_user_id, is_deleted)
        VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`, [1, user.id, user.username, extra.text || 'hi', extra.type || 'chat', ts, channel.id, extra.deleted ? 1 : 0]);
    await line(streamer, alice, now); await line(streamer, bob, now); await line(streamer, alice, now);
    await line(streamer, bob, now, { deleted: true });
    await line(streamer, carol, now, { type: 'system' });
    await line(streamer, carol, old);
    await line(quiet, alice, now);
    await line(banned, alice, now); await line(banned, bob, now); await line(banned, carol, now);
    await db.run("INSERT INTO ctx_streams (user_id, title, is_live, started_at) VALUES (?, 'Quiet but live', 1, ?)", [quiet.id, now]);
    const r = await req('GET', '/');
    assert.strictEqual(r.status, 200);
    const streams = (/<section class="oc-home-sec" aria-labelledby="oc-h-streams">[\s\S]*?<\/section>/.exec(r.text) || [''])[0];
    // A channel opens by its owner's subject (plan 06 ID-02; test/home-streams-by-subject.test.js has the rename cases).
    assert.ok(streams.includes(`href="https://openvibe.live/u/${streamer.subject_id}"`) && streams.includes('3 messages from 2 people this week'), streams.slice(0, 600));
    assert.ok(streams.indexOf(`/u/${quiet.subject_id}`) !== -1 && streams.indexOf(`/u/${quiet.subject_id}`) < streams.indexOf(`/u/${streamer.subject_id}`), 'a live stream comes first, however quiet');
    assert.ok(streams.includes('Live now') && streams.includes('Quiet but live'));
    assert.ok(!streams.includes('banned_one'), 'a banned channel is not shown');
    assert.match(r.text, /<dt>messages this week<\/dt><dd>\d[\d,]*<\/dd>/, 'the week\'s count');
    // Public rooms made earlier in this file are listed with their links; a part with nothing to show is left out.
    const pub = await require('../server/rooms/rooms').list(null);
    assert.strictEqual(r.text.includes('id="oc-h-rooms"'), pub.public.length > 0, 'the rooms part shows exactly when there are public rooms');
    for (const room of pub.public.slice(0, 6)) assert.ok(r.text.includes(`href="/r/${room.slug}"`), `room ${room.slug} is linked`);
    const ld = [...r.text.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)].flatMap((m) => [].concat(JSON.parse(m[1])));
    const faq = ld.find((x) => x['@type'] === 'FAQPage');
    const faqHtml = r.text.match(/<div class="oc-faq">([\s\S]*?)<\/div>/)?.[1];
    assert.ok(faqHtml, 'the page renders an FAQ section');
    const shown = [...faqHtml.matchAll(/<summary>([^<]*)<\/summary>/g)].map((m) => m[1].replace(/&#39;/g, "'"));
    assert.deepStrictEqual(faq.mainEntity.map((q) => q.name), shown, 'every question in the FAQPage is on the page');
    assert.match(r.text, /<meta name="description" content="[^"]{50,160}">/);
});

t('an address nothing answers: a browser gets the shared not-found card, a client not asking for HTML still gets JSON (12-13)', async () => {
    const page = await req('GET', '/ov-not-a-page-1213', { headers: { accept: 'text/html,application/xhtml+xml' } });
    assert.strictEqual(page.status, 404);
    assert.match(page.headers.get('content-type') || '', /text\/html/);
    assert.match(page.text, /<section class="ovk-gone[^"]*" aria-labelledby="ovk-gone-h">/, 'kit.gone');
    for (const href of ['/', '/rooms', '/messages']) assert.match(page.text, new RegExp(`class="ovk-btn[^"]*"[^>]*href="${href.replace(/\//g, '\\/')}"|href="${href.replace(/\//g, '\\/')}"[^>]*class="ovk-btn`), `a way on to ${href}`);
    assert.match(page.text, /kit\.css/, 'the kit\'s stylesheet');
    assert.match(page.text, /<meta name="robots" content="noindex/, 'noindex');
    const api = await req('GET', '/ov-not-a-page-1213');
    assert.strictEqual(api.status, 404);
    assert.deepStrictEqual(JSON.parse(api.text), { error: 'Not found' }, 'no Accept: the JSON 404 as before');
});

t.run(async () => { if (h && h.close) await h.close(); });
