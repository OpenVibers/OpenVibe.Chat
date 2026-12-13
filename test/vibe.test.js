'use strict';
/**
 * Vibe, OpenVibe's assistant, on openvibe.chat (server/rooms/vibe.js, vibe-routes.js, web/vibe-pages.js,
 * migrations/0015_vibe_chats.sql): a person starts a chat with a message, Vibe answers every message without being
 * named (its own instructions, a longer answer), the chat is private to them and kept out of their rooms, the daily
 * allowance is theirs across chats, deleting a chat deletes its messages, and the app page works signed in and out.
 * Vibe's answers render as escaped Markdown (public/web/vibe-md.js).
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
const md = require('../public/web/vibe-md.js');
let aiClient, config, vibe;

const t = suite('vibe');
const SITE = 'https://openvibe.chat';
let h, ann, bob, slug;
const calls = [];
const vibeApi = (method, path, u, body) => h.http(method, `/api/chat/vibe${path}`, { token: u && u.token, body });
const rooms = (method, path, u, body) => h.http(method, `/api/chat/rooms${path}`, { token: u && u.token, body });
const web = async (method, path, u, fields) => {
    const headers = { ...(u ? { cookie: `ov_token=${u.token}` } : {}), ...(fields ? { 'content-type': 'application/x-www-form-urlencoded', origin: SITE } : {}) };
    const r = await fetch(`${h.base}${path}`, { method, headers, body: fields ? new URLSearchParams(fields).toString() : undefined, redirect: 'manual' });
    return { status: r.status, text: await r.text(), location: r.headers.get('location') };
};
/** Vibe's answers in a chat, waiting until there are `n`. */
async function answers(s, n) {
    for (let i = 0; i < 60; i++) {
        const got = ((await rooms('GET', `/${s}/messages`, ann)).body.messages || []).slice().reverse().filter((m) => m.ai_member_id);
        if (got.length >= n) return got;
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`Vibe gave fewer than ${n} answers in ${s}`);
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    aiClient = require('../server/ai/client');
    config = require('../server/config');
    vibe = require('../server/rooms/vibe');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    aiClient._setClient({
        runs: {
            create: async (workflow, input) => {
                calls.push({ workflow, input });
                const n = calls.filter((c) => c.workflow === 'chat.member.turn').length;
                return { run: { status: 'succeeded', output: { choices: [{ message: { content: `**Answer ${n}**\n\n- rice\n- lentils` } }] } } };
            },
        },
    });
});

