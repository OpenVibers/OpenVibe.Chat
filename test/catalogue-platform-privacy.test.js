'use strict';
/**
 * A line of a platform only OpenRestream's catalogue knows (openvibe-sdk/platforms 'vaughn-live', kept as 'vaughnlive':
 * no dash, server/chat/platforms.js fromCatalogue) is covered by every way out of the public log, as a Twitch line is:
 *
 *   - the log switched off for a name: its log row and its chat copy leave every public read, a Twitch name alike stays
 *   - a channel out: the outside channel (archive_room_offs by its platform and room) takes its log row and its chat copy
 *     with it; the streamer's own OpenVibe.Live channel out takes the chat copy said in it
 *   - account export: the streamer's part holds her own lines, never a Vaughn Live writer's line in her stream
 *   - account deletion: her own lines go and are taken back from every platform One chat everywhere put them on; the
 *     Vaughn Live writer's line is not hers and stays in the log
 *
 * No code proves a name or a channel there yet (only Kick and Twitch, the list's `code`): the rows a proof writes are
 * written here as it would, so the rules that read them are what is tested.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('catalogue-platform-privacy');
const SITE = 'https://openvibe.chat';
const PF = 'vaughnlive', ROOM = 'patroom';
let h, owner, chA, streamA, n = 0;

const stamp = (ms = Date.now()) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const status = async (ref) => (await fetch(`${h.base}/api/v1/archive/messages/${ref}`, { headers: { accept: 'application/json' } })).status;
const shown = async (refs) => Promise.all(refs.map(status));
/** One line from an outside platform, as Chat keeps it: the log row where it was said, and its chat copy in the stream. */
async function said(platform, name, words) {
    const text = `${words} ${++n}`;
    const r = await h.http('POST', '/internal/chat/moderation', { token: h.serviceToken(['chat.moderation.write']),
        body: { key: `log:${platform}:${n}`, action: 'relay-log', platform, channel: ROOM, channel_name: 'Pat Room', username: name, message: text, sent_at: iso() } });
    assert.strictEqual(r.status, 200, r.text);
    const log = await h.db.get('SELECT id FROM relay_log WHERE message = ?', [text]);
    // A platform Chat lists wears "[Label] " in front of the name; one only the catalogue knows, the name alone (openre-lines.js).
    const shownName = platform === 'twitch' ? `[Twitch] ${name}` : name;
    const copy = await h.db.get(`INSERT INTO chat_messages (stream_id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, timestamp, channel_user_id)
        VALUES (?, NULL, ?, ?, 'chat', 0, 0, 0, ?, ?, ?) RETURNING id`, [streamA, shownName, text, platform, stamp(), owner.id]);
    return [`l${log.id}`, `c${copy.id}`];
}
// Switched back on, as if it were off for ten seconds half a minute ago: no line of the next test was said while off.
const backOn = (table) => h.db.run(`UPDATE ${table} SET off_at = ?, on_at = ? WHERE platform = ? AND on_at IS NULL`, [iso(Date.now() - 40e3), iso(Date.now() - 30e3), PF]);

t('boot: a public stream where a Vaughn Live and a Twitch writer talk', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    owner = h.addUser('patowner', { subject: `usr_${'P'.repeat(26)}` });
    chA = h.addChannel(owner.id);
    streamA = h.addStream(owner.id, chA);
    h.live.streams.get(streamA).archive_public = 1;
    await h.ctx.sync();
    assert.strictEqual(require('../server/chat/platforms').fromCatalogue('vaughn-live'), PF, 'the id its lines are kept by');
    const refs = [...await said(PF, 'PatV', 'heron'), ...await said('twitch', 'PatV', 'heron')];
    assert.deepStrictEqual(await shown(refs), [200, 200, 200, 200], 'both are in the public log');
});

