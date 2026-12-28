'use strict';
// The person card's Chrome cases are split across files so each stays well inside the runner's 60 s
// (test/helpers/global-person-card-shared-chrome.js FILES): all 24 in one file ran out of its minute on CI under load.
// No Chrome here: this checks the split itself.
//  - Together the files run every width, theme and case once: splitting drops no check.
//  - Every planned file is on disk and runs its plan, and no other file calls the helper.
//  - No file runs more than one width (12 cases).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FILES, WIDTHS, THEMES, CASES, casesOf } = require('./helpers/global-person-card-shared-chrome');

const expected = [];
for (const width of WIDTHS) for (const theme of THEMES) for (const [view, viewer] of CASES) expected.push(`${width}px ${theme} ${view} / ${viewer}`);
assert.equal(expected.length, 24, 'two widths, two themes, six role and scope cases');
const planned = Object.values(FILES).flatMap(casesOf);
assert.deepEqual([...planned].sort(), [...expected].sort(), 'the files together run every case, each once');
for (const [label, width] of Object.entries(FILES)) {
    assert.ok(WIDTHS.includes(width), label + ' runs a width the cases cover');
    assert.ok(casesOf(width).length <= 12, label + ' runs at most 12 cases');
    const file = path.join(__dirname, label + '.test.js');
    assert.ok(fs.existsSync(file), label + '.test.js is there');
    assert.match(fs.readFileSync(file, 'utf8'), /runPersonCardFile\(__filename\)/, label + '.test.js runs its plan');
}
for (const name of fs.readdirSync(__dirname).filter(n => n.endsWith('.test.js'))) {
    if (!/\.runPersonCardFile\(/.test(fs.readFileSync(path.join(__dirname, name), 'utf8'))) continue;
    assert.ok(FILES[name.replace(/\.test\.js$/, '')], name + ' runs a part of the cases, so it must be in FILES');
}
assert.ok(!fs.existsSync(path.join(__dirname, 'global-person-card-shared-chrome.test.js')), 'the 24-case file is split, not kept beside its halves');
console.log('global-person-card-shared-split: ' + planned.length + ' cases over ' + Object.keys(FILES).length + ' files, each file there and running its plan');
