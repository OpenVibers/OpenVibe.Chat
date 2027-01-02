'use strict';
// Real local Chromium + released Shared row actions + Chat's SSR and browser scripts. No live chat send.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const http=require('node:http');
const { execFileSync }=require('node:child_process');
const h=require('openvibe-shared/browser-harness');
if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){console.log('event-replies-chrome: skipped (no Chrome)');process.exit(0);}
const root=path.join(__dirname,'..'),shared=path.dirname(require.resolve('openvibe-shared/package.json'));
const baseRef=process.env.OV_EVENT_REPLY_BASE;
const read=f=>baseRef?execFileSync('git',['show',baseRef+':'+f],{cwd:root,encoding:'utf8',maxBuffer:8*1024*1024}):fs.readFileSync(path.join(root,f),'utf8');
const {globalMessage}=require('../server/web/pages');
const wireBytes=fs.readFileSync(path.join(__dirname,'fixtures/reply-ref-wire.json'));
assert.equal(require('node:crypto').createHash('sha256').update(wireBytes).digest('hex'),'855345ef77f51f2079ecf0cd2cfa2e95e76cf74755d0c5831005cc398cbd62da','same shared wire fixture bytes as Live');
const wire=JSON.parse(wireBytes);
const common={timestamp:'2026-12-26T22:00:00Z',username:'Fixture author',display_name:'Fixture author',role:'user',user_id:2};
const events=[
 {id:Number(wire.event.id.split(':')[1]),message_type:'system',message:'Two fictional updates',metadata:{kind:'deploy',commits:[{subject:'One change'},{subject:'Two changes'}]}},
 {id:12,message_type:'system',message:'Fixture saved a broadcast',metadata:{kind:'vod_link',title:'A fictional recording <literal>',url:'https://openvibe.video/v/12',name:'Fixture'}},
 {id:wire.legacy.reply_to_id,message_type:'chat',message:'An ordinary fictional message'},
 {id:14,message_type:'chat',message:'A previously recorded reply',reply_to:wire.reply_to},
];
const rows=events.map(m=>globalMessage({...common,...m})).join('');
const html=mode=>`<!doctype html><html data-ov-motion="off"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:"><link rel="stylesheet" href="/chat.css"><link rel="stylesheet" href="/messages.css">${mode==='room'?'<link rel="stylesheet" id="ov-linkcard-css" href="/ov-linkcard.css">':''}<style>body{margin:0;padding:16px;background:var(--oc-bg,#0d1320);color:var(--oc-text,#e8edf4);font:16px system-ui}#oc-feed{margin:10px 0;padding:10px;max-height:65vh;overflow:auto;list-style:none}.oc-msg{min-height:52px;position:relative}#oc-compose{display:flex;gap:4px}#oc-input{flex:1;min-width:0;min-height:44px}.oc-event-replies summary{cursor:pointer}</style></head>
<body><main><ol id="oc-feed" class="oc-feed"><li id="oc-history-state" hidden></li>${mode==='room'?'<li class="oc-msg" data-id="21" data-user="2"><span class="oc-name">Fixture author</span> <span class="oc-text">A room message</span></li><li class="oc-msg" data-id="22" data-user="2" data-card-ref="1" data-event-ref="room:22" data-event-title="Fictional card" data-event-url="https://openvibe.video/v/22"><span class="oc-name">Fixture author</span><span class="oc-text">Link</span><div class="oc-card"><a class="oc-card-title" href="https://openvibe.video/v/22">Fictional card</a></div></li>':rows}</ol><form id="oc-compose"><textarea id="oc-input" aria-label="Message"></textarea><button type="submit">Send</button></form></main>
<script>window.__OV_PAGE={chat:{view:${JSON.stringify(mode)},me:1,room:'fixture',channel:${mode==='channel'?JSON.stringify('fixture'): 'null'},channelUserId:2,token:'fixture-only'}};window.sent=[];window.opened=[];window.open=(u)=>{opened.push(u);return null;};class LocalSocket{constructor(){window.sock=this;this.readyState=1;setTimeout(()=>this.onopen&&this.onopen(),0);}send(s){const m=JSON.parse(s);window.sent.push(m);if(m.type==='join')queueMicrotask(()=>this.onmessage({data:JSON.stringify({type:'auth',...${JSON.stringify(wire.capable)},join_id:m.join_id,channel_user_id:2,user_id:1,authenticated:true,stream_id:null})}));if(m.type==='join_room')queueMicrotask(()=>this.onmessage({data:'{"type":"room_joined","room":"fixture","answers_by_ref":true,"reply_ref_supported":true}'}));}}LocalSocket.prototype.close=function(){this.readyState=3;this.onclose?.()};window.WebSocket=LocalSocket;window.historyRows=${mode==='channel'?JSON.stringify(events.map(x=>({...common,...x,channel_user_id:2}))):'[]'};window.fetch=async()=>({ok:true,json:async()=>({messages:window.historyRows,latest_id:0,more:false,complete:true})});window.receive=(m)=>sock.onmessage({data:JSON.stringify(m)});</script><script src="/messages.js"></script>${mode==='room'?'<script src="/ov-linkcard.js"></script>':''}<script src="/chat-history.js"></script><script src="/${mode==='channel'?'channel-embed.js':'chat.js'}"></script></body></html>`;
const files={'/chat.css':read('public/web/chat.css'),'/chat.js':read('public/web/chat.js'),'/chat-history.js':read('public/web/chat-history.js'),'/channel-embed.js':read('public/web/channel-embed.js'),'/messages.css':fs.readFileSync(path.join(shared,'messages.css')),'/messages.js':fs.readFileSync(path.join(shared,'messages.js')),'/ov-linkcard.js':fs.readFileSync(path.join(shared,'ov-linkcard.js')),'/ov-linkcard.css':fs.readFileSync(path.join(shared,'ov-linkcard.css'))};
const server=http.createServer((req,res)=>{const url=new URL(req.url,'http://localhost');if(files[url.pathname]){res.writeHead(200,{'content-type':url.pathname.endsWith('.css')?'text/css':'application/javascript'});return res.end(files[url.pathname]);}res.writeHead(200,{'content-type':'text/html'});res.end(html(url.searchParams.get('mode')||'global'));});
const pos=async(p,s)=>p.evaluate(`(()=>{const e=document.querySelector(${JSON.stringify(s)});if(!e)return null;const r=e.getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2,w:r.width,h:r.height};})()`);
const settle=ms=>new Promise(r=>setTimeout(r,ms));
(async()=>{
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ov-event-replies-'));
 const browser=await h.launch({tmpDir:tmp,args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
 const base='http://127.0.0.1:'+server.address().port;
 try{
  for(const [width,theme] of [[390,'dark'],[1280,'dark'],[390,'light'],[1280,'light']]){
   const p=await h.openPage(browser,await browser.newContext(),{width,height:860});try{
    await p.goto(base+'/',{maxMs:6000});if(theme==='light')await p.evaluate("document.documentElement.style.cssText='--bg-primary:#f8fafc;--bg-secondary:#ffffff;--bg-tertiary:#e2e8f0;--text-primary:#172033;--text-secondary:#435268;--accent:#2454ab;--border-color:#64748b;--bg-card:#fff;--text:#172033'");
    // Actual row is focused/hovered through its existing shared action group.
    assert.ok(await p.evaluate("!!document.querySelector('[data-id=\"11\"] .ovm-act-reply')"),width+' current Global announcement has Reply');
    await p.evaluate("document.querySelector('[data-id=\"11\"]').scrollIntoView({block:'center'})");await settle(80);var r=await pos(p,'[data-id="11"]');if(!(await p.evaluate("matchMedia('(hover:hover)').matches")))await p.evaluate("document.querySelector('[data-id=\"11\"]').focus()");await p.send('Input.dispatchMouseEvent',{type:'mouseMoved',x:r.x,y:r.y});await settle(60);
    var b=await pos(p,'[data-id="11"] .ovm-act-reply');assert.ok(b&&b.w>0&&b.h>0,'pointer reaches reply '+JSON.stringify({r,b,details:await p.evaluate("(()=>{const e=document.querySelector('[data-id=\"11\"]'); return {cls:e.className,hover:e.matches(':hover'),coarse:matchMedia('(pointer: coarse)').matches,display:getComputedStyle(e.querySelector('.ovm-actions')).display,viewport:innerHeight}})()")}));
    await p.send('Input.dispatchMouseEvent',{type:'mousePressed',button:'left',clickCount:1,x:b.x,y:b.y});await p.send('Input.dispatchMouseEvent',{type:'mouseReleased',button:'left',clickCount:1,x:b.x,y:b.y});
    assert.match(await p.evaluate("document.querySelector('#oc-replying').textContent"),/2 updates shipped/);
    await p.evaluate("document.querySelector('#oc-input').value="+JSON.stringify(wire.answer)+";document.querySelector('#oc-compose').requestSubmit()");
    const sent=await p.evaluate("window.sent.filter(m=>m.type==='chat').at(-1)");
    assert.equal(sent.message,wire.answer);assert.deepEqual(sent.reply_ref,wire.event);assert.equal(sent.reply_to_id,undefined);
    assert.ok(await p.evaluate("document.querySelector('#oc-replying').hidden"));
    // Keyboard on another event row (title is plain text); Escape closes the composer quote.
    await p.evaluate("document.querySelector('[data-id=\"12\"]').focus()");
    await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'r',code:'KeyR'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'r',code:'KeyR'});
    assert.match(await p.evaluate("document.querySelector('#oc-replying').textContent"),/A fictional recording <literal>/);
    await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape'});
    assert.ok(await p.evaluate("document.querySelector('#oc-replying').hidden"));
    await p.evaluate("document.querySelector('[data-id=\"13\"]').focus()");await p.send('Input.dispatchKeyEvent',{type:'keyDown',key:'r',code:'KeyR'});await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'r',code:'KeyR'});
    await p.evaluate("document.querySelector('#oc-input').value='A normal reply';document.querySelector('#oc-compose').requestSubmit()");
    assert.equal(await p.evaluate("window.sent.filter(m=>m.type==='chat').at(-1).reply_to_id"),wire.legacy.reply_to_id,'ordinary numeric reply unchanged');
    assert.equal(await p.evaluate("window.sent.filter(m=>m.type==='chat').at(-1).reply_ref"),undefined);
    const count=await p.evaluate("document.querySelector('[data-id=\"11\"] .oc-event-replies summary')?.textContent");assert.equal(count,'1 reply');
    await p.evaluate("document.querySelector('[data-id=\"11\"] .oc-event-replies summary').click()");
    assert.match(await p.evaluate("document.querySelector('[data-id=\"11\"] .oc-event-reply-list').textContent"),/previously recorded reply/);
    // The row is marked only where motion is on (a mark that cannot move is never shown, and never left behind).
    await p.evaluate("document.documentElement.setAttribute('data-ov-motion','full')");
    await p.evaluate("document.querySelector('[data-id=\"14\"] .oc-reply-to').click()");
    assert.ok(await p.evaluate("document.querySelector('[data-id=\"11\"]').classList.contains('oc-flash')"),'quote goes back to event');
    await p.evaluate("document.documentElement.setAttribute('data-ov-motion','off')");
    await p.evaluate("document.querySelector('[data-id=\"11\"]').remove();document.querySelector('[data-id=\"14\"] .oc-reply-to').click()");
    assert.deepEqual(await p.evaluate('window.opened'),[wire.reply_to.url],'unloaded quote opens only its approved address (mock)');
    // A missing (unloaded) source is not a deletion; only a confirmed delete withdraws the quote and its old link.
    await p.evaluate("window.receive({type:'delete-messages',ids:[11]});document.querySelector('[data-id=\"14\"] .oc-reply-to').click()");
    assert.match(await p.evaluate("document.querySelector('[data-id=\"14\"] .oc-reply-to').textContent"),/The original was removed/,'Global deletion removes drawn quote');
    assert.equal(await p.evaluate("document.querySelector('[data-id=\"14\"]').dataset.replyUrl||''"),'','Global old quote URL removed');
    assert.deepEqual(await p.evaluate('window.opened'),[wire.reply_to.url],'deleted quote cannot follow its old link');
    // Live arrival uses the same action path as SSR.
    await p.evaluate("window.receive({type:'chat',id:15,message_type:'system',message:'Fixture saved a new broadcast',metadata:{kind:'vod_link',title:'New fictional recording',url:'https://openvibe.video/v/15'},timestamp:'2026-12-26T22:00:00Z',is_global:true})");
    assert.ok(await p.evaluate("!!document.querySelector('[data-id=\"15\"] .ovm-act-reply')"),'live card has same Reply action');
    await p.evaluate("window.receive({type:'chat',id:19,message_type:'chat',is_global:true,message:'Another fictional reply',username:'Fixture author',timestamp:'2026-12-26T22:00:00Z',reply_to:{ref:{kind:'event',id:'chat:15'},title:'New fictional recording',url:'https://openvibe.video/v/15'}});window.receive({type:'live-card',message:{id:99},joined:[15]})");
    assert.match(await p.evaluate("document.querySelector('[data-id=\"19\"] .oc-reply-to').textContent"),/New fictional recording/,'folded recording still exists, so its quote is not withdrawn');
    await p.evaluate("window.receive({type:'chat',id:20,message_type:'chat',is_global:true,message:'A late fictional reply',username:'Fixture author',timestamp:'2026-12-26T22:00:00Z',reply_to:"+JSON.stringify(wire.reply_to)+"})");
    assert.match(await p.evaluate("document.querySelector('[data-id=\"20\"] .oc-reply-to').textContent"),/The original was removed/,'late reply does not resurrect a deleted quote');
    if(width===390){
      await p.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:2});await p.evaluate("document.querySelector('[data-id=\"12\"]').scrollIntoView({block:'center'})");await settle(120);
      var point=await pos(p,'[data-id="12"] .oc-ev-title');
      var x=Math.max(20,Math.min(point.x-40,width-100)),y=point.y;
      await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});await settle(550);
      assert.ok(await p.evaluate("document.querySelector('[data-id=\"12\"]').classList.contains('is-acting')"),'touch long press shows action menu');
      await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      var touch=await pos(p,'[data-id="12"] .ovm-act-reply');assert.ok(touch.w>=44&&touch.h>=44,'touch action 44 px');
      await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x,y}]});await p.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:x+75,y}]});await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
      assert.match(await p.evaluate("document.querySelector('#oc-replying').textContent"),/fictional recording/,'swipe starts reply');
    }
    assert.ok(await p.evaluate("document.documentElement.scrollWidth<=innerWidth+1"),'no sideways overflow');
   }finally{await p.close();}
  }
  const p=await h.openPage(browser,await browser.newContext(),{width:390,height:860});try{
    await p.goto(base+'/?mode=room',{maxMs:6000});
    assert.ok(await p.evaluate("!!document.querySelector('[data-id=\"21\"] .ovm-act-reply') && !!document.querySelector('[data-id=\"22\"] .oc-card-reply')"));
    await p.evaluate("document.querySelector('[data-id=\"22\"] .oc-card-reply').click();document.querySelector('#oc-input').value='A local mock room answer';document.querySelector('#oc-compose').requestSubmit()");
    assert.deepEqual(await p.evaluate("window.sent.filter(m=>m.type==='room_message').at(-1).reply_ref"),{kind:'event',id:'room:22',title:'Fictional card',url:'https://openvibe.video/v/22'});
    // An address preview that lands after its message (room_message_embeds carries the embeds only) is a card to answer,
    // drawn by Shared's card (.ovlc), its Reply button above the card's one-link cover.
    await p.evaluate("window.receive({type:'room_message',room:'fixture',message:{id:23,user_id:2,username:'fixture',display_name:'Fixture author',message:'Look at https://openvibe.video/v/23',created_at:'2026-12-26T22:00:00Z'}})");
    assert.equal(await p.evaluate("!!document.querySelector('[data-id=\"23\"]') && !document.querySelector('[data-id=\"23\"] .oc-card-reply')"),true,'no preview yet, no card reply');
    await p.evaluate("window.receive({type:'room_message_embeds',room:'fixture',id:23,embeds:[{kind:'video',title:'A late fictional preview',url:'https://openvibe.video/v/23'}]})");
    assert.deepEqual(await p.evaluate("(()=>{const b=document.querySelector('[data-id=\"23\"] .oc-card-reply');if(!b)return null;b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();return {shared:!!b.closest('.ovlc'),top:document.elementFromPoint(r.left+r.width/2,r.top+r.height/2)===b};})()"),{shared:true,top:true},'the late preview offers Reply to card');
    await p.evaluate("document.querySelector('[data-id=\"23\"] .oc-card-reply').click();document.querySelector('#oc-input').value='An answer to the late preview';document.querySelector('#oc-compose').requestSubmit()");
    assert.deepEqual(await p.evaluate("window.sent.filter(m=>m.type==='room_message').at(-1).reply_ref"),{kind:'event',id:'room:23',title:'A late fictional preview',url:'https://openvibe.video/v/23'});
    // A reply's words under the card follow the reply: an edit shows the new words, a delete takes them away.
    const quoted="{ref:{kind:'event',id:'room:22'},title:'Fictional card',url:'https://openvibe.video/v/22'}";
    const under="document.querySelector('[data-id=\"22\"] .oc-event-replies')?.textContent||''";
    await p.evaluate("window.receive({type:'room_message',room:'fixture',message:{id:24,user_id:2,username:'fixture',display_name:'Fixture author',message:'First fictional wording',created_at:'2026-12-26T22:00:00Z',reply_to:"+quoted+"}})");
    assert.match(await p.evaluate(under),/1 reply.*First fictional wording/,'the reply counts and reads under its card');
    await p.evaluate("window.receive({type:'room_message_edited',room:'fixture',message:{id:24,user_id:2,username:'fixture',display_name:'Fixture author',message:'Second fictional wording',edited_at:'2026-12-26T22:01:00Z',reply_to:"+quoted+"}})");
    const edited=await p.evaluate(under);
    assert.match(edited,/Second fictional wording/,'an edited reply reads anew under its card');assert.doesNotMatch(edited,/First fictional wording/,'not its old words');
    await p.evaluate("window.receive({type:'room_message_deleted',room:'fixture',id:24})");
    assert.equal(await p.evaluate("document.querySelector('[data-id=\"22\"] .oc-event-replies')"),null,'a deleted reply leaves its card');
    assert.equal(await p.evaluate("document.body.textContent.includes('Second fictional wording')"),false,'its words are nowhere on the page');
    await p.evaluate("window.receive({type:'room_message',room:'fixture',message:{id:25,user_id:2,username:'Fixture author',message:'The reply remains',created_at:'2026-12-26T22:00:00Z',reply_to:"+quoted+"}});window.receive({type:'room_message_deleted',room:'fixture',id:22})");
    assert.match(await p.evaluate("document.querySelector('[data-id=\"25\"] .oc-reply-to').textContent"),/The original was removed/,'room deletion removes the source quote');
    assert.equal(await p.evaluate("document.querySelector('[data-id=\"25\"]').dataset.replyUrl||''"),'','room old quote URL removed');
    assert.match(await p.evaluate("document.querySelector('[data-id=\"25\"] .oc-text').textContent"),/The reply remains/);
  }finally{await p.close();}
  const channel=await h.openPage(browser,await browser.newContext(),{width:390,height:860});try {
   await channel.goto(base+'/?mode=channel',{maxMs:6000});await settle(300);
   assert.ok(await channel.evaluate("!!document.querySelector('[data-id=\"11\"] .ovm-act-reply')"),'channel room has Reply');
   await channel.evaluate("document.querySelector('[data-id=\"11\"] .ovm-act-reply').click();document.querySelector('#oc-input').value='A channel fixture reply';document.querySelector('#oc-compose').requestSubmit()");
   const first=await channel.evaluate("window.sent.filter(m=>m.type==='chat').at(-1)");
   assert.deepEqual(first.reply_ref,wire.event);
   // A late receipt for the previous draft must not erase a new reply choice.
   await channel.evaluate("document.querySelector('[data-id=\"12\"] .ovm-act-reply').click();window.receive({type:'channel_send_result',send_id:"+JSON.stringify(first.send_id)+",status:'sent',id:91})");
   assert.match(await channel.evaluate("document.querySelector('#oc-replying').textContent"),/A fictional recording/);
   assert.equal(await channel.evaluate("document.querySelector('#oc-input').value"),'A channel fixture reply');
   await channel.evaluate("document.querySelector('#oc-compose').requestSubmit()");
   const second=await channel.evaluate("window.sent.filter(m=>m.type==='chat').at(-1)");
   assert.equal(second.reply_ref.id,'chat:12');assert.notEqual(first.send_id,second.send_id);
   await channel.evaluate("window.receive({type:'channel_send_result',send_id:"+JSON.stringify(second.send_id)+",status:'sent',id:92})");
   assert.equal(await channel.evaluate("document.querySelector('#oc-replying').hidden"),true);
   // An ordinary reply arriving live carries its parent as reply_to { id, message } (no reply_to_id): it shows its quote,
   // the loaded parent's words, or the frame's own when the parent is not on the screen.
   await channel.evaluate("window.receive({type:'chat',id:16,message_type:'chat',message:'A live fixture answer',username:'Fixture author',user_id:2,channel_user_id:2,timestamp:'2026-12-26T22:00:00Z',reply_to:{id:13,username:'Fixture author',user_id:2,message:'An ordinary fictional message'}})");
   assert.match(await channel.evaluate("document.querySelector('[data-id=\"16\"] .oc-reply-to')?.textContent||''"),/An ordinary fictional message/,'a live numeric reply shows its quote');
   await channel.evaluate("window.receive({type:'chat',id:17,message_type:'chat',message:'Another live fixture answer',username:'Fixture author',user_id:2,channel_user_id:2,timestamp:'2026-12-26T22:00:00Z',reply_to:{id:5,username:'Fixture author',user_id:2,message:'Older fictional words'}})");
   assert.match(await channel.evaluate("document.querySelector('[data-id=\"17\"] .oc-reply-to')?.textContent||''"),/Older fictional words/,'a parent not on the screen is quoted from the frame');
   await channel.evaluate("window.receive({type:'delete-messages',ids:[11,13]})");
   assert.match(await channel.evaluate("document.querySelector('[data-id=\"14\"] .oc-reply-to').textContent"),/The original was removed/,'an open embed withdraws the deleted event quote');
   assert.match(await channel.evaluate("document.querySelector('[data-id=\"16\"] .oc-reply-to').textContent"),/The original was removed/,'an open embed withdraws the deleted numeric quote');
   assert.match(await channel.evaluate("document.querySelector('[data-id=\"17\"] .oc-reply-to').textContent"),/Older fictional words/,'unrelated unloaded parent is unchanged');
   // A missed delete while disconnected: the reply body/edit time did not change; refresh its independently hydrated quote.
   await channel.evaluate("window.replyFixture={type:'chat',id:18,message_type:'chat',message:'A retained reply',username:'Fixture author',user_id:2,channel_user_id:2,timestamp:'2026-12-26T22:00:00Z',reply_to:{ref:{kind:'event',id:'chat:12'},title:'A fictional recording <literal>',url:'https://openvibe.video/v/12'}};window.receive(window.replyFixture);window.oldReplyRow=document.querySelector('[data-id=\"18\"]');window.historyRows=window.historyRows.filter(m=>![11,12,13].includes(m.id)).concat({...window.replyFixture,reply_to:{ref:{kind:'event',id:'chat:12'},title:'Removed item'}});window.sock.close()");
   await h.eventually(async()=>assert.equal(await channel.evaluate("!!document.querySelector('[data-id=\"12\"]')"),false),{timeout:8000});
   assert.equal(await channel.evaluate("window.oldReplyRow===document.querySelector('[data-id=\"18\"]')"),true,'same unedited reply node reused');
   assert.match(await channel.evaluate("document.querySelector('[data-id=\"18\"] .oc-reply-to').textContent"),/The original was removed/,'reused reply refreshes its quote after reconnect');
   assert.equal(await channel.evaluate("document.querySelector('[data-id=\"18\"]').dataset.replyUrl||''"),'','reconnect old URL removed');
   assert.match(await channel.evaluate("document.querySelector('[data-id=\"18\"] .oc-text').textContent"),/A retained reply/);
  }finally{await channel.close();}
  console.log('event-replies-chrome: local real Chromium 390/1280, light/dark fixture tokens, pointer/keyboard/touch, stored quote, ordinary row, room card, count unfolds');
 }finally{await browser.close();server.close();fs.rmSync(tmp,{recursive:true,force:true});}
})().then(()=>process.exit(0)).catch(e=>{console.error(e.stack||e);process.exit(1);});
