'use strict';
/**
 * A cloud voice that cannot speak still speaks as itself (server/chat/tts-engine.js; plan 121, 2026-10-22 "equipped
 * voices sound the same"):
 *   - when Exchange refuses, two equipped voices speak with two different local espeak voices, not both as Gary;
 *   - every Google and Polly voice has its own local stand-in, male or female as the voice is, none an espeak
 *     catalog voice, and all different;
 *   - the failure is warned once in ten minutes, not once a message, and an equipped voice Chat does not know is
 *     warned once per id.
 * espeak and the network are stand-ins: child_process records espeak's arguments, fetch refuses as Exchange.
 */
const assert = require('assert');
const fs = require('fs');
const cp = require('child_process');

const espeakRuns = [];
cp.execFileSync = () => 'eSpeak NG text-to-speech: 1.51\n';
cp.execFile = (bin, args, opts, cb) => {
    if (bin === 'ffmpeg') { setImmediate(() => cb(new Error('no ffmpeg in this test'))); return { stdin: { on() {}, end() {} } }; }
    espeakRuns.push(args);
    fs.writeFileSync(args[args.indexOf('-w') + 1], Buffer.alloc(64));
    setImmediate(() => cb(null));
    return { stdin: { on() {}, end() {} } };
};

const ctx = require('../server/live-context');
const SETTINGS = { tts_enabled: 'true', tts_exchange: 'true', tts_default_voice: 'gary' };
ctx.getSetting = (k) => (Object.prototype.hasOwnProperty.call(SETTINGS, k) ? SETTINGS[k] : null);
require('../server/ai/client')._setTokens({ getToken: async () => 'test-token' });
let exchangeCalls = 0;
globalThis.fetch = async () => { exchangeCalls++; return { ok: false, status: 503, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) }; };

const warnings = [];
console.warn = (m) => { warnings.push(String(m)); };
console.error = () => {};
console.log = ((log) => (...a) => { if (!String(a[0]).startsWith('[TTS]')) log(...a); })(console.log);

const tts = require('../server/chat/tts-engine');
const CHATTER = 'usr_01M9PEV4SRA6K394AM27781Q4X';
const spoke = (args) => [args[args.indexOf('-v') + 1], args[args.indexOf('-p') + 1], args[args.indexOf('-s') + 1]].join('|');

(async () => {
    // Exchange refuses: each voice speaks with its own local voice, still labelled as the voice that was equipped.
    const vegas = await tts.synthesize('Ladies and gentlemen', 'voice_vegas', 'josh', null, CHATTER);
    const ruth = await tts.synthesize('hello', 'pl_ruth_neural', 'ann', null, CHATTER);
    const sally = await tts.synthesize('hi', 'gc_silicon_sally', 'bo', null, CHATTER);
    assert.strictEqual(exchangeCalls, 3, 'Exchange was asked each time');
    assert.deepStrictEqual([vegas.voiceId, vegas.fallback, vegas.engine], ['voice_vegas', true, 'espeak-ng']);
    assert.deepStrictEqual([ruth.voiceId, ruth.fallback], ['pl_ruth_neural', true]);
    const heard = espeakRuns.map(spoke);
    const gary = tts.VOICE_CATALOG.gary.params;
    assert.strictEqual(new Set(heard).size, 3, `three voices, three sounds: ${heard}`);
    for (const h of heard) assert.notStrictEqual(h, `${gary.voice}|${gary.pitch}|${gary.speed}`, 'none of them is Gary');
    assert.match(heard[0], /^en\+m\d\|/, 'the Vegas Announcer stays a man');
    assert.match(heard[1], /^en\+f\d\|/, 'Ruth stays a woman');

    // The failure is in the journal once, not once a message.
    assert.strictEqual(warnings.filter((w) => w.includes('Exchange speech failed')).length, 1, 'one Exchange warning');

    // Every cloud voice has a stand-in of its own.
    const C = tts.VOICE_CATALOG;
    const S = tts.LOCAL_STAND_INS;
    const cloud = Object.entries(C).filter(([, v]) => v.engine === 'google-cloud' || v.engine === 'amazon-polly');
    const espeakSounds = new Set(Object.values(C).filter((v) => v.engine === 'espeak-ng').map((v) => `${v.params.voice}|${v.params.pitch}|${v.params.speed}`));
    const sounds = cloud.map(([id, v]) => {
        assert.ok(S[id], `${id} has a local stand-in`);
        const female = (v.cloudVoice || v.googleStandIn).gender === 'FEMALE';
        assert.match(S[id].params.voice, female ? /^en\+f\d$/ : /^en\+m\d$/, `${id} keeps its gender`);
        const sound = `${S[id].params.voice}|${S[id].params.pitch}|${S[id].params.speed}`;
        assert.ok(!espeakSounds.has(sound), `${id}'s stand-in is not an espeak catalog voice`);
        return sound;
    });
    assert.strictEqual(new Set(sounds).size, cloud.length, 'every stand-in is a different sound');
    assert.strictEqual(S.voice_vegas.params.voice, espeakRuns[0][espeakRuns[0].indexOf('-v') + 1], 'the table is what speaks');

    // An equipped voice Chat does not know: warned once per id, never for a known one.
    assert.strictEqual(tts.warnUnknownVoice('voice_new_from_live'), true);
    assert.strictEqual(tts.warnUnknownVoice('voice_new_from_live'), false, 'once per id in ten minutes');
    assert.strictEqual(tts.warnUnknownVoice('voice_vegas'), false, 'a catalog voice is not warned');
    assert.ok(warnings.some((w) => w.includes('voice_new_from_live') && w.includes('VOICE_CATALOG')));

    console.log('tts local stand-ins: all checks passed');
})().catch((e) => { console.log(e); process.exit(1); });
