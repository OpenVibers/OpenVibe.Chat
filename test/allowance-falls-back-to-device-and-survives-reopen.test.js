'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { mount: mountBrowser, vibe } = require('./helpers/vibe-speech-browser');
const source = fs.readFileSync(require('node:path').join(__dirname, '../server/web/vibe-pages.js'), 'utf8');
const box = /const SPEAK = `([\s\S]*?)`;/m.exec(source)[1];
const stop = /const SPEAK_STOP = `([\s\S]*?)`;/m.exec(source)[1].replace('${ICON.speaker}', 'Stop');
const mount = options => mountBrowser({ page: box + stop, ...options });
const tick = () => new Promise(resolve => setImmediate(resolve));
const PAID = { 'ov:speak': JSON.stringify({ on: true, engine: 'openvibe' }) };
(async () => {

    const store = { ...PAID };
    const p = mount({ store });
    p.answer(vibe(1001, 'First line.')); await tick();
    assert.equal(p.fetches.length, 1);
    p.fetches[0].allowance(); await tick(); await tick();
    assert.deepEqual(p.said, ['First line.']);
    await p.finish();
    p.answer(vibe(1002, 'Next line.')); await tick();
    assert.equal(p.fetches.length, 1, 'no more paid requests today');
    assert.deepEqual(p.said, ['First line.', 'Next line.']);
    assert.match(p.$('[data-vb-speak-note]').textContent, /device.*voice/);
    await p.finish();
    const reopened = mount({ store });
    reopened.answer(vibe(1003, 'After reopening.')); await tick();
    assert.equal(reopened.fetches.length, 0, 'the pause survives reopening');
    assert.deepEqual(reopened.said, ['After reopening.']);
    await reopened.finish();

    // The pause ends when the answer says the allowance resets, not always at midnight.
    const soon = new Date(Date.now() + 2 * 3600 * 1000).toISOString();
    const told = { ...PAID };
    const q = mount({ store: told });
    q.answer(vibe(2001, 'Told when.')); await tick();
    q.fetches[0].allowance({ retry_at: soon }); await tick(); await tick();
    assert.equal(Number(told['ov:voice-allowance:sub:usr_ann']), Date.parse(soon), 'paused until the reset AI sent back');
    await q.finish();

    // Someone who reads with this device's voice anyway is not told about a pause of the paid voices.
    const device = { ...store };
    const d = mount({ store: device });
    assert.match(d.$('[data-vb-speak-note]').textContent, /device.*voice/, 'paid voices picked: the pause is explained');
    d.change(d.$('[data-vb-speak-engine]'), 'device');
    assert.doesNotMatch(d.$('[data-vb-speak-note]').textContent, /free AI starts again/, 'device voice picked: no pause note');
    assert.match(d.$('[data-vb-speak-note]').textContent, /^Free/);
    console.log('An exhausted allowance reads current and future answers on-device, including after reopening');
})().catch(err => { console.error(err); process.exitCode = 1; });
