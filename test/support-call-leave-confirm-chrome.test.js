'use strict';
// The actual support-call client, with no media devices, only an in-memory socket stub, a peer-connection stub whose
// negotiation always fails, and an inert loading promise. Only the native document-navigation dialog is exercised.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const source = fs.readFileSync(path.join(__dirname, '../public/web/support-call.js'));
const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font:16px system-ui;margin:16px;color-scheme:light dark}button,a{display:inline-flex;align-items:center;min-height:44px;min-width:44px;margin:8px;padding:0 8px}</style></head>
<body><button id="start">Join fixture</button><button id="leave">Leave fixture</button><a id="next" href="/other">Next</a><a id="same" href="#here">Same page</a><span id="here"></span>
<script>Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:undefined});
window.socketAttempts=0; window.WebSocket=function(){socketAttempts++;window.fixtureSocket=this;this.readyState=1;this.sent=[];this.send=function(x){this.sent.push(x)};this.close=function(){this.closed=true;this.readyState=3;};};
window.RTCPeerConnection=function(){const no=()=>Promise.reject(Error('no media in this fixture'));this.addTrack=this.addTransceiver=()=>({});this.close=()=>{};this.createOffer=this.createAnswer=this.setLocalDescription=this.setRemoteDescription=no;};
window.fetch=()=>new Promise(r=>window.finishFixture=r);
window.stateText='idle';</script><script src="/support-call.js"></script><script>
document.querySelector('#start').onclick=()=>{window.fixtureCall=OVSupportCall.join({channel:'fixture',onState:s=>window.stateText=s})};
document.querySelector('#leave').onclick=()=>{if(window.fixtureCall)fixtureCall.leave()};
window.checkGuard=()=>!window.dispatchEvent(new Event('beforeunload',{cancelable:true}));
</script></body></html>`;
const server = http.createServer((req,res)=>{
    if(req.url==='/support-call.js'){res.setHeader('Content-Type','text/javascript');return res.end(source);}
    res.setHeader('Content-Type','text/html');
    return res.end(req.url==='/other'?'<!doctype html><p id="arrived">Other fixture page</p>':html);
});
(async()=>{
    if(process.env.OV_SKIP_BROWSER==='1'||!h.findChrome()){
        if(process.env.OV_REQUIRE_BROWSER==='1')throw Error('required Chrome missing');
        console.log('support call leave confirm: skipped');return;
    }
    await new Promise(r=>server.listen(0,'127.0.0.1',r));
    const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'support-call-leave-'));
    const browser=await h.launch({tmpDir,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
    const base='http://127.0.0.1:'+server.address().port;
    try{
        for(const width of [390,1280])for(const theme of ['light','dark']){
            const ctx=await browser.newContext(),p=await h.openPage(browser,ctx,{width,height:900,block:['https://*']});
            const dialogs=[];let accept=false;
            p.on('Page.javascriptDialogOpening',m=>{dialogs.push(m.type);void p.send('Page.handleJavaScriptDialog',{accept});});
            const click=async(sel)=>{
                const r=await p.evaluate(`(()=>{const b=document.querySelector('${sel}'),r=b.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})()`);
                if(width<700){
                    await p.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[r]});
                    await p.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                }else{
                    await p.send('Input.dispatchMouseEvent',{type:'mousePressed',...r,button:'left',clickCount:1});
                    await p.send('Input.dispatchMouseEvent',{type:'mouseReleased',...r,button:'left',clickCount:1});
                }
            };
            try{
                await p.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
                await p.goto(base+'/');
                assert.equal(await p.evaluate('checkGuard()'),false,'no call, no guard');
                await click('#start');
                assert.equal(await p.evaluate('stateText'),'joining');
                assert.equal(await p.evaluate('checkGuard()'),true,'the pending support call prevents navigation');
                // Same-document link does not end the call.
                await click('#same');
                assert.equal(dialogs.length,0);
                assert.equal(await p.evaluate('location.hash'),'#here');
                await click('#next');
                await h.eventually(async()=>assert.deepEqual(dialogs,['beforeunload']));
                assert.equal(await p.evaluate('stateText'),'joining','cancel link keeps the call');
                assert.equal(await p.evaluate('location.pathname'),'/');
                await p.send('Page.reload');
                await h.eventually(async()=>assert.deepEqual(dialogs,['beforeunload','beforeunload']));
                assert.equal(await p.evaluate('stateText'),'joining','cancel reload keeps the call');
                // An explicit Leave, or a failed start, removes the guard.
                await click('#leave');
                assert.equal(await p.evaluate('checkGuard()'),false);
                await click('#start');
                await p.evaluate('finishFixture({ok:false})');
                await h.eventually(async()=>assert.equal(await p.evaluate('stateText'),'error'));
                assert.equal(await p.evaluate('checkGuard()'),false,'failed start clears guard');
                assert.equal(await p.evaluate('socketAttempts'),0);
                // A negotiation failure ends the call (the inbox drops its handle on 'error' and never calls leave):
                // the guard goes with it and the socket is closed, whether our offer or the answer to theirs fails.
                for(const [frame,why] of [[{type:'welcome',peerId:'fixture',participants:[{peerId:'fixture'},{peerId:'visitor'}]},'offer-rejected'],
                                          [{type:'offer',fromPeerId:'visitor',sdp:{type:'offer',sdp:'v=0'}},'answer-rejected']]){
                    await click('#start');
                    await p.evaluate("finishFixture({ok:true,json:()=>Promise.resolve({iceServers:[{urls:'turn:fixture.invalid'}]})})");
                    await h.eventually(async()=>assert.ok(await p.evaluate('!!(fixtureSocket&&fixtureSocket.onmessage&&!fixtureSocket.closed)')));
                    await p.evaluate(`fixtureSocket.onmessage({data:${JSON.stringify(JSON.stringify(frame))}})`);
                    await h.eventually(async()=>assert.equal(await p.evaluate('stateText'),'error',why));
                    assert.equal(await p.evaluate('checkGuard()'),false,why+' clears the guard');
                    assert.equal(await p.evaluate('fixtureSocket.closed'),true,why+' closes the socket');
                }
                await p.send('Page.reload');
                await h.eventually(async()=>assert.equal(await p.evaluate('stateText'),'idle'));
                assert.equal(dialogs.length,2,'no prompt after a terminal negotiation error');
                await h.eventually(async()=>assert.ok(await p.evaluate("!!document.querySelector('#start').onclick")));
                // The in-memory socket only supplies its local "in" status, with no peer or media.
                await click('#start');
                await p.evaluate("finishFixture({ok:true,json:()=>Promise.resolve({iceServers:[{urls:'turn:fixture.invalid'}]})})");
                await h.eventually(async()=>assert.ok(await p.evaluate('!!(fixtureSocket&&fixtureSocket.onmessage)')));
                await p.evaluate("fixtureSocket.onmessage({data:JSON.stringify({type:'welcome',peerId:'fixture',participants:[]})})");
                assert.equal(await p.evaluate('stateText'),'in');
                assert.equal(await p.evaluate('checkGuard()'),true,'guard stays while in the call');
                await p.evaluate("document.querySelector('#next').focus()");
                await p.send('Input.dispatchKeyEvent',{type:'rawKeyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
                await p.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13,nativeVirtualKeyCode:13});
                await h.eventually(async()=>assert.deepEqual(dialogs,['beforeunload','beforeunload','beforeunload']));
                assert.equal(await p.evaluate('stateText'),'in','cancelled keyboard link keeps the call');
                assert.equal(await p.evaluate('socketAttempts'),1,'one in-memory status stub, no real socket');
                // A confirmed navigation may leave the page.
                accept=true;
                await click('#next');
                await h.eventually(async()=>assert.ok(await p.evaluate('!!document.querySelector("#arrived")')));
                assert.deepEqual(dialogs,['beforeunload','beforeunload','beforeunload','beforeunload']);
                console.log('support call navigation confirmation',width,theme,'cancelled link/reload and in-call Enter, cleared leave/error/negotiation failure, accepted link');
            }finally{await p.close();await ctx.dispose();}
        }
    }finally{await browser.close();server.close();fs.rmSync(tmpDir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exitCode=1;});
