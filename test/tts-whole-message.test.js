// TTS reads a whole message (the owner, 2026-12-03: "it doesnt read out their full tts message when its long it gets cut
// off"): the default length is 1000 characters, longer than a chat message, and a line that must be cut is cut between
// words. server/chat/tts-engine.js sanitize, server/live-context.js defaults, migration 0088.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { sanitize } = require('../server/chat/tts-engine');

const long = 'so I was thinking about the robot and how it drives around the room '.repeat(8).trim();   // 551 characters
assert.ok(long.length > 500);
assert.strictEqual(sanitize(long, 1000, 'bob'), long, 'a long message is read whole at the default length');

const cut = sanitize(long, 200, 'bob');
assert.ok(cut.length <= 200, 'never over the length');
assert.ok(long.startsWith(cut), 'the start of the message');
assert.ok(/\b(so|I|was|thinking|about|the|robot|and|how|it|drives|around|room)$/.test(cut), `ends on a whole word: "${cut.slice(-20)}"`);
assert.strictEqual(long[cut.length], ' ', 'the next character is the space after that word');

// One long word has nowhere to break: cut at the length.
assert.strictEqual(sanitize('a'.repeat(300), 200, 'bob'), 'a'.repeat(200));
// A cut that lands on a space keeps every word before it.
assert.strictEqual(sanitize('aaaa bbbb cccc', 9, 'bob'), 'aaaa bbbb');
// A break far back (under 60 % of the length) would lose too much: cut at the length.
assert.strictEqual(sanitize('ab ' + 'c'.repeat(20), 10, 'bob'), 'ab ccccccc');

// The defaults: a channel with no settings row, and a channel's row from the migration.
const lc = fs.readFileSync(path.join(__dirname, '..', 'server', 'live-context.js'), 'utf8');
assert.ok(/tts_max_length: 1000,/.test(lc), 'a channel without settings reads 1000 characters');
const mig = fs.readFileSync(path.join(__dirname, '..', 'migrations', '0088_tts_reads_whole_messages.sql'), 'utf8');
assert.ok(/SET DEFAULT 1000/.test(mig) && /SET tts_max_length = 1000 WHERE tts_max_length = 200/.test(mig));

console.log('tts-whole-message: ok');
