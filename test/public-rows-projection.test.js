'use strict';
// Chat#988 FIX round 5: the public projection must strip raw channel-sound arguments from native and relayed
// sounds on every public path (history, live delivery, mirrors) while preserving the public sound fields and the
// stored shape; goal-reached cards must keep approved Live-uploaded media URLs (/data/offline/...) and refuse
// unsafe URLs with the safe fallback.
const assert = require('assert');
const { sanitizePublicMetadata, publicFrameJson, publicRows } = require('../server/chat/public-rows');

const publicSound = { command: 'honk', pitch: 1.5, speed: 0.75, pitchShift: -2, emoteCode: 'bell' };
const rawSound = { ...publicSound, args: 'SECRET-RAW-ARGS <script>x</script>', secret: 'sound-secret' };

// Native channel sound frame: top-level sound is projected for Stream, Global and mirrors; input/storage unchanged.
const native = { type: 'chat', id: 9001, message: 'played !honk', message_type: 'channel-sound', sound: rawSound };
const nativeWire = JSON.parse(publicFrameJson(native));
assert.deepStrictEqual(nativeWire.sound, publicSound, 'native live sound sends only public fields');
assert.strictEqual(nativeWire.sound.args, undefined);
assert.strictEqual(native.sound.args, rawSound.args, 'projection does not mutate the stored/input sound object');
assert.ok(!publicFrameJson(native).includes('SECRET-RAW-ARGS'));
assert.ok(!publicFrameJson(native).includes('sound-secret'));

// Relayed sound frame: metadata.sound and any top-level sound use the same public fields, string metadata included.
const relayed = {
    type: 'chat', id: 9002, message: 'played !chime', message_type: 'channel-sound',
    source_platform: 'twitch', source_channel: 'twitch:outside',
    sound: { command: 'chime', speed: 1.25, args: 'RELAY-ARGS-SECRET' },
    metadata: JSON.stringify({ sound: { command: 'chime', speed: '1.25', pitchShift: '-2', emoteCode: 'bell', args: 'RELAY-META-SECRET' }, note: 'drop-me' }),
};
const relayedWire = JSON.parse(publicFrameJson(relayed));
assert.deepStrictEqual(relayedWire.sound, { command: 'chime', speed: 1.25 });
assert.deepStrictEqual(typeof relayedWire.metadata === 'string' ? JSON.parse(relayedWire.metadata) : relayedWire.metadata, { sound: { command: 'chime', speed: 1.25, pitchShift: -2, emoteCode: 'bell' } });
assert.ok(!publicFrameJson(relayed).includes('RELAY-ARGS-SECRET'));
assert.ok(!publicFrameJson(relayed).includes('RELAY-META-SECRET'));

// History/row projection strips top-level and metadata sound args without touching unrelated protocols.
const rows = publicRows([{
    id: 9003,
    sound: rawSound,
    metadata: JSON.stringify({ sound: { command: 'honk', speed: 0.75, pitchShift: -2, args: 'HISTORY-ARGS-SECRET' } }),
}]);
assert.deepStrictEqual(rows[0].sound, { command: 'honk', pitch: 1.5, speed: 0.75, pitchShift: -2, emoteCode: 'bell' });
assert.deepStrictEqual(JSON.parse(rows[0].metadata), { sound: { command: 'honk', speed: 0.75, pitchShift: -2 } });
assert.ok(!JSON.stringify(rows).includes('HISTORY-ARGS-SECRET'));
const unrelated = { type: 'vibe-coding', event: { id: 'step', metadata: { display: 'kept' }, sound: { command: 'x', args: 'keep' } } };
assert.strictEqual(publicFrameJson(unrelated), JSON.stringify(unrelated), 'other protocols are not rewritten');

// Goal-reached images: Live uploads store a relative /data/offline path; approved media stays, unsafe URLs fall back.
const goal = (image, mediaType = 'image') => sanitizePublicMetadata({ kind: 'goal-reached', title: 'Goal', target: 500, by: 'Fan', image, media_type: mediaType });
assert.deepStrictEqual(goal('/data/offline/goal-42-abc123.webp'), {
    kind: 'goal-reached', title: 'Goal', target: 500, by: 'Fan', image: '/data/offline/goal-42-abc123.webp', media_type: 'image',
}, 'approved Live-uploaded goal image path is preserved');
assert.deepStrictEqual(goal('/data/offline/goal-42-abc123.webm', 'video'), {
    kind: 'goal-reached', title: 'Goal', target: 500, by: 'Fan', image: '/data/offline/goal-42-abc123.webm', media_type: 'video',
}, 'approved Live-uploaded goal video path is preserved');
assert.strictEqual(goal('https://openvibe.media/g').image, 'https://openvibe.media/g', 'https media URL remains accepted');
assert.strictEqual(goal(null).image, null, 'null image stays the explicit safe fallback');
for (const unsafe of [
    '/data/offline/../secret.webp', '/data/offline/sub/dir.webp', '//evil.example/x.webp',
    'http://openvibe.live/data/offline/goal-1-a.webp', 'javascript:alert(1)', 'data:image/png;base64,AAAA',
    '/other/path.webp', '/data/offline/goal-1-a.webp" onerror="x', 'x'.repeat(1001),
]) {
    const out = goal(unsafe);
    assert.ok(out, `goal metadata remains with fallback for ${unsafe}`);
    assert.ok(!('image' in out), `unsafe image URL is refused: ${unsafe}`);
}
const relativeMeta = JSON.stringify({ kind: 'goal-reached', title: 'Goal', target: 500, image: '/data/offline/goal-9-z.webm', media_type: 'video' });
const relativeRows = publicRows([{ id: 9004, metadata: relativeMeta }]);
assert.strictEqual(JSON.parse(relativeRows[0].metadata).image, '/data/offline/goal-9-z.webm', 'history keeps the approved relative goal media path');

console.log('public-rows-projection: sounds send only public fields everywhere and goal media keeps approved Live paths/fallbacks');
