'use strict';
/**
 * UI notes fixed on 12-16 (Chat):
 *   #993, #1245  Start a server for someone signed out says "Sign in to start a server" and signs them in (the sheet it
 *                pointed at, #oc-new-server, is only there for someone signed in);
 *   #1093        the sign-in page's heading names the page: "Sign in to view your inbox", not "Sign in to continue";
 *   #1506        a server channel's head keeps its buttons together on a phone.
 *   node test/ui-notes-1216.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, suite } = require('./helpers');

const t = suite('ui notes 1216');
let h;
t('boot', async () => { h = await boot(); });

t('#1245: a guest on /servers signs in to start a server', async () => {
    const r = await h.http('GET', '/servers');
    assert.strictEqual(r.status, 200);
    assert.ok(r.text.includes('<a class="oc-button" href="/auth/login?next=%2Fservers%23oc-new-server">Sign in to start a server</a>'), 'the card');
    assert.ok(r.text.includes('<a class="oc-side-find" href="/auth/login?next=%2Fservers%23oc-new-server">'), 'the side link');
    assert.ok(!/href="#oc-new-server"/.test(r.text), 'never an anchor a guest does not have');
});

t('#1093: the sign-in page names what it opens', async () => {
    const r = await h.http('GET', '/inbox', { headers: { accept: 'text/html' } });
    assert.match(r.text, /<h1>Sign in to view your inbox<\/h1>/);
});

t('#993 and #1506 in the source', async () => {
    const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
    assert.ok(pages.includes("${signedIn ? 'Start a server' : 'Sign in to start a server'}"), "Chat's front page");
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat-shell.css'), 'utf8');
    assert.match(css, /\.oc-col-main > \.oc-chan-head > \.oc-chan-tools \{ display: inline-flex; flex-wrap: nowrap;/);
});

t.run();
