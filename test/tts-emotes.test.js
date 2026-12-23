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
    // Relayed lines (12-22): YouTube's shortcodes back to back, before punctuation and with hyphens; Kick's odd tags.
    ['hi :face-blue-smiling::hand-pink-waving: ok', 'hi face blue smiling hand pink waving ok', "YouTube's shortcodes back to back lose every colon"],
    ['nice :PogChamp:! (:kek:)', 'nice PogChamp ! ( kek )', 'a shortcode before punctuation or in brackets loses its colons'],
    [':_hikoPog::_hikoWave:', 'hikoPog hikoWave', "YouTube's member emotes, back to back"],
    ['gg [emote:123456] wp [emote:7:]', 'gg wp', 'a Kick tag with no name is said as nothing, never its number'],
    ['wow [emote:1:emote_name-x]', 'wow emote name x', 'a Kick name with a hyphen is still read as its name'],
    [':face-blue-smiling: :face-blue-smiling::face-blue-smiling:', 'face blue smiling', 'a name of several words said three times is read once'],
    [':face-blue-smiling: :face-blue-smiling:', 'face blue smiling face blue smiling', 'twice stays twice'],
    ['at 10:30: ok re:zero: x KEKW:kek:', 'at 10:30: ok re:zero: x KEKW:kek:', 'colons inside or after a word are no shortcode'],
    // A name is one thing (12-22, review): its own words are never a run, and an emote and prose are each a run on their own.
    [':ha-ha-ha:', 'ha ha ha', 'a name whose words repeat is said whole'],
    [':ha_ha_ha: [emote:1:ha_ha_ha] <:ha_ha_ha:1>', 'ha ha ha', 'with underscores too: the same name from three platforms is said once, whole'],
    ['[emote:1:ha_ha] <:ha_ha:1>', 'ha ha ha ha', 'two underscored names are both said'],
    [':ha-ha::ha-ha:', 'ha ha ha ha', 'two names back to back are both said'],
    [':ha-ha: :ha-ha::ha-ha: :ha-ha:', 'ha ha', 'the same whole emote three or more times is said once'],
    ['ha ha ha ha :ha-ha: lol lol lol', 'ha ha ha lol', 'the prose before and after a name is cut on its own, the name kept'],
    [':ha-ha: ha ha', 'ha ha ha ha', 'a word after a name is no run with the words in it'],
    ['gg :__: wp', 'gg wp', 'a name with nothing left is said as nothing'],
];
for (const [input, want, why] of cases) assert.strictEqual(speakableEmotes(input), want, why);

// Through sanitize: the <> strip comes after, so Discord's form never leaves ":name:123" to be read.
assert.strictEqual(sanitize('wow <:pog:123>', 500, 'bob'), 'wow pog');
assert.ok(!/\d{3,}/.test(sanitize('gg [emote:37226:KEKLEO]', 500, 'bob')), 'no numeric emote id is spoken');
// A relayed line as Live's bridge hands it over: only the names are said, no colon, bracket or id.
for (const line of ['[emote:37226:KEKLEO][emote:4148074:HYPERCLAPH] [emote:999999]', 'hi :face-blue-smiling::_hikoPog:!', 'gg <a:catJAM:42>.'])
    assert.ok(!/[:[\]<>]|\d{3,}/.test(sanitize(line, 500, 'bob')), line);
// And the whole way through: a name's own words are all said.
assert.strictEqual(sanitize('lol :ha-ha-ha: :ha-ha::ha-ha:', 500, 'bob'), 'lol ha ha ha ha ha ha ha');

