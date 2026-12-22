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
    // Both signs, with or without spaces, with units, alone and in quotes.
    ['5< 6', '5 less than 6'], ['5 <6', '5 less than 6'], ['7> 2', '7 greater than 2'], ['7 >2', '7 greater than 2'], ['>30 fps', 'greater than 30 fps'], ['> 30 fps', 'greater than 30 fps'],
    ['fps>30', 'fps greater than 30'], ['ping <3ms', 'ping less than 3ms'], ['<3 ms', 'less than 3 ms'], ['<3 seconds left', 'less than 3 seconds left'], ['<$5', 'less than $5'], ['>$30', 'greater than $30'],
    ['>', 'greater than'], ['cant use >', 'cant use greater than'], ['cant use "<"', 'cant use " less than "'], ["is '>' ok?", "is ' greater than ' ok?"], ['x < y', 'x less than y'], ['a<b', 'a less than b'],
    ['5 <= 6', '5 less than or equal to 6'], ['7>=2', '7 greater than or equal to 2'], ['5 ≥ 3', '5 greater than or equal to 3'],
    ['"<3"', '" heart "'], ['ty <3!', 'ty heart !'], ['<3 u', 'heart u'], ['<3 streamer', 'heart streamer'], ['<3 <3', 'heart heart'], ['<<3>>', 'heart'],
    ['look -> there', 'look - there'], ['a => b', 'a = b'], ['>.<', '.'], ['&gt; quoted', 'quoted'], ['> 3 people said it', '3 people said it'], ['> hi\n> there', 'hi there'],
    // A run of one emoji is said once, however many words its name has; two are two.
    ['😍😍😍😍', 'heart eyes'], ['👍👍🏽 👍 ok', 'thumbs up ok'], ['💯💯💯', 'one hundred'], ['</3 </3 💔', 'broken heart'], ['👍👍', 'thumbs up thumbs up'],
    // A joined emoji is one thing: named whole, or left whole.
    ['🤷‍♂️', 'shrug'], ['🤦🏽‍♀️ no', 'facepalm no'], ['🧑‍🚀', '🧑‍🚀'], ['🏴‍☠️ ahoy', '🏴‍☠️ ahoy'], ['👩‍❤️‍👨', '👩‍❤️‍👨'], ['👨‍👩‍👧', '👨‍👩‍👧'],
    // A unit after a space or two; a quote with two spaces; an emote whose name and number are long.
    ['<3 s', 'less than 3 s'], ['load <3 s now', 'load less than 3 s now'], ['<3  fps', 'less than 3 fps'], ['<3 m', 'less than 3 m'], ['<3 M', 'heart M'], ['<3 so much', 'heart so much'], ['<3 my goat', 'heart my goat'],
    ['>  30 fps', 'greater than 30 fps'], ['> 30  fps', 'greater than 30 fps'], ['>  5 s', 'greater than 5 s'], ['>  hi', 'hi'],
    ['hi <:a_very_long_emote_name_of_32_char:123456789012345678>', 'hi a very long emote name of 32 char'], ['<a:a_very_long_emote_name_of_32_char:123456789012345678> 5 > 3', 'a very long emote name of 32 char 5 greater than 3'],
    // Hearts that touch, units that touch, signs before a number, letters and words with nothing around the sign.
    ['<3<3', 'heart heart'], ['<3<3<3', 'heart'], ['ily<3<3<3<3 u', 'ily heart u'], ['5<3<4', '5 less than 3 less than 4'], ['load <3h', 'load less than 3h'], ['<3d left', 'less than 3d left'], ['<3€', 'less than 3€'], ['<3-5 min', 'less than 3-5 min'],
    ['5<-2', '5 less than -2'], ['5>-2', '5 greater than -2'], ['x<-2', 'x less than -2'], ['5<=-2', '5 less than or equal to -2'], ['-5 > -10', '-5 greater than -10'], ['x<y<z', 'x less than y less than z'], ['is a<b?', 'is a less than b?'], ['(x>y)', '(x greater than y)'],
    ['cats>dogs', 'cats greater than dogs'], ['A>=B', 'A greater than or equal to B'], ['go <- here', 'go - here'], ['<--', '--'], ['>hello', 'hello'], ['&gt;&gt;hello', 'hello'], ['>_<', '_'], ['<@123> hi', '@123 hi'],
    ['> quoted line', 'quoted line'], ['<b>hi</b>', 'bhi/b'], ['wow <:pog:123>', 'wow pog'], ['🦑 squid', '🦑 squid'],
];
const said = (input) => sanitize(input, 500, 'bob').replace(/\s+/g, ' ');
assert.deepStrictEqual(spoken.map(([input]) => [input, said(input)]), spoken);
// No angle bracket ever reaches a voice, some of which read markup.
for (const input of ['<speak><break time="9s"/></speak>', '< <3 > <', '<<3>>']) assert.ok(!/[<>]/.test(sanitize(input, 500, 'bob')), input);

