'use strict';
/**
 * "Hide what messages say" in a real Chrome (server/chat/dm-cover.js, public/web/chat.js startEye): while Ann is live,
 * her list of direct messages has soft bars where the last lines were. The eye at its head shows the lines for 15
 * seconds with a ring running down, then they fold back by themselves; a second press folds them at once. A
 * conversation open when she goes live covers itself at its next poll, without anyone reloading it. 390 px wide, no
 * sideways scroll. The page clock runs 60× faster, so 15 seconds are a quarter of a real one.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('dm-cover-eye-chrome: skipped (no Chrome)');
    process.exit(0);
}

const WORDS = 'the gate code is 88231';

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-dm-cover-eye-'));
    let browser = null, warm = null, p = null, h = null;
    try {
        const port = await fast.freePort();
        const browserP = b.launch({ tmpDir: tmp });
        fast.cacheSharedMinify();
        const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_WEB_URL: `http://127.0.0.1:${port}` } });
        const started = await fast.bootWithBrowser(browserP, bootP, async (br) => {
            const page = await fast.openPage(br, null, { width: 390, height: 800, initScript: fast.fastClockScript() });
            return { page, warm: await fast.warmPage(page) };
        });
        browser = started.browser; warm = started.warm; p = started.page; h = started.booted;
        await warm.ready;
        await warm.close(); warm = null;
        const { ids } = require('openvibe-contracts');
        const cover = require('../server/chat/dm-cover');
        const ann = h.addUser('ann', { role: 'streamer', subject: ids.newId('user') });
        const bob = h.addUser('bob', { subject: ids.newId('user') });
        for (const u of [ann, bob]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
        const streamId = h.addStream(ann.id, h.addChannel(ann.id), { is_live: 0 });
        await h.ctx.sync();
        const created = await h.http('POST', '/api/dm/conversations', { token: bob.token, body: { user_ids: [ann.id] } });
        assert.strictEqual(created.status, 200, created.text);
        const conv = created.body.conversation.id;
        assert.strictEqual((await h.http('POST', `/api/dm/conversations/${conv}/messages`, { token: bob.token, body: { message: WORDS } })).status, 200);
        const live = async (on) => {
            const s = h.live.streams.get(streamId);
            s.is_live = on ? 1 : 0;
            s.ended_at = on ? null : new Date(Date.now() - cover.AFTER_MS - 60_000).toISOString().replace('T', ' ').slice(0, 19);
            if (!on) cover._seenLive.delete(ann.id);
            await h.ctx.sync();
        };
        // A wait that lives through the page making itself again (the covered conversation reloads itself).
        const has = async (expr, tries = 4) => {
            try { return await fast.waitFor(p, expr, { timeout: 20000, clockScale: fast.FAST_CLOCK_SCALE }); }
            catch (err) { if (tries > 0 && /navigated|context/i.test(err.message)) return await has(expr, tries - 1); throw err; }
        };
        const words = `document.documentElement.outerHTML.includes(${JSON.stringify(WORDS)})`;
        // The rows a person sees (at 390 px the list of direct messages is the side column; the wide list is hidden).
        const seen = (sel) => `[...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => e.getClientRects().length)`;
        await p.send('Network.setCookie', { name: 'ov_token', value: ann.token, url: h.base });

        // Going live with the conversation open: its next poll makes it again, covered.
        assert.strictEqual(await p.goto(`${h.base}/messages/${conv}`, { maxMs: 30000 }), true);
        assert.ok(await has(words), 'off air the conversation shows the message');
        await live(true);
        assert.ok(await has(`!!document.getElementById('oc-covered') && !(${words})`), 'live: the open conversation covered itself, without a reload by anyone');
        assert.ok(await has(`document.getElementById('oc-covered').textContent.includes('Show this conversation')`));
        // At 390 px the conversation itself is on the screen, not the list: a covered one can be opened on a phone.
        const inView = `(() => { const e = document.querySelector('#oc-covered button'); if (!e) return false; const r = e.getBoundingClientRect(); const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return r.width > 0 && !!at && e.contains(at); })()`;
        assert.ok(await has(inView), 'the button to show it is seen and can be pressed on a phone');
        assert.strictEqual(await p.evaluate(`document.querySelector('[data-oc-app]').getAttribute('data-oc-panel')`), 'main', 'the phone stays in the conversation');
        // It has the whole width, as any conversation on a phone: no rail of places beside it.
        assert.deepStrictEqual(await p.evaluate(`(() => { const rail = document.querySelector('.oc-app > .oc-rail'), main = document.querySelector('.oc-app > .oc-col-main').getBoundingClientRect(); return [rail ? getComputedStyle(rail).display : 'none', Math.round(main.left), Math.round(main.width)]; })()`), ['none', 0, 390], 'a covered conversation takes the whole width');
        await p.evaluate(`document.querySelector('#oc-covered button').click(); 1`);
        assert.ok(await has(`!document.getElementById('oc-covered') && ${words}`), 'pressed: the conversation is shown');
        // Leave it before covering it again: left open, its next poll would reload it covered, and that reload could land
        // on top of the navigation to the list below (goto then never sees /messages commit).
        assert.strictEqual(await p.goto('about:blank', { maxMs: 30000 }), true);
        cover.setShown(ann.id, conv, false);

        // The list: bars where the lines were, and the eye.
        assert.strictEqual(await p.goto(`${h.base}/messages`, { maxMs: 30000 }), true);
        assert.ok(await has(`!!document.getElementById('oc-eye') && !!document.querySelector('.oc-row-covered .oc-cover-bar')`));
        assert.strictEqual(await p.evaluate(words), false, 'the list carries no words');
        assert.ok(await has(`document.querySelector('.oc-cover-note') && document.querySelector('.oc-cover-note').textContent === "You're live, so messages are covered."`));
        const box = await p.evaluate(`(() => { const e = document.getElementById('oc-eye').getBoundingClientRect(), s = ${seen('.oc-row-covered .oc-row-sub')}.getBoundingClientRect(); return { w: Math.round(e.width), h: Math.round(e.height), sub: Math.round(s.height), sw: document.scrollingElement.scrollWidth, vw: innerWidth }; })()`);
        assert.ok(box.w >= 44 && box.h >= 44, `the eye is a 44 px target (${box.w}x${box.h})`);
        assert.ok(box.sw <= box.vw, `no sideways scroll at 390 px (${box.sw} > ${box.vw})`);

        // A press: the lines for 15 seconds, the ring running, the row the same height; then they fold back by themselves.
        await p.evaluate(`document.getElementById('oc-eye').click(); 1`);
        assert.ok(await has(`document.getElementById('oc-eye').getAttribute('aria-pressed') === 'true' && ${words}`), 'the eye shows the last line');
        const shown = await p.evaluate(`(() => { const s = ${seen('.oc-peek .oc-row-sub')}; return { sub: Math.round(s.getBoundingClientRect().height), line: s.textContent, ring: getComputedStyle(document.querySelector('.oc-eye-ring')).animationName, bar: getComputedStyle(s.querySelector('.oc-cover-bar')).display }; })()`);
        assert.ok(box.sub > 0 && shown.sub === box.sub, `the row keeps its height (${box.sub} then ${shown.sub})`);
        assert.ok(shown.line.includes(WORDS), 'the row a person sees has the line');
        assert.strictEqual(shown.ring, 'oc-ring-down', 'the ring runs down');
        assert.strictEqual(shown.bar, 'none', 'the bar unfolds into the line');
        assert.ok(await has(`document.getElementById('oc-eye').getAttribute('aria-pressed') === 'false' && !(${words}) && !document.querySelector('.oc-peek')`), 'after 15 seconds the lines are gone from the page');
        // A second press folds them at once.
        await p.evaluate(`document.getElementById('oc-eye').click(); 1`);
        assert.ok(await has(words));
        await p.evaluate(`document.getElementById('oc-eye').click(); 1`);
        assert.strictEqual(await p.evaluate(words), false, 'the second press folds them at once');
        // Motion Off: nothing moves, the eye still works.
        await p.evaluate(`document.documentElement.setAttribute('data-ov-motion', 'off'); document.getElementById('oc-eye').click(); 1`);
        assert.ok(await has(words));
        assert.strictEqual(await p.evaluate(`getComputedStyle(document.querySelector('.oc-eye-ring')).animationName`), 'none');
        console.log('dm-cover-eye-chrome: an open conversation covers itself when the stream starts; the eye shows the last lines for 15 seconds with a ring, folds at a second press, and keeps the row height: passed');
    } finally {
        await fast.teardown(p, warm, browser, h);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
