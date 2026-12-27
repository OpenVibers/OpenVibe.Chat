'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { ICONS } = require('../../server/web/icons');
const { globalToolbar } = require('../../server/web/global-toolbar');

async function start() {
    const toolbar = globalToolbar({ me: { display_name: 'Alex', subject_id: 'fixture-user' }, insight: { state: 'off' } });
    const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="/chat.css"><link rel="stylesheet" href="/chat-shell.css">
<style>main{padding:16px}#icon-controls{display:grid;grid-template-columns:repeat(auto-fit,minmax(65px,1fr));gap:12px;margin-top:32px}#icon-controls small{display:block;font-size:11px}.oc-snip{position:relative;width:60px;height:50px;margin-top:24px}</style></head><body>
<main class="oc-col-main">${toolbar}<section id="icon-controls">${Object.entries(ICONS).map(([name, drawing]) => `<div><button id="icon-${name}" class="oc-icon-btn" aria-label="${name}">${drawing}</button><small>${name}</small></div>`).join('')}</section>
<div class="oc-snip"><button class="oc-icon-btn" aria-label="Copy">${ICONS.copy}</button></div></main></body></html>`;
    const server = http.createServer((req, res) => {
        if (req.url === '/') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(html); }
        const file = { '/chat.css': 'chat.css', '/chat-shell.css': 'chat-shell.css' }[req.url];
        if (file) { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(fs.readFileSync(path.join(__dirname, '../../public/web', file))); }
        res.writeHead(404); res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    return { url: 'http://127.0.0.1:' + server.address().port + '/', close: () => new Promise(resolve => server.close(resolve)) };
}
module.exports = { start };
