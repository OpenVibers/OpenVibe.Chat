'use strict';
/**
 * "Where this line came from" on a line's page (/logs/m/:ref, config.logsOrigin): the site, the room, the time to the
 * second and the id the line was copied from; "we never edit a line"; covered words; a writer's own edit; and, for a line
 * that was public and was taken out, a page that says so without its words, name or time. Read as a stranger (no
 * account) and as the person who wrote it, who see the same page. Off by default: then only staff see any of it.
 */
const assert = require('assert');
const { execFileSync } = require('child_process');
const path = require('path');
const { boot, suite } = require('./helpers');

const t = suite('archive-origin');
const SITE = 'https://openvibe.chat';
const SUBJECT = `usr_${'O'.repeat(26)}`;
const DAY = new Date(Date.now() - 2 * 86400e3).toISOString().slice(0, 10);
let h, writer, staff;

const go = async (p, who = null, base = null) => {
    const r = await fetch(`${base || h.base}${p}`, { redirect: 'manual', headers: { accept: 'text/html', ...(who ? { authorization: `Bearer ${who.token}`, cookie: `ov_token=${who.token}` } : {}) } });
    return { status: r.status, text: await r.text() };
};
const section = (html) => (/<section class="ov-logs-from"[\s\S]*?<\/section>/.exec(html) || [''])[0];
// The log's own part of the page (the site's top bar shows a signed-in reader their own name).
const logPart = (html) => (/<div class="ov-logs"[\s\S]*?<script>/.exec(html) || [''])[0];
const rowOf = (html, name) => ((new RegExp(`<dt>${name}</dt><dd>([\\s\\S]*?)</dd>`)).exec(html) || [])[1];

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_ORIGIN: '1' } });
    writer = h.addUser('orchidwriter', { subject: SUBJECT });
    staff = h.addUser('orchidstaff', { role: 'admin' });
    const db = h.db;
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING', [writer.id, 'orchidwriter', 'Orchid Writer', SUBJECT]);
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9801, ?, ?, ?)', ['leftlog', 'Left Log', `usr_${'L'.repeat(26)}`]);
    await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?)', [`usr_${'L'.repeat(26)}`]);
    const cm = (id, user, name, text, sec, { deleted = 0, filtered = 0, platform = null, subject = SUBJECT, global = 1 } = {}) => db.run(`INSERT INTO chat_messages
        (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, source_platform, subject_id, timestamp)
        VALUES (?, ?, ?, ?, 'chat', ?, ?, ?, ?, ?, ?)`, [id, user, name, text, global, deleted, filtered, platform, subject, `${DAY}T10:20:${String(sec).padStart(2, '0')}.000Z`]);
    await cm(98001, writer.id, 'orchidwriter', 'orchid hello from the writer', 5);
    await cm(98002, writer.id, 'orchidwriter', 'orchid deleted line', 6, { deleted: 1 });
    await cm(98003, writer.id, 'orchidwriter', 'orchid taken out on request', 7);
    await db.run('UPDATE chat_messages SET archive_removed_at = ov_now() WHERE id = 98003');
    await cm(98004, 9801, 'leftlog', 'orchid from a person who left the log', 8, { subject: `usr_${'L'.repeat(26)}` });
    await cm(98005, writer.id, 'orchidwriter', 'orchid filtered line', 9, { deleted: 1, filtered: 1 });
    await cm(98006, null, 'KickFan', 'orchid relayed from kick', 10, { platform: 'kick', subject: null });
    await cm(98007, writer.id, 'orchidwriter', 'orchid secret Jane Roe lives here', 11);
    await cm(98008, writer.id, 'orchidwriter', 'orchid I typed ██████ myself', 12);
    await cm(98009, writer.id, 'orchidwriter', 'orchid stream line', 13, { global: 0, deleted: 1 });
    await db.run('UPDATE chat_messages SET edited_at = ? WHERE id = 98001', [`${DAY}T10:25:30.000Z`]);
    await db.run("INSERT INTO chat_servers (id, slug, name, visibility, owner_id) VALUES (9850, 'orchid-lab', 'Orchid Lab', 'public', ?)", [writer.id]);
    await db.run("INSERT INTO rooms (id, slug, name, kind, visibility, owner_id, server_id, channel_slug) VALUES (9851, 'orchid-chan', 'Orchid Room', 'community', 'public', ?, 9850, 'orchid-room'), (9852, 'orchid-shut', 'Orchid Shut', 'community', 'private', ?, NULL, NULL)", [writer.id, writer.id]);
    const rm = (id, room, text, sec, deleted = 0) => db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (?, ?, ?, ?, ?, ?, ?)', [id, room, writer.id, SUBJECT, text, `${DAY}T11:00:${String(sec).padStart(2, '0')}.000Z`, deleted]);
    await rm(98101, 9851, 'orchid room line', 1);
    await rm(98102, 9851, 'orchid room line later edited', 2);
    await db.run('UPDATE room_messages SET message = ?, edited_at = ? WHERE id = 98102', ['orchid room line, edited', `${DAY}T11:05:00.000Z`]);
    await rm(98103, 9852, 'orchid private room line', 3, 1);
    await rm(98104, 9851, 'orchid room line removed', 4, 1);
    await db.logRelayMessage({ platform: 'twitch', channel: '9747', channelName: 'Desktop', username: 'LogFan', message: 'orchid relay log line', sentAt: `${DAY}T12:00:42Z` });
    await db.run("INSERT INTO relay_log (platform, username, username_key, message, sent_at, source_ref) VALUES ('twitch', 'TwFan', 'twfan', 'orchid copied from chat', ?, 'c98006')", [`${DAY}T12:01:00.000Z`]);
    await db.logRelayMessage({ platform: 'twitch', channel: '9747', channelName: 'Desktop', username: 'GoneFan', message: 'orchid relay removed', sentAt: `${DAY}T12:02:00Z` });
    await db.run("UPDATE relay_log SET archive_removed_at = ov_now() WHERE username_key = 'gonefan'");
    // OffFan switched the log off for its name from 10:00 to 13:00 (/logs/mine): its lines said then were never public, so
    // a moderator's delete or a removal of one later is not "taken out". Its deleted line from before the switch is.
    await cm(98010, null, 'OffFan', 'orchid said while the log was off', 14, { deleted: 1, platform: 'twitch', subject: null });
    await cm(98011, null, 'OffFan', 'orchid said before the log was off', 15, { deleted: 1, platform: 'twitch', subject: null });
    await db.run('UPDATE chat_messages SET timestamp = ? WHERE id = 98011', [`${DAY}T09:00:00.000Z`]);
    await db.logRelayMessage({ platform: 'twitch', channel: '9747', channelName: 'Desktop', username: 'OffFan', message: 'orchid off relay removed', sentAt: `${DAY}T12:03:00Z` });
    await db.run("UPDATE relay_log SET archive_removed_at = ov_now() WHERE sender_key = 'offfan'");
    await db.run("INSERT INTO archive_name_offs (claim_id, platform, name_key, off_at, on_at) VALUES (1, 'twitch', 'offfan', ?, ?)", [`${DAY}T10:00:00.000Z`, `${DAY}T13:00:00.000Z`]);
    await require('../server/archive/blackouts').createBlackouts({ database: db }).add({ words: 'Jane Roe' });
    // Lines the public log never let in, whatever their removal: an account with no Network subject, a relayed name an
    // admin hid, a relayed copy from a stream that is not known, and a room line by the account with no subject. Each
    // has a twin that was never deleted, which reads "Oops, this one isn’t here anymore" too; deleted, they are not "taken out".
    await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (9802, ?, ?, NULL)', ['nosubject', 'No Subject']);
    await cm(98012, 9802, 'nosubject', 'orchid from an account with no subject', 16, { deleted: 1, subject: null });
    await cm(98013, 9802, 'nosubject', 'orchid kept from an account with no subject', 17, { subject: null });
    await cm(98014, null, 'HiddenFan', 'orchid from a hidden name', 18, { deleted: 1, platform: 'kick', subject: null });
    await cm(98015, null, 'HiddenFan', 'orchid kept from a hidden name', 19, { platform: 'kick', subject: null });
    await db.run("INSERT INTO hidden_relay_users (channel_id, platform, external_username) VALUES (NULL, 'kick', 'HiddenFan')");
    await cm(98016, null, 'StrayFan', 'orchid from a stream that is not known', 20, { deleted: 1, platform: 'kick', subject: null });
    await cm(98017, null, 'StrayFan', 'orchid kept from a stream that is not known', 21, { platform: 'kick', subject: null });
    await db.run('UPDATE chat_messages SET stream_id = 987654 WHERE id IN (98016, 98017)');
    await db.run('INSERT INTO room_messages (id, room_id, user_id, subject_id, message, created_at, is_deleted) VALUES (98105, 9851, 9802, NULL, ?, ?, 1), (98106, 9851, 9802, NULL, ?, ?, 0)',
        ['orchid room line, no subject', `${DAY}T11:00:05.000Z`, 'orchid room line kept, no subject', `${DAY}T11:00:06.000Z`]);
});

