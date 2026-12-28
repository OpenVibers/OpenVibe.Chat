'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const b = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { globalToolbar } = require('../server/web/global-toolbar');
const { dayStrip, globalTimeline } = require('../server/web/insight-block');
const { filterHtml } = require('../server/web/global-room-feed');
const shell = require('../server/web/shell');
if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) process.exit(0);
const now = new Date('2026-12-19T13:00:00Z');
const insight = { state: 'ready', overview: { text: 'A rather long mood: people are enjoying an afternoon of cooking, stories, games and a cheerful conversation about tomorrow.' } };
const events = [1,2,3,4,5].map((i) => ({ id:i, message_id:i, ts:'2026-12-19T12:'+String(48+i).padStart(2,'0')+':00Z',
    identity:'user:1', kind:'save', person:'Maticus', href:'https://openvibe.video/v/'+i, label:'Recording '+i, detail:'Saved broadcast' }));
events.push({ id:6, message_id:6, ts:'2026-12-19T12:54:00Z', identity:'user:2', kind:'clip', person:'Luz', href:'https://openvibe.video/c/6', label:'A second moment' });
const files = path.join(__dirname, '../public/web');
const css = ['chat.css','chat-shell.css'].map(f=>fs.readFileSync(path.join(files,f),'utf8')).join('\n');
const script = fs.readFileSync(path.join(files,'global-timeline.js'),'utf8');
const filters = filterHtml().replace(' hidden>', '>');
const me = { subject_id:'fixture', display_name:'Fixture Person' };
let lastQuery;
const server = http.createServer((req,res)=>{
    const url = new URL(req.url,'http://127.0.0.1');
    if (url.pathname === '/api/chat/ai/timeline') {
        lastQuery = url.searchParams;
        res.setHeader('Content-Type','application/json');
        return res.end(JSON.stringify({events:[],hasMore:false,overview:{text:'Fixture mood',topics:[]}}));
    }
    if (url.pathname === '/timeline.js') {
        res.setHeader('Content-Type','text/javascript'); return res.end(script);
    }
    if (url.pathname === '/logs/global/2026-12-19') return res.end('Fixture archive day');
    const theme = BUILTIN_THEMES.find(t=>t.id===url.searchParams.get('theme'));
    if (!theme) return res.writeHead(404).end();
    const vars = ':root{'+Object.entries(theme.variables).map(([k,v])=>k+':'+v).join(';')+'}';
    const head = globalToolbar({me,insight,filters}).replace('title="Search Global" hidden','title="Search Global"');
    const quiet = dayStrip(events,now,{insight,fullDay:url.searchParams.has('archive')});
    const feed = '<ol id="oc-feed" class="oc-feed oc-srv-feed is-grouped" data-oc-global-feed><li class="oc-msg" data-id="7">First visible fixture message.</li></ol>';
    res.setHeader('Content-Type','text/html');
    res.end('<!doctype html><html class="oc-shell-channel" data-ov-motion="'+(url.searchParams.get('motion') || 'off')+'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        +'<style>'+vars+'\n'+css+'</style><body><main class="oc-embedded"><div class="fixture-voice" style="height:44px">Voice channels</div>'
        +shell.shell({rail:shell.rail({global:true}),main:head+quiet+feed,mainLabel:'Global chat'})+'</main>'+globalTimeline()
        // Record rotation delay, and allow tests to drive the same scheduled callback
        // deterministically instead of speeding up all timers or sleeping.
        +'<script>const st=window.setTimeout,ct=window.clearTimeout;let seq=100000;window.turns=new Map();window.setTimeout=(fn,ms,...args)=>{if(ms===8000||ms===15000){const id=++seq;turns.set(id,{fn,ms});return id}return st(fn,ms,...args)};window.clearTimeout=id=>turns.delete(id)||ct(id);window.advance=()=>{const next=turns.entries().next().value;if(next){turns.delete(next[0]);next[1].fn()}};</script><script src="/timeline.js"></script></body>');
});
const measure = '('+function(){
    const rect = el => { const {x,y,width,height,right,bottom}=el.getBoundingClientRect();return {x,y,width,height,right,bottom}; };
    const head=document.querySelector('.oc-global-toolbar'), quiet=document.querySelector('[data-oc-quiet]'), first=document.querySelector('[data-id="7"]');
    const active=quiet?.querySelector('[data-oc-quiet-entry]:not([hidden])');
    const controls=[...head.querySelectorAll('button,a,summary')].filter(e=>e.getClientRects().length).map(rect);
    const chips=[...document.querySelectorAll('.oc-global-filters button')].map(rect);
    const open=quiet?.querySelector('.oc-global-quiet-open');
    const label=active?.querySelector('.oc-global-dayline-label'), text=active?.querySelector('.oc-global-quiet-text');
    return {above:first.getBoundingClientRect().y-document.querySelector('.fixture-voice').getBoundingClientRect().y,
        head:rect(head), title:rect(head.querySelector('h1')), chips, controls, quiet:quiet&&rect(quiet), open:open&&rect(open),
        label:label&&rect(label), more:open&&rect(open.lastElementChild), text:text&&rect(text),
        textAnimation:text&&getComputedStyle(text).animationName, textTransform:text&&getComputedStyle(text).transform,
        entries:[...document.querySelectorAll('[data-oc-quiet-entry]:not([hidden])')].map(e=>e.textContent),
        overflow:Math.max(document.documentElement.scrollWidth-innerWidth,head.scrollWidth-head.clientWidth),
        delays:[...turns.values()].map(x=>x.ms)};
}.toString()+')()';
(async()=>{
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    let chrome;
    const results=[];
    try {
        chrome=await b.launch({args:['--no-proxy-server','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']});
        for(const width of [390,1280]) for(const theme of ['paper','vibe']) {
            const ctx=await chrome.newContext();
            const page=await b.openPage(chrome,ctx,{width,height:844});
            page.on('Runtime.exceptionThrown', e=>console.error('Browser exception', e.exceptionDetails?.exception?.description || e.exceptionDetails?.text));
            const base='http://127.0.0.1:'+server.address().port+'/?theme='+theme;
            await page.goto(base+'&motion=off',{maxMs:8000});
            const start=await page.evaluate(measure);
            const key=width+' '+theme;
            assert.equal(start.entries.length,1,key+' single visible quiet line');
            assert.match(start.entries[0],/Mood/);
            assert.equal(start.delays.length,0,key+' Off static and readable');
            assert.ok(start.open.height>=44 && start.controls.every(r=>r.height>=44 && r.width>=44),key+' 44px targets');
            assert.ok(start.controls.every(r=>r.x>=0 && r.right<=width+1),key+' all controls visible');
            assert.ok(start.label.x>=start.open.x && start.more.right<=start.open.right+1 && start.text.right<=start.more.x+1,key+' text does not obscure Today or full day');
            assert.equal(start.textAnimation,'none'); assert.equal(start.textTransform,'none');
            assert.ok(start.overflow<=1,key+' no horizontal overflow');
            if(width>=900) assert.ok(Math.abs(start.chips[0].y-start.title.y)<20,key+' filters alongside title');
            else assert.ok(start.chips[0].y>=start.title.bottom,key+' filters on second line');
            await page.evaluate("document.documentElement.dataset.ovMotion='full'");
            await b.eventually(async()=>assert.deepEqual((await page.evaluate(measure)).delays,[8000]));
            await page.evaluate('advance()');
            const today=await page.evaluate(measure);
            assert.match(today.entries[0],/TodayMaticus saved 5 broadcasts, last 12:53/);
            assert.equal(today.above,start.above,key+' no layout shift on rotation');
            await page.evaluate('advance()');
            assert.match((await page.evaluate(measure)).entries[0],/Mood/);
            await page.evaluate('advance()');
            assert.match((await page.evaluate(measure)).entries[0],/A second moment/);
            await page.evaluate("document.documentElement.dataset.ovMotion='reduced'");
            await b.eventually(async()=>assert.deepEqual((await page.evaluate(measure)).delays,[15000]));
            await page.evaluate("document.querySelector('.oc-global-quiet-open').focus()");
            await b.eventually(async()=>assert.deepEqual((await page.evaluate(measure)).delays,[]));
            await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',windowsVirtualKeyCode:32,text:' '});
            await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
            await b.eventually(async()=>assert.equal(await page.evaluate("document.getElementById('oc-global-timeline').open"),true));
            await b.eventually(()=>assert.equal(lastQuery?.get('since'),String(Date.UTC(2026,11,19))));
            assert.equal(lastQuery.get('before'),String(Date.UTC(2026,11,20)),key+' correct UTC day');
            await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
            await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Escape',code:'Escape',windowsVirtualKeyCode:27});
            await b.eventually(async()=>assert.equal(await page.evaluate("document.activeElement.classList.contains('oc-global-quiet-open')"),true));
            await page.send('Emulation.setEmulatedMedia',{features:[{name:'prefers-reduced-motion',value:'reduce'}]});
            await page.evaluate("document.activeElement.blur();document.documentElement.dataset.ovMotion='full'");
            await b.eventually(async()=>assert.deepEqual((await page.evaluate(measure)).delays,[]));
            await page.goto(base+'&archive&motion=off',{maxMs:8000});
            assert.equal(await page.evaluate("document.querySelector('.oc-global-quiet-open').getAttribute('href')"),'/logs/global/2026-12-19');
            results.push({width,theme,above:start.above,head:start.head.height,quiet:start.quiet.height});
            await page.close();
        }
        console.log('global-top-calm geometry',JSON.stringify(results));
    } finally { if(chrome) await chrome.close(); await new Promise(resolve=>server.close(resolve)); }
})().catch(err=>{console.error(err);process.exitCode=1});
