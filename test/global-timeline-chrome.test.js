'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const browser = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { ids } = require('openvibe-contracts');
const insightBlock = require('../server/web/insight-block');

if (process.env.OV_SKIP_BROWSER === '1' || !browser.findChrome()) process.exit(0);
const insight = {
    state: 'ready',
    overview: { text: 'Soup recipes and afternoon clips', topics: [{ label: 'soup', count: 12 }] },
};
const moments = [
    { id: 20, ts: '2026-12-20 11:00:00', label: 'Tomato soup', detail: 'A recipe', person: 'Ada', kind: 'moment', messages: 8, href: '/?message=8' },
    { id: 19, ts: '2026-12-20 10:00:00', label: 'Afternoon clip', detail: 'A game', person: 'Luz', kind: 'clip', messages: 3, href: 'https://openvibe.live/clip/game' },
    { id: 18, ts: '2026-12-20 09:00:00', label: 'Saved soup stream', detail: 'A broadcast', person: 'Ada', kind: 'save', messages: 14, href: 'https://openvibe.live/stream/18' },
    { id: 17, ts: '2026-12-20 08:00:00', label: 'Luz’s room', detail: 'A new hangout', person: 'Luz', kind: 'room', messages: 4, href: 'https://openvibe.live/u/' + ids.newId('user') },
];
let updated = false;
let availability = 'ready';
const root = path.join(__dirname, '../public/web');
const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/chat/ai/timeline') {
        const q = url.searchParams;
        if (availability === 'offline') {
            return res.writeHead(503, { 'content-type': 'application/json' }).end('{}');
        }
        if (availability === 'quiet') {
            return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
                events: [], hasMore: false, nextCursor: null, overview: { text: '', topics: [] },
            }));
        }
        const filtered = moments.filter((event) => (!q.get('q') || event.label.toLowerCase().includes(q.get('q')))
            && (!q.get('topic') || event.label.toLowerCase().includes(q.get('topic')))
            && (!q.get('person') || event.person.toLowerCase() === q.get('person').toLowerCase())
            && (!q.get('kind') || event.kind === q.get('kind')));
        if (q.get('sort') === 'oldest') filtered.reverse();
        if (q.get('sort') === 'popular') filtered.sort((a, b) => b.messages - a.messages);
        res.writeHead(200, { 'content-type': 'application/json' });
        const cursor = '12345678-1234-1234-1234-123456789012.4';
        const nextPage = q.get('cursor') === cursor;
        const events = nextPage
            ? [moments[3], { ...moments[0], id: 16, label: 'Earlier soup' }]
            : filtered.map(event => updated && event.id === 19 ? { ...event, label: 'Updated afternoon clip' } : event);
        const hasMore = !nextPage && filtered.length === 4;
        const overview = updated
            ? { text: 'Afternoon workshop is open', topics: [{ label: 'workshop', count: 3 }] }
            : insight.overview;
        return res.end(JSON.stringify({ events, overview, hasMore, nextCursor: hasMore ? cursor : null }));
    }
    if (url.pathname === '/global-timeline.js') {
        const file = path.join(root, 'global-timeline.js');
        if (!fs.existsSync(file)) return res.writeHead(404).end();
        res.writeHead(200, { 'content-type': 'text/javascript' });
        return res.end(fs.readFileSync(file));
    }
    const css = fs.readFileSync(path.join(root, 'chat.css'), 'utf8');
    const palette = BUILTIN_THEMES.find(theme => '/' + theme.id === url.pathname)?.variables;
    if (!palette) return res.writeHead(404).end();
    const theme = ':root{' + Object.entries(palette).map(([key, value]) => key + ':' + value).join(';') + '}';
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><html data-ov-motion="off"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <style>${css}
${theme}</style>${insightBlock.insightBlock(insight, { spark: true })}${insightBlock.insightTicker(insight)}
        ${insightBlock.globalTimeline?.(insight) || ''}
        <script src="/global-timeline.js"></script>`);
});
const selector = '#oc-global-timeline';
async function wait(page, expression) {
    for (let attempt = 0; attempt < 45; attempt++) {
        if (await page.evaluate(expression)) return;
        await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail(expression);
}
async function click(page, target) {
    await page.evaluate(`document.querySelector(${JSON.stringify(target)}).click()`);
}
async function set(page, target, value, event) {
    await page.evaluate(`(() => {
        const field = document.querySelector(${JSON.stringify(target)});
        field.value = ${JSON.stringify(value)};
        field.dispatchEvent(new Event(${JSON.stringify(event)}, { bubbles: true }));
    })()`);
}
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'global-timeline-'));
    let chrome;
    try {
        chrome = await browser.launch({ tmpDir });
        for (const [width, theme] of [[390, 'vibe'], [390, 'paper'], [1280, 'vibe'], [1280, 'paper']]) {
            const page = await browser.openPage(chrome, await chrome.newContext(), { width, height: 844 });
            await page.goto(`http://127.0.0.1:${server.address().port}/${theme}`, { maxMs: 8000 });
            await click(page, '[data-oc-ticker]');
            assert.equal(await page.evaluate(`document.querySelector('${selector}')?.open`), true, 'the AI banner opens the timeline dialog');
            const opened = `document.querySelector('${selector}').open`;
            const count = `document.querySelectorAll('${selector} ol > li').length`;
            const titles = `Array.from(document.querySelectorAll('${selector} ol > li strong'), (e) => e.textContent)`;
            await wait(page, `${count} === 4`);
            const overview = "document.querySelector('[data-timeline-overview]')";
            const topicList = "Array.from(document.querySelectorAll('[data-timeline-topics] button'), b => b.textContent)";
            assert.equal(await page.evaluate(`${overview}.textContent`), insight.overview.text);
            assert.deepEqual(await page.evaluate(topicList), ['soup']);
            assert.ok(await page.evaluate(`(() => {
                const { width, height } = document.querySelector('[data-timeline-close]').getBoundingClientRect();
                return width >= 44 && height >= 44;
            })()`), width + 'px ' + theme + ' Close has a 44px target');

            if (process.env.OV_TIMELINE_SHOTS) {
                fs.mkdirSync(process.env.OV_TIMELINE_SHOTS, { recursive: true });
                const shot = await page.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(process.env.OV_TIMELINE_SHOTS, `${width}-${theme}.png`), Buffer.from(shot.data, 'base64'));
            }
            assert.deepEqual(await page.evaluate(`Array.from(document.querySelectorAll('${selector} ol a'), (a) => a.getAttribute('href'))`), moments.map((event) => event.href));
            await click(page, '[data-timeline-more]');
            await wait(page, `${titles}.includes('Earlier soup')`);
            assert.equal(await page.evaluate(count), 5, 'a result that shifted to a later page appears once');
            assert.equal(await page.evaluate("getComputedStyle(document.querySelector('[data-timeline-more]')).display"), 'none');
            await set(page, `${selector} input[type=search]`, 'soup', 'input');
            await wait(page, `${count} === 2`);
            assert.deepEqual(await page.evaluate(titles), ['Tomato soup', 'Saved soup stream']);
            await set(page, `${selector} input[type=search]`, '', 'input');
            await wait(page, `${count} === 4`);
            await click(page, `${selector} button[data-topic=soup]`);
            await wait(page, `${count} === 2`);
            await set(page, `${selector} select[name=sort]`, 'popular', 'change');
            await wait(page, `${titles}[0] === 'Saved soup stream'`);
            await click(page, `${selector} button[data-topic=soup]`);
            await set(page, `${selector} input[name=person]`, 'Luz', 'input');
            await wait(page, `${count} === 2 && ${titles}[0] === 'Luz’s room'`);
            await set(page, `${selector} select[name=kind]`, 'clip', 'change');
            await wait(page, `${count} === 1 && ${titles}[0] === 'Afternoon clip'`);
            await click(page, `${selector} [data-timeline-close]`);
            await wait(page, `!${opened}`);
            updated = true;
            await click(page, '[data-oc-ticker]');
            await wait(page, `${count} === 1 && ${titles}[0] === 'Updated afternoon clip'`);
            assert.equal(await page.evaluate(`${overview}.textContent`), 'Afternoon workshop is open');
            assert.deepEqual(await page.evaluate(topicList), ['workshop']);
            for (const mode of ['quiet', 'offline']) {
                await click(page, `${selector} [data-timeline-close]`);
                await wait(page, `!${opened}`);
                availability = mode;
                await click(page, '[data-oc-ticker]');
                await wait(page, `document.querySelector('${selector} [role=status]').textContent === '${mode === 'quiet' ? 'No moments match.' : 'Could not load the timeline.'}'`);
                assert.equal(await page.evaluate(count), 0, width + 'px ' + theme + ' ' + mode + ' cleared rows');
                assert.equal(await page.evaluate(`${overview}.textContent`), '');
                assert.equal(await page.evaluate(`getComputedStyle(${overview}).display`), 'none');
                assert.deepEqual(await page.evaluate(topicList), []);
            }
            availability = 'ready';
            await click(page, '[data-timeline-more]');
            await wait(page, `${count} === 1 && ${titles}[0] === 'Updated afternoon clip'`);
            assert.equal(await page.evaluate(`${overview}.textContent`), 'Afternoon workshop is open');
            assert.deepEqual(await page.evaluate(topicList), ['workshop']);
            updated = false;
            await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
            await wait(page, `!${opened}`);
            await click(page, '[data-oc-ticker]');
            for (const type of ['mousePressed', 'mouseReleased']) {
                await page.send('Input.dispatchMouseEvent', { type, x: 5, y: 5, button: 'left', clickCount: 1 });
            }
            await wait(page, `!${opened}`);
            if (width === 390) {
                await click(page, '[data-oc-ticker]');
                await page.evaluate(`(() => {
                    const grab = document.querySelector('[data-timeline-swipe]');
                    grab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', clientY: 290 }));
                    grab.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'touch', clientY: 410 }));
                })()`);
                await wait(page, `!${opened}`);
            }
            await page.close();
        }
        console.log('global-timeline-chrome: search, filters, sort, destinations and phone dismissal');
    } finally {
        if (chrome) await chrome.close();
        server.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
})().catch((error) => { console.error(error); process.exitCode = 1; });
