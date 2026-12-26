'use strict';
/**
 * Live's equip -> Chat ingress announce must redraw a person's hat, name effect, particle and badge
 * in place on every open Global chat, room page and room embed, and new rows posted after the
 * announcement must use the new decor too. Real Chrome at 390 and 1280 px in Paper and Vibe themes.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const b = require('openvibe-shared/browser-harness');
const { BUILTIN_THEMES } = require('openvibe-shared/builtin-themes');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

if (process.env.OV_SKIP_BROWSER === '1' || !b.findChrome()) {
    console.log('decor-updates-chrome: skipped (no Chrome)');
    process.exit(0);
}

const t = suite('decor-updates-chrome');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const THEMES = {
    paper: BUILTIN_THEMES.find((theme) => theme.id === 'paper').variables,
    vibe: BUILTIN_THEMES.find((theme) => theme.id === 'vibe').variables,
};
const G0 = 'global existing decor line';
const G1 = 'global new equip row';
const G2 = 'global swap row';
const G3 = 'global clear row';
const R0 = 'room existing decor line';
const R1 = 'room new equip row';
const R2 = 'room swap row';
const R3 = 'room clear row';
const MEDIA = 'med_01JZ00000000000000000000B1';
let sepSeq = 0;

const freePort = () => new Promise((resolve) => {
    const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(fn, label, ms = 12000) {
    const end = Date.now() + ms;
    let last;
    for (;;) {
        try { if (await fn()) return; } catch (err) { last = err; }
        if (Date.now() > end) throw new Error(`timed out waiting for ${label}${last ? ': ' + last.message : ''}`);
        await sleep(35);
    }
}

let h, browser, tmpDir, ann, pal, base, annWs, palWs;

const sendGlobal = async (message) => {
    const sep = `pal separator ${++sepSeq}`;
    palWs.sendJson({ type: 'chat', message: sep });
    await palWs.next((m) => m.type === 'chat' && m.message === sep);
    h.advance(1100);
    annWs.sendJson({ type: 'chat', message });
    await annWs.next((m) => m.type === 'chat' && m.message === message);
};
const sendRoom = async (message) => {
    const sep = await h.http('POST', '/api/chat/rooms/decor-club/messages', { token: pal.token, body: { message: `pal separator ${++sepSeq}` } });
    assert.strictEqual(sep.status, 201, sep.text);
    return await h.http('POST', '/api/chat/rooms/decor-club/messages', { token: ann.token, body: { message } });
};
const announce = (key, decor) => h.http('POST', '/internal/chat/invalidate', { body: { key, user: ann.id, decor }, token: h.serviceToken(['chat.cache.invalidate']) });

async function applyTheme(pg, theme) {
    return await pg.evaluate(`(() => {
        const vars = ${JSON.stringify(THEMES[theme])};
        if (window.OpenVibeThemeLoader && typeof window.OpenVibeThemeLoader.applyVars === 'function') {
            window.OpenVibeThemeLoader.applyVars(vars);
        } else {
            const root = document.documentElement;
            for (const [k, v] of Object.entries(vars)) if (k.startsWith('--')) root.style.setProperty(k, v);
            root.style.setProperty('--bg', vars['--bg-primary'] || '#0b1020');
            root.style.setProperty('--panel', vars['--bg-secondary'] || '#121a2c');
            root.style.setProperty('--text', vars['--text-primary'] || '#e8edf6');
            root.style.setProperty('--muted', vars['--text-secondary'] || '#98a6bd');
            root.style.setProperty('--line', vars['--border-color'] || '#223049');
        }
        return document.documentElement.style.getPropertyValue('--bg-primary') === vars['--bg-primary'];
    })()`);
}

const rowExpr = (surface, text) => `(() => {
    const rows = [...document.querySelectorAll(${JSON.stringify(surface === 'embed' ? '#re-thread .re-msg' : '#oc-feed .oc-msg')})];
    const row = rows.find((el) => el.textContent.includes(${JSON.stringify(text)}));
    if (!row) return { found: false };
    const name = row.querySelector(${JSON.stringify(surface === 'embed' ? '.re-name' : '.oc-name-text')});
    if (!name) return { found: true, named: false };
    const hat = row.querySelector('.ov-hat');
    const badge = row.querySelector('.ov-badge');
    const rect = row.getBoundingClientRect();
    const nameRect = name.getBoundingClientRect();
    const hatRect = hat && hat.getBoundingClientRect();
    return {
        found: true, named: true,
        fx: [...name.classList].filter((c) => /^(ov-fx|name-fx-|ov-px|px-)/.test(c)),
        pxChars: name.dataset.ovPxChars || '',
        hat: hat ? hat.textContent : '',
        hatCount: row.querySelectorAll('.ov-hat').length,
        hatVisible: !hat || (hatRect.width > 0 && hatRect.height > 0),
        badge: !!badge,
        badgeCount: row.querySelectorAll('.ov-badge').length,
        badgeLoaded: !badge || badge.tagName !== 'IMG' || (badge.complete && badge.naturalWidth > 0),
        subject: name.getAttribute('data-ov-subject') || name.getAttribute('data-ov-user') || '',
        rowLeft: Math.round(rect.left), rowRight: Math.round(rect.right), rowWidth: Math.round(rect.width),
        nameLeft: Math.round(nameRect.left), nameRight: Math.round(nameRect.right),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        vw: window.innerWidth,
        bgVar: document.documentElement.style.getPropertyValue('--bg-primary').trim(),
        bodyBg: getComputedStyle(document.body).backgroundColor,
    };
})()`;

async function readRow(pg, surface, text) {
    return await pg.evaluate(rowExpr(surface, text));
}

async function assertRow(pg, item, surface, text, state, expectBg) {
    const row = await readRow(pg, surface, text);
    const label = `${item.width}px ${item.theme} ${surface} ${text}`;
    assert.ok(row.found && row.named, `${label}: row and marked name rendered: ${JSON.stringify(row)}`);
    assert.strictEqual(row.subject, ann.subject_id, `${label}: marked name`);
    assert.strictEqual(row.vw, item.width, `${label}: viewport width`);
    assert.ok(row.overflow <= 1, `${label}: no horizontal page overflow (${row.overflow})`);
    assert.ok(row.rowLeft >= -1 && row.rowRight <= row.vw + 1, `${label}: row fits viewport (${row.rowLeft}..${row.rowRight} of ${row.vw})`);
    assert.ok(row.nameLeft >= row.rowLeft - 1 && row.nameRight <= row.rowRight + 1, `${label}: name fits its row (${row.nameLeft}..${row.nameRight} in ${row.rowLeft}..${row.rowRight})`);
    assert.strictEqual(row.bgVar, expectBg, `${label}: theme applied (${row.bgVar})`);
    assert.ok(row.bodyBg && row.bodyBg !== 'rgba(0, 0, 0, 0)', `${label}: theme paints the page`);
    if (state === 'crown') {
        assert.ok(row.fx.includes('ov-fx') && row.fx.includes('name-fx-rainbow'), `${label}: name effect class (${row.fx.join(' ')})`);
        assert.ok(row.fx.includes('ov-px') && row.fx.includes('px-star') && row.pxChars === '✦✦✦', `${label}: particle class and chars (${row.fx.join(' ')} ${row.pxChars})`);
        assert.strictEqual(row.hat, '👑', `${label}: crown hat`);
        assert.strictEqual(row.hatCount, 1, `${label}: one hat`);
        assert.ok(row.hatVisible, `${label}: hat drawn`);
        assert.strictEqual(row.badge, true, `${label}: badge drawn`);
        assert.strictEqual(row.badgeCount, 1, `${label}: one badge`);
        assert.ok(row.badgeLoaded, `${label}: badge image loaded`);
    } else if (state === 'wizard') {
        assert.deepStrictEqual(row.fx, [], `${label}: old effect, particle and swap classes removed (${row.fx.join(' ')})`);
        assert.strictEqual(row.pxChars, '', `${label}: old particle chars removed`);
        assert.strictEqual(row.hat, '🧙', `${label}: wizard hat`);
        assert.strictEqual(row.hatCount, 1, `${label}: one hat`);
        assert.ok(row.hatVisible, `${label}: hat drawn`);
        assert.strictEqual(row.badge, false, `${label}: old badge removed`);
        assert.strictEqual(row.badgeCount, 0, `${label}: no badge`);
    } else {
        assert.deepStrictEqual(row.fx, [], `${label}: plain name has no item classes (${row.fx.join(' ')})`);
        assert.strictEqual(row.pxChars, '', `${label}: no particle chars`);
        assert.strictEqual(row.hat, '', `${label}: no hat`);
        assert.strictEqual(row.hatCount, 0, `${label}: no hat node`);
        assert.strictEqual(row.badge, false, `${label}: no badge`);
        assert.strictEqual(row.badgeCount, 0, `${label}: no badge node`);
    }
}

t('boot', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-decor-chrome-'));
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    h = await boot({ env: { PORT: String(port), CHAT_WEB_URL: base, ALLOWED_ORIGINS: base } });
    ann = h.addUser('decorann', { display_name: 'Decor Ann', subject: ids.newId('user') });
    pal = h.addUser('decorpal', { display_name: 'Decor Pal', subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(ann.id));
    await h.ctx.upsertUser(h.live.users.get(pal.id));
    h.live.decor.set(Number(ann.id), { cosmetic: { hatFX: { itemId: 'hat_basic_cap', hatChar: '🧢', cssClass: '🧢', animated: null } }, tag: null });
    await h.ctx.ensureDecor([ann.id]);

    const room = await h.http('POST', '/api/chat/rooms', { token: ann.token, body: { name: 'Decor Club', slug: 'decor-club' } });
    assert.strictEqual(room.status, 201, room.text);
    const joined = await h.http('POST', '/api/chat/rooms/decor-club/join', { token: pal.token });
    assert.strictEqual(joined.status, 200, joined.text);
    annWs = await h.ws({ token: ann.token });
    annWs.sendJson({ type: 'join', token: ann.token });
    await annWs.next((m) => m.type === 'auth');
    palWs = await h.ws({ token: pal.token, ip: '203.0.113.11' });
    palWs.sendJson({ type: 'join', token: pal.token });
    await palWs.next((m) => m.type === 'auth');
    const roomLine = await sendRoom(R0);
    assert.strictEqual(roomLine.status, 201, roomLine.text);
    await sendGlobal(G0);

    browser = await b.launch({ tmpDir, args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'] });
});

t('mounted Global, room and embed redraw existing and new rows at 390/1280 in Paper and Vibe', async () => {
    const surfaces = ['global', 'room', 'embed'];
    const combos = [];
    for (const surface of surfaces) {
        for (const width of [390, 1280]) {
            for (const theme of ['paper', 'vibe']) combos.push({ surface, width, theme });
        }
    }
    const blocked = ['*://openvibe.network/*', '*://*.openvibe.network/*', '*://openvibe.live/*', '*://*.openvibe.live/*',
        'https://cdn*/*', 'https://fonts*/*', 'https://static.cloudflareinsights.com/*'];
    const clientsBefore = h.chatServer.clients.size;
    const bySurface = {};
    for (const surface of surfaces) {
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width: 390, height: 844, block: blocked });
        await pg.send('Fetch.enable', { patterns: [{ urlPattern: 'https://openvibe.media/*', requestStage: 'Request' }] });
        pg.on('Fetch.requestPaused', (p) => {
            pg.send('Fetch.fulfillRequest', {
                requestId: p.requestId, responseCode: 200,
                responseHeaders: [{ name: 'Content-Type', value: 'image/png' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
                body: PNG,
            }).catch(() => {});
        });
        await pg.send('Network.setCookie', { name: 'ov_token', value: ann.token, url: base + '/' });
        const pathname = surface === 'global' ? '/' : surface === 'room' ? '/r/decor-club' : '/embed/room/decor-club';
        const nav = await pg.send('Page.navigate', { url: base + pathname });
        assert.ok(!nav.errorText, `${surface} navigate: ${nav.errorText || ''}`);
        bySurface[surface] = { pg, ctx };
    }
    for (const item of combos) item.pg = bySurface[item.surface].pg;
    await waitUntil(() => h.chatServer.clients.size >= clientsBefore + surfaces.length, 'chat sockets connected', 15000);
    await Promise.all(surfaces.map(async (surface) => {
        const pg = bySurface[surface].pg;
        await waitUntil(() => pg.evaluate('document.readyState === "complete"'), `${surface} load`);
        if (surface !== 'embed') await waitUntil(() => pg.evaluate('!!window.OpenVibeThemeLoader'), `${surface} theme loader`);
        const existing = surface === 'global' ? G0 : R0;
        await waitUntil(() => readRow(pg, surface, existing).then((r) => r.found && r.named), `${surface} existing row`);
    }));

    async function setCombo(item) {
        const height = item.width === 390 ? 844 : 900;
        await item.pg.send('Emulation.setDeviceMetricsOverride', { width: item.width, height, deviceScaleFactor: 1, mobile: item.width < 700 });
        await waitUntil(() => item.pg.evaluate(`window.innerWidth === ${item.width}`), `${item.surface} ${item.width} viewport`);
        const themeOk = await applyTheme(item.pg, item.theme);
        assert.strictEqual(themeOk, true, `${item.surface} ${item.width} ${item.theme}: theme variables applied`);
    }
    async function assertCombos(surface, texts, state) {
        for (const item of combos.filter((c) => c.surface === surface)) {
            await setCombo(item);
            for (const text of texts) await assertRow(item.pg, item, surface, text, state, THEMES[item.theme]['--bg-primary']);
        }
    }
    async function waitRows(surface, texts, fn, label) {
        await waitUntil(async () => {
            const rows = await Promise.all(texts.map((text) => readRow(bySurface[surface].pg, surface, text)));
            return rows.every(fn);
        }, `${surface} ${label}`, 12000);
    }

    // Equip: every existing row redraws in place, and rows posted afterwards use the new decor.
    const first = {
        nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' },
        particleFX: { itemId: 'px_star', cssClass: 'px-star', chars: '✦✦✦' },
        hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' },
        badgeFX: { mediaId: MEDIA },
        voiceFX: { itemId: 'voice_deep', pitch: 0.8, rate: 1 },
    };
    assert.strictEqual((await announce('chrome:decor:equip', first)).status, 200);
    const isCrown = (r) => r.found && r.hat === '👑' && r.fx.includes('name-fx-rainbow') && r.badge;
    await Promise.all(surfaces.map((surface) => waitRows(surface, [surface === 'global' ? G0 : R0], isCrown, 'existing crown')));
    await sendGlobal(G1);
    assert.strictEqual((await sendRoom(R1)).status, 201);
    await Promise.all(surfaces.map((surface) => waitRows(surface, [surface === 'global' ? G1 : R1], (r) => r.found, 'new crown row')));
    for (const surface of surfaces) await assertCombos(surface, surface === 'global' ? [G0, G1] : [R0, R1], 'crown');

    // Swap: existing and new rows redraw to the wizard, and a row posted after the swap uses it too.
    const swap = { hatFX: { itemId: 'hat_wizard', hatChar: '🧙', cssClass: '🧙', animated: 'float' } };
    assert.strictEqual((await announce('chrome:decor:swap', swap)).status, 200);
    const isWizard = (r) => r.found && r.hat === '🧙' && !r.badge && r.fx.length === 0;
    await Promise.all(surfaces.map((surface) => waitRows(surface, surface === 'global' ? [G0, G1] : [R0, R1], isWizard, 'swap redraw')));
    await sendGlobal(G2);
    assert.strictEqual((await sendRoom(R2)).status, 201);
    await Promise.all(surfaces.map((surface) => waitRows(surface, [surface === 'global' ? G2 : R2], (r) => r.found, 'new wizard row')));
    for (const surface of surfaces) await assertCombos(surface, surface === 'global' ? [G0, G1, G2] : [R0, R1, R2], 'wizard');

    // Unequip: all rows clear, and a row posted after the clear stays plain.
    assert.strictEqual((await announce('chrome:decor:clear', {})).status, 200);
    const isPlain = (r) => r.found && !r.hat && !r.badge && r.fx.length === 0;
    await Promise.all(surfaces.map((surface) => waitRows(surface, surface === 'global' ? [G0, G1, G2] : [R0, R1, R2], isPlain, 'clear redraw')));
    await sendGlobal(G3);
    assert.strictEqual((await sendRoom(R3)).status, 201);
    await Promise.all(surfaces.map((surface) => waitRows(surface, [surface === 'global' ? G3 : R3], (r) => r.found, 'new plain row')));
    for (const surface of surfaces) await assertCombos(surface, surface === 'global' ? [G0, G1, G2, G3] : [R0, R1, R2, R3], 'plain');

    for (const surface of surfaces) {
        const bad = bySurface[surface].pg.state.errors.filter((e) => e.source === 'exception');
        assert.deepStrictEqual(bad, [], `${surface}: no page exceptions`);
    }
    console.log('decor-updates-chrome: Global, room and embed existing/new rows redraw crown/badge/rainbow, swap to wizard and clear at 390/1280 Paper/Vibe');
});

