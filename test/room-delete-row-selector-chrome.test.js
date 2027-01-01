'use strict';
// Ordinary DOM selection in actual Chromium. No form is submitted; no Chat
// application, database, account or message is opened.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const browser = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { selector, ROWS, EXPECTED } = require('./helpers/room-delete-row-selector');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
    console.log('room-delete-row-selector-chrome: skipped (no Chrome)');
    process.exit(0);
}
const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://localhost');
    if (u.pathname !== '/') { res.writeHead(404); res.end(); return; }
    const theme = BUILTIN_THEMES.find(t => t.slug === u.searchParams.get('theme'));
    const vars = Object.entries(theme.variables).map(([k, v]) => k + ':' + v).join(';');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; connect-src 'none'; form-action 'none'" });
    res.end('<!doctype html><html data-theme="' + theme.slug + '" data-theme-mode="' + theme.mode + '"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:root{color-scheme:' + theme.mode + ';' + vars + '}body{margin:16px;background:var(--bg-primary);color:var(--text-primary)}button{min-height:44px;min-width:44px}</style>' + ROWS + '</html>');
});
const selection = JSON.stringify(selector());
const inspect = `(() => Object.fromEntries(['room-row','wrapped-row','absent-row'].map(id => {
    const f = document.getElementById(id).querySelector(${selection});
    return [id, f && [f.id, f.getAttribute('method'), f.getAttribute('action'), f.querySelector('[name="csrf"]')?.getAttribute('value')]];
})))()`;

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'room-delete-selector-'));
    let chrome;
    try {
        await new Promise(ok => server.listen(0, '127.0.0.1', ok));
        const base = 'http://127.0.0.1:' + server.address().port;
        chrome = await browser.launch({ tmpDir: tmp, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) for (const theme of ['paper', 'vibe']) {
            const c = await chrome.newContext();
            try {
                const p = await browser.openPage(chrome, c, { width, height: 844 });
                await p.goto(base + '/?theme=' + theme, { maxMs: 7000 });
                const label = width + ' ' + theme;
                assert.deepEqual(await p.evaluate(inspect), EXPECTED, label);
                const seen = new Set();
                for (let i = 0; i < 6; i++) {
                    await p.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 });
                    seen.add(await p.evaluate('document.activeElement.id'));
                }
                assert.ok(seen.has('room-control') && seen.has('wrapped-control'), label + ': dummy controls are keyboard reachable');
                assert.deepEqual(await p.evaluate(inspect), EXPECTED, label + ': focus changes no form selection');
                if (width === 390) {
                    assert.ok(await p.evaluate('navigator.maxTouchPoints > 0'), label + ': touch emulation');
                    for (const id of ['room-control', 'wrapped-control']) {
                        const point = await p.evaluate(`(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
                        await p.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
                        await p.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
                        assert.deepEqual(await p.evaluate(inspect), EXPECTED, label + ': dummy touch changes no selection');
                    }
                }
                console.log('room-delete-row-selector-chrome: ' + label + ' both shapes and absent row');
            } finally { await c.dispose(); }
        }
    } finally {
        if (chrome) await chrome.close();
        await new Promise(ok => server.close(ok));
        fs.rmSync(tmp, { recursive: true, force: true });
    }
})().catch(err => { console.error(err); process.exitCode = 1; });
