// TTS reads an emote by its name only (the owner, 2026-11-06): no brackets, colons or numeric ids from Kick or
// Discord, and emote spam is read once. server/chat/tts-engine.js speakableEmotes, used by sanitize().
const assert = require('assert');
const { speakableEmotes, sanitize } = require('../server/chat/tts-engine');

const cases = [
    ['lol [emote:37226:KEKLEO] that was funny', 'lol KEKLEO that was funny', "Kick's [emote:id:Name] is read as its name"],
    ['[emoji:emojiSmile]', 'emojiSmile', "Kick's [emoji:Name] too"],
    ['hi <:pepe_hands:123456789> and <a:catJAM:42>', 'hi pepe hands and catJAM', "Discord's <:name:id> and <a:name:id>, underscores as spaces"],
    ['nice :PogChamp: play', 'nice PogChamp play', 'a :shortcode: loses its colons'],
    ['[emote:1:KEKW] [emote:1:KEKW] [emote:1:KEKW] [emote:1:KEKW]', 'KEKW', 'emote spam is read once'],
    ['yes yes yes yes', 'yes', 'any word said three or more times in a row is read once'],
    ['no no', 'no no', 'two in a row stay'],
    ['time 10:30:45 ok', 'time 10:30:45 ok', 'a clock time is not an emote'],
];
for (const [input, want, why] of cases) assert.strictEqual(speakableEmotes(input), want, why);

// Through sanitize: the <> strip comes after, so Discord's form never leaves ":name:123" to be read.
assert.strictEqual(sanitize('wow <:pog:123>', 500, 'bob'), 'wow pog');
assert.ok(!/\d{3,}/.test(sanitize('gg [emote:37226:KEKLEO]', 500, 'bob')), 'no numeric emote id is spoken');

// Symbols are said as words (Patrick, 12-21): hearts, a lone < and comparisons. Through sanitize, as a message is.
const spoken = [
    ['<3', 'heart'], ['my goat <3', 'my goat heart'], ['ily<3', 'ily heart'], ['<333', 'heart'], ['&lt;3', 'heart'], ['</3', 'broken heart'],
    ['❤️', 'heart'], ['❤', 'heart'], ['💜 u', 'heart u'], ['💔', 'broken heart'], ['❤️‍🔥 wow', 'heart wow'],
    ['❤️❤️❤️❤️', 'heart'], ['<3 <3 <3', 'heart'],
    ['<', 'less than'], ['cant use <', 'cant use less than'], ['< my goat 3', 'less than my goat 3'], ['5 < 6', '5 less than 6'], ['5<6', '5 less than 6'], ['7 > 2', '7 greater than 2'],
    ['2<3', '2 less than 3'], ['love u 2 <3', 'love u 2 heart'], ['<30 fps', 'less than 30 fps'], ['<3.5 seconds', 'less than 3.5 seconds'], ['<3k viewers', 'less than 3k viewers'], ['under <3%', 'under less than 3%'],
    ['lol 😂😂😂', 'lol laughing'], ['👍🏽 nice', 'thumbs up nice'], ['🔥', 'fire'], ['🐐', 'goat'],
    ['> quoted line', 'quoted line'], ['<b>hi</b>', 'bhi/b'], ['wow <:pog:123>', 'wow pog'], ['🦑 squid', '🦑 squid'],
];
for (const [input, want] of spoken) assert.strictEqual(sanitize(input, 500, 'bob').replace(/\s+/g, ' '), want, input);
// No angle bracket ever reaches a voice, some of which read markup.
for (const input of ['<speak><break time="9s"/></speak>', '< <3 > <', '<<3>>']) assert.ok(!/[<>]/.test(sanitize(input, 500, 'bob')), input);

console.log(`tts-emotes: ${cases.length + spoken.length + 5} checks passed`);
