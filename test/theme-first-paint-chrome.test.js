'use strict';
// Actual Chat HTML, ordinary anonymous fixture only. No app or account services booted; only the public theme assets run.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const h = require('openvibe-shared/browser-harness');
const serve = require('openvibe-shared/serve');
const { KEYS } = require('openvibe-shared/look-boot');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { renderPage, legalPages } = require('../server/web/layout');
let season;
try { season = require('openvibe-shared/theme-season'); } catch (err) {
    if (err.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED' && err.code !== 'MODULE_NOT_FOUND') throw err;
    console.log('theme-first-paint-chrome: skipped (old Shared, guarded head tested separately)'); process.exit(0);
}
if (process.env.OV_SKIP_BROWSER === '1' || !h.findChrome()) { console.log('theme-first-paint-chrome: skipped (no Chrome)'); process.exit(0); }
const day = new Date(), dayCss = season.css(day);
const rgb = c => `rgb(${[1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16)).join(', ')})`;
const wantSeason = { accent: /--accent:([^;]+)/.exec(dayCss)[1], bg: rgb(/--bg-primary:([^;]+)/.exec(dayCss)[1]) };
const paper = BUILTIN_THEMES.find(t => t.id === 'paper');
const vibe = BUILTIN_THEMES.find(t => t.id === 'vibe');
const wantPaper = { accent: paper.variables['--accent'], bg: rgb(paper.variables['--bg-primary']) };
const config = { web: { baseUrl: 'https://openvibe.chat' } };
const app = express(), HOLD = 1500;
let hold = false;
// Only actual CSS and the local theme loader can run. The rest of Chat is not part of this fixture.
app.use((req, res, next) => /\.js$/.test(req.path) && !/^\/shared\/theme-(?:first|loader)\.js$/.test(req.path) ? res.status(204).end() : next());
app.get('/shared/theme-loader.js', (req, res, next) => hold ? setTimeout(next, HOLD) : next());
app.use('/shared', serve.handler({ now: () => day }));
app.use('/web', express.static(path.join(__dirname, '../public/web')));
app.get('/blank', (req, res) => res.type('html').send('<!doctype html><title>Blank</title>'));
app.get(['/','/r/fixture','/channel/fixture'], (req, res) => res.type('html').send(renderPage({ config, path: req.path, title: 'Public fixture', robots: 'noindex, follow', body: '<p>Public fixture</p>', footer: 'none', ...(req.path.startsWith('/channel') ? { embedded: true, embedOrigins: [] } : {}) })));
app.get(require('openvibe-shared/legal').PATHS, legalPages());
const probe = `(() => {
    window.fetch = async () => new Response('{}', {status:404});
    window.__writes = [];
    const read = () => {const s = getComputedStyle(document.documentElement); return { accent:s.getPropertyValue('--accent').trim(), bg:s.backgroundColor };};
    requestAnimationFrame(() => {
        window.__first = { ...read(), loader:!!window.OpenVibeThemeLoader };
        const P = CSSStyleDeclaration.prototype, set = P.setProperty, del = P.removeProperty;
        const colours = new Set(${JSON.stringify([...KEYS, 'background', 'color', 'color-scheme'])});
        const mine = (s,k) => s === document.documentElement.style && colours.has(k);
        P.setProperty = function(k,v,p) {if(mine(this,k)) __writes.push('set '+k); return set.call(this,k,v,p);};
        P.removeProperty = function(k) {if(mine(this,k)) __writes.push('remove '+k); return del.call(this,k);};
    });
})();`;
const until = (p, expr) => h.eventually(async () => { if (!(await p.evaluate(expr))) throw new Error(`${expr}: not yet`); }, { timeout: 10000 });
(async () => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((ok, no) => server.once('listening', ok).once('error', no));
    const base = `http://127.0.0.1:${server.address().port}`, tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-first-theme-'));
    let browser;
    try {
        browser = await h.launch({ tmpDir, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
        for (const [width, route, picked] of [[390, '/', false], [390, '/r/fixture', 'paper'], [390, '/channel/fixture', false], [1280, '/terms', 'paper'], [390, '/', 'default']]) {
            const ctx = await browser.newContext(), p = await h.openPage(browser, ctx, {width,height:844});
            try {
                await p.send('Network.setCacheDisabled',{cacheDisabled:true});
                await p.send('Emulation.setCPUThrottlingRate',{rate:4});
                await p.send('Page.addScriptToEvaluateOnNewDocument', { source: "window.fetch = async () => new Response('{}', {status:404});" });
                if (picked) {
                    const theme = picked === 'default' ? vibe : paper;
                    await p.goto(base+'/blank');
                    await p.evaluate(`localStorage.setItem('ov_theme',${JSON.stringify(JSON.stringify({id:theme.id,variables:theme.variables,at:Date.now()}))}); true`);
                    await p.goto(base+route,{maxMs:10000});
                    await until(p,"!!JSON.parse(localStorage.getItem('ov_paint')||'null')?.k");
                    assert.equal(await p.evaluate("JSON.parse(localStorage.getItem('ov_paint')).f"),picked === 'default' ? 0 : 1,'actual loader kept the look');
                }
                hold = true;
                const {identifier} = await p.send('Page.addScriptToEvaluateOnNewDocument',{source:probe});
                try {
                    await p.send('Page.navigate',{url:base+route});
                    await until(p,'!!window.__first');
                    const first = await p.evaluate('window.__first');
                    const wanted = picked === 'paper' ? wantPaper : wantSeason;
                    assert.equal(first.loader,false,`${route}: first frame while loader held`);
                    assert.deepEqual({accent:first.accent,bg:first.bg},wanted,`${route}: the first frame has the actual theme`);
                    await until(p,'!!window.OpenVibeThemeLoader');
                    await new Promise(r=>setTimeout(r,350));
                    const after = await p.evaluate(`({accent:getComputedStyle(document.documentElement).getPropertyValue('--accent').trim(),bg:getComputedStyle(document.documentElement).backgroundColor,writes:window.__writes,wide:document.documentElement.scrollWidth>innerWidth})`);
                    assert.deepEqual({accent:after.accent,bg:after.bg},wanted,`${route}: the finished frame keeps its colours`);
                    assert.deepEqual(after.writes,[],`${route}: no later root colour writes`);
                    assert.equal(after.wide,false,`${route}: no sideways scroll`);
                    console.log(`${width}px ${route} ${picked === 'paper' ? 'Paper' : picked === 'default' ? 'stored default (seasons on)' : season.themeOn(day)}: first ${first.accent}, ${first.bg}; ${after.writes.length} later colour writes`);
                } finally { hold=false; await p.send('Page.removeScriptToEvaluateOnNewDocument',{identifier}); }
            } finally { await p.close(); await ctx.dispose(); }
        }
    } finally { if (browser) await browser.close(); server.close(); fs.rmSync(tmpDir,{recursive:true,force:true}); }
    console.log('theme-first-paint-chrome: 5/5 actual public heads');
})().catch(err=>{ console.error(err); process.exit(1); });
