'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const browser = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES, contrast } = require('openvibe-shared/builtin-themes');
const { filterHtml } = require('../server/web/global-room-feed');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
    console.log('global-filters-chrome: skipped (no Chrome)');
    process.exit(0);
}

const css = fs.readFileSync(path.join(__dirname, '../public/web/chat.css'), 'utf8');
const formsCss = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/browser-harness')), 'ov-forms.css'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '../public/web/global-room-feed.js'), 'utf8');
const embedJs = fs.readFileSync(path.join(__dirname, '../public/web/embed-app.js'), 'utf8');
const themes = BUILTIN_THEMES.filter(({ id }) => ['paper', 'vibe'].includes(id));
const varsOf = ({ variables }) => Object.fromEntries(Object.entries(variables).filter(([name]) =>
    /^--(?:bg-|text-|(?:on-)?accent)/.test(name)));
const rgb = (value) => value.match(/^rgb\((\d+), (\d+), (\d+)\)$/).slice(1).map(Number);

async function checkTransitions(page, doc, label) {
    const order = ['all', 'global', 'rooms', 'all', 'rooms', 'global', 'all'];
    for (const input of ['keyboard', 'pointer']) {
        for (let index = 1; index < order.length; index++) {
            const [from, to] = order.slice(index - 1, index + 1);
            const target = await page.evaluate(`(() => {
                const doc = ${doc};
                const view = doc.defaultView;
                const row = doc.querySelector('.oc-global-filters');
                const buttons = [...row.querySelectorAll('button')];
                const next = buttons.find(button => button.dataset.roomFilter === '${to}');
                const canvas = doc.createElement('canvas').getContext('2d', { willReadFrequently: true });
                const sample = () => buttons.map(button => {
                    const style = view.getComputedStyle(button.querySelector('.oc-global-filter-label'));
                    canvas.fillStyle = view.getComputedStyle(doc.documentElement).getPropertyValue('--bg-primary').trim();
                    canvas.fillRect(0, 0, 1, 1);
                    canvas.fillStyle = style.backgroundColor;
                    canvas.fillRect(0, 0, 1, 1);
                    const fill = [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
                    canvas.fillStyle = style.color;
                    canvas.fillRect(0, 0, 1, 1);
                    const text = [...canvas.getImageData(0, 0, 1, 1).data].slice(0, 3);
                    return { id: button.dataset.roomFilter, fill, text };
                });
                view.filterSamples = new Promise(resolve => {
                    const observer = new MutationObserver(() => {
                        observer.disconnect();
                        const frames = [sample()];
                        const start = view.performance.now();
                        const frame = () => {
                            frames.push(sample());
                            if (view.performance.now() - start < 200) view.requestAnimationFrame(frame);
                            else resolve({ frames, selected: buttons.filter(b => b.getAttribute('aria-pressed') === 'true')
                                .map(b => b.dataset.roomFilter) });
                        };
                        view.requestAnimationFrame(frame);
                    });
                    observer.observe(row, { attributes: true, subtree: true, attributeFilter: ['aria-pressed'] });
                });
                if ('${input}' === 'keyboard') next.focus();
                const box = next.getBoundingClientRect();
                return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
            })()`);
            if (input === 'keyboard') {
                const space = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 };
                await page.send('Input.dispatchKeyEvent', { type: 'keyDown', text: ' ', ...space });
                await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...space });
            } else {
                await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...target });
                await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', button: 'left', clickCount: 1, ...target });
                await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', button: 'left', clickCount: 1, ...target });
            }
            const result = await page.evaluate(`Promise.race([${doc}.defaultView.filterSamples,
                new Promise(resolve => setTimeout(() => resolve(null), 5000))])`);
            const transition = `${label} ${input} ${from} to ${to}`;
            assert.ok(result, transition + ' changed the selection');
            assert.deepEqual(result.selected, [to], transition);
            for (const frame of result.frames) {
                for (const { id, fill, text } of frame) {
                    const ratio = contrast(text, fill);
                    assert.ok(ratio >= 4.5, `${transition}: ${id} contrast ${ratio.toFixed(2)}:1 is below 4.5:1`);
                }
            }
        }
    }
}

