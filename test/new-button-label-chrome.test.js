'use strict';
// Messages' New button keeps its word on one line inside it (12-13, Codex's UI note #742: at 1280 px the pen took 60 % of a
// button whose width is its own content and squeezed "New" to N / e / w, a 19 x 74 px column sticking out above and
// below the 44 px button). On a computer the pen is 20 px and "New" one line inside the button; on a phone the button is
// the pen alone, 44 px.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('new-button-label-chrome: skipped (no Chrome)');
    process.exit(0);
}
const MEASURE = `(() => {
    const s = document.querySelector('#oc-new > summary');
    if (!s) return null;
    const r = s.getBoundingClientRect(), w = s.querySelector('span'), i = s.querySelector('.oc-i');
    const t = w.getBoundingClientRect(), g = i.getBoundingClientRect();
    return { btn: [Math.round(r.width), Math.round(r.height)], word: [Math.round(t.width), Math.round(t.height)], shown: getComputedStyle(w).display !== 'none',
        inside: t.top >= r.top - 1 && t.bottom <= r.bottom + 1 && t.left >= r.left - 1 && t.right <= r.right + 1, pen: Math.round(g.width) };
})()`;

(async () => {
    const h = await boot({ env: { CHAT_WEB_URL: 'http://127.0.0.1' } });
    const [me] = ['alice'].map((n) => h.addUser(n, { subject: ids.newId('user') }));
    await h.ctx.upsertUser(h.live.users.get(me.id)); h.netModules.subjects.add(me.subject_id);
    const browser = await b.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-new-label-')) });
    try {
        const context = await browser.newContext();
        const p = await b.openPage(browser, context, { width: 1280, height: 850 });
        await p.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base });
        await p.goto(`${h.base}/messages`, { maxMs: 8000 });
        let m;
        await b.eventually(async () => { m = await p.evaluate(MEASURE); assert.ok(m, 'the New button is there'); }, { timeout: 6000 });
        assert.ok(m.shown, 'the word shows on a computer');
        assert.ok(m.word[1] <= 30, `"New" is one line: ${JSON.stringify(m)}`);
        assert.ok(m.inside, `and inside the button: ${JSON.stringify(m)}`);
        assert.ok(m.pen >= 16 && m.pen <= 24, `the pen is about 20 px: ${m.pen}`);
        assert.ok(m.btn[1] >= 40 && m.btn[1] <= 48, `the button keeps its height: ${m.btn}`);

        const phone = await b.openPage(browser, context, { width: 390, height: 844 });
        await phone.goto(`${h.base}/messages`, { maxMs: 8000 });
        let q;
        await b.eventually(async () => { q = await phone.evaluate(MEASURE); assert.ok(q, 'there on a phone'); }, { timeout: 6000 });
        // A phone's Messages list starts conversations from the side column's "Find or start" link; where the head's button
        // shows at all it is the pen alone, 44 px.
        assert.ok(q.btn[0] === 0 || (!q.shown && q.btn[0] === 44 && q.btn[1] === 44), `a phone: hidden, or the pen alone at 44 px: ${JSON.stringify(q)}`);
        assert.ok(await phone.evaluate('document.documentElement.scrollWidth <= innerWidth'), 'no sideways scroll on a phone');
        console.log(`new-button-label-chrome: "New" ${m.word.join('x')} inside a ${m.btn.join('x')} button on a computer: passed`);
    } finally {
        await browser.close();
        await h.close();
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
