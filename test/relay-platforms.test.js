'use strict';
/**
 * Every platform Live relays is on one list (public/web/relay-platforms.js, server/chat/platforms.js), and everything reads
 * it (the owner, 01-01: "fully support chat relay for all other platforms, and logs and all that too"):
 *  - a made-up platform added to the list, and nothing else, works in the live rows and their marks, Global, hidden
 *    relayed people (JavaScript and SQL), the public log (its rooms, filter, search, people's pages), /logs/mine, claims
 *    and speech;
 *  - a platform is offered in a filter only once the log has a line of it;
 *  - an id a newer Live sends that is not listed is kept and shown with a plain mark;
 *  - the SQL folds a platform word exactly as the list does, and no check constraint or index names platforms;
 *  - Kick, Twitch and YouTube look as they did.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const brands = require('openvibe-shared/brands');
const list = require('../public/web/relay-platforms');

// The made-up platform: on the list before anything reads it, and nowhere else.
list.LIST.push({ id: 'zzlive', aliases: ['zz'], name: 'Zed Live', mark: 'ZL', colour: '#123456', fold: 'lower', code: { name: true, channel: true }, ask: false });

const { boot, suite } = require('./helpers');
const t = suite('relay-platforms');
const SITE = 'https://openvibe.chat';
let h, db, platforms, streamId, streamerId, viewer;
const SUBJECT = ids.newId('user');
const CAPS = { messages: 'chat.message.send', moderation: 'chat.moderation.write' };
let n = 0;
const post = (family, body) => h.http('POST', `/internal/chat/${family}`, { body: { key: `platforms:${++n}`, ...body }, token: h.serviceToken([CAPS[family]]) });
const get = async (path, headers = {}) => {
    const r = await fetch(`${h.base}${path}`, { headers, redirect: 'manual' });
    return { status: r.status, text: await r.text() };
};
const logLine = async (platform, username, message, channel = 'zchan') => {
    const r = await post('moderation', { action: 'relay-log', platform, channel, channel_name: 'Zed Room', username, message, stream_id: streamId });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    platforms.seen.reset();
    return r.body;
};
const day = () => new Date().toISOString().slice(0, 10);

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_LOGS_MINE_ROOMS: '1' } });
    db = require('../server/db/database');
    platforms = require('../server/chat/platforms');
    const streamer = h.addUser('plat-streamer', { role: 'streamer' });
    viewer = h.addUser('platviewer', { subject: SUBJECT });
    streamerId = streamer.id;
    streamId = h.addStream(streamer.id, h.addChannel(streamer.id));
    await h.ctx.sync();
    await h.ctx.upsertUser(h.live.users.get(viewer.id));
});

t("every platform of Live's relay plan is on the list once, and the removed one is not", () => {
    const have = list.LIST.map((p) => p.id);
    for (const id of ['kick', 'twitch', 'youtube', 'facebook', 'tiktok', 'x', 'trovo', 'rumble', 'dlive', 'odysee', 'soop', 'chzzk', 'picarto',
        'twitcasting', 'vk', 'bilibili', 'nimo', 'owncast', 'peertube', 'vimeo', 'steam', 'mixcloud', 'joystick', 'nostr', 'telegram', 'discord']) {
        assert.ok(have.includes(id), id);
    }
    const spellings = list.LIST.flatMap((p) => [p.id, ...p.aliases]);
    assert.strictEqual(new Set(spellings).size, spellings.length, 'a spelling names one platform');
    for (const p of list.LIST) {
        assert.ok(p.name && p.mark && /^#[0-9a-f]{6}$/i.test(p.colour) && p.fold === 'lower', p.id);
        assert.ok(typeof p.code.name === 'boolean' && typeof p.code.channel === 'boolean', p.id);
    }
    assert.deepStrictEqual(['Joystick.TV', 'zap.stream', 'AfreecaTV', 'Nimo TV', ' YT '].map((w) => list.canon(w)), ['joystick', 'nostr', 'soop', 'nimo', 'youtube']);
    assert.ok(!spellings.some((w) => /^(rs|robotstreamer)$/.test(w)));
    assert.strictEqual(platforms.canon('rs', { unknown: true }), '', 'the removed platform is not even a new one');
    assert.strictEqual(platforms.canon('ai', { unknown: true }), '', "the AI's lines are no platform");
    assert.strictEqual(platforms.canon('newplat', { unknown: true }), 'newplat');
    assert.strictEqual(platforms.canon('newplat'), '', 'a label in front of a name counts only as a listed spelling');
});

t('the SQL folds a platform word exactly as the list does', async () => {
    const words = [...list.LIST.flatMap((p) => [p.id, ...p.aliases]), ' Kick ', 'TWITCH', 'ZZ', 'newplat', 'ai', 'news', 'openvibe', 'guest',
        'native', 'rs', 'robotstreamer', 'my space', 'x1', 'a', '', 'é'];
    for (const unknown of [false, true]) {
        for (const w of words) {
            const row = await db.get(`SELECT ${platforms.sqlCanon('lower(btrim(w))', { unknown })} AS p FROM (SELECT CAST(? AS text) AS w) v`, [w]);
            assert.strictEqual(row.p || '', platforms.canon(w, { unknown }), `${JSON.stringify(w)} unknown=${unknown}`);
        }
    }
    const spelled = await db.get(`SELECT ${platforms.sqlSpelled('w')} AS p, ${platforms.sqlSpellings('i')} AS s FROM (SELECT CAST('yt' AS text) AS w, CAST('youtube' AS text) AS i) v`);
    assert.strictEqual(spelled.p, 'youtube');
    assert.deepStrictEqual([...spelled.s], ['youtube', 'yt']);
});

t('the SQL names the word once (twice for a new one), so the log and its stream stay quick to read', async () => {
    // The archive nests this a dozen times over a long fold (server/archive/chat-eligibility.js); each copy is parsed and
    // planned again on every read of /logs and every tick of each of the 64 messages/stream connections.
    const copies = (unknown) => platforms.sqlCanon('lower(btrim(w))', { unknown }).split('lower(btrim(w))').length - 1;
    assert.strictEqual(copies(false), 1);
    assert.strictEqual(copies(true), 2);
    for (const unknown of [false, true]) assert.ok(!/\bWHEN\b/.test(platforms.sqlCanon('w', { unknown })), 'the list is constants, not a WHEN for each spelling');
    const { archiveChatPlace } = require('../server/archive/chat-eligibility');
    const place = archiveChatPlace('cm');
    assert.ok(place.length < 36000, `the public line rule is ${place.length} characters of SQL`);
});

t('no check constraint or index names platforms one by one', async () => {
    const defs = [
        ...(await db.all("SELECT pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE contype = 'c'")),
        ...(await db.all("SELECT indexdef AS d FROM pg_indexes WHERE schemaname NOT IN ('pg_catalog', 'information_schema')")),
    ].map((r) => String(r.d).toLowerCase()).filter((d) => d.includes('platform'));   // chat apps' own 'telegram', 'discord' are apps
    assert.ok(defs.length >= 5, 'the platform columns have their indexes');
    for (const w of list.LIST.flatMap((p) => [p.id, ...p.aliases])) {
        for (const d of defs) assert.ok(!d.includes(`'${w}'`), `${w} in ${d}`);
    }
});

t('a made-up platform: Global, its mark, hidden people, the log, its filter, search, pages, /logs/mine and speech', async () => {
    const before = (await get('/logs')).text;
    assert.ok(!before.includes('>Zed Live<'), 'no filter before the log has a line of it');

    const global = await post('messages', { username: '[ZZ] Walker', message: 'zzorchid global', source_platform: 'zz' });
    assert.strictEqual(global.status, 200, JSON.stringify(global.body));
    const hiddenLine = await post('messages', { username: '[ZZ] Shade', message: 'zzorchid hidden', source_platform: 'zzlive' });
    await db.hideRelayUser({ channelId: null, platform: 'ZZ', externalUsername: 'shade', action: 'ban', createdBy: null });
    assert.strictEqual((await logLine('ZZ', '[ZZ] Walker', 'zzorchid logged')).changes, 1);
    assert.strictEqual((await db.get("SELECT platform FROM relay_log WHERE message = 'zzorchid logged'")).platform, 'zzlive', 'logged as its one id');

    // Global's first page draws the line with its mark, in its colour, keyed by platform and name.
    const { globalMessage } = require('../server/web/pages');
    const row = globalMessage({ id: 1, timestamp: '2027-01-01T08:00:00Z', message: 'hi', username: '[ZZ] Walker', source_platform: 'zz' });
    assert.ok(row.includes('title="From Zed Live"') && row.includes('>ZL<') && row.includes('--pc:#123456') && row.includes('zzlive:walker'), row);

    // Hidden relayed people: the live filter (JavaScript) and the reads (SQL) both know its spellings.
    const vis = require('../server/chat/relay-visibility');
    const shown = vis.filterSnapshot([{ username: '[ZZ] Shade', source_platform: 'zz' }, { username: 'Walker', source_platform: 'zz' }], 5,
        [{ channel_id: null, platform: 'zzlive', external_username: 'Shade' }]);
    assert.deepStrictEqual(shown.map((r) => r.username), ['Walker']);
    const read = (id) => h.http('GET', `/internal/chat/messages?id=${id}`, { token: h.serviceToken(['chat.messages.read']) });
    assert.strictEqual((await read(global.body.id)).body.messages.length, 1);
    assert.strictEqual((await read(hiddenLine.body.id)).body.messages.length, 0, 'a hidden name of the platform is hidden in the reads');

    // The public log: its filter, its rooms, search, a person's page.
    const start = (await get('/logs')).text;
    assert.ok(start.includes('>Zed Live<') && start.includes('platform=zzlive'), 'offered once a line exists');
    assert.ok(!start.includes('>Trovo<'), 'a listed platform with no line is not offered yet');
    assert.ok((await get('/logs?platform=zz')).text.includes('zzorchid logged'));
    const search = (await get('/logs/search?q=zzorchid&platform=zzlive')).text.replace(/<[^>]+>/g, '');   // the found word is marked
    assert.ok(search.includes('zzorchid logged'), 'search reads the log');
    const api = JSON.parse((await get('/api/v1/archive/search?q=zzorchid&scope=relay&platform=zz')).text);
    assert.deepStrictEqual(api.messages.map((m) => [m.text, m.author.platform]), [['zzorchid logged', 'zzlive']], 'the API reads the log by any spelling');
    assert.ok(search.includes('zzorchid global'), 'search reads its lines in Global');
    assert.ok(!search.includes('zzorchid hidden'), 'not the hidden one');
    const room = await get(`/logs/relay/zzlive/zchan/${day()}`);
    assert.strictEqual(room.status, 200);
    assert.ok(room.text.includes('Zed Live channel zchan') && room.text.includes('--pc:#123456') && room.text.includes('>ZL<'));
    const person = await get('/logs/u/Walker?platform=zz');
    assert.ok(person.status === 200 && person.text.includes('zzorchid logged'));

    // /logs/mine offers it where a code works, and a claim is made under its one id.
    const mine = (await get('/logs/mine?kind=room')).text;
    assert.ok(mine.includes('value="zzlive"') && mine.includes('Zed Live'));
    const claim = await require('../server/archive/claims').createRelayClaims(db).issue({ subjectId: SUBJECT, platform: 'ZZ', name: 'Walker' });
    assert.strictEqual(claim.platform, 'zzlive');

    // Speech offers a platform once its record can keep it (chat.tts_defaults names each source): this one it cannot yet.
    const settings = (await get('/settings', { cookie: `ov_token=${viewer.token}` })).text;
    assert.ok(settings.includes('name="tts_src_native"'), 'the speech sources are on the page');
    assert.ok(!settings.includes('name="tts_src_zzlive"'), 'no box the save would be refused for');
    assert.ok(!settings.includes('name="tts_src_trovo"'));

    // The browser reads the same list, before chat.js.
    const page = (await get('/')).text;
    assert.ok(page.indexOf('relay-platforms.js') > 0 && page.indexOf('relay-platforms.js') < page.indexOf('/chat.js'), 'the list loads before chat.js');
});

t('an id a newer Live sends is kept and shown with a plain mark; a made-up address still names nothing', async () => {
    assert.strictEqual((await logLine('newplat', 'Someone', 'newplat orchid')).changes, 1, 'kept, never dropped');
    const look = require('../server/archive/look');
    assert.strictEqual(look.platformMark('newplat'), '<span class="ov-logs-plat" title="newplat">NE</span>');
    assert.ok((await get('/logs')).text.includes('>newplat<'));
    assert.strictEqual((await get(`/logs/relay/newplat/${day()}`)).status, 200);
    assert.strictEqual((await get(`/logs/relay/nowhere/${day()}`)).status, 404);
    const { globalMessage } = require('../server/web/pages');
    const row = globalMessage({ id: 2, timestamp: '2027-01-01T08:00:00Z', message: 'hi', username: 'Someone', source_platform: 'newplat' });
    assert.ok(row.includes('title="From newplat"') && row.includes('>NE<'), row);
});

t("Live's own words for where a line came from (the cam button's share, a tip read aloud) are no platform", async () => {
    // Live's cam button posts a signed-in person's line with source_platform 'cam', a tip's speech a line with 'tips'.
    for (const w of ['cam', 'tips', 'CAM', ' Tips ']) {
        assert.strictEqual(platforms.canon(w, { unknown: true }), '', w);
        const row = await db.get(`SELECT ${platforms.sqlCanon('lower(btrim(w))', { unknown: true })} AS p FROM (SELECT CAST(? AS text) AS w) v`, [w]);
        assert.strictEqual(row.p, null, `SQL ${JSON.stringify(w)}`);
    }
    const { globalMessage } = require('../server/web/pages');
    const cam = globalMessage({ id: 6, timestamp: '2027-01-01T08:00:00Z', message: 'a still of the stream', user_id: viewer.id, username: 'platviewer', core_username: 'platviewer', source_platform: 'cam' });
    assert.ok(!cam.includes('oc-plat'), `an OpenVibe person's cam line wears no platform's mark: ${cam}`);
    const tip = globalMessage({ id: 7, timestamp: '2027-01-01T08:00:00Z', message: 'thank you', user_id: null, username: 'Kind Tipper', source_platform: 'tips' });
    assert.ok(!tip.includes('oc-plat') && !tip.includes('data-relay'), `a tip's line is no relayed person: ${tip}`);
    const help = require('../server/chat/help-notice');
    const said = (platform, username) => help.relayed({ platform, username, text: 'i want to kill myself tonight', streamId, channelUserId: streamerId, lineId: 1 });
    assert.ok(await said('kick', 'KickWriter'), 'a relayed person raises a help notice');
    assert.strictEqual(await said('cam', 'platviewer'), null, 'an OpenVibe person is not a relayed person of a platform "cam"');
    assert.strictEqual(await said('tips', 'Kind Tipper'), null);
});

t('speech offers the sources its record can keep, and a page from before the list saves only what it showed', async () => {
    h.netModules.subjects.add(SUBJECT);
    await logLine('kick', 'Kicker', 'speech kick line');
    await logLine('trovo', 'Trover', 'speech trovo line');
    const formOf = (html) => {
        const f = /<form class="oc-settings"[\s\S]*?<\/form>/.exec(html)[0], out = {};
        for (const [tag] of f.matchAll(/<input\b[^>]*>/g)) {
            const name = /name="([^"]+)"/.exec(tag), value = /value="([^"]*)"/.exec(tag), type = (/type="([^"]+)"/.exec(tag) || [])[1];
            if (!name || ((type === 'checkbox' || type === 'radio') && !/ checked/.test(tag))) continue;
            out[name[1]] = value ? value[1] : '';
        }
        return out;
    };
    const save = async (fields) => (await fetch(`${h.base}/settings`, { method: 'POST', redirect: 'manual', body: new URLSearchParams(fields).toString(),
        headers: { cookie: `ov_token=${viewer.token}`, 'content-type': 'application/x-www-form-urlencoded', origin: SITE } })).headers.get('location');
    const sources = () => ((h.netModules.records.get(h.netModules.key('chat.tts_defaults', SUBJECT)) || {}).data || {}).sources;

    const page = (await get('/settings', { cookie: `ov_token=${viewer.token}` })).text;
    assert.ok(page.includes('name="tts_src_kick"'), 'Kick, which the log has a line of');
    assert.ok(!page.includes('name="tts_src_trovo"'), 'chat.tts_defaults has no Trovo: a box for it could never be saved');
    const fields = formOf(page);
    delete fields.tts_src_kick;
    assert.strictEqual(await save(fields), '/settings?saved=1', 'the page as the browser sends it saves');
    assert.deepStrictEqual(sources(), { kick: false });
    // A page that says it showed Trovo (one opened before this) still saves; Trovo is not written.
    assert.strictEqual(await save({ ...fields, tts_src_shown: `${fields.tts_src_shown} trovo` }), '/settings?saved=1');
    assert.deepStrictEqual(sources(), { kick: false });
    // A page opened before the one list says nothing of what it showed: it showed OpenVibe, Kick, YouTube and Twitch.
    const before = { stores: 'preferences dm presence tts', tts_src_native: '1', tts_src_kick: '1', tts_src_youtube: '1', tts_src_twitch: '1' };
    assert.strictEqual(await save(before), '/settings?saved=1');
    assert.strictEqual(sources(), undefined, 'all four on again, and nothing it did not show turned off');
    const { tts_src_twitch: _t, ...twitchOff } = before;
    assert.strictEqual(await save(twitchOff), '/settings?saved=1');
    assert.deepStrictEqual(sources(), { twitch: false });
});

t('Kick, Twitch and YouTube look as they did', () => {
    const look = require('../server/archive/look');
    const { globalMessage } = require('../server/web/pages');
    for (const [id, name] of [['kick', 'Kick'], ['twitch', 'Twitch'], ['youtube', 'YouTube']]) {
        const b = brands.get(id);
        assert.strictEqual(look.platformMark(id), `<span class="ov-logs-plat" style="--pc:${b.hex}" title="${name}">${brands.svg(id, { size: 12, title: name })}</span>`);
        const row = globalMessage({ id: 3, timestamp: '2027-01-01T08:00:00Z', message: 'hi', username: `[${name}] Bob`, source_platform: id });
        assert.ok(row.includes(`<span class="oc-plat" style="--pc:${b.hex}" title="From ${name}">${brands.svg(id, { size: 12, title: `From ${name}` })}</span>`), id);
    }
    assert.strictEqual(look.platformName('yt'), 'YouTube');
    assert.deepStrictEqual(['kick', 'twitch', 'youtube'].map((id) => list.get(id).mark), ['K', 'T', 'YT'], 'the letters shown before the logo loads');
    assert.deepStrictEqual(list.LIST.filter((p) => p.code.name && p.code.channel).map((p) => p.id), ['kick', 'twitch', 'zzlive']);
    assert.deepStrictEqual(list.LIST.filter((p) => p.ask).map((p) => p.id), ['youtube']);
});
