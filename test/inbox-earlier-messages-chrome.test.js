'use strict';
// Actual widget/support browser scripts with invented message rows and an inert page reader.
// No real sign-in, account, socket, provider, upload, or external request.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const h=require('openvibe-shared/browser-harness'),root=path.join(__dirname,'..');
if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('Chrome required');console.log('skipped');process.exit(0);}
const read=p=>fs.readFileSync(path.join(root,p),'utf8'), pages=read('server/web/inbox-pages.js');
const earlier=pages.includes('data-inbox-earlier')?'<li class="em-earlier sp-earlier" hidden><button class="oc-button oc-button--quiet" type="button" data-inbox-earlier>Earlier messages</button></li>':'';
const asset=(file)=>fs.existsSync(path.join(root,'public/web',file))?`<script src="/${file}"></script>`:'';
const stub=`<script>
window.WebSocket=function(){this.readyState=0};window.posts=[];window.parent.postMessage=(m)=>posts.push(m);
const row=id=>({id,author:'agent',body:'Example '+id});let current='first',held=null,firstPage=true,fail=false,reads=[];
window.fetch=async u=>{
  if(String(u).includes('/visit'))return {ok:true,json:async()=>({token:'fixture-'+current,conversation:{id:current,status:'open'},messages:[row(3),row(4)],more:true,inbox:{ai:false}})};
  if(String(u).includes('before=')){reads.push(Number(String(u).split('before=')[1]));if(fail){fail=false;return {ok:false};}return new Promise(done=>held=()=>done({ok:true,json:async()=>({conversation:{id:current},messages:[row(1),row(2),row(2),row(4)],more:false})}));}
  return {ok:false};
};
window.reads=reads;window.release=()=>{const fn=held;held=null;fn();};window.waiting=()=>!!held;window.tryFail=()=>fail=true;
window.ids=()=>[...document.querySelectorAll('[data-id]')].map(e=>Number(e.dataset.id));
window.button=()=>document.querySelector('[data-inbox-earlier]');window.showButton=()=>{const b=button();if(!b)return false;b.scrollIntoView({block:'center'});return b.checkVisibility();};
</script>`;
const fixture=(view)=>`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${read('public/web/'+(view==='widget'?'embed.css':'chat.css'))}\n:root{--accent:#635bce;--oc-panel:#eee;--oc-line:#bbb;--oc-accent:#635bce;--oc-text:#111}body{margin:0}</style>${stub}${view==='widget'?`<div class="em" id="em" data-inbox="example"><span id="em-state"></span><ol class="em-thread" id="em-thread">${earlier}</ol><button id="em-person" hidden></button><form id="em-form"><textarea></textarea><button type="submit">Send</button></form></div>`:`<ol class="sp-thread" id="sp-thread">${earlier}<li data-id="3">Example 3</li><li data-id="4">Example 4</li></ol><script>window.__OV_PAGE={chat:{view:'support',conversation:'first',inbox:'example',more:true,latest:4}};</script>`}${asset('inbox-history.js')}${asset(view==='widget'?'embed.js':'support.js')}`;
const server=http.createServer((req,res)=>{res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; img-src data:; form-action 'none'");if(/\.js$/.test(req.url)){res.setHeader('Content-Type','application/javascript');return res.end(read('public/web/'+path.basename(req.url)));}res.setHeader('Content-Type','text/html; charset=utf-8');res.end(fixture(req.url.includes('widget')?'widget':'support'));});
(async()=>{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 try{for(const view of ['widget','support'])for(const width of [390,1280])for(const theme of ['dark','light']){
  const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height:844,block:['https://*']});
  try{
   await p.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});await p.goto('http://127.0.0.1:'+server.address().port+'/'+view);
   await h.eventually(async()=>assert.deepEqual(await p.evaluate('ids()'),[3,4]));
   assert.equal(await p.evaluate('showButton()'),true,view+' earlier control is visible');
   const notifications=await p.evaluate('posts.filter(m=>m.type==="message").length');
   const hit=await p.evaluate('(()=>{const b=button(),r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,h:r.height,w:r.width,hit:b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))}})()');assert.ok(hit.h>=44&&hit.w>=44&&hit.hit);
   await p.evaluate('tryFail();button().click()');await h.eventually(async()=>assert.match(await p.evaluate('button().textContent'),/Try earlier/));
   if(width===390){await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:hit.x,y:hit.y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
   else{await p.evaluate('button().focus()');await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});}
   await h.eventually(async()=>assert.equal(await p.evaluate('waiting()'),true));
   await p.evaluate('button().click();release()');await h.eventually(async()=>assert.deepEqual(await p.evaluate('ids()'),[1,2,3,4]));
   assert.deepEqual(await p.evaluate('reads'),[3,3],view+' one pending read, retry same cursor');
   assert.equal(await p.evaluate('posts.filter(m=>m.type==="message").length'),notifications,view+' older rows are not new notifications');
   assert.equal(await p.evaluate('button().checkVisibility()'),false,view+' exhausted history hides control');
   const stale=await p.evaluate(`(async()=>{const list=document.createElement('ol');list.innerHTML='<li><button data-inbox-earlier>Earlier messages</button></li><li data-id="3">Current</li>';document.body.append(list);let release,rendered=0;const pager=OvInboxHistory(list,()=>new Promise(ok=>release=ok),()=>{rendered++;},list);pager.reset(true);list.querySelector('button').click();pager.reset(false);release({messages:[{id:1}],more:true});await new Promise(ok=>setTimeout(ok,0));const got=[rendered,list.querySelector('button').parentElement.hidden];list.remove();return got;})()`);
   assert.deepEqual(stale,[0,true],view+' old page cannot populate a replaced local list');
   assert.equal(await p.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);
   assert.deepEqual(p.state.errors,[]);
  }finally{await p.close();await ctx.dispose();}
 }}finally{await browser.close();await new Promise(ok=>server.close(ok));}
 console.log('inbox earlier messages chrome: widget and support, 8 cases, native touch/keyboard, retry and no duplicate');
})().catch(e=>{console.error(e);server.close();process.exitCode=1;});
