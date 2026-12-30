'use strict';
// The actual Chat feed and both of its client scripts, inside a short iframe, with the real Shared assets: a person's
// card for every role and scope, in both themes. One width per file (FILES) so each stays well inside the runner's 60 s:
// all 24 cases in one file took the whole minute on CI under load (12-28, main at 2b95cb11).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const chrome = require('openvibe-shared/browser-harness');
const { globalMessage } = require('../../server/web/pages');
const WEB = path.join(__dirname, '..', '..', 'public', 'web');
const SHARED = path.dirname(require.resolve('openvibe-shared/package.json'));
// Which file runs which width; global-person-card-shared-split.test.js checks the files together run every case once.
const FILES = { 'global-person-card-shared-390-chrome': 390, 'global-person-card-shared-1280-chrome': 1280 };
const WIDTHS = [390, 1280], THEMES = ['light', 'dark'];
// [view, viewer, the Chat actions the card offers there]
const CASES = [
    ['global', 'mod', ['Mention']], ['standalone', 'mod', ['Mention', 'Ban from this room', 'Delete their recent messages']],
    ['channel', 'mod', ['Mention', 'Timeout', 'Delete their recent messages']],
    ['standalone', 'user', ['Mention']], ['channel', 'user', ['Mention']], ['global', 'guest', []],
];
const casesOf = width => THEMES.flatMap(theme => CASES.map(([view, viewer]) => `${width}px ${theme} ${view} / ${viewer}`));
const person = n => 'usr_' + String(n).padStart(26, '0');
const VIEWER = person(1), BOB = person(2), RELAY = person(3);
// A displayed message can be older than a username change. The card must use its retained subject.
const FORMER_HANDLE = 'old_bob';
const stamp = new Date().toISOString();
const author = (id, user, subject, username, rest = {}) => ({
    id, user_id: user, subject, username, display_name: username, timestamp: stamp, message: 'A fixture line', ...rest
});
const rows = [
    author(9, 1, VIEWER, 'Viewer'),
    author(10, 2, BOB, FORMER_HANDLE, {
        stream_id: 901, stream_channel: 'fixture', stream_channel_name: 'Fixture room', source_stream_title: 'The show',
        stream_channel_subject: RELAY, channel_user_id: 2, source_is_live: true,
    }),
    author(11, null, null, '[RobotStreamer] Guest', { source_platform: 'rs' }),
];
const sharedFiles = new Set(['ov-user.js', 'ov-user.css', 'user-card.js', 'ov-window.js', 'ov-window.css', 'ov-float.js', 'ov-float.css', 'ov-glyphs.js', 'ov-glyphs.css']);
const webFiles = new Set(['chat.js', 'chat-shell.js', 'chat.css', 'chat-shell.css', 'chat-history.js']);
function page(view, theme, viewer) {
    const account = viewer !== 'guest';
    const role = viewer === 'mod' ? 'mod' : 'member';
    const mod = role === 'mod';
    const room = view !== 'global';
    const config = {
        view: room ? 'room' : 'global', room: room ? 'fixture' : undefined, latest: 11, me: account ? 1 : null,
        signedIn: account, historyMore: false, moderate: mod, post: account, roomBan: mod && view === 'standalone',
        commandServer: view === 'channel' ? 'fixture-server' : null, role,
    };
    const history = room ? rows.concat(
        Array.from({length: 11}, (_, i) => author(20 + i, 2, BOB, 'Bob')),
        [author(31, 2, BOB, 'Bob', {timestamp: new Date(Date.now() - 6 * 60_000).toISOString()})]
    ) : rows;
    return `<!doctype html><html data-theme="${theme}" data-ov-motion="off"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/web/chat.css">
<link rel="stylesheet" href="/web/chat-shell.css"><div class="oc-app" data-oc-app>
<main class="oc-col-main" id="fixture-room" style="height:200px;overflow:hidden">
<span id="oc-live" hidden></span><ol id="oc-feed" class="oc-feed${room ? ' oc-room-feed' : ''}">
<li id="oc-history-state" hidden></li>${history.map(globalMessage).join('')}</ol>
${account ? '<form id="oc-compose" action="/send"><textarea id="oc-input"></textarea></form>' : ''}
</main></div>
<script>
window.__OV_PAGE={chat:${JSON.stringify(config)}};
document.cookie='ov_token=${account ? viewer + '-fixture' : ''}; path=/';
const nativeFetch = window.fetch.bind(window);
window.fetch = (input, init) => {
    if (String(input).startsWith('https://openvibe.network/api/v1/people/') || String(input).startsWith('https://openvibe.network/api/users/')) {
        return nativeFetch(new URL(input).pathname, init);
    }
    return nativeFetch(input, init);
};
</script>
<script src="/shared/user-card.js"></script><script src="/shared/ov-user.js"></script><script src="/shared/ov-glyphs.js"></script>
<script src="/web/chat-history.js"></script><script src="/web/chat.js"></script><script src="/web/chat-shell.js"></script></html>`;
}
// The Chat fixture and the Network card API it reads; state keeps which cards were asked for, and with which token.
function serve({ reads, subjectReads }, req, res) {
    const url = new URL(req.url, 'http://fixture');
    const theme = url.searchParams.get('theme') === 'light' ? 'light' : 'dark';
    const viewer = url.searchParams.get('viewer');
    if (['/global', '/standalone', '/channel'].includes(url.pathname)) {
        res.setHeader('Content-Type', 'text/html');
        return res.end(page(url.pathname.slice(1), theme, viewer));
    }
    const [dir, file] = url.pathname.split('/').slice(1);
    if ((dir === 'shared' && sharedFiles.has(file)) || (dir === 'web' && webFiles.has(file))) {
        const f = path.join(dir === 'shared' ? SHARED : WEB, file);
        if (fs.existsSync(f)) {
            res.setHeader('Content-Type', file.endsWith('.js') ? 'application/javascript' : 'text/css');
            return res.end(fs.readFileSync(f));
        }
    }
    const pinned = /^\/api\/users\/(usr_\w+)\/card$/.exec(url.pathname);
    if (pinned && [VIEWER, BOB].includes(pinned[1])) {
        const subject = pinned[1];
        subjectReads.push(subject);
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ user: { username: subject === BOB ? 'bob' : 'viewer', subject_id: subject } }));
    }
    const lookup = /^\/api\/v1\/people\/(\w+)\/card$/.exec(url.pathname);
    if (lookup) {
        const who = lookup[1].toLowerCase(), token = req.headers.authorization || '';
        reads.push([who, token]);
        const actions = token && who === 'bob' ? [
            // Network #1528: links carry both display handle and the stable subject.
            { id: 'message', label: 'Message', href: 'https://openvibe.chat/messages/new?to=bob&subject=' + BOB },
            { id: 'call', label: 'Call', href: 'https://openvibe.chat/messages/new?to=bob&subject=' + BOB + '&call=1' },
            { id: 'add-friend', label: 'Add friend', method: 'POST', path: '/api/v1/me/friends/' + BOB },
            ...(token === 'Bearer mod-fixture' ? [{ id: 'staff-person', label: 'In admin', href: 'https://openvibe.network/admin#users?search=bob' }] : []),
        ] : [];
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ username: who, display_name: who === 'bob' ? 'Bob' : 'Viewer', subject_id: who === 'bob' ? BOB : VIEWER, actions }));
    }
    res.statusCode = 404; res.end();
}
const inChat = expr => `(() => { const w = window, d = document; return (${expr}); })()`;
const selector = '[data-ov-window="ov-user-card"]:not(.is-out)';
const snapshot = inChat(`(() => {
    const panel = d.querySelector(${JSON.stringify(selector)});
    if (!panel || !panel.querySelector('.ovu-name')) return null;
    const site = [...panel.querySelectorAll('.ovu-here button')];
    const network = [...panel.querySelectorAll('.ovu-more a, .ovu-more button')];
    const controls = [...site, ...network];
    const box = panel.getBoundingClientRect(); let reach = true;
    for (const button of controls) {
        button.scrollIntoView({ block:'nearest' });
        const r = button.getBoundingClientRect();
        reach = reach && r.width > 0 && r.top >= 0 && r.bottom <= w.innerHeight + 1;
    }
    return {
        frame: [w.innerWidth, w.innerHeight], inside: box.left >= 0 && box.top >= 0 && box.right <= w.innerWidth && box.bottom <= w.innerHeight + 1,
        sheet: panel.classList.contains('is-sheet'), reach, outsideRoom: panel.parentNode === d.body,
        name: panel.querySelector('.ovu-name')?.textContent, site: site.map(x => x.textContent), network: network.map(x => x.textContent),
        networkLinks: network.filter(x => x.tagName === 'A').map(x => [x.textContent, x.getAttribute('href')]), where: panel.querySelector('.ovu-where')?.textContent,
        mentionGlyph: !!panel.querySelector('.ovu-here [data-ov-icon="at"] svg'),
        legacy: d.querySelectorAll('.oc-pcard,#openvibe-usercard-overlay').length,
        cardCount: d.querySelectorAll(${JSON.stringify(selector)}).length,
    };
})()`);
const run = (label, width, { reads, subjectReads }, server) => (async () => {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    // Separate HTTP origins: test the frame without granting the host DOM access to Chat.
    const host = http.createServer((req, res) => {
        const found = /^\/host\?view=(global|standalone|channel)&theme=(light|dark)&viewer=(guest|mod|user)$/.exec(req.url);
        if (!found) { res.statusCode = 404; return res.end(); }
        const [, view, theme, viewer] = found;
        res.setHeader('Content-Type', 'text/html');
        return res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0}iframe{width:100%;height:260px;display:block;border:0}</style><iframe title="OpenVibe.Chat" src="${base}/${view}?theme=${theme}&amp;viewer=${viewer}"></iframe>`);
    });
    await new Promise(resolve => host.listen(0, '127.0.0.1', resolve));
    const hostBase = 'http://127.0.0.1:' + host.address().port;
    assert.notEqual(base, hostBase);
    const browser = await chrome.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
    const ran = [];
    try {
        for (const theme of THEMES) {
            const ctx = await browser.newContext();
            const pg = await chrome.openPage(browser, ctx, { width, height: 844, block: ['https://*/*'] });
            try {
                for (const [view, viewer, site] of CASES) {
                    const scenario = `${width}px ${theme} ${view} / ${viewer}`;
                    if (process.env.OV_PERSON_CARD_TRACE) console.log(scenario);
                    await pg.goto(`${hostBase}/host?view=${view}&theme=${theme}&viewer=${viewer}`, { quietMs: 150, maxMs: 4000 });
                    if (process.env.OV_PERSON_CARD_TRACE) console.log('  loaded');
                    assert.equal(await pg.evaluate("document.querySelector('iframe').contentDocument === null"), true, 'the host cannot inspect Chat');
                    const { frameTree } = await pg.send('Page.getFrameTree');
                    const chatFrame = frameTree.childFrames.find(({ frame }) => frame.url.startsWith(base + '/')).frame;
                    const { executionContextId } = await pg.send('Page.createIsolatedWorld', { frameId: chatFrame.id, worldName: 'person-card-test' });
                    const readFrame = async expression => {
                        const res = await pg.send('Runtime.evaluate', { expression, contextId: executionContextId, returnByValue: true, awaitPromise: true }, 4000);
                        assert.ok(!res.exceptionDetails, res.exceptionDetails?.exception?.description);
                        return res.result.value;
                    };
                    await chrome.eventually(async () => assert.equal(await readFrame(inChat("d.documentElement.classList.contains('oc-js') && d.readyState === 'complete'")), true));
                    await readFrame(inChat("d.querySelector('[data-id=\"10\"] a.oc-name').click()"), 4000);
                    if (process.env.OV_PERSON_CARD_TRACE) console.log('  clicked');
                    let state;
                    await chrome.eventually(async () => {
                        state = await readFrame(snapshot);
                        assert.ok(state?.inside && state?.reach, scenario + ': ' + JSON.stringify(state));
                    });
                    if (process.env.OV_PERSON_CARD_TRACE) console.log('  measured');
                    assert.deepEqual(state.frame, [width, 260]);
                    assert.equal(state.name, 'Bob', "the old message handle cannot redirect the subject's card");
                    assert.equal(state.sheet, width === 390);
                    assert.deepEqual(state.site, site);
                    assert.equal(state.mentionGlyph, site.includes('Mention'));
                    assert.equal(state.cardCount, 1);
                    assert.equal(state.legacy, 0);
                    assert.ok(state.outsideRoom);
                    if (view === 'global') assert.equal(state.where, 'in Fixture room');
                    assert.deepEqual(state.network, viewer === 'guest' ? [] : ['Message', 'Call', 'Add friend', ...(viewer === 'mod' ? ['In admin'] : [])]);
                    if (viewer !== 'guest') {
                        const links = new Map(state.networkLinks);
                        const message = new URL(links.get('Message')), call = new URL(links.get('Call'));
                        assert.equal(message.origin + message.pathname, 'https://openvibe.chat/messages/new');
                        assert.equal(call.origin + call.pathname, message.origin + message.pathname);
                        assert.deepEqual([...message.searchParams.entries()], [['to', 'bob'], ['subject', BOB]]);
                        assert.deepEqual([...call.searchParams.entries()], [['to', 'bob'], ['subject', BOB], ['call', '1']]);
                    }
                    if (view !== 'global' && viewer === 'mod') {
                        await readFrame(inChat(`[...d.querySelectorAll('.ovu-here button')].find(b => b.textContent === 'Delete their recent messages').click()`));
                        assert.equal(await readFrame(inChat("d.querySelector('dialog.oc-person-action[open] p')?.textContent")), 'Delete 10 shown messages by @bob from the last five minutes in this room?');
                        await readFrame(inChat("d.querySelector('dialog.oc-person-action[open] button').click()"));
                        await chrome.eventually(async () => assert.equal(await readFrame(inChat("!d.querySelector('dialog.oc-person-action')")), true));

                    }
                    if (view === 'global' && viewer === 'mod') {
                        await readFrame(inChat("d.querySelector('.ovu-here button').click()"));
                        assert.equal(await readFrame(inChat("d.querySelector('#oc-input').value")), '@bob ');
                        await readFrame(inChat("d.querySelector('[data-id=\"9\"] a.oc-name').click()"));
                        await chrome.eventually(async () => assert.equal(await readFrame(inChat("d.querySelector('.ovu-name')?.textContent")), 'Viewer'));
                        assert.equal(await readFrame(inChat("d.querySelectorAll('.ovu-here button').length")), 0, 'never show Chat actions on yourself');
                        await readFrame(inChat("d.querySelector('[data-id=\"11\"] button.oc-relay-name').click()"));
                        await chrome.eventually(async () => assert.equal(await readFrame(inChat("d.querySelector('.oc-pcard--relay .oc-pcard-hide')?.textContent")), 'Hide their lines'));
                    }
                    ran.push(scenario);
                }
            } finally { await pg.close(); await ctx.dispose(); }
        }
        assert.ok(subjectReads.includes(BOB), 'the rendered stable subject was resolved');
        assert.ok(!reads.some(([who]) => who === FORMER_HANDLE), 'the stale handle was never looked up');
        assert.ok(reads.some(([who, token]) => who === 'bob' && token === 'Bearer mod-fixture'));
        assert.ok(reads.some(([who, token]) => who === 'bob' && token === 'Bearer user-fixture'));
        assert.ok(reads.some(([who, token]) => who === 'bob' && !token));
        assert.deepEqual(ran, casesOf(width), label + ' ran each of its planned cases');
        console.log(label + ': ' + ran.length + ' framed ' + width + 'px theme/role/scope combinations passed (no moderation or audio calls sent)');
    } finally {
        await browser.close();
        await Promise.all([server, host].map(app => new Promise(resolve => { app.close(resolve); app.closeAllConnections(); })));
    }
})().catch(err => { console.error(err); process.exitCode = 1; });

// One test file: its width from FILES, both themes and every case.
function runPersonCardFile(filename) {
    const label = path.basename(filename, '.test.js');
    const width = FILES[label];
    assert.ok(width, label + ' is not in FILES of test/helpers/global-person-card-shared-chrome.js');
    if (process.env.OV_SKIP_BROWSER === '1' || !chrome.findChrome()) {
        console.log(label + ': skipped (needs Chrome)');
        return;
    }
    const state = { reads: [], subjectReads: [] };
    return run(label, width, state, http.createServer((req, res) => serve(state, req, res)));
}

module.exports = { FILES, WIDTHS, THEMES, CASES, casesOf, runPersonCardFile };
