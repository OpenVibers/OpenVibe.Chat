'use strict';
/**
 * A paid line from OpenRestream (openre.chat.message `paid`, `gift`, `member_months`; openvibe-contracts PR #665) is kept
 * with the line as the platform reported it (openvibe-shared/ov-relay-lines.js shape, server/chat/openre-lines.js), goes to the room with it, and the page
 * draws its amount (openvibe-shared/ov-relay-lines.js paid(), server/web/pages.js):
 *
 *   - money is an amount in the currency's minor unit and an ISO 4217 code, both or none; bits are a count and never money;
 *     a gift is how many (never to whom); months are 1..1200. Anything else is left out, and the line still goes out
 *   - the amount reads as the writer's currency: $5.00, ¥1,000, 500 bits; five tiers are three steps
 *   - nothing is granted for it: the line is an ordinary chat line
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');
const paidLines = require('openvibe-shared/ov-relay-lines');

const t = suite('openre-paid-lines');
const SECRET = 'q'.repeat(64);
const STD = `std_${ids.ulid()}`, SES = `ses_${ids.ulid()}`;
let h, room, seq = 0, n = 0;

function deliver(type, payload, subject) {
    const event = { event_id: ids.newId('event'), event_type: type, version: 1, source: 'openre', actor: { type: 'service', id: 'openre' },
        timestamp: new Date().toISOString(), priority: 'low', visibility: 'internal', subject, payload };
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
}
function say(text, extra = {}, platform = 'youtube') {
    const id = `paid-${++n}`;
    return deliver('openre.chat.message', { session_id: SES, stream_id: STD, destination_id: `dst_${ids.ulid()}`, platform, room: 'paidroom', id, text,
        emotes: [], reply_to: null, born_at: new Date().toISOString(), echo: false,
        writer: { id: 'w-1', login: 'sam', name: 'Sam', color: null, picture: null, owner: false, badges: [] }, ...extra }, { type: 'chat_line', id: `${platform}:${id}` });
}
const metaOf = async (text) => {
    const row = await h.db.get('SELECT metadata FROM chat_messages WHERE message = ? AND is_deleted = 0', [text]);
    assert.ok(row, `${text} is a line`);
    return row.metadata ? JSON.parse(row.metadata) : null;
};

t('boot: a live stream that OpenRestream reads', async () => {
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, CHAT_OPENRE_LINES: 'on' } });
    const streamer = h.addUser('paidstreamer', { role: 'streamer' });
    const viewer = h.addUser('paidviewer');
    const channel = h.addChannel(streamer.id);
    const streamId = h.addStream(streamer.id, channel, { managed: { id: 93, slug: 'main', title: 'Main' } });
    await h.ctx.sync();
    room = await h.ws({ token: viewer.token, stream: streamId });
    room.sendJson({ type: 'join', streamId, token: viewer.token });
    await room.next((m) => m.type === 'auth');
    const s = await deliver('openre.session.started', { session_id: SES, stream_id: STD, owner: { type: 'user', id: 'usr_01J9ANN0000000000000000AAA' },
        external_refs: [{ service: 'live', type: 'managed_stream', id: '93', label: null }] }, { type: 'ingest_session', id: SES, revision: 1 });
    assert.strictEqual(s.body.outcome, 'noted', s.text);
});

t('only the contract\'s shapes are kept', () => {
    assert.deepStrictEqual(paidLines.shape({ paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD', tier: 2 } }), { paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD', tier: 2 } });
    assert.deepStrictEqual(paidLines.shape({ paid: { kind: 'bits', bits: 500 } }), { paid: { kind: 'bits', bits: 500 } });
    assert.deepStrictEqual(paidLines.shape({ gift: { count: 10, tier: 1, to: ['a'] }, member_months: 14 }), { gift: { count: 10, tier: 1 }, member_months: 14 }, 'never to whom');
    assert.deepStrictEqual(paidLines.shape({ paid: { kind: 'rant', amount_minor: 500, currency: 'USD', tier: 9 } }), { paid: { kind: 'rant', amount_minor: 500, currency: 'USD' } }, 'a tier out of range is dropped');
    for (const bad of [
        { paid: { kind: 'super_chat', amount_minor: 500 } },                       // no currency
        { paid: { kind: 'super_chat', currency: 'USD' } },                         // no amount
        { paid: { kind: 'tip', amount_minor: 5.5, currency: 'USD' } },             // not whole
        { paid: { kind: 'tip', amount_minor: 0, currency: 'USD' } },
        { paid: { kind: 'tip', amount_minor: 500, currency: 'usd' } },             // not ISO 4217's shape
        { paid: { kind: 'bits', bits: 500, amount_minor: 500, currency: 'USD' } }, // bits are never money
        { paid: { kind: 'points', amount_minor: 500, currency: 'USD' } },
        { gift: { count: 10001 } }, { gift: { count: 0 } }, { member_months: 1201 }, { member_months: '14' }, {},
    ]) assert.strictEqual(paidLines.shape(bad), null, JSON.stringify(bad));
});

t('the amount reads in the writer\'s currency, five tiers in three steps', () => {
    const r = (paid, more) => paidLines.read({ paid, ...more });
    assert.strictEqual(r({ kind: 'super_chat', amount_minor: 500, currency: 'USD' }).chip, '$5.00');
    assert.strictEqual(r({ kind: 'super_chat', amount_minor: 1000, currency: 'JPY' }).chip, '¥1,000');
    assert.match(r({ kind: 'tip', amount_minor: 1500, currency: 'KWD' }).chip, /^KWD\u00a01\.500$/, 'three minor digits, kept on one line');
    // The largest amount the shape keeps reads to its last cent: not the .90 a division by 100 gives.
    assert.strictEqual(r({ kind: 'tip', amount_minor: Number.MAX_SAFE_INTEGER, currency: 'USD' }).chip, '$90,071,992,547,409.91');
    assert.strictEqual(r({ kind: 'tip', amount_minor: 5, currency: 'USD' }).chip, '$0.05');
    assert.match(r({ kind: 'tip', amount_minor: 1, currency: 'KWD' }).chip, /^KWD\u00a00\.001$/);
    assert.strictEqual(r({ kind: 'bits', bits: 500 }).chip, '500 bits');
    assert.strictEqual(r({ kind: 'bits', bits: 1 }).chip, '1 bit');
    assert.strictEqual(r({ kind: 'rant', amount_minor: 500, currency: 'USD' }).kind, 'Rant');
    assert.deepStrictEqual([undefined, 1, 2, 3, 4, 5].map((tier) => r({ kind: 'bits', bits: 5, tier }).step), [1, 1, 1, 2, 3, 3]);
    assert.strictEqual(paidLines.read({ gift: { count: 10 } }).note, 'gifted 10 subs');
    assert.strictEqual(paidLines.read({ gift: { count: 1 }, member_months: 14 }).note, 'gifted 1 sub · member for 14 months');
    assert.deepStrictEqual(paidLines.read(JSON.stringify({ member_months: 1 })), { chip: '', kind: '', step: 1, note: 'member for 1 month' });
    assert.strictEqual(paidLines.read({ translation: { text: 'x' } }), null, 'an ordinary line is not paid');
    assert.match(paidLines.read({ paid: { kind: 'tip', amount_minor: 500, currency: 'XYZ' } }).chip, /^XYZ\u00a05\.00$/, 'a code without a symbol shows its letters, never another currency');
    assert.strictEqual(paidLines.read({ paid: { kind: 'tip', amount_minor: 500, currency: 'US' } }), null, 'no code, no amount');
});

t('a paid line keeps what was paid, and the room gets it with the line', async () => {
    const r = await say('thanks for the stream', { paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD', tier: 2 } });
    assert.strictEqual(r.body.outcome, 'shown', r.text);
    assert.deepStrictEqual(await metaOf('thanks for the stream'), { paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD', tier: 2 } });
    const frame = await room.next((m) => m.type === 'chat' && m.message === 'thanks for the stream');
    assert.deepStrictEqual(frame.metadata, { paid: { kind: 'super_chat', amount_minor: 500, currency: 'USD', tier: 2 } });
    assert.strictEqual(frame.message_type, 'chat', 'an ordinary chat line: nothing is granted for it');
});

t('a gift and a membership are kept; a shape the contract does not have leaves the line as it was', async () => {
    assert.strictEqual((await say('ten for the room', { gift: { count: 10 } }, 'twitch')).body.outcome, 'shown');
    assert.deepStrictEqual(await metaOf('ten for the room'), { gift: { count: 10 } });
    assert.strictEqual((await say('fourteen months', { member_months: 14 }, 'twitch')).body.outcome, 'shown');
    assert.deepStrictEqual(await metaOf('fourteen months'), { member_months: 14 });
    assert.strictEqual((await say('bits as money', { paid: { kind: 'bits', bits: 100, amount_minor: 100, currency: 'USD' } }, 'twitch')).body.outcome, 'shown');
    assert.strictEqual(await metaOf('bits as money'), null);
    assert.strictEqual((await say('a plain line')).body.outcome, 'shown');
    assert.strictEqual(await metaOf('a plain line'), null);
});

t('Global\'s page draws the amount before the words, the gift and months as a note', async () => {
    assert.strictEqual((await say('big one', { paid: { kind: 'super_chat', amount_minor: 1000, currency: 'JPY', tier: 5 } })).body.outcome, 'shown');
    const page = await h.http('GET', '/');
    assert.strictEqual(page.status, 200);
    const row = (text) => (page.text.match(new RegExp(`<li class="oc-msg[^"]*"[^>]*>(?:(?!</li>).)*${text}`, 's')) || [''])[0];
    assert.match(row('thanks for the stream'), /^<li class="oc-msg ovln-paid ovln-paid--1" style="--pc:#ff0000"/);
    assert.match(row('thanks for the stream'), /<span class="oc-text ovln-words"><span class="ovln-chip" title="Super Chat">\$5\.00<\/span>thanks for the stream/);
    assert.match(row('big one'), /ovln-paid--3.*<span class="ovln-chip" title="Super Chat">¥1,000<\/span>big one/s);
    assert.match(row('ten for the room'), /<span class="oc-text"><span class="ovln-note">gifted 10 subs<\/span>ten for the room/);
    assert.match(row('ten for the room'), /^<li class="oc-msg" data-id/, 'a gift is a quiet note, not a paid ground');
    assert.match(row('fourteen months'), /<span class="ovln-note">member for 14 months<\/span>/);
    assert.match(row('a plain line'), /^<li class="oc-msg" data-id/);
    assert.doesNotMatch(row('a plain line'), /ovln-/);
    assert.match(page.text, /<script src="\/shared\/ov-relay-lines\.js\?v=[^"]+" defer><\/script>\s*<script src="\/web\/chat-history\.js/, 'the browser reads it before chat.js');
    assert.match(page.text, /<link rel="stylesheet" href="\/shared\/ov-relay-lines\.css\?v=[^"]+">/, 'with its look');
    assert.strictEqual((await h.http('GET', '/web/paid-lines.js')).status, 404, 'the old copy is gone');
});

t('a channel\'s room serves the amount and loads the browser\'s drawing before its own script', async () => {
    const page = await h.http('GET', '/channel/paidstreamer');
    assert.strictEqual(page.status, 200, page.text.slice(0, 200));
    const row = (text) => (page.text.match(new RegExp(`<li class="oc-msg[^"]*"[^>]*>(?:(?!</li>).)*${text}`, 's')) || [''])[0];
    assert.match(row('thanks for the stream'), /^<li class="oc-msg ovln-paid ovln-paid--1" style="--pc:#ff0000"/);
    assert.match(row('thanks for the stream'), /<span class="ovln-chip" title="Super Chat">\$5\.00<\/span>thanks for the stream/);
    assert.match(page.text, /<script src="\/shared\/ov-relay-lines\.js\?v=[^"]+" defer><\/script>\s*<script src="\/web\/relay-platforms\.js\?v=[^"]+" defer><\/script>\s*<script src="\/web\/channel-embed\.js/,
        'channel-embed.js draws a live and a backfilled line with window.OVRelayLines');
    assert.match(page.text, /<link rel="stylesheet" href="\/shared\/ov-relay-lines\.css\?v=[^"]+">/, 'with its look');
});

t.run(async () => { if (room) room.close(); if (h && h.close) await h.close(); });
