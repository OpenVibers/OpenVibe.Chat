'use strict';
/**
 * openvibe.party/new says why it will not start a party, in one of three plain reasons (plan 204), on the confirmation
 * (GET) and on a direct start (POST) alike:
 *
 *   - not an OpenVibe link (a page on another site);
 *   - OpenVibe.Video didn't answer (a 5xx, a cut connection, an answer that is not JSON): try again, and the next try
 *     asks Video again instead of repeating the failure, and never starts from an old answer;
 *   - not watchable: Video's one 404 for private, still processing, labelled or unknown, so a private video and one
 *     that is not there read the same.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('party refused reasons');
let h, ann, video, mode = 'up';

const OK = 'https://openvibe.video/watch?v=ReAdYvIdEo1';
const PRIVATE = 'https://openvibe.video/watch?v=PrIvAtEpAgE';
const UNKNOWN = 'https://openvibe.video/watch?v=NoSuChViDeO';
const FILE = 'https://openvibe.media/v/777';
const NOT_OURS = 'https://evil.example/film.mp4';
const SAME = { origin: 'https://openvibe.party', 'sec-fetch-site': 'same-origin' };

function raw(method, path, { form = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
        const body = form ? new URLSearchParams(form).toString() : null;
        const req = http.request({
            host: '127.0.0.1', port: h.port, path, method,
            headers: { host: 'openvibe.party', cookie: `ov_token=${ann.token}`, ...(body ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } : {}), ...headers },
        }, (res) => {
            let text = '';
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        });
        req.on('error', reject);
        req.end(body || undefined);
    });
}
const ask = (page) => raw('GET', `/new?media=${encodeURIComponent(page)}`);
const start = (page) => raw('POST', '/new', { form: { media: page }, headers: SAME });
/** The reason a refusal gives, as the home shows it. */
const reasonOf = (r) => {
    assert.strictEqual(r.status, 303, r.text.slice(0, 200));
    const m = /^\/\?error=(.*)$/.exec(String(r.headers.location));
    assert.ok(m, `a refusal goes home with its reason, not ${r.headers.location}`);
    return decodeURIComponent(m[1]);
};
const NOT_OPENVIBE = 'That is not an OpenVibe link. Paste a video link from OpenVibe.Video.';
const DOWN = 'OpenVibe.Video didn’t answer. Try again in a moment.';
const NOT_WATCHABLE = 'That video can’t be watched together. It may be private, still processing or labelled.';

t('boot', async () => {
    video = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (mode === 'error') { res.writeHead(503); return res.end(); }
        if (mode === 'cut') return req.socket.destroy();
        if (mode === 'garbled') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('<html>'); }
        if (u.pathname === '/api/v1/video/watchable' && u.searchParams.get('url') === OK) {
            res.setHeader('content-type', 'application/json');
            return res.end(JSON.stringify({ kind: 'upload', title: 'Ready one', page_url: OK, file_url: FILE, thumbnail_url: null, duration_s: 60 }));
        }
        // Video's own answer for private, processing, labelled and unknown alike.
        res.writeHead(404, { 'content-type': 'application/problem+json' });
        res.end(JSON.stringify({ code: 'video.not_watchable', status: 404 }));
    });
    await new Promise((r) => video.listen(0, '127.0.0.1', r));
    h = await boot({ env: { CHAT_PARTY_URL: 'https://openvibe.party', CHAT_PARTY_OAUTH_REDIRECT_URI: 'https://openvibe.party/auth/callback',
        CHAT_PARTY_CONNECT_SECRET: 'party-test-shared-secret-01234567890123456789', CHAT_PARTY_VIDEO_URL: `http://127.0.0.1:${video.address().port}` } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
});

t('a link on another site is "not an OpenVibe link", before any confirmation and on a direct start', async () => {
    assert.strictEqual(reasonOf(await ask(NOT_OURS)), NOT_OPENVIBE);
    assert.strictEqual(reasonOf(await start(NOT_OURS)), NOT_OPENVIBE);
    assert.strictEqual(reasonOf(await ask('not a link')), NOT_OPENVIBE);
});

t('private and unknown read the same: "can’t be watched together", never whether it is there', async () => {
    const priv = reasonOf(await ask(PRIVATE));
    assert.strictEqual(priv, NOT_WATCHABLE);
    assert.strictEqual(reasonOf(await ask(UNKNOWN)), priv, 'a private video and a missing one get the same words');
    assert.strictEqual(reasonOf(await start(PRIVATE)), NOT_WATCHABLE);
    assert.ok(!/exist|found|missing/i.test(priv));
});

t('Video not answering is "didn’t answer, try again", and the next try asks Video again', async () => {
    const page = 'https://openvibe.video/watch?v=ReAdYvIdEo2';
    for (const m of ['error', 'cut', 'garbled']) {
        mode = m;
        assert.strictEqual(reasonOf(await ask(`${page}&try=${m}`)), DOWN, `${m}: told to try again`);
    }
    mode = 'error';
    assert.strictEqual(reasonOf(await ask(OK)), DOWN);
    assert.strictEqual(reasonOf(await start(OK)), DOWN, 'a direct start says the same');
    mode = 'up';
    const again = await ask(OK);
    assert.strictEqual(again.status, 200, 'trying again works as soon as Video answers: the failure was not kept');
    assert.match(again.text, /name="media" value="https:\/\/openvibe\.media\/v\/777"/);
    // An http:// watch page is the same OpenVibe page, not "another site".
    const plain = await ask(OK.replace('https:', 'http:'));
    assert.strictEqual(plain.status, 200, plain.headers.location);
});

t('an old answer is not used while Video is down: a video made private meanwhile does not start', async () => {
    const realNow = Date.now;
    try {
        assert.strictEqual((await ask(OK)).status, 200, 'Video vouched for it a moment ago');
        mode = 'error';
        const later = realNow() + 61_000;
        Date.now = () => later;
        assert.strictEqual(reasonOf(await ask(OK)), DOWN);
        assert.strictEqual(reasonOf(await start(OK)), DOWN);
    } finally {
        Date.now = realNow;
        mode = 'up';
    }
});

t('close', async () => {
    await h.close();
    await new Promise((r) => video.close(r));
});

t.run();
