'use strict';
// "Find or start a conversation" opens the people picker, with the cursor in it, on a computer and on a phone (where it is the only way to write to
// somebody new). The link pointed at a form that was replaced, and did nothing for weeks: nothing had ever pressed it (2026-12-07).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('new-message-chrome: skipped (no Chrome)');
    process.exit(0);
}
const STATE = `(() => {
    const d = document.getElementById('oc-new'), i = document.getElementById('oc-people-search');
    if (!d || !i) return { missing: true };
    const r = i.getBoundingClientRect();
    return { open: d.open, focus: document.activeElement === i, hit: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === i,
        wide: document.documentElement.scrollWidth <= innerWidth, left: d.querySelector('.oc-new-pop').getBoundingClientRect().left };
})()`;
const wait = async (p, what, test) => {
    const end = Date.now() + 8000;
    let s;
    do { s = await p.evaluate(STATE); if (test(s)) return s; await new Promise((ok) => setTimeout(ok, 60)); } while (Date.now() < end);
    assert.fail(`${what}: ${JSON.stringify(s)}`);
};

(async () => {
    const h = await boot({ env: { CHAT_WEB_URL: 'http://127.0.0.1' } });
    const [me, other] = ['alice', 'bob'].map((n) => h.addUser(n, { subject: ids.newId('user') }));
    for (const u of [me, other]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }

    // every "#…" the side column links to is on the page it opens
    const cookie = { cookie: `ov_token=${me.token}` };
    const html = await (await fetch(`${h.base}/messages`, { headers: cookie })).text();
    const links = [...html.matchAll(/class="oc-side-find" href="([^"#]*)#([^"]+)"/g)];
    assert.ok(links.some((m) => m[2] === 'oc-new'), 'the way to a new conversation is in the side column');
    for (const [, to, id] of links) {
        const page = to === '' || to === '/messages' ? html : await (await fetch(h.base + to, { headers: cookie })).text();
        assert.ok(page.includes(`id="${id}"`), `${to}#${id} is there`);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-new-message-'));
    const browser = await b.launch({ tmpDir: tmp });
    try {
        const context = await browser.newContext();
        for (const width of [390, 1280]) {
            const p = await b.openPage(browser, context, { width, height: 850 });
            await p.send('Network.setCookie', { name: 'ov_token', value: me.token, url: h.base });
            await p.goto(`${h.base}/messages`, { maxMs: 8000 });
            await p.evaluate('document.querySelector("a.oc-side-find").click()');
            const s = await wait(p, `${width}: the link opens the picker`, (x) => x.open && x.focus);
            assert.ok(s.hit, `${width}: nothing lies over the search box`);
            assert.ok(s.wide && s.left >= 0, `${width}: it fits the screen`);
            await p.evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))');
            await wait(p, `${width}: Escape closes it`, (x) => !x.open);
            await p.goto('about:blank', { maxMs: 4000 });
            await p.goto(`${h.base}/messages#oc-new`, { maxMs: 8000 });
            await wait(p, `${width}: the same link from another page`, (x) => x.open && x.hit);
            await p.close();
        }
        console.log('new-message-chrome: the side link opens the people picker on a phone and a computer ok');
    } finally {
        await browser.close();
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
