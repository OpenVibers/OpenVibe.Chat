'use strict';
// The Vibe answer's own supplied company sentence, not a claim inferred from its
// provider, model or answer text. Exercise the exact HTML and DOM renderers with
// fictional display data, without starting Chat or contacting any service.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const thread = require('openvibe-shared/thread');
const md = require('../public/web/vibe-md.js');
const h = require('openvibe-shared/browser-harness');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
function section(text, start, end) {
    const a = text.indexOf(start), b = text.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a, 'renderer is present');
    return text.slice(a, b);
}
const server = read('server/web/vibe-pages.js');
const layout = read('server/web/layout.js');
const esc = vm.runInNewContext(section(layout, 'const esc = ', '\n') + '\nesc');
const renderers = vm.runInNewContext(section(server, 'function acts(', '// Read aloud')
    + section(server, '/** Vibe\'s answer:', '// The composer\'s modes')
    + '\n({turnsOf,compareOf})', {
    esc, thread, md, resultChips: () => '', how: { chips: () => '', html: () => '' },
});
const sentence = 'Fictional company: retains & reviews <sample> for 30 days.';
const message = { id: 1, ai_member_id: 1, message: 'Example answer.', company_says: sentence };
const expected = 'Company says: ' + sentence;
const marker = 'class="vb-company-says"';
const ssr = m => renderers.turnsOf([m], null, new Map()).join('');
const html = ssr(message);
assert.ok(html.includes(marker), 'a supplied company sentence must appear under the actual server-rendered Vibe answer');
assert.ok(html.includes('Company says: Fictional company: retains &amp; reviews &lt;sample&gt; for 30 days.'));
for (const value of [undefined, null, '', '  ', {}, 7]) {
    assert.ok(!ssr({ ...message, company_says: value }).includes(marker), 'absent or nontext company sentence changes nothing');
}
const compare = a => renderers.compareOf({ id: 2 }, [{ model: 'fictional', status: 'finished', text: 'Compare answer', ...a }]);
assert.ok(compare({ company_says: sentence }).includes(marker));
assert.ok(!compare({ company_says: sentence, status: 'failed' }).includes(marker));
assert.ok(!compare({ company_says: null }).includes(marker));
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) {
    if (process.env.OV_REQUIRE_BROWSER === '1') throw Error('required Chrome missing');
    console.log('SSR passed; browser skipped (no Chrome)');
    process.exit(0);
}
const client = read('public/web/vibe.js');
const domFunctions = section(client, '// Vibe\'s answer, as the server draws it', '  // "How Vibe did this"');
const css = fs.readFileSync(path.join(path.dirname(require.resolve('openvibe-shared/thread')), 'thread.css'), 'utf8') + read('public/web/vibe.css');
(async () => {
    const browser = await h.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND'] });
    try {
        for (const width of [390, 1280]) for (const theme of ['light', 'dark']) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 844 });
            try {
                const colors = theme === 'light' ? 'background:#fafafa;color:#202020;--oc-muted:#444' : 'background:#111;color:#eee;--oc-muted:#ccc';
                const fixture = '<html data-ov-motion="off"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src \'unsafe-inline\'"><meta name="viewport" content="width=device-width,initial-scale=1"><style>*{box-sizing:border-box}body{margin:0;' + colors + '}' + css + '</style><ol class="ovt-thread">' + html + '</ol><div class="ovt-thread"><div class="ovt-reply" id="live"></div></div></html>';
                await page.goto('data:text/html,' + encodeURIComponent(fixture));
                const got = await page.evaluate(`(() => {
                    const el=(tag,cls,text)=>{const e=document.createElement(tag);if(cls)e.className=cls;if(text!=null)e.textContent=text;return e};
                    const MD=null, room=null; ${domFunctions}
                    const live=document.querySelector('#live');
                    const stat=()=>[...live.querySelectorAll('.vb-company-says')].map(e=>e.textContent);
                    fillAnswer(live,${JSON.stringify(message)});const first=stat();
                    fillAnswer(live,${JSON.stringify({...message, company_says:'Another company sentence.'})});const second=stat();
                    fillAnswer(live,${JSON.stringify({...message, company_says:null})});const absent=stat();
                    fillAnswer(live,${JSON.stringify({...message, company_says:'Sample'.repeat(100)})});
                    const documentOverflow=document.documentElement.scrollWidth>innerWidth;
                    const panel=el('section'); const body=el('div'); panel.appendChild(body); live.appendChild(panel);
                    companySaysUnder(body,${JSON.stringify(message)});
                    companySaysUnder(body,${JSON.stringify({...message, company_says:'Another company sentence.'})});
                    const compareText=[...panel.querySelectorAll('.vb-company-says')].map(e=>e.textContent);
                    companySaysUnder(body,{});
                    return {first,second,absent,documentOverflow,compareText,compareAbsent:panel.querySelectorAll('.vb-company-says').length,server:document.querySelector('ol .vb-company-says').textContent,hasSample:!!document.querySelector('ol sample')};
                })()`);
                assert.deepEqual(got.first,[expected]);
                assert.deepEqual(got.second,['Company says: Another company sentence.']);
                assert.deepEqual(got.absent,[]);
                assert.equal(got.server,expected);
                assert.equal(got.hasSample,false);
                assert.equal(got.documentOverflow,false, JSON.stringify({width,theme,...got}));
                assert.deepEqual(got.compareText,['Company says: Another company sentence.']);
                assert.equal(got.compareAbsent,0);
            } finally { await page.close(); await context.dispose(); }
        }
    } finally { await browser.close(); }
    console.log('Vibe supplied company sentence: SSR controls + 4 offline Chrome layout/DOM cells passed');
})().catch(e => { console.error(e); process.exitCode = 1; });
