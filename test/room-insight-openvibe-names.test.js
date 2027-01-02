'use strict';
// The room-insight reader's original data is unchanged; its generated copy is cased at the visible renderer.
const assert = require('node:assert/strict');
const { _shape } = require('../server/chat/room-insight');
const { insightBlock, insightTicker, dayStrip } = require('../server/web/insight-block');
const now = new Date();
const at = now.toISOString().slice(0,19).replace('T',' ');
const text = 'openvibe.chat and Openvibe & 2 < 3. https://openvibe.chat/room `openvibe.live` @openvibe.chat openvibe.chatroom';
const display = 'OpenVibe.Chat and OpenVibe &amp; 2 &lt; 3. https://openvibe.chat/room `openvibe.live` @openvibe.chat openvibe.chatroom';
const model = _shape({ overview:text, people:3, window_message_count:4, window_end:at, updated_at:at,
    topics_json:JSON.stringify([{label:'openvibe.media updates',count:2}]) },
    [{ts:at,label:'openvibe.live news',detail:'openvibe.network docs & notes',kind:'moment',message_id:7}]);
assert.equal(model.state,'ready');
const snapshot = JSON.stringify(model);
for (const spark of [false,true]) {
    const html=insightBlock(model,{spark});
    assert.ok(html.includes(`<p>${display}</p>`),'overview prose is cased before escaping');
    assert.match(html, /OpenVibe.Media updates <span[^>]*>2<\/span>/);
    assert.match(html, /<strong>OpenVibe.Live news<\/strong>/);
    assert.match(html, /OpenVibe.Network docs &amp; notes/);
}
const ticker = insightTicker(model);
assert.ok(ticker.includes(`aria-label="AI overview: ${display}"`),'accessible name uses the same words');
assert.ok(ticker.includes(display)&&ticker.includes('Topics: OpenVibe.Media updates')&&ticker.includes('OpenVibe.Live news'));
const day = dayStrip([],now,{insight:model});
assert.ok(day.includes(display),'the Global mood shows the same overview');
assert.equal(JSON.stringify(model),snapshot,'the reader / shared data are untouched');
assert.equal(model.overview.text,text);
assert.equal(model.overview.topics[0].label,'openvibe.media updates');
assert.equal(insightTicker({state:'off'}),'');
assert.match(insightBlock({state:'quiet'}),/Quiet right now/);
console.log('room-insight-openvibe-names: overview, topic, timeline, ticker, mood and escaping; original data unchanged');