// separators-and-empty (12-22, review): Markdown's __bold__, _italic_ and ___ rule never reach inside an emote's markup,
// so a name with repeated separators is said whole, an empty name is said as nothing, and its aliases are one run.
const separatorsAndEmpty = [
    ['gg :ha___ha: wp', 'gg ha ha wp', 'three underscores are one space, not nothing'],
    ['x :ha__ha__ha: y', 'x ha ha ha y', 'a name is no __bold__'],
    ['x <:ha__ha__ha:1> [emote:2:ha__ha__ha] y', 'x ha ha ha ha ha ha y', "Discord's and Kick's names too"],
    ['gg :___: wp', 'gg wp', 'a name of separators only is said as nothing, no colon or underscore'],
    ['gg [emote:1:___] <:___:2> :-_-: wp', 'gg wp', 'on every platform'],
    [':ha___ha: [emote:1:ha__ha] <:ha_ha:2> :ha--ha:', 'ha ha', 'aliases of one name, mixed separators, are one run: said once'],
    [':ha___ha: :___: :ha-ha: :ha__ha:', 'ha ha', 'an empty name in a run says nothing and breaks nothing'],
    [':ha___ha: <:ha__ha:1>', 'ha ha ha ha', 'twice stays twice'],
    ['**:ha___ha:** _:pog_champ:_', 'ha ha pog champ', 'Markdown around an emote still comes off'],
];
for (const [input, want, why] of separatorsAndEmpty) assert.strictEqual(sanitize(input, 500, 'bob'), want, `separators-and-empty: ${why}`);

// unicode-word-boundary (12-22, review): a word's combining marks are part of it, so colons touching a word written
// with them stay ordinary text, as they do beside a word without them.
const unicodeWordBoundary = [
    ['cafe\u0301:kek: ok', 'cafe\u0301:kek: ok', 'é written e + U+0301 before the colon'],
    ['नमस्ते:kek: ok', 'नमस्ते:kek: ok', 'a Devanagari word ending in a vowel sign'],
    ['ok :kek:\u0301 x', 'ok :kek:\u0301 x', 'a mark right after the colon'],
    ['می\u200Cخواهم:kek:', 'می\u200Cخواهم:kek:', 'a Persian word with its joiner'],
    ['café :kek: ok', 'café kek ok', 'with a space between, it is an emote'],
];
for (const [input, want, why] of unicodeWordBoundary) {
    assert.strictEqual(speakableEmotes(input), want, `unicode-word-boundary: ${why}`);
    assert.strictEqual(sanitize(input, 500, 'bob'), want, `unicode-word-boundary (sanitize): ${why}`);
}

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
    // A sign before the number, at the start of a line too, is a comparison; an arrow and a quote are not.
    ['>-5', 'greater than -5'], ['> -5', 'greater than -5'], ['>-5 degrees today', 'greater than -5 degrees today'], ['> -5 degrees', 'greater than -5 degrees'], ['cold\n>-5 out', 'cold greater than -5 out'], ['&gt;-5', 'greater than -5'], ['>+5', 'greater than +5'], ['>−5', 'greater than −5'],
    ['<-5', 'less than -5'], ['< -5', 'less than -5'], ['<−5', 'less than −5'], ['<–5', 'less than –5'], ['<-$5', 'less than -$5'], ['>-$5', 'greater than -$5'], ['<$-5', 'less than $-5'], ['<-.5', 'less than -.5'], ['>=-5', 'greater than or equal to -5'], ['5 > - 2', '5 greater than - 2'], ['＜5', 'less than 5'],
    ['->5', '-5'], ['a ->-5', 'a --5'], ['=>-5', '=-5'], ['<- 5 here', '- 5 here'], ['<->5', '-5'], ['> - 5 items', '- 5 items'], ['>- item', '- item'], ['> -5 people said it', 'greater than -5 people said it'],
    // A signed operand after <=, ≤, ≥ or a spaced sign, and a line's > before a signed number, compare; arrows and quotes stay what they are.
    ['x<=-y', 'x less than or equal to -y'], ['x <=-y', 'x less than or equal to -y'], ['x≤-y', 'x less than or equal to -y'], ['x≥-y', 'x greater than or equal to -y'], ['x >-y', 'x greater than -y'], ['5 <=-2', '5 less than or equal to -2'],
    ['> -3 dB', 'greater than -3 dB'], ['> +3 dB', 'greater than +3 dB'], ['>  −3 dB', 'greater than −3 dB'], ['gain\n> -3 dB', 'gain greater than -3 dB'], ['> -3dB', 'greater than -3dB'],
    ['x<-y', 'x-y'], ['x <-y', 'x -y'], ['a <== b', 'a == b'], ['a <=- b', 'a =- b'], ['a <- b', 'a - b'], ['> -y', '-y'], ['> - 3 items', '- 3 items'], ['>> -3 dB', 'greater than -3 dB'],
    ['> quoted line', 'quoted line'], ['<b>hi</b>', 'bhi/b'], ['wow <:pog:123>', 'wow pog'], ['🦑 squid', '🦑 squid'],
];
const said = (input) => sanitize(input, 500, 'bob').replace(/\s+/g, ' ');
assert.deepStrictEqual(spoken.map(([input]) => [input, said(input)]), spoken);
// Every sign, every spacing, every kind of operand: a comparison never loses its words.
const SIGNS = { '<': 'less than', '>': 'greater than', '<=': 'less than or equal to', '>=': 'greater than or equal to', '≤': 'less than or equal to', '≥': 'greater than or equal to', '&lt;': 'less than', '&gt;': 'greater than' };
const PAIRS = [['a', 'b'], ['cats', 'dogs'], ['5', '8'], ['x', '-2'], ['-5', '-8'], ['x', '5'], ['5', 'x'], ['5%', '8%'], ['$5', '$8'], ['(a)', '(b)'], ['x', '+2'], ['"a"', '"b"'], ['коты', 'псы'], ['5%', 'half'], ['x', '-y']];
const lost = Object.entries(SIGNS).flatMap(([sign, words]) => PAIRS.flatMap(([l, r]) => [['', ''], ['', ' '], [' ', ''], [' ', ' ']].map(([pre, post]) => [l + pre + sign + post + r, `${l} ${words} ${r}`])))
    .filter(([input]) => !/<-y$|&lt;-y$/.test(input))   // x<-y and x <-y are arrows to a reader
    .map(([input, want]) => [input, want, said(input)]).filter(([, want, got]) => got !== want);