t('off by default: strangers and the writer see the page as before, staff see where it came from', async () => {
    const env = { ...process.env }; delete env.CHAT_LOGS_ORIGIN;
    const dflt = JSON.parse(execFileSync(process.execPath, ['-e', "process.stdout.write(JSON.stringify(require('./server/config').logsOrigin))"], { cwd: path.join(__dirname, '..'), env }).toString());
    assert.deepStrictEqual(dflt, { open: false });
    const express = require('express'), config = require('../server/config');
    const app = express(); app.use(require('cookie-parser')());
    app.use(require('../server/archive/pages').createLogRoutes({ config: { ...config, logsOrigin: { open: false } } }));
    app.use((req, res) => res.status(404).send('not found'));
    const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
        for (const who of [null, writer]) {
            const page = await go('/logs/m/c98001', who, base);
            assert.strictEqual(page.status, 200);
            assert.ok(!page.text.includes('Where this line came from'), 'off: no origin section');
            const removed = await go('/logs/m/c98002', who, base);
            assert.strictEqual(removed.status, 404);
            assert.ok(removed.text.includes('Oops, this one isn’t here anymore') && !removed.text.includes('taken out'), 'off: a removed line reads as before');
        }
        assert.ok((await go('/logs/m/c98001', staff, base)).text.includes('Where this line came from'), 'off: staff see it');
        assert.ok((await go('/logs/m/c98002', staff, base)).text.includes('This line was taken out of the log'), 'off: staff see the removed page');
    } finally { await new Promise((r) => server.close(r)); }
});

