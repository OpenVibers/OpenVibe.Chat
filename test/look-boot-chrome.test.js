'use strict';
// The colours are right at the first paint (the owner, 12-25: the page flashes). theme-loader.js loads deferred, and
// before it only Shared's critical script painted, and only a picked theme (ov_theme). In a real Chrome, with every
// outside script held back on the second visit (only the page's own inline scripts run: what the first paint shows),
// the page paints the same --accent and --bg-primary, and the same body ground, as the finished page of the first visit:
//   - a visitor on the default look (or the season's);
//   - a visitor who picked a theme (Paper, a light one);
//   - a visitor who picked Paper with light and dark on Auto, on a dark device: the loader paints Paper's dark half,
//     not the ov_theme the critical script knows;
//   - a browser from before this change, which kept only ov_theme and no painted look (ov_paint): Paper still;
//   - a visitor who picked Paper here and then follows a link from an older OpenVibe tab (?ov_look= with older dates):
//     Paper, the choice theme-loader.js keeps, not the link's old colours (review of #1143);
//   - Paper on both tabs, the theme newer here and the display newer on the link (Auto to Manual, on a dark device):
//     the loader keeps this theme and takes the link's display, so the page finishes in light Paper, and the first
//     paint is that, not the dark Paper painted here last (review of #1143, point 3);
//   - Paper on both tabs, chosen more recently here; the other tab changes its clock and previews Vibe (?ov-try=) and
//     its link carries Paper's id with Vibe's painted colours: the loader here paints Paper, so the first paint is Paper,
//     not Vibe's dark colours (review of #1143, point 3 of the second round).
//   - Chat on Paper with Auto on a dark device; the other tab saves a newer customized Ocean Deep on Manual, previews Paper
//     and follows its link: the loader keeps that custom theme with the link's (Paper's) colours, so the first paint is
//     Paper, not the dark Paper (Hacker) painted here last (review of #1143, point 3 of the third round).
// Merged with main's first paint (#1142): the head starts with one script, Shared's look-boot weighed by main's rule
// for a link's theme and display, then Shared's ov_theme script only when look-boot painted nothing; this PR's check
// that a link's paint is a paint of the theme the loader keeps (a preview is not) sits inside that rule, and Shared's
// legal pages get the same script in place of their own ov_theme script.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { KEYS } = require('openvibe-shared/look-boot');
const { legalPages, inlineScriptHashes } = require('../server/web/layout');
// The page and the Chrome visits: test/helpers/look-boot-chrome.js (look-boot-wide- and look-boot-legal-chrome.test.js
// visit the other two targets, each its own file so each runs inside the runner's 60 s).
const { page, run } = require('./helpers/look-boot-chrome');

