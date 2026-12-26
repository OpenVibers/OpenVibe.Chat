'use strict';
/**
 * The embeddable channel chat page (M8-PIPCHAT): GET /channel/:username is the shared mini-player's chat
 * room. It renders the channel's own room (the one Live's client joins on /ws/chat by streamer id), framed only
 * by OpenVibe sites, read-only signed out, and the same room accepts a socket join by channel name.
 */
const assert = require('node:assert/strict');
const { ids } = require('openvibe-contracts');
const { suite, boot } = require('./helpers');

const t = suite('channel embed');
let h, alice, them, mallory, cold;

const cookie = (u) => ({ headers: { cookie: `ov_token=${u.token}` } });
const req = (method, path, o = {}) => h.http(method, path, { token: (o.headers && (o.headers.cookie || '').match(/ov_token=([^;]+)/)?.[1]) || null, body: o.body, headers: o.headers });

t('boot', async () => {
    h = await boot();
    alice = h.addUser('alice', { subject: ids.newId('user') });
    them = h.addUser('channelstar', { display_name: 'Channel Star', subject: ids.newId('user') });
    mallory = h.addUser('mallory', { subject: ids.newId('user') });
    // A valid channel this projection has never seen: known to the stub Live, not upserted here.
    cold = h.addUser('coldstar', { display_name: 'Cold Star', subject: ids.newId('user') });
    for (const u of [alice, them, mallory]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    h.netModules.subjects.add(cold.subject_id);
    await h.db.run(
        "INSERT INTO chat_messages (user_id, username, subject_id, message, message_type, channel_user_id, is_global) VALUES (?, ?, ?, ?, 'chat', ?, 0)",
        [alice.id, alice.username, alice.subject_id, 'hello channel room', them.id]);
    await h.db.run(
        "INSERT INTO chat_messages (user_id, username, subject_id, message, message_type, channel_user_id, is_global) VALUES (?, ?, ?, ?, 'chat', ?, 0)",
        [mallory.id, mallory.username, mallory.subject_id, 'mallory blocked line', them.id]);
    await h.db.run(
        "INSERT INTO chat_messages (user_id, username, subject_id, message, message_type, channel_user_id, is_global, is_deleted) VALUES (?, ?, ?, ?, 'chat', ?, 0, 1)",
        [mallory.id, mallory.username, mallory.subject_id, 'deleted moderation line', them.id]);
    await h.db.run(
        "INSERT INTO chat_messages (user_id, username, subject_id, message, message_type, channel_user_id, is_global) VALUES (?, ?, ?, ?, 'chat', ?, 0)",
        [mallory.id, mallory.username, mallory.subject_id, '*** !!!', them.id]);
    await h.db.run('INSERT INTO ctx_streams (id, user_id, channel_id, is_live) VALUES (9701, ?, NULL, 1)', [them.id]);
    // Alice blocks Mallory on the network (the events-consumer shape network-blocks.test.js uses).
    const blockEvent = (blocker, blocked, active, revision) => ({
        event_id: ids.newId('event'), event_type: 'network.block.changed', version: 1, source: 'network',
        actor: { type: 'user', id: blocker }, timestamp: new Date().toISOString(), visibility: 'internal',
        subject: { type: 'user', id: blocker }, payload: { blocker, blocked, active, revision, at: new Date().toISOString() },
    });
    assert.strictEqual((await h.eventsConsumer.apply(blockEvent(alice.subject_id, mallory.subject_id, true, 1))).outcome, 'blocked');
});

t('an unknown channel is a 404, a known one renders its room', async () => {
    const missing = await req('GET', '/channel/no-such-channel', cookie(alice));
    assert.strictEqual(missing.status, 404, 'unknown username answers 404');
    assert.ok(!missing.text.includes('oc-channel-feed'), 'no room is rendered for a stranger');

    const page = await req('GET', '/channel/channelstar', cookie(alice));
    assert.strictEqual(page.status, 200);
    assert.ok(page.text.includes('Channel Star'), 'the header names the channel');
    assert.ok(page.text.includes('hello channel room'), 'the room history is on the page');
    assert.ok(page.text.includes('id="oc-compose"'), 'a signed-in viewer gets the shared composer');
    assert.match(page.text, /<textarea[^>]*id="oc-input"[^>]*disabled/, 'the served composer starts disabled before its matching join');
});

t('signed out it is read-only, and framed only by the signing OpenVibe site', async () => {
    const anon = await req('GET', '/channel/channelstar');
    assert.strictEqual(anon.status, 200);
    assert.ok(anon.text.includes('hello channel room'), 'a signed-out viewer still reads the room');
    assert.ok(!anon.text.includes('id="oc-compose"'), 'no composer when signed out');
    assert.ok(/sign in/i.test(anon.text), 'the read-only state says to sign in');

    const embedded = await req('GET', '/channel/channelstar', { headers: { cookie: `ov_token=${alice.token}; ov_embed=${encodeURIComponent('https://openvibe.video')}` } });
    assert.strictEqual(embedded.status, 200);
    const csp = embedded.headers.get('content-security-policy') || '';
    assert.ok(csp.includes('frame-ancestors') && csp.includes('https://openvibe.video'), `frame-ancestors names the signing site (${csp.slice(0, 160)})`);
    assert.ok(!/(^|[;\s])\*(?=[;\s]|$)/.test(csp), 'frame-ancestors is never *');
});

t('history obeys the reader’s network blocks and moderation deletions (the channel history API’s visibility)', async () => {
    // The unknown-channel check above resolves through the stub Live, whose sync marks our seeded
    // stream offline (the stub has no live stream for them) — re-mark it live for this assertion.
    await h.db.run('UPDATE ctx_streams SET is_live = 1 WHERE id = 9701');
    const mine = await req('GET', '/channel/channelstar', cookie(alice));
    assert.strictEqual(mine.status, 200);
    assert.ok(mine.text.includes('hello channel room'), 'my own room still renders');
    assert.ok(!mine.text.includes('mallory blocked line'), 'a person I blocked on the network is not in my history');
    assert.ok(!mine.text.includes('deleted moderation line'), 'a deleted line is not in my history');
    assert.ok(mine.text.includes('"streamId":9701'), 'the live stream id rides the page for the socket join');
    assert.ok(mine.text.includes('oc-channel-page'), 'the standalone layout hook is on the page');

    const anon = await req('GET', '/channel/channelstar');
    assert.ok(anon.text.includes('mallory blocked line'), 'a signed-out reader has no blocks, so the line shows');
    assert.ok(!anon.text.includes('deleted moderation line'), 'but deleted lines show for nobody');
    assert.ok(!mine.text.includes('*** !!!') && anon.text.includes('*** !!!'),
        'the channel keeps punctuation unless this reader blocked its author; Global mirror policy is separate');

    // Fail closed: a signed-in reader whose block lookup fails gets no history, not fail-open lines.
    const blocks = require('../server/chat/network-blocks');
    const origBlocked = blocks.blockedUserIds;
    blocks.blockedUserIds = async () => { throw new Error('blocks down'); };
    try {
        const blind = await req('GET', '/channel/channelstar', cookie(alice));
        assert.strictEqual(blind.status, 200);
        assert.ok(!blind.text.includes('hello channel room'), 'block lookup down + signed in → fail closed, no history');
    } finally { blocks.blockedUserIds = origBlocked; }
});

t('channel scope keeps recording notices and checks the intended history reader', async () => {
    const recording = 'A guarded fixture recording';
    const expired = 'Expired fixture channel line';
    await h.db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, channel_user_id, is_global, metadata)
        VALUES (?, ?, ?, 'system', ?, 0, ?)`, [them.id, them.username, recording, them.id,
        JSON.stringify({ kind: 'vod_link', url: 'https://openvibe.live/v/fixture', title: recording })]);
    await h.db.run(`INSERT INTO chat_messages (user_id, username, message, message_type, channel_user_id, is_global, auto_delete_at)
        VALUES (?, ?, ?, 'chat', ?, 0, ?)`, [them.id, them.username, expired, them.id, '2001-01-01T00:00:00Z']);
    const filtered = 'A synthetic line already marked filtered by its writer';
    const hidden = await h.db.saveChatMessage({ channel_user_id: them.id, user_id: them.id,
        username: them.username, message: filtered, filtered: true, channelSendId: require('node:crypto').randomUUID() });
    const hiddenId = Number(hidden.lastInsertRowid);
    const persisted = await h.db.get('SELECT is_filtered FROM chat_messages WHERE id = ?', [hiddenId]);
    assert.equal(Number(persisted.is_filtered), 1, 'the compatibility alias and atomic channel receipt both survive the merge');
    assert.ok(await h.db.get('SELECT 1 FROM channel_send_receipts WHERE message_id = ?', [hiddenId]));
    const target = '/api/chat/channel/' + them.id + '/history?limit=50&snapshot=1';
    const page = await req('GET', '/channel/channelstar', cookie(alice));
    const history = await req('GET', target + '&reader=' + alice.id, cookie(alice));
    const guest = await req('GET', target);
    assert.ok(!page.text.includes(filtered), 'marked channel rows stay out of the initial HTML');
    const delta = await req('GET', target + '&after_id=' + hiddenId);
    assert.ok(delta.body.deleted_ids.some(id => Number(id) === hiddenId), 'delta invalidates a previously shown row marked filtered');
    for (const response of [history, guest]) {
        assert.equal(response.status, 200);
        assert.ok(response.body.messages.some((r) => r.message === recording));
        assert.ok(!response.body.messages.some((r) => r.message === expired || r.message === filtered));
    }
    const subjectTarget = '/api/chat/channel/by-subject/' + them.subject_id + '/history?limit=50&snapshot=1';
    const subjectReader = await req('GET', subjectTarget + '&reader=' + alice.id, cookie(alice));
    const subjectGuest = await req('GET', subjectTarget);
    for (const [a, b] of [[subjectReader, history], [subjectGuest, guest]]) {
        assert.equal(a.status, b.status);
        assert.deepEqual(a.body.messages, b.body.messages, 'numeric and subject channel history agree');
    }
    assert.ok(!history.body.messages.some((r) => r.message === '*** !!!'));
    assert.ok(guest.body.messages.some((r) => r.message === '*** !!!'));
    assert.ok(!history.body.messages.some((r) => r.message === 'mallory blocked line'));
    assert.ok(guest.body.messages.some((r) => r.message === 'mallory blocked line'));
    assert.ok(page.text.includes(recording) && !page.text.includes(expired));
    const unconfirmed = await req('GET', target + '&reader=' + alice.id);
    assert.equal(unconfirmed.status, 401);
    assert.match(unconfirmed.headers.get('cache-control'), /no-store/);
    const blocks = require('../server/chat/network-blocks'), saved = blocks.blockedUserIds;
    blocks.blockedUserIds = async () => { throw new Error('fixture block lookup unavailable'); };
    try { assert.equal((await req('GET', target + '&reader=' + alice.id, cookie(alice))).status, 500); }
    finally { blocks.blockedUserIds = saved; }
});

t('Chat pages may frame Chat itself (the party host’s frame-src)', async () => {
    // On openvibe.party (Chat’s other host, the party pages) 'self' is not the chat origin: the shared
    // mini-player's chat frame needs openvibe.chat named in frame-src (Shared #933 review).
    const home = await req('GET', '/');
    const csp = home.headers.get('content-security-policy') || '';
    assert.ok(/frame-src [^;]*https:\/\/openvibe\.chat/.test(csp), `frame-src names the Chat embed (${csp.slice(0, 200)})`);
});

t('a cold but valid channel resolves instead of 404ing', async () => {
    const page = await req('GET', '/channel/coldstar', cookie(alice));
    assert.strictEqual(page.status, 200, 'the regular resolver asks Live on a projection miss');
    assert.ok(page.text.includes('Cold Star'), 'the cold channel renders its room header');
});

t('the same room takes a socket join by channel name and carries the message', async () => {
    const ws = await h.ws({ token: alice.token });
    try {
        ws.send(JSON.stringify({ type: 'join', channel: 'channelstar', channelUserId: them.id, streamId: 9701 }));
        const auth = await ws.next((m) => m.type === 'auth');
        assert.strictEqual(auth.authenticated, true, 'the embed token signs the socket in');
        ws.send(JSON.stringify({ type: 'chat', message: 'via socket room' }));
        const got = await ws.next((m) => m.type === 'chat' && m.message === 'via socket room');
        assert.strictEqual(Number(got.channel_user_id), them.id, 'the message lands in the channel room');
    } finally { ws.close(); }
    const page = await req('GET', '/channel/channelstar', cookie(alice));
    assert.ok(page.text.includes('via socket room'), 'and the page history shows it');
});

t('only the sender receives the persisted receipt, including a retry after reconnect', async () => {
    const { randomUUID } = require('crypto');
    const send = randomUUID();
    const author = await h.ws({ token: alice.token });
    const reader = await h.ws({ token: mallory.token });
    async function join(ws, seq) {
        ws.send(JSON.stringify({ type: 'join', channel: 'channelstar', channelUserId: them.id, channel_embed: true, join_id: seq }));
        return await ws.next((m) => m.type === 'auth' && m.join_id === seq);
    }
    try {
        const [bound, witness] = await Promise.all([join(author, 101), join(reader, 102)]);
        assert.equal(bound.user_id, alice.id);
        assert.equal(witness.user_id, mallory.id);
        assert.equal(bound.channel_user_id, them.id);
        const payload = { type: 'chat', send_id: send, message: '/spoiler a fixture transform', channel_user_id: them.id, stream_id: bound.stream_id };
        const chat = require('../server/chat/chat-server'), ordinaryTime = chat._testNow;
        try {
            chat._testNow = () => Date.now() + 3000;
            author.send(JSON.stringify(payload));
            const first = await author.next((m) => m.type === 'channel_send_result' && m.send_id === send);
            assert.equal(first.status, 'sent');
            const publicRow = await reader.next((m) => m.type === 'chat' && m.message === '||a fixture transform||');
            assert.equal(String(publicRow.id), first.id);
            assert.ok(!Object.hasOwn(publicRow, 'send_id'));
            await join(author, 103);
            author.send(JSON.stringify({ type: 'channel_receipt', channel_user_id: them.id, send_id: send }));
            const recovered = await author.next((m) => m.type === 'channel_send_result' && m.send_id === send);
            assert.equal(recovered.id, first.id);
            author.send(JSON.stringify(payload));
            const retried = await author.next((m) => m.type === 'channel_send_result' && m.send_id === send);
            assert.equal(retried.id, first.id);
            const rows = await h.db.all('SELECT id FROM chat_messages WHERE channel_user_id = ? AND message = ?', [them.id, publicRow.message]);
            assert.equal(rows.length, 1);
            chat._testNow = () => Date.now() + 5000;
            author.send(JSON.stringify({ ...payload, message: '/spoiler', send_id: randomUUID() }));
            const refused = await author.next((m) => m.type === 'channel_send_result');
            assert.equal(refused.status, 'refused');
        } finally { chat._testNow = ordinaryTime; }
    } finally { author.close(); reader.close(); }
});

t('offline Element commands keep an unknown result and refused offline media never triggers one', async () => {
    const chat = require('../server/chat/chat-server');
    const clock = chat._testNow, effect = h.ctx.effects.chatMessage;
    const presses = [];
    const ws = await h.ws({ token: alice.token });
    let time = Date.now();
    try {
        ws.sendJson({ type: 'join', channelUserId: cold.id, channel_embed: true, join_id: 7 });
        assert.equal((await ws.next(m => m.type === 'auth' && m.join_id === 7)).stream_id, null);
        chat._testNow = () => time;
        h.ctx.effects.chatMessage = async body => { presses.push(body.message); return { coin: null }; };
        for (const [message, expected] of [['!dance', 'uncertain'], ['!sr https://media.example/offline.mp4', 'refused']]) {
            const send_id = require('node:crypto').randomUUID();
            time += 5000;
            ws.sendJson({ type: 'chat', channel_user_id: cold.id, stream_id: null, message, send_id });
            const result = await ws.next(m => m.type === 'channel_send_result' && m.send_id === send_id);
            assert.equal(result.status, expected);
        }
        assert.deepEqual(presses, ['!dance']);
    } finally { ws.close(); h.ctx.effects.chatMessage = effect; chat._testNow = clock; }
});

t('command outcomes and private replies do not become public messages or durable chat receipts', async () => {
    const { randomUUID } = require('crypto');
    const chat = require('../server/chat/chat-server'), clock = chat._testNow;
    const streamer = h.addChannel(them.id);
    const active = h.addStream(them.id, streamer);
    await h.ctx.sync();
    h.live.mediaState.queue = [{ title: 'Private reply fixture queue' }];
    const author = await h.ws({ token: alice.token });
    const guest = await h.ws({ token: mallory.token });
    const legacy = await h.ws({ token: alice.token });
    const mod = await h.ws({ token: them.token });
    const sound = require('../server/chat/soundboard-service'), audio = require('../server/chat/audio-queue');
    const oldSound = [sound.isConfigured, sound.getSoundboardAudio, audio.enqueue, audio.setKey, audio.pump, chat.synthesizeAndBroadcastTTS];
    const overrides = h.live.commandResponses;
    const target = h.addUser('fixture_mod_target', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(target.id));
    h.netFriends.names.set(target.subject_id, { username: target.username });
    try {
        const join = async (ws, id, embed) => {
            ws.sendJson({ type: 'join', channel: 'channelstar', channelUserId: them.id, channel_embed: embed, join_id: id, ...(!embed ? { stream_id: active } : {}) });
            if (!embed) await ws._barrier();
            return ws.next((m) => m.type === 'auth' && (!embed || m.join_id === id));
        };
        const bound = (await Promise.all([join(author, 22, true), join(guest, 23, true), join(legacy, 24, false), join(mod, 25, true)]))[0];
        assert.equal(Number(bound.stream_id), active);
        let time = Date.now(), ids = [], observed = [];
        chat._testNow = () => time;
        async function command(message, status, copy, ws = author) {
            time += 5000;
            const send_id = randomUUID(); ids.push(send_id); if (ws !== guest) observed.push(send_id);
            ws.sendJson({ type: 'chat', message, send_id, channel_user_id: them.id, stream_id: active });
            const frame = await ws.next(m => m.type === 'channel_send_result' && m.send_id === send_id);
            assert.equal(frame.status, status, message + ': ' + frame.message);
            assert.equal(Object.hasOwn(frame, 'id'), false, 'a command is not a chat row');
            assert.match(frame.message, copy);
            return frame;
        }
        // Each case is independent, so the fail-first run shows every missing disposition.
        const regressions = [];
        async function verify(label, task) {
            try { await task(); } catch (err) { regressions.push(label + ': ' + err.message); }
        }
        const unlinked = 'This account is not linked to an OpenVibe account yet — sign in again and retry.';
        const draft = '/paste Retry this unchanged harmless fixture';
        await verify('confirmed Paste refusal and unchanged retry', async () => {
            overrides.paste = { status: 502, body: { error: unlinked } };
            try {
                const refused = await command(draft, 'refused', /sign in again and retry/);
                assert.equal(refused.message, unlinked);
                assert.equal(refused.href, undefined);
            } finally { delete overrides.paste; }
            assert.equal((await command(draft, 'performed', /Paste shared/)).href, 'https://openvibe.community/p/abc123');
        });

        for (const [word, choice] of [['!1', 'left'], ['!2', 'right'], ['!tie', 'tie']]) {
            await verify('accepted Bench ' + choice, async () => {
                overrides['bench-vote'] = { status: 200, body: { ok: true, message: 'Your Bench vote is counted.' } };
                const before = h.live.effects.length;
                await command(word, 'performed', /Bench vote is counted/);
                const votes = h.live.effects.slice(before).filter(e => e.name === 'bench-vote');
                assert.deepEqual(votes.map(e => [e.body.stream_id, e.body.viewer_user_id, e.body.choice]), [[active, alice.id, choice]]);
            });
        }
        await verify('explicit and ambiguous Bench responses', async () => {
            overrides['bench-vote'] = { status: 200, body: { ok: false, message: 'You already voted, or voting has closed.' } };
            await command('!1', 'refused', /already voted/);
            for (const bad of [{ status: 200, body: { message: 'No outcome' } }, { status: 503, body: {} }, { disconnect: true }]) {
                overrides['bench-vote'] = bad;
                await command('!2', 'uncertain', /vote was not confirmed/);
            }
        });
        delete overrides['bench-vote'];

        await verify('GIF fanout and private acknowledgement', async () => {
            await command('!gotti', 'performed', /GIF sent/);
            const gif = await guest.next(m => m.type === 'gotti');
            assert.ok(gif.gif_url);
            assert.equal(Object.hasOwn(gif, 'send_id'), false, 'a public GIF is not the sender acknowledgement');
        });
        await verify('private Rundown replies and confirmed read refusal', async () => {
            overrides['arena-command'] = { status: 200, body: { handled: true, replies: [{ type: 'system', message: 'Private Rundown fixture reply' }] } };
            await command('!arena', 'performed', /Private Rundown fixture reply/);
            overrides['arena-command'] = { status: 200, body: { handled: true, replies: [{ type: 'system', message: 'Easy — one command every few seconds.' }] } };
            await command('!hype', 'refused', /one command every few seconds/);
            overrides['arena-command'] = { status: 200, body: { handled: true } };
            await command('!beef', 'uncertain', /Rundown reply was not confirmed/);
        });
        delete overrides['arena-command'];

        const paste = await command('/paste This is an inert fixture', 'performed', /Paste shared/);
        assert.equal(paste.href, 'https://openvibe.community/p/abc123');
        const pasteNotice = await guest.next(m => m.type === 'system' && m.message.includes(paste.href));
        assert.ok(!Object.hasOwn(pasteNotice, 'send_id'), 'the public Paste notice is not the sender-only receipt');
        // Alice blocked Mallory. These authored room events obey the same visibility as her lines.
        const beforeBlocked = author.all.length;
        await command('!gotti', 'performed', /GIF sent/, guest);
        overrides.paste = { status: 200, body: { paste: { slug: 'blocked-author' } } };
        try { await command('/paste blocked author', 'performed', /Paste shared/, guest); }
        finally { delete overrides.paste; }
        await mod.next(m => m.type === 'gotti' && m.user_id === mallory.id);
        const anonymousNotice = await mod.next(m => m.kind === 'paste_shared' && m.href.endsWith('/blocked-author'));
        assert.equal(anonymousNotice.username, 'Anonymous');
        assert.ok(!Object.hasOwn(anonymousNotice, 'user_id'));
        await author._barrier();
        assert.ok(!author.all.slice(beforeBlocked).some(m => m.type === 'gotti' || m.kind === 'paste_shared'));
        await command('/paste', 'refused', /Usage: \/paste/);
        overrides.paste = { status: 403, body: { error: 'not permitted' } };
        await command('/paste Refused fixture', 'refused', /refused the paste/);
        for (const bad of [
            { status: 200, body: { paste: { slug: 'bad response' } } },
            { status: 502, body: { error: 'Community unavailable' } },
            { disconnect: true },
        ]) {
            overrides.paste = bad;
            const unknown = await command('/paste Unconfirmed fixture', 'uncertain', /paste was not confirmed/);
            assert.equal(unknown.href, undefined);
        }
        delete overrides.paste;
        await command('/clear', 'refused', /do not have permission/);
        assert.ok(!guest.all.some(m => m.type === 'clear'), 'a refused Clear did not affect peers');
        const untouched = await h.db.get("SELECT count(*) AS n FROM chat_messages WHERE channel_user_id = ?", [them.id]);
        await command('/clear', 'performed', /messages stay in history/, mod);
        await guest.next(m => m.type === 'clear');
        assert.equal((await h.db.get("SELECT count(*) AS n FROM chat_messages WHERE channel_user_id = ?", [them.id])).n, untouched.n);

        const media = '!sr https://media.example/fixture.mp4'; // fake Live sees it, never fetched
        await command('!sr banana', 'refused', /direct HTTP or HTTPS/);
        overrides['media-queue:add'] = { status: 400, body: { error: 'Only direct media URLs are supported right now' } };
        await command(media, 'refused', /Only direct media URLs/);
        for (const [i, reason] of [
            'This channel charges per minute, and the length of that link could not be read.',
            'Could not resolve that host',
        ].entries()) {
            await verify('proven pre-charge refusal ' + i, async () => {
                const text = media + '?precharge=' + i;
                overrides['media-queue:add'] = { status: 400, body: { error: reason } };
                try {
                    const refused = await command(text, 'refused', /per minute|resolve that host/);
                    assert.equal(refused.message, reason);
                } finally { delete overrides['media-queue:add']; }
                await command(text, 'performed', /Added to the media queue/);
            });
        }
        for (const reason of [
            'Not enough Vibes — this costs 1,234.50.',
            'Not enough Vibes — this costs 25.',
            'Not enough OpenCoins — this costs 25.',
            'OpenCoins wallet unavailable — link your OpenVibe.Network account first.',
            'Payments, donations and cashouts are paused for maintenance. Nothing was charged — please try again later.',
        ]) {
            await verify(reason, async () => {
                overrides['media-queue:add'] = { status: 400, body: { error: reason } };
                try { assert.equal((await command(media, 'refused', /./)).message, reason); }
                finally { delete overrides['media-queue:add']; }
            });
        }
        // Model Live's chat-message endpoint: only a matching Element bills. Its response
        // contains no indication of whether an Element ran.
        for (const matching of [true, false]) {
            await verify('unchanged retry with matching Element = ' + matching, async () => {
                const saved = h.ctx.effects.chatMessage;
                const text = media + '?element=' + matching;
                let presses = 0, charges = 0;
                h.ctx.effects.chatMessage = async (body) => {
                    if (!body.element_command || body.message !== text) return saved(body);
                    presses++;
                    if (matching) charges++;
                    return { coin: null };
                };
                try {
                    overrides['media-queue:add'] = { status: 400, body: { error: 'Not enough OpenCoins — this costs 25.' } };
                    await command(text, 'refused', /Not enough OpenCoins/);
                    assert.deepEqual([presses, charges], [0, 0], 'refusing the primary command cannot submit an Element');
                    const currency = matching ? 'opencoins' : 'vibes';
                    overrides['media-queue:add'] = { status: 200, body: { request: { id: 314, title: 'Fixture media',
                        currency, cost: 25, username: alice.username } } };
                    await command(text, 'performed', /Added to the media queue/);
                    assert.deepEqual([presses, charges], [1, matching ? 1 : 0]);
                } finally { h.ctx.effects.chatMessage = saved; delete overrides['media-queue:add']; }
            });
        }
        overrides['media-queue:add'] = { status: 403, body: { error: 'not permitted' } };
        await command(media, 'refused', /refused the media request/);
        for (const bad of [
            { status: 400, body: { error: 'The wallet reply could not be confirmed' } },
            { status: 400, body: { error: 'Could not record the paid request' } },
            { status: 503, body: {} },
            { status: 200, body: { request: { title: 'incomplete result' } } },
            { disconnect: true },
        ]) {
            overrides['media-queue:add'] = bad;
            await command(media + '?trial=' + ids.length, 'uncertain', /media request was not confirmed/);
        }
        delete overrides['media-queue:add'];
        await command(media + '?trial=confirmed', 'performed', /Added to the media queue/);
        await command('!skip', 'refused', /Only the streamer or a moderator/);
        await command('!skip', 'performed', /Nothing is currently playing/, mod);
        overrides['media-queue:skip'] = { status: 200, body: {} };
        await command('!skip', 'uncertain', /media skip was not confirmed/, mod);
        delete overrides['media-queue:skip'];
        h.live.mediaState.now_playing = { title: 'Fixture playing video' };
        await command('!nowplaying', 'performed', /Fixture playing video/);
        await command('!skip', 'performed', /Skipped the current media/, mod);
        assert.ok(h.live.effects.some(r => r.name === 'media-queue' && r.body.op === 'skip' && r.body.streamId === active));

        await command('/ai pause', 'refused', /Only moderators/);
        await command('/ai mute', 'refused', /Usage: \/ai/ , mod);
        await command('/ai pause', 'performed', /AI viewers: pause ok/, mod);
        overrides['ai/mod-command'] = { status: 400, body: { error: 'setting verification unavailable' } };
        await command('/ai resume', 'uncertain', /AI viewers change was not confirmed/, mod);
        await command('/ai status', 'refused', /could not answer/, mod);
        delete overrides['ai/mod-command'];

        await command('/ban ', 'refused', /Usage: \/ban/, mod);
        await command('/timeout ' + target.username, 'performed', /timed out/, mod);
        assert.ok(h.live.bans.some(b => b.user_id === target.id && b.stream_id === active));
        await command('/unban ' + target.username, 'performed', /unbanned/, mod);
        assert.ok(!h.live.bans.some(b => b.user_id === target.id && b.stream_id === active));
        await command('/slow off', 'performed', /Slow mode disabled/, mod);
        await command('/subonly off', 'performed', /Sub-only mode disabled/, mod);
        await command('/cleartts', 'refused', /do not have permission/);
        await command('/skiptts', 'performed', /Nothing to skip/, mod);

        const file = require('node:path').join(h.tmp, 'sounds', 'fixture-lullaby.mp3');
        require('node:fs').writeFileSync(file, Buffer.alloc(16));
        for (const [cmd, url] of [['fixturelullaby', file], ['fixturesilent', file + '.missing']]) {
            await h.db.createChannelSound({ channel_owner_id: them.id, command: cmd, url, mime: 'audio/mpeg',
                duration_seconds: 1, created_by: them.id, created_by_name: them.username });
        }
        const queued = [];
        // Main's queue-first rule (#1021): a sound or /tts the queue refuses is announced nowhere and stored nowhere,
        // so the correlated send is a refusal with the queue's words (the draft may be retried), not "uncertain".
        const announced = async () => Number((await h.db.get("SELECT COUNT(*) AS n FROM chat_messages WHERE message_type IN ('channel-sound', 'soundboard')")).n);
        const full = { queued: false, reason: 'full', limit: 'room', max: 3 };
        audio.setKey = async () => {};
        audio.pump = async () => {};
        audio.enqueue = async (data) => { queued.push(data); return full; };
        await verify('a full queue refuses a channel !sound before anything is announced', async () => {
            const before = await announced();
            await command('!fixturelullaby', 'refused', /TTS\/sound queue here is full/, mod);
            sound.isConfigured = () => true;
            sound.getSoundboardAudio = async () => ({ title: 'Fixture Clip', soundId: '54320' });
            await command('!sb 54320', 'refused', /TTS\/sound queue here is full/, author);
            assert.equal(await announced(), before, 'a refused sound is not stored as played');
            assert.ok(!author.all.concat(guest.all).some(m => m.type === 'chat' && /^played /.test(m.message || '')), 'nothing says it played');
        });
        for (const [answer, copy] of [[full, /TTS\/sound queue here is full/], [{ queued: false, reason: 'error' }, /Could not queue that TTS/]]) {
            await verify('a /tts the queue does not take is refused (' + answer.reason + ')', async () => {
                chat.synthesizeAndBroadcastTTS = async () => answer;
                const words = 'Fixture tts refused ' + answer.reason;
                await command('/tts ' + words, 'refused', copy);
                assert.ok(!guest.all.some(m => m.type === 'tts' && m.message === words), 'the room is not shown a /tts that will not be read');
            });
        }
        chat.synthesizeAndBroadcastTTS = oldSound[5];
        queued.length = 0;
        audio.enqueue = async (data) => { queued.push(data); return { queued: true, id: 2, room: 'stream:' + active }; };
        await command('!fixturesilent', 'refused', /clip is unavailable/);
        await command('!fixturelullaby', 'performed', /Sound queued/);
        assert.equal(queued.filter(r => r.kind === 'channel-sound').length, 1);
        sound.isConfigured = () => false;
        await command('!sb 12345', 'refused', /not configured/);
        sound.isConfigured = () => true;
        sound.getSoundboardAudio = async () => ({ title: 'Fixture Clip', soundId: '54321' });
        await command('!sb 54321', 'performed', /Soundboard clip queued/, mod);
        assert.equal(queued.filter(r => r.kind === 'soundboard').length, 1);
        sound.getSoundboardAudio = async () => { throw new Error('audio lookup failed'); };
        await command('!sb 54322', 'refused', /Could not load that 101soundboards clip/, guest);
        assert.equal(queued.length, 2, 'no extra audio effect was queued before dispatch');
        sound.getSoundboardAudio = async () => ({ title: 'Fixture Clip', soundId: '54323' });
        audio.enqueue = async (data) => { queued.push(data); throw new Error('audio enqueue reply lost'); };
        await command('!sb 54323', 'uncertain', /clip was not confirmed/, guest);
        assert.equal(queued.length, 3, 'post-announcement failure did begin the audio effect');

        await command('/color #42ab0c', 'performed', /Color set to #42ab0c/);
        assert.equal(h.live.users.get(alice.id).profile_color, '#42ab0c', 'the existing authorized command reached fake Live');
        await command('/color banana', 'refused', /Usage: \/color/);
        h.live.colorResponse = { status: 403, body: { error: 'fixture refusal' } };
        await command('/color #42ab0d', 'refused', /refused the color change/);
        for (const response of [{ status: 503, body: {} }, { status: 200, body: { ok: false } }]) {
            h.live.colorResponse = response;
            await command('/color #42ab0e', 'uncertain', /color change was not confirmed/);
        }
        h.live.colorResponse = null;
        assert.equal(h.live.users.get(alice.id).profile_color, '#42ab0c');
        assert.equal((await h.db.get('SELECT profile_color FROM ctx_users WHERE id = ?', [alice.id])).profile_color, '#42ab0c');
        await command('/help', 'performed', /Commands: \/help/);
        await command('!queue', 'performed', /Private reply fixture queue/);
        h.live.mediaState.queue = [];
        await command('!queue', 'performed', /The media queue is empty/);
        await command('/not-a-chat-command', 'refused', /Unknown command:/);
        const ownReceipts = new Set(ids.filter(id => !observed.includes(id)));
        assert.ok(!guest.all.some(m => observed.includes(m.send_id) || (!ownReceipts.has(m.send_id) && /^(?:Queued: #1 Private reply fixture queue|Color set to|Commands: \/help|Your Bench vote is counted|Private Rundown fixture reply|GIF sent)/.test(m.message || ''))), 'the same-room witness did not receive private content');
        for (const send of ids) assert.ok(!await h.db.get('SELECT 1 FROM channel_send_receipts WHERE send_id = ?', [send]));
        time += 5000;
        legacy.sendJson({ type: 'chat', message: '/help' });
        const old = await legacy.next(m => m.type === 'system' && /Commands: \/help/.test(m.message || ''));
        assert.ok(!Object.hasOwn(old, 'send_id'), 'the existing Live and bot socket reply shape is unchanged');
        time += 5000;
        overrides['bench-vote'] = { status: 200, body: { ok: true, message: 'Legacy vote accepted.' } };
        legacy.sendJson({ type: 'chat', message: '!1' });
        const oldVote = await legacy.next(m => m.type === 'system' && m.message === 'Legacy vote accepted.');
        assert.equal(Object.hasOwn(oldVote, 'send_id'), false);
        time += 5000;
        overrides['arena-command'] = { status: 200, body: { handled: true, replies: [{ type: 'system', message: 'Legacy Rundown reply.' }] } };
        legacy.sendJson({ type: 'chat', message: '!arena' });
        assert.equal(Object.hasOwn(await legacy.next(m => m.type === 'system' && m.message === 'Legacy Rundown reply.'), 'send_id'), false);
        assert.deepEqual(regressions, []);
    } finally {
        h.live.colorResponse = null;
        for (const key of Object.keys(overrides)) delete overrides[key];
        [sound.isConfigured, sound.getSoundboardAudio, audio.enqueue, audio.setKey, audio.pump, chat.synthesizeAndBroadcastTTS] = oldSound;
        author.close(); guest.close(); legacy.close(); mod.close();
        chat._testNow = clock;
        h.live.streams.delete(active);
        await h.ctx.sync();
    }
});

t('an unlisted live stream is not named, joined or shown live (main #1106: a slot is named only to a reader in it)', async () => {
    const quiet = h.addUser('quietstar', { display_name: 'Quiet Star', subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(quiet.id)); h.netModules.subjects.add(quiet.subject_id);
    await h.db.run("INSERT INTO ctx_managed_streams (id, user_id, slug, title) VALUES (9811, ?, 'back-room', 'Back room')", [quiet.id]);
    await h.db.run('INSERT INTO ctx_streams (id, user_id, channel_id, managed_stream_id, is_live, unlisted) VALUES (9801, ?, NULL, 9811, 1, 1)', [quiet.id]);
    const join = async (seq) => {
        const ws = await h.ws({ token: alice.token });
        try {
            ws.send(JSON.stringify({ type: 'join', channel: 'quietstar', channelUserId: quiet.id, streamId: 9801, channel_embed: true, join_id: seq }));
            return await ws.next((m) => m.type === 'auth' && m.join_id === seq);
        } finally { ws.close(); }
    };
    const seen = async (seq) => {
        await h.db.run('UPDATE ctx_streams SET is_live = 1 WHERE id = 9801');
        const page = await req('GET', '/channel/quietstar', cookie(alice));
        assert.strictEqual(page.status, 200);
        return { page: page.text, auth: await join(seq) };
    };

    let { page, auth } = await seen(201);
    assert.ok(page.includes('"streamId":null') && !page.includes('9801'), 'the page does not carry the unlisted stream id');
    assert.ok(!page.includes('Live now'), 'nor say the channel is live');
    assert.strictEqual(auth.stream_id, null, 'the frame joins the channel room, not the unlisted stream, whatever streamId it sends');
    assert.strictEqual(Number(auth.channel_user_id), quiet.id);

    // Listed stream, unlisted slot: still hidden (live-context listedSql reads both).
    await h.db.run('UPDATE ctx_streams SET unlisted = 0 WHERE id = 9801');
    await h.db.run('UPDATE ctx_managed_streams SET unlisted = 1 WHERE id = 9811');
    ({ page, auth } = await seen(202));
    assert.ok(!page.includes('9801') && auth.stream_id === null, 'a stream in an unlisted slot is hidden too');

    // A failed listed check hides it (never "listed" by error).
    await h.db.run('UPDATE ctx_managed_streams SET unlisted = 0 WHERE id = 9811');
    const orig = h.ctx.isStreamListed;
    h.ctx.isStreamListed = async () => { throw new Error('copy down'); };
    try {
        ({ page, auth } = await seen(203));
        assert.ok(!page.includes('9801') && auth.stream_id === null, 'a failed check counts as unlisted');
    } finally { h.ctx.isStreamListed = orig; }

    // Listed again: the frame names and joins it as before.
    ({ page, auth } = await seen(204));
    assert.ok(page.includes('"streamId":9801') && page.includes('Live now'), 'a listed live stream rides the page');
    assert.strictEqual(Number(auth.stream_id), 9801, 'and the frame joins it');
    await h.db.run('UPDATE ctx_streams SET is_live = 0 WHERE id = 9801');
});

t.run(async () => { if (h && h.close) await h.close(); });
