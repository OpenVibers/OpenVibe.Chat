'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { boot, suite } = require('./helpers');

const t = suite('visible anon terminology');
let h;
const oldWord = /\bguests?\b/i;
const visible = (html) => html.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

t('rendered pages, help, embeds and llms use anon without changing routes or fields', async () => {
    h = await boot({ env: { CHAT_WEB_URL: 'https://openvibe.chat', CHAT_ARCHIVE_PAGES: '1' } });
    const read = async (route, isHtml = true) => {
        const response = await fetch(h.base + route, { redirect: 'manual' });
        assert.equal(response.status, 200, route);
        const text = await response.text();
        const words = isHtml ? visible(text) : text;
        assert.doesNotMatch(words, oldWord, route + ' has only anon terminology');
        return words;
    };
    assert.match(await read('/'), /As an anon.+chats that allow anons/);
    assert.match(await read('/vibe'), /As an anon, Vibe answers with Auto/);
    const owner = h.addUser('anonfixturechannel', { display_name: 'Fixture Channel' });
    await h.ctx.upsertUser(h.live.users.get(owner.id));
    assert.match(await read('/channel/anonfixturechannel'), /Sign in to chat/);
    assert.match(await read('/llms.txt', false), /Anons can read/);
    assert.match(await read('/llms-full.txt', false), /public rooms/);
    const db = require('../server/db/database');
    const row = await db.get("INSERT INTO chat_messages (anon_id, username, message, message_type, is_global, is_deleted, is_filtered, timestamp) VALUES ('anon31649', 'anon31649', 'An archive fixture', 'chat', 1, 0, 0, '2026-12-26T02:00:00.000Z') RETURNING id");
    assert.match(await read('/logs/m/c' + row.id), /A line by anon.*Anons and relayed names/);
    const api = await fetch(h.base + '/api/v1/archive/messages/c' + row.id).then((r) => r.json());
    assert.match(JSON.stringify(api), /"kind":"anon","name":"guest"/, 'archive JSON preserves its existing wire label');
});

t('web scripts name signed-out people anons, including counts and notices', () => {
    const web = (name) => fs.readFileSync(path.join(__dirname, '../public/web', name), 'utf8');
    const { tokenizer } = require('acorn');
    const chat = web('chat.js');
    assert.match(chat, /last\.anonCount === 1 \? ' anon' : ' anons'/);
    assert.match(chat, /oc-here-guest/);
    assert.match(web('call.js'), /p\.anonId \|\| 'Anon'/);
    const scripts = fs.readdirSync(path.join(__dirname, '../public/web')).filter((f) => f.endsWith('.js'));
    for (const file of scripts) {
        const tokens = tokenizer(web(file), { ecmaVersion: 'latest' });
        for (const tok of tokens) {
            if (!['string', 'template'].includes(tok.type.label) || typeof tok.value !== 'string') continue;
            if (tok.value === 'guest.') continue; // The Network error-code prefix is a protocol identifier.
            if (file === 'relay-platforms.js' && tok.value === 'guest') continue; // A stored source that is no platform: never shown.
            const words = visible(tok.value).replace(/[\w]+(?:[./-][\w]+)+/g, ' ');
            assert.doesNotMatch(words, oldWord, file + ' contains no old visible anon wording');
        }
    }
    const { authorLabel } = require('../server/archive/look');
    assert.equal(authorLabel({ kind: 'relay', name: 'Guest' }), 'Guest', 'a real display name is not rewritten');
    assert.equal(authorLabel({ kind: 'anon', name: 'guest' }), 'anon');
    const c = require('../server/chat/guest-caps').createGuestCaps({ allPerDay: 0 });
    assert.match(c.take('203.0.113.17', 'A synthetic message'), /^Anon chat is resting/);
    assert.ok('guests' in c.stats(), 'existing stats field is unchanged');
});

t.run(async () => { if (h) await h.close(); });
