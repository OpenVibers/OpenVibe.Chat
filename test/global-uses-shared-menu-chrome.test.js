'use strict';
// The public toolbar and local shell, with only a neutral menu capability
// receipt: no Chat connection, messages, session, media, or host API.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { renderPage } = require('../server/web/layout');
const { globalToolbar, globalNavigation } = require('../server/web/global-toolbar');
const shell = require('../server/web/shell');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');

if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('global-uses-shared-menu-chrome: skipped (no Chrome)');
    process.exit(0);
}
const web = path.join(__dirname, '..', 'public', 'web');
const shared = path.dirname(require.resolve('openvibe-shared/package.json'));
const key = async (page, name, code) => {
    await page.send('Input.dispatchKeyEvent', {type:'keyDown', key:name, code:name, windowsVirtualKeyCode:code, nativeVirtualKeyCode:code, text:name==='Enter'?'\r':undefined});
    await page.send('Input.dispatchKeyEvent', {type:'keyUp', key:name, code:name, windowsVirtualKeyCode:code});
};
const until = (page, expression) => h.eventually(async () => assert.ok(await page.evaluate(expression), expression));

(async () => {
    let chrome, base;
    const server = http.createServer((req, res) => {
        const u = new URL(req.url, base);
        // A deferred file after chat-shell.js may stall DOMContentLoaded for longer than the old retry window.
        if (u.pathname === '/late-navbar-delay.js') {
            res.setHeader('content-type', 'text/javascript');
            return setTimeout(() => res.end('window.stalled = performance.now() - started; window.beforeReady = !!document.querySelector(".oc-global-nav-toggle").getClientRects().length;'), 6200);
        }
        const asset = /^\/(web|shared)\/([\w.-]+\.(?:css|js))$/.exec(u.pathname);
        if (asset) {
            try {
                const data = fs.readFileSync(path.join(asset[1] === 'web' ? web : shared, asset[2]));
                res.writeHead(200, {'content-type': asset[2].endsWith('.css') ? 'text/css' : 'text/javascript'});
                return res.end(data);
            } catch { res.writeHead(404); return res.end(); }
        }
        if (u.pathname === '/host') {
            res.writeHead(200, {'content-type':'text/html'});
            return res.end('<!doctype html><style>html,body,iframe{width:100%;height:100%;margin:0;border:0}</style><iframe title="Chat" src="/embed'+u.search+'"></iframe><script>window.presses=0;window.ready=false;window.offer=(menu)=>document.querySelector("iframe").contentWindow.postMessage({type:"ov-chat-menu-host",menu},location.origin);addEventListener("message",e=>{if(e.origin!==location.origin||e.source!==document.querySelector("iframe").contentWindow)return;if(e.data.type==="ov-chat-hello")window.ready=true;if(e.data.type==="ov-chat-menu")window.presses++});</script>');
        }
        if (!['/embed','/direct'].includes(u.pathname)) { res.writeHead(404); return res.end(); }
        const embedded = u.pathname === '/embed';
        const t = BUILTIN_THEMES.find(t => t.id === u.searchParams.get('theme'));
        const vars = Object.entries(t.variables).map(([k,v])=>k+':'+v).join(';');
        const body = shell.shell({ rail:shell.rail({global:true,anon:true}), panel:'main', side:globalNavigation(),
            main:globalToolbar({ insight:{state:'ready',overview:{text:'Fixture summary'},timeline:[]} })+'<div id="oc-feed" class="oc-feed">Dummy feed</div>', mainLabel:'Global chat' });
        let out = renderPage({config:{web:{baseUrl:base}}, actor:{kind:'anonymous'}, robots:'noindex', path:'/', body, shell:true, embedded,
            embedOrigins:[base], footer:'none', inlineStyles:[':root{color-scheme:'+t.mode+';'+vars+'}']});
        out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
        // Use Chat's real embed bridge, and the published navbar's public UI
        // contract on direct pages. Only count/display intent, never open a real menu.
        const setup = embedded ? '<script src="/web/embed-app.js"></script>'
            : '<script>window.presses=0;window.available=false;window.answer=true;window.OpenVibeNavbar={hasMenu:()=>available,toggleMenu:()=>{presses++;return answer==="hold"?new Promise(resolve=>window.releaseMenu=resolve):answer==="reject"?Promise.reject(new Error("fixture")):Promise.resolve(answer)}};</script>';
        const late = u.searchParams.get('late');
        const lateSetup = `<script>
            window.started=performance.now(); window.presses=0; window.leads=0; window.ready=false;
            let bar;
            window.OpenVibeNavbar={hasMenu:()=>ready&&${JSON.stringify(late)}==='menu',
                toggleMenu:()=>{presses++;return Promise.resolve(true)},
                getElement:()=>bar||null,
                lead:(opts)=>{leads++;const b=document.createElement('button');b.id='ovnav-lead';b.type='button';
                    b.textContent=opts.label;b.style.cssText='min-width:44px;min-height:44px';b.setAttribute('aria-controls',opts.controls);
                    b.addEventListener('click',opts.onClick);bar.appendChild(b);
                    const set=(state)=>b.setAttribute('aria-expanded',String(state.expanded));set(opts);
                    return {set,remove:()=>b.remove()};}};
            // Register before defer scripts, just as layout.js's navbar init does.
            document.addEventListener('DOMContentLoaded',()=>{ready=true;
                if(${JSON.stringify(late)}==='lead'){bar=document.createElement('nav');bar.className='openvibe-navbar';bar.style.position='relative';document.body.prepend(bar);}
            },{once:true});</script><script defer src="/web/chat-shell.js"></script><script defer src="/late-navbar-delay.js"></script>`;
        res.writeHead(200, {'content-type':'text/html'});
        res.end(out.replace('</body>', (late ? lateSetup : setup+'<script src="/web/chat-shell.js"></script>')+'</body>'));
    });
    try {
        await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
        base='http://127.0.0.1:'+server.address().port;
        chrome=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for (const mode of ['direct','host']) for (const width of [390,1280]) for (const theme of ['paper','vibe']) {
            const ctx=await chrome.newContext();
            let page;
            try {
                page=await h.openPage(chrome,ctx,{width,height:844});
                await page.goto(base+'/'+mode+'?theme='+theme);
                const doc=mode==='host'?'document.querySelector("iframe").contentDocument':'document';
                const win=mode==='host'?'document.querySelector("iframe").contentWindow':'window';
                const evaluate=(source)=>page.evaluate('(()=>{const d='+doc+',w='+win+';'+source+'})()');
                if(mode==='host') await until(page,'window.ready');
                await until(page,doc+'.documentElement.classList.contains("oc-js")');
                assert.equal(await evaluate('return !!d.querySelector(".oc-global-nav-toggle").getClientRects().length'),true,'fallback available until menu is offered');
                await evaluate('w.fixtureFeed=d.querySelector("#oc-feed"); d.querySelector(".oc-global-nav-toggle").click()');
                assert.equal(await evaluate('return d.querySelector("[data-oc-app]").dataset.ocPanel'),'side','old fallback opens');
                // Exercise an offer while the fallback is already open on the phone.
                if (width!==390) await evaluate('d.querySelector(".oc-global-nav-head a").click()');
                if(mode==='host') await page.evaluate('offer(true)');
                else await page.evaluate('available=true');
                // This is the fail-first assertion: the button remains beside
                // Global, but there is no second Chat navigation panel or lead.
                await until(page,'!!'+doc+'.querySelector(".oc-global-menu-toggle:not([hidden])")');
                if(mode==='host' && width===1280){
                    // An offer withdrawn without a press is not a request to open anything.
                    await page.evaluate('offer(false)');
                    await until(page,'!!'+doc+'.getElementById("oc-global-nav")');
                    assert.equal(await evaluate('return d.querySelector("[data-oc-app]").dataset.ocPanel'),'main');
                    await page.evaluate('offer(true)');
                    await until(page,'!!'+doc+'.querySelector(".oc-global-menu-toggle:not([hidden])")');
                }
                // The dynamic, neutral public controls are visible, as in a settled toolbar.
                await evaluate('d.querySelector("#oc-find").hidden=false;d.querySelector("#oc-here").hidden=false;d.querySelector("#oc-here .oc-here-n").textContent="3 here"');
                const geometry=await evaluate('const b=d.querySelector(".oc-global-menu-toggle"),r=b.getBoundingClientRect(),t=d.querySelector("#oc-h").getBoundingClientRect();return {width:r.width,height:r.height,left:r.left,right:r.right,title:t.left,top:r.top,overflow:d.documentElement.scrollWidth-w.innerWidth,drawer:!!d.getElementById("oc-global-nav"),fallback:!!d.querySelector(".oc-global-nav-toggle").getClientRects().length,lead:!!d.getElementById("ovnav-lead"),same:w.fixtureFeed===d.querySelector("#oc-feed")}');
                assert.ok(geometry.width>=44&&geometry.height>=44&&geometry.right<=geometry.title+1&&geometry.overflow<=1,JSON.stringify(geometry));
                assert.deepEqual([geometry.drawer,geometry.fallback,geometry.lead,geometry.same],[false,false,false,true]);
                await evaluate('d.querySelector(".oc-global-menu-toggle").focus()');
                await key(page,'Enter',13);
                await until(page,'presses===1');
                await evaluate('d.querySelector(".oc-global-menu-toggle").focus()');
                await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});
                await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
                await until(page,'presses===2');
                // Touch at the physical button's center rather than calling click.
                await page.send('Emulation.setTouchEmulationEnabled',{enabled:true});
                const point=await evaluate('const r=d.querySelector(".oc-global-menu-toggle").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}');
                await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                await until(page,'presses===3');
                assert.equal(await evaluate('return d.querySelector("[data-oc-app]").dataset.ocPanel'),'main');
                if(mode==='host') await page.evaluate('offer(false)');
                else {
                    await page.evaluate('answer="hold"');
                    await evaluate('const b=d.querySelector(".oc-global-menu-toggle");b.click();b.click()');
                    await until(page,'presses===4 && typeof releaseMenu==="function"');
                    await page.evaluate('releaseMenu(true)');
                    await until(page,'presses===4');
                    assert.equal(await evaluate('return d.querySelector("[data-oc-app]").dataset.ocPanel'),'main','held double press delegates once');
                    await page.evaluate('answer='+JSON.stringify(theme==='paper'?false:'reject'));
                    await evaluate('d.querySelector(".oc-global-menu-toggle").click()');
                }
                await until(page,doc+'.querySelector("[data-oc-app]").dataset.ocPanel==="side"');
                assert.equal(await evaluate('return !!d.getElementById("oc-global-nav")'),true,'failed offer restores and opens fallback');
                await evaluate('d.querySelector(".oc-global-nav-head a").click()');
                assert.equal(await evaluate('return d.activeElement===d.querySelector(".oc-global-nav-toggle")'),true,'fallback closes to local opener');
                assert.equal(await evaluate('return w.fixtureFeed===d.querySelector("#oc-feed")'),true);
                console.log(mode,width,theme,JSON.stringify(geometry),'Enter/Space/touch, fallback restored');
            } finally { if(page) await page.close(); await ctx.dispose(); }
        }
        // Keep the actual six-second deferred-script delay, in parallel across the four display cells.
        // Both capability cases must recover, while a missing navbar must retain the ordinary fallback.
        const lateCase = async (late, width, theme) => {
            const ctx=await chrome.newContext(); let page;
            try {
                page=await h.openPage(chrome,ctx,{width,height:844,block:['https://*']});
                await page.goto(base+'/direct?theme='+theme+'&late='+late,{maxMs:15000});
                await until(page,'ready && stalled>=5000');
                assert.equal(await page.evaluate('beforeReady'),true,'fallback before delayed DOMContentLoaded');
                const sel=late==='menu'?'.oc-global-menu-toggle:not([hidden])':late==='lead'?'#ovnav-lead':'.oc-global-nav-toggle:not([hidden])';
                await h.eventually(async()=>assert.ok(await page.evaluate(`!!document.querySelector(${JSON.stringify(sel)})?.getClientRects().length`),`${late} ${width} ${theme}: visible after DOMContentLoaded`),{timeout:1800,every:50});
                const summary=await page.evaluate(`(()=>{const b=document.querySelector(${JSON.stringify(sel)}),r=b.getBoundingClientRect();return {w:r.width,h:r.height,overflow:document.documentElement.scrollWidth-innerWidth,fallback:!!document.querySelector('.oc-global-nav-toggle').getClientRects().length,leads,stalled}})()`);
                assert.ok(summary.w>=44&&summary.h>=44&&summary.overflow<=1,JSON.stringify(summary));
                assert.deepEqual([summary.fallback,summary.leads],[late==='absent',late==='lead'?1:0]);
                await page.evaluate(`document.querySelector(${JSON.stringify(sel)}).focus()`);
                await key(page,'Enter',13);
                if(late==='menu') await until(page,'presses===1');
                else await until(page,'document.querySelector("[data-oc-app]").dataset.ocPanel==="side"');
                if(late!=='menu') {
                    await key(page,'Escape',27);
                    await until(page,'document.querySelector("[data-oc-app]").dataset.ocPanel==="main"');
                }
                await page.send('Emulation.setTouchEmulationEnabled',{enabled:true});
                const point=await page.evaluate(`(()=>{const r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
                await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
                await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                if(late==='menu') await until(page,'presses===2');
                else await until(page,'document.querySelector("[data-oc-app]").dataset.ocPanel==="side"');
                assert.equal(await page.evaluate('leads'),late==='lead'?1:0,'DOMContentLoaded and load do not mount twice');
                console.log('late navbar',late,width,theme,JSON.stringify(summary),'Enter/touch');
            } finally { if(page) await page.close(); await ctx.dispose(); }
        };
        let lateFailures=0;
        for(const late of ['menu','lead','absent']) {
            const results=await Promise.allSettled([390,1280].flatMap(width=>['paper','vibe'].map(theme=>lateCase(late,width,theme))));
            for(const result of results) if(result.status==='rejected') { lateFailures++; console.error(result.reason); }
        }
        assert.equal(lateFailures,0,'late-navbar cases');
    } finally { if(chrome) await chrome.close(); server.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
