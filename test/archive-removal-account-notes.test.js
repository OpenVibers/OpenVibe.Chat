'use strict';
/**
 * A line from someone with an account, removed from the public log on request (server/archive/removal.js): that account's
 * AI notes go with it (the rolling profile and timeline, scope 'user', and the day/week/month records), the notes jobs never
 * read the removed line back in, a job that was writing while the removal came in keeps nothing, the person's own choice
 * (off, private) stays, and a forget that fails fails the removal.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-removal-account-notes');
let h, db, chatAi, aiClient, memory, author, other, quiet;
const AT = '2026-10-26T10:00:00.000Z';

const decide = (key, id) => h.http('POST', '/internal/chat/moderation', {
    token: h.serviceToken(['chat.moderation.write']),
    body: { key, action: 'archive-removal-decide', id, decision: 'remove', decided_by: 'mod1' },
});
async function line(id, user, message) {
    await db.run(`INSERT INTO chat_messages (id, user_id, username, subject_id, message, message_type, is_global, timestamp)
        VALUES (?, ?, ?, ?, ?, 'chat', 1, ?)`, [id, user.id, user.username, user.subject_id, message, AT]);
}
async function notes(user, text) {
    await db.upsertChatAiSummary({ scope: 'user', subject_id: user.id, window: 'rolling', overview: JSON.stringify({ today: text, alltime: text }),
        memory_json: text, timeline_json: '[]', message_count: 2, last_message_id: 1 });
    await db.addChatTimelineEvents('user', user.id, [{ ts: '2026-10-26 10:00:00', label: text }]);
    await db.run(`INSERT INTO person_chat_memory (user_id, channel_user_id, level, period_start, summary, message_count, last_message_id)
        VALUES (?, -1, 'day', '2026-10-26', ?, 2, 1)`, [user.id, text]);
}
async function notesOf(user) {
    return {
        summary: await db.getChatAiSummary('user', user.id, 'rolling'),
        timeline: await db.getChatTimelineEvents({ scope: 'user', subjectId: user.id, limit: 10 }),
        days: await db.all('SELECT summary FROM person_chat_memory WHERE user_id = ?', [user.id]),
    };
}
async function requestRemoval(ref) {
    const r = await fetch(`${h.base}/logs/m/${ref}/request-removal`, {
        method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ reason: 'about_me' }).toString(),
    });
    assert.strictEqual(r.status, 303, `request for ${ref}`);
    return Number((await db.get('SELECT id FROM archive_removal_requests WHERE ref = ?', [ref])).id);
}
// The AI answers the profile workflow and remembers what it was given to read.
function stubAi(onCall = null) {
    const read = [];
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        if (workflow === chatAi.WORKFLOW_PROFILE) read.push(...(input.messages || []).map((m) => m.text || m.message || JSON.stringify(m)));
        if (onCall) await onCall();
        return { run: { status: 'succeeded', output: { overview_24h: 'made again', overview_alltime: 'made again', memory: 'made again', timeline: [] } } };
    } } });
    return read;
}

t('boot', async () => {
    h = await boot({ env: { CHAT_ARCHIVE_PAGES: '1', CHAT_AI_ENABLED: '1', CHAT_PERSON_MEMORY_ENABLED: '1' } });
    db = require('../server/db/database');
    chatAi = require('../server/ai/chat-ai');
    aiClient = require('../server/ai/client');
    memory = require('../server/ai/person-memory');
    author = h.addUser('notesauthor', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C1' });
    other = h.addUser('notesother', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C2' });
    quiet = h.addUser('notesquiet', { subject: 'usr_01J8Z3Q4R5S6T7V8W9X0Y1Z2C3' });
    for (const u of [author, other, quiet]) h.consent.allowed.add(u.subject_id);
    await h.ctx.sync();
    await line(9501, author, 'an earlier line by the author');
    await line(9502, author, 'the orchid address line');
    await line(9503, other, 'a line by someone else');
    await line(9504, quiet, 'a line by someone with notes off');
});

t('removing an account\'s line deletes its AI notes; another account keeps its notes', async () => {
    await notes(author, 'notes quoting the orchid address');
    await notes(other, 'notes about someone else');
    await memory.setVisibility(author.id, 'private');
    const r = await decide('notes-remove-1', await requestRemoval('c9502'));
    assert.strictEqual(r.status, 200, r.text);
    const gone = await notesOf(author);
    assert.strictEqual(gone.summary, null, 'the rolling profile is gone');
    assert.deepStrictEqual(gone.timeline, [], 'the profile timeline is gone');
    assert.deepStrictEqual(gone.days, [], 'the day records are gone');
    assert.strictEqual(await memory.visibility(author.id), 'private', 'the person\'s own choice stays');
    const kept = await notesOf(other);
    assert.ok(kept.summary && kept.timeline.length === 1 && kept.days.length === 1, 'someone else\'s notes stay');
});

t('the notes job does not read the removed line back in; a new line is read alone', async () => {
    const read = stubAi();
    assert.strictEqual(await chatAi._refreshUser(author.id, 9502), false, 'nothing new to read: nothing made');
    assert.strictEqual(await db.getChatAiSummary('user', author.id, 'rolling'), null);
    const since = await db.getUsersNeedingChatAi({ threshold: 1, staleCutoffIso: '2099-01-01 00:00:00', sinceTs: '2000-01-01 00:00:00', limit: 50 });
    assert.ok(!since.some((c) => Number(c.uid) === author.id), 'the author is not picked again for the old lines');
    assert.ok(since.some((c) => Number(c.uid) === other.id), 'someone else still is');
    await line(9505, author, 'a new line after the removal');
    assert.strictEqual(await chatAi._refreshUser(author.id, 9505), true);
    const text = read.join(' | ');
    assert.ok(text.includes('a new line after the removal'), text);
    assert.ok(!text.includes('orchid') && !text.includes('an earlier line'), `only the new line was read: ${text}`);
});

t('a job that was writing while the removal came in keeps nothing', async () => {
    await line(9506, author, 'the second removed line');
    await db.run("DELETE FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ?", [author.id]);
    const id = await requestRemoval('c9506');
    let answered = null;
    stubAi(async () => { if (!answered) answered = await decide('notes-remove-race', id); });
    assert.strictEqual(await chatAi._refreshUser(author.id, 9506), false, 'the write is refused');
    assert.strictEqual(answered.status, 200, answered.text);
    assert.strictEqual(await db.getChatAiSummary('user', author.id, 'rolling'), null, 'no notes made from the removed line');
});

t('a day record the worker was writing while the removal came in is not kept', async () => {
    await line(9508, author, 'the third removed line');
    const id = await requestRemoval('c9508');
    let answered = null;
    aiClient._setClient({ runs: { create: async (workflow, input) => {
        if (!answered && JSON.stringify(input).includes('the third removed line')) answered = await decide('notes-remove-day', id);
        return { run: { status: 'succeeded', output: { summary: 'a day made from the removed line', topics: [], highlights: [], tone: '', catchphrases: [] } } };
    } } });
    await memory.tick();
    assert.ok(answered && answered.status === 200, answered ? answered.text : 'the worker read the line');
    assert.deepStrictEqual(await db.all('SELECT summary FROM person_chat_memory WHERE user_id = ?', [author.id]), [], 'no day record kept');
});

t('notes that were off stay off after a removal', async () => {
    await memory.setVisibility(quiet.id, 'off');
    const r = await decide('notes-remove-off', await requestRemoval('c9504'));
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(await memory.visibility(quiet.id), 'off');
});

t('a forget that fails fails the removal: the line stays and so do the notes', async () => {
    await line(9507, other, 'another line by someone else');
    const id = await requestRemoval('c9507');
    const real = memory.forgetRemovedLine;
    memory.forgetRemovedLine = async () => { throw new Error('stub: the notes could not be deleted'); };
    let r;
    try { r = await decide('notes-remove-fail', id); } finally { memory.forgetRemovedLine = real; }
    assert.ok(r.status >= 500, `answered ${r.status}`);
    assert.strictEqual((await db.get('SELECT archive_removed_at FROM chat_messages WHERE id = 9507')).archive_removed_at, null, 'the line is still in the log');
    assert.strictEqual((await db.get('SELECT status FROM archive_removal_requests WHERE id = ?', [id])).status, 'open', 'the request is still open');
    assert.ok(await db.getChatAiSummary('user', other.id, 'rolling'), 'the notes are still there, so nothing claims they are gone');
});

t('off on /settings while the profile job is writing: the job keeps nothing (the same lock as a removal)', async () => {
    await db.run("DELETE FROM chat_ai_summaries WHERE scope = 'user' AND subject_id = ?", [other.id]);
    // Off lands while the job's AI answers. Right after off deletes the profile, the job's write gets its turn; only then
    // does off finish.
    const realRun = db.run;
    let job = null, off = null, reached;
    const deleted = new Promise((resolve) => { reached = resolve; });
    db.run = async (sql, params) => {
        const r = await realRun(sql, params);
        if (/^DELETE FROM chat_ai_summaries WHERE scope = 'user'/.test(sql) && Number(params[0]) === other.id && job) { reached(); await job; }
        return r;
    };
    stubAi(async () => { if (!off) { off = memory.setVisibility(other.id, 'off'); await deleted; } });
    try {
        job = chatAi._refreshUser(other.id, 9507);
        assert.strictEqual(await job, false, 'the write is refused');
        await off;
    } finally { db.run = realRun; }
    assert.strictEqual(await memory.visibility(other.id), 'off');
    assert.strictEqual(await db.getChatAiSummary('user', other.id, 'rolling'), null, 'no profile kept after off');
});
