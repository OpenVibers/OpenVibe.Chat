'use strict';
/**
 * Address previews (part 1): the addresses a message carries, the guarded page read, the day cache, and the rows a
 * read gets back. The fetches are stubbed with _setRequest; the address check is the real openvibe-shared/egress one
 * (a private literal or a name answering a private address is refused before the stub is called).
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');
let previews, rooms;

const t = suite('link-previews');
let h, alice, mod, bob, room;

const page = (head) => `<html><head>${head}</head><body>body</body></html>`;
const type = (body) => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body });

t('boot', async () => {
    h = await boot();
    previews = require('../server/chat/link-previews');
    rooms = require('../server/rooms/rooms');
    require('../server/chat/link-cards')._setRequest(async () => ({ ok: false, status: 404, json: async () => null }));
    alice = h.addUser('alice', { subject: ids.newId('user') });
    mod = h.addUser('mod', { subject: ids.newId('user'), role: 'global_mod' });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [alice, mod, bob]) {
        await h.ctx.upsertUser(h.live.users.get(u.id));
        h.netModules.subjects.add(u.subject_id);
    }
    await h.ctx.sync();
    const created = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Preview room' } });
    assert.strictEqual(created.status, 201, created.text);
    room = created.body.room;
});

t('addresses: https only, in order, three at most, sentence punctuation dropped', async () => {
    const found = previews.addresses('see https://one.example/a, and https://two.example/b. also http://plain.example and https://one.example/a https://three.example/c https://four.example/d');
    assert.deepStrictEqual(found, ['https://one.example/a', 'https://two.example/b', 'https://three.example/c']);
    assert.deepStrictEqual(previews.addresses('https://user:pass@one.example/a'), []);
    assert.deepStrictEqual(previews.addresses('nothing to preview'), []);
});

t('a message gets embeds: [] at once, then its previews from the background job', async () => {
    const calls = [];
    previews._setRequest(async (url) => {
        calls.push(url);
        if (url === 'https://93.184.216.34/story') {
            return type(page('<meta property="og:title" content="A story &amp; its title"><meta property="og:site_name" content="Example"><meta property="og:description" content="What happened"><meta property="og:image" content="https://openvibe.media/pic.jpg"><meta property="og:image:width" content="640"><meta property="og:image:height" content="360">'));
        }
        return { status: 404, headers: { 'content-type': 'text/html' }, body: '' };
    });
    const sent = await h.http('POST', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token, body: { message: 'look at https://93.184.216.34/story' } });
    assert.strictEqual(sent.status, 201, sent.text);
    assert.deepStrictEqual(sent.body.message.embeds, [], 'the message goes out before the preview');
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token });
    const message = got.body.messages.find((m) => m.id === sent.body.message.id);
    assert.strictEqual(message.embeds.length, 1, got.text);
    assert.deepStrictEqual(message.embeds[0], {
        url: 'https://93.184.216.34/story',
        site_name: 'Example',
        title: 'A story & its title',
        description: 'What happened',
        image: 'https://openvibe.media/pic.jpg',
        kind: 'link',
        width: 640,
        height: 360,
    });
    assert.deepStrictEqual(calls, ['https://93.184.216.34/story']);
});

t('the same address is fetched once a day', async () => {
    let calls = 0;
    previews._setRequest(async () => { calls++; return type(page('<meta property="og:title" content="Cached">')); });
    const one = await h.http('POST', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/cached' } });
    await previews.idle();
    const two = await h.http('POST', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token, body: { message: 'again https://93.184.216.34/cached' } });
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token });
    const titles = got.body.messages.filter((m) => [one.body.message.id, two.body.message.id].includes(m.id)).map((m) => m.embeds[0] && m.embeds[0].title);
    assert.deepStrictEqual(titles, ['Cached', 'Cached']);
    assert.strictEqual(calls, 1, 'the second message reads the cache');
});

t('a private address is never fetched and gets no preview', async () => {
    let called = false;
    previews._setLookup((host, options, callback) => callback(null, [{ address: '10.0.0.1', family: 4 }]));
    previews._setRequest(async () => { called = true; return type(page('<meta property="og:title" content="Never">')); });
    const sent = await h.http('POST', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token, body: { message: 'https://private.example/secret and https://10.0.0.1/also' } });
    await previews.idle();
    assert.strictEqual(called, false, 'no request for a private address');
    const got = await h.http('GET', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token });
    assert.deepStrictEqual(got.body.messages.find((m) => m.id === sent.body.message.id).embeds, []);
    previews._setLookup(null);
});

t('YouTube is read from its oEmbed endpoint and the response is video', async () => {
    let calls = [];
    previews._setLookup((host, options, callback) => callback(null, [{ address: '93.184.216.34', family: 4 }]));
    previews._setRequest(async (url) => {
        calls.push(url);
        if (url.startsWith('https://www.youtube.com/oembed?')) {
            return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'A video', author_name: 'Someone', provider_name: 'YouTube', width: 480, height: 270 }) };
        }
        return { status: 404, headers: {}, body: '' };
    });
    const sent = await h.http('POST', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token, body: { message: 'https://www.youtube.com/watch?v=abc12345678' } });
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token });
    const embed = got.body.messages.find((m) => m.id === sent.body.message.id).embeds[0];
    assert.strictEqual(embed.kind, 'video');
    assert.strictEqual(embed.title, 'A video');
    assert.strictEqual(embed.site_name, 'YouTube');
    assert.deepStrictEqual(calls, ['https://www.youtube.com/oembed?format=json&url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dabc12345678']);
});

t('a video card names its own picture, the wide one, for the job to bring into Media', async () => {
    const of = (thumbnail_url) => previews.previewFromOembed('https://www.youtube.com/watch?v=abc12345678', { title: 'A video', author_name: 'Someone', provider_name: 'YouTube', thumbnail_url });
    const card = of('https://i.ytimg.com/vi/abc12345678/hqdefault.jpg');
    assert.strictEqual(card.image, null, 'never hot-linked');
    assert.strictEqual(card.source_image, 'https://i.ytimg.com/vi/abc12345678/mqdefault.jpg');
    assert.strictEqual(of('https://openvibe.media/pic.jpg').image, 'https://openvibe.media/pic.jpg');
    assert.ok(!('source_image' in of(undefined)) && !('source_image' in of('http://i.ytimg.com/vi/abc12345678/hqdefault.jpg')), 'https only');
});

t('markup in a page title stays text, and an outside picture is left out', async () => {
    previews._setRequest(async () => type(page('<meta property="og:title" content="&lt;b&gt;not bold&lt;/b&gt;"><meta name="twitter:image" content="https://hotlink.example/x.jpg">')));
    const sent = await h.http('POST', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/markup' } });
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token });
    const embed = got.body.messages.find((m) => m.id === sent.body.message.id).embeds[0];
    assert.strictEqual(embed.title, '<b>not bold</b>', 'the words are text; a renderer escapes the angle brackets');
    assert.strictEqual(embed.image, null, 'a picture is never hot-linked');
});

t('three addresses at most, and a redirect is followed only once it is judged public', async () => {
    const calls = [];
    previews._setRequest(async (url) => {
        calls.push(url);
        if (url === 'https://93.184.216.34/redirect') return { status: 302, headers: { location: '/target' }, body: '' };
        return type(page(`<meta property="og:title" content="${url.endsWith('target') ? 'Redirected' : 'One'}">`));
    });
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Redirect room' } });
    assert.strictEqual(made.status, 201, made.text);
    const sent = await h.http('POST', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token, body: { message: 'one https://93.184.216.34/redirect and two https://93.184.216.34/b and three https://93.184.216.34/c here' } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token });
    const embeds = got.body.messages.find((m) => m.id === sent.body.message.id).embeds;
    assert.strictEqual(embeds.length, 3);
    assert.strictEqual(new URL(embeds[0].url).pathname, '/redirect', 'the preview keeps the address the writer sent');
    assert.ok(calls.includes('https://93.184.216.34/target'));
});

t('a Live channel is a live kind from its public API, with no page fetch', async () => {
    process.env.CHAT_LINK_LIVE_URL = 'https://93.184.216.34';
    const calls = [];
    previews._setRequest(async (url) => {
        calls.push(url);
        if (url.includes('/api/streams/channel/streamer')) {
            return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({
                channel: { username: 'streamer', display_name: 'The Streamer', bio: 'Live every Friday', avatar_url: 'https://openvibe.media/avatars/s.jpg' },
                streams: [{ id: 7, title: 'Building a robot arm', total_viewer_count: 23 }],
            }) };
        }
        return { status: 404, headers: {}, body: '' };
    });
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Live kinds' } });
    const sent = await h.http('POST', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token, body: { message: 'watch https://openvibe.live/@streamer tonight' } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token });
    const embed = got.body.messages.find((m) => m.id === sent.body.message.id).embeds[0];
    assert.strictEqual(embed.kind, 'live');
    assert.strictEqual(embed.title, 'The Streamer');
    assert.strictEqual(embed.by, 'streamer');
    assert.strictEqual(embed.live, true);
    assert.strictEqual(embed.image, 'https://openvibe.media/avatars/s.jpg');
    // 12-12: live now, the card says what is on and how many watch.
    assert.deepStrictEqual([embed.description, embed.viewers], ['Building a robot arm', 23], 'what is on, and its viewers');
    assert.deepStrictEqual(calls, ['https://93.184.216.34/api/streams/channel/streamer?pollOnly=1'], 'the page itself is never fetched');
});

t('an offline Live channel is the same kind with live: false', async () => {
    previews._setRequest(async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        channel: { username: 'quiet', display_name: 'Quiet Corner' }, streams: [],
    }) }));
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Offline kind' } });
    const sent = await h.http('POST', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token, body: { message: 'https://openvibe.live/@quiet' } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token });
    const embed = got.body.messages.find((m) => m.id === sent.body.message.id).embeds[0];
    assert.strictEqual(embed.kind, 'live');
    assert.strictEqual(embed.live, false);
    assert.strictEqual(embed.viewers, undefined, 'no viewers off air');
});

t('a Video watch page is resolved by Video and never page-fetched', async () => {
    process.env.CHAT_LINK_VIDEO_URL = 'https://93.184.216.34';
    const calls = [];
    previews._setRequest(async (url) => {
        calls.push(url);
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Friday film', channel: 'ann', thumbnail_url: 'https://openvibe.media/vod/friday.jpg', duration_seconds: 3725 }) };
    });
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Video kind' } });
    const sent = await h.http('POST', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token, body: { message: 'https://openvibe.video/watch?v=dQw4w9WgXcQ' } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token });
    const embed = got.body.messages.find((m) => m.id === sent.body.message.id).embeds[0];
    assert.strictEqual(embed.kind, 'video');
    assert.strictEqual(embed.title, 'Friday film');
    assert.strictEqual(embed.by, 'ann');
    assert.strictEqual(embed.duration, 3725, 'its length (12-12), drawn on the picture');
    assert.deepStrictEqual(calls, ['https://93.184.216.34/api/v1/video/watchable?url=https%3A%2F%2Fopenvibe.video%2Fwatch%3Fv%3DdQw4w9WgXcQ']);
});

t('an own site with no resolver yet is neither page-fetched nor previewed', async () => {
    let called = false;
    previews._setRequest(async () => { called = true; return { status: 200, headers: { 'content-type': 'text/html' }, body: '<meta property="og:title" content="Should not be read">' }; });
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Unreached kind' } });
    const sent = await h.http('POST', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token, body: { message: 'https://openvibe.pics/p/some-picture' } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    assert.strictEqual(called, false);
    const got = await h.http('GET', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token });
    assert.deepStrictEqual(got.body.messages.find((m) => m.id === sent.body.message.id).embeds, []);
});

t('the room page draws a preview with its text escaped, never as markup', async () => {
    previews._setRequest(async () => type(page('<meta property="og:title" content="&lt;b&gt;bold title&lt;/b&gt;"><meta property="og:description" content="&lt;img src=x onerror=alert(1)&gt;">')));
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Markup room' } });
    const sent = await h.http('POST', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/draw-me' } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    const res = await fetch(`${h.base}/r/${made.body.room.slug}`, { headers: { cookie: `ov_token=${alice.token}` } });
    const html = await res.text();
    assert.match(html, /<div class="ovlc[^"]*" data-kind="link">/, "the card markup is drawn (Shared's link card)");
    assert.ok(html.includes('&lt;b&gt;bold title&lt;/b&gt;'), 'the title is escaped as text');
    assert.ok(!html.includes('<b>bold title</b>'), 'never markup');
    assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the description is escaped too');
    assert.ok(!html.includes('<img src=x onerror='), 'never an injected tag');
});

t('a room can turn previews off, and its switch changes the answer', async () => {
    previews._setRequest(async () => { throw new Error('off must not fetch'); });
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Switch room' } });
    const slug = made.body.room.slug;
    assert.strictEqual(made.body.room.link_previews, true, 'on by default');
    const off = await h.http('PATCH', `/api/chat/rooms/${slug}`, { token: alice.token, body: { link_previews: false } });
    assert.strictEqual(off.status, 200, off.text);
    assert.strictEqual(off.body.room.link_previews, false);
    const sent = await h.http('POST', `/api/chat/rooms/${slug}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/off-switch' } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    let got = await h.http('GET', `/api/chat/rooms/${slug}/messages`, { token: alice.token });
    assert.deepStrictEqual(got.body.messages.find((m) => m.id === sent.body.message.id).embeds, [], 'no fetch and no preview while off');

    const on = await h.http('PATCH', `/api/chat/rooms/${slug}`, { token: alice.token, body: { link_previews: true } });
    assert.strictEqual(on.body.room.link_previews, true);
    previews._setRequest(async () => type(page('<meta property="og:title" content="Back on">')));
    const again = await h.http('POST', `/api/chat/rooms/${slug}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/back-on' } });
    await previews.idle();
    got = await h.http('GET', `/api/chat/rooms/${slug}/messages`, { token: alice.token });
    assert.strictEqual(got.body.messages.find((m) => m.id === again.body.message.id).embeds[0].title, 'Back on');
});

t('the author removes one preview, and the tombstone keeps a running job from putting it back', async () => {
    previews._setRequest(async () => type(page('<meta property="og:title" content="Remove me">')));
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Remove room' } });
    const sent = await h.http('POST', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/remove-me https://93.184.216.34/keep-me' } });
    await previews.idle();
    const removed = await h.http('DELETE', `/api/chat/rooms/${made.body.room.slug}/messages/${sent.body.message.id}/embeds/0`, { token: alice.token });
    assert.strictEqual(removed.status, 200, removed.text);
    assert.strictEqual(removed.body.embeds.length, 1);
    assert.strictEqual(removed.body.embeds[0].url, 'https://93.184.216.34/keep-me');
    await previews.schedule({ scope: 'room', messageId: sent.body.message.id, text: 'https://93.184.216.34/remove-me', room: { id: made.body.room.id, slug: made.body.room.slug } });
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${made.body.room.slug}/messages`, { token: alice.token });
    const embeds = got.body.messages.find((m) => m.id === sent.body.message.id).embeds;
    assert.deepStrictEqual(embeds.map((e) => e.url), ['https://93.184.216.34/keep-me'], 'the removed one stays gone');
});

t('a moderator removes any preview; another member may not', async () => {
    previews._setRequest(async () => type(page('<meta property="og:title" content="Moderated">')));
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Moderator room' } });
    const slug = made.body.room.slug;
    await h.http('POST', `/api/chat/rooms/${slug}/join`, { token: bob.token });
    const sent = await h.http('POST', `/api/chat/rooms/${slug}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/moderated' } });
    await previews.idle();
    assert.strictEqual((await h.http('DELETE', `/api/chat/rooms/${slug}/messages/${sent.body.message.id}/embeds/0`, { token: bob.token })).status, 403, 'a member is not the author or a moderator');
    const removed = await h.http('DELETE', `/api/chat/rooms/${slug}/messages/${sent.body.message.id}/embeds/0`, { token: mod.token });
    assert.strictEqual(removed.status, 200, removed.text);
    assert.deepStrictEqual(removed.body.embeds, []);
});

// ── Own kinds through each service's public API, never a page fetch ─────────────────────────────────────────

t('Pics, Community and Network resolve through their public APIs, never their pages', async () => {
    process.env.CHAT_LINK_PICS_URL = 'https://93.184.216.34';
    process.env.CHAT_LINK_COMMUNITY_URL = 'https://93.184.216.34';
    process.env.CHAT_LINK_NETWORK_URL = 'https://93.184.216.34';
    previews._setLookup((host, options, callback) => callback(null, [{ address: '93.184.216.34', family: 4 }]));
    const calls = [];
    previews._setRequest(async (url) => {
        calls.push(url);
        if (url.includes('/api/v1/images/abcd2345')) {
            return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({
                title: 'Harbour at dusk', description: 'Boats and a red sky', width: 1200, height: 800, state: 'active',
                links: { direct: 'https://openvibe.pics/i/abcd2345.jpg' },
            }) };
        }
        if (url.includes('/api/v1/spaces/feedback/threads/hello-post')) {
            return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({
                thread: { title: 'A Community post', author: { username: 'alice', display_name: 'Alice' } },
                posts: [{ body_markdown: 'Hello **world**', attachments: [{ url: 'https://openvibe.media/att/1.jpg' }] }],
            }) };
        }
        if (url.includes('/api/v1/profiles/alice')) {
            return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({
                profile: { username: 'alice', display_name: 'Alice', bio: 'Builder of things', avatar_url: 'https://openvibe.network/avatar/alice?s=160' },
            }) };
        }
        return { status: 404, headers: {}, body: '' };
    });
    rooms._reset();   // the room's per-person posting budget (test-only reset)
    const sent = await h.http('POST', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token, body: {
        message: 'https://openvibe.pics/i/abcd2345 https://openvibe.community/s/feedback/t/hello-post https://openvibe.network/@alice',
    } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token });
    const embeds = got.body.messages.find((m) => m.id === sent.body.message.id).embeds;
    assert.deepStrictEqual(embeds.map((e) => e.kind), ['picture', 'post', 'profile']);
    assert.strictEqual(embeds[0].title, 'Harbour at dusk');
    assert.strictEqual(embeds[0].width, 1200);
    assert.strictEqual(embeds[0].image, null, 'a Pics file is not on Media: never hot-linked');
    assert.strictEqual(embeds[1].title, 'A Community post');
    assert.strictEqual(embeds[1].by, 'Alice');
    assert.strictEqual(embeds[1].image, 'https://openvibe.media/att/1.jpg');
    assert.strictEqual(embeds[2].title, 'Alice');
    assert.strictEqual(embeds[2].by, 'alice');
    assert.strictEqual(embeds[2].image, null, 'a Network avatar is not on Media: left out');
    assert.deepStrictEqual(calls, [
        'https://93.184.216.34/api/v1/images/abcd2345',
        'https://93.184.216.34/api/v1/spaces/feedback/threads/hello-post',
        'https://93.184.216.34/api/v1/profiles/alice',
    ], 'each service is asked through its API, never its page');
});

t('a Games creator world resolves through the public API; a built-in Play title has no public read and is not fetched', async () => {
    process.env.CHAT_LINK_GAMES_URL = 'https://93.184.216.34';
    const calls = [];
    previews._setRequest(async (url) => {
        calls.push(url);
        if (url.includes('/api/worlds/w0123456789')) {
            return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({
                id: 'w0123456789', title: 'Sky world', summary: 'Build in the clouds', owner: 'alice', plays: 12,
            }) };
        }
        return { status: 200, headers: { 'content-type': 'text/html' }, body: '<meta property="og:title" content="Should not be read">' };
    });
    const world = await previews.previewOf('https://openvibe.games/worlds/w0123456789');
    assert.strictEqual(world.kind, 'game');
    assert.strictEqual(world.title, 'Sky world');
    assert.strictEqual(world.by, 'alice');
    assert.strictEqual(await previews.previewOf('https://openvibe.games/play?game=scraplandia'), null, 'the built-in Play title has no public game read');
    assert.deepStrictEqual(calls, ['https://93.184.216.34/api/worlds/w0123456789'], 'the /play page is never read');
});

t('a deal on OpenVibe.Deals is a deal card from its JSON: the price now and before, the shop; removed deals have none', async () => {
    process.env.CHAT_LINK_DEALS_URL = 'https://93.184.216.34';
    const calls = [];
    const offers = {
        'headphones-89': { title: 'Sony WH-1000XM5 headphones', status: 'active', seller: 'Amazon',
            feed: { price: { amount: 89, currency: 'USD' }, was: 139, store: 'dealnews.com', media: { thumb: 'https://openvibe.media/o/thumb.jpg' } } },
        'hub-19': { title: 'USB-C hub', status: 'expired', expired_at: '2026-12-01T00:00:00Z', seller: null,
            feed: { price: { amount: 19.5, currency: 'EUR' }, was: 12, store: 'shop.example', media: null } },
        'gone-1': { title: 'Removed', status: 'disabled' },
    };
    previews._setRequest(async (url) => {
        calls.push(url);
        const m = /\/d\/([a-z0-9-]+)\.json$/.exec(url);
        if (m && offers[m[1]]) return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ offer: offers[m[1]] }) };
        return { status: 200, headers: { 'content-type': 'text/html' }, body: '<meta property="og:title" content="Should not be read">' };
    });
    const deal = await previews.previewOf('https://openvibe.deals/d/headphones-89');
    assert.strictEqual(deal.kind, 'deal');
    assert.strictEqual(deal.title, 'Sony WH-1000XM5 headphones');
    assert.strictEqual(deal.site_name, 'OpenVibe.Deals');
    assert.strictEqual(deal.price, '$89.00');
    assert.strictEqual(deal.was, '$139.00');
    assert.strictEqual(deal.description, 'at Amazon');
    assert.strictEqual(deal.image, 'https://openvibe.media/o/thumb.jpg');
    const hub = await previews.previewOf('https://openvibe.deals/d/hub-19');
    assert.strictEqual(hub.price, '€19.50');
    assert.strictEqual(hub.was, undefined, 'a "before" price lower than now is not a saving');
    assert.strictEqual(hub.description, 'at shop.example · expired');
    assert.strictEqual(await previews.previewOf('https://openvibe.deals/d/gone-1'), null, 'a removed deal has no card');
    assert.strictEqual(await previews.previewOf('https://openvibe.deals/hot'), null, 'other Deals pages are not page-fetched');
    assert.deepStrictEqual(calls, ['https://93.184.216.34/d/headphones-89.json', 'https://93.184.216.34/d/hub-19.json', 'https://93.184.216.34/d/gone-1.json'],
        'Deals is asked through its JSON, never its page');
});

t.run(async () => { previews._reset(); await h.close(); });

// ── Part 4: privacy in direct messages ───────────────────────────────────────────────────────────────────────

t('a DM with link previews on for both people gains a preview', async () => {
    previews._setLookup((host, options, callback) => callback(null, [{ address: '93.184.216.34', family: 4 }]));
    previews._setRequest(async () => type(page('<meta property="og:title" content="A DM story">')));
    const made = await h.http('POST', '/api/dm/conversations', { token: alice.token, body: { user_ids: [bob.id] } });
    assert.strictEqual(made.status, 200, made.text);
    const sent = await h.http('POST', `/api/dm/conversations/${made.body.conversation.id}/messages`, { token: alice.token, body: { message: 'look https://93.184.216.34/dm-both-on' } });
    assert.strictEqual(sent.status, 200, sent.text);
    assert.deepStrictEqual(sent.body.message.embeds, [], 'the send answer starts empty; the job fills it');
    await previews.idle();
    const got = await h.http('GET', `/api/dm/conversations/${made.body.conversation.id}/messages`, { token: bob.token });
    const message = got.body.messages.find((m) => m.id === sent.body.message.id);
    assert.strictEqual(message.embeds.length, 1, got.text);
    assert.strictEqual(message.embeds[0].title, 'A DM story');
});

t('a DM with link previews off on one side fetches nothing and gains none', async () => {
    const previewSettings = require('../server/chat/dm-preview-settings');
    const made = await h.http('POST', '/api/dm/conversations', { token: alice.token, body: { user_ids: [bob.id] } });
    const id = made.body.conversation.id;
    assert.strictEqual(await previewSettings.enabledFor(bob.id), true, 'on by default');
    await previewSettings.setEnabled(bob.id, false);
    let called = false;
    previews._setRequest(async () => { called = true; return type(page('<meta property="og:title" content="Must not fetch">')); });
    const sent = await h.http('POST', `/api/dm/conversations/${id}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/dm-one-off' } });
    assert.strictEqual(sent.status, 200, sent.text);
    await previews.idle();
    assert.strictEqual(called, false, 'one side off: the address is never fetched');
    const got = await h.http('GET', `/api/dm/conversations/${id}/messages`, { token: alice.token });
    assert.deepStrictEqual(got.body.messages.find((m) => m.id === sent.body.message.id).embeds, []);
    await previewSettings.setEnabled(bob.id, true);
});

t('a private address in a DM is refused before any fetch', async () => {
    previews._setLookup((host, options, callback) => callback(null, [{ address: '10.0.0.1', family: 4 }]));
    let called = false;
    previews._setRequest(async () => { called = true; return type(page('<meta property="og:title" content="Private">')); });
    const made = await h.http('POST', '/api/dm/conversations', { token: alice.token, body: { user_ids: [bob.id] } });
    const sent = await h.http('POST', `/api/dm/conversations/${made.body.conversation.id}/messages`, { token: alice.token, body: { message: 'https://private.example/dm-secret' } });
    await previews.idle();
    assert.strictEqual(called, false, 'the egress check refuses it');
    const got = await h.http('GET', `/api/dm/conversations/${made.body.conversation.id}/messages`, { token: alice.token });
    assert.deepStrictEqual(got.body.messages.find((m) => m.id === sent.body.message.id).embeds, []);
    previews._setLookup(null);
});

t('markup in a DM preview title stays text', async () => {
    previews._setLookup((host, options, callback) => callback(null, [{ address: '93.184.216.34', family: 4 }]));
    previews._setRequest(async () => type(page('<meta property="og:title" content="&lt;b&gt;not bold&lt;/b&gt;">')));
    const made = await h.http('POST', '/api/dm/conversations', { token: alice.token, body: { user_ids: [bob.id] } });
    const sent = await h.http('POST', `/api/dm/conversations/${made.body.conversation.id}/messages`, { token: alice.token, body: { message: 'https://93.184.216.34/dm-markup' } });
    await previews.idle();
    const got = await h.http('GET', `/api/dm/conversations/${made.body.conversation.id}/messages`, { token: alice.token });
    const embed = got.body.messages.find((m) => m.id === sent.body.message.id).embeds[0];
    assert.strictEqual(embed.title, '<b>not bold</b>', 'the words are data; a renderer escapes them');
});