assert.deepStrictEqual(lost, []);
for (const [input, want] of [['a <b and c> d', 'a less than b and c greater than d'], ['a <b> c', 'a b c'], ['<a href="x">hi</a>', 'a href="x"hi/a'], ['>=b', 'greater than or equal to b'], ['≤x', 'less than or equal to x'], ['x ≦ y', 'x less than or equal to y'],
    ['cats> 🐐', 'cats greater than goat'], ['wow >w<', 'wow w'], ['i <3> you', 'i heart you'], ['a -> b', 'a - b'], ['a <-- b', 'a -- b'], ['a <=> b', 'a = b'], ['>> hi', 'hi'], ['<t:123:R> hi', 't:123:R hi']]) assert.strictEqual(said(input), want, input);
// A <3 in code compares, at every spacing and in every way the sign is written; a <3 among words, an arrow and a quote stay.
const code = ['x{}3', 'if (x{}3)', 'if(x{}3){', 'while (count{}3) {', 'if x{}3 then', 'when n{}3', '(x{}3)', 'for (i = 0; i{}3; i++)', 'len(s){}3', 'a[0]{}3', 'x{}3 && y', 'if (a && b{}3)', 'return n{}3;', 'if (x{}33)',
    '2{}3', '(2{}3)', 'if (n > 1 && total{}3)', 'if (x.y > 1 || user.age{}3)', 'user.age{}3', 'list.items.length{}3', 'x > 1 && total{}3', 'x > 1 and y{}3', 'if (f(a) && count{}3)', 'if (2{}3)', 'x === 1 || 2{}3',
    // A condition's word before a colon or a brace, a statement's return, nested calls, and signed amounts, amounts and shares (review of de075f2).
    'if count{}3:', 'elif total{}3: pass', 'while i{}3:', 'if count{}3 {', 'return total{}3', 'return total{}3;', 'if (x) return total{}3', 'else: return count{}3', 'assert total{}3',
    'if f(g(x)){}3:', 'len(f(x)){}3', 'f(g(h(x))){}3', 'if (f(g(x)){}3)', 'if (len(f(x)) > 1 && g(h(y)){}3)',
    '$2{}3', '-$5{}3', '5%{}3', '-2.5%{}3', '+€5{}3', 'x = $2{}3', 'x = 5%{}3', '(-$2{}3)', 'if (-x{}3)', 'if (5%{}3)']
    .flatMap((t) => Object.entries({ '<': 'less than', '&lt;': 'less than', '＜': 'less than', '<=': 'less than or equal to', '&lt;=': 'less than or equal to' })
        .flatMap(([sign, words]) => [['', ''], ['', ' '], [' ', ''], [' ', ' ']].map(([pre, post]) => [t.replace('{}', pre + sign + post), t.replace(/ > /g, ' greater than ').replace('{}', ` ${words} `).replace(/\s+/g, ' ')])));