t('the log switched off for a Vaughn Live name: its log row and its chat copy leave, the Twitch name stays', async () => {
    const claim = await h.db.get(`INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, created_at, expires_at, verified_at)
        VALUES (?, 'patv', ?, 'hash', ?, ?, ?) RETURNING id`, [PF, `usr_${'Q'.repeat(26)}`, iso(), iso(), iso()]);
    await h.db.run('INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at) VALUES (?, ?, ?, ?)', [claim.id, PF, 'patv', iso(Math.floor(Date.now() / 1000) * 1000)]);
    const off = await said(PF, 'PatV', 'egret off');
    const twitch = await said('twitch', 'PatV', 'egret off');
    assert.deepStrictEqual(await shown(off), [404, 404], 'said while off: out of the log and out of the chat copies');
    assert.deepStrictEqual(await shown(twitch), [200, 200], 'the same name on Twitch is somebody else');
    const found = await (await fetch(`${h.base}/api/v1/archive/search?q=egret`)).json();
    const where = found.messages.map((m) => m.author.platform);
    assert.ok(where.length && where.every((p) => p === 'twitch'), `nor found by a search: ${where}`);
    await backOn('archive_name_offs');
});

t('a channel out: the Vaughn Live room takes its lines with it, and so does the streamer\'s own OpenVibe.Live channel', async () => {
    const before = await said(PF, 'Robin', 'plover');
    const other = await said('twitch', 'Robin', 'plover');
    const room = await h.db.get(`INSERT INTO relay_room_claims (subject_id, platform, name_key, code_hash, created_at, expires_at, channel, proven_at)
        VALUES (?, ?, 'patroom', 'hash', ?, ?, ?, ?) RETURNING id`, [`usr_${'R'.repeat(26)}`, PF, iso(), iso(), ROOM, iso()]);
    await h.db.run('INSERT INTO archive_room_offs (claim_id, platform, channel, off_at) VALUES (?, ?, ?, ?)', [room.id, PF, ROOM, iso(Math.floor(Date.now() / 1000) * 1000)]);
    assert.deepStrictEqual(await shown(before), [404, 404], 'the room\'s line, old as well, and its chat copy');
    assert.deepStrictEqual(await shown(other), [200, 200], 'a Twitch room of the same name is another room');
    await backOn('archive_room_offs');
    const mine = require('../server/archive/mine').createMine({ archive: require('../server/archive/archive').createChatArchive(h.db) });
    const back = await said(PF, 'Robin', 'sandpiper');
    assert.deepStrictEqual(await shown(back), [200, 200], 'back in');
    assert.deepStrictEqual(await mine.setOwnChannel(owner.id, chA, false), { ok: true, count: 1 });
    assert.strictEqual(await status(back[1]), 404, 'the chat copy said in her channel is out with it');
    assert.strictEqual(await status(back[0]), 200, 'the Vaughn Live room\'s own log is its owner\'s to take out');
    assert.deepStrictEqual(await mine.setOwnChannel(owner.id, chA, true), { ok: true, count: 1 });
});

t('account export and deletion: her own lines, never the Vaughn Live writer\'s; hers are taken back everywhere', async () => {
    const accountData = require('../server/chat/account-data');
    const d = h.db.getDb();
    const hers = await h.db.get(`INSERT INTO chat_messages (stream_id, user_id, subject_id, username, message, message_type, is_global, channel_user_id)
        VALUES (?, ?, ?, 'patowner', 'my own words', 'chat', 0, ?) RETURNING id`, [streamA, owner.id, owner.subject_id, owner.id]);
    // One chat everywhere put her line out on the other platforms (one_chat_out holds no platform: OpenRestream sent it to each).
    await h.db.run('INSERT INTO one_chat_out (message_id, at) VALUES (?, ?)', [hers.id, Date.now()]);
    const theirs = await said(PF, 'PatV', 'kestrel');
    const part = await accountData.exportPart(d, owner.subject_id);
    const lines = (part.files.find((f) => f.name === 'chat_messages.json') || { content: [] }).content;
    assert.deepStrictEqual(lines.map((m) => m.message), ['my own words'], 'her lines only');
    assert.ok(!JSON.stringify(part.files).includes('kestrel'), 'nothing of the Vaughn Live writer');
    await accountData.erase(d, [owner.subject_id]);
    assert.ok(!await h.db.get('SELECT id FROM chat_messages WHERE id = ?', [hers.id]), 'her line goes');
    assert.ok((await h.db.get('SELECT deleted_at FROM one_chat_out WHERE message_id = ?', [hers.id])).deleted_at, 'and is taken back there');
    assert.strictEqual(await status(theirs[0]), 200, 'the Vaughn Live line is not hers: it stays in the log');
});

t('shutdown', async () => { await h.close(); });
