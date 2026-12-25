'use strict';
/**
 * The party page's end of a station track while OpenVibe Radio is not answering (PR #1069). The server keeps the
 * room's track and answers 503 radio.unavailable; only the remote holder's page sends `ended`, so unless that page
 * sends it again the station stays on a finished track for good. This runs the page's own musicAction/retryEnded
 * (cut from public/web/party.js) against a stub fetch and a hand-turned clock: the same end is sent again until Radio
 * answers, never for a track the room has moved past or a remote someone else holds, and a person's own click that
 * fails is not repeated. The room's own catalogue load (GET /api/chat/parties/radio/tracks) is the page twin of the
 * home page: a 503 there says Radio is not answering and asks again, instead of "no published tracks yet".
 *
 *   node test/party-music-ended-retry.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'party.js'), 'utf8');
const from = src.indexOf('  function musicAction(');
const to = src.indexOf('  function paintMusic(');
assert.ok(from > 0 && to > from, 'musicAction sits before paintMusic in party.js');
// main's refusal helpers (refusalOf, refused): a refusal names its code, and party.ended ends the page.
const refFrom = src.indexOf('  function refusalOf(');
const refTo = src.indexOf('\n', src.indexOf('  function refused(')) + 1;
assert.ok(refFrom > 0 && refTo > refFrom, 'refusalOf and refused in party.js');
const code = src.slice(from, to) + src.slice(refFrom, refTo);

function page() {
    const timers = [];
    const sent = [];
    const flashes = [];
    let answers = [];
    const ctx = {
        slug: 'room1', music: null, holds: true, applied: 0, ended: false, endedCalls: 0,
        becomeEnded: () => { ctx.ended = true; ctx.endedCalls++; },
        token: () => 'tok', iHold: () => ctx.holds,
        applyMusic: () => { ctx.applied++; }, paintMusic: () => {}, flash: (m) => flashes.push(m),
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
        JSON, Math, Error,
        fetch: (url, opts) => {
            sent.push({ url, body: JSON.parse(opts.body) });
            const [status, body] = answers.shift() || [200, { music: ctx.music }];
            return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
        },
    };
    vm.createContext(ctx);
    vm.runInContext(code + '\nthis.musicAction = musicAction;', ctx);
    const settle = () => new Promise((r) => setImmediate(r));
    return {
        ctx, sent, flashes, timers,
        answer: (...list) => { answers = list; },
        async tick() { const t = timers.filter((x) => x.fn); timers.length = 0; for (const x of t) x.fn(); await settle(); return t; },
        settle,
    };
}

// The room page's catalogue: loadCatalogue (cut from party.js) and the empty room's music box (paintMusic, no track).
const loadFrom = src.indexOf('  var catalogueRetry = null;');
const loadTo = src.indexOf('  if (!guest && !ended) loadCatalogue(0);');
assert.ok(loadFrom > 0 && loadTo > loadFrom, 'loadCatalogue in party.js');
const paintFrom = src.indexOf('  function paintMusic(');
const paintTo = src.indexOf('  function paintRadio(');
function roomPage() {
    const timers = [];
    let answers = [];
    let fetches = 0;
    const texts = [];
    const node = (tag, cls, text) => ({ tag, cls, text, children: [], hidden: false, textContent: '', set value(v) { this._v = v; },
        appendChild(c) { this.children.push(c); if (c && c.text) texts.push(c.text); return c; }, addEventListener() {}, setAttribute() {} });
    const ctx = {
        catalogue: [], catalogueDown: false, music: null, ended: false, guest: false, self: { subject: 'usr_1' }, isRadio: false,
        musicBox: node('section'), iHold: () => true, paintRadio: () => {}, el: node,
        setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
        clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
        Math, Array, Error, JSON,
        fetch: () => {
            fetches++;
            const [status, body] = answers.shift() || [200, { tracks: [] }];
            return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) });
        },
    };
    vm.createContext(ctx);
    vm.runInContext(src.slice(loadFrom, loadTo) + src.slice(paintFrom, paintTo) + '\nthis.loadCatalogue = loadCatalogue; this.paintMusic = paintMusic;', ctx);
    return {
        ctx, timers, texts, answer: (...list) => { answers = list; }, fetches: () => fetches,
        settle: () => new Promise((r) => setImmediate(r)),
        async tick() { const t = timers.filter((x) => x.fn); timers.length = 0; for (const x of t) x.fn(); await new Promise((r) => setImmediate(r)); return t; },
    };
}

async function catalogueChecks() {
    // Radio down when the holder opens the room: the box says so, not that nothing is published, and it asks again.
    const p = roomPage();
    p.answer([503, { error: 'OpenVibe Radio did not answer', code: 'radio.unavailable' }], [200, { tracks: [{ id: 'rad_A', title: 'Song', artist: 'Ann' }] }]);
    p.ctx.loadCatalogue(0);
    await p.settle();
    assert.strictEqual(p.ctx.catalogueDown, true);
    assert.ok(p.texts.some((x) => /not answering/.test(x)), `the box names the outage: ${JSON.stringify(p.texts)}`);
    assert.ok(!p.texts.some((x) => /no published tracks/.test(x)), 'and does not call it an empty catalogue');
    const due = await p.tick();
    assert.strictEqual(due.length, 1, 'the page asks Radio again');
    assert.strictEqual(p.ctx.catalogueDown, false);
    assert.strictEqual(p.ctx.catalogue.length, 1, 'the tracks show once Radio is back');
    assert.strictEqual((await p.tick()).length, 0);
    // An empty catalogue is still an empty catalogue.
    const q = roomPage();
    q.answer([200, { tracks: [] }]);
    q.ctx.loadCatalogue(0);
    await q.settle();
    assert.strictEqual(q.ctx.catalogueDown, false);
    assert.ok(q.texts.some((x) => /no published tracks yet/.test(x)));
    assert.strictEqual((await q.tick()).length, 0, 'no retry for an answer');
    // The host ends the party while a load waits to ask again: the ended page asks Radio no more and paints nothing.
    const r = roomPage();
    r.answer(down);
    r.ctx.loadCatalogue(0);
    await r.settle();
    assert.strictEqual(r.fetches(), 1);
    r.ctx.ended = true;
    r.ctx.catalogueDown = false;
    await r.tick();
    assert.strictEqual(r.fetches(), 1, 'an ended party loads no catalogue');
    assert.strictEqual(r.ctx.catalogueDown, false, 'and draws nothing');
    assert.strictEqual((await r.tick()).length, 0, 'and schedules nothing');
}

const down = [503, { error: 'OpenVibe Radio did not answer', code: 'radio.unavailable' }];
const playing = (id) => ({ track: { id }, station: true, paused: false });

(async () => {
    // 1. Radio down at the end of a track: the page sends the same end again, and once Radio answers the room moves on.
    {
        const p = page();
        p.ctx.music = playing('rad_A');
        p.answer(down, down, [200, { music: playing('rad_B') }]);
        p.ctx.musicAction('ended', { expected_id: 'rad_A' });
        await p.settle();
        assert.strictEqual(p.sent.length, 1);
        assert.deepStrictEqual(p.flashes, ['OpenVibe Radio did not answer'], 'the holder is told once');
        let due = await p.tick();
        assert.strictEqual(due.length, 1, 'a retry was scheduled after the 503');
        assert.ok(due[0].ms >= 1000, 'not at once');
        assert.strictEqual(p.sent.length, 2, 'the same end is sent again');
        assert.strictEqual(p.sent[1].url, '/api/chat/parties/room1/music/ended');
        assert.deepStrictEqual(p.sent[1].body, { expected_id: 'rad_A' });
        assert.strictEqual(p.flashes.length, 1, 'a retry does not flash again');
        due = await p.tick();
        assert.ok(due[0].ms > 0);
        assert.strictEqual(p.sent.length, 3);
        assert.strictEqual(p.ctx.music.track.id, 'rad_B', 'the station plays on once Radio is back');
        assert.strictEqual((await p.tick()).length, 0, 'nothing more once it answered');
    }
    // 2. The room moved on while the retry waited (someone pressed Next, the socket brought it): no stale end.
    {
        const p = page();
        p.ctx.music = playing('rad_A');
        p.answer(down);
        p.ctx.musicAction('ended', { expected_id: 'rad_A' });
        await p.settle();
        p.ctx.music = playing('rad_C');
        await p.tick();
        assert.strictEqual(p.sent.length, 1, 'no end for a track the room no longer plays');
    }
    // 3. The remote went to someone else while it waited: this page no longer speaks for the room.
    {
        const p = page();
        p.ctx.music = playing('rad_A');
        p.answer(down);
        p.ctx.musicAction('ended', { expected_id: 'rad_A' });
        await p.settle();
        p.ctx.holds = false;
        await p.tick();
        assert.strictEqual(p.sent.length, 1, 'only the holder sends the end');
    }
    // 4. A person's own Next or Play that fails is theirs to repeat; any other refusal of an end is not retried.
    {
        const p = page();
        p.ctx.music = playing('rad_A');
        p.answer(down, [403, { error: 'Only the person with the remote can change the room’s music', code: 'music.not_holder' }]);
        p.ctx.musicAction('next', { expected_id: 'rad_A' });
        await p.settle();
        p.ctx.musicAction('ended', { expected_id: 'rad_A' });
        await p.settle();
        assert.strictEqual((await p.tick()).length, 0, 'no retry for a click or a refusal');
        assert.strictEqual(p.sent.length, 2);
    }
    // 5. Radio stays down: the page keeps trying with a growing wait, and stops after a while.
    {
        const p = page();
        p.ctx.music = playing('rad_A');
        p.answer(...Array.from({ length: 40 }, () => down));
        p.ctx.musicAction('ended', { expected_id: 'rad_A' });
        await p.settle();
        const waits = [];
        for (let i = 0; i < 40; i++) { const due = await p.tick(); if (!due.length) break; waits.push(due[0].ms); }
        assert.ok(waits.length >= 5 && waits.length <= 30, `a bounded number of retries (${waits.length})`);
        assert.ok(waits[1] >= waits[0] && Math.max(...waits) <= 60000, 'the wait grows and stays at most a minute');
    }
    // 6. The host ends the party while the retry waits: the ended page sends no end.
    {
        const p = page();
        p.ctx.music = playing('rad_A');
        p.answer(down);
        p.ctx.musicAction('ended', { expected_id: 'rad_A' });
        await p.settle();
        p.ctx.ended = true;
        await p.tick();
        assert.strictEqual(p.sent.length, 1, 'no end for an ended party');
    }
    // 7. A retry the server refuses because the party ended ends the page (main's party.ended rule), and stops.
    {
        const p = page();
        p.ctx.music = playing('rad_A');
        p.answer(down, [410, { error: 'This party has ended', code: 'party.ended' }]);
        p.ctx.musicAction('ended', { expected_id: 'rad_A' });
        await p.settle();
        await p.tick();
        assert.strictEqual(p.sent.length, 2);
        assert.strictEqual(p.ctx.endedCalls, 1, 'the page becomes ended');
        assert.strictEqual(p.flashes.length, 1, 'with no flash of the refusal');
        assert.strictEqual((await p.tick()).length, 0, 'and no further retry');
    }
    await catalogueChecks();
    console.log('party music ended retry: all checks passed');
})().catch((err) => { console.error(err); process.exit(1); });