code.push(['ily<3', 'ily heart'], ['u<3', 'u heart'], ['i <3 u', 'i heart u'], ['(i <3 u)', '(i heart u)'], ['(ty <3)', '(ty heart )'], ['if u <3 me', 'if u heart me'], ['if you <3 this', 'if you heart this'],
    ['for mom <3', 'for mom heart'], ['k <3', 'k heart'], ['bye, x <3', 'bye, x heart'], ['thanks :)<3', 'thanks :) heart'], ['(lol)<3', '(lol) heart'], ['R&B <3', 'R&B heart'], ['if (<3)', 'if ( heart )'],
    ['if (x <- 3)', 'if (x - 3)'], ['x <- 3', 'x - 3'], ['if (x <-3)', 'if (x less than -3)'], ['> x <3', 'x less than 3'], ['> ily <3', 'ily heart'], ['"ily<3"', '"ily heart "'],
    ['see you at 5 <3', 'see you at 5 heart'], ['ok.ily <3', 'ok.ily heart'], ['5 > 4 and you <3', '5 greater than 4 and you heart'], ['me and mom <3', 'me and mom heart'], ['love you && miss you <3', 'love you && miss you heart'], ['thanks... <3', 'thanks... heart'], ['wow. love <3', 'wow. love heart'],
    ['if count <3 :', 'if count less than 3 :'], ['return u <3', 'return u heart'], ['my return <3', 'my return heart'], ['return home <3 u', 'return home heart u'], ['if mom <3:)', 'if mom heart :)'], ['mom <3: best', 'mom heart : best'],
    ['got $5 <3', 'got $5 heart'], ['thanks for 50% <3', 'thanks for 50% heart'], ['return x <- 3', 'return x - 3'], ['if count <-3:', 'if count less than -3:'], ['> if count <3:', 'if count less than 3:']);