t('a first message starts a private chat named after it, and Vibe answers it unasked with its own instructions', async () => {
    const r = await vibeApi('POST', '', ann, { message: 'Plan a cheap dinner for four people tonight, nothing spicy please', timezone: 'America/New_York' });
    assert.strictEqual(r.status, 201, r.text);
    slug = r.body.room.slug;
    assert.ok(/^v-[0-9a-f]{12}$/.test(slug), slug);
    assert.strictEqual(r.body.room.name, 'Plan a cheap dinner for four people…');
    assert.deepStrictEqual([r.body.room.visibility, r.body.room.assistant], ['private', true]);
    assert.strictEqual(r.body.message.message, 'Plan a cheap dinner for four people tonight, nothing spicy please');
    const [a] = await answers(slug, 1);
    assert.deepStrictEqual([a.display_name, a.message], ['Vibe', '**Answer 1**\n\n- rice\n- lentils']);
    const turn = calls.find((c) => c.workflow === 'chat.member.turn');
    assert.ok(turn.input.messages[0].content.startsWith('You are Vibe, OpenVibe\'s assistant, in a private chat with Ann'), turn.input.messages[0].content.slice(0, 120));
    // Today's date, and the person's own zone when their browser sent it (10-30): "today" and "recently" mean something.
    assert.match(turn.input.messages[0].content, /Today is \w+day, \w+ \d{1,2}, \d{4} \(UTC\); for Ann it is .* in America\/New_York\./);
    assert.strictEqual(turn.input.max_tokens, 1500);
    assert.ok(turn.input.tools.some((x) => x.function.name === 'read_page'), 'Vibe can read a page');
    // The date line is deterministic and a zone that is not an IANA name is ignored, not put in the prompt.
    const aiMembers = require('../server/rooms/ai-members');
    const at = Date.UTC(2026, 9, 30, 12, 0);
    const utc = aiMembers.vibePrompt({ name: 'Vibe' }, 'Ann', null, { now: at, timezone: 'Not/AZone' });
    // The rules come first and the date is the last line, so the instruction prefix is the same from one minute to
    // the next (a provider's prompt cache covers it).
    assert.match(utc, /^You are Vibe[^\n]*\n\nHow you answer:/);
    assert.match(utc, /\nToday is Friday, October 30, 2026 \(UTC\)\.$/);
    assert.ok(!utc.includes('Not/AZone'));
    const tokyo = aiMembers.vibePrompt({ name: 'Vibe' }, 'Ann', null, { now: at, timezone: 'Asia/Tokyo' });
    assert.match(tokyo, /for Ann it is Friday, October 30, 2026 .* in Asia\/Tokyo/);
    assert.match(tokyo, /web_search with freshness "day"/, 'news goes to the web, not an invented News feed');
    // OpenVibe first (11-01): the prompt names every product owner and says when the web is allowed.
    assert.match(tokyo, /OpenVibe first/);
    for (const owner of ['work', 'deals', 'food', 'rent', 'help', 'quest', 'live', 'tools']) assert.ok(tokyo.includes(`"${owner}"`), `owner ${owner}`);
    assert.match(tokyo, /web_search only when that returns nothing useful, or when they ask for the wider web/);
});

t('a follow-up is answered with the conversation so far', async () => {
    assert.strictEqual((await rooms('POST', `/${slug}/messages`, ann, { message: 'make it vegetarian' })).status, 201);
    await answers(slug, 2);
    const last = calls.filter((c) => c.workflow === 'chat.member.turn').pop();
    const prompt = last.input.messages[1].content;
    assert.ok(prompt.includes('Vibe (AI): **Answer 1**') && prompt.includes('Ann: make it vegetarian'), prompt.slice(0, 400));
    const list = await vibeApi('GET', '', ann);
    assert.deepStrictEqual(list.body.chats.map((c) => c.slug), [slug]);
    assert.deepStrictEqual(list.body.allowance, { per_day: config.ai.vibeRepliesPerDay, used_today: 2 });
});

t('the chat is theirs alone and stays out of their rooms', async () => {
    assert.strictEqual((await rooms('GET', `/${slug}`, bob)).status, 404);
    assert.strictEqual((await rooms('GET', `/${slug}/messages`, bob)).status, 404);
    assert.deepStrictEqual((await vibeApi('GET', '', bob)).body.chats, []);
    assert.strictEqual((await vibeApi('PATCH', `/${slug}`, bob, { name: 'mine now' })).status, 404);
    assert.strictEqual((await vibeApi('DELETE', `/${slug}`, bob)).status, 404);
    assert.strictEqual((await rooms('POST', `/${slug}/members`, ann, { username: 'bob', role: 'member' })).status, 409, 'nobody is added to a Vibe chat');
    assert.strictEqual((await rooms('PATCH', `/${slug}`, ann, { visibility: 'public' })).status, 409, 'a Vibe chat stays private');
    const mine = (await rooms('GET', '/', ann)).body;
    assert.ok(!mine.mine.some((r) => r.slug === slug) && !mine.public.some((r) => r.slug === slug), 'not listed with rooms');
    for (let i = 0; i < 3; i++) assert.strictEqual((await vibeApi('POST', '', ann, { message: `question ${i}` })).status, 201);
    assert.strictEqual((await rooms('POST', '/', ann, { name: 'Ann Room' })).status, 201, 'Vibe chats do not use up the rooms a person may own');
    // Its room page (links in tasks and messages name /r/<slug>) opens the chat in the Vibe app, for its owner only.
    const own = await web('GET', `/r/${slug}`, ann);
    assert.strictEqual(own.status, 302);
    assert.strictEqual(own.location, `/vibe/${slug}`);
    assert.strictEqual((await web('GET', `/r/${slug}`, bob)).status, 404, 'nobody else is sent anywhere');
});