t('a global line: site, room, time to the second, its id, never edited by us, edited by its writer', async () => {
    for (const who of [null, writer]) {
        const page = await go('/logs/m/c98001', who);
        assert.strictEqual(page.status, 200);
        const s = section(page.text);
        assert.ok(s, 'the section is there');
        assert.strictEqual(rowOf(s, 'Site'), 'OpenVibe.Chat');
        assert.strictEqual(rowOf(s, 'Room'), 'Global chat');
        assert.ok(rowOf(s, 'Sent').includes('at 10:20:05 UTC'), `to the second: ${rowOf(s, 'Sent')}`);
        assert.ok(rowOf(s, 'Copied from').includes('<code>c98001</code> on OpenVibe.Chat'));
        assert.ok(s.includes('We never edit a line.'));
        assert.ok(/Its writer edited it on <time[^>]*>[^<]*10:25:30 UTC<\/time>/.test(s), 'the writer\'s edit is said');
        assert.ok(!s.includes('covered'), 'nothing is covered');
        assert.ok(!s.includes(String(writer.id)), 'no private id');
    }
    const berlin = section((await go('/logs/m/c98001?tz=Europe/Berlin')).text);
    assert.ok(rowOf(berlin, 'Sent').includes('at 11:20:05 Europe/Berlin'), `the reader's zone: ${rowOf(berlin, 'Sent')}`);
});

t('a relayed line, a relay log line, its copy and a room line say where they came from', async () => {
    const kick = section((await go('/logs/m/c98006')).text);
    assert.strictEqual(rowOf(kick, 'Site'), 'Kick');
    assert.ok(rowOf(kick, 'Copied from').includes("<code>c98006</code> on OpenVibe.Chat. We did not keep Kick's own id for it."));
    const logRef = `l${(await h.db.get("SELECT id FROM relay_log WHERE username_key = 'logfan'")).id}`;
    const log = section((await go(`/logs/m/${logRef}`)).text);
    assert.strictEqual(rowOf(log, 'Site'), 'Twitch');
    assert.strictEqual(rowOf(log, 'Room'), 'Desktop');
    assert.ok(rowOf(log, 'Sent').includes('at 12:00:42 UTC'));
    assert.strictEqual(rowOf(log, 'Copied from'), `We did not keep Twitch's own id for it. In this log it is <code>${logRef}</code>.`);
    const copyRef = `l${(await h.db.get("SELECT id FROM relay_log WHERE username_key = 'twfan'")).id}`;
    const copy = section((await go(`/logs/m/${copyRef}`)).text);
    assert.ok(rowOf(copy, 'Copied from').startsWith('The message <code>c98006</code> on OpenVibe.Chat.'), 'a copy names the message it was copied from');
    for (const who of [null, writer]) {
        const room = section((await go('/logs/m/r98101', who)).text);
        assert.strictEqual(rowOf(room, 'Site'), 'OpenVibe.Chat');
        assert.strictEqual(rowOf(room, 'Room'), 'Orchid Lab · Orchid Room');
        assert.ok(rowOf(room, 'Copied from').includes('<code>r98101</code>'));
        assert.ok(!room.includes('Its writer edited it'));
    }
    const edited = section((await go('/logs/m/r98102')).text);
    assert.ok(/Its writer edited it on <time[^>]*>[^<]*11:05:00 UTC/.test(edited), 'a room line\'s edit is said too');
});

