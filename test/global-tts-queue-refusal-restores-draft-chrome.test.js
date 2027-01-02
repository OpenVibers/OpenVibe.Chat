'use strict';
// Isolated refusal metadata and Global draft display only. No chat connection,
// TTS queue, audio, model, account, DB or external service is started.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
function between(src, a, b) {
    const start = src.indexOf(a), end = src.indexOf(b, start + a.length);
    assert.ok(start >= 0 && end > start, 'production display decision exists');
    return src.slice(start, end);
}
const server = read('server/chat/chat-server.js');
const sendRef = between(server, 'function sendRef(', '// A channel named');
const words = between(server, 'function audioQueueRefusal(', 'const GOTTI_GIF_URL');
const reply = between(server, '        const reply = (status, message, href) => commandReply', '        const parts = text.slice');
const decisions = between(server, "                    if (queued && !queued.queued && queued.reason === 'full')", "                    if (queued && !queued.queued && queued.reason === 'error')");
const errorDecision = between(server, "                    if (queued && !queued.queued && queued.reason === 'error')", "                    }\n");
const receipt = vm.runInNewContext(words + sendRef + `
    (function(queued,msg,correlated=false) {
        const out=[], ws={};
        const commandReply=correlated ? (status,message)=>out.push({status,message}) : null;
        const refuse=frame=>out.push(refusalOf(msg,frame));
        const run=function(){ ${reply}
            do { ${decisions}${errorDecision}\n} } while(false);
        };
        run.call({sendTo(_ws,frame){out.push(frame)}});
        return JSON.parse(JSON.stringify(out));
    })`);
const full = { queued: false, reason: 'full' }, error = { queued: false, reason: 'error' };
const REF = 'gFixture1', draft = '/tts Example words';
const messages = ['The TTS/sound queue here is full: try again when it has played a few.', 'Could not queue that TTS right now: try again.'];
const frames = [full,error].map((state,i)=>{
    const frame=receipt(state,{ref:REF})[0];
    assert.equal(frame.ref,REF,'the same draft reference is returned with queue '+state.reason);
    assert.equal(frame.message,messages[i]);assert.equal(frame.type,'system');
    const plain=receipt(state,{})[0];
    assert.equal(plain.ref,undefined);assert.equal(plain.message,messages[i]);
    const channel=receipt(state,{ref:REF},true);
    assert.equal(channel.length,1);assert.equal(channel[0].status,'refused');assert.equal(channel[0].message,messages[i]);
    return frame;
});
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('Chrome required');
    console.log('TTS refusal metadata passed; browser skipped');process.exit(0);
}
const browserText = between(read('public/web/chat.js'), '    function refused(ref, why) {', '    function connect() {');
const css=read('public/web/chat.css');
(async()=>{
    const browser=await h.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND']});
    try {
        for(const width of [390,1280]) for(const theme of ['paper','vibe']){
            const context=await browser.newContext(),page=await h.openPage(browser,context,{width,height:844,block:['http://*','https://*']});
            try{
                const t=BUILTIN_THEMES.find(x=>x.id===theme),vars=Object.entries(t.variables).map(([k,v])=>k+':'+v).join(';');
                const fixture='<!doctype html><html data-theme-mode="'+t.mode+'" data-ov-motion="off" style="'+vars+'"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\';style-src \'unsafe-inline\';script-src \'unsafe-inline\'"><style>'+css+'\n*{box-sizing:border-box}body{margin:12px;background:var(--bg-primary);color:var(--text-primary)}textarea{width:100%;min-height:44px}</style><p id="notice" role="status"></p><textarea id="oc-input"></textarea><script>'
                    + `const input=document.querySelector('textarea'),notice=document.querySelector('#notice'), sent={},replying=null,feed=document.createElement('ul');
                        const showError=s=>notice.textContent=s;
                        ${browserText}
                        window.show=(frame,prior)=>{input.value=prior;sent[${JSON.stringify(REF)}]={text:${JSON.stringify(draft)},reply:null,at:Date.now()};refused(frame.ref,frame.message);return {draft:input.value,focus:document.activeElement===input,notice:notice.textContent,overflow:document.documentElement.scrollWidth>innerWidth}};
                    </script></html>`;
                await page.goto('data:text/html,'+encodeURIComponent(fixture));
                for(const frame of frames){
                    const restored=await page.evaluate(`show(${JSON.stringify(frame)},'')`);
                    assert.deepEqual([restored.draft,restored.focus,restored.notice,restored.overflow],[draft,true,frame.message,false]);
                    const occupied=await page.evaluate(`show(${JSON.stringify(frame)},'New draft')`);
                    assert.deepEqual([occupied.draft,occupied.notice],['New draft',frame.message+' Not sent: '+draft]);
                }
                console.log(width+'/'+theme+': full and error draft/occupied controls passed');
            }finally{await page.close();await context.dispose();}
        }
    }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
