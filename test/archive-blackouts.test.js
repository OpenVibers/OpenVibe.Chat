'use strict';
/**
 * Words the public log covers: somebody posts another person's real name, the line stays and the name gets a black bar on
 * every page, in the titles and structured data, in the JSON API, in names, and the search does not find the line by it.
 * Only an administrator reads or changes the list.
 */
const assert = require('assert');
const { boot, suite } = require('./helpers');

const t = suite('archive-blackouts');
const SITE = 'https://openvibe.chat';
let h, admin, mod, plain, ref;
const go = async (method, path, { who = null, form = null, origin = SITE } = {}) => {
    const r = await fetch(`${h.base}${path}`, { method, redirect: 'manual', body: form ? new URLSearchParams(form).toString() : undefined,
        headers: { accept: 'text/html', ...(origin && method === 'POST' ? { origin } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(who ? { cookie: `ov_token=${who.token}`, authorization: `Bearer ${who.token}` } : {}) } });
    return { status: r.status, loc: r.headers.get('location') || '', robots: r.headers.get('x-robots-tag') || '', text: await r.text() };
};
const places = () => [`/logs/m/${ref}`, '/logs/relay/kick/2026-12-21', '/logs/relay/kick/9747/2026-12-21', '/logs/u/LoudFan?platform=kick', '/logs/search?q=orchid',
    '/api/v1/archive/messages?scope=relay', `/api/v1/archive/messages/${ref}`, '/api/v1/archive/search?scope=relay&q=orchid'];

t('boot', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE, CHAT_ARCHIVE_PAGES: '1' } });
    const db = require('../server/db/database');
    admin = h.addUser('boss', { role: 'admin' }); mod = h.addUser('modperson', { role: 'global_mod' }); plain = h.addUser('plainperson', { role: 'user' });
    const say = (message, at, username = '[Kick] LoudFan', channelName = 'Desk Stream') => db.logRelayMessage({ platform: 'kick', channel: '9747', channelName, username, message, sentAt: `2026-12-21T00:0${at}:00Z` });
    await say('orchid you alex Quillfeather', 1);
    await say('see www.QUILLFEATHER.example orchid', 2);
    await say("orchid at the Baker’s   Street house", 3);
    await say('nothing private in this orchid', 4, '[Kick] quillfeather_fan', 'Quillfeather watch');
    ref = `l${(await db.get("SELECT id FROM relay_log WHERE message LIKE 'orchid you%'")).id}`;
});

t('only an administrator finds the list', async () => {
    for (const who of [null, plain, mod]) {
        assert.strictEqual((await go('GET', '/logs/blackouts', { who })).status, 404);
        assert.strictEqual((await go('POST', '/logs/blackouts', { who, form: { words: 'Quillfeather' } })).status, 404);
    }
    const page = await go('GET', '/logs/blackouts', { who: admin });
    assert.strictEqual(page.status, 200); assert.match(page.robots, /noindex/); assert.ok(page.text.includes('Nothing is covered.'));
    assert.strictEqual((await go('POST', '/logs/blackouts', { who: admin, origin: 'https://evil.example', form: { words: 'Quillfeather' } })).status, 403, 'another site cannot post it');
    assert.strictEqual((await go('POST', '/logs/blackouts', { who: admin, origin: null, form: { words: 'Quillfeather' } })).status, 403, 'nor can a request that does not say where it is from');
    assert.ok((await go('GET', '/logs/search?q=Quillfeather')).text.includes('orchid'), 'before: the name is there');
});

t('covered everywhere at once, in any case and inside a longer word; the lines stay', async () => {
    for (const words of ['  quillfeather ', "baker's street", 'QUILLFEATHER']) assert.match((await go('POST', '/logs/blackouts', { who: admin, form: { words, note: 'a name' } })).loc, /done=added/);
    for (const path of places()) {
        const r = await go('GET', path);
        assert.strictEqual(r.status, 200, path);
        assert.ok(!/quillfeather/i.test(r.text), `${path} still says the name`);
        assert.ok(!/baker.{1,8}s\s+street/i.test(r.text), `${path} still says the street`);
        assert.ok(r.text.includes('██████') && r.text.includes('orchid'), `${path}: a bar, and the rest of the line`);
    }
    const line = (await go('GET', `/logs/m/${ref}`)).text;
    assert.ok(line.includes('orchid you alex <span class="ov-logs-black" role="img" aria-label="covered"'), 'drawn as a bar with a name');
    assert.ok(!(await go('GET', '/logs/relay/kick/2026-12-21')).text.includes('/logs/u/%E2%96%88'), 'a covered name is not a link');
    const list = (await go('GET', '/logs/blackouts', { who: admin })).text;
    assert.strictEqual((list.match(/\/delete"/g) || []).length, 2, 'the same word in capitals is one entry');
});

t('the search does not find a line by what it covers, alone or beside other words', async () => {
    for (const q of ['Quillfeather', 'alex quillfeather', 'orchid you alex Quillfeather', "Baker's Street"]) {
        for (const path of [`/logs/search?q=${encodeURIComponent(q)}`, `/api/v1/archive/search?scope=relay&q=${encodeURIComponent(q)}`]) {
            const r = await go('GET', path), found = path.startsWith('/api') ? JSON.parse(r.text).messages.length : (r.text.match(/<li class="ov-logs-line/g) || []).length;
            assert.strictEqual(r.status, 200, path);
            assert.strictEqual(found, 0, `${path} gives it away`);
        }
    }
    assert.ok((await go('GET', '/logs/search?q=orchid+alex')).text.includes(`/logs/m/${ref}`), 'what is left of the line is still found');
});

t('odd words are plain words, too short is refused, and uncovering brings the name back', async () => {
    for (const words of ['a.*b(c)[d]{2}', 'x\\y|z$^?+']) assert.match((await go('POST', '/logs/blackouts', { who: admin, form: { words } })).loc, /done=added/);
    assert.ok((await go('GET', '/logs/search?q=orchid')).text.includes('nothing private in this '), 'a pattern sign covers only itself');
    assert.match((await go('POST', '/logs/blackouts', { who: admin, form: { words: ' a ' } })).loc, /done=words/);
    const list = (await go('GET', '/logs/blackouts', { who: admin })).text;
    const id = /quillfeather[\s\S]*?\/logs\/blackouts\/(\d+)\/delete/.exec(list)[1];
    assert.strictEqual((await go('POST', `/logs/blackouts/${id}/delete`, { who: plain })).status, 404);
    assert.match((await go('POST', `/logs/blackouts/${id}/delete`, { who: admin })).loc, /done=removed/);
    assert.ok((await go('GET', `/logs/m/${ref}`)).text.includes('Quillfeather'));
});