const server = http.createServer((req, res) => {
    const [mode, id] = req.url.slice(1).split('/');
    const theme = themes.find((item) => item.id === id);
    if (!theme) {
        res.writeHead(404);
        return res.end();
    }
    const origin = `http://127.0.0.1:${server.address().port}`;
    res.writeHead(200, { 'content-type': 'text/html' });
    const page = '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">';
    if (mode === 'host') {
        const message = JSON.stringify({ type: 'ov-chat-theme', scheme: theme.mode, vars: varsOf(theme), blend: true });
        return res.end(`${page}<style>body{margin:0;background:${theme.variables['--bg-primary']}}iframe{display:block;border:0;width:100vw;height:100vh}</style>
            <iframe title="Global chat" src="/embed/${id}" onload="this.contentWindow.postMessage(${message.replace(/"/g, '&quot;')}, location.origin)"></iframe>`);
    }
    const embedded = mode === 'embed';
    const vars = embedded ? {} : varsOf(theme);
    res.end(`<!doctype html><html${embedded ? ` data-embed-origins="${origin}"` : ''}><head>
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css}\n${formsCss}
    html { ${Object.entries(vars).map(([k, v]) => `${k}:${v}`).join(';')}; margin:0 }
    main { display:flex; flex-direction:column }
    header { padding:12px; font-weight:700 }
    </style></head><body${embedded ? ' class="oc-embedded"' : ''}><main><header>Global chat</header>${filterHtml()}
    <ol class="oc-feed" id="oc-feed">
        <li class="oc-msg">Global message</li>
        <li class="oc-msg" data-room-announcement>Room announcement</li>
    </ol></main><script>window.ovChatAiMark = {};</script>
    <script>${js}\nOvGlobalRoomFeed(document.getElementById('oc-feed'));</script>
    ${embedded ? `<script>${embedJs}</script>` : ''}</body></html>`);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'global-filters-'));
    let chrome;
    try {
        chrome = await browser.launch({ tmpDir });
        const cases = themes.flatMap((theme) => [390, 1280].flatMap((width) =>
            [false, true].map((embedded) => ({ width, theme, embedded }))));
        cases.push({ width: 160, theme: themes.find(({ id }) => id === 'vibe'), embedded: false });
        for (const { width, theme, embedded } of cases) {
            const key = `${width}px ${theme.name} ${embedded ? 'embedded' : 'direct'}`;
            const context = await chrome.newContext();
            const page = await browser.openPage(chrome, context, { width, height: 520 });
            await page.goto(`http://127.0.0.1:${server.address().port}/${embedded ? 'host' : 'direct'}/${theme.id}`, { maxMs: 8000 });
            const doc = embedded ? 'document.querySelector("iframe").contentDocument' : 'document';
            await browser.eventually(async () => {
                assert.equal(await page.evaluate(`getComputedStyle(${doc}.documentElement).getPropertyValue('--accent').trim()`),
                    theme.variables['--accent'], key + ' applied shipped theme');
            });
            if (width > 160) await checkTransitions(page, doc, key);
            const layout = await page.evaluate(`(() => {
                const doc = ${doc};
                const view = doc.defaultView;
                const row = doc.querySelector('.oc-global-filters');
                const buttons = Array.from(row.querySelectorAll('button'));
                return {
                    wrap: view.getComputedStyle(row).flexWrap,
                    scrolls: row.scrollWidth > row.clientWidth,
                    pageScrolls: doc.documentElement.scrollWidth > doc.documentElement.clientWidth,
                    targets: buttons.map((button) => {
                        const box = button.getBoundingClientRect();
                        return { width: box.width, height: box.height, top: box.top };
                    }),
                    selections: buttons.map((button, index) => {
                        button.click();
                        const pill = view.getComputedStyle(button.querySelector('.oc-global-filter-label'));
                        return { id: button.dataset.roomFilter, state: doc.getElementById('oc-feed').dataset.roomFilter,
                            pressed: buttons.every((other, otherIndex) => other.getAttribute('aria-pressed') === String(index === otherIndex)),
                            height: pill.height, fill: pill.backgroundColor, text: pill.color };
                    }),
                    globalRow: view.getComputedStyle(doc.querySelector('.oc-msg')).display,
                };
            })()`);
            assert.equal(layout.wrap, 'nowrap', `${width}: filters stay on one row`);
            assert.equal(layout.scrolls, width === 160, `${width}: only the narrow row scrolls`);
            assert.equal(layout.pageScrolls, false, `${width}: no horizontal page scroll`);
            for (const target of layout.targets) {
                assert.ok(target.width >= 44 && target.height >= 44, '44 px tap targets');
                assert.equal(target.top, layout.targets[0].top);
            }
            assert.deepEqual(layout.selections.map(({ id }) => id), ['all', 'global', 'rooms']);
            for (const selection of layout.selections) {
                assert.equal(selection.height, '36px');
                assert.equal(selection.id, selection.state);
                assert.ok(selection.pressed, key + ' exactly one aria-pressed pill');
                const ratio = contrast(rgb(selection.text), rgb(selection.fill));
                assert.ok(ratio >= 4.5, `${key} ${selection.id} selected contrast ${ratio.toFixed(2)}:1 is below 4.5:1`);
            }
            assert.equal(layout.globalRow, 'none');
            if (process.env.OV_GLOBAL_FILTER_SHOTS && width > 160) {
                const folder = process.env.OV_GLOBAL_FILTER_SHOTS;
                fs.mkdirSync(folder, { recursive: true });
                const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(folder, `${width}-${theme.id}-${embedded ? 'embedded' : 'direct'}.png`), Buffer.from(data, 'base64'));
            }
            await page.close();
            await context.dispose();
        }
        console.log('global-filters-chrome: Paper and Vibe contrast in direct and embedded Global, 36 px pills, and 44 px targets');
    } finally {
        if (chrome) await chrome.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
