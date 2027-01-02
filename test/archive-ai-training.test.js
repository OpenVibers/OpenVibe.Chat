'use strict';
/**
 * "Use my public posts for AI training" on the public chat log (server/archive/ai-training.js): a /logs page with a line
 * of a person who turned it off says noai, noimageai (robots meta and X-Robots-Tag), that page only; everybody on
 * changes nothing. A proven relayed name counts as its account. network.ai_training.changed, through the real Events
 * consumer, turns a page at once; a late one cannot turn it back. A check that fails is no. Every line stays and every
 * page stays indexed.
 */
const assert = require('assert');
const { ids } = require('openvibe-contracts');
const { signDeliveryHeaders } = require('openvibe-sdk/events');
const { boot, suite } = require('./helpers');

const t = suite('archive-ai-training');
const SITE = 'https://openvibe.chat';
const SECRET = 'a'.repeat(64);
const SA = 'usr_' + 'A'.repeat(26), SB = 'usr_' + 'B'.repeat(26), SP = 'usr_' + 'C'.repeat(26), SN = 'usr_' + 'D'.repeat(26);
const D1 = '2026-12-10', D2 = '2026-12-11', D3 = '2026-12-12', D4 = '2026-12-13';
let h;
const req = async (path) => {
    const r = await fetch(`${h.base}${path}`, { redirect: 'manual' });
    return { status: r.status, xrobots: r.headers.get('x-robots-tag') || '', text: await r.text() };
};
const robotsOf = (html) => (/<meta name="robots" content="([^"]*)">/.exec(html) || [])[1];
const saysNo = (r) => /\bnoai\b/.test(r.xrobots) && /\bnoimageai\b/.test(r.xrobots) && /\bnoai, noimageai\b/.test(robotsOf(r.text));
const saysNothing = (r) => !/noai/.test(r.xrobots) && !/noai/.test(robotsOf(r.text));
let seq = 0;
const changed = (subject, use, revision) => {
    const event = {
        event_id: ids.newId('event'), event_type: 'network.ai_training.changed', version: 1, source: 'network',
        actor: { type: 'user', id: subject }, timestamp: new Date().toISOString(), visibility: 'internal',
        subject: { type: 'user', id: subject, revision }, payload: { subject_id: subject, revision, use_for_training: use },
    };
    const raw = JSON.stringify({ event, seq: ++seq });
    return h.http('POST', '/internal/events', { raw, headers: { 'Content-Type': 'application/json', 'X-OpenVibe-Event-Id': event.event_id, ...signDeliveryHeaders(raw, SECRET) } });
};

t('boot: two accounts on global chat, a proven relayed name, an unproven one', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1', CHAT_EVENTS_SECRET: SECRET } });
    const db = h.db;
    for (const [id, username, subject] of [[9301, 'annaon', SA], [9302, 'bennoff', SB]]) {
        await db.run('INSERT INTO ctx_users (id, username, display_name, subject_id) VALUES (?, ?, ?, ?)', [id, username, username, subject]);
    }
    const cm = (id, uid, name, text, subject, at) => db.run(`INSERT INTO chat_messages (id, user_id, username, message, message_type, is_global, is_deleted, is_filtered, subject_id, timestamp)
        VALUES (?, ?, ?, ?, 'chat', 1, 0, 0, ?, ?)`, [id, uid, name, text, subject, at]);
    await cm(9401, 9301, 'annaon', 'annaline one', SA, `${D1}T10:00:00.000Z`);
    await cm(9402, 9301, 'annaon', 'annaline two', SA, `${D2}T10:00:00.000Z`);
    await cm(9403, 9302, 'bennoff', 'bennline says hi', SB, `${D2}T10:01:00.000Z`);
    await db.logRelayMessage({ platform: 'twitch', channel: '77', channelName: 'Desk', username: 'ProvenFan', message: 'provenline here', sentAt: `${D3}T10:00:00Z` });
    await db.logRelayMessage({ platform: 'kick', channel: '78', channelName: 'Desk', username: 'KeyFan', message: 'keyline here', sentAt: `${D3}T10:00:00Z` });
    const claim = (pf, key, subject) => db.run(`INSERT INTO relay_name_claims (platform, name_key, subject_id, code_hash, created_at, expires_at, verified_at)
        VALUES (?, ?, ?, 'x', ?, ?, ?)`, [pf, key, subject, `${D3}T09:00:00.000Z`, `${D3}T09:30:00.000Z`, `${D3}T09:10:00.000Z`]);
    await claim('twitch', 'provenfan', SP);                           // proven by an account that turned it off
    await claim('kick', 'keyfan', `key:${'f'.repeat(64)}`);       // proven by a browser key: no account, no switch
    await db.logRelayMessage({ platform: 'twitch', channel: '79', channelName: 'Desk', username: 'NewFan', message: 'newline hello', sentAt: `${D4}T10:00:00Z` });
    await claim('twitch', 'newfan', SN);                          // nobody has asked about this account yet
    h.aiTraining.people.set(SP, { use: false, revision: 3 });
});

