'use strict';
/**
 * A direct message carries files (the owner, 11-15: the messaging "needs to use our custom multi-purpose composer with
 * file support and images and all the others, like all file types … you're allowed to attach files"): the shared
 * composer puts each file in Media as it is picked, the message names its att_ id, and Chat asks Media (its own
 * service token, the sender named) whether it is there and the sender's, stores what Media answered beside the message
 * (dm_message_attachments) and keeps it with the message (dm:<id>). Any kind Media keeps may go (Media refuses
 * programs; its "code" is a file here), unlike a room's pictures, videos, sounds, PDFs and texts.
 *
 * A file alone is a message; another person's file is a 404 like one that is not there; at most four; a file Media
 * will not keep takes the message with it; the conversation's reads (the page, and after an id) carry each message's
 * files, and only what Media serves under openvibe.media/a/ is ever named.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('dm-message-attachments');
let h, ann, bob, media, conv;
const sent = {};   // this run's messages (the test database may hold earlier runs')
const send = (u, body) => h.http('POST', `/api/dm/conversations/${conv}/messages`, { token: u.token, body });
const att = () => `att_${ids.newId('user').slice(4)}`;

t('boot', async () => {
    h = await boot();
    ann = h.addUser('ann', { subject: ids.newId('user') });
    bob = h.addUser('bob', { subject: ids.newId('user') });
    for (const u of [ann, bob]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const files = new Map();
    const keeps = [];
    const deletes = [];
    let refuseKeep = false, refuseDelete = null;
    require('../server/media/attachments')._setFetch(async (url, opts) => {
        const u = new URL(url);
        const headers = opts.headers || {};
        const subject = headers['X-OV-Subject'] || headers['x-ov-subject'] || null;
        const m = /^\/api\/v1\/attachments\/(att_[0-9A-HJKMNP-TV-Z]{26})(\/keep)?$/.exec(u.pathname);
        const answer = (status, body) => ({ ok: status < 400, status, json: async () => body });
        if (!m) return answer(404, {});
        if (opts.method === 'DELETE' && !m[2]) deletes.push({ id: m[1], subject });   // every ask, also one for a file already gone
        const one = files.get(m[1]);
        if (!one || (subject && one.subject !== subject)) return answer(404, { code: 'media.attachment.not_found' });
        if (opts.method === 'DELETE' && !m[2]) {
            if (refuseDelete === m[1]) return answer(500, { detail: 'down' });
            files.delete(m[1]);
            return { ok: true, status: 204, json: async () => ({}) };
        }
        if (opts.method === 'POST' && m[2] === '/keep') {
            if (refuseKeep) return answer(500, { detail: 'down' });
            const body = JSON.parse(opts.body || '{}');
            keeps.push({ id: m[1], subject, message_id: body.message_id });
            return answer(200, { id: m[1], message_id: body.message_id, kept_for: [body.message_id] });
        }
        return answer(200, { id: one.id, kind: one.kind, name: one.name, size: one.size, mime: one.mime, url: one.url, poster: one.poster || null, playback: one.playback || null });
    });
    media = { files, keeps, deletes, add: (a) => { files.set(a.id, a); return a; }, refuse: (v) => { refuseKeep = v; }, refuseDelete: (id) => { refuseDelete = id; } };
    const r = await h.http('POST', '/api/dm/conversations', { token: ann.token, body: { user_ids: [bob.id] } });
    assert.ok(r.status < 300, r.text);
    conv = r.body.conversation.id;
});

t('a picture alone is a message, kept with it, and the answer draws it', async () => {
    const pic = media.add({ id: att(), subject: ann.subject_id, kind: 'image', name: 'beach.jpg', size: 1234, mime: 'image/jpeg', url: 'https://openvibe.media/a/x/beach.jpg' });
    const r = await send(ann, { message: '', attachments: [pic.id] });
    assert.strictEqual(r.status, 200, r.text);
    const m = r.body.message;
    sent.picture = Number(m.id);
    assert.deepStrictEqual(m.attachments.map((a) => [a.kind, a.name, a.url]), [['image', 'beach.jpg', 'https://openvibe.media/a/x/beach.jpg']]);
    assert.deepStrictEqual(media.keeps.at(-1), { id: pic.id, subject: ann.subject_id, message_id: `dm:${m.id}` }, 'kept with the message');
});

t('any kind Media keeps may go: a zip and a code file are files', async () => {
    const zip = media.add({ id: att(), subject: ann.subject_id, kind: 'file', name: 'site.zip', size: 9, mime: 'application/zip', url: 'https://openvibe.media/a/y/site.zip' });
    const code = media.add({ id: att(), subject: ann.subject_id, kind: 'code', name: 'app.js', size: 9, mime: 'text/javascript', url: 'https://openvibe.media/a/z/app.js' });
    const r = await send(ann, { message: 'the files', attachments: [zip.id, code.id] });
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(r.body.message.attachments.map((a) => [a.kind, a.name]), [['file', 'site.zip'], ['file', 'app.js']]);
    sent.files = Number(r.body.message.id);
});

t('another person\'s file is not there; five is too many; a bad id is refused', async () => {
    const bobs = media.add({ id: att(), subject: bob.subject_id, kind: 'image', name: 'b.png', size: 1, mime: 'image/png', url: 'https://openvibe.media/a/b/b.png' });
    let r = await send(ann, { message: 'x', attachments: [bobs.id] });
    assert.deepStrictEqual([r.status, r.body.code], [404, 'dm.attachment_not_found']);
    const five = Array.from({ length: 5 }, () => media.add({ id: att(), subject: ann.subject_id, kind: 'image', name: 'p.png', size: 1, mime: 'image/png', url: 'https://openvibe.media/a/p/p.png' }).id);
    r = await send(ann, { message: 'x', attachments: five });
    assert.deepStrictEqual([r.status, r.body.code], [400, 'dm.attachments_too_many']);
    r = await send(ann, { message: 'x', attachments: ['../etc/passwd'] });
    assert.strictEqual(r.status, 400);
});

t('a file Media will not keep takes the message with it', async () => {
    const pic = media.add({ id: att(), subject: ann.subject_id, kind: 'image', name: 'lost.png', size: 1, mime: 'image/png', url: 'https://openvibe.media/a/l/lost.png' });
    media.refuse(true);
    const before = (await h.http('GET', `/api/dm/conversations/${conv}/messages?limit=50`, { token: ann.token })).body.messages.length;
    const r = await send(ann, { message: 'will it stay', attachments: [pic.id] });
    media.refuse(false);
    assert.deepStrictEqual([r.status, r.body.code], [502, 'dm.attachment_keep_failed']);
    assert.deepStrictEqual(media.deletes.filter((d) => d.id === pic.id), [{ id: pic.id, subject: ann.subject_id }], 'the file it could not keep is owed and asked for');
    assert.ok(!media.files.has(pic.id));
    media.deletes.length = 0;   // the next step counts its own asks from none
    const after = (await h.http('GET', `/api/dm/conversations/${conv}/messages?limit=50`, { token: ann.token })).body.messages;
    assert.strictEqual(after.length, before, 'no message is left without its file');
});

t('the reads carry each message\'s files: the page, and after an id', async () => {
    const page = (await h.http('GET', `/api/dm/conversations/${conv}/messages?limit=50`, { token: bob.token })).body.messages;
    const byId = (id) => page.find((m) => Number(m.id) === id);
    assert.deepStrictEqual([byId(sent.picture).attachments.length, byId(sent.files).attachments.length], [1, 2], 'the picture and the two files');
    assert.ok(page.every((m) => Array.isArray(m.attachments)), 'every message says its files, [] when none');
    const first = Math.min(...page.map((m) => Number(m.id)));
    const after = (await h.http('GET', `/api/dm/conversations/${conv}/messages?after=${first - 1}`, { token: bob.token })).body.messages;
    assert.ok(after.some((m) => (m.attachments || []).some((a) => a.name === 'beach.jpg')));
    assert.ok(page.every((m) => (m.attachments || []).every((a) => a.url.startsWith('https://openvibe.media/a/'))), 'only Media\'s own addresses');
});

t('deleting a message deletes its files from Media, as their uploader, once', async () => {
    const pic = media.add({ id: att(), subject: ann.subject_id, kind: 'image', name: 'gone.jpg', size: 1, mime: 'image/jpeg', url: 'https://openvibe.media/a/g/gone.jpg' });
    const doc = media.add({ id: att(), subject: ann.subject_id, kind: 'file', name: 'gone.pdf', size: 1, mime: 'application/pdf', url: 'https://openvibe.media/a/g/gone.pdf' });
    const sentNow = await send(ann, { message: 'soon gone', attachments: [pic.id, doc.id] });
    assert.strictEqual(sentNow.status, 200, sentNow.text);
    const id = Number(sentNow.body.message.id);
    const del = (u) => h.http('DELETE', `/api/dm/conversations/${conv}/messages/${id}`, { token: u.token });
    assert.strictEqual((await del(bob)).status, 403, 'only the sender deletes it');
    assert.deepStrictEqual(media.deletes, [], 'a refused delete asks Media nothing');
    // Media failing on one file is logged; the message still goes and the other file is still asked for.
    media.refuseDelete(pic.id);
    const r = await del(ann);
    media.refuseDelete(null);
    assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(media.deletes, [{ id: pic.id, subject: ann.subject_id }, { id: doc.id, subject: ann.subject_id }]);
    assert.ok(media.files.has(pic.id) && !media.files.has(doc.id));
    assert.strictEqual((await h.db.get('SELECT COUNT(*) AS n FROM dm_message_attachments WHERE message_id = ?', [id])).n, 0);
    assert.strictEqual((await del(ann)).status, 403, 'it is gone');
    assert.strictEqual(media.deletes.length, 2, 'Media is asked once per file');
    const page = (await h.http('GET', `/api/dm/conversations/${conv}/messages?limit=50`, { token: bob.token })).body.messages;
    assert.ok(!page.some((m) => Number(m.id) === id));
    // The file Media failed on is still owed (never "done"), and is asked again until Media says it is gone.
    const owed = async () => (await h.db.all('SELECT attachment_id, owner_subject FROM media_attachment_deletes ORDER BY attachment_id'));
    assert.deepStrictEqual(await owed(), [{ attachment_id: pic.id, owner_subject: ann.subject_id }]);
    const retry = require('../server/media/attachment-deletes').retry;
    assert.strictEqual(await retry(), 0, 'not due yet');
    await h.db.run("UPDATE media_attachment_deletes SET next_at = now() - interval '1 second'");
    assert.strictEqual(await retry(), 1);
    assert.ok(!media.files.has(pic.id), 'the file is gone from Media now');
    assert.deepStrictEqual(await owed(), []);
});

t('two deletes of one message at once ask Media once', async () => {
    const pic = media.add({ id: att(), subject: ann.subject_id, kind: 'image', name: 'twice.jpg', size: 1, mime: 'image/jpeg', url: 'https://openvibe.media/a/t/twice.jpg' });
    const id = (await send(ann, { message: '', attachments: [pic.id] })).body.message.id;
    const before = media.deletes.length;
    const dm = require('../server/chat/dm');
    const answers = await Promise.all([dm.deleteMessage(id, ann.id), dm.deleteMessage(id, ann.id)]);
    assert.ok(answers.includes(true));
    assert.deepStrictEqual(media.deletes.slice(before).map((d) => d.id), [pic.id]);
});

t('a message with no files deletes without asking Media', async () => {
    const r = await send(ann, { message: 'just words' });
    const before = media.deletes.length;
    const del = await h.http('DELETE', `/api/dm/conversations/${conv}/messages/${r.body.message.id}`, { token: ann.token });
    assert.strictEqual(del.status, 200, del.text);
    assert.strictEqual(media.deletes.length, before);
});

t('openvibe.chat\'s DM page: its box takes files, and a message draws its picture', async () => {
    const html = await fetch(`${h.base}/messages/${conv}`, { headers: { cookie: `ov_token=${ann.token}` } }).then((r) => r.text());
    assert.match(html, /<form class="oc-compose"[^>]*data-ovc-media="1"/, 'the box sends files to Media as they are picked');
    assert.match(html, /class="oc-attach-item oc-attach-image" href="https:\/\/openvibe\.media\/a\/x\/beach\.jpg"/, 'the picture is drawn');
    assert.match(html, /<div class="ovfv-line" data-kind="archive">[\s\S]*?>site\.zip<\/a>/, 'a file is the network\'s file card');
});

t.run(async () => { if (h) await h.close(); });
