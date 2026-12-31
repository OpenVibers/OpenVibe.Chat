'use strict';
// Only the rendered fallback person card: invented labels, no chat app/socket/account/service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES, deriveTokens } = require('openvibe-shared/builtin-themes');

const code = fs.readFileSync(path.join(__dirname, '../public/web/chat.js'), 'utf8');
const card = code.slice(code.indexOf("if (feed && ['global', 'room', 'dm'].includes(cfg.view)) (function () {"), code.indexOf('  hydrateFeed();'));
assert.ok(card.length > 500, 'actual person card click entry point exists');
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    console.log('person-card-particle-label-chrome: skipped (no Chrome)');
    if (process.env.OV_REQUIRE_BROWSER === '1') process.exit(1);
    process.exit(0);
}

const subject = 'usr_' + '0'.repeat(26); // invented fixed-shape label
// Shared items.js emits exactly these temporary aria-hidden particle spans. A star the person actually typed is text.
const particle = '<span class="ov-px-p" aria-hidden="true">✦</span>';
const author = (id, markup, avatar = '') => `<li class="oc-msg"><a id="${id}" class="oc-name" href="#fixture" data-subject="${subject}" data-handle="fixture"${avatar ? ' data-av="/no-picture"' : ''}>${markup}</a></li>`;
const page = (theme) => {
    const vars = BUILTIN_THEMES.find(t => t.id === theme).variables;
    const css = Object.entries({ ...vars, ...deriveTokens(vars) }).map(([k,v]) => k+':'+v).join(';');
    return `<!doctype html><html data-theme="${theme}" data-theme-mode="${theme==='paper'?'light':'dark'}" data-ov-motion="off"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self'; connect-src 'none'; form-action 'none'">
<link rel="stylesheet" href="/chat.css"><style>:root{${css};color-scheme:${theme==='paper'?'light':'dark'}}body{margin:0;padding:16px;background:var(--bg-primary);color:var(--text-primary);font:16px system-ui}#feed{margin:0;padding:0;list-style:none}#feed li{padding:12px;min-height:44px}#feed a{display:inline-block;padding:8px;color:inherit}</style>
</head><body><ol id="feed">
${author('decorated','<span class="oc-name-text">Fixture'+particle+particle+'</span>')}
${author('fallback',particle+'<span>Nested</span>'+particle)}
${author('actual-star','<span class="oc-name-text">✦True'+particle+'</span>')}
${author('empty','<span class="oc-name-text">'+particle+'</span>')}
${author('picture','<span class="oc-name-text">'+particle+'Avatar</span>',true)}
</ol>
<script>
const feed=document.getElementById('feed'),cfg={view:'room',me:null},form=null,input=null,LIVE='https://example.invalid',OV_SUBJECT=/^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
function el(tag, cls, label){const n=document.createElement(tag);if(cls)n.className=cls;if(label!=null)n.textContent=label;return n}
${card}
</script></body></html>`;
};
const server=http.createServer((req,res)=>{
    const u=new URL(req.url,'http://local');
    if(u.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html'});return res.end(page(u.searchParams.get('theme')||'paper'));}
    if(u.pathname==='/chat.css'){res.writeHead(200,{'Content-Type':'text/css'});return res.end(fs.readFileSync(path.join(__dirname,'../public/web/chat.css')));}
    res.writeHead(404);res.end();
});

(async()=>{
    await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
    const browser=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    try{
        for(const width of [390,1280])for(const theme of ['paper','vibe']){
            const context=await browser.newContext();
            try{
                const p=await h.openPage(browser,context,{width,height:844,block:['https://*']});
                await p.goto(`http://127.0.0.1:${server.address().port}/?theme=${theme}`,{maxMs:6000});
                const key=async(k,code,vk)=>{await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:k,code,windowsVirtualKeyCode:vk,...(k==='Enter'?{text:'\r',unmodifiedText:'\r'}:{})});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:k,code,windowsVirtualKeyCode:vk});};
                const cases=[['decorated','Fixture','F'],['fallback','Nested','N'],['actual-star','✦True','✦'],['empty','fixture','F'],['picture','Avatar','A']];
                for(const [id,label,initial] of cases){
                    const count=await p.evaluate(`document.getElementById('${id}').querySelectorAll('.ov-px-p').length`);
                    if(width===390&&id==='decorated'){
                        await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                        const pt=await p.evaluate(`(()=>{const r=document.getElementById('${id}').getBoundingClientRect();return{x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()`);
                        await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[pt]});
                        await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                    }else{
                        await p.evaluate(`document.getElementById('${id}').focus()`);
                        await key('Enter','Enter',13);
                    }
                    await h.eventually(async()=>assert.ok(await p.evaluate('!!document.querySelector(".oc-pcard")')));
                    assert.equal(await p.evaluate('document.querySelector(".oc-pcard").getAttribute("aria-label")'),label,`${width} ${theme} ${id}: no particle in spoken label`);
                    await h.eventually(async()=>assert.equal(await p.evaluate('document.querySelector(".oc-pcard-av").textContent'),initial,`${id}: initial is the visible name or handle`));
                    assert.equal(await p.evaluate(`document.getElementById('${id}').querySelectorAll('.ov-px-p').length`),count,'original particles remain untouched');
                    const g=await p.evaluate(`(()=>{const c=document.querySelector('.oc-pcard'),r=c.getBoundingClientRect(),a=c.querySelector('.oc-pcard-act').getBoundingClientRect();return{inBounds:r.left>=-1&&r.right<=innerWidth+1&&r.top>=-1&&r.bottom<=innerHeight+1,hit:a.height,wide:document.documentElement.scrollWidth>innerWidth}})()`);
                    assert.ok(g.inBounds&&g.hit>=44&&!g.wide,JSON.stringify(g));
                    await key('Escape','Escape',27);
                    assert.equal(await p.evaluate('!!document.querySelector(".oc-pcard")'),false);
                }
                console.log(`person-card particle labels: ${width} ${theme}, five cases passed`);
            }finally{await context.dispose();}
        }
    }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);server.close();process.exitCode=1;});
