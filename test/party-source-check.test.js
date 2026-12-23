'use strict';
/**
 * openvibe.party/new with a file and a watch page as its source_url (plan 204): the page is shown and kept as the
 * party's source only when OpenVibe.Video says that page plays that same file. A page that plays another file, a
 * private page, or Video not answering leaves the party on the file with no source; the confirmation (GET) and the
 * start (POST) both ask, so a form posted straight to /new is no way round it.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('party source check');
let h, ann, video, up = true;
const FILE = 'https://openvibe.media/v/5151';
const OTHER_FILE = 'https://openvibe.media/v/6262';
const PAGE = 'https://openvibe.video/watch?v=SaMeFiLe001';
const ELSEWHERE = 'https://openvibe.video/watch?v=OtHeRfIlE02';
const PRIVATE = 'https://openvibe.video/watch?v=PrIvAtE0003';
const DOWN = 'https://openvibe.video/watch?v=VidEoDoWn04';
const SAME_SITE = { origin: 'https://openvibe.party', 'sec-fetch-site': 'same-origin' };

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
const ask = (media, source) => raw('GET', `/new?media=${encodeURIComponent(media)}&source_url=${encodeURIComponent(source)}`);
const sourceField = (html) => (/<input type="hidden" name="source_url" value="([^"]*)">/.exec(html) || [])[1] || null;
async function started(media, source) {
    const made = await raw('POST', '/new', { form: { media, title: 'Friday', source_url: source }, headers: SAME_SITE });
    assert.strictEqual(made.status, 303, made.text.slice(0, 200));
    const slug = String(made.headers.location).match(/^\/p\/([^?]+)\?k=/)[1];
    const r = await h.http('GET', `/api/chat/parties/${slug}`, { token: ann.token });
    assert.strictEqual(r.status, 200, r.text);
    return r.body.party;
}

t('boot', async () => {
    video = http.createServer((req, res) => {
        const u = new URL(req.url, 'http://x');
        if (!up) { res.writeHead(503); return res.end(); }
        res.setHeader('content-type', 'application/json');
        const page = u.searchParams.get('url');
        if (u.pathname === '/api/v1/video/watchable' && page === PAGE) return res.end(JSON.stringify({ title: 'Robots paint', page_url: PAGE, file_url: FILE, thumbnail_url: 'https://openvibe.media/thumb/5151.jpg' }));
        if (u.pathname === '/api/v1/video/watchable' && page === ELSEWHERE) return res.end(JSON.stringify({ title: 'Someone else', page_url: ELSEWHERE, file_url: OTHER_FILE, thumbnail_url: null }));
        res.writeHead(404); res.end('{}');
    });
    await new Promise((r) => video.listen(0, '127.0.0.1', r));
    process.env.CHAT_PARTY_VIDEO_URL = `http://127.0.0.1:${video.address().port}`;
    h = await boot({ env: { CHAT_PARTY_URL: 'https://openvibe.party', CHAT_PARTY_OAUTH_REDIRECT_URI: 'https://openvibe.party/auth/callback' } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
});

t('a watch page that plays this very file is shown and kept as the source', async () => {
    const r = await ask(FILE, PAGE);
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.strictEqual(sourceField(r.text), PAGE.replace(/&/g, '&amp;'), 'the page rides along to Start');
    assert.match(r.text, /<span class="oc-muted">from openvibe\.video<\/span>/, 'named as where it is from');
    assert.match(r.text, /name="media" value="https:\/\/openvibe\.media\/v\/5151"/, 'the file still plays');
    const party = await started(FILE, PAGE);
    assert.strictEqual(party.source_url, PAGE);
});

t('a watch page that plays another file is not shown as the source', async () => {
    const r = await ask(FILE, ELSEWHERE);
    assert.strictEqual(r.status, 200, r.text.slice(0, 300));
    assert.strictEqual(sourceField(r.text), null, 'no source rides along');
    assert.ok(!r.text.includes('Someone else'), 'nor its title');
    assert.match(r.text, /<span class="oc-muted">from openvibe\.media<\/span>/, 'the file\'s own site is named');
    const party = await started(FILE, ELSEWHERE);
    assert.strictEqual(party.clock.media, FILE, 'the party still plays the file');
    assert.strictEqual(party.source_url, null, 'a form posted straight to Start is checked too');
});

t('a private page, or Video not answering, is no source either', async () => {
    assert.strictEqual(sourceField((await ask(FILE, PRIVATE)).text), null, 'Video does not vouch for it');
    assert.strictEqual((await started(FILE, PRIVATE)).source_url, null);
    up = false;
    const r = await ask(FILE, DOWN);
    assert.strictEqual(r.status, 200, 'the file still starts');
    assert.strictEqual(sourceField(r.text), null, 'an unanswered check is not a yes');
    assert.strictEqual((await started(FILE, DOWN)).source_url, null);
    up = true;
});

t('close', async () => {
    delete process.env.CHAT_PARTY_VIDEO_URL;
    await new Promise((r) => video.close(r));
    await h.close();
});

t.run();
