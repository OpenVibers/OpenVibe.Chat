'use strict';
/**
 * A support conversation longer than one page (200 messages) opens on its newest lines everywhere it is read: the
 * widget's visit, the widget's catch-up read, the inbox's people (page and API) and the signed-in visitor's own page and
 * API. A read with `after` goes on from that message, in order, whatever page the visit opened on.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const t = suite('support inbox: a long conversation');
const SITE = 'https://openvibe.chat';
const LINES = 260;
let h, ann, carol, inbox, token, cid;
const byLine = new Map();

const widget = (method, path, body, headers) => fetch(`${h.base}/api/chat/widget/inbox/${inbox.id}${path}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
const page = (path, u) => fetch(`${h.base}${path}`, { headers: { cookie: `ov_token=${u.token}` } }).then(async (r) => ({ status: r.status, text: await r.text() }));
const bodies = (list) => list.map((m) => m.body);
const newestPage = () => Array.from({ length: 200 }, (_, i) => `Line ${LINES - 199 + i}.`);

t('boot: a conversation of one visitor line and 260 replies', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    ann = h.addUser('ann', { subject: ids.newId('user') });
    carol = h.addUser('carol', { subject: ids.newId('user') });
    for (const u of [ann, carol]) await h.ctx.upsertUser(h.live.users.get(u.id));
    const made = await h.http('POST', '/api/chat/inboxes', { token: ann.token, body: { name: 'Acme', ai_enabled: false } });
    assert.strictEqual(made.status, 201, made.text);
    inbox = made.body.inbox;
    const as = { authorization: `Bearer ${carol.token}` };
    token = (await widget('POST', '/visit', {}, as)).body.token;
    const sent = await widget('POST', '/messages', { token, message: 'First question' }, as);
    assert.strictEqual(sent.status, 201, JSON.stringify(sent.body));
    cid = sent.body.conversation.id;
    await h.db.run(`INSERT INTO inbox_messages (conversation_id, author, author_name, body) SELECT ?, 'agent', 'Ann', 'Line ' || g || '.' FROM generate_series(1, ${LINES}) AS g ORDER BY g`, [cid]);
    for (const r of await h.db.all("SELECT id, body FROM inbox_messages WHERE conversation_id = ? AND author = 'agent'", [cid])) byLine.set(r.body, Number(r.id));
    assert.strictEqual(byLine.size, LINES);
});

t('the widget opens on the newest 200 lines, oldest first', async () => {
    const v = await widget('POST', '/visit', { token }, { authorization: `Bearer ${carol.token}` });
    assert.strictEqual(v.body.conversation.id, cid);
    assert.deepStrictEqual(bodies(v.body.messages), newestPage());
    assert.deepStrictEqual(bodies((await widget('GET', `/messages?token=${token}`)).body.messages), newestPage(), 'the read without after too');
});

t('the widget\'s catch-up read gets the lines after its last one, past the first page', async () => {
    const r = await widget('GET', `/messages?token=${token}&after=${byLine.get('Line 250.')}`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(bodies(r.body.messages), Array.from({ length: 10 }, (_, i) => `Line ${251 + i}.`));
    const early = await widget('GET', `/messages?token=${token}&after=${byLine.get('Line 10.')}`);
    assert.deepStrictEqual(bodies(early.body.messages), Array.from({ length: 200 }, (_, i) => `Line ${11 + i}.`), 'an older point goes on in order, a page at a time');
    assert.deepStrictEqual((await widget('GET', `/messages?token=${'z'.repeat(32)}&after=${byLine.get('Line 10.')}`)).body.messages, [], 'another token reads nothing');
});

t('the inbox\'s people open it on its newest lines, on the page and in the API', async () => {
    const api = await h.http('GET', `/api/chat/inboxes/${inbox.id}/conversations/${cid}/messages`, { token: ann.token });
    assert.deepStrictEqual(bodies(api.body.messages), newestPage());
    const next = await h.http('GET', `/api/chat/inboxes/${inbox.id}/conversations/${cid}/messages?after=${byLine.get('Line 258.')}`, { token: ann.token });
    assert.deepStrictEqual(bodies(next.body.messages), ['Line 259.', 'Line 260.']);
    const app = await page(`/inbox/${inbox.id}?c=${cid}`, ann);
    assert.strictEqual(app.status, 200);
    assert.ok(app.text.includes('Line 260.') && app.text.includes('Line 61.'), 'the newest lines are on the page');
    assert.ok(!app.text.includes('Line 60.') && !app.text.includes('First question'), 'the oldest ones are not');
});

t('the signed-in visitor opens it on its newest lines, on their page and in the API', async () => {
    const api = await h.http('GET', `/api/chat/support/${cid}/messages`, { token: carol.token });
    assert.deepStrictEqual(bodies(api.body.messages), newestPage());
    const sp = await page(`/support/${cid}`, carol);
    assert.strictEqual(sp.status, 200);
    assert.ok(sp.text.includes('Line 260.') && !sp.text.includes('Line 60.'));
    assert.ok(sp.text.includes(`"latest":${byLine.get('Line 260.')}`), 'the page goes on from its newest line');
});

t.run(async () => { if (h && h.close) await h.close(); });