// 12-22 (review of 62a42120, held-inventory-equip-swap-clear-history): the shared items renderer (navbar.js ->
// OpenVibeItems.decorate) marks a name, asks Inventory, and dresses that same name when the answer comes. An answer held
// past Live's announcement must not draw the older set back over the newer one, on rows already there and on earlier
// history prepended either before or after the announcement, through equip, swap and clear.
t('held-inventory-equip-swap-clear-history', async () => {
    const HG = 'global held history line';
    const NG = 'global held latest line';
    const HR = 'room held history line';
    const NR = 'room held latest line';
    const OLD_MEDIA = 'med_01JZ' + '0'.repeat(20) + 'C2';
    // What Inventory answers late: an older name effect and badge for Ann, an effect for Pal (to see the answer land).
    const STALE = { equipped: [
        { subject: ann.subject_id, slots: { 'live.name_effect': { token: 'name-fx-neon' }, 'network.badge': { media_id: OLD_MEDIA } } },
        { subject: pal.subject_id, slots: { 'live.name_effect': { token: 'name-fx-neon' } } },
    ] };
    const room = await h.db.get('SELECT id FROM rooms WHERE slug = ?', ['decor-club']);
    // Each latest line sits behind more than a page (50) of Pal's lines, so its history line comes only with a page of
    // earlier history.
    await sendGlobal(HG);
    for (let i = 0; i < 55; i++) {
        await h.db.run("INSERT INTO chat_messages (user_id, username, message, message_type, is_global, subject_id) VALUES (?, ?, ?, 'chat', 1, ?)",
            [pal.id, 'decorpal', `pal global filler ${i}`, pal.subject_id]);
    }
    await sendGlobal(NG);
    assert.strictEqual((await sendRoom(HR)).status, 201);
    for (let i = 0; i < 55; i++) {
        await h.db.run('INSERT INTO room_messages (room_id, user_id, subject_id, message) VALUES (?, ?, ?, ?)',
            [room.id, pal.id, pal.subject_id, `pal room filler ${i}`]);
    }
    assert.strictEqual((await sendRoom(NR)).status, 201);

    const blocked = ['*://*.openvibe.network/*', '*://openvibe.live/*', '*://*.openvibe.live/*',
        'https://cdn*/*', 'https://fonts*/*', 'https://static.cloudflareinsights.com/*'];
    const crown = {
        nameFX: { itemId: 'fx_rainbow', cssClass: 'name-fx-rainbow' },
        particleFX: { itemId: 'px_star', cssClass: 'px-star', chars: '✦✦✦' },
        hatFX: { itemId: 'hat_crown', hatChar: '👑', cssClass: '👑', animated: 'pulse' },
        badgeFX: { mediaId: MEDIA },
    };
    const wizard = { hatFX: { itemId: 'hat_wizard', hatChar: '🧙', cssClass: '🧙', animated: 'float' } };
    const steps = { crown: [['crown', crown]], wizard: [['crown', crown], ['wizard', wizard]], plain: [['crown', crown], ['wizard', wizard], ['plain', {}]] };
    const isState = {
        crown: (r) => r.found && r.hat === '👑' && r.fx.includes('name-fx-rainbow') && r.badge,
        wizard: (r) => r.found && r.hat === '🧙' && !r.badge && r.fx.length === 0,
        plain: (r) => r.found && !r.hat && !r.badge && r.fx.length === 0,
    };
    const scenarios = [];
    for (const surface of ['global', 'room']) {
        scenarios.push({ surface, state: 'crown', history: 'before', width: 390, theme: 'paper' });
        scenarios.push({ surface, state: 'wizard', history: 'after', width: 1280, theme: 'vibe' });
        scenarios.push({ surface, state: 'plain', history: 'after', width: 390, theme: 'vibe' });
    }
    let seq = 0;
    for (const sc of scenarios) {
        const [hist, latest] = sc.surface === 'global' ? [HG, NG] : [HR, NR];
        const label = `${sc.surface} ${sc.state} (history ${sc.history} the announcement)`;
        const ctx = await browser.newContext();
        const pg = await b.openPage(browser, ctx, { width: sc.width, height: sc.width === 390 ? 844 : 900, block: blocked });
        const held = [];
        const heldHistory = [];
        // Inventory's answers and the page's earlier-history reads wait until the test lets them through.
        await pg.send('Fetch.enable', { patterns: [{ urlPattern: 'https://openvibe.media/*', requestStage: 'Request' }, { urlPattern: 'https://openvibe.network/*', requestStage: 'Request' },
            { urlPattern: `${base}/api/chat/*before=*`, requestStage: 'Request' }] });
        pg.on('Fetch.requestPaused', (p) => {
            const url = p.request.url;
            if (url.startsWith(base + '/')) heldHistory.push(p);
            else if (url.startsWith('https://openvibe.media/')) {
                pg.send('Fetch.fulfillRequest', {
                    requestId: p.requestId, responseCode: 200,
                    responseHeaders: [{ name: 'Content-Type', value: 'image/png' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
                    body: PNG,
                }).catch(() => {});
            } else if (url.startsWith('https://openvibe.network/api/frame/items/equipped?')) held.push(p);
            else pg.send('Fetch.failRequest', { requestId: p.requestId, errorReason: 'BlockedByClient' }).catch(() => {});
        });
        await pg.send('Network.setCookie', { name: 'ov_token', value: ann.token, url: base + '/' });
        const nav = await pg.send('Page.navigate', { url: base + (sc.surface === 'global' ? '/' : '/r/decor-club') });
        assert.ok(!nav.errorText, `${label} navigate: ${nav.errorText || ''}`);
        await waitUntil(() => pg.evaluate('document.readyState === "complete" && !!window.OpenVibeItems && !!window.OpenVibeThemeLoader'), `${label} load`);
        await waitUntil(() => readRow(pg, sc.surface, latest).then((r) => r.found && r.named), `${label} latest row`);
        assert.strictEqual((await readRow(pg, sc.surface, hist)).found, false, `${label}: the history line is not on the first page`);
        // Inventory is asked about Ann's name and does not answer yet.
        await waitUntil(() => held.some((p) => decodeURIComponent(p.request.url).includes(ann.subject_id)), `${label} Inventory asked about Ann`);
        const loadHistory = async () => {
            if (!heldHistory.length) await pg.evaluate(`(() => { const f = document.getElementById('oc-feed'); f.scrollTop = 0; f.dispatchEvent(new Event('scroll')); })()`);
            await waitUntil(() => heldHistory.length > 0, `${label} earlier history asked for`);
            for (const p of heldHistory.splice(0)) await pg.send('Fetch.continueRequest', { requestId: p.requestId });
            await waitUntil(() => readRow(pg, sc.surface, hist).then((r) => r.found && r.named), `${label} history row`);
        };
        if (sc.history === 'before') await loadHistory();
        // Each announcement in turn, drawn before the next, so the page has the last one before Inventory answers.
        const rows = sc.history === 'before' ? [latest, hist] : [latest];
        for (const [state, decor] of steps[sc.state]) {
            assert.strictEqual((await announce(`chrome:decor:held:${++seq}`, decor)).status, 200);
            await waitUntil(async () => (await Promise.all(rows.map((text) => readRow(pg, sc.surface, text)))).every(isState[state]), `${label} announced ${state}`);
        }
        // Inventory's older answer lands now; Pal's name taking it shows it was drawn.
        const body = Buffer.from(JSON.stringify(STALE)).toString('base64');
        for (const p of held.splice(0)) {
            await pg.send('Fetch.fulfillRequest', {
                requestId: p.requestId, responseCode: 200,
                responseHeaders: [{ name: 'Content-Type', value: 'application/json' }, { name: 'Access-Control-Allow-Origin', value: '*' }],
                body,
            });
        }
        await waitUntil(() => pg.evaluate(`[...document.querySelectorAll('#oc-feed .oc-msg[data-user="${pal.id}"] .oc-name-text')].some((n) => n.classList.contains('name-fx-neon'))`), `${label} Inventory answer drawn`);
        await pg.evaluate(`window.OpenVibeItems.equipped([${JSON.stringify(ann.subject_id)}]).then(() => true)`);
        if (sc.history === 'after') await loadHistory();
        assert.strictEqual(await applyTheme(pg, sc.theme), true, `${label}: theme variables applied`);
        const item = { width: sc.width, theme: sc.theme };
        for (const text of [latest, hist]) await assertRow(pg, item, sc.surface, text, sc.state, THEMES[sc.theme]['--bg-primary']);
        const bad = pg.state.errors.filter((e) => e.source === 'exception');
        assert.deepStrictEqual(bad, [], `${label}: no page exceptions`);
        await ctx.dispose();
    }
    console.log('decor-updates-chrome: a held Inventory answer leaves Global and room rows, and history before/after, on the announced crown, wizard and plain');
});

t.run(async () => {
    if (annWs) annWs.close();
    if (palWs) palWs.close();
    if (browser) await browser.close();
    if (h) await h.close();
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});