// The markup: one script paints first (look-boot, then the ov_theme script only when look-boot painted nothing), before
// any stylesheet and the theme loader; no other script paints ov_theme over it; the page's policy allows it either way.
const html = page();
const inline = (doc) => doc.split(/<script(?: nonce="[^"]*")?>/).slice(1).map((x) => x.split('</script>')[0]);
// Chat's look-boot: the inline script that reads ov_paint (Shared's, taking a link's look only when the loader keeps it).
const BOOT = inline(html).find((x) => x.includes("getItem('ov_paint')") && x.includes('ov_look')) || '';
const boot = BOOT ? html.indexOf(BOOT) : -1;
assert.ok(boot > 0, 'the page carries look-boot');
assert.ok(BOOT.includes("var r=localStorage.getItem('ov_theme')"), 'with the ov_theme script inside it, for a browser that kept no paint');
assert.deepEqual(inline(html).filter((x) => x.includes("getItem('ov_theme')")), [BOOT], 'and no other script paints ov_theme over the kept look');
const firstSheet = html.indexOf('rel="stylesheet"'), seasonSheet = html.indexOf('href="/shared/theme-season.css');
assert.ok(boot < html.indexOf('theme-loader.js'), 'before the theme loader');
if (seasonSheet >= 0) {
    assert.ok(firstSheet < seasonSheet && seasonSheet < boot, 'the season sheet is directly before look-boot');
    assert.ok(boot < html.indexOf('rel="stylesheet"', seasonSheet), 'look-boot is before the ordinary stylesheets');
} else assert.ok(boot < firstSheet, 'old Shared: before any stylesheet');
assert.ok(inlineScriptHashes(html).includes(`'sha256-${crypto.createHash('sha256').update(BOOT, 'utf8').digest('base64')}'`), 'the hash policy names look-boot');
assert.ok(page({ nonce: 'abc' }).includes(`<script nonce="abc">${BOOT}</script>`), 'a nonce page gives look-boot its nonce');
// Shared's legal pages: the same script in place of their own ov_theme script, before their deferred theme loader.
const legalHtml = (url) => {
    let out = null;
    const res = { send: (b) => { out = b; return res; }, set: () => res, setHeader() {}, type: () => res, status: () => res, end() {} };
    legalPages()({ path: url, url, originalUrl: url, method: 'GET', headers: {}, get: () => '', query: {} }, res, () => {});
    return String(out || '');
};
for (const url of ['/terms', '/privacy', '/dmca']) {
    const doc = legalHtml(url);
    assert.ok(doc.includes(`<script>${BOOT}</script>`), `${url} carries look-boot`);
    assert.deepEqual(inline(doc).filter((x) => x.includes("getItem('ov_theme')")), [BOOT], `${url}: no other script paints ov_theme over it`);
    assert.ok(doc.indexOf(BOOT) < doc.indexOf('/shared/theme-loader.js'), `${url}: before its deferred theme loader`);
}

// What look-boot paints when a link from another OpenVibe page carries a look (?ov_look=, read after an OpenVibe page):
// the link's look only when it is newer than this browser's choice, as theme-loader.js's adoptLook keeps it; otherwise
// this browser's last paint. Run in a bare context, so it is checked without a Chrome too.
// The link's paint names what its tab painted (data-theme): by default the link's own theme; `painted` replaces that.
const paintOf = ({ link = null, local = {}, referrer = 'https://openvibe.live/', painted = null, dark = null, colours = null } = {}) => {
    const props = {};
    const style = { length: 0, setProperty: (k, v) => { if (!(k in props)) style.length += 1; props[k] = v; } };
    const root = { style, setAttribute() {} };
    const store = { ov_paint: JSON.stringify({ k: KEYS.map((k) => (k === '--accent' ? '#abc' : '')), a: {}, at: 1 }), ...local };
    const L = link && { v: 1, d: {}, t: 'paper', c: 0, ...link };
    const token = L && Buffer.from(JSON.stringify({ ...L, p: { k: colours || KEYS.map((k) => (k === '--accent' ? '#123' : '')), a: painted || { 'data-theme': L.t } } })).toString('base64url');
    vm.runInNewContext(BOOT, {
        window: {}, addEventListener() {}, document: { documentElement: root, referrer, querySelector: () => seasonSheet >= 0 ? {} : null, getElementById: () => null }, location: { search: token ? `?ov_look=${token}` : '' },
        localStorage: { getItem: (k) => (k in store ? store[k] : null) }, atob: (x) => Buffer.from(x, 'base64').toString('latin1'), URL,
        ...(dark === null ? {} : { matchMedia: (q) => ({ matches: q === '(prefers-color-scheme: dark)' && dark }) }),
    });
    return props['--accent'] || null;
};
const NOW = Date.now(), HOUR = 3600e3;
// The theme picked here (ov_theme); its accent #def is what Shared's ov_theme script paints when look-boot paints nothing.
const picked = (at) => JSON.stringify({ id: 'paper', variables: { '--accent': '#def' }, at });
assert.equal(paintOf(), '#abc', 'no link: this browser\'s last paint');
const plainPaint = JSON.stringify({ k: KEYS.map(k => k === '--accent' ? '#abc' : ''), a: {}, f: 0 });
assert.equal(paintOf({ local: { ov_paint: plainPaint, ov_theme: picked(NOW) } }), seasonSheet >= 0 ? null : '#abc',
    'a plain saved paint leaves today\'s stylesheet in force, rather than repainting the fallback');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: NOW - HOUR }, local: { ov_theme: picked(NOW), ov_display: JSON.stringify({ at: NOW }) } }), '#abc',
    'a link from an older tab: the theme just picked here, not the link\'s');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: 0 }, local: { ov_theme: picked(NOW) } }), '#abc', 'an older theme on the link, no display dates');
assert.equal(paintOf({ link: { t: 'default', ta: NOW - HOUR, da: NOW }, local: { ov_theme: picked(NOW - 1000) } }), '#def', 'a newer display does not bring an older, other theme: the theme picked here (main\'s rule, #1142)');
// Mixed dates (review of #1143, point 3): the loader takes the theme and the display each on its own date, so the link's
// paint is the finished page's when what it would lose is the same as what is kept here.
const display = (o, at) => JSON.stringify({ motion: 'auto', text: '100', scheme: 'auto', ...o, at });
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: NOW, d: { scheme: 'manual' } }, local: { ov_theme: picked(NOW), ov_display: display({}, NOW - HOUR) } }), '#123',
    'the same theme, newer here; a newer display on the link: the link\'s paint (this theme, its display)');