t('everybody on changes nothing', async () => {
    for (const path of [`/logs/global/${D1}`, `/logs/global/${D2}`, '/logs/m/c9403', '/logs/u/bennoff', `/logs/relay/kick/${D3}`]) {
        const r = await req(path);
        assert.strictEqual(r.status, 200, path);
        assert.ok(saysNothing(r), `${path} keeps the default: ${r.xrobots} / ${robotsOf(r.text)}`);
        assert.strictEqual(robotsOf(r.text), 'index, follow', `${path} stays indexed`);
    }
    assert.ok(h.aiTraining.calls.length > 0, 'Network was asked');
    assert.ok(h.tokenRequests.some((x) => x.audience === 'openvibe.network' && x.scope === 'network.ai_training.read'), 'with its own grant');
});

t('a proven relayed name counts as its account: its day page says no, the unproven one does not', async () => {
    const rs = await req(`/logs/relay/twitch/${D3}`);
    assert.ok(saysNo(rs), `rs day: ${rs.xrobots} / ${robotsOf(rs.text)}`);
    assert.ok(rs.text.includes('provenline here'), 'the line still shows');
    assert.ok(/^index, follow/.test(robotsOf(rs.text)), 'still indexed');
    assert.ok(saysNothing(await req(`/logs/relay/kick/${D3}`)), 'a name a browser key proved has no switch');
});

t('network.ai_training.changed: one person off gives noai on the pages with their lines only, at once', async () => {
    h.aiTraining.people.set(SB, { use: false, revision: 1 });
    const r = await changed(SB, false, 1);
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body.outcome, 'changed');
    const calls = h.aiTraining.calls.length;
    // A permalink carries the lines around it: Anna's lines next to Benn's say no too.
    for (const path of [`/logs/global/${D2}`, '/logs/m/c9403', '/logs/m/c9402', '/logs/m/c9401', '/logs/u/bennoff', '/logs/search?q=bennline']) {
        const p = await req(path);
        assert.strictEqual(p.status, 200, path);
        assert.ok(saysNo(p), `${path}: ${p.xrobots} / ${robotsOf(p.text)}`);
        assert.ok(p.text.includes(' says hi'), `${path}: no line is hidden`);
    }
    assert.strictEqual(h.aiTraining.calls.length, calls, 'the event was enough: Network was not asked again');
    const day = await req(`/logs/global/${D2}`);
    assert.strictEqual(robotsOf(day.text), 'index, follow, noai, noimageai', 'the day stays public and searchable');
    assert.ok(day.text.includes('annaline two'), 'the other person\'s line too');
    for (const path of [`/logs/global/${D1}`, '/logs/u/annaon']) assert.ok(saysNothing(await req(path)), `${path} has no line of hers`);
});

t('archive API: only replies with opted-out lines say no, including neighbours and verified relays', async () => {
    for (const [path, line] of [
        ['messages?scope=global', 'bennline says hi'],
        ['search?q=bennline', 'bennline says hi'],
        ['messages/c9403?context=0', 'bennline says hi'],
        ['messages/c9402?context=1', 'bennline says hi'],
        ['people/bennoff', 'bennline says hi'],
        ['search?q=provenline&scope=relay', 'provenline here'],
    ]) {
        const r = await req('/api/v1/archive/' + path);
        assert.strictEqual(r.status, 200, path);
        assert.ok(r.text.includes(line), path);
        assert.match(r.xrobots, /noai, noimageai/, path);
    }
    for (const path of ['messages/c9402?context=0', 'people/annaon', 'search?q=missingword', 'status']) {
        const r = await req('/api/v1/archive/' + path);
        assert.strictEqual(r.status, 200, path);
        assert.doesNotMatch(r.xrobots, /noai|noimageai/, path);
    }
});

t('archive API: a stream can receive an opted-out line after headers are sent', async () => {
    const r = await fetch(h.base + '/api/v1/archive/messages/stream');
    try {
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('x-robots-tag') || '', /noai, noimageai/);
    } finally { await r.body.cancel(); }
});

t('a late or repeated older event cannot turn it back', async () => {
    const late = await changed(SB, true, 1);   // an "on" at the revision Chat already holds as off
    assert.strictEqual(late.body.outcome, 'unchanged');
    const bad = await changed(SB, true, 0);    // not an event at all
    assert.strictEqual(bad.body.outcome, 'ignored:payload');
    assert.ok(saysNo(await req(`/logs/global/${D2}`)));
});

t('a check that fails reads as no for a person nobody knows yet', async () => {
    h.aiTraining.down = true;
    try {
        const p = await req(`/logs/relay/twitch/${D4}`);
        assert.strictEqual(p.status, 200);
        assert.ok(saysNo(p), `${p.xrobots} / ${robotsOf(p.text)}`);
        assert.ok(p.text.includes('newline hello'));
    } finally { h.aiTraining.down = false; }
});

t('close', async () => { await h.close(); });
