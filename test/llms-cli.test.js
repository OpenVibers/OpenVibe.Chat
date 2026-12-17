'use strict';
// Task BF: Chat MCP discovery, command-line recipes executed on fixtures, and llms agent links.
const assert = require('assert');
const { execFileSync } = require('child_process');
const { ids } = require('openvibe-contracts');
const { boot, suite } = require('./helpers');

const jq = (selector, body) => JSON.parse(execFileSync('jq', ['-c', selector], { input: body, encoding: 'utf8' }).trim());
const SITE = 'https://openvibe.chat';
const t = suite('llms-cli');
let h, alice;

const req = async (path, headers = {}) => {
    const r = await fetch(`${h.base}${path}`, { headers, redirect: 'manual' });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, headers: r.headers, type: r.headers.get('content-type') || '', cache: r.headers.get('cache-control') || '', text, json };
};

t('boot fixtures', async () => {
    h = await boot({ env: { CHAT_WEB_URL: SITE } });
    alice = h.addUser('alice', { subject: ids.newId('user') });
    await h.ctx.upsertUser(h.live.users.get(alice.id));
    const rooms = require('../server/rooms/rooms');
    const servers = require('../server/rooms/servers');
    await rooms.create(alice, { name: 'Night Owls', topic: 'Late chats' });
    await rooms.create(alice, { name: 'Closed Room', slug: 'private-room', visibility: 'private' });
    await servers.create(alice, { name: 'Night Server', slug: 'night-server', description: 'Public server fixture' });
    await servers.create(alice, { name: 'Closed Server', slug: 'private-server', visibility: 'private' });
});

t('MCP card and agent descriptor advertise the network MCP server', async () => {
    const agent = await req('/.well-known/agent.json');
    assert.strictEqual(agent.status, 200);
    assert.strictEqual(agent.json.id, 'chat');
    assert.deepStrictEqual(agent.json.mcp, { transport: 'streamable-http', url: 'https://openvibe.services/mcp' });

    for (const path of ['/.well-known/mcp.json', '/.well-known/mcp']) {
        const mcp = await req(path);
        assert.strictEqual(mcp.status, 200, path);
        assert.match(mcp.type, /^application\/json/);
        assert.strictEqual(mcp.cache, 'public, max-age=3600');
        assert.strictEqual(mcp.json.site, 'openvibe.chat');
        assert.ok(mcp.json.servers.some((s) => s.url === 'https://openvibe.services/mcp' && s.transport === 'streamable-http'), path);
        assert.strictEqual(mcp.json.agentCard, 'https://openvibe.chat/.well-known/agent.json');
        assert.strictEqual(mcp.json.llms, 'https://openvibe.chat/llms.txt');
        assert.strictEqual(mcp.json.network_map, 'https://openvibe.network/llms.txt');
    }
});

t('documented CLI recipes run on rooms, servers and OpenAPI fixtures plus home Markdown', async () => {
    const roomsRes = await req('/api/chat/rooms');
    assert.strictEqual(roomsRes.status, 200);
    const roomsOut = jq('.public | map({slug, name})', roomsRes.text);
    assert.deepStrictEqual(roomsOut, roomsRes.json.public.map(({ slug, name }) => ({ slug, name })), 'rooms selector matches fixture');
    assert.ok(roomsOut.some((r) => r.slug === 'night-owls' && r.name === 'Night Owls'));
    assert.ok(!roomsOut.some((r) => r.slug === 'private-room'), 'private room stays out');

    const serversRes = await req('/api/chat/servers');
    assert.strictEqual(serversRes.status, 200);
    const serversOut = jq('.public | map({slug, name})', serversRes.text);
    assert.deepStrictEqual(serversOut, serversRes.json.public.map(({ slug, name }) => ({ slug, name })), 'servers selector matches fixture');
    assert.ok(serversOut.some((s) => s.slug === 'night-server' && s.name === 'Night Server'));
    assert.ok(!serversOut.some((s) => s.slug === 'private-server'), 'private server stays out');

    const open = await req('/openapi.json');
    assert.strictEqual(open.status, 200);
    const pathCount = jq('.paths | keys | length', open.text);
    assert.strictEqual(pathCount, Object.keys(open.json.paths || {}).length, 'OpenAPI selector matches fixture');
    assert.ok(pathCount > 0);

    const md = await req('/', { accept: 'text/markdown' });
    assert.strictEqual(md.status, 200);
    assert.match(md.type, /^text\/markdown/);
    assert.ok(md.text.includes('canonical: "https://openvibe.chat/"'), 'home Markdown twin names its canonical');
    assert.ok(md.text.includes('# Chat with everyone on OpenVibe'), 'home Markdown twin answers with the public page');
    const html = await req('/', { accept: 'text/html' });
    assert.strictEqual(html.status, 200);
    assert.match(html.type, /^text\/html/);
});

