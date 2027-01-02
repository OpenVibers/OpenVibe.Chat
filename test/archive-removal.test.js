'use strict';
/**
 * Public archive removal requests (plan-public-chat-1218 piece 6): a guest or relayed viewer can ask for a public
 * archived message to come down, a moderator reviews the internal queue, approving hides the message from archive
 * pages, search and permalinks at once, and declining leaves it public.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-removal');
const SITE = 'https://openvibe.chat';
let h;
const req = async (method, path, { token = null, form = null, json = null, headers = {} } = {}) => {
    const hdr = { ...headers };
    if (token) hdr.authorization = `Bearer ${token}`;
    let body;
    if (form) { hdr['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(form).toString(); }
    if (json) { hdr['content-type'] = 'application/json'; body = JSON.stringify(json); }
    const r = await fetch(`${h.base}${path}`, { method, headers: hdr, body, redirect: 'manual' });
    const text = await r.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch { /* html */ }
    return { status: r.status, loc: r.headers.get('location') || '', text, json: parsed };
};
const staff = (cap) => h.serviceToken([cap]);
const decide = (key, id, decision, extra = {}) => req('POST', '/internal/chat/moderation', {
    token: staff('chat.moderation.write'),
    json: { key, action: 'archive-removal-decide', id, decision, decided_by: 'mod1', ...extra },
});

