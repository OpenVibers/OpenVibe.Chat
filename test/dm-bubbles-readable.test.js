'use strict';
// Your own bubbles, readable (12-12, the owner's phone on a DM in the menu's Chat: "font improve, colorize, revamp"):
// they were white on the theme's accent, 1.9:1 on Actor's teal. In the chat (chat.css) and the embed (embed.css) they
// are the accent with its OKLCH lightness capped, hue and chroma kept: white must read at 4.5:1 or more on every
// built-in theme's accent (openvibe-shared's builtin-themes.js), and the fallback without relative colours is an
// OKLab-deepened accent that is readable on the usual ones.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const css = {
    chat: fs.readFileSync(path.join(root, 'public/web/chat.css'), 'utf8'),
    embed: fs.readFileSync(path.join(root, 'public/web/embed.css'), 'utf8'),
};
const themes = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/package.json')), 'builtin-themes.js'), 'utf8');

const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function oklab([R, G, B]) {
    const [r, g, b] = [R, G, B].map(lin);
    const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s, 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s];
}
function linear([L, a, b]) {
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
    return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s].map((v) => Math.max(0, Math.min(1, v)));
}
const onWhite = (lab) => { const [r, g, b] = linear(lab); return 1.05 / (0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05); };
const accents = [...new Set([...themes.matchAll(/'--accent': '(#[0-9a-fA-F]{6})'/g)].map((m) => m[1].toLowerCase()))];

let failed = 0;
const check = (name, fn) => { try { fn(); console.log(`  ok  ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n${e && e.stack}`); } };

for (const [file, sel] of [['chat', '\\.oc-bubble-mine \\.oc-bubble'], ['embed', '\\.em-me \\.em-bubble']]) {
    check(`${file}.css: white reads at 4.5:1 or more on every built-in theme's accent`, () => {
        assert.ok(accents.length >= 20, `the themes' accents (${accents.length})`);
        const capped = new RegExp(`@supports \\(color: oklch\\(from red l c h\\)\\) \\{ ${sel} \\{ background: ?linear-gradient\\(160deg, oklch\\(from var\\(--accent, ?#[0-9a-f]{6}\\) min\\(l, ([\\d.]+)\\) c h\\), oklch\\(from var\\(--accent, ?#[0-9a-f]{6}\\) min\\(l, ([\\d.]+)\\) c h\\)\\); \\} \\}`).exec(css[file]);
        assert.ok(capped, 'the capped-lightness rule');
        const cap = Math.max(Number(capped[1]), Number(capped[2]));
        const low = accents.map((a) => { const [L, A, B] = oklab(hex(a)); return [a, onWhite([Math.min(L, cap), A, B])]; }).filter(([, c]) => c < 4.5);
        assert.deepStrictEqual(low.map(([a, c]) => `${a} ${c.toFixed(2)}`), []);
        const fb = new RegExp(`${sel} \\{ background: ?color-mix\\(in oklab, var\\(--accent, ?#[0-9a-f]{6}\\) (\\d+)%, (#[0-9a-f]{6})\\)`).exec(css[file]);
        assert.ok(fb, 'the fallback');
        const deep = oklab(hex(fb[2]));
        for (const a of ['#2dd4bf', '#3b82f6', '#5879f6', '#22c55e', '#eab308']) {
            const mix = oklab(hex(a)).map((v, i) => v * Number(fb[1]) / 100 + deep[i] * (1 - Number(fb[1]) / 100));
            assert.ok(onWhite(mix) >= 4.5, `fallback on ${a}: ${onWhite(mix).toFixed(2)}`);
        }
        assert.ok(onWhite(oklab(hex('#2dd4bf'))) < 2, 'white on the old teal bubble was not readable');
    });
}

check('the words on your bubble are white, never a theme\'s dark on-accent', () => {
    assert.match(css.chat, /\.oc-bubble-mine \.oc-bubble \{ background:var\(--accent,#5879f6\); color:#fff;/);
    assert.match(css.embed, /\.em-me \.em-bubble \{ background: color-mix\(in oklab, var\(--accent, #5879f6\) \d+%, #031018\); color: #fff; \}/);
});

if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('dm-bubbles-readable: ok');
