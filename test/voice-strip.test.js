'use strict';
/**
 * Voice channels inside the chat (Chat voice BUILD, round 2): the sidebar Voice section's Join buttons and
 * the compact voice bar join a configured room in place — the call mounts as a strip above the messages of
 * the text channel being read, at phone width too (the bar, not the hidden sidebar). Joining another room
 * switches; Leave unmounts and hands focus back to that room's Join; a relay failure stays visible in the
 * strip instead of vanishing. A server with no voice room renders none of it, and the voice channel's own
 * page carries no dead sibling Join buttons. Runs in the shared browser harness (hosted CI included):
 * fake media, the real /ws/call welcome, the page origin allowlisted for the test port.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { ids } = require('openvibe-contracts');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('voice-strip: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-voice-strip-'));
    let browser = null, page = null, warm = null, h = null, ann = null, slug = '';
    try {
        const port = await fast.freePort();
        const browserP = b.launch({ tmpDir: tmp, args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
        fast.cacheSharedMinify();
        const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}`, CHAT_CALLS: '1' } });
        const started = await fast.bootWithBrowser(browserP, bootP, async (browser) => {
            const page = await fast.openPage(browser, null, { width: 390, height: 844 });
            return { page, warm: await fast.warmPage(page) };
        });
        browser = started.browser; page = started.page; warm = started.warm; h = started.booted;
        await warm.ready;
        await warm.close(); warm = null;

        process.env.TURN_URL = 'turn:127.0.0.1:3478';
        process.env.TURN_USERNAME = 'test';
        process.env.TURN_CREDENTIAL = 'test';

        ann = h.addUser(`strip${Date.now() % 100000}`, { subject: ids.newId('user'), role: 'global_mod' });
        await h.ctx.upsertUser(h.live.users.get(ann.id));
        h.netModules.subjects.add(ann.subject_id);
        await h.ctx.sync();
        const servers = require('../server/rooms/servers');
        const made = await servers.create(h.live.users.get(ann.id), { name: `Voice Strip Club ${Date.now() % 100000}` });
        slug = made.slug;
        await servers.createChannel(await servers.bySlug(slug), h.live.users.get(ann.id), { name: 'Afterparty', kind: 'voice' });
        await servers.createChannel(await servers.bySlug(slug), h.live.users.get(ann.id), { name: 'Planning', kind: 'text' });
        await servers.createChannel(await servers.bySlug(slug), h.live.users.get(ann.id), { name: 'Quarterly planning retrospective room!!', kind: 'voice' });

        // --- HTTP/page shape -------------------------------------------------------------
        const fetchPage = async (p) => {
            const r = await fetch(`${h.base}${p}`, { headers: { cookie: `ov_token=${ann.token}` } });
            return { status: r.status, text: await r.text() };
        };
        let r = await fetchPage(`/s/${slug}/general`);
        assert.strictEqual(r.status, 200);
        assert.match(r.text, /data-oc-voice-join="room-[^"]+"/, 'the configured voice room offers Join');
        assert.match(r.text, /id="oc-call-strip"/, 'the call strip mount is on the text page');
        assert.match(r.text, /oc-voice-bar/, 'the compact voice bar is on the text page (reachable at phone width)');
        assert.match(r.text, /aria-label="Join Lounge"/, 'the Join buttons are named per room');

        const own = await fetchPage(`/s/${slug}/lounge`);
        assert.strictEqual(own.status, 200);
        assert.ok(!/data-oc-voice-join/.test(own.text), 'the voice channel’s own page has no dead sibling Join buttons');

        const shell = require('../server/web/shell');
        const stageRow = shell.sideServer({
            rail: [], servers: [], current: null, dms: [], friends: 0, requests: 0, me: null, actor: null, panel: 'servers',
            server: { slug: 'x', name: 'X' }, can: {}, tab: 'channels',
            categories: [{ name: 'Voice channels', channels: [{ kind: 'stage', name: 'Stage', slug: 'stage', href: '/s/x/stage', active: false, unread: 3 }] }],
            occupants: { stage: [] },
        });
        assert.match(stageRow, /oc-chan-dot[^>]*aria-label="3 unread"/, 'a stage channel keeps its unread badge');

        const rival = await servers.create(h.live.users.get(ann.id), { name: `No Voice Club ${Date.now() % 100000}` });
        const rivalServer = await servers.bySlug(rival.slug);
        const rivalChans = await servers.channels(rivalServer, h.live.users.get(ann.id));
        const rivalLounge = rivalChans.find((c) => c.kind === 'voice');
        assert.ok(rivalLounge, 'the rival starts with a voice channel');
        await servers.deleteChannel(rivalServer, h.live.users.get(ann.id), await require('../server/rooms/rooms').bySlug(rivalLounge.room));
        r = await fetchPage(`/s/${rival.slug}/general`);
        assert.ok(!/data-oc-voice-join/.test(r.text) && !/id="oc-call-strip"/.test(r.text) && !/oc-voice-bar/.test(r.text), 'no voice room, no bar/strip/buttons');

        // Real Chat websocket and Stage routes, with controlled local camera permission.
        const owner = h.live.users.get(ann.id), server = await servers.bySlug(slug);
        await servers.createChannel(server, owner, { name: 'Main stage', kind: 'stage' });
        const listener = h.addUser('fixture-stage-listener', { subject: ids.newId('user') });
        await h.ctx.upsertUser(h.live.users.get(listener.id));
        h.netModules.subjects.add(listener.subject_id);
        await h.ctx.sync();
        await servers.join(server, h.live.users.get(listener.id));
        const themes = require('openvibe-shared/builtin-themes').BUILTIN_THEMES;
        async function wait(expr, label) {
            if (!await fast.waitFor(page, expr, {timeout: 8500})) {
                assert.fail(label + ': ' + JSON.stringify(await page.evaluate('({status:document.getElementById("oc-call-status")?.textContent,camera:document.getElementById("oc-call-cam")?.outerHTML,sockets:voiceProbe?.sockets,ice:voiceProbe?.ice,pending:voiceProbe?.pending.length,roles:voiceProbe?.roles})')));
            }
        }
        async function open(width, theme, user) {
            await page.setViewport(width,844);
            await page.send('Network.setCookie', { name:'ov_token', value:user.token, url:h.base });
            const cfg = JSON.stringify(themes.find((t) => t.id === theme));
            const {identifier} = await page.send('Page.addScriptToEvaluateOnNewDocument',{source:`(() => {
                const theme=${cfg};
                localStorage.setItem('ov_theme',JSON.stringify({id:theme.id,variables:theme.variables,at:Date.now()}));
                localStorage.setItem('ov_display',JSON.stringify({seasonal:'off',scheme:'manual',motion:'off',at:Date.now()}));
                const probe=window.voiceProbe={sockets:0,ice:0,tracks:[],pending:[],camera:[],roles:[]};
                const fetchReal=window.fetch;
                window.fetch=function(url,...args) {if(String(url)==='/api/chat/ice-servers') probe.ice++; return fetchReal.call(this,url,...args);};
                const WS=window.WebSocket;
                window.WebSocket=class extends WS {
                    constructor(url,...args){super(url,...args);const d=new URL(url,location.href);if(d.pathname==='/ws/call'){this.channel=d.searchParams.get('channelId');probe.sockets++;this.addEventListener('message',event=>{const m=JSON.parse(event.data);if(['welcome','room-role','force-camera-off'].includes(m.type))probe.roles.push([m.type,m.canTalk,m.forceCameraOff]);});}}
                    send(data){if(this.channel && JSON.parse(data).type==='camera-off') probe.camera.push([this.channel,JSON.parse(data).cameraOff]);return super.send(data);}
                };
                const media=navigator.mediaDevices, acquire=media.getUserMedia.bind(media);
                media.getUserMedia=async opts=>{
                    if(opts.video) return new Promise((resolve,reject)=>probe.pending.push({resolve,reject}));
                    const s=await acquire(opts);probe.tracks.push(...s.getAudioTracks());return s;
                };
                probe.release=(refuse)=>{
                    const p=probe.pending.shift();
                    if(refuse) return p.reject(new DOMException('Synthetic camera refused','NotAllowedError'));
                    const canvas=document.createElement('canvas');canvas.width=canvas.height=4;canvas.getContext('2d').fillRect(0,0,4,4);
                    const stream=canvas.captureStream(4);probe.tracks.push(...stream.getVideoTracks());p.resolve(stream);
                };
            })()`});
            assert.ok(await page.goto(`${h.base}/s/${slug}/general`));
            await page.send('Page.removeScriptToEvaluateOnNewDocument', {identifier});
            await wait("!!document.querySelector('#oc-call-strip .oc-call')",'strip ready');
            assert.strictEqual(await page.evaluate('document.documentElement.getAttribute("data-theme")'),theme);
        }
        async function click(selector,label=null) {
            const xy=await page.evaluate(`(() => {
                const el=[...document.querySelectorAll(${JSON.stringify(selector)})].find(x=>${JSON.stringify(label)}===null||x.getAttribute('aria-label')===${JSON.stringify(label)});
                if(!el)return null;
                el.scrollIntoView({block:'center',inline:'nearest'});
                const r=el.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2,hit=document.elementFromPoint(x,y);
                return hit===el||el.contains(hit)?{x,y}:null;
            })()`);
            assert.ok(xy, `physical hit: ${label||selector}`);
            await page.send('Input.dispatchMouseEvent',{type:'mousePressed',...xy,button:'left',clickCount:1});
            await page.send('Input.dispatchMouseEvent',{type:'mouseReleased',...xy,button:'left',clickCount:1});
        }
        const status=(str)=>`document.querySelector('#oc-call-status').textContent === ${JSON.stringify(str)}`;
        const showing=(id)=>`!document.querySelector('${id}').hidden && document.querySelector('${id}').getClientRects().length`;
        const counter=()=>page.evaluate('[voiceProbe.sockets,voiceProbe.ice]');
        const barJoin=(name)=>click('.oc-voice-bar [data-oc-voice-join]','Join '+name);
        async function press(id) {
            await page.evaluate(`document.getElementById(${JSON.stringify(id)}).focus()`);
            assert.strictEqual(await page.evaluate('document.activeElement?.id'),id,'control can take focus before keyboard input');
            await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:' ',code:'Space',text:' ',windowsVirtualKeyCode:32});
            await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:' ',code:'Space',windowsVirtualKeyCode:32});
        }
        async function leave(name) {
            await press('oc-call-leave');
            await wait("!document.fullscreenElement && document.getElementById('oc-call-strip').hidden",'Leave hides strip and exits fullscreen');
            await wait(`document.activeElement?.getAttribute('aria-label')===${JSON.stringify('Join '+name)}`,'keyboard focus returns to visible Join');
        }
        async function stage(action) {
            const r=await fetch(`${h.base}/api/chat/servers/${slug}/main-stage/stage/${action}`,{
                method:'POST',headers:{cookie:`ov_token=${ann.token}`,origin:h.base,'content-type':'application/json'},body:JSON.stringify({user_id:listener.id})
            });
            assert.strictEqual(r.status,200,await r.text());
        }
        for(const [width,theme] of [[390,'paper'],[390,'vibe'],[1280,'paper'],[1280,'vibe']]){
            await open(width,theme,ann);
            assert.deepStrictEqual(await counter(),[0,0],'no automatic call');
            if(width===390) await click('.oc-tolist');
            const roomId = (name) => page.evaluate(`[...document.querySelectorAll('[data-oc-voice-join]')].find(x =>
                x.getAttribute('aria-label') === ${JSON.stringify('Join ' + name)}).getAttribute('data-oc-voice-join')`);
            if (width === 390 && theme === 'paper') {
                // Force the legitimate first auth message to arrive while the actual cold
                // room lookup is pending. A ws listener installed after that await loses it.
                const channel = await roomId('Lounge');
                const callServer = require('../server/calls/call-server');
                assert.strictEqual(callServer.channels.has(channel),false,'cold room was not cached by setup');
                const ensure = callServer.ensureRoomChannel;
                let observed = false, release;
                const first = new Promise((resolve) => { release = resolve; });
                const observe = (socket,req) => {
                    if (new URL(req.url,'http://127.0.0.1').searchParams.get('channelId') !== channel) return;
                    socket.once('message',(data) => {
                        if (JSON.parse(data).type === 'auth-update') { observed = true; release(); }
                    });
                };
                callServer.wss.on('connection',observe);
                callServer.ensureRoomChannel = async function (id,...args) {
                    if (id === channel) await first;
                    return ensure.call(this,id,...args);
                };
                try {
                    await click('.oc-side [data-oc-voice-join]','Join Lounge');
                    await wait(`${status('You are in the call.')} && ${showing('#oc-call-mute')}`,'early auth survives the cold room lookup');
                    assert.ok(observed);
                } finally {
                    release();
                    callServer.ensureRoomChannel = ensure;
                    callServer.wss.off('connection',observe);
                }
            } else {
                await click('.oc-side [data-oc-voice-join]','Join Lounge');
                await wait(`${status('You are in the call.')} && ${showing('#oc-call-mute')}`,'signed-in speaker settles into conversation');
            }
            assert.strictEqual(await page.evaluate("document.querySelector('.oc-app').dataset.ocPanel"),'main');
            assert.deepStrictEqual(await counter(),[1,1],'provisional welcome and signed-in role use one socket and one ICE lookup');
            assert.strictEqual(await page.evaluate("typeof window.OVChatTextRoom"), "object", "the nested composer did not prevent room startup");
            // Change the text room through the real sidebar with the fake-media call already joined.
            await page.evaluate("window.joinedStrip = document.getElementById('oc-call-strip'); true");
            if (width === 390) await click('.oc-tolist');
            await click('.oc-side a[data-oc-text-channel][href$="/planning"]');
            await wait(`location.pathname.endsWith('/planning') && document.querySelector('iframe.oc-text-pane-frame:not([hidden])')?.contentWindow?.OVChatTextRoom && !!document.querySelector('iframe.oc-text-pane-frame').contentDocument.querySelector('#oc-input')`, 'new text room client and composer mounted');
            assert.ok(await page.evaluate("joinedStrip === document.getElementById('oc-call-strip') && !joinedStrip.hidden && document.querySelector('#oc-call-status').textContent === 'You are in the call.'"), 'original strip remains joined');
            assert.deepStrictEqual(await counter(),[1,1],'text navigation did not restart the call');

            assert.ok(await page.evaluate(`(() => {
                const controls=[...document.querySelectorAll('.oc-call-bar button:not([hidden])'),...[...document.querySelectorAll('.oc-voice-bar button[data-oc-voice-join]')]];
                return controls.length>=6 && document.documentElement.scrollWidth===innerWidth && controls.every(b=>b.getBoundingClientRect().height>=44 && b.getBoundingClientRect().width>=44);
            })()`),'visible Join/Leave, long room label and all controls are >=44px without overflow');
            await click('#oc-call-full');
            await wait("document.fullscreenElement?.id==='oc-call'",'real browser fullscreen');
            await leave('Lounge');
            await barJoin('Lounge');
            await wait(`${status('You are in the call.')} && ${showing('#oc-call-cam')} && !document.getElementById('oc-call-cam').disabled`,'warm speaker settles with usable camera');
            assert.deepStrictEqual(await counter(),[2,2]);

            const switched=width===390, refused=theme==='vibe';
            await press('oc-call-cam');
            await wait('voiceProbe.pending.length===1','former camera permission pending');
            const afterparty = switched ? await roomId('Afterparty') : null;
            if(switched){
                await barJoin('Afterparty');
                await wait(`document.querySelector('#oc-call-name').textContent==='Afterparty' && ${status('You are in the call.')} && ${showing('#oc-call-cam')}`,'new room opens before old camera settles');
                assert.strictEqual(await page.evaluate("document.getElementById('oc-call-cam').disabled"),false);
                await press('oc-call-cam');
                await wait('voiceProbe.pending.length===2','new camera starts while old waits');
            }else await leave('Lounge');
            await page.evaluate(`voiceProbe.release(${refused})`);
            if(!refused) await wait("voiceProbe.tracks.some(t=>t.kind==='video') && voiceProbe.tracks.filter(t=>t.kind==='video').every(t=>t.readyState==='ended')",'former success tracks stopped');
            assert.deepStrictEqual(await page.evaluate('voiceProbe.camera'),[],'former result sends no camera message');
            if(switched){
                assert.strictEqual(await page.evaluate("document.getElementById('oc-call-cam').disabled"),true,'old result does not release the current request');
                assert.ok(await page.evaluate(status('You are in the call.')),'old refusal cannot change new room status');
                await page.evaluate('voiceProbe.release(false)');
                await wait("voiceProbe.camera.length===1 && document.getElementById('oc-call-cam').getAttribute('aria-pressed')==='true'",'active request works');
                assert.deepStrictEqual(await page.evaluate('voiceProbe.camera'), [[afterparty,false]], 'one camera event, to the current room only');
                await leave('Afterparty');
            }else assert.ok(await page.evaluate("document.getElementById('oc-call-strip').hidden"),'old result cannot reopen a left call');

            await open(width,theme,listener);
            await barJoin('Main stage');
            await wait(`${status('You are listening.')} && ${showing('#oc-call-leave')}`,'cold authenticated listener settles');
            assert.strictEqual(await page.evaluate('voiceProbe.tracks.length'),0,'no microphone for listener');
            assert.deepStrictEqual(await counter(),[1,1]);
            await stage('invite');
            await wait(`${status('You are in the call.')} && ${showing('#oc-call-mute')}`,'real Stage promotion starts microphone');
            await stage('move-back');
            await wait(`${status('You are listening.')} && voiceProbe.tracks.every(t=>t.readyState==='ended')`,'real Stage demotion stops tracks');
            assert.deepStrictEqual(await counter(),[1,1],'same socket and ICE throughout Stage transitions');
            await leave('Main stage');
            await barJoin('Main stage');
            await wait(`${status('You are listening.')} && ${showing('#oc-call-leave')}`,'warm listener settles');
            assert.deepStrictEqual(await counter(),[2,2]);
            await leave('Main stage');
            console.log(`voice-strip: ${width} ${theme}, role and real fullscreen + keyboard matrix, ${switched?'Switch':'Leave'} × ${refused?'refusal':'success'}`);
        }
        delete process.env.TURN_URL; delete process.env.TURN_USERNAME; delete process.env.TURN_CREDENTIAL;
        const before=await counter();
        await barJoin('Main stage');
        await wait("document.querySelector('#oc-call-status').textContent.includes('relay is not reachable') && !document.querySelector('#oc-call-strip').hidden",'no TURN refusal remains visible');
        assert.deepStrictEqual(await counter(),[before[0],before[1]+1],'no TURN opens no call socket');
    } finally {
        try { if (warm) await warm.close(); } catch { /* */ }
        try { if (page) await page.close().catch(() => {}); } catch { /* */ }
        try { if (browser) await browser.close(); } catch { /* */ }
        try { if (h) await h.close(); } catch { /* */ }
        try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
    }
    console.log('voice-strip: passed');
})().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
