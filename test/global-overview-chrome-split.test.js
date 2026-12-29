'use strict';
// The Global overview's Chrome matrix is split across files so each one stays well inside the runner's 60 s
// (test/helpers/global-overview-chrome.js FILES). No Chrome here: this checks the split itself.
//  - Together the files still run every cell of the matrix, and each cell once: splitting drops no check.
//  - Every planned file is on disk and runs its plan, and no other file calls the helper, so a half cannot quietly
//    stop running.
//  - No file holds more than MAX_BANNER_CELLS scripted banner cells (48 in one file took the whole 60 s on CI).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { FILES, MAX_BANNER_CELLS, STATES, widths, themes, cellsOf, isBannerCell } = require('./helpers/global-overview-chrome');

// The matrix as it stood in one file per state: no overview yet with scripts, a quiet day with scripts, and a ready
// overview with and without scripts; both themes, member and guest, direct and framed; every width once a line shows.
const expected = [];
for (const [state, js] of [['empty', true], ['quiet', true], ['ready', true], ['ready', false]]) {
    for (const theme of Object.keys(themes)) for (const who of ['member', 'guest']) for (const framed of [false, true]) {
        for (const width of state === 'empty' ? [390] : widths) expected.push([state, who, framed ? 'frame' : 'direct', js ? 'JS' : 'native', width, theme].join('/'));
    }
}

const planned = [];
for (const [label, plan] of Object.entries(FILES)) {
    const cells = cellsOf(plan);
    assert.ok(cells.length > 0, label + ' runs at least one cell');
    const banner = cells.filter(isBannerCell).length;
    assert.ok(banner <= MAX_BANNER_CELLS, label + ' runs ' + banner + ' scripted banner cells; split it so a file has at most ' + MAX_BANNER_CELLS);
    // The stored state only grows within a file: empty steps first.
    const order = plan.steps.map(s => STATES.indexOf(s.state));
    assert.deepEqual(order, [...order].sort((a, b) => a - b), label + ' runs its states in the order they are stored');
    for (const t of plan.themes || []) assert.ok(themes[t], label + ': ' + t + ' is a theme the helper draws');
    planned.push(...cells);
}
assert.deepEqual([...planned].sort(), [...expected].sort(), 'the files together run every cell of the matrix, each once');
console.log('global-overview-chrome-split: ' + planned.length + ' cells over ' + Object.keys(FILES).length + ' files');

const dir = __dirname;
for (const label of Object.keys(FILES)) {
    const file = path.join(dir, label + '.test.js');
    assert.ok(fs.existsSync(file), label + '.test.js is there');
    assert.match(fs.readFileSync(file, 'utf8'), /runGlobalOverviewFile\(__filename\)/, label + '.test.js runs its plan');
}
for (const name of fs.readdirSync(dir).filter(n => n.endsWith('.test.js'))) {
    if (!/\.runGlobalOverviewFile\(/.test(fs.readFileSync(path.join(dir, name), 'utf8'))) continue;
    assert.ok(FILES[name.replace(/\.test\.js$/, '')], name + ' runs a part of the matrix, so it must be in FILES');
}
console.log('global-overview-chrome-split: every planned file is there and nothing else runs the helper');
