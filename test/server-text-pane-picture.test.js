'use strict';
/**
 * A server channel's box still takes files once a strip call's page swapped in its text pane (#1300): the pane's
 * "Add a picture" form comes back to the pane (?text-pane=1), the picture route keeps that, and the answer is the pane
 * again, not the room's own page inside the call's page (which the pane shows as "This channel is unavailable"). A
 * refused picture says why in the pane. Any other address still falls back to the room. Pics is a fake on 127.0.0.1.
 */
const assert = require('assert');
const http = require('http');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('server text pane picture');
const SITE = 'https://openvibe.chat';
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5d6a1f60000000049454e44ae426082', 'hex');
let h, pics, ann, slug, room;

function startPics() {
    let n = 0, refuse = null;
    const server = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
            const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
            if (refuse) return send(refuse.status, { code: refuse.code, detail: refuse.detail });
            const id = `Pc${String(++n).padStart(6, '2')}`.replace(/[01]/g, '3');
            return send(201, { slug: id, links: { direct: `https://openvibe.pics/i/${id}.png`, page: `https://openvibe.pics/i/${id}` } });
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        url: `http://127.0.0.1:${server.address().port}`, refuse: (r) => { refuse = r; }, close: () => new Promise((r) => server.close(r)),
    })));
}
const get = (p) => fetch(`${h.base}${p}`, { headers: { accept: 'text/html', cookie: `ov_token=${ann.token}` } }).then(async (r) => ({ status: r.status, text: await r.text() }));
function sendPicture(back) {
    const form = new FormData();
    form.set('back', back);
    form.set('caption', 'from the pane');
    form.set('picture', new Blob([PNG], { type: 'image/png' }), 'dot.png');
    return fetch(`${h.base}/r/${room}/picture`, { method: 'POST', redirect: 'manual', body: form, headers: { origin: SITE, cookie: `ov_token=${ann.token}` } })
        .then((r) => ({ status: r.status, loc: r.headers.get('location') || '' }));
}

t('boot', async () => {
    pics = await startPics();
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_PICS_INTERNAL_URL: pics.url } });
    ann = h.addUser(`pane${Date.now() % 100000}`, { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    h.netModules.subjects.add(ann.subject_id);
    await h.ctx.sync();
    const servers = require('../server/rooms/servers');
    slug = (await servers.create(h.live.users.get(ann.id), { name: `Pane Club ${Date.now() % 100000}` })).slug;
    const general = (await servers.channels(await servers.bySlug(slug))).find((c) => c.slug === 'general');
    assert.ok(general && general.room, 'the server has its general channel');
    room = general.room;
});

t("the pane's box takes files and comes back to the pane", async () => {
    const pane = await get(`/s/${slug}/general?text-pane=1`);
    assert.strictEqual(pane.status, 200);
    assert.match(pane.text, new RegExp(`data-oc-text-pane="/s/${slug}/general"`), 'the text pane');
    assert.match(pane.text, /class="oc-form oc-pic-form"[^>]*action="\/r\/[^"]+\/picture"/, 'the pane has the Add a picture form');
    assert.ok(pane.text.includes(`<input type="hidden" name="back" value="/s/${slug}/general?text-pane=1">`), 'its answer comes back to the pane');
    const sent = await sendPicture(`/s/${slug}/general?text-pane=1`);
    assert.deepStrictEqual(sent, { status: 303, loc: `/s/${slug}/general?text-pane=1#oc-compose` });
    const after = await get(sent.loc.replace(/#.*/, ''));
    assert.match(after.text, new RegExp(`data-oc-text-pane="/s/${slug}/general"`), 'the answer is the pane again');
    const stored = await h.db.get('SELECT message FROM room_messages WHERE room_id = (SELECT id FROM rooms WHERE slug = ?) ORDER BY id DESC LIMIT 1', [room]);
    assert.match(stored.message, /^from the pane https:\/\/openvibe\.pics\/i\//, 'the channel has the picture');
    assert.ok(after.text.includes('from the pane'), 'and the pane shows it');
});

t('a refused picture says why in the pane', async () => {
    pics.refuse({ status: 422, code: 'pics.too_small', detail: 'That picture is too small.' });
    const sent = await sendPicture(`/s/${slug}/general?text-pane=1`);
    pics.refuse(null);
    assert.strictEqual(sent.status, 303);
    assert.strictEqual(sent.loc, `/s/${slug}/general?text-pane=1&error=${encodeURIComponent('That picture is too small.')}`);
});

t('the channel page and any other address work as before', async () => {
    assert.strictEqual((await sendPicture(`/s/${slug}/general`)).loc, `/s/${slug}/general#oc-compose`);
    for (const back of [`/s/${slug}/general?text-pane=1&next=//elsewhere.example`, '//elsewhere.example/s/a/b?text-pane=1', `/s/${slug}/general?text-pane=2`]) {
        assert.strictEqual((await sendPicture(back)).loc, `/r/${room}#oc-compose`, back);
    }
});

t.run(async () => { if (pics) await pics.close(); if (h && h.close) await h.close(); });
