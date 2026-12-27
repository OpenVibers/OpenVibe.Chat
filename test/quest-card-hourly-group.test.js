'use strict';
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');
const t = suite('quest-card-hourly-group');
const SECRET = 'q'.repeat(64);
let h, person, first, group;
const event = (at) => {
    const completion = `qcp_${ids.ulid()}`;
    return { event_id: ids.newId('event'), event_type: 'quest.completed', version: 1, source: 'quest', visibility: 'public',
        actor: { type: 'user', id: person }, subject: { type: 'achievement', id: group }, timestamp: at,
        payload: { person, completion_id: completion, completed_at: at, group_id: `${person}~${Math.floor(Date.parse(at) / 3600000)}`,
            achievement: { id: completion, kind: 'quest', title: 'Go live', url: 'https://openvibe.quest/quests/go-live', image: null, rewards: ['25 XP', 'Badge: On air'] } } };
};
const deliver = (ev) => { const raw = JSON.stringify({ event: ev, seq: 1 }); return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', ...signDeliveryHeaders(raw, SECRET) } }); };
t('first completion creates one global announcement and replay does not add another', async () => {
    h = await boot({ env: { CHAT_EVENTS_SECRET: SECRET, EVENTS_URL: '' } });
    person = ids.newId('user'); h.addUser('quester', { subject_id: person }); await h.ctx.sync();
    const at = new Date().toISOString(); group = `${person}~${Math.floor(Date.parse(at) / 3600000)}`;
    first = event(at);
    const response = await deliver(first);
    assert.strictEqual(response.status, 200, response.text);
    assert.strictEqual(response.body.outcome, 'announced', response.text);
    assert.strictEqual((await deliver(first)).body.duplicate, true);
});
t('more quests in that hour update the same row and preserve the canonical reply reference', async () => {
    const before = await h.db.get('SELECT * FROM chat_messages WHERE achievement_group = ?', [group]);
    const response = await deliver(event(first.timestamp));
    assert.strictEqual(response.body.outcome, 'folded', response.text);
    const rows = await h.db.all('SELECT * FROM chat_messages WHERE achievement_group = ?', [group]);
    assert.strictEqual(rows.length, 1); assert.strictEqual(rows[0].id, before.id);
    const card = JSON.parse(rows[0].metadata).card;
    assert.strictEqual(card.achievements.length, 2);
    assert.strictEqual(card.id, `f:quest:achievement:${group}`);
    assert.strictEqual(rows[0].is_global, 1);
    const projected = require('../server/chat/public-rows').sanitizePublicMetadata(rows[0].metadata);
    assert.strictEqual(projected.card.id, card.id, 'public history retains the canonical discussion ref');
    assert.strictEqual(projected.card.achievements.length, 2);
    const view = require('../server/web/event-cards');
    const html = view.cardHtml(view.eventOf({ ...rows[0], metadata: JSON.stringify(projected) }));
    assert.ok(html.includes('data-ov-achievement-card'), 'Global server rendering uses the Shared card host');
    assert.ok(html.includes('Go live'), 'quest details survive server rendering');
    const later = new Date(Date.parse(first.timestamp) + 3600000).toISOString();
    assert.strictEqual((await deliver(event(later))).body.outcome, 'announced');
    assert.strictEqual((await h.db.all('SELECT id FROM chat_messages WHERE achievement_group IS NOT NULL')).length, 2);
});
t.run(async () => { if (h) await h.close(); });
