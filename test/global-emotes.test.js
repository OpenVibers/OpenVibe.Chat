'use strict';
/**
 * Emotes on Global (12-16, the owner: "it supports all the same emotes shared across all sites"). public/web/chat.js
 * emotify(span, streamId), run on a page with the real code:
 *   - a whole word that is an emote code is drawn as the emote (the code its words), from /api/emotes/all/<stream>;
 *   - the stream's channel emotes come first, then OpenVibe's, the defaults, 7TV, BTTV and FFZ;
 *   - never inside a link, never part of a word, never an address that is not https or Chat's own /api/emotes/;
 *   - each stream's set is asked for once;
 *   - Global lines (first page and live) run it, and an edit runs it again.
 *   node test/global-emotes.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseHTML } = require('linkedom');
const { globalMessage } = require('../server/web/pages');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
const start = js.indexOf('  var emoteSets = {};');
const end = js.indexOf('  // ── Search Global (12-16');
assert.ok(start > 0 && end > start, 'the emote code is in chat.js');
const code = js.slice(start, end);

(async () => {
    const { window, document } = parseHTML('<!doctype html><html><body><span id="a"></span><span id="b"></span><span id="c"></span></body></html>');
    const asked = [];
    const sets = {
        0: { global: [{ code: 'ovVibe', url: '/api/emotes/ov/ovVibe.svg' }], defaults: [{ code: 'LUL', url: 'https://cdn.frankerfacez.com/emote/38010/2' }], ffz: [{ code: 'Bad', url: 'javascript:alert(1)' }] },
        7: { channel: [{ code: 'LUL', url: 'https://openvibe.live/channel-lul.png' }], global: [{ code: 'ovVibe', url: '/api/emotes/ov/ovVibe.svg' }], defaults: [{ code: 'LUL', url: 'https://cdn.frankerfacez.com/emote/38010/2' }] },
    };
    const fetch = async (url) => { asked.push(url); const k = /\/api\/emotes\/all\/(\d+)$/.exec(url)[1]; return { ok: true, json: async () => sets[k] || {} }; };
    const emotify = new Function('document', 'fetch', 'Map', `${code}; return emotify;`)(document, fetch, Map);
    const settle = () => new Promise((ok) => setTimeout(ok, 20));
    const a = document.getElementById('a');
    a.append('LUL that was ovVibe and notLUL ', Object.assign(document.createElement('a'), { textContent: 'LUL' }), ' Bad');
    emotify(a, 0); await settle();
    const imgs = [...a.querySelectorAll('img.oc-emote')].map((i) => [i.getAttribute('alt'), i.getAttribute('src')]);
    assert.deepStrictEqual(imgs, [['LUL', 'https://cdn.frankerfacez.com/emote/38010/2'], ['ovVibe', '/api/emotes/ov/ovVibe.svg']], 'whole words, not in a link, never a javascript: address');
    assert.ok(a.textContent.includes('notLUL') && a.textContent.includes('Bad'), 'part of a word, or a bad address, stays words');
    const b = document.getElementById('b'); b.textContent = 'LUL';
    emotify(b, 7); await settle();
    assert.strictEqual(b.querySelector('img').getAttribute('src'), 'https://openvibe.live/channel-lul.png', "the stream's own emote first");
    const c = document.getElementById('c'); c.textContent = 'LUL again';
    emotify(c, 0); await settle();
    emotify(c, 0); await settle();
    assert.deepStrictEqual(asked, ['/api/emotes/all/0', '/api/emotes/all/7'], 'each set asked for once');
    assert.strictEqual(c.querySelectorAll('img').length, 1, 'a line is drawn once');

    assert.ok(/emotify\(t, m\.stream_id\);/.test(js), 'a live Global line');
    assert.ok(/if \(cfg\.view === 'global' && t\) emotify\(t, li\.dataset\.stream\);/.test(js), 'the first page');
    assert.ok(/t\.removeAttribute\('data-emotes'\);[^\n]*emotify\(t, li\.dataset\.stream\)/.test(js), 'an edit');
    // Check the actual server-rendered rows, not the spelling of the HTML template expression.
    const attrs = document.createElement('ol');
    const firstPage = { timestamp: '2026-12-18T09:00:00Z', username: 'test-user', message: 'LUL' };
    attrs.innerHTML = globalMessage({ ...firstPage, id: 41, stream_id: '7', stream_channel: 'desk' })
        + globalMessage({ ...firstPage, id: 42, stream_id: 18, source_stream_id: '7', stream_channel: 'desk' })
        + globalMessage({ ...firstPage, id: 43, source_stream_id: '7', stream_channel: 'desk' })
        + globalMessage({ ...firstPage, id: 44 });
    document.body.appendChild(attrs);
    const firstRow = attrs.querySelector('[data-id="41"]');
    assert.strictEqual(firstRow.dataset.stream, '7', 'the first page names the stored stream as a numeric id');
    assert.strictEqual(attrs.querySelector('[data-id="42"]').dataset.stream, '7', 'the actual source takes priority over the delivery stream');
    assert.strictEqual(attrs.querySelector('[data-id="43"]').dataset.stream, '7', 'the source-only first-page row keeps its stream scope');
    assert.strictEqual(attrs.querySelector('[data-id="44"]').hasAttribute('data-stream'), false, 'a plain Global row has no stream');
    const firstText = firstRow.querySelector('.oc-text');
    emotify(firstText, firstRow.dataset.stream); await settle();
    assert.strictEqual(firstText.querySelector('img').getAttribute('src'), 'https://openvibe.live/channel-lul.png', 'the first page renders the source channel emote');
    assert.deepStrictEqual(asked, ['/api/emotes/all/0', '/api/emotes/all/7'], 'first-page rendering reuses the scoped emote cache');
    console.log("global-emotes: Global's lines draw the network's emotes, the stream's own first");
})().catch((e) => { console.error(e); process.exit(1); });
