'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const exceptions = require('./name-display-exceptions.json');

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

// Every listed exception is a real finding in this tree, and nothing else is.
const key = f => `${f.file}: ${f.expression}`;
const bareTree = auditTree(root);
assert.deepEqual([...new Set(bareTree.map(key))].sort(), exceptions.map(key).sort(),
    'without the exceptions the audit reports exactly the listed handles');

const failures = auditTree(root, { exceptions });
assert.deepEqual(failures, [], failures.map(f => `${f.file}:${f.line}: ${f.expression} — ${f.reason}`).join('\n'));
console.log(`Visible names prefer display spelling (openvibe-shared v${installed}); all ${exceptions.length} intentional handle exceptions still apply`);
