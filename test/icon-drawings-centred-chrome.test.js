'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const h = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { start } = require('./helpers/icon-controls');

(async () => {
    const fixture = await start();
    let browser;
    try {
        browser = await h.launch({});
        for (const width of [390, 1280]) for (const theme of ['dark', 'light']) {
            const context = await browser.newContext();
            const page = await h.openPage(browser, context, { width, height: 1100 });
            try {
                await page.goto(fixture.url);
                const variables = BUILTIN_THEMES.find(t => t.id === (theme === 'light' ? 'paper' : 'vibe')).variables;
                await page.evaluate(`for(const [key,value] of Object.entries(${JSON.stringify(variables)})) document.documentElement.style.setProperty(key,value); document.documentElement.dataset.themeMode='${theme}';`);
                const measure = async state => {
                    const errors = await page.evaluate(`(() => {
                        const errors=[];
                        for(const svg of document.querySelectorAll('.oc-icon-btn > svg')) {
                            const button=svg.parentElement, box=button.getBoundingClientRect();
                            if(!box.width || !box.height) continue;
                            const ink=svg.getBBox(), matrix=svg.getScreenCTM();
                            const centre=new DOMPoint(ink.x+ink.width/2,ink.y+ink.height/2).matrixTransform(matrix);
                            const dx=centre.x-(box.left+box.width/2),dy=centre.y-(box.top+box.height/2);
                            if(Math.abs(dx)>1 || Math.abs(dy)>1) errors.push({label:button.getAttribute('aria-label'),dx,dy});
                        }
                        return errors;
                    })()`);
                    assert.deepEqual(errors, [], width + ' ' + theme + ' ' + state + ': the drawing stays centred in its control');
                };
                await measure('default');
                await page.send('DOM.enable'); await page.send('CSS.enable');
                const { root } = await page.send('DOM.getDocument');
                const { nodeIds } = await page.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '.oc-icon-btn' });
                for (const state of ['hover', 'focus', 'active']) {
                    for (const nodeId of nodeIds) await page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [state] });
                    await measure(state);
                }
                for (const nodeId of nodeIds) await page.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] });
                await page.evaluate("document.querySelector('.oc-insight').open=true; document.querySelector('#icon-working').setAttribute('aria-busy','true')");
                await measure('open and busy');
                if (process.env.ICON_AUDIT_EVIDENCE) {
                    fs.mkdirSync(process.env.ICON_AUDIT_EVIDENCE, { recursive: true });
                    const { data } = await page.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
                    fs.writeFileSync(path.join(process.env.ICON_AUDIT_EVIDENCE, `chat-controls-${width}-${theme}.png`), Buffer.from(data, 'base64'));
                }
            } finally { await page.close(); await context.dispose(); }
        }
        console.log('Chat control drawings remain centred at both widths, in both themes and interaction states');
    } finally { if (browser) await browser.close(); await fixture.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