t('the daily allowance is the person\'s across all their chats', async () => {
    await new Promise((r) => setTimeout(r, 300));
    const used = await vibe.repliesToday({ id: ann.id });
    const keep = config.ai.vibeRepliesPerDay;
    config.ai.vibeRepliesPerDay = used;
    try {
        const before = calls.length;
        assert.strictEqual((await rooms('POST', `/${slug}/messages`, ann, { message: 'one more?' })).status, 201);
        const got = await answers(slug, 3);
        assert.ok(/I have answered you \d+ times today, which is the free limit/.test(got[2].message), got[2].message);
        assert.strictEqual(calls.length, before, 'no model call past the allowance');
    } finally { config.ai.vibeRepliesPerDay = keep; }
});

t('rename, then delete: the chat and its messages go, the day\'s count stays', async () => {
    const r = await vibeApi('PATCH', `/${slug}`, ann, { name: 'Dinner for four' });
    assert.strictEqual(r.body.room.name, 'Dinner for four');
    const roomId = (await h.db.get('SELECT id FROM rooms WHERE slug = ?', [slug])).id;
    const used = await vibe.repliesToday({ id: ann.id });
    assert.strictEqual((await vibeApi('DELETE', `/${slug}`, ann)).status, 204);
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM room_messages WHERE room_id = ?', [roomId])).n), 0);
    assert.strictEqual(await h.db.get('SELECT id FROM rooms WHERE id = ?', [roomId]), undefined);
    assert.strictEqual(await vibe.repliesToday({ id: ann.id }), used, 'deleting a chat gives no answers back');
    assert.strictEqual((await rooms('GET', `/${slug}`, ann)).status, 404);
});

t('the app page: signed out it invites a sign-in, signed in it lists the chats and starts one from a form', async () => {
    const out = await web('GET', '/vibe');
    assert.strictEqual(out.status, 200);
    assert.ok(out.text.includes('Ask anything'), 'the greeting');
    assert.ok(out.text.includes('data-signin="1"') && out.text.includes('Sign in to keep your chats'));
    assert.ok(!out.text.includes('id="ov-footer"'), 'the app has no footer');
    const signed = await web('GET', '/vibe', ann);
    assert.ok(signed.text.includes('One model, or up to three side by side'));
    // Signed in, /vibe brings the network's messenger (4.250.0 OpenVibeRun.page), which swaps in over this page once it
    // has the person's token; signed out and on one chat's own page it does not come.
    assert.ok(/<script src="\/[^"]*vibe-messenger\.js[^"]*" defer><\/script>/.test(signed.text), 'the messenger comes on /vibe signed in');
    assert.ok(!out.text.includes('vibe-messenger.js'), 'not signed out');
    // 12-08 walk: a compare link signed in kept no models (the messenger has no compare): it stays on this page.
    const compare = await web('GET', '/vibe?models=a-model,b-model', ann);
    assert.ok(!compare.text.includes('vibe-messenger.js'), 'a compare link keeps the page with its models');
    // 12-12: comparing is Shared's picker (ov-ai-choice, up to three side by side), not a switch of Vibe's own.
    assert.ok(/data-ai-choice[^>]*data-compare="3"/.test(compare.text), 'and the picker compares up to three');
    assert.strictEqual((signed.text.match(/<h1[\s>]/g) || []).length, 1, 'one h1 on a new chat: the greeting (the header names it in a <p>)');
    assert.ok(signed.text.includes('class="ovk-sidebar-item" href="/vibe/v-'), 'the rail lists their chats (the network\'s one sidebar, kit.sidebar)');
    // The rail leads to the rest of the person's agent: their tasks, their computers and robots, team workspaces.
    assert.ok(/href="https:\/\/openvibe\.actor\/tasks"[^>]*>[\s\S]*?<span>Tasks<\/span>/.test(signed.text), 'Tasks');
    assert.ok(/href="https:\/\/openvibe\.actor\/me\/agents"[^>]*>[\s\S]*?<span>Your agents<\/span>/.test(signed.text), 'Your agents: recurring work');
    assert.ok(signed.text.includes('<a href="https://openvibe.link/machines">Computers &amp; robots</a>'), 'Computers & robots, at the foot');
    assert.ok(signed.text.includes('<a href="/work">Work together</a>'), 'Work together, at the foot');
    const form = await web('POST', '/vibe', ann, { message: 'hello from a form' });
    assert.strictEqual(form.status, 303);
    assert.ok(/^\/vibe\/v-[0-9a-f]{12}$/.test(form.location), form.location);
    const page = await web('GET', form.location, ann);
    assert.ok(page.text.includes('hello from a form') && page.text.includes('vb-composer'));
    assert.strictEqual((page.text.match(/<h1[\s>]/g) || []).length, 1, 'one h1 in a chat: its name');
    assert.strictEqual((await web('GET', form.location, bob)).status, 404, 'someone else\'s chat is not there');
});

