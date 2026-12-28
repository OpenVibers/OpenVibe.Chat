'use strict';
/**
 * The room's Radio station when OpenVibe Radio does not answer: an outage is not an empty catalogue. The station keeps
 * its Now playing state and the listener's end of track can be sent again once Radio is back; nobody is told that no
 * tracks are published while Radio is only down. An empty catalogue still says so.
 *
 * The Radio catalogue is a local stand-in that can be switched to fail; no audio is fetched here.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('party music outage');
const T1 = 'rad_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const T2 = 'rad_01JAB2C3D4E5F6G7H8J9K0MNRR';
const track = (id, title, artist) => ({ id, title, artist, source: 'creator', source_url: null,
    licence: 'creator_grant', licence_url: 'https://openvibe.download/radio/licence', ai_made: false,
    audio_url: `https://openvibe.download/api/v1/radio/tracks/${id}/audio` });
const TRACKS = [track(T1, 'Friday Song', 'Ann'), track(T2, 'Saturday Song', 'Bob')];
// 'up' answers the catalogue, 'down' answers it with a 503, 'empty' publishes nothing. trackMode 'down' makes the
// single-track lookup answer a 502, as Radio's proxy does when Radio itself is down.
let catalogueMode = 'up';
let trackMode = 'up';
let service, h, ann, party;

const api = (method, path, u, body) => h.http(method, `/api/chat/parties${path}`, { token: u && u.token, body });
function home() {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: h.port, path: '/', method: 'GET', headers: { host: 'openvibe.party' } }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, text }));
        });
        req.on('error', reject);
        req.end();
    });
}

t('boot with a Radio catalogue that can fail', async () => {
    service = http.createServer((req, res) => {
        res.setHeader('content-type', 'application/json');
        if (req.url === '/api/v1/radio/tracks') {
            if (catalogueMode === 'down') { res.writeHead(503); return res.end('{"error":"busy"}'); }
            return res.end(JSON.stringify({ tracks: catalogueMode === 'empty' ? [] : TRACKS }));
        }
        const one = /^\/api\/v1\/radio\/tracks\/([^/]+)$/.exec(req.url || '');
        if (one && trackMode === 'down') { res.writeHead(502); return res.end('{"error":"bad gateway"}'); }
        const found = one && TRACKS.find((x) => x.id === one[1]);
        if (found) return res.end(JSON.stringify({ track: found }));
        res.writeHead(404); res.end('{}');
    });
    await new Promise((r) => service.listen(0, '127.0.0.1', r));
    process.env.CHAT_RADIO_URL = `http://127.0.0.1:${service.address().port}`;
    h = await boot({ env: { CHAT_PARTY_URL: 'https://openvibe.party' } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    const made = await api('POST', '/', ann, { desktop_hosting: 'link', desktop_node_id: ids.newId('link'), title: 'Music room' });
    assert.strictEqual(made.status, 201, made.text);
    party = made.body.party;
});

t('a station whose next pick fails keeps playing what it plays, and the same end works once Radio is back', async () => {
    const started = await api('POST', `/${party.id}/music/play`, ann, { station: true });
    assert.strictEqual(started.status, 200, started.text);
    assert.strictEqual(started.body.music.track.id, T1);
    const next = await api('POST', `/${party.id}/music/next`, ann, { expected_id: T1 });
    assert.strictEqual(next.status, 200, next.text);
    assert.strictEqual(next.body.music.track.id, T2);
    assert.strictEqual(next.body.music.up_next, 0, 'the station has used its queue; the next pick asks Radio again');

    catalogueMode = 'down';
    const ended = await api('POST', `/${party.id}/music/ended`, ann, { expected_id: T2 });
    assert.strictEqual(ended.status, 503, ended.text);
    assert.strictEqual(ended.body.code, 'radio.unavailable');
    const kept = (await api('GET', `/${party.id}`, ann)).body.party.music;
    assert.ok(kept, 'an outage does not end the station');
    assert.strictEqual(kept.track.id, T2, 'Now playing is still the track the room heard');
    assert.strictEqual(kept.station, true);

    catalogueMode = 'up';
    // The listener's end arrives twice at once (a retry beside the first): the station moves on once.
    const [a, b] = await Promise.all([
        api('POST', `/${party.id}/music/ended`, ann, { expected_id: T2 }),
        api('POST', `/${party.id}/music/ended`, ann, { expected_id: T2 }),
    ]);
    assert.strictEqual(a.status, 200, a.text);
    assert.strictEqual(b.status, 200, b.text);
    assert.strictEqual(a.body.music.track.id, T1, 'the station keeps going after the outage');
    assert.strictEqual(b.body.music.track.id, T1);
    assert.strictEqual(a.body.music.seq, b.body.music.seq, 'one advance, not two');
});

t('starting the station while Radio is down says Radio did not answer, not that nothing is published', async () => {
    await api('POST', `/${party.id}/music/stop`, ann, {});
    catalogueMode = 'down';
    const station = await api('POST', `/${party.id}/music/play`, ann, { station: true });
    assert.strictEqual(station.status, 503, station.text);
    assert.strictEqual(station.body.code, 'radio.unavailable');
    assert.strictEqual((await api('GET', `/${party.id}`, ann)).body.party.music, null, 'nothing started');

    // One licensed track still starts as a station: its own lookup answered, and the next pick asks again.
    const one = await api('POST', `/${party.id}/music/play`, ann, { track_id: T1, station: true });
    assert.strictEqual(one.status, 200, one.text);
    assert.strictEqual(one.body.music.track.id, T1);

    const list = await api('GET', '/radio/tracks', null);
    assert.strictEqual(list.status, 503, list.text);
    assert.strictEqual(list.body.code, 'radio.unavailable');
    assert.ok(!/public/.test(String(list.headers['cache-control'] || '')), 'a failed catalogue is not cached as an empty one');

    const page = await home();
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('OpenVibe Radio is not answering right now'), 'the home page names the outage');
    assert.ok(!page.text.includes('No Radio tracks are published yet'), 'and does not call it an empty catalogue');
});

t('an empty catalogue is still an empty catalogue', async () => {
    await api('POST', `/${party.id}/music/stop`, ann, {});
    catalogueMode = 'empty';
    const station = await api('POST', `/${party.id}/music/play`, ann, { station: true });
    assert.strictEqual(station.status, 503, station.text);
    assert.strictEqual(station.body.code, 'music.unavailable');
    const list = await api('GET', '/radio/tracks', null);
    assert.strictEqual(list.status, 200, list.text);
    assert.deepStrictEqual(list.body.tracks, []);
    const page = await home();
    assert.ok(page.text.includes('No Radio tracks are published yet'));
    catalogueMode = 'up';
    assert.strictEqual((await api('GET', '/radio/tracks', null)).body.tracks.length, 2);
});

t('a 5xx from the track lookup is Radio not answering, not an unpublished track: the station is kept', async () => {
    await api('POST', `/${party.id}/music/stop`, ann, {});
    const started = await api('POST', `/${party.id}/music/play`, ann, { station: true });
    assert.strictEqual(started.status, 200, started.text);
    assert.strictEqual(started.body.music.track.id, T1);
    assert.strictEqual(started.body.music.up_next, 1);

    // The catalogue still answers (it is cached in front of Radio), the per-track lookup does not.
    trackMode = 'down';
    const ended = await api('POST', `/${party.id}/music/ended`, ann, { expected_id: T1 });
    assert.strictEqual(ended.status, 503, ended.text);
    assert.strictEqual(ended.body.code, 'radio.unavailable');
    const kept = (await api('GET', `/${party.id}`, ann)).body.party.music;
    assert.ok(kept, 'a track lookup that failed does not end the station');
    assert.strictEqual(kept.track.id, T1);
    assert.strictEqual(kept.up_next, 1, 'the queued track is not dropped as unpublished');

    const chosen = await api('POST', `/${party.id}/music/play`, ann, { track_id: T2 });
    assert.strictEqual(chosen.status, 503, chosen.text);
    assert.strictEqual(chosen.body.code, 'radio.unavailable', 'not "that track is not published"');

    trackMode = 'up';
    const back = await api('POST', `/${party.id}/music/ended`, ann, { expected_id: T1 });
    assert.strictEqual(back.status, 200, back.text);
    assert.strictEqual(back.body.music.track.id, T2, 'once Radio is back the station plays its queued track');

    // A track Radio really does not publish (404) is still skipped.
    await api('POST', `/${party.id}/music/stop`, ann, {});
    const missing = await api('POST', `/${party.id}/music/play`, ann, { track_id: 'rad_01JAB2C3D4E5F6G7H8J9K0MNSS' });
    assert.strictEqual(missing.status, 422, missing.text);
    assert.strictEqual(missing.body.code, 'radio.track');
});

t('a listening party skip during a Radio outage keeps its track and its queue', async () => {
    const made = await api('POST', '/', ann, { radio_track_id: T1 });
    assert.strictEqual(made.status, 201, made.text);
    const slug = made.body.party.id;
    assert.strictEqual((await api('POST', `/${slug}/radio/queue`, ann, { track_id: T2 })).status, 200);
    trackMode = 'down';
    try {
        const skipped = await api('POST', `/${slug}/radio/skip`, ann, {});
        assert.strictEqual(skipped.status, 503, skipped.text);
        assert.strictEqual(skipped.body.code, 'radio.unavailable');
        const kept = (await api('GET', `/${slug}/radio`, ann)).body.radio;
        assert.ok(kept.current, 'the track the room hears is kept');
        assert.strictEqual(kept.queue.length, 1, 'the queue is not emptied by an outage');
        assert.strictEqual(kept.queue[0].id, T2);
    } finally { trackMode = 'up'; }
    const skipped = await api('POST', `/${slug}/radio/skip`, ann, {});
    assert.strictEqual(skipped.status, 200, skipped.text);
    assert.strictEqual(skipped.body.radio.current.id, T2);
});

t('close', async () => {
    await h.close();
    await new Promise((r) => service.close(r));
    delete process.env.CHAT_RADIO_URL;
});
t.run();
