'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const exceptions = require('./name-display-exceptions.json');
const { nameFailures } = require('./helpers/name-display-guard');

// The audit comes from the pinned Shared release, never from a side path: if the pin does not ship it,
// this require fails and so does the run.
const entry = require.resolve('openvibe-shared/name-display-audit');
const { auditSource, auditTree } = require(entry);
const installed = JSON.parse(fs.readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8')).version;
const pinned = /\/archive\/v(\d+\.\d+\.\d+)\.tar\.gz$/.exec(require('../package.json').dependencies['openvibe-shared']);
assert.ok(pinned, 'openvibe-shared is pinned to a release tag');
assert.equal(installed, pinned[1], 'the installed openvibe-shared is the pinned release');

// The guard fires: a bare handle shown as a name is reported; the display-first fallback and an
// element marked data-ov-handle are not.
const flagged = src => auditSource(src, 'server/web/x.js').map(f => f.expression);
assert.deepEqual(flagged("out = '<span class=\"who\">' + esc(person.username) + '</span>';"), ['esc(person.username)']);
assert.deepEqual(flagged('el.textContent = user.username;'), ['user.username']);
assert.deepEqual(flagged("out = '<span class=\"who\">' + esc(person.display_name || person.username) + '</span>';"), []);
assert.deepEqual(flagged("out = '<span data-ov-handle>@' + esc(person.username) + '</span>';"), []);

// The whole-tree check finds a regression in a file nobody listed.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-name-audit-'));
try {
    execFileSync('git', ['init', '-q'], { cwd: tmp });
    fs.mkdirSync(path.join(tmp, 'server'));
    fs.writeFileSync(path.join(tmp, 'server', 'card.js'), "module.exports = p => '<b>' + esc(p.username) + '</b>';\n");
    assert.deepEqual(auditTree(tmp).map(f => `${f.file}: ${f.expression}`), ['server/card.js: esc(p.username)']);
} finally {
    fs.rmSync(tmp, { recursive: true, force: true });
}

// duplicate-expression-not-exempt: an exception covers its one occurrence, not every use of the same
// expression in that file. A legitimate @handle passes; a second, bare display of the same expression fails.
const dup = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-name-audit-dup-'));
try {
    execFileSync('git', ['init', '-q'], { cwd: dup });
    fs.mkdirSync(path.join(dup, 'server'));
    const handle = "module.exports.sub = p => `<small>@${esc(p.username)}</small>`;\n";
    const bare = "module.exports.name = p => `<b>${esc(p.username)}</b>`;\n";
    const listed = [{ file: 'server/card.js', expression: 'esc(p.username)', context: '<small>@${esc(p.username)}</small>', reason: 'Secondary @handle.' }];
    fs.writeFileSync(path.join(dup, 'server', 'card.js'), handle);
    assert.deepEqual(nameFailures(dup, listed), [], 'the listed @handle occurrence is exempt');
    fs.writeFileSync(path.join(dup, 'server', 'card.js'), handle + bare);
    assert.deepEqual(nameFailures(dup, listed).map(f => `${f.file}:${f.line}: ${f.expression}`), ['server/card.js:2: esc(p.username)'],
        'a second, bare use of an exempted expression is reported');
    fs.writeFileSync(path.join(dup, 'server', 'card.js'), bare);
    assert.deepEqual(nameFailures(dup, listed).map(f => `${f.file}:${f.line}: ${f.reason || ''}`),
        ['server/card.js:1: Visible name uses a bare handle; prefer its display name.', 'server/card.js:1: Unused name-audit exception (its occurrence is gone); remove it.'],
        'a bare use cannot take over the exception of a removed @handle');
    assert.equal(nameFailures(dup, [{ ...listed[0], context: undefined }]).length, 2, 'an exception without a context is refused');
} finally {
    fs.rmSync(dup, { recursive: true, force: true });
}

// Every listed exception is one real occurrence in this tree, and nothing else is reported.
const failures = nameFailures(root, exceptions);
assert.deepEqual(failures, [], failures.map(f => `${f.file}:${f.line}: ${f.expression} — ${f.reason}`).join('\n'));
assert.equal(auditTree(root).length, exceptions.length, 'one exception per occurrence');
console.log(`Visible names prefer display spelling (openvibe-shared v${installed}); all ${exceptions.length} intentional handle occurrences still apply`);