assert.equal(paintOf({ link: { t: 'paper', c: 1, ta: NOW - HOUR, da: NOW }, local: { ov_theme: picked(NOW) } }), '#def', 'a custom theme on the link is not the same theme: the theme picked here');
assert.equal(paintOf({ link: { ta: NOW - HOUR, da: NOW }, local: { ov_theme: JSON.stringify({ id: 'paper', variables: { '--accent': '#def' }, custom: true, at: NOW }) } }), '#def', 'nor is a custom one here: the theme picked here');
assert.equal(paintOf({ link: { t: 'default', ta: NOW, da: NOW - HOUR, d: { scheme: 'auto', motion: 'auto' } }, local: { ov_theme: picked(NOW - HOUR), ov_display: display({}, NOW) } }), '#123',
    'a newer theme on the link, the same display newer here: the link\'s paint');
assert.equal(paintOf({ link: { t: 'default', ta: NOW, da: NOW - HOUR, d: { scheme: 'manual' } }, local: { ov_theme: picked(NOW - HOUR), ov_display: display({}, NOW) } }), '#123',
    'a newer theme on the link, another display newer here: the link\'s paint, the theme that will show (main\'s rule, #1142)');
assert.equal(paintOf({ link: { t: 'default', ta: NOW - HOUR, da: NOW, d: { scheme: 'manual' } }, local: { ov_theme: picked(NOW), ov_display: display({}, NOW - HOUR) } }), '#def',
    'another theme newer here, a newer display on the link: the theme picked here, not the stale kept paint (main\'s rule, #1142)');
