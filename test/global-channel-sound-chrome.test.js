'use strict';
// Task CN (the owner, two screenshots): a channel's sound command ("played !sustina") appears in OpenVibe.Chat's Global
// with the same "Alex · Overhead" channel chip and the same played pill, in real Chrome at 390 and 1280 px — live from
// the channel's socket and after a reload from history. Global never plays the sound.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const b = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers');
const fast = require('./helpers/browser');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('global-channel-sound-chrome: skipped (no Chrome)');
    process.exit(0);
}

(async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-cn-global-'));
    let browser = null, page = null, warm = null, h = null;
    try {
    const port = await fast.freePort();
    // Warm Chrome while the server boots; open and warm the page while the boot still runs.
    const browserP = b.launch({ tmpDir: tmp });
    fast.cacheSharedMinify();
    const bootP = boot({ env: { PORT: String(port), ALLOWED_ORIGINS: `http://127.0.0.1:${port}` } });
    const started = await fast.bootWithBrowser(browserP, bootP, async (browser) => {
        const page = await fast.openPage(browser, null, { width: 390, height: 844 });
        return { page, warm: await fast.warmPage(page) };
    });
    browser = started.browser; page = started.page; warm = started.warm; h = started.booted;
    await warm.ready;
    await warm.close(); warm = null;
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
        h.chatServer.rateLimits.clear();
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

    for (const width of [390, 1280]) {
            await page.setViewport(width, width === 390 ? 844 : 850);
            assert.strictEqual(await page.goto(`${h.base}/`), true, `${width}: live document commits`);
            const connected = await fast.waitFor(page, `document.getElementById('oc-live') && !document.getElementById('oc-live').hidden`, { timeout: 8000 });
            assert.strictEqual(connected, true, `${width}: Global socket connected`);
            const msgId = await trigger();
            assert.ok(!emitted.includes(msgId), `${width}: each width emits a new channel sound message id`);
            emitted.push(msgId);
            const state = await fast.waitFor(page, `((msgId) => {
                const row = document.querySelector('.oc-msg[data-id="' + msgId + '"]');
                if (!row) return null;
                const pill = row.querySelector('.channel-sound-pill');
                const chip = row.querySelector('.oc-where');
                const pillText = pill ? pill.textContent.replace(/\\s+/g, ' ').trim() : '';
                const chipText = chip ? chip.textContent.replace(/\\s+/g, ' ').trim() : '';
                if (!(pillText.includes('played !sustina') && chipText.includes('Alex') && chipText.includes('Overhead'))) return null;
                const rect = (e) => { if (!e) return null; const r = e.getBoundingClientRect(); return { w: r.width, h: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
                return {
                    id: row.dataset.id, pill: pillText, pillRect: rect(pill),
                    chip: chipText, chipTitle: chip ? chip.title : '', chipRect: rect(chip),
                    who: (row.querySelector('.oc-name') || {}).textContent || '', sameRow: !!(pill && chip), direct: row.parentElement.id === 'oc-feed',
                    audio: document.querySelectorAll('audio, video').length,
                    overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                };
            })(${msgId})`, { timeout: 8000 });
            assert.ok(state && state.pill.includes('played !sustina') && state.chip.includes('Alex') && state.chip.includes('Overhead'), `${width}: channel sound pill arrives in Global with chip (${JSON.stringify(state)})`);
            assert.strictEqual(state.id, String(msgId), `${width}: the rendered live row is the exact newly emitted message id`);
            assert.ok(state.pill.includes('played !sustina'), `${width}: the played !sustina pill is shown (${state.pill})`);
            assert.strictEqual(state.direct, true, `${width}: sound is not trapped in the collapsed details`);
            assert.ok(state.pillRect && state.pillRect.w > 0 && state.pillRect.h > 0, `${width}: pill is visible`);
            assert.ok(state.sameRow && state.chip.includes('Alex') && state.chip.includes('Overhead'), `${width}: the same row has the Alex · Overhead channel chip (${state.chip})`);
            assert.ok(/Alex/.test(state.chipTitle) && /Overhead/.test(state.chipTitle), `${width}: chip title names Alex's stream Overhead (${state.chipTitle})`);
            assert.ok(state.chipRect && state.chipRect.w > 0 && state.chipRect.h > 0, `${width}: chip is visible`);
            assert.ok(state.chipRect.left >= -1 && state.chipRect.right <= width + 1, `${width}: chip stays inside the screen`);
            assert.strictEqual(state.audio, 0, `${width}: Global plays no sound`);
            assert.strictEqual(state.overflow, false, `${width}: no horizontal overflow`);

            // Reload: history/SSR still shows the pill with the chip.
            assert.strictEqual(await page.goto(`${h.base}/`), true, `${width}: reload document commits`);
            const reloaded = await fast.waitFor(page, `((msgId) => {
                const row = document.querySelector('.oc-msg[data-id="' + msgId + '"]');
                if (!row) return null;
                const pill = row.querySelector('.channel-sound-pill');
                const chip = row.querySelector('.oc-where');
                const s = { id: row.dataset.id, direct: row.parentElement.id === 'oc-feed', visible: !!(pill?.getClientRects().length && chip?.getClientRects().length), pill: pill ? pill.textContent.replace(/\\s+/g, ' ').trim() : '', chip: chip ? chip.textContent.replace(/\\s+/g, ' ').trim() : '' };
                return (s.id === String(msgId) && s.pill.includes('played !sustina') && s.chip.includes('Alex') && s.chip.includes('Overhead')) ? s : null;
            })(${msgId})`, { timeout: 8000 });
            assert.ok(reloaded && reloaded.id === String(msgId) && reloaded.direct && reloaded.visible && reloaded.pill.includes('played !sustina') && reloaded.chip.includes('Alex') && reloaded.chip.includes('Overhead'), `${width}: reload keeps the exact emitted message's pill and chip (${JSON.stringify(reloaded)})`);
        }
        console.log('global-channel-sound-chrome: channel !sound shows as played pill with the Alex · Overhead chip in Global at 390 and 1280 px, live and after reload');
    } finally {
        await fast.teardown(page, warm, browser, h);
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
