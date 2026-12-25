'use strict';
/**
 * "Private: only I see them" for a person's AI notes, beside off (and delete). Public stays the default, also for a settings row
 * made before the choice existed. Private notes vanish from every public read (the name card /api/chat/ai/user/:id, the channel
 * timeline /api/chat/ai/timeline/:name, the people API Live's search and AI read as a stranger) and the channel's owner too,
 * while the person still reads them; public again brings them back; off deletes them. A lookup that fails shows nothing.
 * Run as a stranger, as the channel's owner and as the person, over HTTP.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('person-notes-private');
const SITE = 'https://openvibe.chat';
let h, db, person, channel, stranger;
const cookie = (u) => ({ cookie: `ov_token=${u.token}` });
const form = (u, fields, extra = {}) => ({ headers: { ...cookie(u), 'content-type': 'application/x-www-form-urlencoded', origin: SITE, ...extra }, raw: new URLSearchParams(fields).toString() });
const post = async (path, opts) => {
    const r = await fetch(`${h.base}${path}`, { method: 'POST', headers: opts.headers, body: opts.raw, redirect: 'manual' });
    return { status: r.status, loc: r.headers.get('location') || '' };
};

// What each public place answers to `who` (a user, or null for a stranger).
async function seen(who) {
    const token = who ? who.token : undefined;
    const card = await h.http('GET', `/api/chat/ai/user/${person.id}`, { token });
    const timeline = await h.http('GET', `/api/chat/ai/timeline/${person.username}`, { token });
    const notes = await h.http('GET', `/api/v1/people/${person.username}/memory?channel=${channel.username}`, { token });
    for (const r of [card, timeline, notes]) assert.strictEqual(r.status, 200, r.text);
    assert.match(card.headers.get('cache-control') || '', /private/, 'an answer that depends on the viewer is never shared by a cache');
    return { card: !!card.body.insight, timeline: !!timeline.body.chatInsight, notes: notes.body.entries.length > 0, visibility: notes.body.visibility };
}
const none = { card: false, timeline: false, notes: false };
const all = { card: true, timeline: true, notes: true };
const pick = (s) => ({ card: s.card, timeline: s.timeline, notes: s.notes });

async function makeNotes() {
    await db.upsertChatAiSummary({
        scope: 'user', subject_id: person.id, window: 'rolling',
        overview: JSON.stringify({ today: 'talked about the game', alltime: 'a regular', has_24h: true }), timeline_json: '[]', message_count: 9,
    });
    await db.run(`INSERT INTO person_chat_memory (user_id, channel_user_id, level, period_start, summary, message_count, last_message_id)
        VALUES (?, ?, 'day', '2026-12-20', 'Talked about the game.', 4, 1) ON CONFLICT DO NOTHING`, [person.id, channel.id]);
}

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    db = require('../server/db/database');
    person = h.addUser('notesperson', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C1' });
    channel = h.addUser('noteschannel', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C2' });
    stranger = h.addUser('notesstranger', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C3' });
    h.consent.allowed.add(person.subject_id);
    await h.ctx.sync();
    await makeNotes();
});

t('public is the default, also for a settings row made before the choice', async () => {
    assert.deepStrictEqual(pick(await seen(null)), all);
    // A row as the release before this one wrote it: no private_notes value of its own.
    await db.run('INSERT INTO person_chat_memory_settings (user_id, opted_out, resume_after_id) VALUES (?, 0, 0)', [person.id]);
    assert.deepStrictEqual(pick(await seen(null)), all);
    const page = await fetch(`${h.base}/settings`, { headers: cookie(person) }).then((r) => r.text());
    assert.match(page, /name="ai_notes" value="public" checked/);
    assert.match(page, /Private: only I see them/);
});

t('private: strangers, the channel owner, Live (no token) see nothing; the person sees all', async () => {
    const r = await post('/settings/ai-notes', form(person, { ai_notes: 'private' }));
    assert.strictEqual(r.status, 303);
    assert.match(r.loc, /saved=1/);
    assert.deepStrictEqual(pick(await seen(null)), none, 'a stranger (and Live, which reads without a token)');
    assert.deepStrictEqual(pick(await seen(stranger)), none, 'a signed-in stranger');
    assert.deepStrictEqual(pick(await seen(channel)), none, 'the channel owner');
    const own = await seen(person);
    assert.deepStrictEqual(pick(own), all, 'the person still reads them');
    assert.strictEqual(own.visibility, 'private');
    assert.ok(await db.get("SELECT 1 FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ?", [person.id]), 'private keeps the notes');
    const page = await fetch(`${h.base}/settings`, { headers: cookie(person) }).then((r) => r.text());
    assert.match(page, /name="ai_notes" value="private" checked/);
});

t('a failed lookup is not read as public', async () => {
    const real = db.get;
    db.get = async (sql, params) => { if (/private_notes/.test(sql)) throw new Error('database away'); return real(sql, params); };
    try {
        const card = await h.http('GET', `/api/chat/ai/user/${person.id}`);
        assert.ok(!(card.body && card.body.insight), card.text);
        const timeline = await h.http('GET', `/api/chat/ai/timeline/${person.username}`);
        assert.ok(!(timeline.body && timeline.body.chatInsight), timeline.text);
        const notes = await h.http('GET', `/api/v1/people/${person.username}/memory?channel=${channel.username}`);
        assert.ok(!(notes.body && notes.body.entries && notes.body.entries.length), notes.text);
        const page = await fetch(`${h.base}/settings`, { headers: cookie(person) }).then((r) => r.text());
        assert.doesNotMatch(page, /name="ai_notes"/, 'the choice shows as unavailable, not as one of the three');
        assert.match(page, /Your AI notes<small>We could not check/);
    } finally { db.get = real; }
});

t('the form refuses strangers, other sites and a bad choice', async () => {
    const anon = await post('/settings/ai-notes', { headers: { 'content-type': 'application/x-www-form-urlencoded', origin: SITE }, raw: 'ai_notes=public' });
    assert.ok(anon.loc.includes('/auth/login'), 'no account: sent to sign in, nothing saved');
    const cross = await post('/settings/ai-notes', form(person, { ai_notes: 'public' }, { origin: 'https://evil.test' }));
    assert.strictEqual(cross.status, 403);
    const bad = await post('/settings/ai-notes', form(person, { ai_notes: 'friends' }));
    assert.match(bad.loc, /error=/);
    assert.deepStrictEqual(pick(await seen(null)), none, 'still private');
});

t('the API: only the person, and public brings the notes back', async () => {
    const other = await h.http('PUT', `/api/v1/people/${person.username}/memory/preferences`, { token: stranger.token, body: { visibility: 'public' } });
    assert.strictEqual(other.status, 403);
    const bad = await h.http('PUT', `/api/v1/people/${person.username}/memory/preferences`, { token: person.token, body: { visibility: 'friends' } });
    assert.strictEqual(bad.status, 400);
    const twice = await Promise.all([1, 2].map(() => h.http('PUT', `/api/v1/people/${person.username}/memory/preferences`, { token: person.token, body: { visibility: 'public' } })));
    for (const r of twice) assert.strictEqual(r.status, 200, r.text);
    assert.deepStrictEqual(pick(await seen(null)), all);
});

t('off deletes them; private after off starts empty and stays private', async () => {
    const off = await post('/settings/ai-notes', form(person, { ai_notes: 'off' }));
    assert.match(off.loc, /saved=1/);
    assert.deepStrictEqual(pick(await seen(person)), none, 'deleted, for the person too');
    assert.strictEqual((await seen(person)).visibility, 'off');
    await post('/settings/ai-notes', form(person, { ai_notes: 'private' }));
    assert.strictEqual((await seen(person)).visibility, 'private');
    await makeNotes(); // the job writes again
    assert.deepStrictEqual(pick(await seen(null)), none);
    assert.deepStrictEqual(pick(await seen(person)), all);
});

t('close', async () => { await h.close(); });

t.run();
