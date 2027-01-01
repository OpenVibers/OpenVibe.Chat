'use strict';
// Actual channel renderer with only invented, already-available text-room data. No app boot or service calls.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const shell = require('../server/web/shell');
const file = path.join(__dirname, '../server/web/server-pages.js');
const server={id:1,slug:'sample',name:'Sample',visibility:'public',member_count:1};
const me={id:1,username:'sample',display_name:'Sample'};
const channels=[{kind:'text',slug:'one',name:'One',room:'sample-one'},{kind:'text',slug:'two',name:'Two',room:'sample-two'},{kind:'voice',slug:'talk',name:'Talk',room:'sample-talk'}];
const config={web:{baseUrl:'https://openvibe.chat'},calls:{enabled:true},media:{serverOpens:false},emotes:{serverEmojiEnabled:false},slashCommands:{enabled:false}};
const allow={read:true,role:'member',member:true,post:true,join:true,talk:true};
const rooms={bySlug:async slug=>({slug,id:slug.endsWith('one')?1:2,channel_slug:slug.slice(7),name:slug.slice(7),kind:slug.endsWith('talk')?'call':'chat',visibility:'public',topic:'Sample topic'}),access:async()=>allow,historyPage:async room=>({messages:[{id:1,message:`Message in ${room.name}`}],more:false}),markRead:async()=>{},insightOn:()=>false};
const servers={bySlug:async()=>server,access:async()=>allow,channels:async()=>channels,list:async()=>({mine:[]}),members:async()=>[],OFFICIAL_SLUG:'official'};
const multer=()=>({single:()=>()=>{}});multer.memoryStorage=()=>({});
const fake={ './layout':{esc:v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}, './names':{nameAttr:()=>''}, './ui':require('../server/web/ui'), './icons':require('../server/web/icons'), 'openvibe-shared/kit':require('openvibe-shared/kit'), '../rooms/rooms':rooms, './shell':shell, './insight-block':{insightBlock:()=>'',insightTicker:()=>''}, '../rooms/servers':servers, '../live-context':{}, 'multer':multer, '../rooms/audience':{noteOpen:async()=>{}}, './server-views':{bindOwnershipSoon:()=>{}}, '../chat/dm':{getTotalUnread:async()=>0}, '../presence':{attachTo:async()=>{}}, '../config':config, '../rooms/routes':{callOf:()=>null}, '../rooms/ai-members':{enabled:()=>false}, '../rooms/pictures':{enabled:()=>false,publicUrl:()=>''}, '../chat/room-insight':{room:async()=>null} };
const mod={exports:{}};
vm.runInThisContext(`(function(require,module,exports){${fs.readFileSync(file,'utf8')}\n})`,{filename:file})(name=>{if(Object.hasOwn(fake,name))return fake[name];throw Error(`Unexpected dependency: ${name}`);},mod,mod.exports);
const gets=new Map(); let answer;
mod.exports.mountServerPages({get:(p,fn)=>gets.set(p,fn),post:()=>{}},{
    page:async(_req,_res,status,o)=>{answer={status,...o};},viewerOf:async()=>({kind:'user',user:me}),config,
    notice:(_kind,t)=>`<p>${t}</p>`,roomMessage:m=>`<li>${m.message}</li>`,callPanel:()=>'<span>Separate voice page</span>',
});
async function draw(slug,pane){await gets.get('/s/:slug/:channel')({params:{slug:'sample',channel:slug},path:`/s/sample/${slug}`,query:pane?{'text-pane':'1'}:{},get:()=>''},{});return answer;}
(async()=>{
    const normal=await draw('one',false), next=await draw('two',true), voice=await draw('talk',false);
    assert.equal(normal.status,200);assert.match(normal.body,/Message in one/);assert.match(normal.body,/id="oc-call-strip"/);
    assert.deepEqual(normal.page.serverText,{slug:'sample',path:'/s/sample/one'});assert.ok(normal.scripts.includes('server-text-pane.js'));
    assert.deepEqual([next.status,next.textPane,next.callScript,next.ringScript,next.page.room,next.page.textPane],[200,true,false,false,'sample-two',true]);
    assert.match(next.body,/data-oc-text-pane="\/s\/sample\/two"/);assert.match(next.body,/Message in two/);assert.doesNotMatch(next.body,/Message in one|id="oc-call-strip"|data-oc-voice-join/);
    assert.match(next.body,/action="\/s\/sample\/two\?text-pane=1"/);
    assert.equal(voice.page.serverText,undefined);assert.ok(!voice.scripts.includes('server-text-pane.js'));assert.equal(voice.callScript,true);
    // Read the actual text-room controller with a fake local receipt object, never a real chat socket.
    const client=fs.readFileSync(path.join(__dirname,'../public/web/chat.js'),'utf8');
    const start=client.indexOf('  function startRoom() {'),stop=client.indexOf('  // ── The inbox:',start);
    assert.ok(start>=0&&stop>start);
    const timers=[],sockets=[],input={value:'unsent draft'};let paused=0,historyRead;
    const fakeWindow={OvChatHistory:{attach:(_feed,_state,read)=>{historyRead=read;}}};
    const live={hidden:false}, feed={addEventListener:()=>{}};
    const sandbox={window:fakeWindow,cfg:{room:'sample-one',serverText:{slug:'sample'}},location:{protocol:'https:',host:'example.invalid'},input,form:null,replying:null,feed,
        document:{getElementById:id=>id==='oc-live'?live:null,querySelector:()=>null,querySelectorAll:()=>[]}, pickedFiles:()=>[],clearThinking:()=>{},pauseViewOpens:()=>{paused++;},
        setTimeout:fn=>{timers.push({fn,cleared:false});return timers.length;},clearTimeout:id=>{if(id)timers[id-1].cleared=true;},
        WebSocket:class{constructor(){this.closed=false;sockets.push(this);}close(){this.closed=true;}},latest:0};
    vm.runInNewContext(client.slice(start,stop)+'\nstartRoom();',sandbox);
    assert.equal(sockets.length,1);assert.equal(fakeWindow.OVChatTextRoom.retire(),false);assert.equal(sockets[0].closed,false);
    input.value='';const lateClose=sockets[0].onclose,lateMessage=sockets[0].onmessage;lateClose();
    assert.equal(timers.length,1);assert.equal(fakeWindow.OVChatTextRoom.retire(),true);
    assert.deepEqual([sockets[0].closed,timers[0].cleared,live.hidden,paused],[true,true,true,2]);
    timers[0].fn();lateClose();lateMessage({data:'{}'});
    assert.deepEqual([sockets.length,timers.length,await historyRead(1)],[1,1,null],'retired text room cannot reconnect, accept a late callback or read old pages');
    console.log('strip-call-text-render: actual server renderer and text-client retirement, correct current form, no duplicate strip; voice page unchanged');
})().catch(e=>{console.error(e);process.exitCode=1;});
