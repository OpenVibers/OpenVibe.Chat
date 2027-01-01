'use strict';
/**
 * "Show chat in my language" (server/chat/reader-translate.js, POST /api/chat/translations): a public line of any platform
 * in the reader's language, kept once for each language; names, links and emotes never go to the model and come back as
 * they were; short common lines and chat words without a model; a model only where the streamer turned it on, within the
 * stream's budget, the cheap model first. Never a line Global holds back; a kept translation only while the streamer's
 * switch is on. The same answer for a service (POST /internal/chat/translations, chat.translation.read: OpenRestream).
 * Off unless CHAT_READER_TRANSLATION=1. OpenVibe.AI is a fake here.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('reader-translate');
let h, db, aiClient, host, other, ann, mod, chanA, streamA, streamB;
const calls = [];
// The model stand-in: "[<lang>] <what it was given>", so a test sees what went out. The cheap model loses the ⟦n⟧ of a
// line with "perdido" in it (the standard one does not).
const fakeAi = { runs: { create: async (workflow, input) => {
    const user = input.messages.find((m) => m.role === 'user').content;
    const lang = /into (\w+)\./.exec(input.messages[0].content)[1];
    calls.push({ workflow, model: input.model || null, user, lang });
    const content = workflow === 'ai.complete' && /perdido/.test(user) ? user.replace(/⟦\d+⟧/g, '') : `[${lang}] ${user}`;
    return { run: { status: 'succeeded', output: { choices: [{ message: { content } }] } } };
} } };
const say = async (words, { stream = null, owner = null, platform = null, username = 'viewer', meta = null } = {}) => (await db.get(
    `INSERT INTO chat_messages (stream_id, channel_user_id, user_id, username, message, message_type, is_global, source_platform, metadata)
     VALUES (?, ?, NULL, ?, ?, 'chat', 0, ?, ?) RETURNING id`, [stream, owner, username, words, platform, meta && JSON.stringify(meta)])).id;
const ask = async (lineIds, lang = 'en', token) => {
    const r = await h.http('POST', '/api/chat/translations', { token, body: { lang, ids: lineIds } });
    assert.strictEqual(r.status, 200, r.text);
    return Object.fromEntries(r.body.translations.map((x) => [x.id, x.text]));
};

t('off unless the operator turns it on', () => {
    const r = spawnSync(process.execPath, ['-e', "delete process.env.CHAT_READER_TRANSLATION; console.log(require('./server/config').readerTranslation.enabled)"],
        { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
    assert.strictEqual(r.stdout.trim().split('\n').pop(), 'false', r.stderr);
});

t('boot', async () => {
    h = await boot({ env: { CHAT_READER_TRANSLATION: '1', CHAT_READER_TRANSLATIONS_PER_STREAM: '5' } });
    db = h.db;
    aiClient = require('../server/ai/client');
    aiClient._setClient(fakeAi);
    host = h.addUser('hostess', { subject: ids.newId('user'), role: 'streamer' });
    other = h.addUser('hidden', { subject: ids.newId('user'), role: 'streamer' });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    mod = h.addUser('moddy', { subject: ids.newId('user') });
    for (const u of [host, other, ann, mod]) await h.ctx.upsertUser(h.live.users.get(u.id));
    chanA = h.addChannel(host.id, { moderators: [mod.id] });
    streamA = h.addStream(host.id, chanA);
    streamB = h.addStream(other.id, h.addChannel(other.id));
    h.live.streams.get(streamB).unlisted = 1;
    await h.ctx.sync();
    await db.run('INSERT INTO channel_moderators (channel_id, user_id, added_by) VALUES (?, ?, ?)', [chanA, mod.id, host.id]);
});

t('without a model: chat words, names, links and emotes, a common short line, the translation Live made', async () => {
    const gg = await say('gg KEKW', { stream: streamA, owner: host.id });
    const link = await say('@ann https://openvibe.live/@hostess', { stream: streamA, owner: host.id });
    const merci = await say('Merci !!', { stream: streamA, owner: host.id, platform: 'kick', username: 'kick:juan' });
    const hola = await say('hola', { stream: streamA, owner: host.id });
    const made = await say('das ist super', { stream: streamA, owner: host.id, meta: { translation: { from: 'de', to: 'en', text: 'that is great' } } });
    const global = await say('qué tal la vida');   // Global's own line: no budget unless the operator gives Global one
    const got = await ask([gg, link, merci, hola, made, global]);
    assert.deepStrictEqual(got, { [merci]: 'Thanks!!', [hola]: 'hi', [made]: 'that is great' });
    assert.deepStrictEqual(await ask([hola], 'es'), {}, 'already in the reader\'s language');
    assert.strictEqual(calls.length, 0, 'no model was asked');
});

t('a model only where the streamer turned it on: the owner\'s switch, off at first', async () => {
    const line = await say('Qué partida PogChamp, mira https://ex.am/ple @ann', { stream: streamA, owner: host.id, platform: 'twitch', username: 'twitch:luz' });
    assert.deepStrictEqual(await ask([line]), {});
    assert.strictEqual(calls.length, 0);
    const byMod = await h.http('PUT', `/api/chat/channels/${chanA}/moderation`, { token: mod.token, body: { reader_translation: true } });
    assert.strictEqual(Number(byMod.body.settings.reader_translation), 0, `a moderator cannot: ${byMod.text}`);
    const on = await h.http('PUT', `/api/chat/channels/${chanA}/moderation`, { token: host.token, body: { reader_translation: true } });
    assert.strictEqual(Number(on.body.settings.reader_translation), 1, on.text);
    const internal = await h.http('GET', `/internal/moderation/channels/${chanA}`, { token: h.serviceToken(['chat.moderation.read']) });
    assert.ok(internal.status === 200 && !('reader_translation' in internal.body.settings), 'the contract read stays as it is');

    // An anon reads it too; emotes, the link and the name never went to the model and came back as they were.
    assert.deepStrictEqual(await ask([line]), { [line]: '[English] Qué partida PogChamp, mira https://ex.am/ple @ann' });
    assert.deepStrictEqual(calls.map((c) => [c.workflow, c.model, c.user]), [['ai.complete', 'openvibe/cheapest', 'Qué partida ⟦1⟧, mira ⟦2⟧ ⟦3⟧']], 'the cheap model first');

    // Kept: the next reader (signed in) pays nothing; another language is its own.
    assert.deepStrictEqual(await ask([line], 'en', ann.token), { [line]: '[English] Qué partida PogChamp, mira https://ex.am/ple @ann' });
    assert.strictEqual(calls.length, 1);
    assert.match((await ask([line], 'fr-CA'))[line], /^\[French\] /);
    assert.strictEqual(calls.length, 2);
});

t('an answer that lost a name goes to the standard model; an edited line is asked again; a gone line is not', async () => {
    const lost = await say('lo he perdido todo @ann', { stream: streamA, owner: host.id });
    assert.deepStrictEqual(await ask([lost]), { [lost]: '[English] lo he perdido todo @ann' });
    assert.deepStrictEqual(calls.slice(2).map((c) => c.workflow), ['ai.complete', 'chat.member.turn']);
    await db.run('UPDATE chat_messages SET message = ?, edited_at = ov_now() WHERE id = ?', ['ahora sí lo tengo', lost]);
    assert.deepStrictEqual(await ask([lost]), { [lost]: '[English] ahora sí lo tengo' });
    assert.strictEqual(calls.length, 5, 'the new words, not the old translation');
    await db.run('UPDATE chat_messages SET is_deleted = 1 WHERE id = ?', [lost]);
    assert.deepStrictEqual(await ask([lost]), {});
    await db.run('DELETE FROM chat_messages WHERE id = ?', [lost]);
    assert.strictEqual((await db.all('SELECT 1 FROM chat_line_translations WHERE message_id = ?', [lost])).length, 0, 'its translations go with it');
});

const PARTIDA = '[English] Qué partida PogChamp, mira https://ex.am/ple @ann';
const keptLine = async () => Number((await db.get("SELECT id FROM chat_messages WHERE message LIKE 'Qué partida%'")).id);
const internal = (body, token = h.serviceToken(['chat.translation.read'], { sub: 'svc:openrestream' })) =>
    h.http('POST', '/internal/chat/translations', { token, body });

t('a line Global holds back is not translated for anybody who asks by its id', async () => {
    const line = await keptLine();
    const merci = await say('Merci !!', { stream: streamA, owner: host.id });
    assert.deepStrictEqual(await ask([line, merci]), { [line]: PARTIDA, [merci]: 'Thanks!!' });
    await db.run("UPDATE chat_messages SET held = 'word' WHERE id IN (?, ?)", [line, merci]);
    assert.deepStrictEqual(await ask([line, merci]), {}, 'neither the kept one nor the phrasebook');
    assert.deepStrictEqual((await internal({ lang: 'en', ids: [line, merci] })).body.translations, [], 'nor for a service');
    // What somebody who moderates let through is a public line again.
    await db.run("UPDATE chat_messages SET held = 'ok' WHERE id IN (?, ?)", [line, merci]);
    assert.deepStrictEqual(await ask([line, merci]), { [line]: PARTIDA, [merci]: 'Thanks!!' });
    assert.strictEqual(calls.length, 5, 'no model was asked');
});

t('a kept translation is answered only while the streamer\'s switch is on', async () => {
    const line = await keptLine();
    const off = await h.http('PUT', `/api/chat/channels/${chanA}/moderation`, { token: host.token, body: { reader_translation: false } });
    assert.strictEqual(Number(off.body.settings.reader_translation), 0, off.text);
    assert.deepStrictEqual(await ask([line]), {});
    assert.deepStrictEqual((await internal({ lang: 'en', ids: [line] })).body.translations, []);
    const hola = await say('Hola!', { stream: streamA, owner: host.id });
    assert.deepStrictEqual(await ask([hola]), { [hola]: 'Hi!' }, 'the phrasebook needs no switch');
    await h.http('PUT', `/api/chat/channels/${chanA}/moderation`, { token: host.token, body: { reader_translation: true } });
    assert.deepStrictEqual(await ask([line]), { [line]: PARTIDA }, 'on again: the kept one, nothing paid again');
    assert.strictEqual(calls.length, 5);
});

t('POST /internal/chat/translations: a service token with chat.translation.read, the same answer', async () => {
    const line = await keptLine();
    const got = await internal({ lang: 'en-GB', ids: [line] });
    assert.strictEqual(got.status, 200, got.text);
    assert.deepStrictEqual(got.body, { ok: true, lang: 'en', translations: [{ id: line, text: PARTIDA }] });
    assert.strictEqual(got.headers.get('cache-control'), 'private, no-store');
    assert.strictEqual((await internal({ lang: 'en', ids: [line] }, null)).status, 401);
    assert.strictEqual((await internal({ lang: 'en', ids: [line] }, h.serviceToken(['chat.messages.read']))).status, 403);
    for (const body of [{ lang: 'en' }, { lang: 'xx', ids: [line] }, { lang: 'en', ids: [] }, { lang: 'en', ids: ['1'] },
        { lang: 'en', ids: Array.from({ length: 51 }, (_, i) => i + 1) }, { lang: 'en', ids: [line], stream_id: 1 }]) {
        assert.strictEqual((await internal(body)).status, 400, JSON.stringify(body).slice(0, 60));
    }
    assert.strictEqual(calls.length, 5);
});

t('a line in an unlisted stream is not read out; the stream\'s budget holds', async () => {
    await h.http('PUT', `/api/chat/channels/${h.live.streams.get(streamB).channel_id}/moderation`, { token: other.token, body: { reader_translation: true } });
    const hidden = await say('una línea secreta', { stream: streamB, owner: other.id });
    assert.deepStrictEqual(await ask([hidden]), {});
    assert.strictEqual(calls.length, 5);
    // Five model answers for this stream (CHAT_READER_TRANSLATIONS_PER_STREAM=5): they are spent.
    const late = await say('una más, por favor', { stream: streamA, owner: host.id });
    assert.deepStrictEqual(await ask([late]), {});
    assert.strictEqual(calls.length, 5);
    assert.strictEqual(Number((await db.get('SELECT used FROM chat_translation_budgets WHERE budget_key = ?', [`stream:${streamA}`])).used), 5);
});

t('a language is one the chat knows', async () => {
    assert.strictEqual((await h.http('POST', '/api/chat/translations', { body: { lang: 'not one', ids: [1] } })).status, 422);
    assert.strictEqual((await h.http('POST', '/api/chat/translations', { body: { lang: 'xx', ids: [1] } })).status, 422);
});

t('Global has the reader\'s switch, off until pressed; the original is one press away', async () => {
    const page = await (await fetch(`${h.base}/`)).text();
    assert.match(page, /<button type="button" class="oc-icon-btn oc-lang-btn" id="oc-lang" aria-pressed="false" aria-label="Show chat in my language"[^>]* data-langs="en es [^"]*" hidden>/);
    const js = fs.readFileSync(path.join(__dirname, '..', 'public/web/chat.js'), 'utf8');
    for (const words of ["'/api/chat/translations'", "'Show the original words'", "window.localStorage.getItem(LANG_KEY) === '1'", 'langForget(li); langAsk(li);']) assert.ok(js.includes(words), words);
});

t.run(async () => { if (aiClient) aiClient._setClient(null); if (h && h.close) await h.close(); });