assert.equal(paintOf({ link: { ta: 0, da: NOW, d: null }, local: { ov_display: display({}, NOW - HOUR) } }), '#123', 'a display date is weighed as main\'s rule weighs it (#1142): the link\'s paint');
assert.equal(paintOf({ link: { ta: NOW, da: NOW }, local: { ov_theme: picked(NOW), ov_display: JSON.stringify({ at: NOW }) } }), '#123', 'the same dates: the link\'s paint of the same theme (main\'s rule, #1142)');
assert.equal(paintOf({ link: { ta: NOW, da: 0 }, local: { ov_theme: picked(NOW - HOUR) } }), '#123', 'a newer link: the link\'s look');
assert.equal(paintOf({ link: { ta: NOW, da: 0 } }), '#123', 'a newer link, nothing picked here: the link\'s look');
assert.equal(paintOf({ link: { ta: NOW + 10 * HOUR, da: 0 }, local: { ov_theme: picked(NOW + 5 * HOUR) } }), '#abc', 'a date from the future counts as now, as the loader clamps it');
assert.equal(paintOf({ link: { ta: NOW, da: 0 }, referrer: 'https://example.com/' }), '#abc', 'a link not from an OpenVibe page is not read');
// A tab previewing a theme (?ov-try=) paints the preview while its link names the saved theme; the loader here paints the
// saved one, so the preview's paint is not taken (review of #1143, point 3 of the second round). Paper saved on both,
// newer here; the link has the newer display (a 24-hour clock) and the preview of Vibe painted.
const clockLink = { ta: NOW - HOUR, da: NOW, d: { scheme: 'manual', clock: '24' } };
const clockHere = { ov_theme: picked(NOW), ov_display: display({ scheme: 'manual', clock: 'auto' }, NOW - HOUR) };
assert.equal(paintOf({ link: clockLink, local: clockHere, painted: { 'data-theme': 'vibe', 'data-theme-mode': 'dark' } }), '#abc', 'a preview of Vibe on the link: this browser\'s Paper');
assert.equal(paintOf({ link: clockLink, local: clockHere, painted: { 'data-theme': 'paper', 'data-theme-mode': 'light' } }), '#123', 'the same link without a preview: the link\'s Paper');
assert.equal(paintOf({ link: clockLink, local: clockHere, painted: {} }), '#123', 'a paint that names no theme is left to main\'s rule (#1142): the same theme, the link\'s newer display');
assert.equal(paintOf({ link: { ta: NOW, da: 0, t: 'paper' }, painted: { 'data-theme': 'vibe' } }), '#abc', 'a newer theme on the link, a preview painted: not taken either');
// On Auto the paint may be the theme's other half in this device's mode, or a season's; a preview is neither.
const autoLink = { ta: NOW, da: NOW, d: { scheme: 'auto' } };
assert.equal(paintOf({ link: autoLink, painted: { 'data-theme': 'hacker', 'data-theme-mode': 'dark' }, dark: true }), '#123', 'Auto on a dark device: Paper\'s dark half');
assert.equal(paintOf({ link: autoLink, painted: { 'data-theme': 'vibe', 'data-theme-mode': 'dark' }, dark: true }), '#abc', 'Auto: a dark preview of another theme');
assert.equal(paintOf({ link: autoLink, painted: { 'data-theme': 'paper', 'data-theme-mode': 'light' }, dark: true }), '#abc', 'Auto: a light paint on a dark device is a preview');
assert.equal(paintOf({ link: autoLink, painted: { 'data-theme': 'paper', 'data-theme-mode': 'light' }, dark: false }), '#123', 'Auto: Paper on a light device');
assert.equal(paintOf({ link: { ...autoLink, t: 'my-theme', c: 1 }, painted: { 'data-theme': 'vibe', 'data-theme-mode': 'dark' }, dark: true }), '#123', 'Auto: a theme without a half gives way to the default\'s');
assert.equal(paintOf({ link: { ...autoLink, t: 'vibe' }, painted: { 'data-theme': 'frost', 'data-ov-season': 'winter', 'data-theme-mode': 'dark' }, dark: true }), '#123', 'a season\'s paint');
assert.equal(paintOf({ link: { ...autoLink, d: { scheme: 'manual' } }, painted: { 'data-theme': 'hacker', 'data-theme-mode': 'dark' } }), '#abc', 'Manual: only the theme itself');
// A newer custom theme on the link (review of #1143, point 3 of the third round): the loader keeps it with the link's
// painted colours as its own (adoptLook, more than eight safe ones), a preview's included, so on Manual, or on Auto when
// its mode is this device's, the link's paint is the finished page's. Paper on Auto here, an hour ago, on a dark device;
// the link has a customized Ocean Deep and Manual a minute ago and the preview of Paper painted.
const fullPaint = KEYS.map((k) => (k === '--accent' ? '#123' : k === '--color-scheme' ? 'light' : '#456'));
const customLink = { t: 'ocean-deep', c: 1, ta: NOW - 60e3, da: NOW - 60e3, d: { scheme: 'manual' } };
const paperAuto = { ov_theme: picked(NOW - HOUR), ov_display: display({}, NOW - HOUR) };
const previewPaper = { 'data-theme': 'paper', 'data-theme-mode': 'light' };
assert.equal(paintOf({ link: customLink, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#123', 'a newer custom theme on Manual: the link\'s paint, which the loader keeps as that theme');
assert.equal(paintOf({ link: customLink, local: paperAuto, painted: previewPaper, dark: true }), '#abc', 'too few colours on the link: the loader keeps none, this browser\'s paint');
assert.equal(paintOf({ link: { ...customLink, ta: NOW - 2 * HOUR }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#def', 'an older custom theme on the link, its display newer: the theme picked here (main\'s rule)');
assert.equal(paintOf({ link: { ...customLink, t: 'Not An Id' }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#abc', 'an id the loader refuses: this browser\'s paint');
assert.equal(paintOf({ link: { ...customLink, d: { scheme: 'auto' } }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#123', 'Auto, the dark custom Ocean Deep on a dark device: the link\'s paint');
assert.equal(paintOf({ link: { ...customLink, d: { scheme: 'auto' } }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: false }), '#abc', 'Auto on a light device: the loader shows Shallows, not the link\'s paint');
assert.equal(paintOf({ link: { ...customLink, t: 'my-theme', d: { scheme: 'auto' } }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: false }), '#123', 'Auto: a custom theme of no built-in mode is light by its --color-scheme');
assert.equal(paintOf({ link: { ...customLink, da: NOW - 2 * HOUR, d: { scheme: 'manual' } }, local: paperAuto, painted: previewPaper, colours: fullPaint, dark: true }), '#123', 'another display newer here (Auto, a dark device, the dark Ocean Deep): the custom theme the loader keeps, the link\'s paint');
assert.match(fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8'), /router\.get\(require\('openvibe-shared\/legal'\)\.PATHS, legalPages\(\)\)/, 'Chat serves its legal pages through legalPages');

run('look-boot-chrome', [[390, '/']]);
