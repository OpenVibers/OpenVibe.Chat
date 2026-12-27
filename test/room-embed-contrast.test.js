'use strict';
// A room embed uses a light page background. Check the brightest possible sRGB
// gradient and sheen combination, not just one animation still. No browser or
// chat records are needed for this conservative palette guard.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../public/web/embed.css'), 'utf8');
const rgb = hex => hex.match(/../g).map(x => parseInt(x, 16));
const linear = x => (x /= 255) <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
const lum = c => c.map(linear).reduce((sum, x, i) => sum + x * [0.2126, 0.7152, 0.0722][i], 0);
for (const name of ['fire', 'golden', 'ice']) {
    const selector = `html[data-theme-mode="light"] .re-msg .name-fx-${name}`;
    const start = source.indexOf(selector + ' {');
    assert.ok(start >= 0, `${name}: embed light-only palette required`);
    const block = source.slice(start, source.indexOf('}', start));
    const gradient = block.match(/background-image:\s*([^;]+);/)[1];
    const stops = [...gradient.matchAll(/#([0-9a-f]{6})/gi)].map(x => rgb(x[1]));
    assert.ok(stops.length >= 3, `${name}: keep a real gradient`);
    // Every sRGB interpolation lies inside these channel extrema. This is a
    // stronger bound than checking only listed stops; allow the brightest sheen.
    let bright = [0, 1, 2].map(i => Math.max(...stops.map(c => c[i])));
    for (const [, r, g, b, alpha] of gradient.matchAll(/rgba\(\s*(\d+),\s*(\d+),\s*(\d+),\s*([.\d]+)\)/g)) {
        const a = Number(alpha);
        bright = bright.map((v, i) => Math.max(v, v * (1-a) + Number([r,g,b][i])*a));
    }
    for (const bg of ['ffffff', 'f4f6fa', 'eef2fb']) {
        const ratio = (lum(rgb(bg)) + .05) / (lum(bright) + .05);
        assert.ok(ratio >= 4.5, `${name} ${bg}: worst-case contrast ${ratio.toFixed(2)}`);
        console.log(`${name} ${bg}: ${ratio.toFixed(2)}:1 minimum`);
    }
    assert.ok(!/animation(?:-name)?\s*:/.test(block), `${name}: preserve shared animation`);
}
