'use strict';
// The five production highlight statements in an inert DOM. No chat socket, API, or real messages.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const root = path.join(__dirname, '..', 'public', 'web');
const baseRef = process.env.OV_FLASH_BASE;
const read = name => baseRef ? require('node:child_process').execFileSync('git', ['show', baseRef + ':public/web/' + name], { cwd: path.join(root, '..', '..'), encoding: 'utf8', maxBuffer: 2 * 1024 * 1024 }) : fs.readFileSync(path.join(root, name), 'utf8');
const css = read('chat.css').split('\n').filter(l => /@keyframes ocFlash|\.oc-msg\.oc-flash|\.oc-msg\.oc-copied/.test(l)).join('\n');
const scenarios = [];
for (const [file, count] of [['chat.js', 3], ['global-timeline.js', 1], ['channel-embed.js', 1]]) {
    let source = read(file), helper = '';
    for (const name of ['clearFlash', 'flashRow']) {
        const m = source.match(new RegExp('^([ \\t]*)function '+name+'\\([^\\n]*\\) \\{[\\s\\S]*?^\\1\\}', 'm'));
        if (m) { helper += m[0] + '\n'; source = source.replace(m[0], ''); }
    }
    const sites = [...source.matchAll(/(?:\b(?:p|row|target)\.classList\.remove\('oc-flash'\);\s*void (?:p|row|target)\.offsetWidth;\s*)?\b(?:p|row|target)\.classList\.add\('oc-flash'\);|\bflashRow\((?:p|row|target)\);/g)].map(m => m[0]);
    assert.equal(sites.length, count, file + ' jump sites');
    for (const statement of sites) scenarios.push(`(function(){${helper};return function(row){var p=row,target=row;${statement}};})()`);
}
const markup = `<html data-ov-motion="full"><head><style>:root{--oc-accent:#58a6ff}body{margin:8px}button{min-height:44px;min-width:44px}.oc-msg{padding:8px} ${css}</style></head><body>${scenarios.map((s,i)=>`<button id="b${i}">Jump ${i+1}</button><details open><summary>Fold</summary><div id="r${i}" class="oc-msg">Fixture <span>Child</span></div></details>`).join('')}<script>const actions=[${scenarios.join(',')}];actions.forEach((act,i)=>document.getElementById('b'+i).onclick=()=>act(document.getElementById('r'+i)));</script></body></html>`;
(async () => {
    if (!h.findChrome()) { if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required'); console.log('message-jump-flash: skipped (no Chrome)'); return; }
    const server = http.createServer((req,res)=>{res.setHeader('Content-Type','text/html');res.end(markup);});
    await new Promise((ok,fail)=>server.listen(0,'127.0.0.1',ok).once('error',fail));
    const browser = await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    let cases=0;
    try {
        for (const width of [390,1280]) for (const scheme of ['light','dark']) {
            const ctx=await browser.newContext(), page=await h.openPage(browser,ctx,{width,height:900});
            const all=b=>page.evaluate(`Array.from(document.querySelectorAll('.oc-msg')).every(r=>r.classList.contains('oc-flash')===${b})`);
            try {
                await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:scheme}]});
                await page.goto('http://127.0.0.1:'+server.address().port+'/',{maxMs:4000});
                await page.evaluate(`window.ended=[];document.querySelectorAll('.oc-msg').forEach(r=>r.addEventListener('animationend',e=>{if(e.target===r&&e.animationName==='ocFlash'&&e.isTrusted)setTimeout(()=>ended.push(!r.classList.contains('oc-flash')),0)}));document.querySelectorAll('button:not(#b0)').forEach(b=>b.click());document.querySelector('#b0').focus()`);
                if (width===390) {
                    await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                    const point=await page.evaluate(`(()=>{const r=document.querySelector('#b0').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
                    await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                    await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                } else {
                    await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32,nativeVirtualKeyCode:32});
                    await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32,nativeVirtualKeyCode:32});
                }
                await h.eventually(async()=>assert.deepEqual(await page.evaluate(`Array.from(document.querySelectorAll('.oc-msg')).map(r=>r.classList.contains('oc-flash'))`),[true,true,true,true,true],width+' '+scheme+' all five jump sites flash through the fixture buttons'),{timeout:900});
                await page.evaluate(`document.querySelectorAll('.oc-msg span').forEach(x=>x.dispatchEvent(new AnimationEvent('animationend',{animationName:'ocFlash',bubbles:true})))`);
                assert.ok(await all(true), 'child animation cannot end a row highlight');
                await h.eventually(async()=>assert.deepEqual(await page.evaluate('ended'),[true,true,true,true,true],'all five clear on their real animationend, before the fallback'),{timeout:2600});
                assert.ok(await all(false));
                await page.evaluate(`document.querySelectorAll('details').forEach(d=>{d.open=false;void d.offsetWidth;d.open=true;})`);
                assert.ok(await all(false), 'reopened fold cannot replay ended highlight');
                await page.evaluate(`document.querySelectorAll('button').forEach(b=>b.click())`);
                assert.ok(await all(true),'a new jump still lights');
                await page.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
                await page.evaluate(`document.querySelectorAll('button').forEach(b=>b.click())`);
                await page.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
                assert.ok(await all(true),'old cancellation does not clear a restarted jump');
                await page.evaluate(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
                assert.ok(await page.evaluate(`Array.from(document.querySelectorAll('.oc-msg')).every(r=>r.getAnimations().some(a=>a.animationName==='ocFlash'&&a.playState==='running'))`),'all five animations started before folding');
                await page.evaluate(`document.querySelectorAll('details').forEach(d=>d.open=false)`);
                await h.eventually(async()=>assert.ok(await all(false),'interrupted animations clear'),{timeout:2600});
                await page.evaluate(`document.querySelectorAll('details').forEach(d=>d.open=true);document.documentElement.dataset.ovMotion='off';document.querySelectorAll('button').forEach(b=>b.click())`);
                assert.ok(await all(false),'motion off leaves no dormant highlight');
                await page.evaluate(`document.documentElement.dataset.ovMotion='full'`);
                assert.ok(await all(false),'motion on does not replay old jump');
                cases++;
            } finally {await page.close();await ctx.dispose();}
        }
        console.log('message-jump-flash: '+cases+' viewport/theme fixtures × five production jump sites passed');
    } finally {await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exit(1)});
