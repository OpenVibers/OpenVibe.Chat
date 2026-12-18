'use strict';
// Task CN (the owner, two screenshots): a channel's sound command ("played !sustina") appears in OpenVibe.Chat's Global
// with the same "Alex · Overhead" channel chip and the same played pill, in real Chrome at 390 and 1280 px — live from
// the channel's socket and after a reload from history. Global never plays the sound.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const b = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers');
const freePort = () => new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-channel-sound-chrome: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const port = await freePort();
    const h = await boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    const streamer = h.addUser('alex', { role: 'streamer', display_name: 'Alex' });
    const viewer = h.addUser('GraveGateKeeper', { display_name: 'GraveGateKeeper' });
    for (const u of [streamer, viewer]) { await h.ctx.upsertUser(h.live.users.get(u.id)); h.netModules.subjects.add(u.subject_id); }
    const channelId = h.addChannel(streamer.id);
    const streamId = h.addStream(streamer.id, channelId, { title: 'Overhead' });
    await h.ctx.sync();
    const soundPath = path.join(h.tmp, 'sounds', 'sustina.mp3');
    fs.writeFileSync(soundPath, Buffer.alloc(256, 0));
    await h.db.createChannelSound({ channel_owner_id: streamer.id, command: 'sustina', url: soundPath, mime: 'audio/mpeg', duration_seconds: 1, created_by: viewer.id, created_by_name: viewer.display_name });

    const trigger = async () => {
        h.chatServer.soundboardRateLimits.clear();
        h.chatServer.soundboardStreamLimits.clear();
        const ws = await h.ws({ token: viewer.token, stream: streamId });
        ws.sendJson({ type: 'join', streamId, token: viewer.token });
        await ws.next((m) => m.type === 'auth');
        ws.sendJson({ type: 'chat', message: '!sustina' });
        const ann = await ws.next((m) => m.type === 'chat' && m.message_type === 'channel-sound' && m.message === 'played !sustina');
        ws.close();
        assert.ok(Number(ann.id) > 0, 'the channel sound message has a server id');
        return Number(ann.id);
    };
    const emitted = [];

    const browser = await b.launch({ tmpDir: fs.mkdtempSync(path.join(os.tmpdir(), 'ov-cn-global-')) });
    try {
        for (const width of [390, 1280]) {
            const context = await browser.newContext();
            const p = await b.openPage(browser, context, { width, height: width === 390 ? 844 : 850 });
            await p.goto(`${h.base}/`, { maxMs: 10000 });
            await b.eventually(async () => {
                assert.strictEqual(await p.evaluate(`document.getElementById('oc-live') && !document.getElementById('oc-live').hidden`), true, `${width}: Global socket connected`);
            }, { timeout: 8000 });
            const msgId = await trigger();
            assert.ok(!emitted.includes(msgId), `${width}: each width emits a new channel sound message id`);
            emitted.push(msgId);
            const state = await (async () => {
                let s = null;
                await b.eventually(async () => {
                    s = await p.evaluate(`((msgId) => {
                        const row = document.querySelector('.oc-msg[data-id="' + msgId + '"]');
                        if (!row) return null;
                        const pill = row.querySelector('.channel-sound-pill');
                        const chip = row.querySelector('.oc-where');
                        const rect = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { w: r.width, h: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
                        return {
                            id: row.dataset.id, pill: pill ? pill.textContent.replace(/\\s+/g, ' ').trim() : '', pillRect: rect(pill),
                            chip: chip ? chip.textContent.replace(/\\s+/g, ' ').trim() : '', chipTitle: chip ? chip.title : '', chipRect: rect(chip),
                            who: (row.querySelector('.oc-name') || {}).textContent || '', sameRow: !!(pill && chip),
                            audio: document.querySelectorAll('audio, video').length,
                            overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                        };
                    })(${msgId})`);
                    assert.ok(s && s.pill.includes('played !sustina') && s.chip.includes('Alex') && s.chip.includes('Overhead'), `${width}: channel sound pill arrives in Global with chip (${JSON.stringify(s)})`);
                }, { timeout: 8000 });
                return s;
            })();
            assert.strictEqual(state.id, String(msgId), `${width}: the rendered live row is the exact newly emitted message id`);
            assert.ok(state.pill.includes('played !sustina'), `${width}: the played !sustina pill is shown (${state.pill})`);
            assert.ok(state.pillRect && state.pillRect.w > 0 && state.pillRect.h > 0, `${width}: pill is visible`);
            assert.ok(state.sameRow && state.chip.includes('Alex') && state.chip.includes('Overhead'), `${width}: the same row has the Alex · Overhead channel chip (${state.chip})`);
            assert.ok(/Alex/.test(state.chipTitle) && /Overhead/.test(state.chipTitle), `${width}: chip title names Alex's stream Overhead (${state.chipTitle})`);
            assert.ok(state.chipRect && state.chipRect.w > 0 && state.chipRect.h > 0, `${width}: chip is visible`);
            assert.ok(state.chipRect.left >= -1 && state.chipRect.right <= width + 1, `${width}: chip stays inside the screen`);
            assert.strictEqual(state.audio, 0, `${width}: Global plays no sound`);
            assert.strictEqual(state.overflow, false, `${width}: no horizontal overflow`);
            await p.close(); await context.dispose();

            // Reload: history/SSR still shows the pill with the chip.
            const context2 = await browser.newContext();
            const p2 = await b.openPage(browser, context2, { width, height: width === 390 ? 844 : 850 });
            await p2.goto(`${h.base}/`, { maxMs: 10000 });
            await b.eventually(async () => {
                const s = await p2.evaluate(`((msgId) => {
                    const row = document.querySelector('.oc-msg[data-id="' + msgId + '"]');
                    if (!row) return null;
                    const pill = row.querySelector('.channel-sound-pill');
                    const chip = row.querySelector('.oc-where');
                    return { id: row.dataset.id, pill: pill ? pill.textContent.replace(/\\s+/g, ' ').trim() : '', chip: chip ? chip.textContent.replace(/\\s+/g, ' ').trim() : '' };
                })(${msgId})`);
                assert.ok(s && s.id === String(msgId) && s.pill.includes('played !sustina') && s.chip.includes('Alex') && s.chip.includes('Overhead'), `${width}: reload keeps the exact emitted message's pill and chip (${JSON.stringify(s)})`);
            }, { timeout: 8000 });
            await p2.close(); await context2.dispose();
        }
        console.log('global-channel-sound-chrome: channel !sound shows as played pill with the Alex · Overhead chip in Global at 390 and 1280 px, live and after reload');
    } finally {
        await browser.close().catch(() => {});
        await h.close().catch(() => {});
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
