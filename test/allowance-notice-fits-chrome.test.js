'use strict';
// Real Chrome renders the page's actual Read aloud controls and scripts with a spent allowance.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const h = require('openvibe-shared/browser-harness');
const { jwt } = require('./helpers/vibe-speech-browser');
const root = path.join(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const source = read('server/web/vibe-pages.js');
const box = /const SPEAK = `([\s\S]*?)`;/m.exec(source)[1];
const stop = /const SPEAK_STOP = `([\s\S]*?)`;/m.exec(source)[1].replace('${ICON.speaker}', 'Stop');
const html = `<!doctype html><html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/vibe.css">
<style>html{font:16px system-ui;--oc-bg:#fff;--oc-text:#171923;--oc-muted:#4b5264;--oc-line:#d4d8e1;--oc-accent:#2563eb;background:var(--oc-bg);color:var(--oc-text)}html[data-theme=dark]{--oc-bg:#15161d;--oc-text:#ececf1;--oc-muted:#b6b6c0;--oc-line:#414550;--oc-accent:#93c5fd}body{margin:0;padding:16px}main{max-width:380px;margin:auto}button{background:var(--oc-bg);color:var(--oc-text);border:1px solid var(--oc-line);border-radius:10px;padding:8px 12px}</style>
<main id="vb"><h1>Chat options</h1>${stop}${box}</main><script>
const fixture = new URLSearchParams(location.search);
document.documentElement.dataset.theme = fixture.get('theme');
const refusal = fixture.get('code') === 'ai.speech_cap_reached' ? 'ai.speech_cap_reached' : 'ai.allowance_spent';
document.cookie = 'ov_token=${jwt('usr_ann')}';
localStorage.setItem('ov:speak', JSON.stringify({on:true,engine:'openvibe'}));
window.__OV_PAGE = { chat:{view:'vibe',room:'visual-fixture',latest:0,signedIn:true} };
window.paidRequests=0; window.deviceLines=[];
window.fetch=async()=>{ paidRequests++; return {ok:false,status:402,json:async()=>({code:refusal})}; };
Object.defineProperty(window,'speechSynthesis',{value:{getVoices:()=>[{name:'Device voice',lang:'en',localService:true}],speak:u=>{deviceLines.push(u.text);setTimeout(()=>u.onend(),10)},cancel(){}}});
window.SpeechSynthesisUtterance=function(text){this.text=text};
</script><script src="/speak.js"></script><script src="/vibe-speak.js"></script></html>`;
const server = http.createServer((req,res) => {
    const files = { '/vibe.css':['text/css', read('public/web/vibe.css')], '/vibe-speak.js':['text/javascript',read('public/web/vibe-speak.js')], '/speak.js':['text/javascript',fs.readFileSync(require.resolve('openvibe-shared/ov-speak'),'utf8')] };
    const [type, body] = files[req.url] || ['text/html',html];
    res.writeHead(200,{'content-type':type+'; charset=utf-8'});res.end(body);
});
(async()=>{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const browser=await h.launch({tmpDir:fs.mkdtempSync(path.join(os.tmpdir(),'voice-notice-'))});
    try {
        for(const width of [390,1280]) for(const theme of ['dark','light']) for(const code of ['ai.allowance_spent','ai.speech_cap_reached']) {
            const context=await browser.newContext(); const p=await h.openPage(browser,context,{width,height:900});
            try {
                await p.goto(`http://127.0.0.1:${server.address().port}/?theme=${theme}&code=${code}`);
                const send=id=>p.evaluate(`document.getElementById('vb').dispatchEvent(new CustomEvent('vb-answer',{detail:{id:${id},ai_member_id:1,display_name:'Vibe',message:'This line is read by the device.'}}))`);
                await send(1);
                await h.eventually(async()=>assert.equal(await p.evaluate('deviceLines.length'),1),{timeout:15000});
                await send(2);
                await h.eventually(async()=>assert.equal(await p.evaluate('deviceLines.length'),2),{timeout:15000});
                assert.equal(await p.evaluate('paidRequests'),1);
                assert.match(await p.evaluate(`document.querySelector('[data-vb-speak-note]').textContent`),/device.*voice/);
                assert.ok(await p.evaluate('document.documentElement.scrollWidth <= innerWidth'));
                assert.deepEqual(p.state.errors,[]);
                if(process.env.OV_AGENT_SHOTS){const shot=await p.send('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(process.env.OV_AGENT_SHOTS,`voice-${width}-${theme}-${code}.png`),Buffer.from(shot.data,'base64'));}
            } finally {await p.close();await context.dispose();}
        }
    } finally {await browser.close();await new Promise(resolve=>server.close(resolve));}
    console.log('Device voice notice fits both widths and themes for both refusal codes (8 cases); local fallback only');
})().catch(err=>{console.error(err);server.close();process.exitCode=1;});
