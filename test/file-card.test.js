'use strict';
// A file in chat says what it is (plan "Files everywhere", step E1): a message's file that is not a picture, a video or
// a sound is the network's file card (openvibe-shared/ov-files.js, file-view@1) instead of Chat's own link. One file is
// a card (its kind, its size, Download and what to do next), several are lines; the server and the browser draw the
// same markup from public/web/file-card.js; pictures, videos and sounds keep Chat's own markup exactly.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ui = require('../server/web/ui');
const refs = require('../server/rooms/attachments');
const fileCard = require('../public/web/file-card');
const OVFiles = require('openvibe-shared/ov-files');
const { renderPage } = require('../server/web/layout');

const row = (name, mime, size, kind, extra) => refs.publicReference(Object.assign({ attachment_id: 'att_01ARZ3NDEKTSV4RRFFQ69G5FAV', name, mime, size_bytes: size, kind, url: `https://openvibe.media/a/x/${name}` }, extra));
const csv = row('signups.csv', 'text/csv', 12400, 'file');

// One file: the card, with its kind and size from the first paint and nothing that moves when the inside arrives.
const one = ui.messageAttachments({ media_attachments: [csv] });
assert.match(one, /^<div class="oc-attach"><figure class="ovfv ovfv-card" data-ovfv data-kind="table"/, 'one file is a card');
assert.match(one, /<h4 class="ovfv-name"><a href="https:\/\/openvibe\.media\/a\/x\/signups\.csv">signups\.csv<\/a><\/h4><span class="ovfv-meta">Table · 12 KB<\/span>/, 'it says its name, its kind and its size');
assert.match(one, /download="signups\.csv"/, 'it can be downloaded');
assert.match(one, /href="https:\/\/csv\.openvibe\.tools\/"[^>]*><i data-ov-icon="table"[^>]*><\/i><span>Open in the CSV tool<\/span>/, 'it offers what to do next, with our own glyphs');
assert.doesNotMatch(one, /oc-attach-file/, 'no longer Chat\'s own link');

// What next: Shared's list, only places with an address, and the file's own address never handed on.
assert.ok(csv.next.length >= 2 && csv.next.every((n) => /^https:\/\//.test(n.href) && !n.href.includes('openvibe.media')), JSON.stringify(csv.next));
assert.ok(!csv.next.some((n) => n.label === 'Send in Chat'), 'a step without an address is left out');

// Several files: a line each.
const pdf = row('audit.pdf', 'application/pdf', 99999, 'file');
const two = ui.messageAttachments({ media_attachments: [csv, pdf] });
assert.strictEqual((two.match(/class="ovfv-line"/g) || []).length, 2, 'several files are lines');
assert.match(two, /data-kind="pdf"[\s\S]*PDF · 98 KB/);

// Kinds by type, and by name when the type says nothing.
assert.deepStrictEqual(['application/json', 'application/zip', 'text/markdown', 'text/plain', 'application/x-msdownload'].map((t) => fileCard.kindOf({ media_type: t })), ['tree', 'archive', 'markdown', 'text', 'binary']);
assert.strictEqual(fileCard.kindOf({ media_type: 'application/octet-stream', name: 'Q4.XLSX' }), 'table');
assert.strictEqual(fileCard.kindOf({ media_type: 'application/octet-stream', name: 'notes.log' }), 'log');
assert.strictEqual(fileCard.kindOf({ media_type: 'text/plain', name: 'deploy.log' }), 'log', 'plain text: the name decides');

// Pictures, videos and sounds: exactly Chat's own markup, as before.
const pic = row('beach.jpg', 'image/jpeg', 10, 'image');
const video = row('clip.mp4', 'video/mp4', 10, 'video', { playback_url: 'https://openvibe.media/a/x/clip.web.mp4', playback_ready: 1, duration_s: 75, width: 640, height: 360 });
const sound = row('voice.ogg', 'audio/ogg', 10, 'audio');
assert.strictEqual(pic.next, undefined, 'a picture gets no file actions');
assert.strictEqual(ui.messageAttachments({ media_attachments: [pic, video, sound] }), `<div class="oc-attach">${[pic, video, sound].map(ui.mediaAttachment).join('')}</div>`);
assert.match(ui.messageAttachments({ media_attachments: [pic, csv] }), /oc-attach-image[\s\S]*ovfv-card/, 'a picture and one file: the picture, then the file\'s card');

// Only Media's bytes are ever named; every string is data.
assert.strictEqual(ui.messageAttachments({ media_attachments: [Object.assign({}, csv, { url: 'https://evil.example/a/x.csv' })] }), '');
const sly = ui.messageAttachments({ media_attachments: [row('<img src=x onerror=alert(1)>.csv', 'text/csv', 5, 'file')] });
assert.doesNotMatch(sly, /<img src=x/, 'a name is text');

// The browser draws the same markup from the same module (chat.js), falling back to the plain link without it.
assert.strictEqual(fileCard.html([csv], OVFiles.draw, ui.mediaUrl), one.replace(/^<div class="oc-attach">|<\/div>$/g, ''));
const chatJs = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
assert.match(chatJs, /cards\.html\(items, window\.OVFiles\.draw, mediaUrl\)/, 'chat.js draws live messages\' files with file-card.js');
assert.match(chatJs, /if \(!url \|\| \(cards && !cards\.played\(a\)\)\) return;/, 'and leaves them out of its own markup');

// The page links the card's look (readable without script) and its script; a PDF may show its pages from Media.
const page = renderPage({ config: { web: { baseUrl: 'https://openvibe.chat' } }, actor: { kind: 'anonymous' }, robots: 'noindex', path: '/', body: `<ul><li class="oc-msg">${one}</li></ul>` });
assert.match(page, /<link rel="stylesheet" href="\/shared\/ov-files\.css[^"]*">/);
assert.match(page, /<script src="\/shared\/ov-files\.js[^"]*" defer><\/script>\n<script src="\/web\/file-card\.js\?v=[0-9a-f]{10}" defer><\/script>/);
const plain = renderPage({ config: { web: { baseUrl: 'https://openvibe.chat' } }, actor: { kind: 'anonymous' }, robots: 'noindex', path: '/', body: '<p>Nothing here</p>' });
assert.doesNotMatch(plain, /ov-files\.js/, 'a page without files or chat.js does not load it');
const { contentSecurityPolicy } = require('../server/web/layout');
assert.match(contentSecurityPolicy(''), /frame-src [^;]* https:\/\/openvibe\.media /);

console.log('file-card: a chat file is the network\'s file card; pictures, videos and sounds as before');
