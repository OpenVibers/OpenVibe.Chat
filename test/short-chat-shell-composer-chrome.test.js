'use strict';
// The same printed conversation shell and composer as the page, with a neutral
// 56px navbar stand-in and invented text only. No account, service or send.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { shell, channelHeader, composer } = require('../server/web/shell');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required for short chat shell');
    console.log('short-chat-shell-composer-chrome: skipped (no Chrome)'); process.exit(0);
}
const css = ['chat.css', 'chat-shell.css'].map(f => fs.readFileSync(path.join(__dirname, '..', 'public', 'web', f), 'utf8')).join('\n');
const content = shell({
    rail: '<aside class="oc-rail" aria-label="Places"></aside>',
    side: '<p>Example conversation</p>',
    main: channelHeader({ name: 'Example room' }) +
        '<ol class="oc-feed oc-bubbles">' + '<li>Example line</li>'.repeat(40) + '</ol>' +
        composer({ placeholder: 'Write a message' })
});
const html = (theme, embedded) => {
    const vars = Object.entries(BUILTIN_THEMES.find(t => t.id === theme).variables).map(([k,v]) => k + ':' + v).join(';');
    return '<!doctype html><html data-ov-motion="off" style="--ovnav-h:56px;' + vars + '"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1">' +
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; form-action \'none\'">' +
        '<style>' + css + '</style></head><body class="' + (embedded ? 'oc-embedded' : '') + '">' +
        (embedded ? '' : '<nav style="height:var(--ovnav-h)">Example navigation</nav>') +
        '<main id="main" class="oc-main oc-main--shell">' + content + '</main></body></html>';
};
const boxes = `(() => {
    const rect = s => { const r = document.querySelector(s).getBoundingClientRect(); return {top:r.top,bottom:r.bottom,left:r.left,right:r.right,width:r.width,height:r.height}; };
    const feed = document.querySelector('.oc-feed');
    const button = document.querySelector('.oc-send');
    const r = button.getBoundingClientRect();
    return {shell: rect('.oc-app'), dock: rect('.oc-dock'), input: rect('#oc-input'), send: rect('.oc-send'),
        feed: rect('.oc-feed'), scrollable: feed.scrollHeight > feed.clientHeight,
        hit: document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)?.closest('button') === button,
        width: innerWidth, height: innerHeight, wide: document.documentElement.scrollWidth > innerWidth};
})()`;
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server', '--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    let cases = 0;
    try {
        const failures = [];
        for (const [width, height] of [[390,320], [390,415], [390,416], [390,417], [390,844], [844,390], [1280,320], [1280,475], [1280,476], [1280,477], [1280,844]]) {
            for (const theme of ['paper', 'vibe']) for (const embedded of [false,true]) {
                // At the two former minimum-height cutoffs one theme and direct mode suffice.
                // Keep both themes and both modes for the smaller window and landscape.
                if ([415,416,417,475,476,477].includes(height) && (theme !== 'paper' || embedded)) continue;
                if (height === 844 && embedded) continue;
                const ctx = await browser.newContext();
                const p = await h.openPage(browser, ctx, { width, height, block: ['http://*','https://*'] });
                const label = width + 'x' + height + ' ' + theme + (embedded ? ' embedded' : ' direct');
                try {
                    await p.send('Emulation.setTouchEmulationEnabled', { enabled: width === 390, maxTouchPoints: 1 });
                    await p.goto('data:text/html;base64,' + Buffer.from(html(theme, embedded)).toString('base64'));
                    const r = await p.evaluate(boxes);
                    assert.equal(r.height, height, label);
                    assert.equal(r.width, width, label);
                    const expectedTop = embedded ? 0 : 56;
                    assert.ok(Math.abs(r.shell.top - expectedTop) < 1, label + ' starts below the bar');
                    assert.ok(Math.abs(r.shell.bottom-height)<1 && r.dock.bottom<=height+1 && r.input.bottom<=height+1 && r.send.bottom<=height+1,
                        label + ' composer within viewport before any scroll ' + JSON.stringify(r));
                    assert.ok(r.input.height>=44 && r.send.height>=44 && r.send.width>=44 && r.hit && !r.wide, label + ' composer targets visible and reachable');
                    assert.ok(r.feed.height>0 && r.scrollable, label + ' lines still scroll within the shell');
                    if (width === 390) {
                        const x = (r.input.left+r.input.right)/2, y = (r.input.top+r.input.bottom)/2;
                        await p.send('Input.dispatchTouchEvent', { type:'touchStart', touchPoints:[{ x,y }] });
                        await p.send('Input.dispatchTouchEvent', { type:'touchEnd', touchPoints:[] });
                    } else {
                        for (let n=0; n<6 && !(await p.evaluate('document.activeElement.id==="oc-input"')); n++) {
                            await p.send('Input.dispatchKeyEvent', {type:'rawKeyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                            await p.send('Input.dispatchKeyEvent', {type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                        }
                    }
                    assert.equal(await p.evaluate('document.activeElement.id'), 'oc-input', label + ' input takes touch or keyboard focus');
                    cases++;
                } catch (e) { failures.push(e.message); } finally { await p.close(); await ctx.dispose(); }
            }
        }
        assert.equal(failures.length, 0, failures.join('\n'));
    } finally { await browser.close(); }
    assert.equal(cases, 22);
    console.log('short-chat-shell-composer-chrome: ' + cases + ' neutral viewport/theme/direct+embedded cases passed');
})().catch(e=>{console.error(e);process.exitCode=1});
