'use strict';
/**
 * Voice ids must agree across the three catalogs a person can equip from:
 *   Chat's VOICE_CATALOG, Live's COSMETICS (category 'voice'), and Inventory's
 *   server/data/live-definitions.json (kind 'live.voice'). An id missing from one
 *   would silently fall back to the default voice.
 *
 * Chat's catalog is read from this checkout. Live's and Inventory's ids come from
 * test/fixtures/voice-catalogs.json, a snapshot taken from those repos at the commits it names, so the
 * check runs where only this repo is checked out (hosted CI). When the sibling repos are present
 * (beside this checkout, or in OPENVIBE_REPOS_DIR, which then must hold both), the snapshot is also
 * checked against their sources. Refresh the snapshot from them with
 *   VOICE_CATALOG_WRITE=1 node test/tts-catalog-sync.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const chatRoot = path.resolve(__dirname, '..');
const fixturePath = path.join(__dirname, 'fixtures', 'voice-catalogs.json');

/** Extract the object literal assigned to `const <name> = { ... };` without executing the module. */
function objectLiteral(source, name) {
    const marker = `const ${name} = {`;
    const start = source.indexOf(marker);
    if (start < 0) throw new Error(`no ${name} catalog`);
    const open = source.indexOf('{', start);
    let depth = 0, quote = null, escaped = false;
    for (let i = open; i < source.length; i++) {
        const c = source[i], next = source[i + 1];
        if (quote) {
            if (escaped) escaped = false;
            else if (c === '\\') escaped = true;
            else if (c === quote) quote = null;
            continue;
        }
        if (c === '/' && next === '/') { i = source.indexOf('\n', i); if (i < 0) break; continue; }
        if (c === '/' && next === '*') { const end = source.indexOf('*/', i + 2); if (end < 0) break; i = end + 1; continue; }
        if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
        if (c === '{') depth++;
        else if (c === '}' && --depth === 0) return `(${source.slice(open, i + 1)})`;
    }
    throw new Error(`unterminated ${name} catalog`);
}

const SOURCES = {
    live: {
        repo: 'OpenVibe.Live',
        file: 'server/monetization/cosmetics.js',
        ids: (text) => Object.entries(vm.runInNewContext(objectLiteral(text, 'COSMETICS')))
            .filter(([, c]) => c && c.category === 'voice').map(([id]) => id).sort(),
    },
    inventory: {
        repo: 'OpenVibe.Inventory',
        file: 'server/data/live-definitions.json',
        ids: (text) => (JSON.parse(text).definitions || [])
            .filter((d) => d && d.kind === 'live.voice').map((d) => d.alias).sort(),
    },
};

/** The sibling checkout of `name` (a folder holding the source file), or null. */
function siblingRepo(name, file) {
    const roots = process.env.OPENVIBE_REPOS_DIR
        ? [process.env.OPENVIBE_REPOS_DIR]
        : [path.resolve(chatRoot, '..'), path.resolve(chatRoot, '../..')];
    for (const root of roots) {
        const dir = path.join(root, name);
        if (fs.existsSync(path.join(dir, file))) return dir;
    }
    return null;
}

function headCommit(dir) {
    try { return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { return null; }
}

const chatIds = Object.keys(vm.runInNewContext(objectLiteral(fs.readFileSync(path.join(chatRoot, 'server/chat/tts-engine.js'), 'utf8'), 'VOICE_CATALOG'))).sort();
const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

// The sibling sources, where they are checked out.
const found = {};
for (const [key, src] of Object.entries(SOURCES)) {
    const dir = siblingRepo(src.repo, src.file);
    if (dir) found[key] = { dir, ids: src.ids(fs.readFileSync(path.join(dir, src.file), 'utf8')) };
    else if (process.env.OPENVIBE_REPOS_DIR) throw new Error(`OPENVIBE_REPOS_DIR has no ${src.repo}/${src.file}`);
}

if (process.env.VOICE_CATALOG_WRITE === '1') {
    for (const [key, src] of Object.entries(SOURCES)) {
        if (!found[key]) throw new Error(`cannot refresh the snapshot: no ${src.repo} checkout beside this one; set OPENVIBE_REPOS_DIR`);
        fixture[key] = { repo: src.repo, file: src.file, commit: headCommit(found[key].dir) || fixture[key].commit, ids: found[key].ids };
    }
    fs.writeFileSync(fixturePath, JSON.stringify(fixture, null, 2) + '\n');
    console.log(`tts catalog sync: wrote ${path.relative(chatRoot, fixturePath)}`);
}

const diff = (a, b) => ({ only: a.filter((id) => !b.includes(id)), missing: b.filter((id) => !a.includes(id)) });

for (const [key, src] of Object.entries(SOURCES)) {
    const snap = fixture[key];
    assert.ok(snap && Array.isArray(snap.ids), `${fixturePath} has ${key} ids`);
    if (found[key]) {
        assert.deepStrictEqual(snap.ids, found[key].ids,
            `${path.relative(chatRoot, fixturePath)} ${key} ids are stale against ${found[key].dir}/${src.file} ` +
            `(${JSON.stringify(diff(found[key].ids, snap.ids))}); refresh: VOICE_CATALOG_WRITE=1 node test/tts-catalog-sync.test.js`);
    }
}

const liveIds = fixture.live.ids;
const inventoryIds = fixture.inventory.ids;
for (const [label, ids] of [['Chat VOICE_CATALOG', chatIds], ['Live COSMETICS voices', liveIds], ['Inventory live-definitions voices', inventoryIds]]) {
    assert.ok(ids.length > 0, `${label} has voices`);
}
assert.deepStrictEqual(chatIds, liveIds, `Chat VOICE_CATALOG and Live COSMETICS voices disagree: ${JSON.stringify({ onlyChat: chatIds.filter((id) => !liveIds.includes(id)), onlyLive: liveIds.filter((id) => !chatIds.includes(id)) })}`);
assert.deepStrictEqual(chatIds, inventoryIds, `Chat VOICE_CATALOG and Inventory live-definitions voices disagree: ${JSON.stringify({ onlyChat: chatIds.filter((id) => !inventoryIds.includes(id)), onlyInventory: inventoryIds.filter((id) => !chatIds.includes(id)) })}`);
const against = Object.keys(SOURCES).map((key) => (found[key] ? `${SOURCES[key].repo} source` : `${SOURCES[key].repo} snapshot ${String(fixture[key].commit).slice(0, 12)}`)).join(', ');
console.log(`tts catalog sync: ${chatIds.length} voice ids agree across Chat, Live and Inventory (${against})`);
