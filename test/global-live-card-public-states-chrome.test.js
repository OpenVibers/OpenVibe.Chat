'use strict';
// Actual public card SSR and the browser's event renderer / visible-card refresh, inert data only.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),http=require('node:http');
const h=require('openvibe-shared/browser-harness'),root=path.join(__dirname,'..');
const {eventOf,rowHtml}=require('../server/web/event-cards');
if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('Chrome required');console.log('skipped');process.exit(0);}
const read=f=>fs.readFileSync(path.join(root,f),'utf8'),src=read('public/web/chat.js');
const section=(start,end)=>{const a=src.indexOf(start),b=src.indexOf(end,a+start.length);return a>=0&&b>a?src.slice(a,b):'';};
const render=section('  var EV_ICON =','  // A card picture');
const news=section('  function liveCardNews(', '  // ── A foreign line');
const g=section('  function globalItem(',"    var li = el('li', 'oc-msg');");
const poll=section('    var cardsReading = false;','    if (form && input)');
const m=(id,st)=>({id,message_type:'system',message:'Fixture',timestamp:'2027-01-02T00:00:00Z',metadata:{kind:'live_link',name:'Example '+id,url:'https://openvibe.live/@example',title:'A made-up stream'},live_card:st});
const st=(live,checked_at,url=null,settled=false)=>({live,checked_at,url,settled,public_state:true});
const rows=[m(1,st(true,100)),m(2,st(false,200)),m(3,st(false,200,'https://openvibe.video/v/7',true))];
const html=`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>${read('public/web/chat.css')}\nbody{margin:8px;--oc-panel:#eee;--oc-line:#bbb;--oc-text:#222;--oc-accent:#635bce;--oc-muted:#555}ol{padding:0;list-style:none}</style><ol id="oc-feed">${rows.map(r=>rowHtml(eventOf(r),r.id,{iso:r.timestamp,text:'00:00'})).join('')}</ol><script>
const feed=document.getElementById('oc-feed'),latest=3;
function el(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e;}
function clock(){return el('time','','00:00')}function offerActions(){}
${render}${news}${g}return null;}
let requests=0,pending=null,tick=()=>{};window.setInterval=fn=>{tick=fn;return 1};
window.fetch=()=>{requests++;return new Promise(ok=>pending=ok)};
${poll}
window.tick=()=>tick();window.requestCount=()=>requests;window.release=(d)=>{const p=pending;pending=null;p(d===null?{ok:false}:{ok:true,json:async()=>({live_cards:d})});};
window.news=m=>liveCardNews(m);window.card=id=>{const r=feed.querySelector('[data-id="'+id+'"]'),a=r.querySelector('.oc-ev');return {name:r.querySelector('.oc-ev-title').textContent,state:r.querySelector('.oc-ev-kick').textContent,first:r.querySelector('.oc-ev-body').firstElementChild.className,go:r.querySelector('.oc-ev-go')?.textContent||'',href:a.getAttribute('href'),refresh:r.hasAttribute('data-live-card-refresh'),width:a.getBoundingClientRect().width,height:a.getBoundingClientRect().height};};
</script>`;
const server=http.createServer((req,res)=>{res.setHeader('Content-Type','text/html; charset=utf-8');res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'");res.end(html)});
(async()=>{
 await new Promise(ok=>server.listen(0,'127.0.0.1',ok));const browser=await h.launch({args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 try{for(const width of [390,1280])for(const theme of ['dark','light']){
  const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height:844,block:['https://*']});
  try{
   await p.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});await p.goto('http://127.0.0.1:'+server.address().port+'/');
   const check=async(id,state,go)=>{const c=await p.evaluate('card('+id+')');assert.deepEqual([c.name,c.state,c.go,c.first],['Example '+id,state,go,'oc-ev-title']);assert.ok(c.width>=44&&c.height>=44);return c;};
   await check(1,'is live','Watch');await check(2,'stream ended','');assert.equal((await check(3,'stream ended','Replay')).href,'https://openvibe.video/v/7');
   // Activate the actual card link with native input, intercepting navigation locally.
   const hit=await p.evaluate(`(()=>{const a=feed.querySelector('[data-id="1"] .oc-ev');a.scrollIntoView({block:'center'});window.activated=0;a.addEventListener('click',e=>{e.preventDefault();activated++;});const r=a.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,hit:a.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))};})()`);
   assert.equal(hit.hit,true);
   if(width===390){await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:hit.x,y:hit.y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});}
   else{await p.evaluate(`feed.querySelector('[data-id="1"] .oc-ev').focus()`);await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,text:'\r'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});}
   assert.equal(await p.evaluate('activated'),1);
   await p.evaluate('tick();tick()');assert.equal(await p.evaluate('requestCount()'),1);await p.evaluate('release(null)');await h.eventually(async()=>assert.equal(await p.evaluate('cardsReading'),false));await check(1,'is live','Watch');
   await p.evaluate('tick()');assert.equal(await p.evaluate('requestCount()'),2);await p.evaluate('release([])');await h.eventually(async()=>assert.equal(await p.evaluate('cardsReading'),false));await check(1,'is live','Watch');
   await p.evaluate('tick()');await p.evaluate('release('+JSON.stringify([m(1,st(false,300,null,true)),m(2,st(false,301,'https://openvibe.video/v/8',true))])+')');await h.eventually(async()=>{await check(1,'stream ended','');assert.equal((await check(2,'stream ended','Replay')).href,'https://openvibe.video/v/8');});
   await p.evaluate('news('+JSON.stringify(m(1,st(true,150)))+');news('+JSON.stringify(m(1,{live:true,checked_at:400}))+')');await check(1,'stream ended','');
   await p.evaluate('tick();tick()');assert.equal(await p.evaluate('requestCount()'),3,'no refreshable cards, no periodic read');
   assert.equal(await p.evaluate('document.documentElement.scrollWidth<=innerWidth'),true);assert.deepEqual(p.state.errors,[]);
  }finally{await p.close();await ctx.dispose();}
 }}finally{await browser.close();await new Promise(ok=>server.close(ok));}
 console.log('global live card public states: four viewport/theme SSR, refresh, stale and unknown cases');
})().catch(e=>{console.error(e);server.close();process.exitCode=1});
