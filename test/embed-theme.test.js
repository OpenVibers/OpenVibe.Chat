'use strict';
/**
 * Chat in a host's page takes the host's look (12-16, the owner on Live's /chat: "feels less like an iframe and lazily
 * thrown in … more built into the site and page", "make everything blend in better"). embed-app.js:
 *   - an 'ov-chat-theme' from a listed host sets its colours (custom properties only), its light or dark, and with blend
 *     lets the host's background show through (html.oc-embed-blend);
 *   - a value that could reach outside a colour (url(), a semicolon, var()) is dropped, and a name that is not a custom
 *     property is never set;
 *   - another origin's look is ignored;
 *   - the look is kept for the frame's next page, which puts it on before anything else;
 *   - the script is not deferred in a frame, so the look is on before the first paint; the styles drop Chat's own ground.
 *   node test/embed-theme.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const script = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'embed-app.js'), 'utf8');
const store = {};
function page() {
    const props = {}, classes = new Set(), handlers = {};
    const style = { setProperty: (k, v, p) => { props[k] = [v, p]; }, getPropertyValue: (k) => (props[k] ? props[k][0] : ''), getPropertyPriority: (k) => (props[k] ? props[k][1] || '' : ''), colorScheme: '' };
    const html = { getAttribute: () => 'https://openvibe.live', style, classList: { add: (c) => classes.add(c), remove: (...cs) => cs.forEach((c) => classes.delete(c)) } };
    const win = { addEventListener: (t, f) => { handlers[t] = f; }, parent: { postMessage() {} },
        sessionStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } } };
    win.window = win;
    const ctx = { window: win, document: { documentElement: html, getElementById: () => null, addEventListener() {}, hidden: false },
        location: { replace() {} }, fetch: async () => ({ ok: true, json: async () => ({ signed_in: true }) }), setTimeout: () => 0 };
    let watcher = null;
    ctx.MutationObserver = function (fn) { watcher = fn; this.observe = () => {}; };
    vm.runInNewContext(script, ctx);
    return { props, classes, style, send: (origin, data) => handlers.message({ origin, data, source: { postMessage() {} } }), loader: () => watcher && watcher([]) };
}

const a = page();
assert.deepStrictEqual(a.props, {}, 'nothing before the host speaks');
a.send('https://openvibe.live', { type: 'ov-chat-theme', scheme: 'dark', blend: true, vars: {
    '--bg-primary': '#0b1220', '--accent': 'rgb(45, 212, 191)', '--bg-card': 'color-mix(in srgb, #fff 4%, #0b1220)',
    '--evil': 'red; background: url(https://x.example/a.png)', '--evil2': 'url(https://x.example/b.png)', '--evil3': 'var(--accent)',
    'color': 'red', '--Up': 'red' } });
assert.deepStrictEqual(a.props['--bg-primary'], ['#0b1220', 'important'], 'a colour is set, over the theme loader');
assert.deepStrictEqual(a.props['--accent'], ['rgb(45, 212, 191)', 'important']);
assert.ok(a.props['--bg-card'], 'color-mix is a colour');
assert.ok(!('--evil' in a.props) && !('--evil2' in a.props) && !('--evil3' in a.props), 'nothing that reaches outside a colour');
assert.ok(!('color' in a.props) && !('--Up' in a.props), 'only lower-case custom properties');
assert.strictEqual(a.style.colorScheme, 'dark', "the host's dark");
assert.ok(a.classes.has('oc-embed-blend'), "the host's background shows through");
assert.deepStrictEqual(a.props.background, ['transparent', 'important'], '<html> itself is clear');
// Chat's own theme loader runs a moment later and paints its theme and canvas on <html> (theme-loader.js): the host's
// look comes back.
a.style.setProperty('--bg-primary', '#0a0f1c');
a.style.setProperty('background', 'var(--bg-primary, #0a0f1c)');
a.style.colorScheme = 'light';
a.loader();
assert.deepStrictEqual(a.props['--bg-primary'], ['#0b1220', 'important'], "the host's colour again");
assert.deepStrictEqual(a.props.background, ['transparent', 'important'], 'clear again');
assert.strictEqual(a.style.colorScheme, 'dark');

// 12-16: the host says how much of the app it shows; the app unless it says one server or one channel.
assert.ok(a.classes.has('oc-shell-app'), 'the whole app by default');
a.send('https://openvibe.live', { type: 'ov-chat-theme', scheme: 'dark', blend: true, shell: 'channel', vars: { '--bg-primary': '#0b1220' } });
assert.ok(a.classes.has('oc-shell-channel') && !a.classes.has('oc-shell-app'), 'one channel as the whole page');
a.send('https://openvibe.live', { type: 'ov-chat-theme', scheme: 'dark', blend: true, shell: 'nonsense', vars: { '--bg-primary': '#0b1220' } });
assert.ok(a.classes.has('oc-shell-app') && !a.classes.has('oc-shell-channel'), 'anything else is the app');
a.send('https://openvibe.live', { type: 'ov-chat-theme', scheme: 'dark', blend: true, shell: 'server', vars: { '--bg-primary': '#0b1220' } });

const b = page();
assert.ok(b.classes.has('oc-shell-server'), "the next page keeps the host's choice");
assert.deepStrictEqual(b.props['--bg-primary'], ['#0b1220', 'important'], "the next page puts the host's look on at once");
assert.ok(b.classes.has('oc-embed-blend'));
b.send('https://evil.example', { type: 'ov-chat-theme', vars: { '--bg-primary': '#ff0000' } });
assert.deepStrictEqual(b.props['--bg-primary'], ['#0b1220', 'important'], "another origin's look is ignored");

const layout = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'layout.js'), 'utf8');
assert.ok(layout.includes("${o.embedded ? `<script src=\"${asset('embed-app.js')}\"></script>`"), 'not deferred in a frame');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.ok(css.includes('html.oc-embed-blend, html.oc-embed-blend body { background: transparent !important; }'));
const shell = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
assert.ok(shell.includes('html.oc-embed-blend .oc-embedded .oc-app { background: transparent; }'));
console.log("embed-theme: a host's colours, its dark or light and its background, kept for the next page; nothing else");