t('Ask Vibe from any OpenVibe site: the selection and the page fill a new chat\'s box, never send it', async () => {
    let r = await web('GET', `/vibe?ask=${encodeURIComponent('What is <b>WHIP</b>?')}&from=${encodeURIComponent('https://openvibe.live/docs/whip#top')}`, ann);
    assert.strictEqual(r.status, 200);
    assert.match(r.text, /<textarea id="ovt-text"[^>]*autofocus[^>]*>About this, on https:\/\/openvibe\.live\/docs\/whip:\n\nWhat is &lt;b&gt;WHIP&lt;\/b&gt;\?<\/textarea>/);
    r = await web('GET', `/vibe?from=${encodeURIComponent('https://evil.test/x')}`, ann);
    assert.match(r.text, /<textarea id="ovt-text"[^>]*><\/textarea>/, 'only an OpenVibe site\'s address is taken');
    r = await web('GET', `/vibe?ask=${encodeURIComponent('hello')}`);
    assert.match(r.text, /name="next" value="\/vibe\?ask=hello"/, 'signed out, the question survives the sign-in');
});

t('search chats: the rail\'s box finds a chat by its name or by any message in it, only among the person\'s own', async () => {
    const made = await vibeApi('POST', '', ann, { message: 'Find me a cheap blue bicycle near the river' });
    assert.strictEqual(made.status, 201, made.text);
    await answers(made.body.room.slug, 1);   // Vibe's answer lists rice and lentils
    const signed = await web('GET', '/vibe', ann);
    assert.match(signed.text, /<form class="ovk-sidebar-find" role="search" method="get" action="\/vibe">/);
    assert.ok(!(await web('GET', '/vibe')).text.includes('ovk-sidebar-find'), 'signed out, there is nothing to search');
    let r = await web('GET', '/vibe?q=BICYCLE', ann);
    assert.ok(r.text.includes('<h2 class="ovk-sidebar-h">Chats that match</h2>'));
    assert.ok(!r.text.includes('BICYCLE'), 'the search\'s own words are never written back into the page');
    assert.match(r.text, new RegExp(`class="ovk-sidebar-item vb-hit" href="/vibe/${made.body.room.slug}"><span class="ovk-sidebar-t">Find me a cheap blue bicycle near the…</span><small class="vb-hit-s">Find me a cheap blue <mark>bicycle</mark> near the river</small>`));
    r = await web('GET', '/vibe?q=lentils', ann);
    assert.ok(r.text.includes('<mark>lentils</mark>'), 'a match in Vibe\'s answer counts');
    assert.ok((await web('GET', '/vibe?q=100%25', ann)).text.includes('No chat matches your search.'), '% is a character, not a wildcard');
    const other = await web('GET', '/vibe?q=bicycle', bob);
    assert.ok(other.text.includes('No chat matches your search.') && !other.text.includes('bicycle'), 'never someone else\'s chats, nor the words searched');
    assert.ok(!(await web('GET', '/vibe?q=b', ann)).text.includes('Chats that match'), 'one character lists the chats as usual');
});

