'use strict';
// A same-server text switch keeps the original strip DOM and the mock call state. No real calls, account or service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const b = require('openvibe-shared/browser-harness');
const shell = require('../server/web/shell');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const file = name => path.join(__dirname, '../public/web', name);
if (!b.findChrome()) { console.log('strip-call-text-navigation-chrome: skipped (no Chrome)'); process.exit(0); }
const css = ['chat.css','chat-shell.css'].map(name => fs.readFileSync(file(name),'utf8')).join('\n');
const channels = ['one','two','three'].map(slug => ({kind:'text',slug,name:slug,href:'/s/sample/'+slug}));
const hold = new Map(), refused = new Set();
const page = (slug, mode, pane) => {
    const values=m=>Object.entries(BUILTIN_THEMES.find(t=>t.mode===m).variables).map(([k,v])=>`${k}:${v}`).join(';');
    const tokens=values(mode);
    const paneTokens=pane?`@media(prefers-color-scheme:light){:root{${values('light')}}}`:'';
    const text=`<ol id="oc-feed" class="oc-feed oc-srv-feed"><li>Message in ${slug}</li></ol><form id="oc-compose" action="/s/sample/${slug}"><textarea id="oc-input" aria-label="Message ${slug}"></textarea></form>`;
    const meta=`<span hidden data-oc-text-pane="/s/sample/${slug}" data-oc-room-name="${slug}" data-oc-room-topic="Topic ${slug}" data-oc-room-title="#${slug} · Sample" data-oc-viewer="1"></span>`;
    const body = pane ? meta+shell.shell({main:text}) : shell.shell({
        side:shell.sideServer({server:{slug:'sample',name:'Sample'},can:{member:true},me:true,categories:[{name:'Text channels',channels:channels.map(c=>({...c,active:c.slug===slug}))}]}),
        main:shell.channelHeader({name:slug,kind:'text',topic:'Topic '+slug,members:true})+`<div id="oc-call-strip" class="oc-call-strip"><button id="mock-call">Joined</button></div><div class="oc-voice-bar">Voice</div>`+text,
    });
    return `<!doctype html><html data-ov-motion=off><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><style>:root{${tokens}}${paneTokens}${css}</style></head><body class="${pane?'oc-text-pane':''}"><main id=main class="oc-main oc-main--shell">${body}</main><script>window.__OV_PAGE={chat:{serverText:{slug:'sample',path:'/s/sample/${slug}'},me:1,view:'room'}};window.mockCall={joined:true};window.initialStrip=document.getElementById('oc-call-strip');window.retired=0;window.OVChatTextRoom={canLeave:()=>!document.getElementById('oc-input').value,retire:()=>{window.retired++;return true;}};</script>${pane?'':'<script src="/client.js"></script>'}</body></html>`;
};
(async()=>{
    const srv=http.createServer((req,res)=>{
        const u=new URL(req.url,'http://127.0.0.1');
        if(u.pathname==='/client.js') {res.setHeader('Content-Type','text/javascript');return res.end(fs.existsSync(file('server-text-pane.js'))?fs.readFileSync(file('server-text-pane.js')):'');}
        const slug=u.pathname.split('/').at(-1),mode=u.searchParams.get('mode')||'dark',pane=u.searchParams.get('text-pane')==='1';
        if(!channels.some(c=>c.slug===slug)){res.statusCode=404;return res.end('Not found');}
        const answer=()=>{res.setHeader('Content-Type','text/html;charset=utf-8');if(pane&&refused.has(slug)){res.statusCode=503;return res.end('<h1>Unavailable</h1>');}res.end(page(slug,mode,pane));};
        if(pane&&hold.has(slug)) hold.get(slug).push(answer);else answer();
    });
    await new Promise(r=>srv.listen(0,'127.0.0.1',r));
    const base=`http://127.0.0.1:${srv.address().port}`;
    const profile=fs.mkdtempSync(path.join(os.tmpdir(),'ov-text-pane-'));
    let browser;
    try {
        browser=await b.launch({tmpDir:profile,args:['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost']});
        for(const width of [390,1280]) for(const mode of ['dark','light']) {
            const c=await browser.newContext();
            const pg=await b.openPage(browser,c,{width,height:850,block:['https://*/*']});
            try {
                await pg.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:mode}]});
                await pg.goto(`${base}/s/sample/one?mode=${mode}`);
                // Phone sidebar normally opens with the existing shell; the fixture exposes it without any account activity.
                await pg.evaluate("document.querySelector('[data-oc-app]').setAttribute('data-oc-panel','side')");
                // An initial draft also has a visible refusal, even before any pane exists.
                await pg.evaluate(`document.getElementById('oc-input').value='initial draft';document.querySelector('a[href="/s/sample/two"]').click()`);
                assert.match(await pg.evaluate("document.querySelector('.oc-text-pane-status').textContent"),/Finish or clear/);
                assert.equal(await pg.evaluate('location.pathname'),'/s/sample/one');
                await pg.evaluate("document.getElementById('oc-input').value='';document.querySelector('[data-oc-app]').setAttribute('data-oc-panel','side')");
                const link=()=>pg.evaluate(`(()=>{const a=document.querySelector('a[href="/s/sample/two"]'),r=a.getBoundingClientRect();a.focus();return {x:r.x+r.width/2,y:r.y+r.height/2,w:r.width,h:r.height};})()`);
                const rect=await link(); assert.ok(rect.w>=44&&rect.h>=44,JSON.stringify(rect));
                if(width===390){await pg.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});await pg.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:rect.x,y:rect.y}]});await pg.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
                else {await pg.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});await pg.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});}
                await b.eventually(async()=>assert.equal(await pg.evaluate('location.pathname'),'/s/sample/two'));
                await b.eventually(async()=>assert.equal(await pg.evaluate(`!!document.querySelector('iframe.oc-text-pane-frame')?.contentDocument?.querySelector('#oc-feed')?.textContent.includes('Message in two')`),true));
                const state=await pg.evaluate(`(()=>{const f=document.querySelector('iframe.oc-text-pane-frame');const r=f.getBoundingClientRect();return {same:initialStrip===document.getElementById('oc-call-strip'),kept:mockCall.joined,retired,header:document.querySelector('.oc-chan-title-text').textContent,active:document.querySelector('.oc-chan[aria-current=page]').getAttribute('href'),form:f.contentDocument.querySelector('#oc-compose').getAttribute('action'),old:!!document.querySelector('#oc-feed'),overflow:document.documentElement.scrollWidth>innerWidth||f.contentDocument.documentElement.scrollWidth>f.contentWindow.innerWidth,frameFits:r.width>=44&&r.height>=44&&r.left>=0&&r.right<=innerWidth,strip:!!document.getElementById('oc-call-strip')};})()`);
                assert.deepEqual(state,{same:true,kept:true,retired:1,header:'two',active:'/s/sample/two',form:'/s/sample/two',old:false,overflow:false,frameFits:true,strip:true});
                await pg.evaluate('history.back()'); await b.eventually(async()=>assert.equal(await pg.evaluate(`document.querySelector('iframe.oc-text-pane-frame')?.contentDocument?.querySelector('#oc-feed')?.textContent.trim()`),'Message in one'));
                assert.equal(await pg.evaluate('initialStrip===document.getElementById("oc-call-strip") && mockCall.joined'),true);
                await pg.evaluate('history.forward()');await b.eventually(async()=>assert.equal(await pg.evaluate(`document.querySelector('iframe.oc-text-pane-frame')?.contentDocument?.querySelector('#oc-feed')?.textContent.trim()`),'Message in two'));
                // A draft in the current pane cannot disappear while a different channel is requested.
                const pick=slug=>pg.evaluate(`document.querySelector('[data-oc-app]').setAttribute('data-oc-panel','side');document.querySelector('a[href="/s/sample/${slug}"]').click()`);
                const contents=()=>pg.evaluate(`document.querySelector('iframe.oc-text-pane-frame:not([hidden])')?.contentDocument?.querySelector('#oc-feed')?.textContent.trim()`);
                await pg.evaluate(`document.querySelector('iframe.oc-text-pane-frame').contentDocument.querySelector('#oc-input').value='Draft'`);
                await pick('three');
                assert.equal(await pg.evaluate('location.pathname'),'/s/sample/two');
                assert.equal(await pg.evaluate(`document.querySelector('iframe.oc-text-pane-frame').contentDocument.querySelector('#oc-input').value`),'Draft');
                await pg.evaluate(`document.querySelector('iframe.oc-text-pane-frame').contentDocument.querySelector('#oc-input').value=''`);
                // A delayed previous choice cannot replace the newer one; a refused pane leaves the old one.
                hold.set('three',[]); await pick('three'); await b.eventually(async()=>assert.equal(hold.get('three').length,1));
                await pick('one'); await b.eventually(async()=>assert.equal(await contents(),'Message in one'));
                hold.get('three').forEach(answer=>answer());hold.delete('three');
                assert.equal(await pg.evaluate('location.pathname'),'/s/sample/one');
                refused.add('three'); await pick('three'); await b.eventually(async()=>assert.match(await pg.evaluate("document.querySelector('.oc-text-pane-status').textContent"),/Could not open/));refused.delete('three');
                assert.equal(await contents(),'Message in one'); assert.equal(await pg.evaluate('location.pathname'),'/s/sample/one');
                await pick('three'); await b.eventually(async()=>assert.equal(await contents(),'Message in three'));
                assert.equal(await pg.evaluate('initialStrip===document.getElementById("oc-call-strip") && mockCall.joined && retired===1'),true);
                console.log(`strip text navigation ${width} ${mode}: retained strip, current text/form, history, draft, stale and refused controls`);
            } finally {await browser.send('Target.disposeBrowserContext',{browserContextId:c.id});}
        }
        const idle=await browser.newContext(), pg=await b.openPage(browser,idle,{width:1280,height:850,block:['https://*/*']});
        try {
            await pg.goto(`${base}/s/sample/one`);
            await pg.evaluate(`window.originalDocument=true;document.getElementById('oc-call-strip').hidden=true;document.querySelector('a[href="/s/sample/two"]').click()`);
            await b.eventually(async()=>assert.equal(await pg.evaluate('location.pathname'),'/s/sample/two'));
            assert.equal(await pg.evaluate('!window.originalDocument && !document.querySelector("iframe.oc-text-pane-frame")'),true,'ordinary navigation without a strip call');
        } finally {await browser.send('Target.disposeBrowserContext',{browserContextId:idle.id});}
        console.log('strip text navigation: no-call ordinary page load remains');
    } finally { if(browser)await browser.close(); fs.rmSync(profile,{recursive:true,force:true}); await new Promise(r=>srv.close(r)); }
})().catch(e=>{console.error(e);process.exitCode=1;});
