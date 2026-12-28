'use strict';
/**
 * A robot word names the stream it was typed on (plan card 84), even when the socket moves before Live is asked.
 *
 * The robot command is not awaited by the socket's message chain: it looks up the viewer's Network subject first, and
 * the socket's next message (a join to another slot of the channel, another channel, or leave_stream) runs meanwhile.
 * The hardware effect must still carry the stream whose channel it names (`streamer_user_id`), so Live sends the word
 * to the robot over the video the viewer typed it at, not to the one they switched to, and never falls back to the
 * channel's guess because the stream went missing.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('robot-stream-late');
let h, streamer, other, alice, channelId, otherChannelId, slotA, slotB, elsewhere;

t('boot: one channel with two live slots, and another channel', async () => {
    h = await boot();
    h.chatServer.DEFAULT_RATE_LIMIT_MS = 0;
    streamer = h.addUser('streamer', { role: 'streamer' });
    other = h.addUser('other', { role: 'streamer' });
    alice = h.addUser('alice', { subject: 'usr_01J9AAAAAAAAAAAAAAAAAAAAAA' });
    channelId = h.addChannel(streamer.id);
    otherChannelId = h.addChannel(other.id);
    slotA = h.addStream(streamer.id, channelId, { managed: { id: 71, slug: 'robot', title: 'Robot' } });
    slotB = h.addStream(streamer.id, channelId, { managed: { id: 72, slug: 'game', title: 'Game' } });
    elsewhere = h.addStream(other.id, otherChannelId, { managed: { id: 73, slug: 'else', title: 'Else' } });
    await h.ctx.sync();
});

/** Hold the next subject lookup (the robot command's) until released; later lookups pass straight through. */
function holdSubject() {
    const orig = h.chatServer._subjectOfUser;
    let enter; let release;
    const entered = new Promise((r) => { enter = r; });
    const gate = new Promise((r) => { release = r; });
    let first = true;
    h.chatServer._subjectOfUser = async function (user) {
        if (first) { first = false; enter(); await gate; }
        return orig.call(this, user);
    };
    return { entered, release() { h.chatServer._subjectOfUser = orig; release(); } };
}

async function typedThenMoved(word, move, ip) {
    const ws = await h.ws({ ip, token: alice.token, stream: slotA });
    try {
        ws.sendJson({ type: 'join', streamId: slotA, token: alice.token });
        await ws.next((m) => m.type === 'auth');
        await h.settle(ws);
        const before = h.live.effects.length;
        const hardware = () => h.live.effects.slice(before).filter((e) => e.name === 'hardware');
        const hold = holdSubject();
        try {
            ws.sendJson({ type: 'chat', message: word });
            await hold.entered;
            await move(ws);
        } finally { hold.release(); }
        await h.waitFor(() => hardware().length === 1, 'hardware effect');
        await h.settle(ws);
        return hardware().map((e) => e.body);
    } finally { ws.close(); }
}

const moves = {
    'another slot of the channel': async (ws) => { ws.sendJson({ type: 'join', streamId: slotB }); await ws.next((m) => m.type === 'auth'); },
    'another channel': async (ws) => { ws.sendJson({ type: 'join', streamId: elsewhere }); await ws.next((m) => m.type === 'auth'); },
    // The barrier is answered once the socket's chain has handled leave_stream (settle would wait for the held word).
    'leave_stream': async (ws) => { ws.sendJson({ type: 'leave_stream' }); await ws._barrier(); },
};

let ip = 20;
for (const [word, command] of [['!forward', 'forward'], ['!ir_light', 'button:ir_light']]) {
    for (const [name, move] of Object.entries(moves)) {
        t(`${word} then ${name} before Live is asked: the effect names the stream it was typed on`, async () => {
            const sent = await typedThenMoved(word, move, `198.51.100.${++ip}`);
            assert.deepStrictEqual(sent.map((b) => [b.command, b.streamer_user_id, b.stream_id, b.from_subject]),
                [[command, streamer.id, slotA, 'usr_01J9AAAAAAAAAAAAAAAAAAAAAA']]);
        });
    }
}

t.run(async () => { if (h) await h.close(); });
