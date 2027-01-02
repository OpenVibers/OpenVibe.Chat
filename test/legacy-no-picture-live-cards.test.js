'use strict';
// Old Global announcements with no picture still have a durable receipt identifying the exact stream.
// Exercise the history's state attachment and actual card renderer with only invented public metadata.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { PGlite } = require('@electric-sql/pglite');
const { eventOf, cardHtml, rowHtml } = require('../server/web/event-cards');

// Optional mounted check using the actual state the test obtained, no website or navigation.
async function mounted(event) {
    const os = require('node:os');
    const b = require('openvibe-shared/browser-harness');
    const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-legacy-card-'));
    const css = fs.readFileSync(path.join(__dirname, '../public/web/chat.css'), 'utf8');
    let browser;
    try {
        browser = await b.launch({ tmpDir: profile, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
        for (const width of [390, 1280]) for (const mode of ['dark', 'light']) {
            const theme = BUILTIN_THEMES.find(t => t.mode === mode);
            const tokens = Object.entries(theme.variables).map(([k,v]) => `${k}:${v}`).join(';');
            const row = rowHtml(event, 1, { iso: '2026-12-15T12:01:00Z', text: '12:01' });
            const html = `<!doctype html><html data-ov-motion=off><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta http-equiv=Content-Security-Policy content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'"><style>:root{${tokens}}${css}</style></head><body><main class=oc-main><ul class=oc-feed>${row}</ul></main><script>window.taps=0;document.querySelector('.oc-ev').addEventListener('click',e=>{e.preventDefault();window.taps++})</script></body></html>`;
            const ctx = await browser.newContext();
            try {
                const page = await b.openPage(browser, ctx, { width, height: 850, block: ['http://*/*','https://*/*'] });
                await page.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: mode }] });
                await page.goto('data:text/html;charset=utf-8;base64,' + Buffer.from(html).toString('base64'), { maxMs: 8000 });
                const box = await page.evaluate(`(() => { const a=document.querySelector('.oc-ev'),r=a.getBoundingClientRect();return {width:r.width,height:r.height,left:r.left,right:r.right,x:Math.floor(r.left+r.width/2),y:Math.floor(r.top+r.height/2),overflow:document.documentElement.scrollWidth>innerWidth, title:a.querySelector('.oc-ev-title').textContent,go:a.querySelector('.oc-ev-go').textContent,ended:a.classList.contains('oc-ev--ended'),picture:!!a.querySelector('img'),live:!!a.querySelector('.oc-ev-live'),links:document.querySelectorAll('.oc-ev-row a').length,motion:getComputedStyle(a).transitionDuration};})()`);
                assert.ok(box.width>=44 && box.height>=44 && box.left>=0 && box.right<=width && !box.overflow, JSON.stringify(box));
                assert.deepEqual([box.title,box.go,box.ended,box.picture,box.live,box.links], ['Example was live · 15 min','Visit channel',true,false,false,1]);
                assert.equal(box.motion,'0s');
                await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9});
                assert.equal(await page.evaluate("document.activeElement.classList.contains('oc-ev')"),true);
                await page.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                await page.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
                await b.eventually(async()=>assert.equal(await page.evaluate('taps'),1));
                await page.send('Emulation.setTouchEmulationEnabled',{enabled:true,maxTouchPoints:1});
                await page.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:box.x,y:box.y}]});
                await page.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
                await b.eventually(async()=>assert.equal(await page.evaluate('taps'),2));
                console.log(`legacy card ${width} ${mode}: ${Math.round(box.width)}x${Math.round(box.height)}, Tab/Enter and touch, no overflow`);
            } finally { await browser.send('Target.disposeBrowserContext', { browserContextId: ctx.id }); }
        }
    } finally { if(browser) await browser.close(); fs.rmSync(profile,{recursive:true,force:true}); }
}

