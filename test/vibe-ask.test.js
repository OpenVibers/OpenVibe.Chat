'use strict';
/**
 * Vibe answers a person through another service (server/chat/internal-vibe.js, capability chat.vibe.ask, contracts
 * 0.214.0): Bot's Vibe by voice. The question and Vibe's answer land in the person's own "Voice on <machine>" chat (one
 * per machine), the answer comes back as plain text to speak, it counts against their allowance, the same key answers
 * once, and a person Chat has not seen or the allowance spent is refused with why. Only a service token
 * holding the capability, from loopback, reaches it.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('vibe ask');
let h, ann, config, vibe;
const BOT = (cap = 'chat.vibe.ask') => h.serviceToken([cap], { sub: 'svc:bot' });
const DEVICE = 'dev_01JABCDEFGHJKMNPQRSTVWXYZ0';
const ask = (body, token = BOT(), headers = {}) => h.http('POST', '/internal/chat/vibe/ask', { token, body, headers });
const calls = [];

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat' } });
    require('../server/persona').afterAnswer = () => null;   // these count the answers' model calls; naming the chat is vibe-persona.test.js
    config = require('../server/config');
    vibe = require('../server/rooms/vibe');
    ann = h.addUser('ann', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    require('../server/ai/client')._setClient({
        runs: {
            create: async (workflow, input) => {
                calls.push({ workflow, input });
                return { run: { status: 'succeeded', output: { choices: [{ message: { content: '**Clear skies** after six. See [the forecast](https://example.org/w) for more:\n\n- around 12 °C\n- light wind' } }] } } };
            },
        },
    });
});

t('a question from a machine: kept in "Voice on <machine>", answered as plain text, counted', async () => {
    const subject = h.live.users.get(ann.id).subject_id;
    const before = await vibe.repliesToday({ id: ann.id });
    const r = await ask({ subject, text: 'what is the weather like this evening', source: { kind: 'voice', id: DEVICE, name: 'desk-pc' }, lang: 'en-US', idempotency_key: 'va-001' });
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.body.state, 'answered');
    assert.strictEqual(r.body.text, 'Clear skies after six. See the forecast for more:\naround 12 °C\nlight wind', 'Markdown and links off, for speech');
    assert.match(r.body.url, /^https:\/\/openvibe\.chat\/vibe\/v-[0-9a-f]{12}$/);
    const room = await h.db.get('SELECT * FROM rooms WHERE slug = ?', [r.body.chat]);
    assert.deepStrictEqual([room.name, room.assistant_source, Number(room.owner_id)], ['Voice on desk-pc', `voice:${DEVICE}`, ann.id]);
    const msgs = await h.db.all('SELECT message, ai_member_id FROM room_messages WHERE room_id = ? ORDER BY id', [room.id]);
    assert.deepStrictEqual(msgs.map((m) => (m.ai_member_id ? 'vibe' : m.message)), ['what is the weather like this evening', 'vibe'], 'the question and the answer, in their chat');
    assert.strictEqual(await vibe.repliesToday({ id: ann.id }), before + 1, 'it counts against their allowance');
    // A second question from the same machine goes to the same chat; another machine gets its own.
    const again = await ask({ subject, text: 'and tomorrow?', source: { kind: 'voice', id: DEVICE, name: 'desk-pc' }, idempotency_key: 'va-002' });
    assert.strictEqual(again.body.chat, r.body.chat);
    const other = await ask({ subject, text: 'hello', source: { kind: 'voice', id: 'dev_01JABCDEFGHJKMNPQRSTVWXYZ1', name: 'robot' } });
    assert.notStrictEqual(other.body.chat, r.body.chat);
});

t('the same key answers once: asked again, the first answer and no second model call', async () => {
    const subject = h.live.users.get(ann.id).subject_id;
    const before = calls.length;
    const r = await ask({ subject, text: 'what is the weather like this evening', source: { kind: 'voice', id: DEVICE, name: 'desk-pc' }, idempotency_key: 'va-001' });
    assert.strictEqual(r.body.state, 'answered');
    assert.match(r.body.url, /\/vibe\/v-/);
    assert.strictEqual(calls.length, before, 'no model call');
});

t('refused, with why: a person Chat has not seen, the allowance spent', async () => {
    const subject = h.live.users.get(ann.id).subject_id;
    const unknown = await ask({ subject: ids.newId('user'), text: 'hi', source: { kind: 'voice', id: DEVICE } });
    assert.deepStrictEqual([unknown.status, unknown.body.state, unknown.body.code], [200, 'refused', 'chat.vibe.unknown_person']);
    const keep = config.ai.vibeRepliesPerDay;
    config.ai.vibeRepliesPerDay = await vibe.repliesToday({ id: ann.id });
    try {
        const spent = await ask({ subject, text: 'one more', source: { kind: 'voice', id: DEVICE } });
        assert.deepStrictEqual([spent.body.state, spent.body.code], ['refused', 'chat.vibe.allowance']);
        assert.match(spent.body.text, /free answers/);
    } finally { config.ai.vibeRepliesPerDay = keep; }
});

t('only a service token with chat.vibe.ask, from loopback; bad bodies are refused', async () => {
    const subject = h.live.users.get(ann.id).subject_id;
    const body = { subject, text: 'hi', source: { kind: 'voice', id: DEVICE } };
    assert.strictEqual((await ask(body, null)).status, 401);
    assert.strictEqual((await ask(body, BOT('chat.ticket.write'))).status, 403, 'another capability');
    assert.strictEqual((await ask(body, BOT(), { 'x-forwarded-for': '203.0.113.9' })).status, 403, 'not through the proxy');
    for (const bad of [{ ...body, subject: 'ann' }, { ...body, text: '' }, { ...body, source: { kind: 'chat', id: DEVICE } }, { ...body, extra: 1 }]) {
        assert.strictEqual((await ask(bad)).status, 400, JSON.stringify(bad));
    }
});

t('CHAT_VIBE_VOICE_MAX_WORDS holds the spoken answer to its words, whatever the model wrote; the chat keeps it all', async () => {
    const subject = h.live.users.get(ann.id).subject_id;
    const long = `${'It will be dry and clear all evening. '.repeat(6)}Wind stays light from the west and nothing changes before morning at all.`;
    require('../server/ai/client')._setClient({ runs: { create: async () => ({ run: { status: 'succeeded', output: { choices: [{ message: { content: long } }] } } }) } });
    const words = (s) => s.split(/\s+/).filter(Boolean).length;
    const keep = config.ai.vibeVoiceMaxWords;
    try {
        assert.strictEqual(keep, 0, 'off unless the owner sets it');
        const whole = await ask({ subject, text: 'weather tonight in full', source: { kind: 'voice', id: DEVICE, name: 'desk-pc' }, idempotency_key: 'va-cap-off' });
        assert.strictEqual(whole.body.text, long.trim(), 'unset: the whole answer is spoken');

        config.ai.vibeVoiceMaxWords = 20;
        const r = await ask({ subject, text: 'weather tonight in short', source: { kind: 'voice', id: DEVICE, name: 'desk-pc' }, idempotency_key: 'va-cap-on' });
        assert.strictEqual(r.body.state, 'answered');
        const [said, rest] = r.body.text.split('\n');
        assert.ok(words(r.body.text) <= 20, `at most 20 words spoken, the notice too, got ${words(r.body.text)}`);
        assert.match(said, /evening\.$/, 'cut at the end of a sentence');
        assert.strictEqual(rest, 'The rest is in your Vibe chat.');
        const room = await h.db.get('SELECT id FROM rooms WHERE slug = ?', [r.body.chat]);
        const last = await h.db.get('SELECT message FROM room_messages WHERE room_id = ? AND ai_member_id IS NOT NULL ORDER BY id DESC LIMIT 1', [room.id]);
        assert.strictEqual(last.message, long, 'the whole answer stays in their Vibe chat');
        const again = await ask({ subject, text: 'weather tonight in short', source: { kind: 'voice', id: DEVICE, name: 'desk-pc' }, idempotency_key: 'va-cap-on' });
        assert.strictEqual(again.body.text, r.body.text, 'a replay speaks the same capped answer');
    } finally { config.ai.vibeVoiceMaxWords = keep; }

    const { capWords } = require('../server/chat/internal-vibe');
    assert.strictEqual(capWords('Short. Enough.', 20), 'Short. Enough.', 'under the cap: unchanged');
    const run = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
    assert.strictEqual(capWords(run, 20), `${run.split(' ').slice(0, 13).join(' ')}…\nThe rest is in your Vibe chat.`, 'no sentence end near: cut at a word, room kept for the notice');
    assert.strictEqual(capWords('雨'.repeat(500), 20), `${'雨'.repeat(13)}…\nThe rest is in your Vibe chat.`, 'text without spaces is counted in words too');
});

// What a voice would say, counted both ways a reader counts words: by spaces, and by the Unicode word rules.
const spaceWords = (s) => s.split(/\s+/).filter(Boolean).length;
const unicodeWords = (s) => [...new Intl.Segmenter('und', { granularity: 'word' }).segment(s)].filter((x) => x.isWordLike).length;
const graphemeEnds = (s) => new Set([...new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(s)].map((g) => g.index + g.segment.length));
const BOT_SLICE = 2000;   // OpenVibe.Bot server/voice.js keeps at most this much of the answer it speaks
/** The spoken text holds: at most `max` words in all (the notice too), within what Bot passes on, cut on whole words or graphemes. */
function holds(out, input, max, notice) {
    assert.ok(spaceWords(out) <= max && unicodeWords(out) <= max, `at most ${max} words in all, got ${spaceWords(out)}/${unicodeWords(out)}: ${out.slice(0, 200)}`);
    assert.ok(out.length <= BOT_SLICE, `fits what Bot speaks, got ${out.length}`);
    assert.strictEqual(out.slice(0, BOT_SLICE), out, 'Bot\'s cut takes nothing off');
    assert.ok(out.endsWith(`\n${notice}`), `ends with the notice: ${out.slice(-80)}`);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out), 'no half of a character');
    const head = out.slice(0, -notice.length - 1).replace(/…$/, '');
    assert.ok(input.startsWith(head), 'what is said is the start of the answer');
    assert.ok(graphemeEnds(input).has(head.length), 'cut between graphemes');
    return head;
}

