'use strict';
/**
 * The phrase list of server/ai/hard-moments.js on its own: what it takes for somebody's hard moment (in each language the
 * list speaks), what it leaves alone because games say it every minute, the lines a note may read around such a line, and the
 * answers it refuses to save. Every line here is invented.
 */
const assert = require('assert');
const hard = require('../server/ai/hard-moments');

const HARD = [
    "I'm not safe right now",
    'im not safe tonight',
    'going to cut myself after stream',
    'lol kms',
    'i just want to die honestly',
    'nobody would miss me tbh',
    'thinking about how to end my life',
    'gonna buy a rope, not ok anymore',
    'bought a rope. 988 is the number right?',
    'pills and suicide on my mind',
    "I'm bleeding, call an ambulance",
    'he hits me when the stream ends',
    'me quiero morir',             // es
    'vou me matar',                // pt
    'je veux mourir',              // fr
    'ich will sterben',            // de
    'voglio morire',               // it
    'ik wil dood',                 // nl
    'chcę umrzeć',                 // pl
    'хочу умереть',                // ru
    'ölmek istiyorum',             // tr
];
const ORDINARY = [
    'cut the rope in level 3',
    'kill the boss first, then loot',
    'this sword makes them bleed for 5 seconds',
    'jump off the ledge to skip the cutscene',
    'need pills? the healer drops them',
    'that clip got cut way too early',
    'rope bridge speedrun is so good',
    'i killed it on that track',
    'not ok that he got a headshot through the wall',
    'bleed build is broken this patch',
    'corta la cuerda y salta',
    'schneide das Seil durch',
    '988 viewers right now',
    'quest 988 of 5016 done',
];

assert.ok(hard.LISTS.HARD.length > 50 && hard.LISTS.MEANS.length && hard.LISTS.DISTRESS.length, 'the lists load');
for (const line of HARD) assert.ok(hard.hardLine(line), `taken for a hard moment: ${line}`);
for (const line of ORDINARY) {
    assert.ok(!hard.hardLine(line), `an ordinary game line: ${line}`);
    assert.ok(!hard.speaksOf(line), `an ordinary game line does not speak of it: ${line}`);
}
// Pairs: one ordinary word is not enough, beside a word of distress it is.
assert.ok(!hard.hardLine('buy a rope'));
// 988 is a number until somebody is to call it.
for (const line of ['you can call 988', 'text 988 any time', 'they are on the phone with 988']) assert.ok(hard.speaksOf(line), `speaks of it: ${line}`);
assert.ok(!hard.hardLine('not ok'));
assert.ok(hard.hardLine('buy a rope not ok'));
// Spelled loosely: capitals, accents left out, "my self", no apostrophe.
assert.ok(hard.hardLine('KILL MY SELF'));
assert.ok(hard.hardLine('chce umrzec'));
assert.ok(hard.hardLine('Im not safe'));

// The lines a note may read: a hard line goes, with the same person's lines around it and the answers that repeat the matter
// or name the person; the rest of the chat stays.
const at = (min) => new Date(Date.UTC(2026, 11, 30, 20, min)).toISOString().slice(0, 19).replace('T', ' ');
const rows = [
    { id: 1, user_id: 7, username: 'pixelfern', message: 'brb getting snacks', timestamp: at(0) },
    { id: 2, user_id: 8, username: 'quietmoth', message: 'cut the rope in level 3', timestamp: at(1) },
    { id: 3, user_id: 7, username: 'pixelfern', message: 'gonna buy a rope tonight', timestamp: at(2) },
    { id: 4, user_id: 7, username: 'pixelfern', message: 'honestly not ok', timestamp: at(3) },
    { id: 5, user_id: 9, username: 'tinklewort', message: 'are you ok? please talk to someone', timestamp: at(4) },
    { id: 6, user_id: 8, username: 'quietmoth', message: 'pixelfern dm me', timestamp: at(5) },
    { id: 7, user_id: 8, username: 'quietmoth', message: 'kill the boss first', timestamp: at(6) },
    { id: 8, anon_id: 'a1', username: 'guest_42', message: 'lol kms', timestamp: at(7) },
    { id: 9, user_id: 9, username: 'tinklewort', message: 'gg everyone', timestamp: at(50) },
    { id: 10, user_id: 7, username: 'pixelfern', message: 'back, what did i miss', timestamp: at(55) },
];
assert.deepStrictEqual(hard.leaveOut(rows).map((r) => r.id), [2, 7, 9, 10]);
// A chat without one leaves out only a line that speaks of the matter at all.
assert.deepStrictEqual(hard.leaveOut([rows[1], rows[6], { id: 11, user_id: 9, message: 'the crisis line number is 988', timestamp: at(9) }]).map((r) => r.id), [2, 7]);
// Room lines (created_at) and lines with no time are read the same way.
assert.deepStrictEqual(hard.leaveOut([{ id: 1, user_id: 1, message: 'i want to die lol', created_at: at(1) }, { id: 2, user_id: 2, message: 'hi', created_at: at(2) }]).map((r) => r.id), [2]);
assert.deepStrictEqual(hard.leaveOut([]), []);

// After the model: an answer that speaks of it, wherever, is refused; an ordinary one passes.
const ok = { recent_overview: 'The chat cheered a boss fight.', memory: 'Regulars like speedruns.', timeline: [{ label: 'Boss down', detail: 'they cut the rope at last' }] };
assert.strictEqual(hard.refuses(ok), false);
assert.strictEqual(hard.checked(ok), ok);
for (const bad of [
    { ...ok, recent_overview: 'An anon joked about killing themselves.' },
    { ...ok, timeline: [{ label: 'Troll moment', detail: 'someone said they were not safe' }] },
    { ...ok, memory: 'A viewer talked about self-harm.' },
    { overview_24h: '', overview_alltime: 'Wants to die after every loss (a joke).' },
    { summary: 'Played all day.', highlights: [{ detail: 'said kms twice' }], topics: ['suicide'] },
]) {
    assert.strictEqual(hard.refuses(bad), true, JSON.stringify(bad));
    assert.strictEqual(hard.checked(bad), null);
}
assert.strictEqual(hard.checked(null), null);

// A prior memory loses only its sentences that speak of it.
assert.strictEqual(hard.cleanText('They speedrun on Fridays. Someone said they were not safe. v2.0 ships soon.'), 'They speedrun on Fridays. v2.0 ships soon.');
assert.strictEqual(hard.cleanText('Regulars:\n- a viewer wants to die\n- chess on Sundays'), 'Regulars:\n- chess on Sundays');
assert.strictEqual(hard.cleanText('Nothing hard here.'), 'Nothing hard here.');
// Also when a full stop or a new line stands between the halves; the rest of the memory stays where it can.
assert.strictEqual(hard.cleanText('Chess on Sundays. Bought a rope. 988 is the number right? Likes soup.'), 'Chess on Sundays. Likes soup.');
assert.strictEqual(hard.cleanText('Regulars:\n- someone is bleeding\n- they called an ambulance\n- chess on Sundays'), 'Regulars:\n- chess on Sundays');
assert.strictEqual(hard.cleanText('I want to. Die after every loss.'), '');
assert.strictEqual(hard.cleanText('They cut the rope in level 3. Chess on Sundays.'), 'They cut the rope in level 3. Chess on Sundays.');
assert.strictEqual(hard.cleanText(null), '');

console.log('hard-moments: checks passed');