t('llms.txt has one Command line block, agent links and Optional last; llms-full keeps recipes first', async () => {
    const r = await req('/llms.txt');
    assert.strictEqual(r.status, 200);
    const text = r.text;
    assert.strictEqual((text.match(/## Command line/g) || []).length, 1, 'one Command line section');
    assert.ok(text.includes('curl -fsS "https://openvibe.chat/api/chat/rooms" | jq \'.public | map({slug, name})\''), 'rooms recipe');
    assert.ok(text.includes('curl -fsS "https://openvibe.chat/api/chat/servers" | jq \'.public | map({slug, name})\''), 'servers recipe');
    assert.ok(text.includes('curl -fsS "https://openvibe.chat/openapi.json" | jq \'.paths | keys | length\''), 'OpenAPI recipe');
    assert.ok(text.includes('curl -fsS -H "Accept: text/markdown" "https://openvibe.chat/" | head -20'), 'Markdown recipe');
    assert.ok(text.includes('https://openvibe.chat/.well-known/agent.json'), 'agent descriptor linked');
    assert.ok(text.includes('https://openvibe.chat/.well-known/mcp.json'), 'MCP card linked');
    assert.ok(text.includes('https://openvibe.chat/openapi.json'), 'OpenAPI linked');
    assert.ok(text.includes('https://openvibe.network/agents'), 'network front door linked');
    assert.ok(text.includes('```\n\n## Optional\n'), 'Command line ends before Optional');
    assert.ok(text.includes('\n## Optional\n') && text.lastIndexOf('\n## ') === text.indexOf('\n## Optional\n'), 'Optional remains last');
    for (const p of ['https://openvibe.chat/messages', 'https://openvibe.chat/settings', 'https://openvibe.chat/auth/', 'https://openvibe.chat/internal/', 'https://openvibe.chat/ws/', 'private-room', 'private-server']) {
        assert.ok(!text.includes(p), `private path absent: ${p}`);
    }

    const full = await req('/llms-full.txt');
    assert.strictEqual(full.status, 200);
    assert.ok(Buffer.byteLength(full.text, 'utf8') <= 512 * 1024, 'within maxBytes');
    assert.strictEqual((full.text.match(/## Command line/g) || []).length, 1, 'one Command line section in full text');
    assert.ok(full.text.indexOf('## Command line') < full.text.indexOf('## Pages'), 'recipes come before page content');
    assert.ok(full.text.includes('curl -fsS "https://openvibe.chat/api/chat/servers" | jq \'.public | map({slug, name})\''), 'full text carries recipes');
    assert.ok(full.text.includes('https://openvibe.chat/r/night-owls'), 'public room remains in full text');
    assert.ok(full.text.includes('https://openvibe.chat/s/night-server'), 'public server remains in full text');
    assert.ok(!full.text.includes('private-room') && !full.text.includes('private-server'), 'private fixtures stay out of full text');
});

t.run(async () => { if (h && h.close) await h.close(); });