// In inline code or a code block a <3 after an operand compares, at every spacing and in every form of the sign; alone, or a loved one's, it stays a heart.
for (const t of ['`total{}3`', 'use `total{}3` here', 'see `if count{}3:` ok', '`f(g(x)){}3`', '```\nreturn total{}3\n```'])
    for (const [sign, words] of Object.entries({ '<': 'less than', '&lt;': 'less than', '＜': 'less than', '<=': 'less than or equal to' }))
        for (const [pre, post] of [['', ''], ['', ' '], [' ', ''], [' ', ' ']]) code.push([t.replace('{}', pre + sign + post), t.replace(/`/g, '').replace('{}', ` ${words} `).replace(/\s+/g, ' ').trim()]);
code.push(['`<3`', 'heart'], ['`i <3 u`', 'i heart u'], ['`ily<3`', 'ily heart'], ['`a -> b`', 'a - b'], ['`ty` <3', 'ty heart']);
assert.deepStrictEqual(code.map(([input]) => [input, said(input)]), code);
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
    ['xn--e1afmkfd.xn--p1ai/x?token=demo', '(bob sent a link to a site)'], ['да.нет/может', '(bob sent a link to a site)'],
    // A host nobody knows, by whatever sign it is recognised; and what follows two addresses in one word.
    ['//localhost/secret', '(bob sent a link to a site)'], ['//intranet:8080/secret?token=1', '(bob sent a link to a site)'], ['//alice:secret@localhost/x', '(bob sent a link to a site)'], ['//[::1]/secret', '(bob sent a link to a site)'], ['//алиса:secret@пример.испытание/x', '(bob sent a link to a site)'],
    ['localhost:3000/secret', '(bob sent a link to a site)'], ['localhost/secret', '(bob sent a link to a site)'], ['intranet:8080/secret', '(bob sent a link to a site)'], ['[::1]:8080/secret', '(bob sent a link to a site)'], ['alice:secret@localhost', '(bob sent a link to a site)'], ['alice@localhost/secret', '(bob sent a link to a site)'], ['alice@server.internal/x?token=1', '(bob sent a link to a site)'],
    ['server.internal/secret', '(bob sent a link to a site)'], ['server.internal:8080/secret', '(bob sent a link to a site)'], ['пример.испытание/secret', '(bob sent a link to a site)'], ['例え。テスト/secret', '(bob sent a link to a site)'], ['example.newending/secret', '(bob sent a link to a site)'],
    ['localhost/secret,example.com/x', '(bob sent a link to a site)'], ['https:／／example.com／secret', '(bob sent a link to example)'], ['example.co\u200Bm/secret', '(bob sent a link to example)'], ['file:/home/secret', '(bob sent a link to a site)'], ['intranet%2Fsecret', '(bob sent a link to a site)'], ['wiki/3f9a8b7c6d5e4f3a2b1c', '(bob sent a link to a site)'],
    // A host nobody knows with a port, a query or a fragment and nothing after it: only "a site" is said.
    ['host.internal#secret', '(bob sent a link to a site)'], ['see host.internal?secret now', 'see (bob sent a link to a site) now'], ['host.internal:8080', '(bob sent a link to a site)'], ['nas.home.arpa:5000.', '(bob sent a link to a site)'],
    ['localhost:3000', '(bob sent a link to a site)'], ['localhost#secret', '(bob sent a link to a site)'], ['[::1]:8080', '(bob sent a link to a site)'], ['[::1]#secret', '(bob sent a link to a site)'], ['пример.испытание#secret', '(bob sent a link to a site)'],
    // Words that only have such a sign in them.
    ...['and/or', 'he/she/they', '24/7', '7.5/10', '$3.50/gallon', '1.5/day', 'rating:10/10', '16:30/17:00', 'U.S./UK', 'a.m./p.m.', 'me@home', '@ann/@ben', '/@ann', '(/@ann)', '//////', 'w\\\\\\\\\\', '//:"', 'f@#k', '2@$5', '^@^', 'n/a', '50%', 'R&B', 'what?why', 'a=b', 'lol//wut', '//TODO', 'C#', 'so:/', '好。真的/假的', 'Jn.3:16', '3.5:1', 'v1.2:30', 'U.S.?', 'i.e.#blessed', '好的。走吧？什么', 'localhost', '10:30', '#streamer2024highlights'].map((w) => [w, w]),
    // Without a scheme, with www, with only //, and the ways an address hides in a word.
    ['alice:secret@www.example.com/x', '(bob sent a link to example)'], ['alice:sec/ret#abc@example.com', '(bob sent a link to example)'], ['alice:www.secret@example.com/x', '(bob sent a link to example)'], ['(alice:secret@example.com)', '((bob sent a link to example)'],
    ['//пример.рф/secret?token=demo', '(bob sent a link to a site)'], ['//example.com/secret', '(bob sent a link to example)'], ['//alice:secret@example.com/x', '(bob sent a link to example)'], ['alice:secret@пример.рф', '(bob sent a link to a site)'],
    ['rtmp://live.example.com/app/live_secret', '(bob sent a link to example)'], ['rtsp://admin:secret@192.168.1.4/stream', '(bob sent a link to a site)'], ['192.168.1.4:8080/x?token=1', '(bob sent a link to a site)'], ['admin:secret@192.168.1.4', '(bob sent a link to a site)'],
    ['foo.bar,example.com/secret?token=1', 'foo.bar,(bob sent a link to example)'], ['host.internal/x?token=1', '(bob sent a link to a site)'], ['example%2Ecom%2Fsecret', '(bob sent a link to a site)'], ['www.shop.example.co.uk/secret', '(bob sent a link to example)'],
    ['https://alice:secret/abc@example.com', '(bob sent a link to a site)'], ['http://localhost:3000/secret', '(bob sent a link to a site)'], ['secret.abc@example.com', '(bob sent a link to example)'], ['see:example.com', 'see:(bob sent a link to example)'],
    ['node.js', '(bob sent a link to node)'], ['v1.2.3 is 10.50', 'v1.2.3 is 10.50'], ['I.gkt', 'I.gkt'], ['and // comment.', 'and // comment.'], ['привет.дети', 'привет.дети'],
];
// The marks around a link are no part of it and are never read: a pair on the link, on words around it, or one left alone.
for (const mark of ['`', '_', '*', '**', '__', '~~', '***', '||']) links.push(
    [`${mark}https://example.com/secret?x=1${mark}`, '(bob sent a link to example)'], [`see ${mark}example.com/secret_a${mark} ok`, 'see (bob sent a link to example) ok'],
    [`${mark}localhost:3000/secret${mark}`, '(bob sent a link to a site)'], [`https://example.com/secret${mark}`, '(bob sent a link to example)'], [`${mark}https://example.com/secret`, '(bob sent a link to example)']);
// A pair around words ending in a link, then punctuation: both marks come off, the words and the punctuation stay.
for (const mark of ['`', '_', '*', '**', '__', '~~', '***']) for (const stop of [',', '!', '.', '?', ';', ':', ')', '!,']) links.push(
    [`${mark}see the site https://example.com/secret?x=1${mark}${stop} ok`, `see the site (bob sent a link to example)${stop} ok`], [`${mark}see localhost:3000/secret${mark}${stop}`, `see (bob sent a link to a site)${stop}`]);
links.push(['`GET https://example.com/secret`', 'GET (bob sent a link to example)'], ['_see https://example.com/secret_', 'see (bob sent a link to example)'], ['**https://example.com/secret is it**', '(bob sent a link to example) is it']);
for (const [input, want] of links) {
    const got = sanitize(input, 500, 'bob').replace(/\s+/g, ' ');
    assert.strictEqual(got, want, input);
    if (got !== input) assert.ok(!/secret|token|key=|%|abc|alice|admin/i.test(got), input + ': nothing else of the address');
}
// The same link three times is said once, like any other run; two of it and three different ones are all said.
const [A, B, C] = ['a', 'b', 'c'].map((x) => `https://example.com/${x}`), SAYS = '(bob sent a link to example)';
for (const [input, times] of [[`${A} ${A} ${A}`, 1], [`${A} ${A}`, 2], [`${A} ${B} ${C}`, 3], [`${A} ${A} ${A} ${B}`, 2], [`${A} ${A} ${A} ${A}`, 1]]) assert.strictEqual(said(input), Array(times).fill(SAYS).join(' '), input);
assert.strictEqual(sanitize('https://example.com/x', 500, 'my_user_'), '(my_user_ sent a link to example)', "the sender's name stays whole");

console.log(`tts-emotes: ${cases.length + spoken.length + code.length + links.length + separatorsAndEmpty.length + 2 * unicodeWordBoundary.length + 6} checks passed`);
