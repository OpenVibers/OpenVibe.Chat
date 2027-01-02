'use strict';
/**
 * One person, known everywhere, the part that acts (server/chat/linked-acts.js): once linked-people.js knows who wrote a
 * Twitch, Kick or YouTube line,
 *
 *   - it counts for them as a line typed here does: Live's chat bonus (award only: never the words or the channel, so
 *     no command, Element or AI viewer acts as them), once a line, and once for the same words said in two places
 *     within a minute
 *   - a person banned or timed out in that stream's room has the line held there: gone for viewers and Global, in red
 *     for the streamer, and it counts for nothing
 *   - the chat log keeps the line as it came and links the person only while Network shows the link: a switch-off
 *     takes the link away, after a restart too; export lists the linked lines and deletion takes the link away
 *   - lines already on Global when the page or its history loads show as the person; an old line never counts again
 */
const assert = require('assert');
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');

const t = suite('linked-acts');
const SECRET = 'a'.repeat(64);
const STD = `std_${ids.ulid()}`, SES = `ses_${ids.ulid()}`, DST = `dst_${ids.ulid()}`;
const SAM = `usr_${ids.ulid()}`, PAT = `usr_${ids.ulid()}`, KIM = `usr_${ids.ulid()}`;
let h, linked, db, room, owner, globalRoom, streamId, sam, pat, kim, n = 0, seq = 0;