t('full-spoken-text-limits: the cap counts the notice, holds long words and any script, and fits what Bot speaks', async () => {
    const { capWords } = require('../server/chat/internal-vibe');
    const REST = 'The rest is in your Vibe chat.';
    // 21 words, cap 20: the notice is spoken too, so the whole is at most 20 words, cut on a word.
    const w21 = Array.from({ length: 21 }, (_, i) => `word${i}`).join(' ');
    const head = holds(capWords(w21, 20), w21, 20, REST);
    assert.ok(w21.startsWith(`${head} `), 'whole words only');
    // 350 long words under a cap of 400: within the words, but far over what Bot speaks (2000 characters): cut on a
    // word with room kept for the notice, which Bot then speaks too.
    const long = Array.from({ length: 350 }, (_, i) => `extraordinarily${i}`).join(' ');
    const h2 = holds(capWords(long, 400), long, 400, REST);
    assert.ok(long.startsWith(`${h2} `), 'whole words only');
    // Mixed scripts: combining marks, family emoji, flags, Japanese and Thai without spaces.
    const mixed = 'Cafe\u0301 👩‍👩‍👧 🇫🇷 今日は東京で雨が降ります明日は晴れです วันนี้ฝนตกที่กรุงเทพ e\u0301te\u0301 naïve 👍🏽 '.repeat(40).trim();
    holds(capWords(mixed, 20), mixed, 20, REST);
    holds(capWords(mixed, 400), mixed, 400, REST);
    // One "word" longer than Bot speaks: cut between graphemes, never inside one.
    const family = '👩‍👩‍👧'.repeat(600);
    holds(capWords(family, 20), family, 20, REST);
    const accents = 'e\u0301'.repeat(1500);
    holds(capWords(accents, 20), accents, 20, REST);
    // Through the endpoint: 350 long words with the cap at 400 come back whole-worded and within Bot's cut.
    const subject = h.live.users.get(ann.id).subject_id;
    require('../server/ai/client')._setClient({ runs: { create: async () => ({ run: { status: 'succeeded', output: { choices: [{ message: { content: long } }] } } }) } });
    const keep = config.ai.vibeVoiceMaxWords;
    try {
        config.ai.vibeVoiceMaxWords = 400;
        const r = await ask({ subject, text: 'read me everything', source: { kind: 'voice', id: DEVICE, name: 'desk-pc' }, idempotency_key: 'va-limits-1' });
        assert.strictEqual(r.body.state, 'answered');
        holds(r.body.text, long, 400, REST);
    } finally { config.ai.vibeVoiceMaxWords = keep; }
});

