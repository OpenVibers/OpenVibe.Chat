'use strict';
// Actual Read aloud UI and script, with the same inert browser fixture as the
// other Vibe speech tests. No account, provider request or audible output.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { mount, vibe } = require('./helpers/vibe-speech-browser');
const source = fs.readFileSync(path.join(__dirname, '..', 'server/web/vibe-pages.js'), 'utf8');
const page = source.match(/const SPEAK = `([\s\S]*?)`;/)[1] +
    source.match(/const SPEAK_STOP = `([\s\S]*?)`;/)[1].replace('${ICON.speaker}', 'Stop');
const tick = () => new Promise(resolve => setImmediate(resolve));

function fresh(store = { 'ov:speak': JSON.stringify({ on: true, engine: 'openvibe' }) }) {
    return mount({ page, store });
}

for (const code of ['ai.speech_cap_reached', 'ai.allowance_spent']) {
    test(code + ' reads this answer and the next answer with the device voice', async () => {
        const p = fresh();
        p.answer(vibe(11, 'Example first line.'));
        await tick();
        assert.equal(p.fetches.length, 1, 'the original fixture uses its selected voice');
        p.fetches[0].allowance({ code, retry_at: new Date(Date.now() + 60000).toISOString() });
        await tick();
        assert.deepEqual(p.said, ['Example first line.'], 'the refused line continues in the local voice');
        assert.equal(p.audios.length, 0, 'the refused result is not played as a sound');
        assert.match(p.$('[data-vb-speak-note]').textContent, /Using this device.s voice/);
        assert.equal(p.stopShown(), true);
        await p.finish();
        assert.equal(p.stopShown(), false);

        p.answer(vibe(12, 'Example next line.'));
        await tick();
        assert.deepEqual(p.said, ['Example first line.', 'Example next line.']);
        assert.equal(p.fetches.length, 1, 'local fallback is retained for the later line');
        await p.finish();
        const reopened = fresh(p.store);
        reopened.answer(vibe(13, 'Example after reopening.'));
        await tick();
        assert.deepEqual(reopened.said, ['Example after reopening.']);
        assert.equal(reopened.fetches.length, 0);
        await reopened.finish();
    });
}

test('an unrelated refusal does not read the line in a different voice', async () => {
    const p = fresh();
    p.answer(vibe(11, 'Example stopped line.'));
    await tick();
    p.fetches[0].allowance({ code: 'example.unavailable' });
    await tick();
    assert.deepEqual(p.said, []);
    assert.equal(p.stopShown(), false);
    assert.doesNotMatch(p.$('[data-vb-speak-note]').textContent, /Using this device.s voice/);
});
