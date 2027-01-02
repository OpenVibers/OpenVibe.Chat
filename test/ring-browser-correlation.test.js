'use strict';
// The browser's local card identity and opaque response metadata, without any socket,
// real session, network request, navigation or call. The test uses only invented labels.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = process.env.OV_RING_BASE ? require('node:child_process').execFileSync('git', ['show', process.env.OV_RING_BASE + ':public/web/ring.js'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }) : fs.readFileSync(path.join(__dirname, '../public/web/ring.js'), 'utf8');
function section(start, end) {
    const a=source.indexOf('  function '+start+'('), b=source.indexOf(end,a);
    assert.ok(a>=0 && b>a, start+' is present');
    return source.slice(a,b);
}
const inviteA={fromUserId:1,channelId:'fixture-channel',channelName:'Fixture',ringId:'ring-fixture-a'};
const inviteB={...inviteA,ringId:'ring-fixture-b'};
(async()=>{
    // Read only the serialization statement from the real function, never its request.
    const encoded=section('respond','  function dismiss(').match(/body: JSON\.stringify\((\{[^\n]*\})\),/);
    assert.ok(encoded);
    const metadata=(msg,status)=>vm.runInNewContext('JSON.stringify('+encoded[1]+')',{msg,status,JSON,Number,String});
    for(const status of ['accepted','declined','busy','no-answer']) {
        assert.equal(JSON.parse(metadata(inviteA,status)).ring_id,inviteA.ringId);
        assert.equal(JSON.parse(metadata(inviteB,status)).ring_id,inviteB.ringId);
    }
    assert.equal(JSON.parse(metadata({...inviteA,ringId:undefined},'declined')).ring_id,undefined,'legacy invite omits a missing identifier');
    // Inert tiny DOM; callbacks alter only local fake cards. The async response is an invented promise.
    const nodes=[], timers=[], responses=[];
    function node(tag,cls,text) {
        return {tag,cls,text,children:[],events:{},removed:false,appendChild(n){this.children.push(n);},setAttribute(){},
            addEventListener(k,f){this.events[k]=f;},remove(){this.removed=true;},focus(){}};
    }
    const doc={title:'Fixture',createElement:tag=>node(tag),createTextNode:text=>node('text',null,text),body:{appendChild(n){nodes.push(n);}},querySelector:()=>null};
    const ctx={document:doc,page:{view:'inert'},ring:null,RING_MS:30000,location:{href:''},encodeURIComponent,Number,String,
        setTimeout(fn,ms){const t={fn,ms,cleared:false};timers.push(t);return t;},clearTimeout(t){if(t)t.cleared=true;},
        respond(msg,status){let resolve;const promise=new Promise(r=>{resolve=r;});responses.push({msg,status,resolve});return promise;}};
    vm.createContext(ctx);
    vm.runInContext(section('el','  function respond(')+section('dismiss','  var delay ='),ctx);
    const show=msg=>ctx.show(msg), card=()=>nodes.filter(n=>!n.removed).at(-1), button=(n,i)=>n.children[1].children[i];
    show(inviteA);const a=card(), firstTimer=timers[0];
    show({...inviteA});assert.equal(card(),a,'same identity does not replace card');assert.equal(timers.length,1,'same identity does not restart timer');
    button(a,0).events.click();assert.equal(responses[0].msg.ringId,inviteA.ringId);
    show(inviteB);const b=card();assert.notEqual(b,a);assert.equal(a.removed,true);assert.equal(firstTimer.cleared,true);
    // Only an inert old UI promise/timer completes; no artificial HTTP request or call service.
    responses[0].resolve(false);await Promise.resolve();await Promise.resolve();
    assert.equal(card(),b,'old local completion does not dismiss replacement card');
    firstTimer.fn();assert.equal(card(),b,'old local timer leaves replacement card alone');
    button(a,1).events.click();assert.equal(card(),b,'detached button does not dismiss replacement');
    button(b,1).events.click();assert.equal(b.removed,true);assert.equal(responses.at(-1).msg.ringId,inviteB.ringId);
    assert.equal(ctx.location.href,'','no navigation in fixture');
    console.log('ring browser correlation: opaque metadata and local card replacement/replay passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
