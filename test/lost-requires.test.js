'use strict';
// Every require('./…') in server/ leads to a file. One inside a function fails only when it runs, and a catch around it hides that: Vibe's
// personas were never made for 24 days because server/rooms/ asked for ./persona and the file is server/persona/ (2026-12-06).
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', 'server');
const lost = [];
let seen = 0;
(function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== 'node_modules') walk(p); continue; }
        if (!e.name.endsWith('.js')) continue;
        fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
            if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
            for (const m of line.matchAll(/(?<![\w.'"`])require(?:\.resolve)?\((['"])(\.{1,2}\/[^'"]+)\1\)/g)) {
                seen += 1;
                try { require.resolve(path.resolve(dir, m[2])); } catch { lost.push(`${path.relative(ROOT, p)}:${i + 1} ${m[2]}`); }
            }
        });
    }
})(ROOT);
assert.ok(seen > 100, `the requires were found (${seen})`);
assert.deepStrictEqual(lost, [], 'every require leads to a file');
console.log(`lost requires: none of ${seen}`);