(async () => {
    const pg = new PGlite(); // In-memory only, never the application's database.
    let failLegacy = false;
    const db = { all: async (sql, args = []) => {
        if (failLegacy && sql.includes('FROM chat_ingress_applied')) throw new Error('fixture unavailable');
        let n = 0;
        return (await pg.query(sql.replace(/\?/g, () => `$${++n}`), args)).rows;
    } };
    const file = path.join(__dirname, '../server/chat/live-cards.js');
    const mod = { exports: {} };
    // Use the real state reader with an isolated all-public fixture. Visibility policy and fanout are not under test.
    vm.runInThisContext(`(function(require,module,exports){${fs.readFileSync(file, 'utf8')}\n})`, { filename: file })(name => {
        if (name === '../db/database') return db;
        if (name === '../live-context') return { listedSql: () => 'TRUE' };
        throw new Error(`Unexpected dependency: ${name}`);
    }, mod, mod.exports);
    const cards = mod.exports;
    const at = '2026-12-15 12:01:00';
    const prefix = 'https://openvibe.live';
    const line = (id, { thumb, timestamp = at, kind = 'live_link' } = {}) => ({
        id, username: 'OpenVibe.Live', message: '🔴 Example is live.', message_type: 'system', is_global: 1,
        timestamp, metadata: JSON.stringify({ kind, url: `${prefix}/@example`, ...(thumb === undefined ? {} : { thumb }) }),
    });
    const receipt = (id, stream, { key, result } = {}) => pg.query(
        `INSERT INTO chat_ingress_applied VALUES ('svc:live','messages',$1,$2,1)`,
        [key || `live:link:${stream}:global`, result ?? JSON.stringify({ id })]);
    const stream = (id, user, live, start, end = null) => pg.query(
        'INSERT INTO ctx_streams VALUES ($1,$2,NULL,$3,$4,$5,0)', [id, user, live, start, end]);
    try {
        // Literal synthetic tables containing just the columns the existing reader needs.
        await pg.exec(`CREATE TABLE ctx_streams (id bigint PRIMARY KEY,user_id bigint,managed_stream_id bigint,is_live bigint,started_at text,ended_at text,unlisted bigint);
            CREATE TABLE ctx_managed_streams (id bigint PRIMARY KEY);
            CREATE TABLE chat_ingress_applied (principal text,family text,key text,result text,delivered bigint, PRIMARY KEY (principal,family,key));
            CREATE TABLE chat_messages (id bigint,stream_id bigint,metadata text,is_global bigint,message_type text,is_deleted bigint,timestamp text,auto_delete_at text);
            CREATE FUNCTION datetime(text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT $1';
            CREATE FUNCTION ov_now() RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT ''2026-12-31 00:00:00''::text';`);
        await stream(101, 1, 0, '2026-12-15 12:00:00', '2026-12-15 12:15:00');
        await stream(102, 2, 1, '2026-12-15 12:00:00');
        await stream(103, 3, 1, '2026-12-15 12:00:00');
        await receipt(1, 101);
        await receipt(4, 102);
        await receipt(4, 103); // Distinct competing identities: no guess.
        await stream(104, 5, 1, '2026-12-15 12:00:00');
        await stream(105, 6, 1, '2026-12-15 12:00:00');
        await receipt(5, 104);
        await receipt(6, 105);
        await receipt(7, 101, { key: 'live:link:99:global', result: 'not JSON' });
        await stream(106, 7, 0, '2026-12-15 23:44:59', '2026-12-15 23:59:59');
        await receipt(11, 106);
        // A receipt is unnecessary when the established picture already names a stream.
        await stream(107, 8, 0, '2026-12-15 12:00:00', '2026-12-15 12:15:00');
        await receipt(2, 107);
        const ended = line(1), pictured = line(2, { thumb: `${prefix}/api/thumbnails/first-102.jpg` });
        const unknown = [line(3), line(4), line(5, { timestamp: '2026-12-16 00:00:00' }), line(6, { timestamp: 'bad date' }), line(7), line(8, { thumb: 'unrecognized' })];
        const listed = [ended, pictured, ...unknown];
        await cards.attach(listed);
        assert.equal(ended.live_card?.live, false, 'legacy receipt maps the old pictureless line to its ended stream');
        assert.equal(ended.live_card.seconds, 900);
        const event = eventOf(ended);
        assert.deepEqual([event.title, event.kick, event.action, event.thumb], ['Example was live · 15 min','Ended','Visit channel',null]);
        assert.match(cardHtml(event), /oc-ev--ended oc-ev--nopic/);
        assert.doesNotMatch(cardHtml(event), /oc-ev-live/);
        assert.equal(pictured.live_card?.live, true, 'the original picture identity is unchanged');
        for (const row of unknown) assert.equal(row.live_card, undefined, `no proved legacy identity: ${row.id}`);
        assert.equal(listed.length, 8);
        const boundary = line(11, { timestamp: '2026-12-15 23:59:59', thumb: '' });
        await cards.attach([boundary]);
        assert.equal(boundary.live_card?.live, false, 'one second before the cutoff is eligible');
        failLegacy = true;
        const failed = line(1), unaffected = line(2, { thumb: `${prefix}/api/thumbnails/first-102.jpg` });
        await cards.attach([failed, unaffected]);
        failLegacy = false;
        assert.equal(failed.live_card, undefined, 'missing receipt lookup is not an ended state');
        assert.equal(unaffected.live_card?.live,true,'ordinary pictured state survives a legacy lookup error');
        // A later broadcast has its own older, pictureless card. It must not revive the previous broadcast.
        await stream(201, 4, 0, '2026-12-15 12:00:00', '2026-12-15 12:15:00');
        await stream(202, 4, 1, '2026-12-15 12:20:00');
        const itsCard = line(10, { timestamp: '2026-12-15 12:21:00' });
        await receipt(10, 202);
        await pg.query('INSERT INTO chat_messages VALUES ($1,NULL,$2,1,\'system\',0,$3,NULL)', [itsCard.id, itsCard.metadata, itsCard.timestamp]);
        const previous = line(9, { thumb: `${prefix}/api/thumbnails/first-201.jpg` });
        await cards.attach([previous]);
        assert.equal(previous.live_card?.live, false, 'distinct later broadcast has its own card');
        // The later stream's own card cannot be read: that is not proof it has none. The ended broadcast must not
        // take the later stream in as its resumed part and turn live again (no Watch into a stream that ended).
        failLegacy = true;
        const unread = line(9, { thumb: `${prefix}/api/thumbnails/first-201.jpg` });
        await cards.attach([unread]);
        failLegacy = false;
        assert.equal(unread.live_card?.live, false, 'a failed later lookup does not revive the ended broadcast');
        assert.equal(unread.live_card.seconds, 900);
        // Two receipts name the later line: it is unresolved, not absent, so the chain stops there as well.
        await stream(301, 9, 0, '2026-12-15 12:00:00', '2026-12-15 12:15:00');
        await stream(302, 9, 1, '2026-12-15 12:20:00');
        await stream(303, 10, 1, '2026-12-15 12:20:00');
        const twoReceipts = line(12, { timestamp: '2026-12-15 12:21:00' });
        await receipt(12, 302);
        await receipt(12, 303);
        await pg.query('INSERT INTO chat_messages VALUES ($1,NULL,$2,1,\'system\',0,$3,NULL)', [twoReceipts.id, twoReceipts.metadata, twoReceipts.timestamp]);
        const before = line(13, { thumb: `${prefix}/api/thumbnails/first-301.jpg` });
        await cards.attach([before]);
        assert.equal(before.live_card?.live, false, 'an ambiguous later card is not read as no card');
        // Control: a later stream with truly no card of its own is still the broadcast's resumed part.
        await stream(401, 11, 0, '2026-12-15 12:00:00', '2026-12-15 12:15:00');
        await stream(402, 11, 1, '2026-12-15 12:20:00');
        const resumed = line(14, { thumb: `${prefix}/api/thumbnails/first-401.jpg` });
        await cards.attach([resumed]);
        assert.equal(resumed.live_card?.live, true, 'a resumed part with no card keeps the broadcast live');
        if (process.argv.includes('--chrome')) await mounted(event);
        console.log('legacy-no-picture-live-cards: exact identity, ordinary state, renderer, unknown controls and separate broadcast passed');
    } finally { await pg.close(); }
})().catch(e => { console.error(e); process.exitCode=1; });
