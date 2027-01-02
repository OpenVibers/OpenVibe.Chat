'use strict';
/**
 * The public log keeps what a line's platform said was paid (relay_log.paid, migration 0185; openre.chat.message `paid`,
 * `gift`, `member_months`) and reads it (server/archive/archive.js, look.js, pages.js):
 *
 *   - `relay-log` keeps only the contract's shapes; a line with any other shape is logged without them
 *   - OpenRestream's copy of a line keeps it on the log row, also when Live's copy of the same line came first
 *   - the log draws the amount as one solid chip before the words, the gift and months as a quiet note
 *   - "Only paid lines" in the search is a filter of its own (money or bits; a gift or months alone is not paid)
 *   - the day's page says how many paid lines it had, a count of lines, never a sum of money over currencies
 *   - the JSON API answers as before; and amount_minor reads by ISO 4217's minor units, not Intl's
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');
const paidLines = require('openvibe-shared/ov-relay-lines');

const t = suite('archive-paid-lines');
const SECRET = 'p'.repeat(64);
const STD = `std_${ids.ulid()}`, SES = `ses_${ids.ulid()}`;
const DAY = '2026-12-30';
let h, streamId, seq = 0, n = 0;

const live = (body) => h.http('POST', '/internal/chat/moderation', { body, token: h.serviceToken(['chat.moderation.write']) });
const log = (key, message, extra = {}, username = 'Sam', min = 0) => live({ key, action: 'relay-log', platform: 'twitch', channel: 'paidch', channel_name: 'paidch',
    username, message, sent_at: `${DAY}T10:${String(min).padStart(2, '0')}:00Z`, ...extra });
// The words of each line a page lists (a search marks the words it found: the tags go).
// The words of each line found, without the chip and note drawn before them.
const saidOn = (html) => [...html.matchAll(/<span class="ov-logs-text[^"]*">((?:(?!<\/span><\/div>).)*)<\/span><\/div>/gs)]
    .map((m) => m[1].replace(/<span class="ovln-(?:chip|note)"[^>]*>[^<]*<\/span>/g, '').replace(/<[^>]+>/g, ''));
const paidOf = async (message) => {
    const row = await h.db.get('SELECT paid FROM relay_log WHERE message = ?', [message]);
    assert.ok(row, `${message} is logged`);
    return row.paid == null ? null : typeof row.paid === 'string' ? JSON.parse(row.paid) : row.paid;
};
function deliver(type, payload, subject) {
    const event = { event_id: ids.newId('event'), event_type: type, version: 1, source: 'openre', actor: { type: 'service', id: 'openre' },
        timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal', subject, payload };
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
}
const say = (text, extra = {}, bornAt = new Date().toISOString()) => deliver('openre.chat.message', { session_id: SES, stream_id: STD, destination_id: `dst_${ids.ulid()}`,
    platform: 'twitch', room: 'streamroom', id: `pl-${++n}`, text, emotes: [], reply_to: null, born_at: bornAt, echo: false,
    writer: { id: 'tw-bob', login: 'bob', name: 'Bob', color: null, picture: null, owner: false, badges: [] }, ...extra }, { type: 'chat_line', id: `twitch:pl-${n}` });

t('boot: a stream OpenRestream reads, and a day of logged lines on a Twitch channel', async () => {
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on' } });
    const streamer = h.addUser('paidlogstreamer', { role: 'streamer' });
    const channel = h.addChannel(streamer.id);
    streamId = h.addStream(streamer.id, channel, { managed: { id: 95, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    const s = await deliver('openre.session.started', { session_id: SES, stream_id: STD, owner: { type: 'user', id: 'usr_01J9ANN0000000000000000AAA' },
        external_refs: [{ service: 'live', type: 'managed_stream', id: '95', label: null }] }, { type: 'ingest_session', id: SES, revision: 1 });
    assert.strictEqual(s.body.outcome, 'noted', s.text);
    for (const [key, text, extra, who, min] of [
        ['l1', 'five dollars for you', { paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD', tier: 2 } }, 'Sam', 1],
        ['l2', 'some euros', { paid: { kind: 'tip', amount_minor: 1250, currency: 'EUR' } }, 'Ana', 2],
        ['l3', 'cheer for the clutch', { paid: { kind: 'bits', bits: 500, tier: 3 } }, 'Pat', 3],
        ['l4', 'ten for the room', { gift: { count: 10 } }, 'Gifter', 4],
        ['l5', 'fourteen months', { member_months: 14 }, 'Lou', 5],
        ['l6', 'bits as money', { paid: { kind: 'bits', bits: 100, amount_minor: 100, currency: 'USD' } }, 'Odd', 6],
        ['l7', 'just a plain line', {}, 'Plain', 7],
    ]) {
        const r = await log(key, text, extra, who, min);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.body.changes, 1, `${text} is logged`);
    }
});

t('relay-log keeps only the contract\'s shapes; a line with another shape is logged without them', async () => {
    assert.deepStrictEqual(await paidOf('five dollars for you'), { paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD', tier: 2 } });
    assert.deepStrictEqual(await paidOf('cheer for the clutch'), { paid: { kind: 'bits', bits: 500, tier: 3 } });
    assert.deepStrictEqual(await paidOf('ten for the room'), { gift: { count: 10 } });
    assert.strictEqual(await paidOf('bits as money'), null, 'bits are never money: left off, the line stays');
    assert.strictEqual(await paidOf('just a plain line'), null);
    const odd = await log('l8', 'a field the log does not take', { paid: { kind: 'tip', amount_minor: 500, currency: 'USD' }, prize: 1 });
    assert.strictEqual(odd.status, 400, 'every other field is still refused');
});

t('OpenRestream\'s line keeps what was paid on its log row, also when Live\'s copy came first', async () => {
    const paid = { paid: { kind: 'bits', bits: 250 } };
    assert.strictEqual((await say('paid from openre', paid)).body.outcome, 'shown');
    assert.deepStrictEqual(await paidOf('paid from openre'), paid);
    // Live's relay logs the line first and knows nothing of bits; OpenRestream's copy is left out but tells what was paid.
    assert.strictEqual((await live({ key: 'live:log:twin', action: 'relay-log', platform: 'twitch', channel: 'streamroom', channel_name: 'streamroom', username: 'Bob', message: 'live was first', stream_id: streamId })).status, 200);
    // Born 10 s before: past the log's own 5 s window, so only relay-twins knows the pair (Live sent no room line here).
    assert.strictEqual((await say('live was first', paid, new Date(Date.now() - 10_000).toISOString())).body.outcome, 'shown');
    assert.strictEqual(Number((await h.db.get('SELECT COUNT(*) AS n FROM relay_log WHERE message = ?', ['live was first'])).n), 1, 'one log line');
    assert.deepStrictEqual(await paidOf('live was first'), paid);
});

t('the log draws the amount before the words, the gift and months as a quiet note; the JSON API answers as before', async () => {
    const page = await h.http('GET', `/logs/relay/twitch/paidch/${DAY}`);
    assert.strictEqual(page.status, 200, page.text);
    const row = (text) => (page.text.match(new RegExp(`<li class="ov-logs-line[^"]*"[^>]*>(?:(?!</li>).)*${text}`, 's')) || [''])[0];
    assert.match(row('five dollars for you'), /^<li class="ov-logs-line ovln-paid ovln-paid--1" id="l\d+" style="--pc:#9146ff">/);
    assert.match(row('five dollars for you'), /<span class="ov-logs-text ovln-words"><span class="ovln-chip" title="Super Chat">\$5\.00<\/span>five dollars for you/);
    assert.match(row('some euros'), /<span class="ovln-chip" title="Tip">€12\.50<\/span>/);
    assert.match(row('cheer for the clutch'), /<span class="ovln-chip" title="Bits">500 bits<\/span>/);
    assert.match(row('ten for the room'), /^<li class="ov-logs-line" id="l\d+"><a/, 'a gift is a note, not a paid ground');
    assert.match(row('ten for the room'), /<span class="ov-logs-text"><span class="ovln-note">gifted 10 subs<\/span>ten for the room/);
    assert.match(row('fourteen months'), /<span class="ovln-note">member for 14 months<\/span>/);
    assert.doesNotMatch(row('just a plain line'), /ovln-/);
    assert.match(page.text, /<link rel="stylesheet" href="\/shared\/ov-relay-lines\.css\?v=[^"]+">/, 'the look of openvibe-shared, as the room and Live have it');
    const api = await h.http('GET', '/api/v1/archive/messages?scope=relay&platform=twitch&limit=20');
    assert.strictEqual(api.status, 200, api.text);
    assert.ok(api.body.messages.length >= 7);
    assert.ok(api.body.messages.every((m) => !('paid' in m)), 'chat.archive-message@1 is unchanged');
});

t('"Only paid lines" is a filter of its own, with words or without', async () => {
    const all = await h.http('GET', '/logs/search?paid=1');
    assert.strictEqual(all.status, 200);
    const said = saidOn(all.text);
    assert.deepStrictEqual(said.sort(), ['cheer for the clutch', 'five dollars for you', 'live was first', 'paid from openre', 'some euros'],
        'money and bits only: no gift or months alone, no plain line');
    assert.match(all.text, /<input type="checkbox" name="paid" value="1" checked> Only paid lines/);
    const words = await h.http('GET', '/logs/search?q=dollars&paid=1');
    assert.deepStrictEqual(saidOn(words.text), ['five dollars for you']);
    const none = await h.http('GET', '/logs/search?q=plain&paid=1');
    assert.match(none.text, /No public archived paid lines match/);
    const plain = await h.http('GET', '/logs/search');
    assert.match(plain.text, /Type words to search/, 'no words and no filter: nothing is asked');
    assert.match(plain.text, /<input type="checkbox" name="paid" value="1"> Only paid lines/);
});

t('the day\'s page counts its paid lines and never sums money over currencies', async () => {
    const page = await h.http('GET', `/logs/relay/twitch/paidch/${DAY}`);
    assert.match(page.text, /<span data-paid-count>3 paid lines this day\.<\/span>/, '$5.00, €12.50 and 500 bits: three lines');
    assert.doesNotMatch(page.text, /\$17|17\.50|total/i, 'no sum of money anywhere');
    const other = await h.http('GET', '/logs/relay/twitch/paidch/2026-12-29');
    assert.doesNotMatch(other.text, /data-paid-count/, 'a day with no paid line says nothing of it');
});

t('amount_minor reads by ISO 4217\'s minor units, where Intl differs too', () => {
    const chip = (amount_minor, currency) => paidLines.read({ paid: { kind: 'tip', amount_minor, currency } }).chip;
    assert.strictEqual(paidLines.digitsOf('IDR'), 2, 'Intl shows no cents for IDR; ISO 4217 has two');
    assert.match(chip(150000, 'IDR'), /^IDR\u00a01,500\.00$/);
    assert.match(chip(150000, 'HUF'), /^HUF\u00a01,500\.00$/);
    assert.match(chip(1500, 'IQD'), /^IQD\u00a01\.500$/, 'three for IQD, where Intl has none');
    assert.strictEqual(chip(1000, 'JPY'), '¥1,000');
    assert.match(chip(12345, 'CLF'), /^CLF\u00a01\.2345$/);
    assert.match(chip(99999999999999, 'USD'), /^\$999,999,999,999\.99$/, 'a large amount is never rounded');
    assert.strictEqual(chip(7, 'USD'), '$0.07');
});

t.run(async () => { if (h && h.close) await h.close(); });
