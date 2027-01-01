'use strict';
// Mount the real feed-card stylesheet and the exact button/dot markup made by feed-view.js.
// Only synthetic presentation: no feed JS, fetching, chat, storage or service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const root = path.resolve(__dirname, '..');
const css = fs.readFileSync(path.join(root, 'public/web/feed-view.css'), 'utf8');
const source = fs.readFileSync(path.join(root, 'server/web/feed-pages.js'), 'utf8');
const themes = Object.fromEntries([...source.matchAll(/^    (light|dark): '([^']+)',/gm)].map(m => [m[1], m[2]]));
const view = fs.readFileSync(path.join(root, 'public/web/feed-view.js'), 'utf8');
assert.ok(view.includes("var head = el('button', 'fv-head')") && view.includes("var dot = el('span', 'fv-dot')"), 'fixture uses the real card markup');
assert.ok(source.includes("asset('feed-view.css')"));
assert.ok(fs.readFileSync(path.join(root, 'server/web/layout.js'), 'utf8').includes("asset('feed-view.css')"));
const card = (live) => '<div class="fv fv-on'+(live?' fv-live':'')+'"><button type="button" class="fv-head" aria-expanded="true"><span class="fv-dot" title="'+(live?'Live':'Quiet')+'"></span><b class="fv-title">'+(live?'Live fixture':'Quiet fixture')+'</b><span class="fv-who"></span><time class="fv-when">now</time><span class="fv-chev" aria-hidden="true">▾</span></button><div class="fv-body"><ol class="fv-turns"></ol><p class="fv-empty">Nothing yet.</p></div></div>';
const fixture = (theme, motion) => `<!doctype html><html data-ov-motion="${motion}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>:root{${themes[theme]}}html,body{margin:0;background:transparent}body{color:var(--oc-text);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}${css}</style></head><body>${card(true)}${card(false)}</body></html>`;
const state = (page) => page.evaluate(`(() => {
    const dot = document.querySelector('.fv-live .fv-dot'), quiet = document.querySelector('.fv:not(.fv-live) .fv-dot');
    const p = getComputedStyle(dot,'::after'), q = getComputedStyle(quiet,'::after'), d = getComputedStyle(dot);
    return { name:p.animationName,duration:p.animationDuration,transform:p.transform,quiet:q.animationName,
        color:d.backgroundColor,width:dot.getBoundingClientRect().width,height:dot.getBoundingClientRect().height,
        overflow:document.documentElement.scrollWidth > innerWidth, headHeight:document.querySelector('.fv-head').getBoundingClientRect().height };
})()`);
const motion = (page, value) => page.evaluate(`document.documentElement.setAttribute('data-ov-motion', ${JSON.stringify(value)}); true`);
(async () => {
    if (!h.findChrome() || process.env.OV_SKIP_BROWSER === '1') {
        if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('feed-dot-motion: Chrome required');
        console.log('feed-dot-motion: skipped (no Chrome; set CHROME_BIN)');
        return;
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'feed-dot-motion-'));
    const browser = await h.launch({tmpDir:tmp,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try {
        for (const width of [390,1280]) for (const theme of ['light','dark']) {
            const context = await browser.newContext();
            const page = await h.openPage(browser,context,{width,height:900});
            try {
                await page.goto('data:text/html;base64,' + Buffer.from(fixture(theme,'off')).toString('base64'));
                const off = await state(page);
                assert.equal(off.name,'none',`${width}/${theme}: no pulse with Off on first paint`);
                assert.equal(off.transform,'none');
                assert.equal(off.quiet,'none','quiet dot never pulses');
                assert.deepEqual([off.width,off.height],[8,8]);
                assert.equal(off.overflow,false);
                await motion(page,'full');
                const full = await state(page);
                assert.equal(full.name,'fvPulse','Full keeps the pulse');
                assert.equal(full.duration,'2s');
                assert.equal(full.quiet,'none');
                assert.equal(full.color,off.color,'live status color stays');
                // Ensure an actual CSS animation is running, then turn it off without
                // replacing the card or its dot. It must cease immediately.
                await h.eventually(async()=>assert.notEqual((await state(page)).transform,'none'));
                await motion(page,'off');
                const stopped = await state(page);
                assert.equal(stopped.name,'none','Full → Off stops the mounted pulse');
                assert.equal(stopped.transform,'none');
                assert.equal(stopped.color,full.color);
                await new Promise(r=>setTimeout(r,150));
                assert.equal((await state(page)).transform,'none','stays still over time');
                await motion(page,'full');
                assert.equal((await state(page)).name,'fvPulse','Off → Full restores motion');
                // Native button remains keyboard/touch operable. No card action or service attached.
                await page.evaluate("window.fixtureClicks=0;document.querySelector('.fv-head').addEventListener('click',()=>window.fixtureClicks++); true");
                for(const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent',{type,key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.equal(await page.evaluate("document.activeElement === document.querySelector('.fv-head')"),true);
                for(const type of ['keyDown','keyUp']) await page.send('Input.dispatchKeyEvent',{type,key:' ',code:'Space',windowsVirtualKeyCode:32});
                await h.eventually(async()=>assert.equal(await page.evaluate('window.fixtureClicks'),1));
                if(width===390) {
                    await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                    const point=await page.evaluate("(() => {const r=document.querySelector('.fv-head').getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};})()");
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    await h.eventually(async()=>assert.equal(await page.evaluate('window.fixtureClicks'),2));
                }
                assert.deepEqual(page.state.errors,[]);
                console.log(`${width} ${theme}: off=${off.name}, full=${full.name}, stopped=${stopped.name}, live-dot=${off.width}×${off.height}, header=${off.headHeight}, no overflow`);
            } finally {await page.close();await context.dispose();}
        }
    } finally {await browser.close();fs.rmSync(tmp,{recursive:true,force:true});}
    console.log('feed-dot-motion: all 4 width/theme cells passed');
})().catch(err=>{console.error(err);process.exitCode=1});
