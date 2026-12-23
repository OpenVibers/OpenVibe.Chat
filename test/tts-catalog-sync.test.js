'use strict';
/**
 * Voice ids must agree across the three catalogs a person can equip from:
 *   Chat's VOICE_CATALOG, Live's COSMETICS (category 'voice'), and Inventory's
 *   server/data/live-definitions.json (kind 'live.voice'). An id missing from one
 *   would silently fall back to the default voice.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function repoDir(name) {
    const roots = [process.env.OPENVIBE_REPOS_DIR, path.resolve(__dirname, '../..'), path.resolve(__dirname, '../../..')].filter(Boolean);
    for (const root of roots) {
        for (const candidate of [path.join(root, name), root]) {
            if (fs.existsSync(path.join(candidate, 'server'))) return candidate;
        }
    }
    throw new Error(`cannot find ${name} repo; set OPENVIBE_REPOS_DIR to the folder holding the OpenVibe repos`);
}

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

const chatRoot = repoDir('OpenVibe.Chat');
const liveRoot = repoDir('OpenVibe.Live');
const inventoryRoot = repoDir('OpenVibe.Inventory');
const chat = vm.runInNewContext(objectLiteral(fs.readFileSync(path.join(chatRoot, 'server/chat/tts-engine.js'), 'utf8'), 'VOICE_CATALOG'));
const cosmetics = vm.runInNewContext(objectLiteral(fs.readFileSync(path.join(liveRoot, 'server/monetization/cosmetics.js'), 'utf8'), 'COSMETICS'));
const definitions = JSON.parse(fs.readFileSync(path.join(inventoryRoot, 'server/data/live-definitions.json'), 'utf8')).definitions || [];

const chatIds = Object.keys(chat).sort();
const liveIds = Object.entries(cosmetics).filter(([, c]) => c && c.category === 'voice').map(([id]) => id).sort();
const inventoryIds = definitions.filter((d) => d && d.kind === 'live.voice').map((d) => d.alias).sort();

for (const [label, ids] of [['Chat VOICE_CATALOG', chatIds], ['Live COSMETICS voices', liveIds], ['Inventory live-definitions voices', inventoryIds]]) {
    assert.ok(ids.length > 0, `${label} has voices`);
}
assert.deepStrictEqual(chatIds, liveIds, `Chat VOICE_CATALOG and Live COSMETICS voices disagree: ${JSON.stringify({ onlyChat: chatIds.filter((id) => !liveIds.includes(id)), onlyLive: liveIds.filter((id) => !chatIds.includes(id)) })}`);
assert.deepStrictEqual(chatIds, inventoryIds, `Chat VOICE_CATALOG and Inventory live-definitions voices disagree: ${JSON.stringify({ onlyChat: chatIds.filter((id) => !inventoryIds.includes(id)), onlyInventory: inventoryIds.filter((id) => !chatIds.includes(id)) })}`);
console.log(`tts catalog sync: ${chatIds.length} voice ids agree across Chat, Live and Inventory`);