function deliver(event) {
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
}
const envelope = (type, payload, subject, source = 'openre') => ({ event_id: ids.newId('event'), event_type: type, version: 1, source,
    actor: { type: 'service', id: source }, timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal', subject, payload });
const lineEvent = (text, writer, platform = 'twitch', id = `la-${++n}`) => envelope('openre.chat.message', { session_id: SES, stream_id: STD,
    destination_id: DST, platform, room: 'samroom', id, text, emotes: [], reply_to: null, born_at: new Date().toISOString(), echo: false,
    writer: { color: null, picture: null, owner: false, badges: [], ...writer } }, { type: 'chat_line', id: `${platform}:${id}` });
const say = (text, writer, platform) => deliver(lineEvent(text, writer, platform));
const changed = (platform, id) => {
    const hash = crypto.createHash('sha256').update(`${platform}:${id}`).digest('hex');
    return deliver(envelope('network.identity.linked_person.changed', { platform, account_hash: hash }, { type: 'linked_account', id: hash }, 'network'));
};
const idOf = async (text) => Number((await db.get('SELECT id FROM chat_messages WHERE message = ?', [text])).id);
const logOf = async (text) => Number((await db.get('SELECT id FROM relay_log WHERE message = ?', [text])).id);
const frameFor = (id) => (m) => m.type === 'line-person' && m.ids.includes(id);
const awards = (user) => h.live.effects.filter((e) => e.name === 'chat-message' && Number(e.body.user_id) === Number(user.id));
const settle = () => new Promise((r) => setTimeout(r, 250));   // the award is sent, not waited for
const personOf = (subject, username) => ({ subject, username, display_name: null, avatar_url: null, proof: 'account' });

t('boot: a live stream whose chat OpenRestream reads, linked people on', async () => {
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on', CHAT_LINKED_PEOPLE: 'on' } });
    linked = require('../server/chat/linked-people');
    db = require('../server/db/database');
    linked.tuning.waitMs = 60_000;   // the tests flush the batch themselves
    const streamer = h.addUser('lastreamer', { role: 'streamer', subject: `usr_${ids.ulid()}` });
    const viewer = h.addUser('laviewer');
    sam = h.addUser('sam', { subject: SAM });
    pat = h.addUser('pat', { subject: PAT });
    kim = h.addUser('kim', { subject: KIM });
    const channel = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channel, { managed: { id: 91, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    const s = await deliver(envelope('openre.session.started', { session_id: SES, stream_id: STD, owner: { type: 'user', id: 'usr_01J9ANN0000000000000000AAA' },
        external_refs: [{ service: 'live', type: 'managed_stream', id: '91', label: null }] }, { type: 'ingest_session', id: SES, revision: 1 }));
    assert.strictEqual(s.body.outcome, 'noted', s.text);
    room = await h.ws({ token: viewer.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    owner = await h.ws({ token: streamer.token, stream: streamId });
    owner.sendJson({ type: 'join', streamId, token: streamer.token });
    await owner.next((m) => m.type === 'auth');
    globalRoom = await h.ws();
    globalRoom.sendJson({ type: 'join' });
    await globalRoom.next((m) => m.type === 'auth');
    h.netLinked.people.set('twitch:501', personOf(SAM, 'sam'));
    h.netLinked.people.set('youtube:UC501', personOf(SAM, 'sam'));
});

t('a line counts for them as a line typed here: once, and once for the same words from two places within a minute', async () => {
    const first = lineEvent('hello all', { id: '501', login: 'sam_tv', name: 'sam_tv' });
    assert.strictEqual((await deliver(first)).body.outcome, 'shown');
    await linked._flushNow();
    await room.next(frameFor(await idOf('hello all')));
    await settle();
    const got = awards(sam);
    assert.strictEqual(got.length, 1, 'counted');
    // The award alone: without the words and the channel, Live runs no Element, AI viewer or PowerChat as them.
    assert.deepStrictEqual(got[0].body, { award: true, ai: false, powerchat: false, stream_id: streamId, user_id: sam.id });
    // The same line delivered again counts no more.
    await deliver({ ...first, event_id: ids.newId('event') });
    await settle();
    assert.strictEqual(awards(sam).length, 1, 'a line counts once');
    // The same words on YouTube a moment later: one person, one line said twice.
    assert.strictEqual((await say('Hello   ALL', { id: 'UC501', login: 'sam', name: 'Sam' }, 'youtube')).body.outcome, 'shown');
    await linked._flushNow();
    await room.next(frameFor(await idOf('Hello   ALL')));
    await settle();
    assert.strictEqual(awards(sam).length, 1, 'the same words from two places within a minute count once');
    // Other words count again; how much they earn is Live's limit (once a minute), as for a line typed here.
    await say('something else', { id: '501', login: 'sam_tv', name: 'sam_tv' });
    await room.next(frameFor(await idOf('something else')));
    await settle();
    assert.strictEqual(awards(sam).length, 2);
});

t('a person timed out in the stream\'s room has their Twitch line held there, and it counts for nothing', async () => {
    h.netLinked.people.set('twitch:601', personOf(PAT, 'pat'));
    h.live.addBan({ stream_id: streamId, user_id: pat.id, expires_at: new Date(Date.now() + 600_000).toISOString() });
    await require('../server/live-context').invalidateBans();
    assert.strictEqual((await say('pat from twitch', { id: '601', login: 'pat_tv', name: 'pat_tv' })).body.outcome, 'shown');
    const id = await idOf('pat from twitch');
    await room.next((m) => m.type === 'chat' && m.id === id);   // it came as today, before Network said who wrote it
    await linked._flushNow();
    assert.deepStrictEqual((await room.next((m) => m.type === 'delete-messages' && m.ids.includes(id))).ids, [id], 'gone for viewers');
    assert.deepStrictEqual((await globalRoom.next((m) => m.type === 'delete-messages' && m.ids.includes(id))).ids, [id], 'gone on Global');
    const red = await owner.next((m) => m.type === 'chat_held' && m.ids.includes(id));
    assert.strictEqual(red.why, 'banned', 'in red for the streamer');
    const row = await db.get('SELECT held, is_deleted, user_id, source_platform FROM chat_messages WHERE id = ?', [id]);
    assert.deepStrictEqual({ held: row.held, is_deleted: Number(row.is_deleted), user_id: row.user_id ?? null, source_platform: row.source_platform },
        { held: 'banned', is_deleted: 1, user_id: null, source_platform: 'twitch' });
    assert.ok(await room.none(frameFor(id), 200), 'not drawn as them either');
    await settle();
    assert.strictEqual(awards(pat).length, 0, 'a held line counts for nothing');
    // Their ban is theirs: somebody else's line from the same place is not held.
    await say('sam still here', { id: '501', login: 'sam_tv', name: 'sam_tv' });
    await room.next(frameFor(await idOf('sam still here')));
});

t('once Network said who they are, their next line is held before it goes out: no viewer and no Global ever has it', async () => {
    assert.strictEqual((await say('pat once more', { id: '601', login: 'pat_tv', name: 'pat_tv' })).body.outcome, 'held');
    const id = await idOf('pat once more');
    const red = await owner.next((m) => m.type === 'chat' && m.id === id);
    assert.strictEqual(red.held && red.held.why, 'banned', 'in red for the streamer, as it comes');
    const row = await db.get('SELECT held, is_deleted, user_id FROM chat_messages WHERE id = ?', [id]);
    assert.deepStrictEqual({ held: row.held, is_deleted: Number(row.is_deleted), user_id: row.user_id ?? null }, { held: 'banned', is_deleted: 1, user_id: null });
    // Somebody's line after it: each socket has everything that was sent to it before.
    await say('sam after pat', { id: '501', login: 'sam_tv', name: 'sam_tv' });
    const after = await idOf('sam after pat');
    await room.next((m) => m.type === 'chat' && m.id === after);
    await globalRoom.next((m) => m.type === 'chat' && m.id === after);
    for (const [ws, where] of [[room, 'a viewer'], [globalRoom, 'Global']]) {
        assert.ok(!ws.all.some((m) => m.type === 'chat' && m.id === id), `never sent to ${where}`);
        assert.ok(!ws.all.some((m) => m.type === 'delete-messages' && m.ids.includes(id)), `nothing to take back from ${where}`);
    }
    assert.ok(!owner.all.some((m) => m.type === 'chat_held' && m.ids.includes(id)), 'held once, not taken off again');
    // A page that loads the room's history later does not have it either.
    const hist = await h.http('GET', `/api/chat/${streamId}/history?limit=50`);
    assert.strictEqual(hist.status, 200, hist.text);
    const got = (hist.body.messages || []).map((m) => Number(m.id));
    assert.ok(got.includes(after) && !got.includes(id), 'not in the room\'s history');
    // They switch the link off: the answer Chat had is dropped at the event, so their ban here says nothing of the line.
    h.netLinked.people.delete('twitch:601');
    assert.strictEqual((await changed('twitch', '601')).body.outcome, 'forgotten');
    await linked._flushNow();
    assert.strictEqual((await say('pat unlinked', { id: '601', login: 'pat_tv', name: 'pat_tv' })).body.outcome, 'shown');
    const unlinked = await idOf('pat unlinked');
    await room.next((m) => m.type === 'chat' && m.id === unlinked);
    await linked._flushNow();
    assert.strictEqual((await db.get('SELECT held FROM chat_messages WHERE id = ?', [unlinked])).held ?? null, null, 'the platform\'s line, not held');
    // Linked again, and the timeout is over: the answer in hand holds nothing any more.
    h.netLinked.people.set('twitch:601', personOf(PAT, 'pat'));
    assert.strictEqual((await changed('twitch', '601')).body.outcome, 'forgotten');
    h.live.clearBans();
    await require('../server/live-context').invalidateBans();
    await say('pat is back', { id: '601', login: 'pat_tv', name: 'pat_tv' });
    await linked._flushNow();
    await room.next(frameFor(await idOf('pat is back')));
    assert.strictEqual((await say('pat says hi', { id: '601', login: 'pat_tv', name: 'pat_tv' })).body.outcome, 'shown');
    const hi = await idOf('pat says hi');
    await room.next((m) => m.type === 'chat' && m.id === hi);
    await room.next(frameFor(hi));
});

t('the log keeps the line as it came and links the person while the link is shown; a switch-off takes it away, after a restart too', async () => {
    const log = await logOf('hello all'), yt = await logOf('Hello   ALL');
    const kept = await db.get('SELECT platform, username, message FROM relay_log WHERE id = ?', [log]);
    assert.deepStrictEqual({ ...kept }, { platform: 'twitch', username: 'sam_tv', message: 'hello all' }, 'the line as it came');
    const link = await db.get('SELECT platform, account_id, subject_id, username FROM relay_log_people WHERE log_id = ?', [log]);
    assert.deepStrictEqual({ ...link }, { platform: 'twitch', account_id: '501', subject_id: SAM, username: 'sam' });
    let page = await h.http('GET', `/logs/m/l${log}`);
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes(`href="/logs/u/${SAM}"`) && page.text.includes('>@sam</a>'), 'the page names the person');
    // Chat restarted (it keeps nothing in memory), then they switch it off: the event still finds the log's link.
    linked._reset();
    h.netLinked.people.delete('twitch:501');
    const r = await changed('twitch', '501');
    assert.strictEqual(r.body.outcome, 'forgotten', r.text);
    await linked._flushNow();
    assert.strictEqual(await db.get('SELECT 1 AS x FROM relay_log_people WHERE platform = ? AND account_id = ?', ['twitch', '501']), undefined, 'the link is gone');
    page = await h.http('GET', `/logs/m/l${log}`);
    assert.ok(!page.text.includes('>@sam</a>') && page.text.includes('sam_tv'), 'the old page follows: the platform\'s name only');
    assert.ok(await db.get('SELECT 1 AS x FROM relay_log WHERE id = ?', [log]), 'the line stays in the log');
    assert.ok(await db.get('SELECT 1 AS x FROM relay_log_people WHERE log_id = ?', [yt]), 'their YouTube link is its own');
    // Network away: an event changes nothing in the log.
    h.netLinked.down = true;
    try {
        assert.strictEqual((await changed('youtube', 'UC501')).body.outcome, 'forgotten');
        await linked._flushNow();
        assert.ok(await db.get('SELECT 1 AS x FROM relay_log_people WHERE log_id = ?', [yt]), 'kept while Network cannot say');
    } finally { h.netLinked.down = false; linked._reset(); }
});

t('lines already on Global when the page or its history loads show as the person; an old line never counts again', async () => {
    h.netLinked.people.set('twitch:701', { ...personOf(KIM, 'kim'), display_name: 'Kim K' });
    await say('kim was here', { id: '701', login: 'kim_tv', name: 'kim_tv' });
    const id = await idOf('kim was here');
    await linked._flushNow();
    await globalRoom.next(frameFor(id));
    await settle();
    const counted = awards(kim).length;
    assert.strictEqual(counted, 1);
    const hist = await h.http('GET', '/api/chat/global/history?limit=50');
    const row = hist.body.messages.find((m) => Number(m.id) === id);
    assert.ok(row, 'the line is in Global\'s history');
    assert.deepStrictEqual(row.line_person, { person: { subject: KIM, username: 'kim', display_name: 'Kim K', avatar_url: null }, as: { platform: 'twitch', name: 'kim_tv' } });
    assert.strictEqual(row.user_id ?? null, null, 'the line stays the platform\'s');
    const page = await h.http('GET', '/');
    const li = new RegExp(`<li class="oc-msg[^>]*data-id="${id}"[^>]*>`).exec(page.text);
    assert.ok(li && /data-line-person="[^"]*usr_/.test(li[0]), 'the page\'s own row carries the person');
    // Not known (Chat restarted): the history answers at once, the person follows as a frame, and nothing counts again.
    linked._reset();
    const calls = h.netLinked.calls.length;
    const again = await h.http('GET', '/api/chat/global/history?limit=50');
    assert.strictEqual(again.body.messages.find((m) => Number(m.id) === id).line_person, undefined, 'never waited for');
    await linked._flushNow();
    await globalRoom.next(frameFor(id));
    // The page's lines of every writer go together: one request for each platform, never one a line.
    const asked = h.netLinked.calls.slice(calls);
    assert.deepStrictEqual(asked.map((c) => c.platform).sort(), ['twitch', 'youtube'], JSON.stringify(asked));
    assert.ok(asked.find((c) => c.platform === 'twitch').accounts.some((a) => a.id === '701'));
    await settle();
    assert.strictEqual(awards(kim).length, counted, 'an old line counts no more');
});

t('export lists the log\'s linked lines; deletion takes the link away and leaves the line the platform\'s', async () => {
    const d = db.getDb();
    const part = await require('../server/chat/account-data').exportPart(d, SAM);
    const file = part.files.find((f) => f.name === 'linked_log_lines.json');
    assert.ok(file, 'exported');
    assert.deepStrictEqual(file.content.map((r) => [r.platform, r.account_id, r.message]), [['youtube', 'UC501', 'Hello   ALL']]);
    const yt = await logOf('Hello   ALL');
    await require('../server/chat/account-data').erase(d, [SAM]);
    assert.strictEqual(await db.get('SELECT 1 AS x FROM relay_log_people WHERE subject_id = ?', [SAM]), undefined, 'the link is erased');
    assert.ok(await db.get('SELECT 1 AS x FROM relay_log WHERE id = ?', [yt]), 'the line stays the platform\'s');
});

t.run(async () => { if (h && h.close) await h.close(); });
