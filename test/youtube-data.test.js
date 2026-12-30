'use strict';
/**
 * A YouTube link's numbers (server/chat/youtube-data.js) against a fake YouTube: the oEmbed endpoint and the Data API's
 * videos and commentThreads, stubbed through link-previews' _setRequest (the egress check still runs, its DNS stubbed).
 * Each address form; no key; hidden likes; comments off; a quota error rests; the budget spent; twenty at once = one call;
 * GET /api/chat/link-details refuses an address nobody posted publicly.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('youtube-data');
const KEY = 'yt-test-key-not-real';
let h, alice, room, room2, secret, previews, youtube, db;

const yt = { videos: new Map(), comments: new Map(), calls: [] };
const json = (status, body) => ({ status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const item = (id, { views = 1234, likes = 56, comments = 7, live = false, viewers = null, duration = 'PT1H2M3S' } = {}) => ({
    snippet: { publishedAt: '2026-12-01T10:00:00Z', channelId: 'UCabcdefghijklmnopqrstuv', title: `Video ${id}`, description: `About ${id}`,
        channelTitle: 'A channel', liveBroadcastContent: live ? 'live' : 'none' },
    contentDetails: { duration: live ? 'P0D' : duration },
    statistics: { ...(views != null ? { viewCount: String(views) } : {}), ...(likes != null ? { likeCount: String(likes) } : {}), ...(comments != null ? { commentCount: String(comments) } : {}) },
    ...(live ? { liveStreamingDetails: { concurrentViewers: String(viewers) } } : {}),
});
const refusal = (status, reason) => json(status, { error: { code: status, message: 'refused', errors: [{ reason }] } });
const apiCalls = (path) => yt.calls.filter((c) => c.path === path);

function fake(url, options) {
    if (url.startsWith('https://www.youtube.com/oembed?')) {
        return json(200, { title: 'A video from oEmbed', author_name: 'A channel', provider_name: 'YouTube', width: 480, height: 270 });
    }
    if (url.startsWith('https://youtube.googleapis.com/youtube/v3/')) {
        const u = new URL(url);
        const path = u.pathname.split('/').pop();
        yt.calls.push({ url, path, headers: (options && options.headers) || {}, maxBytes: options && options.maxBytes });
        const id = u.searchParams.get(path === 'videos' ? 'id' : 'videoId');
        const answer = (path === 'videos' ? yt.videos : yt.comments).get(id);
        if (typeof answer === 'function') return answer();
        if (path === 'videos') return json(200, { items: answer ? [answer] : [] });
        return json(200, { items: answer || [] });
    }
    return { status: 404, headers: {}, body: '' };
}

async function post(target, message) {
    const sent = await h.http('POST', `/api/chat/rooms/${target.slug}/messages`, { token: alice.token, body: { message } });
    assert.strictEqual(sent.status, 201, sent.text);
    await previews.idle();
    const got = await h.http('GET', `/api/chat/rooms/${target.slug}/messages`, { token: alice.token });
    return got.body.messages.find((m) => m.id === sent.body.message.id).embeds[0];
}
const details = (url) => h.http('GET', `/api/chat/link-details?url=${encodeURIComponent(url)}`);

t('boot', async () => {
    h = await boot();
    previews = require('../server/chat/link-previews');
    youtube = require('../server/chat/youtube-data');
    db = require('../server/db/database');
    require('../server/chat/link-cards')._setRequest(async () => ({ ok: false, status: 404, json: async () => null }));
    alice = h.addUser('alice', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(alice.id));
    h.netModules.subjects.add(alice.subject_id);
    await h.ctx.sync();
    room = (await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Video room' } })).body.room;
    room2 = (await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Second room' } })).body.room;   // a room's send limit
    const made = await h.http('POST', '/api/chat/rooms', { token: alice.token, body: { name: 'Secret room', visibility: 'private' } });
    assert.strictEqual(made.status, 201, made.text);
    secret = made.body.room;
    previews._setLookup((host, options, callback) => callback(null, [{ address: '93.184.216.34', family: 4 }]));
    previews._setRequest(fake);
});

t('each address form names its video', async () => {
    const id = 'aBcDeFgHi_1';
    for (const url of [`https://youtu.be/${id}?si=x`, `https://www.youtube.com/watch?v=${id}&t=30`, `https://youtube.com/shorts/${id}`,
        `https://www.youtube.com/live/${id}`, `https://www.youtube.com/embed/${id}`, `https://music.youtube.com/watch?v=${id}`,
        `https://m.youtube.com/watch?v=${id}`]) assert.strictEqual(youtube.videoIdOf(url), id, url);
    for (const url of ['https://www.youtube.com/@someone', `http://youtu.be/${id}`, `https://evil.example/watch?v=${id}`, 'https://youtu.be/short',
        `https://www.youtube.com/watch?v=${id}x`]) assert.strictEqual(youtube.videoIdOf(url), null, url);
    assert.strictEqual(youtube.seconds('PT1H2M3S'), 3723);
    assert.strictEqual(youtube.seconds('P0D'), null);
});

t('no key: the card is the oEmbed one and the API is never asked', async () => {
    delete process.env.YOUTUBE_API_KEY;
    yt.videos.set('noKeyVid_01', item('noKeyVid_01'));
    const embed = await post(room, 'https://youtu.be/noKeyVid_01');
    assert.strictEqual(embed.title, 'A video from oEmbed');
    for (const name of ['stats', 'duration', 'published_at', 'by_url', 'details']) assert.ok(!(name in embed), name);
    assert.strictEqual(yt.calls.length, 0);
    assert.strictEqual((await details('https://youtu.be/noKeyVid_01')).status, 404);
});

t('with a key: views, likes, comments, length, age and channel; the key travels in a header only', async () => {
    process.env.YOUTUBE_API_KEY = KEY;
    yt.videos.set('withKeyVid1', item('withKeyVid1'));
    const embed = await post(room, 'https://www.youtube.com/watch?v=withKeyVid1');
    assert.deepStrictEqual(embed.stats, { views: 1234, likes: 56, comments: 7 });
    assert.strictEqual(embed.duration, 3723);
    assert.strictEqual(embed.published_at, '2026-12-01T10:00:00.000Z');
    assert.strictEqual(embed.by, 'A channel');
    assert.strictEqual(embed.by_url, 'https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv');
    assert.strictEqual(embed.details, true);
    const [call] = apiCalls('videos');
    assert.ok(call.url.startsWith('https://youtube.googleapis.com/youtube/v3/videos?'), 'one fixed origin');
    assert.ok(!call.url.includes(KEY), 'never in the address');
    assert.strictEqual(call.headers['x-goog-api-key'], KEY);
    assert.ok(call.maxBytes > 0 && call.maxBytes <= 64 * 1024, 'a small answer cap');
});

t('a live stream carries its viewers', async () => {
    yt.videos.set('liveVideo01', item('liveVideo01', { live: true, viewers: 321 }));
    const embed = await post(room, 'https://www.youtube.com/live/liveVideo01');
    assert.strictEqual(embed.viewers, 321);
    assert.strictEqual(embed.live, true);
    assert.ok(!('duration' in embed));
});

t('hidden likes and comments that are off are left out, never 0, and comments off rests nothing', async () => {
    yt.videos.set('hiddenVid01', item('hiddenVid01', { likes: null, comments: null }));
    yt.comments.set('hiddenVid01', () => refusal(403, 'commentsDisabled'));
    const embed = await post(room, 'https://youtube.com/shorts/hiddenVid01');
    assert.deepStrictEqual(embed.stats, { views: 1234 });
    const got = await details('https://youtube.com/shorts/hiddenVid01');
    assert.strictEqual(got.status, 200, got.text);
    assert.deepStrictEqual(got.body.comments, []);
    assert.deepStrictEqual(got.body.stats, { views: 1234 });
    const before = apiCalls('videos').length;
    yt.videos.set('afterOffVid', item('afterOffVid'));
    await youtube.video('afterOffVid');
    assert.strictEqual(apiCalls('videos').length, before + 1, 'still asking');
});

t('link-details: the description and top comments, through the word filters', async () => {
    const slur = ['k', 'y', 'k', 'e'].join('');
    yt.videos.set('detailVid01', item('detailVid01'));
    const top = (name, text, likes = 3) => ({ snippet: { topLevelComment: { snippet: { authorDisplayName: name, textDisplay: text, likeCount: likes, publishedAt: '2026-12-02T00:00:00Z' } } } });
    yt.comments.set('detailVid01', [top('@one', 'great video'), top('@two', `you ${slur}`), top('@three', 'x'.repeat(400)),
        top('@four', 'y'.repeat(20) + ' ' + 'long '.repeat(80)), top('@five', 'fine'), top('@six', 'nice'), top('@seven', 'cool'), top('@eight', 'more')]);
    const url = 'https://youtu.be/detailVid01';
    await post(room, url);
    const got = await details(url);
    assert.strictEqual(got.status, 200, got.text);
    assert.strictEqual(got.body.about, 'About detailVid01');
    assert.ok(got.body.comments.length <= 5);
    assert.deepStrictEqual(got.body.comments[0], { by: '@one', text: 'great video', likes: 3, published_at: '2026-12-02T00:00:00.000Z' });
    assert.ok(!got.body.comments.some((c) => c.text.includes(slur) || /^x+$/.test(c.text)), 'a slur and a wall are left out');
    assert.ok(got.body.comments.every((c) => c.text.length <= 300));
    assert.ok(Date.parse(got.body.as_of) > 0);
    const threads = apiCalls('commentThreads').filter((c) => c.url.includes('detailVid01'));
    assert.strictEqual(threads.length, 1);
    assert.ok(threads[0].url.includes('order=relevance') && threads[0].url.includes('textFormat=plainText'));
    await details(url);
    assert.strictEqual(apiCalls('commentThreads').filter((c) => c.url.includes('detailVid01')).length, 1, 'kept an hour');
});

t('link-details refuses an address nobody posted, or posted only in a private room', async () => {
    const before = yt.calls.length;
    assert.strictEqual((await details('https://youtu.be/nobodyPost1')).status, 404);
    assert.strictEqual((await details('https://93.184.216.34/story')).status, 404);
    yt.videos.set('privateVid1', item('privateVid1'));
    await post(secret, 'https://youtu.be/privateVid1');
    const calls = yt.calls.length;
    assert.strictEqual((await details('https://youtu.be/privateVid1')).status, 404);
    assert.strictEqual(yt.calls.length, calls, 'no call for a refused address');
    assert.ok(yt.calls.slice(before).every((c) => !c.url.includes('nobodyPost1')));
});

t('link-details answers for a Global line\'s card, and stops when the line is deleted or a room card is taken back', async () => {
    yt.videos.set('globalVid01', item('globalVid01'));
    const url = 'https://youtu.be/globalVid01';
    const line = Number((await db.run("INSERT INTO chat_messages (user_id, username, message, message_type, is_global) VALUES (?, 'alice', ?, 'chat', 1)",
        [alice.id, `look ${url}`])).lastInsertRowid);
    await db.run("INSERT INTO link_previews (message_scope, message_id, position, url, data) VALUES ('chat', ?, 0, ?, '{}')", [line, url]);
    assert.strictEqual((await details(url)).status, 200);
    await db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [line]);
    assert.strictEqual((await details(url)).status, 404, 'a deleted line');
    const roomUrl = 'https://youtu.be/detailVid01';
    const sent = (await h.http('GET', `/api/chat/rooms/${room.slug}/messages`, { token: alice.token })).body.messages.find((m) => m.embeds[0] && m.embeds[0].url === roomUrl);
    await previews.hide('room', sent.id, true);
    assert.strictEqual((await details(roomUrl)).status, 404, 'a card taken back');
    await previews.hide('room', sent.id, false);
    assert.strictEqual((await details(roomUrl)).status, 200);
});

t('twenty lines asking for one video at once are one call', async () => {
    yt.videos.set('twentyVid01', item('twentyVid01'));
    const before = apiCalls('videos').length;
    await Promise.all(Array.from({ length: 20 }, () => previews.previewOf('https://youtu.be/twentyVid01')));
    assert.strictEqual(apiCalls('videos').length, before + 1);
});

t('a quota error or a key error rests the API an hour; the card is the oEmbed one', async () => {
    for (const [status, reason] of [[403, 'quotaExceeded'], [400, 'keyInvalid']]) {
        youtube._reset();
        const start = Date.now();
        youtube._setNow(() => start);
        const a = `rest${reason.slice(0, 7)}`.padEnd(11, 'A');
        const b = `next${reason.slice(0, 7)}`.padEnd(11, 'B');
        yt.videos.set(a, () => refusal(status, reason));
        yt.videos.set(b, item(b));
        const embed = await post(room2, `https://youtu.be/${a}`);
        assert.ok(!('stats' in embed), reason);
        const before = apiCalls('videos').length;
        assert.strictEqual(await youtube.video(b), null);
        assert.strictEqual(apiCalls('videos').length, before, `resting after ${reason}`);
        youtube._setNow(() => start + youtube.REST_MS + 1000);
        assert.strictEqual((await youtube.video(b)).stats.views, 1234);
    }
    youtube._reset();
});

t('the day\'s budget spent: oEmbed again and nobody sees an error, counted per Pacific day', async () => {
    assert.strictEqual(youtube.pacificDay(Date.UTC(2027, 0, 1, 7, 59)), '2026-12-31');
    assert.strictEqual(youtube.pacificDay(Date.UTC(2027, 0, 1, 8, 0)), '2027-01-01');
    const day = Date.UTC(2030, 5, 1, 18, 0);
    youtube._setNow(() => day);
    process.env.YOUTUBE_DAILY_UNITS = '2';
    for (const id of ['budgetVid01', 'budgetVid02', 'budgetVid03']) yt.videos.set(id, item(id));
    const before = apiCalls('videos').length;
    assert.ok(await youtube.video('budgetVid01'));
    assert.ok(await youtube.video('budgetVid02'));
    const embed = await post(room2, 'https://youtu.be/budgetVid03');
    assert.strictEqual(apiCalls('videos').length, before + 2);
    assert.ok(!('stats' in embed) && embed.title === 'A video from oEmbed');
    const got = await details('https://youtu.be/budgetVid03');
    assert.strictEqual(got.status, 200, 'no error to anybody');
    assert.deepStrictEqual(got.body.comments, []);
    const row = await db.get('SELECT units FROM youtube_api_units WHERE day = ?', ['2030-06-01']);
    assert.ok(Number(row.units) >= 3);
    youtube._setNow(() => day + 86_400_000);
    assert.ok(await youtube.video('budgetVid03'), 'a new Pacific day, a new budget');
    delete process.env.YOUTUBE_DAILY_UNITS;
    youtube._reset();
});

t('numbers older than an hour leave the card; opening it reads them again, with as_of; 30 days at most', async () => {
    const start = Date.now();
    yt.videos.set('olderVid001', item('olderVid001', { views: 10 }));
    const url = 'https://youtu.be/olderVid001';
    assert.strictEqual((await post(room2, url)).stats.views, 10);
    youtube._setNow(() => start + 2 * youtube.NUMBERS_MS);
    yt.videos.set('olderVid001', item('olderVid001', { views: 20 }));
    const later = await h.http('GET', `/api/chat/rooms/${room2.slug}/messages`, { token: alice.token });
    const card = later.body.messages.map((m) => m.embeds[0]).find((e) => e && e.url === url);
    assert.ok(!('stats' in card) && card.duration === 3723 && card.details === true);
    const got = await details(url);
    assert.strictEqual(got.body.stats.views, 20);
    assert.strictEqual(Date.parse(got.body.as_of), start + 2 * youtube.NUMBERS_MS);
    youtube._setNow(() => start + youtube.KEEP_MS + 3 * youtube.NUMBERS_MS);
    yt.videos.set('pruneVid001', item('pruneVid001'));
    await youtube.video('pruneVid001');
    assert.strictEqual(await db.get('SELECT 1 FROM youtube_videos WHERE video_id = ?', ['withKeyVid1']), undefined, 'deleted after 30 days');
    youtube._reset();
});
