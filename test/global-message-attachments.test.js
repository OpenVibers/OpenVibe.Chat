'use strict';

const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('Global composer attachments');
let h, ann, bob, broken, picture, doc;
const kept = [];
const files = new Map();
function add(owner, kind, mime, name, url) {
    const id = 'att_' + ids.ulid();
    files.set(id, { id, owner: owner.subject_id, kind, mime, name, size: 128, url: url || 'https://openvibe.media/a/' + id + '/fixture' });
    return id;
}
const send = (owner, attachments, message = '') => h.http('POST', '/api/chat/send', { token: owner?.token, body: { message, attachments } });
const page = (owner) => fetch(h.base + '/', { headers: owner ? { cookie: 'ov_token=' + owner.token } : {} }).then(r => r.text());

t('boot with owner-bound fixture Media and explicit public sharing capability', async () => {
    h = await boot({ env: { CHAT_GLOBAL_ATTACHMENTS: '1', CHAT_WEB_URL: 'https://openvibe.chat' } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    picture = add(ann, 'image', 'image/png', 'Fixture.png');
    doc = add(ann, 'file', 'application/pdf', '<document>.pdf');
    broken = add(ann, 'file', 'text/plain', 'broken.txt');
    require('../server/media/attachments')._setFetch(async (url, opts) => {
        const parts = new URL(url).pathname.split('/');
        const f = files.get(parts[4]);
        const ok = Boolean(f && f.owner === opts.headers['X-OV-Subject'] && (opts.method !== 'POST' || f.id !== broken));
        if (ok && opts.method === 'POST') kept.push(JSON.parse(opts.body).message_id);
        return { ok, status: ok ? 200 : 404, json: async () => ok ? f : {} };
    });
});

t('only a verified, signed-in Global composer takes Media IDs', async () => {
    assert.match(await page(ann), /data-ovc-media="1"/);
    assert.doesNotMatch(await page(), /data-ovc-media="1"/);
    assert.equal((await send(null, [picture])).status, 401);
    assert.equal((await send(bob, [picture])).status, 404);
    assert.equal((await send(ann, ['https://other.invalid/file'])).status, 400);
    const offsite = add(ann, 'image', 'image/png', 'outside.png', 'https://other.invalid/file');
    assert.equal((await send(ann, [offsite])).status, 415);
    assert.equal((await send(ann, [picture, picture])).status, 400);
    assert.equal((await send(ann, [broken])).status, 502);
    assert.equal((await h.db.get('SELECT count(*) AS n FROM global_message_attachments')).n, 0);
});

t('the menu frame uploads and sends through Chat without a browser-readable token', async () => {
    const ORIGIN = 'https://openvibe.chat';
    const session = await fetch(h.base + '/embed/session', {
        method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' },
        body: JSON.stringify({ token: ann.token, origin: 'https://openvibe.network' }),
    });
    assert.equal(session.status, 204);
    const set = session.headers.getSetCookie();
    assert.ok(set.some(line => /ov_token=.*HttpOnly/.test(line) && /Partitioned/.test(line)));
    const cookie = set.map(line => line.split(';')[0]).join('; ');
    const frame = await fetch(h.base + '/?ov_embed=1', { headers: { cookie } }).then(r => r.text());
    assert.match(frame, /data-ovc-media="1"/);
    assert.doesNotMatch(frame, /<script[^>]+navbar\.js/);
    const id = add(ann, 'image', 'image/png', 'embedded.png');
    let uploads = 0;
    require('../server/chat/global-attachments')._setUploadFetch(async (url, req) => {
        uploads++;
        assert.match(url, /\/api\/v1\/attachments$/);
        assert.equal(req.headers.Authorization, 'Bearer ' + ann.token);
        assert.equal(req.body.get('file').type, 'image/png');
        assert.equal(req.redirect, 'error');
        return { ok: true, status: 201, json: async () => ({ id }) };
    });
    const pick = () => {
        const fd = new FormData();
        fd.append('file', new Blob(['fixture'], { type: 'image/png' }), 'embedded.png');
        return fd;
    };
    const endpoint = h.base + '/global/attachments';
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { origin: 'https://other.invalid', cookie }, body: pick() })).status, 403);
    assert.equal((await fetch(endpoint, { method: 'POST', headers: { origin: ORIGIN }, body: pick() })).status, 401);
    const upload = await fetch(endpoint, { method: 'POST', headers: { origin: ORIGIN, cookie }, body: pick() });
    assert.equal(upload.status, 201, await upload.clone().text());
    assert.deepEqual(await upload.json(), { id });
    assert.equal(uploads, 1);
    const sent = await fetch(h.base + '/send', { method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' }, body: JSON.stringify({ message: 'From the menu', attachments: [id] }), redirect: 'manual' });
    assert.equal(sent.status, 200, await sent.text());
    assert.equal(kept.length, 1);
});

t('a file-only Global message arrives live, in history and on reload', async () => {
    const reader = await h.ws({});
    reader.sendJson({ type: 'join' });
    await reader.next(frame => frame.type === 'auth');
    const r = await send(ann, [picture, doc]);
    assert.equal(r.status, 200, r.text);
    const live = await reader.next(frame => frame.type === 'chat' && frame.media_attachments?.length === 2);
    assert.deepEqual(live.media_attachments.map(a => a.id), [picture, doc]);
    assert.ok(live.media_attachments.every(a => !('owner_subject' in a)));
    assert.deepEqual(kept.slice(-2), ['global:' + live.id, 'global:' + live.id]);
    const history = await h.http('GET', '/api/chat/global/history');
    const row = history.body.messages.find(m => m.id === live.id);
    assert.deepEqual(row.media_attachments.map(a => a.id), [picture, doc]);
    const html = await page(ann);
    assert.match(html, /Fixture\.png/);
    assert.match(html, /&lt;document&gt;\.pdf/);
    assert.doesNotMatch(html, /<document>/);
    assert.equal((await send(ann, [picture])).status, 409);
    await h.db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [live.id]);
    const afterDelete = await h.http('GET', '/api/chat/global/history');
    assert.ok(!afterDelete.body.messages.some(m => m.media_attachments?.some(a => a.id === picture)), 'a cached page cannot expose a deleted message’s file');
    reader.close();
});

t.run(async () => { if (h) await h.close(); });
