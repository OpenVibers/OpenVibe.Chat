'use strict';
// "How this room works" stays on the screen (12-13, UI note #735, /r/food at 390 px: the list hung from the room's title,
// ~130 px in, and at 86vw ran 60 px off the right edge). Opened at 390 px every rule is inside the screen and the list
// sits under its summary; at 1280 px it still hangs from the title as before.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) { console.log('room-rules-fit-chrome: skipped (no Chrome)'); process.exit(0); }

const OPEN = `(() => { const d = document.querySelector('details.oc-rules'); if (!d) return null; d.open = true;
    const s = d.querySelector('summary').getBoundingClientRect(), u = d.querySelector('ul').getBoundingClientRect();
    const lis = [...d.querySelectorAll('li')].map((l) => l.getBoundingClientRect());
    return { left: Math.round(u.left), right: Math.round(u.right), top: Math.round(u.top), below: Math.round(s.bottom), vw: document.documentElement.clientWidth,
        inside: lis.every((r) => r.left >= 0 && r.right <= document.documentElement.clientWidth), wide: document.documentElement.scrollWidth <= innerWidth }; })()`;

(async () => {
    const h = await boot({ env: { CHAT_WEB_URL: 'http://127.0.0.1' } });
    const alice = h.addUser('alice', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(alice.id));
    try { await require('../server/rooms/rooms').create(alice, { name: 'Food', topic: 'What we are cooking' }); } catch (e) { if (e.code !== 'rooms.taken') throw e; }
    const browser = await b.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-rules-')) });
    try {
        const context = await browser.newContext();
        const phone = await b.openPage(browser, context, { width: 390, height: 844 });
        await phone.goto(`${h.base}/r/food`, { maxMs: 8000 });
        let m;
        await b.eventually(async () => { m = await phone.evaluate(OPEN); assert.ok(m, 'the room says how it works'); }, { timeout: 6000 });
        assert.ok(m.inside, `390 px: every rule is on the screen: ${JSON.stringify(m)}`);
        assert.ok(m.left >= 8 && m.right <= m.vw - 8, `390 px: the list sits inside the screen's edges: ${JSON.stringify(m)}`);
        assert.ok(m.top >= m.below - 2, `390 px: under its summary: ${JSON.stringify(m)}`);
        assert.ok(m.wide, '390 px: no sideways scroll');

        const desk = await b.openPage(browser, context, { width: 1280, height: 850 });
        await desk.goto(`${h.base}/r/food`, { maxMs: 8000 });
        let d;
        await b.eventually(async () => { d = await desk.evaluate(OPEN); assert.ok(d, 'there on a computer'); }, { timeout: 6000 });
        assert.ok(d.inside && d.right - d.left <= 422, `1280 px: the list hangs from the title as before: ${JSON.stringify(d)}`);
        console.log(`room-rules-fit-chrome: 390 px ${m.left}–${m.right} of ${m.vw}; 1280 px ${d.left}–${d.right}: passed`);
    } finally {
        await browser.close();
        await h.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
