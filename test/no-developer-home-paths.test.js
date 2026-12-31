'use strict';
// Browser checks must not depend on a checkout in one developer's home directory.
// Scan the entire test tree, including fixtures, and print only relative filenames.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const homePath = /\/(?:home|Users)\//;
const refersToHome = (source) => homePath.test(source);

// These synthetic strings keep the scanner's own source free of the forbidden literals.
const fixturePath = (root) => ['', root, 'example', 'fixture.js'].join('/');
assert.equal(refersToHome(fixturePath('home')), true, 'Linux home path refused');
assert.equal(refersToHome(fixturePath('Users')), true, 'macOS home path refused');
assert.equal(refersToHome('./helpers/fixture.js'), false, 'relative fixture accepted');
assert.equal(refersToHome('openvibe-shared/browser-harness'), false, 'package import accepted');

const root = path.join(__dirname, '..');
const offenders = [];
(function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile() && refersToHome(fs.readFileSync(file, 'utf8'))) {
            offenders.push(path.relative(root, file).split(path.sep).join('/'));
        }
    }
})(__dirname);
offenders.sort();

assert.equal(offenders.length, 0, 'Developer-home path references in test files:\n' + offenders.join('\n'));
console.log('No developer-home path references in the test tree.');
