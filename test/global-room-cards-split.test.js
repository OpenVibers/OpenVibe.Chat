'use strict';
// The runner gives each file 60 s: the two widths must be separate files,
// with both themes and both original passes, exactly once. No browser here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

assert.ok(!fs.existsSync(path.join(__dirname, 'global-room-cards-chrome.test.js')), 'split the four-cell file rather than keeping it beside its halves');
const { FILES, casesOf } = require('./helpers/global-room-cards-chrome');
const expected = [390, 1280].flatMap(width => ['dark', 'light'].flatMap(theme => ['native', 'interactive'].map(pass => `${width}px ${theme} ${pass}`)));
const planned = Object.values(FILES).flatMap(casesOf);
assert.deepEqual([...planned].sort(), [...expected].sort(), 'every old width/theme/pass appears once');
assert.equal(Object.keys(FILES).length, 2);
for (const [label, width] of Object.entries(FILES)) {
    assert.equal(casesOf(width).length, 4, label + ' runs one width, both themes and both passes');
    const file = path.join(__dirname, label + '.test.js');
    assert.ok(fs.existsSync(file));
    assert.match(fs.readFileSync(file, 'utf8'), /runRoomCardsFile\(__filename\)/, label + ' runs its plan');
}
for (const name of fs.readdirSync(__dirname).filter(n => n.endsWith('.test.js'))) {
    if (!/\.runRoomCardsFile\(/.test(fs.readFileSync(path.join(__dirname, name), 'utf8'))) continue;
    assert.ok(FILES[name.replace(/\.test\.js$/, '')], name + ' runs a part of the cases so it must be in FILES');
}
console.log('global-room-cards-split: ' + planned.length + ' cases over two files');
