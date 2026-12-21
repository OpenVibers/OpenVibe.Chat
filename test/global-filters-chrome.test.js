'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const browser = require('openvibe-shared/browser-harness');
const { filterHtml } = require('../server/web/global-room-feed');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) {
    console.log('global-filters-chrome: skipped (no Chrome)');
    process.exit(0);
}

const css = fs.readFileSync(path.join(__dirname, '../public/web/chat.css'), 'utf8');
const js = fs.readFileSync(path.join(__dirname, '../public/web/global-room-feed.js'), 'utf8');
const palettes = {
    dark: ['#121820', '#202832', '#f1f3f5', '#aac0d7', '#8ec5ff', '#102035'],
    light: ['#fff', '#f1f3f5', '#212529', '#4d5966', '#185da9', '#fff'],
};
const server = http.createServer((req, res) => {
    const theme = req.url === '/light' ? 'light' : 'dark';
    const [bg, panel, ink, muted, accent, onAccent] = palettes[theme];
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
    <style>${css}
    html { --bg-primary:${bg}; --bg-tertiary:${panel}; --text-primary:${ink}; --text-secondary:${muted};
        --accent:${accent}; --on-accent:${onAccent}; margin:0 }
    main { display:flex; flex-direction:column }
    header { padding:12px; font-weight:700 }
    </style><main><header>Global chat</header>${filterHtml()}
    <ol class="oc-feed" id="oc-feed">
        <li class="oc-msg">Global message</li>
        <li class="oc-msg" data-room-announcement>Room announcement</li>
    </ol></main><script>window.ovChatAiMark = {};</script>
    <script>${js}\nOvGlobalRoomFeed(document.getElementById('oc-feed'));</script>`);
});

(async () => {
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'global-filters-'));
    let chrome;
    try {
        chrome = await browser.launch({ tmpDir });
        for (const [width, theme] of [[390, 'dark'], [390, 'light'], [1280, 'dark'], [1280, 'light'], [160, 'dark']]) {
            const page = await browser.openPage(chrome, await chrome.newContext(), { width, height: 520 });
            await page.goto(`http://127.0.0.1:${server.address().port}/${theme}`, { maxMs: 8000 });
            const layout = await page.evaluate(`(() => {
                const row = document.querySelector('.oc-global-filters');
                const buttons = Array.from(row.querySelectorAll('button'));
                const active = buttons[0];
                const probe = document.createElement('span');
                probe.style.backgroundColor = 'var(--oc-accent)';
                row.append(probe);
                const accent = getComputedStyle(probe).backgroundColor;
                probe.remove();
                return {
                    wrap: getComputedStyle(row).flexWrap,
                    scrolls: row.scrollWidth > row.clientWidth,
                    pageScrolls: document.documentElement.scrollWidth > document.documentElement.clientWidth,
                    targets: buttons.map((button) => {
                        const box = button.getBoundingClientRect();
                        return { width: box.width, height: box.height, top: box.top };
                    }),
                    pillHeight: getComputedStyle(active, '::before').height,
                    fill: getComputedStyle(active, '::before').backgroundColor,
                    accent,
                };
            })()`);
            assert.equal(layout.wrap, 'nowrap', `${width}: filters stay on one row`);
            assert.equal(layout.scrolls, width === 160, `${width}: only the narrow row scrolls`);
            assert.equal(layout.pageScrolls, false, `${width}: no horizontal page scroll`);
            for (const target of layout.targets) {
                assert.ok(target.width >= 44 && target.height >= 44, '44 px tap targets');
                assert.equal(target.top, layout.targets[0].top);
            }
            assert.equal(layout.pillHeight, '36px');
            assert.equal(layout.fill, layout.accent);
            const state = await page.evaluate(`(() => {
                document.querySelector('button[data-room-filter=rooms]').click();
                return [document.getElementById('oc-feed').dataset.roomFilter,
                    ...Array.from(document.querySelectorAll('.oc-global-filters button'), (button) => button.getAttribute('aria-pressed')),
                    getComputedStyle(document.querySelector('.oc-msg')).display];
            })()`);
            assert.deepEqual(state, ['rooms', 'false', 'false', 'true', 'none']);
            if (process.env.OV_GLOBAL_FILTER_SHOTS && width > 160) {
                const folder = process.env.OV_GLOBAL_FILTER_SHOTS;
                fs.mkdirSync(folder, { recursive: true });
                const { data } = await page.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(folder, `${width}-${theme}.png`), Buffer.from(data, 'base64'));
            }
            await page.close();
        }
        console.log('global-filters-chrome: one row, 36 px pills, 44 px targets, and local overflow');
    } finally {
        if (chrome) await chrome.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((err) => { console.error(err); process.exitCode = 1; });
