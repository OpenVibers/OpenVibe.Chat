'use strict';
// An animation without end runs for as long as the page is open, so it may only move or fade a thing (transform, opacity): the
// browser does that beside the page. One pulsing box-shadow on the live mark kept Global chat's front page 37 % busy with
// nobody touching it (2026-12-28). `ALLOWED`: what is there today and short-lived; it may shrink, never grow.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'public', 'web');
const LIGHT = new Set(['transform', 'opacity', 'translate', 'scale', 'rotate', 'offset-distance', 'animation-timing-function', 'visibility']);
const ALLOWED = [];

const found = [];
for (const file of fs.readdirSync(DIR).filter((f) => f.endsWith('.css')).sort()) {
    const css = fs.readFileSync(path.join(DIR, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const props = new Map();
    for (const m of css.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) {
        const own = props.get(m[1]) || new Set();
        for (const b of m[2].matchAll(/\{([^{}]*)\}/g)) for (const d of b[1].split(';')) if (d.includes(':')) own.add(d.split(':')[0].trim().toLowerCase());
        props.set(m[1], own);
    }
    for (const m of css.matchAll(/animation(?:-name)?\s*:\s*([^;}]*\binfinite\b[^;}]*)/g)) {
        for (const [name, own] of props) {
            if (!new RegExp(`(^|[\\s,])${name}([\\s,]|$)`).test(m[1])) continue;
            const heavy = [...own].filter((p) => !LIGHT.has(p));
            if (heavy.length) found.push(`${file} ${name}: ${heavy.join(', ')}`);
        }
    }
}
const now = [...new Set(found)].sort();
assert.deepStrictEqual(now.filter((x) => !ALLOWED.includes(x)), [], 'an endless animation moves or fades only; draw the ring once and fade it');
assert.deepStrictEqual(ALLOWED.filter((x) => !now.includes(x)), [], 'gone from the stylesheets: take it off the list');
console.log(`endless-animations-light: every endless animation in public/web only moves or fades (${now.length} allowed)`);