t('answers render as escaped Markdown with http(s) links only', () => {
    assert.strictEqual(md.render('**hi** `<b>`'), '<p><strong>hi</strong> <code>&lt;b&gt;</code></p>');
    assert.ok(!md.render('<script>alert(1)</script>').includes('<script'));
    assert.ok(!md.render('[x](javascript:alert(1))').includes('href'));
    assert.ok(md.render('see https://openvibe.live/docs.').includes('<a href="https://openvibe.live/docs" rel="nofollow ugc noopener" target="_blank">https://openvibe.live/docs</a>.'));
    assert.ok(!md.render('[x](https://a.com" onmouseover="alert(1))').includes('onmouseover="'));
    assert.strictEqual(md.render('```\n<i>\n```'), '<pre><code>&lt;i&gt;</code></pre>');
    // <https://…> (Markdown's autolink, which agents write): the address is the link; anything else in brackets stays text.
    assert.strictEqual(md.render('Go to <https://openvibe.link/machines>.'), '<p>Go to <a href="https://openvibe.link/machines" rel="nofollow ugc noopener" target="_blank">https://openvibe.link/machines</a>.</p>');
    assert.ok(!md.render('<javascript:alert(1)>').includes('href'));
    // Tables and nested lists (answers are model-written Markdown, which uses both): escaped like everything else.
    assert.strictEqual(md.render('| Plan | Cost |\n|---|--:|\n| Rice | $2 |\n| <b>x</b> | 1 \\| 2 |'),
        '<div class="md-table" tabindex="0" role="region" aria-label="Table"><table><thead><tr><th>Plan</th><th class="al-r">Cost</th></tr></thead>'
        + '<tbody><tr><td>Rice</td><td class="al-r">$2</td></tr><tr><td>&lt;b&gt;x&lt;/b&gt;</td><td class="al-r">1 | 2</td></tr></tbody></table></div>');
    assert.strictEqual(md.render('Intro\n| a | b |\n| - | - |\n| 1 | 2 |\nafter'), '<p>Intro</p><div class="md-table" tabindex="0" role="region" aria-label="Table"><table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table></div><p>after</p>');
    assert.strictEqual(md.render('a | b\nc | d'), '<p>a | b<br>c | d</p>', 'pipes without a delimiter row are text');
    assert.strictEqual(md.render('- a\n  - a1\n  - a2\n- b'), '<ul><li>a<ul><li>a1</li><li>a2</li></ul></li><li>b</li></ul>');
    assert.strictEqual(md.render('1. one\n   - x\n2. two'), '<ol><li>one<ul><li>x</li></ul></li><li>two</li></ol>');
    assert.strictEqual(md.render('- a\n  continued'), '<ul><li>a continued</li></ul>');
    const deep = md.render(Array.from({ length: 10 }, (_, k) => `${'  '.repeat(k)}- l${k}`).join('\n'));
    assert.ok((deep.match(/<ul>/g) || []).length === 4 && deep.includes('l9'), deep);
    const started = Date.now();
    md.render(`${'|a'.repeat(20000)}|\n${'|-'.repeat(20000)}|\n${'| x | y |\n'.repeat(20000)}`);
    md.render(Array.from({ length: 5000 }, (_, k) => `${' '.repeat(k % 24)}- item ${k}`).join('\n'));
    assert.ok(Date.now() - started < 1500, `pathological Markdown took ${Date.now() - started} ms`);
});

t.run(async () => { if (aiClient) aiClient._setClient(null); if (h && h.close) await h.close(); });
