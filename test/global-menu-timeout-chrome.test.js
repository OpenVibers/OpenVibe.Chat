'use strict';
// Direct Global Menu fallback with an inert navbar receipt. No chat, host bridge, sessions or network.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { globalToolbar, globalNavigation } = require('../server/web/global-toolbar');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw new Error('Chrome required');
    console.log('global-menu-timeout-chrome: skipped (no Chrome)'); process.exit(0);
}
const web = path.join(__dirname, '..', 'public', 'web');
const js = fs.readFileSync(path.join(web, 'chat-shell.js'), 'utf8').replace(/<\/script/gi, '<\\/script');
const css = fs.readFileSync(path.join(web, 'chat-shell.css'), 'utf8');
const setup = `window.presses=0; window.answer='hold'; window.releases=[];
let at=0,id=0; const timers=new Map();
window.setTimeout=(fn,ms)=>{timers.set(++id,{fn,at:at+Number(ms)});return id};
window.clearTimeout=(id)=>timers.delete(id);
window.advance=(ms)=>{const end=at+ms;for(;;){const due=[...timers].filter(([,v])=>v.at<=end).sort((a,b)=>a[1].at-b[1].at)[0];if(!due)break;at=due[1].at;timers.delete(due[0]);due[1].fn()}at=end;};
window.pending=()=>timers.size;
// Shared's menu as navbar.js/search.js draw it: search.js arrives with the first open, the menu is on screen (focus in
// its box) before toggleMenu's promise settles true, and close() puts focus back where it was before that open.
const menu=document.createElement('div');menu.className='ovs';menu.innerHTML='<input aria-label="Search">';document.body.append(menu);
let lastFocus=null;window.sharedOpens=0;
const openShared=()=>{window.OpenVibeSearch=window.OpenVibeSearch||{close:()=>{if(!menu.classList.contains('is-open'))return;menu.classList.remove('is-open');if(lastFocus&&lastFocus.focus)lastFocus.focus({preventScroll:true})}};lastFocus=document.activeElement;menu.classList.add('is-open');sharedOpens++;menu.querySelector('input').focus()};
window.OpenVibeNavbar={hasMenu:()=>true,toggleMenu:()=>{presses++;
  if(answer==='hold')return new Promise((ok,no)=>releases.push({ok:(v)=>{if(v===true)openShared();ok(v)},no}));
  if(answer==='reject')return Promise.reject(new Error('fixture'));
  if(answer===true){if(menu.classList.contains('is-open'))OpenVibeSearch.close();else openShared()}
  return Promise.resolve(answer)}};
window.fixture=document.getElementById('fixture');`;
function pageHtml(theme) {
    const t = BUILTIN_THEMES.find(t => t.id === theme), vars = Object.entries(t.variables).map(([k,v])=>k+':'+v).join(';');
    return `<!doctype html><html data-ov-motion="off" data-theme-mode="${t.mode}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; form-action 'none'"><style>:root{color-scheme:${t.mode};${vars}}body{margin:0}${css}</style></head><body><div class="oc-app" data-oc-app data-oc-panel="main"><nav class="oc-rail"><a class="oc-rail-global is-active" href="#">Global</a></nav><aside class="oc-side">${globalNavigation()}</aside><main class="oc-col-main">${globalToolbar({})}<div id="fixture">Dummy conversation</div></main></div><script>${setup}</script><script>${js}</script></body></html>`;
}
const state = `(()=>{const a=document.querySelector('[data-oc-app]'),m=document.querySelector('.oc-global-menu-toggle'),b=document.querySelector('.oc-global-nav-toggle');return {panel:a.dataset.ocPanel,drawer:!!document.getElementById('oc-global-nav'),menu:!m.hidden,local:!b.hidden,presses,shared:menu.classList.contains('is-open'),old:fixture===document.getElementById('fixture')}})()`;
const key = async (p,name,code) => { for(const type of ['keyDown','keyUp']) await p.send('Input.dispatchKeyEvent',{type,key:name,code:name,windowsVirtualKeyCode:code}); };
const flush = p => p.evaluate('Promise.resolve().then(()=>Promise.resolve()).then(()=>Promise.resolve())');
async function press(p,width) {
    const pt = await p.evaluate(`(()=>{const b=document.querySelector('.oc-global-menu-toggle'),r=b.getBoundingClientRect();b.focus();return {x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height}})()`);
    assert.ok(pt.w>=44&&pt.h>=44,'44px menu');
    if (width===390) { await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1}); await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:pt.x,y:pt.y}]}); await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]}); }
    else await key(p,'Enter',13);
    await flush(p);
}
const expect = (p,panel,drawer,menu,local,presses,shared=false) => p.evaluate(state).then(x=>assert.deepEqual(x,{panel,drawer,menu,local,presses,shared,old:true}));
(async()=>{
    const b=await h.launch({args:['--no-proxy-server','--disable-background-networking','--disable-component-update','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280]) for(const theme of ['paper','vibe']) for(const mode of ['timeout','late','success','failure','reject']) {
            const c=await b.newContext();const p=await h.openPage(b,c,{width,height:844,block:['https://*','http://*']});
            try {
                await p.goto('data:text/html;base64,'+Buffer.from(pageHtml(theme)).toString('base64'));
                await expect(p,'main',false,true,false,0);
                await press(p,width);
                await p.evaluate("document.querySelector('.oc-global-menu-toggle').click()");
                await expect(p,'main',false,true,false,1); // held double press delegates once
                await p.evaluate('advance(1999)');await flush(p);
                await expect(p,'main',false,true,false,1);
                if(mode==='success') {
                    // 1999 ms: Shared's menu only, no fallback under or over it.
                    await p.evaluate('releases[0].ok(true)');await flush(p);
                    await h.eventually(async()=>assert.equal(await p.evaluate('pending()'),0),'success cancels its timeout');
                    await expect(p,'main',false,true,false,1,true);
                    await p.evaluate('advance(1)');await flush(p);
                    await expect(p,'main',false,true,false,1,true);
                    await p.evaluate("answer=true;document.querySelector('.oc-global-menu-toggle').click()");await flush(p);await expect(p,'main',false,true,false,2,false);
                    await p.evaluate('advance(4000)');await flush(p);await expect(p,'main',false,true,false,2,false);
                } else {
                    if(mode==='failure') await p.evaluate('releases[0].ok(false)');
                    else if(mode==='reject') await p.evaluate("releases[0].no(new Error('fixture'))");
                    else await p.evaluate('advance(1)');
                    await flush(p);
                    await expect(p,'side',true,false,true,1); // at timeout or earlier failure, visible fallback restored
                    const inFallback = 'document.activeElement.closest("#oc-global-nav,.oc-rail-global")!==null';
                    assert.equal(await p.evaluate(inFallback),true,'focus goes to fallback');
                    if(mode==='late') {
                        // 2001 ms: Shared draws its menu, then answers. The fallback is already open, so that late menu closes
                        // again and focus stays in the fallback.
                        await p.evaluate('releases[0].ok(true)');await flush(p);
                        assert.equal(await p.evaluate('sharedOpens'),1,'the fixture drew the late menu');
                        await expect(p,'side',true,false,true,1,false);
                        assert.equal(await p.evaluate(inFallback),true,'focus stays in fallback after the late menu');
                    }
                    if(mode==='timeout') { await p.evaluate('advance(60000)');await flush(p);await expect(p,'side',true,false,true,1,false);assert.equal(await p.evaluate('sharedOpens'),0); }
                    await p.evaluate('document.querySelector(".oc-global-nav-head a").click()');
                    await expect(p,'main',true,false,true,1);
                    assert.ok(await p.evaluate('document.activeElement===document.querySelector(".oc-global-nav-toggle")'));
                    await p.evaluate('document.querySelector(".oc-global-nav-toggle").click()');
                    await expect(p,'side',true,false,true,1); // real local control responds
                }
                assert.equal(await p.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
                console.log(width,theme,mode,'ok');
            } finally {await p.close();await c.dispose();}
        }
    } finally {await b.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
