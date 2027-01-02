'use strict';
/**
 * The openvibe-shared Chat deploys is the one package.json pins, and it has everything Chat's server asks of it. A deploy
 * installs from the lockfile (`npm ci`), so the check is made against the lockfile and the installed copy, never against a
 * Shared resolved some other way (a checkout of Shared's main, a newer install beside this one):
 *
 *   - the pin in package.json, the lockfile's root dependency and the lockfile's resolved tarball are the same tag, and the
 *     lockfile's version is that tag's
 *   - the openvibe-shared installed here is that version, so the checks below and every other test read what ships
 *   - every `require('openvibe-shared/<name>')` in server/ is exported by it (else the boot fails with
 *     ERR_PACKAGE_PATH_NOT_EXPORTED when server/app.js loads the pages), and every `url('<file>')` the pages give /shared
 *     is a file it serves (else the page names a /shared/<file> that answers 404)
 *
 * openvibe-shared/ov-relay-lines (the paid lines and linked people, Shared #1564) is first in v4.604.0.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { suite } = require('./helpers');

const t = suite('shared-pin');
const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
const TAG_RE = /\/openvibe\.shared\/archive\/v(\d+\.\d+\.\d+)\.tar\.gz$/;

function serverFiles(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) serverFiles(p, out);
        else if (e.name.endsWith('.js')) out.push(p);
    }
    return out;
}
const SOURCES = serverFiles(path.join(ROOT, 'server')).map((file) => ({ file: path.relative(ROOT, file), text: fs.readFileSync(file, 'utf8') }));
const uses = (re) => {
    const found = new Map();
    for (const { file, text } of SOURCES) for (const m of text.matchAll(re)) if (!found.has(m[1])) found.set(m[1], file);
    return found;
};

const pin = pkg.dependencies['openvibe-shared'];
const locked = lock.packages['node_modules/openvibe-shared'];

t('package.json, the lockfile and its tarball name one tag of openvibe-shared', () => {
    assert.match(pin, TAG_RE, 'pinned to a tag');
    const tag = TAG_RE.exec(pin)[1];
    assert.strictEqual(lock.packages[''].dependencies['openvibe-shared'], pin, 'the lockfile records the same pin');
    assert.ok(locked, 'the lockfile installs openvibe-shared');
    assert.strictEqual(locked.resolved, pin, 'the lockfile resolves the pinned tarball');
    assert.strictEqual(locked.version, tag, 'the lockfile\'s version is the tag\'s');
    assert.match(locked.integrity || '', /^sha512-/, 'with its hash');
});

t('the openvibe-shared installed here is the locked one', () => {
    const installed = require('openvibe-shared/package.json').version;
    assert.strictEqual(installed, locked.version, `installed openvibe-shared ${installed} is not the locked ${locked.version}: run npm ci`);
});

t('every openvibe-shared module the server requires is exported by the pinned version', () => {
    const wanted = uses(/require\(\s*['"]openvibe-shared\/([^'"]+)['"]\s*\)/g);
    assert.ok(wanted.has('ov-relay-lines'), 'the paid lines and linked people come from openvibe-shared');
    for (const [name, file] of wanted) {
        try { require.resolve(`openvibe-shared/${name}`); } catch (err) {
            assert.fail(`${file} requires openvibe-shared/${name}, which openvibe-shared ${locked.version} does not export (${err.code})`);
        }
    }
    const relayLines = require('openvibe-shared/ov-relay-lines');
    for (const fn of ['shape', 'paid']) assert.strictEqual(typeof relayLines[fn], 'function', `ov-relay-lines ${fn}()`);
});

t('every /shared file the pages name is served by the pinned version', () => {
    const shared = require('openvibe-shared/files');
    const season = require('openvibe-shared/theme-season');
    const wanted = uses(/\b(?:ovServe|serve)\.url\(\s*['"]([^'"]+)['"]/g);
    for (const name of ['ov-relay-lines.js', 'ov-relay-lines.css']) assert.ok(wanted.has(name), `the layout loads ${name}`);
    for (const [name, file] of wanted) {
        if (name === season.NAME) continue;
        assert.ok(shared.isBrowserFile(name), `${file} names /shared/${name}, which openvibe-shared ${locked.version} does not serve`);
        assert.ok(fs.existsSync(shared.path(name)), `/shared/${name} is in the package`);
    }
});

t.run();