t('covered words are said; a bar the writer typed is not a cover', async () => {
    for (const who of [null, writer]) {
        const page = await go('/logs/m/c98007', who);
        assert.ok(!page.text.includes('Jane Roe'), 'the words stay covered');
        assert.ok(section(page.text).includes('Some words are covered with a black bar'));
    }
    assert.ok(!section((await go('/logs/m/c98008')).text).includes('covered with a black bar'));
});

t('a line taken out says so, without its words, name or time; a line that was never public does not', async () => {
    const logGone = `l${(await h.db.get("SELECT id FROM relay_log WHERE username_key = 'gonefan'")).id}`;
    const logOff = `l${(await h.db.get("SELECT id FROM relay_log WHERE sender_key = 'offfan'")).id}`;
    const notice = await fetch(h.base + '/api/v1/archive/messages/c98003');
    assert.strictEqual(notice.status, 404);
    assert.deepStrictEqual(await notice.json(), { ok: false, error: 'This line was taken out of the log', removed: true });
    const gone = { c98002: 'orchid deleted line', c98003: 'orchid taken out on request', c98004: 'orchid from a person who left the log', r98104: 'orchid room line removed', [logGone]: 'orchid relay removed',
        c98011: 'orchid said before the log was off' };
    for (const who of [null, writer]) {
        for (const [ref, words] of Object.entries(gone)) {
            const page = await go(`/logs/m/${ref}`, who);
            assert.strictEqual(page.status, 404, ref);
            assert.ok(page.text.includes('This line was taken out of the log'), `${ref} says it was taken out`);
            assert.ok(page.text.includes('noindex'), ref);
            assert.ok(logPart(page.text).includes('taken out'), 'the check reads the log part');
            for (const leak of [words, 'orchidwriter', 'Orchid Writer', 'Left Log', 'GoneFan', DAY]) assert.ok(!logPart(page.text).includes(leak), `${ref} does not show ${leak}`);
            assert.ok(!page.text.includes(words), `${ref}: its words are nowhere on the page`);
        }
        for (const ref of ['c98005', 'c98009', 'r98103', 'c98010', logOff, 'c98012', 'c98013', 'c98014', 'c98015', 'c98016', 'c98017', 'r98105', 'r98106', 'c1', 'nope']) {
            const page = await go(`/logs/m/${ref}`, who);
            assert.strictEqual(page.status, 404, ref);
            assert.ok(page.text.includes('Oops, this one isn’t here anymore') && !page.text.includes('taken out'), `${ref} was never public: no "taken out"`);
        }
    }
});

t('a lookup that fails is an error, never "not in the archive"', async () => {
    const db = h.db, real = db.get;
    db.get = async (sql, ...rest) => { if (/NOT \(cm\.is_deleted = 0/.test(sql)) throw new Error('down'); return real.call(db, sql, ...rest); };
    try {
        const page = await go('/logs/m/c98002');
        assert.strictEqual(page.status, 500);
        assert.ok(!page.text.includes('Oops, this one isn’t here anymore'));
    } finally { db.get = real; }
});

t('the open data API keeps its shape and now carries a room line\'s edit time', async () => {
    const r = await fetch(`${h.base}/api/v1/archive/messages/r98102?context=0`);
    const j = await r.json();
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Object.keys(j.message).sort(), ['author', 'editedAt', 'ref', 'relayChannel', 'replyToRef', 'roomId', 'scope', 'serverId', 'source', 'text', 'timestamp']);
    assert.ok(String(j.message.editedAt).startsWith(`${DAY}`), 'editedAt is the room line\'s edit');
});

t.run(() => h && h.close());