t('boot', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    const SA = 'usr_' + 'A'.repeat(26);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9101, ?, ?, ?)', ['removaluser', 'Removal User', SA]);
    const cm = (row) => db.run(`INSERT INTO chat_messages (id, stream_id, user_id, anon_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, auto_delete_at, timestamp, channel_user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, row);
    await cm([9001, null, 9101, null, 'removaluser', 'removal orchid chat', 'chat', 1, 0, 0, null, SA, null, '2026-10-26T10:00:00.000Z', null]);
    await cm([9002, null, 9101, null, 'removaluser', 'removal deleted chat', 'chat', 1, 1, 0, null, SA, null, '2026-10-26T10:01:00.000Z', null]);
    await cm([9003, null, 9101, null, 'removaluser', 'removal approve chat', 'chat', 1, 0, 0, null, SA, null, '2026-10-26T10:02:00.000Z', null]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id) VALUES (9201, 'removal-room', 'removal-room', 'community', 'public', 9101, NULL), (9202, 'removal-private', 'removal-private', 'community', 'private', 9101, NULL)");
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (9001, 9201, 9101, ?, ?, ?, 0), (9002, 9202, 9101, ?, ?, ?, 0)',
        [SA, 'removal orchid room', '2026-10-26T10:03:00.000Z', SA, 'removal private room', '2026-10-26T10:04:00.000Z']);
    await db.logRelayMessage({ platform: 'kick', channel: '9747', channelName: 'Desktop', username: '[Kick] RemovalFan', message: 'removal orchid relay', sentAt: '2026-10-26T10:05:00Z' });
    globalThis.__relayLogId = Number((await db.get("SELECT id FROM relay_log WHERE message = 'removal orchid relay'")).id);
    await db.logRelayMessage({ platform: 'kick', channel: '9747', channelName: 'Desktop', username: '[Kick] RemovalFan', message: 'a public relay neighbour', sentAt: '2026-10-25T10:05:00Z' });
    globalThis.__relayNeighbourId = Number((await db.get("SELECT id FROM relay_log WHERE message = 'a public relay neighbour'")).id);
});

t('every archived message carries the removal link and the permalink has the form', async () => {
    const r = await req('GET', '/logs/m/c9001');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('Request removal'), 'the message carries the request removal link');
    assert.ok(r.text.includes('/logs/m/c9001/request-removal'), 'the permalink form posts to the removal route');
    assert.ok(r.text.includes('name="reason"') && r.text.includes('value="private"'), 'the form offers the reasons');
    assert.ok(r.text.includes('name="note"') && r.text.includes('maxlength="500"'), 'an optional note is bounded');
    assert.ok(r.text.includes('class="ov-logs-remove-link"'), 'message lists carry the link too');
});

t('a valid request is stored once and the permalink confirms it', async () => {
    const r = await req('POST', '/logs/m/c9001/request-removal', { form: { reason: 'private', note: 'my address' } });
    assert.strictEqual(r.status, 303);
    assert.strictEqual(r.loc, '/logs/m/c9001?removal=requested#request-removal');
    const db = require('../server/db/database');
    const rows = await db.all("SELECT id, ref, source, reason, note, status FROM archive_removal_requests WHERE ref = 'c9001'");
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual([rows[0].source, rows[0].reason, rows[0].note, rows[0].status], ['chat', 'private', 'my address', 'open']);
    const again = await req('POST', '/logs/m/c0009001/request-removal', { form: { reason: 'about_me', note: 'updated note' } });
    assert.strictEqual(again.status, 303);
    assert.strictEqual(again.loc, '/logs/m/c9001?removal=requested#request-removal', 'the canonical ref is used in the redirect');
    const after = await db.all("SELECT id, ref, reason, note, status FROM archive_removal_requests WHERE ref = 'c9001'");
    assert.strictEqual(after.length, 1, 'a second open request keeps the same row');
    assert.deepStrictEqual([after[0].ref, after[0].reason, after[0].note, after[0].status], ['c9001', 'private', 'my address', 'open'],
        'the first reporter evidence is preserved, including across a non-canonical ref spelling');
    assert.strictEqual(Number((await db.get("SELECT COUNT(*) AS n FROM archive_removal_requests WHERE ref = 'c0009001'")).n), 0);
    const { canonicalRef } = require('../server/archive/removal');
    assert.deepStrictEqual(['c0009001', 'C9001', 'l0007', 'r0001'].map((value) => canonicalRef(value).ref), ['c9001', 'c9001', 'l7', 'r1']);
    for (const bad of ['z1', 'c0', 'c', '', null]) assert.strictEqual(canonicalRef(bad), null, `${bad} is not a canonical message ref`);
    const notice = await req('GET', '/logs/m/c9001?removal=requested');
    assert.ok(notice.text.includes('Removal request received. A moderator will review it.'));
    assert.ok(notice.text.indexOf('Removal request received.') > notice.text.indexOf('id="request-removal"'),
        'the answer shows in the removal section the redirect lands on, not off screen at the top');
    // Only the three answers draw a note: a name every object has is not one of them.
    for (const odd of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
        const page = await req('GET', `/logs/m/c9001?removal=${odd}`);
        assert.strictEqual(page.status, 200);
        assert.ok(!page.text.includes('<p class="ov-logs-note"'), `?removal=${odd} draws no note`);
    }
});

t('invalid, deleted and private targets are refused without creating a request', async () => {
    const db = require('../server/db/database');
    const before = Number((await db.get('SELECT COUNT(*) AS n FROM archive_removal_requests')).n);
    const badReason = await req('POST', '/logs/m/c9003/request-removal', { form: { reason: 'nope' } });
    assert.strictEqual(badReason.status, 303);
    assert.ok(badReason.loc.includes('removal=error'));
    const longNote = await req('POST', '/logs/m/c9003/request-removal', { form: { reason: 'mine', note: 'x'.repeat(501) } });
    assert.strictEqual(longNote.status, 303);
    assert.ok(longNote.loc.includes('removal=error'));
    assert.strictEqual((await req('POST', '/logs/m/c9002/request-removal', { form: { reason: 'mine' } })).status, 404, 'a deleted message has no form target');
    assert.strictEqual((await req('POST', '/logs/m/r9002/request-removal', { form: { reason: 'private' } })).status, 404, 'a private room message cannot be requested');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM archive_removal_requests')).n), before, 'no request was stored');
});

t('the internal moderation queue needs the queue capability and lists notes', async () => {
    assert.notStrictEqual((await req('GET', '/internal/chat/moderation/archive-removal-requests')).status, 200, 'no token is refused');
    assert.notStrictEqual((await req('GET', '/internal/chat/moderation/archive-removal-requests', { token: staff('chat.moderation.write') })).status, 200, 'another capability is refused');
    const r = await req('GET', '/internal/chat/moderation/archive-removal-requests', { token: staff('chat.moderation.queue.read') });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true);
    const item = r.json.requests.find((x) => x.ref === 'c9001');
    assert.ok(item && item.status === 'open' && item.reason === 'private' && item.note === 'my address' && item.source === 'chat');
    const bad = await req('GET', '/internal/chat/moderation/archive-removal-requests?status=nope', { token: staff('chat.moderation.queue.read') });
    assert.strictEqual(bad.status, 400);
    const db = require('../server/db/database');
    await db.run("INSERT INTO archive_removal_requests (ref, source, reason, note) VALUES ('l9002', 'relay', 'mine', 'second open')");
    const page1 = await req('GET', '/internal/chat/moderation/archive-removal-requests?limit=1', { token: staff('chat.moderation.queue.read') });
    assert.strictEqual(page1.status, 200);
    assert.strictEqual(page1.json.requests.length, 1);
    assert.ok(page1.json.next_cursor, 'the oldest page advertises the next cursor');
    const page2 = await req('GET', `/internal/chat/moderation/archive-removal-requests?limit=1&cursor=${page1.json.next_cursor}`, { token: staff('chat.moderation.queue.read') });
    assert.strictEqual(page2.status, 200);
    assert.ok(Number(page2.json.requests[0].id) > Number(page1.json.requests[0].id), 'the cursor reaches later requests');
    assert.strictEqual((await req('GET', '/internal/chat/moderation/archive-removal-requests?cursor=bad', { token: staff('chat.moderation.queue.read') })).status, 400);
});

t('declining keeps the message public and closes the request', async () => {
    const db = require('../server/db/database');
    const id = Number((await db.get("SELECT id FROM archive_removal_requests WHERE ref = 'c9001'")).id);
    const r = await decide('decline-1', id, 'decline', { note: 'not private' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.json.ok, true);
    const archive = require('../server/archive/archive').createChatArchive(db);
    assert.ok(await archive.message('c9001'), 'declined request leaves the message public');
    const row = await db.get('SELECT status, decided_by, decision_note, reason, note FROM archive_removal_requests WHERE id = ?', [id]);
    assert.deepStrictEqual([row.status, row.decided_by, row.decision_note, row.reason, row.note], ['declined', 'mod1', 'not private', 'private', 'my address']);
    // Even after a moderator's decision, a later submission cannot replace the evidence or open another request for
    // the same canonical message (declined leaves the message public, so the form is still reachable).
    const resubmit = await require('../server/archive/removal').createRemovalRequests({ database: db })
        .request({ ref: 'c0009001', reason: 'illegal', note: 'later note' });
    assert.deepStrictEqual([resubmit.ok, resubmit.duplicate, resubmit.id, resubmit.ref, resubmit.status],
        [true, true, id, 'c9001', 'declined'], 'a later request dedupes to the decided canonical ref');
    const rowsAfter = await db.all("SELECT id, status, reason, note FROM archive_removal_requests WHERE ref = 'c9001'");
    assert.strictEqual(rowsAfter.length, 1, 'no second request is inserted after a decision');
    assert.deepStrictEqual([Number(rowsAfter[0].id), rowsAfter[0].status, rowsAfter[0].reason, rowsAfter[0].note],
        [id, 'declined', 'private', 'my address'], 'the decided row and its evidence stay unchanged');
    assert.strictEqual(Number((await db.get("SELECT COUNT(*) AS n FROM archive_removal_requests WHERE ref = 'c9001' AND status = 'open'")).n), 0,
        'a declined message does not re-enter the open queue');
    const again = await decide('decline-1-again', id, 'remove');
    assert.strictEqual(again.status, 409, 'a decided request cannot change');
    // The form is still on the page: a person sending it again is told it was already reviewed, not that it is queued.
    const viaForm = await req('POST', '/logs/m/c9001/request-removal', { form: { reason: 'about_me', note: 'please' }, headers: { 'x-forwarded-for': '192.0.2.41' } });
    assert.strictEqual(viaForm.status, 303);
    assert.strictEqual(viaForm.loc, '/logs/m/c9001?removal=reviewed#request-removal', 'a repeat after a decline is not answered as queued');
    const page = await req('GET', viaForm.loc.split('#')[0]);
    assert.ok(!page.text.includes('A moderator will review it'), 'no false promise of a review');
    assert.ok(page.text.indexOf('A moderator already reviewed this message and kept it up.') > page.text.indexOf('id="request-removal"'),
        'the reviewed answer shows in the removal section');
});

t('approving hides chat, room and relay messages from archive pages and search', async () => {
    const db = require('../server/db/database');
    const archive = require('../server/archive/archive').createChatArchive(db);
    assert.strictEqual((await req('POST', '/logs/m/c9003/request-removal', { form: { reason: 'mine' } })).status, 303);
    assert.strictEqual((await req('POST', '/logs/m/r9001/request-removal', { form: { reason: 'private' } })).status, 303);
    const relayRef = `l${globalThis.__relayLogId}`;
    assert.strictEqual((await req('POST', `/logs/m/${relayRef}/request-removal`, { form: { reason: 'about_me' } })).status, 303);
    for (const [key, ref] of [['remove-chat-1', 'c9003'], ['remove-room-1', 'r9001'], ['remove-relay-1', relayRef]]) {
        const id = Number((await db.get('SELECT id FROM archive_removal_requests WHERE ref = ? AND status = \'open\'', [ref])).id);
        const r = await decide(key, id, 'remove', { note: 'approved' });
        assert.strictEqual(r.status, 200, `${ref}: ${r.text}`);
        assert.strictEqual(r.json.ok, true);
        assert.strictEqual(r.json.request.status, 'removed');
        assert.strictEqual(r.json.rows, undefined, 'archive-only approval sends no native delete broadcast rows');
    }
    assert.strictEqual(await archive.message('c9003'), null, 'approved chat removal hides the message');
    assert.strictEqual(await archive.message('r9001'), null, 'approved room removal hides the message');
    assert.strictEqual(await archive.message(relayRef), null, 'approved relay removal hides the message');
    // Archive-only suppression: native is_deleted and native history stay untouched.
    assert.strictEqual(Number((await db.get('SELECT is_deleted FROM chat_messages WHERE id = 9003')).is_deleted), 0);
    assert.strictEqual(Number((await db.get('SELECT is_deleted FROM room_messages WHERE id = 9001')).is_deleted), 0);
    assert.ok((await db.get('SELECT archive_removed_at FROM chat_messages WHERE id = 9003')).archive_removed_at);
    assert.ok((await db.get('SELECT archive_removed_at FROM room_messages WHERE id = 9001')).archive_removed_at);
    assert.ok((await db.get('SELECT archive_removed_at FROM relay_log WHERE id = ?', [globalThis.__relayLogId])).archive_removed_at);
    const historyStore = require('../server/chat/history-store');
    historyStore.invalidate('global');
    const nativeHistory = await historyStore.page('global', { limit: 200 });
    assert.ok(nativeHistory.messages.some((row) => Number(row.id) === 9001), 'the declined message stays in native global history');
    assert.ok(nativeHistory.messages.some((row) => Number(row.id) === 9003), 'archive-approved chat removal keeps native global history');
    assert.strictEqual(Number((await db.get('SELECT COUNT(*) AS n FROM room_messages WHERE id = 9001 AND is_deleted = 0')).n), 1,
        'archive-approved room removal keeps native room history');
    // Every archive surface uses archive_removed_at: list, search, permalink, neighbours and identity counts.
    const listedRefs = (await archive.messages({ limit: 200 })).messages.map((m) => m.ref);
    assert.ok(listedRefs.includes('c9001') && !listedRefs.includes('c9003') && !listedRefs.includes('r9001') && !listedRefs.includes(relayRef),
        'archive list shows the declined message and hides all three removed messages');
    assert.deepStrictEqual((await archive.search({ q: 'orchid' })).messages.map((m) => m.ref), ['c9001'], 'removed messages leave search, declined stays');
    const neighbouring = await archive.message('c9001', { context: 10 });
    assert.ok(![...neighbouring.before, ...neighbouring.after].some((m) => m.ref === 'c9003'), 'permalink neighbours exclude the archive-removed message');
    const identity = await archive.person('removaluser');
    assert.deepStrictEqual([identity.counts.chat, identity.counts.rooms, identity.platform], [1, 0, null], 'identity counts exclude archive-removed chat and room messages');
    const api = '/api/v1/archive';
    for (const ref of ['c9003', 'r9001', relayRef]) {
        const result = await req('GET', `${api}/messages/${ref}`);
        assert.strictEqual(result.status, 404, `archive API permalink hides ${ref}`);
    }
    const apiList = (await req('GET', `${api}/messages?scope=relay&platform=kick&relayChannel=9747`)).json;
    const neighbourRef = `l${globalThis.__relayNeighbourId}`;
    assert.deepStrictEqual(apiList.messages.map(m => m.ref), [neighbourRef], 'relay list hides the approved removal');
    const apiSearch = (await req('GET', `${api}/search?q=orchid`)).json;
    assert.deepStrictEqual(apiSearch.messages.map(m => m.ref), ['c9001'], 'API search hides all three approved removals');
    const apiContext = (await req('GET', `${api}/messages/${neighbourRef}?context=5`)).json;
    assert.deepStrictEqual([apiContext.before, apiContext.after], [[], []], 'relay context hides its archive-removed neighbour');
    const apiPerson = (await req('GET', `${api}/people/RemovalFan?platform=kick`)).json;
    assert.deepStrictEqual(apiPerson.person.counts, { chat: 0, rooms: 0, relay: 1, total: 1 }, 'API counts only surviving relay evidence');
    assert.deepStrictEqual(apiPerson.messages.map(m => m.ref), [neighbourRef]);
    assert.deepStrictEqual((await archive.relayDays({ since: '2026-10-24' })).kick, ['2026-10-25'], 'relay archive days omit days with only removed entries');
    assert.strictEqual((await req('GET', '/logs/m/c9003')).status, 404, 'removed message permalink 404s');
    assert.strictEqual((await req('POST', '/logs/m/c9003/request-removal', { form: { reason: 'mine' } })).status, 404, 'removed message cannot be requested again');
    // The separate moderator delete action still removes native history and emits its native delete rows.
    const moderatorDelete = await req('POST', '/internal/chat/moderation', { token: staff('chat.moderation.write'),
        json: { key: 'mod-delete-9003', action: 'delete-message', id: 9003, deleted_by: 'mod1' } });
    assert.strictEqual(moderatorDelete.status, 200, moderatorDelete.text);
    assert.strictEqual(moderatorDelete.json.ok, true);
    assert.strictEqual(Number((await db.get('SELECT is_deleted FROM chat_messages WHERE id = 9003')).is_deleted), 1);
    historyStore.invalidate('global');
    assert.ok(!(await historyStore.page('global', { limit: 200 })).messages.some((row) => Number(row.id) === 9003),
        'the separate moderator delete still removes native chat history');
    const queue = await req('GET', '/internal/chat/moderation/archive-removal-requests?status=declined', { token: staff('chat.moderation.queue.read') });
    assert.ok(queue.json.requests.some((x) => x.ref === 'c9001' && x.status === 'declined'));
    const bad = await req('POST', '/internal/chat/moderation', { token: staff('chat.moderation.write'), json: { key: 'bad-decide-1', action: 'archive-removal-decide', id: 1, decision: 'maybe' } });
    assert.strictEqual(bad.status, 400, 'an invalid decision is refused');
});

t.run(async () => { if (h && h.close) await h.close(); });