// Of an address only the site is said: never its path, query, password or an encoded or Unicode part of it.
const links = [
    ['see https://example.com/❤️/secret?token=abc', 'see (bob sent a link to example)'], ['https://example.com/a<3b?key=9', '(bob sent a link to example)'],
    ['https://example.com/%F0%9F%92%9C/secret', '(bob sent a link to example)'], ['https%3A%2F%2Fexample.com%2Fsecret', '(bob sent a link to example)'],
    ['https://❤️.ws/secret?x=1', '(bob sent a link to a site)'], ['https://münchen.de/secret', '(bob sent a link to a site)'], ['❤️.ws/secret', '(bob sent a link to a site)'],
    ['https://user:secret@example.com/x', '(bob sent a link to example)'], ['&lt;https://example.com/secret&gt;', '(bob sent a link to example)'], ['example.com/😂😂/secret :kek:', '(bob sent a link to example) kek'],
    ['<3 https://www.example.com/:pog:/secret <3', 'heart (bob sent a link to example) heart'], ['**https://example.com/secret_a_b**', '(bob sent a link to example)'],
    // A name and a password never lend the site its name, whatever is in them.
    ['https://alice:pa.secret%21x@example.com/x', '(bob sent a link to example)'], ['https://alice:my.secret%2Fabc.token@example.com/x', '(bob sent a link to example)'], ['https://al%40ice:secret.abc@shop.example.com', '(bob sent a link to example)'],
    ['https%3A%2F%2Falice%3Asecret.abc%40example.com%2Fx', '(bob sent a link to a site)'], ['https%253A%252F%252Fexample.com%252Fsecret', '(bob sent a link to example)'], ['alice:my.secret@example.com/x', '(bob sent a link to example)'],
    ['https://example%2Ecom/secret', '(bob sent a link to a site)'], ['https://example.com\\secret.abc', '(bob sent a link to example)'],
    // Unicode endings, with a port, punycode, and a sentence that only looks like one.
    ['пример.рф/путь?token=demo', '(bob sent a link to a site)'], ['go 例え.中国/secret?x=1 ok', 'go (bob sent a link to a site) ok'], ['пример.рф:8080/x?token=demo', '(bob sent a link to a site)'], ['münchen.de:8443/x?token=1', '(bob sent a link to a site)'],
    ['xn--e1afmkfd.xn--p1ai/x?token=demo', '(bob sent a link to a site)'], ['да.нет/может', 'да.нет/может'],
    // Without a scheme, with www, with only //, and the ways an address hides in a word.
    ['alice:secret@www.example.com/x', '(bob sent a link to example)'], ['alice:sec/ret#abc@example.com', '(bob sent a link to example)'], ['alice:www.secret@example.com/x', '(bob sent a link to example)'], ['(alice:secret@example.com)', '((bob sent a link to example)'],
    ['//пример.рф/secret?token=demo', '(bob sent a link to a site)'], ['//example.com/secret', '(bob sent a link to example)'], ['//alice:secret@example.com/x', '(bob sent a link to example)'], ['alice:secret@пример.рф', '(bob sent a link to a site)'],
    ['rtmp://live.example.com/app/live_secret', '(bob sent a link to example)'], ['rtsp://admin:secret@192.168.1.4/stream', '(bob sent a link to a site)'], ['192.168.1.4:8080/x?token=1', '(bob sent a link to a site)'], ['admin:secret@192.168.1.4', '(bob sent a link to a site)'],
    ['foo.bar,example.com/secret?token=1', 'foo.bar,(bob sent a link to example)'], ['host.internal/x?token=1', '(bob sent a link to a site)'], ['example%2Ecom%2Fsecret', '(bob sent a link to a site)'], ['www.shop.example.co.uk/secret', '(bob sent a link to example)'],
    ['https://alice:secret/abc@example.com', '(bob sent a link to a site)'], ['http://localhost:3000/secret', '(bob sent a link to a site)'], ['secret.abc@example.com', '(bob sent a link to example)'], ['see:example.com', 'see:(bob sent a link to example)'],
    ['node.js', '(bob sent a link to node)'], ['v1.2.3 is 10.50', 'v1.2.3 is 10.50'], ['I.gkt', 'I.gkt'], ['and // comment.', 'and // comment.'], ['привет.дети', 'привет.дети'],
];
for (const [input, want] of links) {
    const got = sanitize(input, 500, 'bob').replace(/\s+/g, ' ');
    assert.strictEqual(got, want, input);
    assert.ok(!/secret|token|key=|%|abc|alice|admin/i.test(got), input + ': nothing else of the address');
}
assert.strictEqual(sanitize('https://example.com/x', 500, 'my_user_'), '(my_user_ sent a link to example)', "the sender's name stays whole");

console.log(`tts-emotes: ${cases.length + spoken.length + links.length + 6} checks passed`);
