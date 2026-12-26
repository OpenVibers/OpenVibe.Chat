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
let h, ann, bob, video, up = true, silent = false;
const FILE = 'https://openvibe.media/v/5151';
const OTHER_FILE = 'https://openvibe.media/v/6262';
const PAGE = 'https://openvibe.video/watch?v=SaMeFiLe001';
const ELSEWHERE = 'https://openvibe.video/watch?v=OtHeRfIlE02';
const PRIVATE = 'https://openvibe.video/watch?v=PrIvAtE0003';
const DOWN = 'https://openvibe.video/watch?v=VidEoDoWn04';
const LATER = 'https://openvibe.video/watch?v=GoNeQuIeT05';
const REF = { media_id: 'med_01JAB2C3D4E5F6G7H8J9K0MNPQ', role: 'video' };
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
        if (silent) return req.socket.destroy();
        if (!up) { res.writeHead(503); return res.end(); }
        res.setHeader('content-type', 'application/json');
        const page = u.searchParams.get('url');
        if (u.pathname === '/api/v1/video/watchable' && page === PAGE) return res.end(JSON.stringify({ title: 'Robots paint', page_url: PAGE, file_url: FILE, thumbnail_url: 'https://openvibe.media/thumb/5151.jpg' }));
        if (u.pathname === '/api/v1/video/watchable' && page === LATER) return res.end(JSON.stringify({ title: 'Made private later', page_url: LATER, file_url: FILE, thumbnail_url: null }));
        if (u.pathname === '/api/v1/video/watchable' && page === ELSEWHERE) return res.end(JSON.stringify({ title: 'Someone else', page_url: ELSEWHERE, file_url: OTHER_FILE, thumbnail_url: null }));
        // Video's own answer for a private, processing, labelled or unknown page.
        res.writeHead(404);
        res.end(JSON.stringify({ type: 'https://openvibe.network/problems/video.not_watchable', title: 'Not watchable', status: 404, code: 'video.not_watchable' }));
    });
    await new Promise((r) => video.listen(0, '127.0.0.1', r));
    process.env.CHAT_PARTY_VIDEO_URL = `http://127.0.0.1:${video.address().port}`;
    h = await boot({ env: { CHAT_PARTY_URL: 'https://openvibe.party', CHAT_PARTY_OAUTH_REDIRECT_URI: 'https://openvibe.party/auth/callback' } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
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

t('the APIs that start a party ask Video too: a watch page beside a file it does not play is no source', async () => {
    const api = (path, body) => h.http('POST', `/api/chat${path}`, { token: bob.token, body });
    const forged = await api('/parties', { media: FILE, source_url: ELSEWHERE, title: 'Friday' });
    assert.strictEqual(forged.status, 201, forged.text);
    assert.strictEqual(forged.body.party.source_url, null, 'POST /api/chat/parties does not keep a page that plays another file');
    const viaRooms = await api('/rooms/parties', { media: FILE, source_url: ELSEWHERE, title: 'Friday' });
    assert.strictEqual(viaRooms.status, 201, viaRooms.text);
    assert.strictEqual(viaRooms.body.party.source_url, null, 'nor does POST /api/chat/rooms/parties');
    const ref = await api('/parties', { media: REF, source_url: PAGE, title: 'Friday' });
    assert.strictEqual(ref.status, 201, ref.text);
    assert.strictEqual(ref.body.party.source_url, null, 'a Media ref is nothing Video can say a page plays');
    const real = await api('/parties', { media: FILE, source_url: PAGE, title: 'Friday' });
    assert.strictEqual(real.status, 201, real.text);
    assert.strictEqual(real.body.party.source_url, PAGE, 'a page that plays this very file is kept');
    up = false;
    const down = await api('/parties', { media: FILE, source_url: DOWN, title: 'Friday' });
    assert.strictEqual(down.status, 201, 'the party still starts on the file');
    assert.strictEqual(down.body.party.source_url, null, 'Video answering 503 is not a yes');
    up = true;
});

t('an answer kept from before Video stopped answering is not a yes', async () => {
    assert.strictEqual(sourceField((await ask(FILE, LATER)).text), LATER, 'Video vouched for it a minute ago');
    const realNow = Date.now;
    Date.now = () => realNow() + 61_000;   // the minute is over; Video now drops the connection (made private, then down)
    silent = true;
    try {
        assert.strictEqual(sourceField((await ask(FILE, LATER)).text), null, 'the confirmation does not show it');
        assert.strictEqual((await started(FILE, LATER)).source_url, null, 'Start does not save it');
        const r = await h.http('POST', '/api/chat/parties', { token: bob.token, body: { media: FILE, source_url: LATER, title: 'Friday' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.body.party.source_url, null, 'nor does the API');
    } finally {
        silent = false;
        Date.now = realNow;
    }
});

t('close', async () => {
    delete process.env.CHAT_PARTY_VIDEO_URL;
    await new Promise((r) => video.close(r));
    await h.close();
});

t.run();