t('partial-cancel-replay: a stopped answer says it stopped, and a replay is held to the cap of now without asking again', async () => {
    const subject = h.live.users.get(ann.id).subject_id;
    const ai = require('../server/ai/client');
    const members = require('../server/rooms/ai-members');
    const partial = Array.from({ length: 12 }, (_, i) => `Line ${i} of the partial answer was written before the stop.`).join(' ');
    const STOPPED = 'Stopped. The rest so far is in your Vibe chat.';
    // The person presses Stop in the chat while Vibe writes: what was written is kept, marked as stopped.
    let runs = 0;
    const realStream = ai.stream;
    ai.stream = async (workflow, turn, opts, onText) => { runs++; onText(partial); members.stop(Number(opts.attribution.id)); return null; };
    const keep = config.ai.vibeVoiceMaxWords;
    const src = { kind: 'voice', id: DEVICE, name: 'desk-pc' };
    try {
        config.ai.vibeVoiceMaxWords = 20;
        const r = await ask({ subject, text: 'tell me a long story', source: src, idempotency_key: 'va-stop-1' });
        assert.strictEqual(r.body.state, 'answered');
        assert.strictEqual(runs, 1);
        holds(r.body.text, partial, 20, STOPPED);
        assert.ok(!r.body.text.includes('The rest is in your Vibe chat.'), 'a stopped answer does not claim a whole one waits in the chat');
        const room = await h.db.get('SELECT id FROM rooms WHERE slug = ?', [r.body.chat]);
        const kept = async () => (await h.db.get('SELECT message FROM room_messages WHERE room_id = ? AND ai_member_id IS NOT NULL ORDER BY id DESC LIMIT 1', [room.id])).message;
        assert.strictEqual(await kept(), `${partial}\n\n*Stopped.*`, 'the chat keeps what was written, marked');

        // Replays: the same words at the same cap; the cap of now when it changed; the whole when it is off. Never a new run.
        const again = await ask({ subject, text: 'tell me a long story', source: src, idempotency_key: 'va-stop-1' });
        assert.strictEqual(again.body.text, r.body.text);
        config.ai.vibeVoiceMaxWords = 40;
        const wider = await ask({ subject, text: 'tell me a long story', source: src, idempotency_key: 'va-stop-1' });
        holds(wider.body.text, partial, 40, STOPPED);
        assert.ok(spaceWords(wider.body.text) > spaceWords(r.body.text), 'a larger cap says more of what was written');
        config.ai.vibeVoiceMaxWords = 0;
        const whole = await ask({ subject, text: 'tell me a long story', source: src, idempotency_key: 'va-stop-1' });
        assert.strictEqual(whole.body.text, `${partial}\nStopped.`, 'cap off: what was written, then Stopped., as before');
        assert.strictEqual(runs, 1, 'no replay asks the model again');
        assert.strictEqual(await kept(), `${partial}\n\n*Stopped.*`, 'no replay changes the chat');

        // Answers saved before the cap was set (or under another cap): the replay is held to the cap of now.
        const long = `${'It will be dry and clear all evening. '.repeat(30)}Nothing changes before morning.`.trim();
        await h.db.run('INSERT INTO vibe_asks (idempotency_key, caller, user_id, room_id, state, answer) VALUES (?, ?, ?, ?, ?, ?)', ['svc:bot|va-old-1', 'svc:bot', ann.id, room.id, 'answered', long]);
        await h.db.run('INSERT INTO vibe_asks (idempotency_key, caller, user_id, room_id, state, answer) VALUES (?, ?, ?, ?, ?, ?)', ['svc:bot|va-old-2', 'svc:bot', ann.id, room.id, 'answered', `${partial}\nStopped.`]);
        config.ai.vibeVoiceMaxWords = 20;
        const old1 = await ask({ subject, text: 'weather', source: src, idempotency_key: 'va-old-1' });
        assert.strictEqual(old1.body.chat, r.body.chat);
        holds(old1.body.text, long, 20, 'The rest is in your Vibe chat.');
        const old2 = await ask({ subject, text: 'story', source: src, idempotency_key: 'va-old-2' });
        holds(old2.body.text, partial, 20, STOPPED);
        assert.strictEqual(runs, 1, 'saved answers are not asked again');
        assert.strictEqual((await h.db.get('SELECT answer FROM vibe_asks WHERE idempotency_key = ?', ['svc:bot|va-old-1'])).answer, long, 'the saved answer stays whole');
    } finally { config.ai.vibeVoiceMaxWords = keep; ai.stream = realStream; }
});

t('account export and deletion include what they asked by voice', async () => {
    const ad = require('../server/chat/account-data');
    const src = require('fs').readFileSync(require.resolve('../server/chat/account-data'), 'utf8');
    assert.ok(src.includes("['vibe_asks.json'") && src.includes("['vibe_asks', 'DELETE FROM vibe_asks"), 'listed in both');
    assert.ok(ad, 'module loads');
});

t.run(async () => { require('../server/ai/client')._setClient(null); if (h && h.close) await h.close(); });
