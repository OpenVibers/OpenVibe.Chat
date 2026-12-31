'use strict';
/**
 * Crawl and machine-readability artifacts for openvibe.chat (plan T11): robots.txt, llms.txt,
 * llms-full.txt and sitemap.xml, built from openvibe-shared/seo — the same toolkit the other
 * OpenVibe sites use.
 *
 * Every answer comes from public data only and never from the viewer: the global chat's last public
 * message, the rooms that are public and unarchived, and the site's own fixed pages. Direct
 * messages, your conversations, room settings, sign-in and private API paths are in no artifact;
 * public read API routes appear only in the Command line recipes. llms-full.txt and the sitemap read
 * the same public page catalogue.
 *
 * lastmod is the data's own timestamp (the newest public message, the room's last_message_at or its
 * created_at) — never "today", which would tell crawlers the whole site changed on every fetch.
 */
const express = require('express');
const seo = require('openvibe-shared/seo');
const cache = require('openvibe-shared/cache-policy');
const historyStore = require('../chat/history-store');
const rooms = require('../rooms/rooms');

// The date /.well-known/security.txt must be refreshed by: one year on, a person re-reads and re-commits it.
const SECURITY_EXPIRES = '2027-10-29T00:00:00.000Z';

/** A SQLite `DATETIME` ("YYYY-MM-DD HH:MM:SS", UTC) or ISO string as YYYY-MM-DD; null when unusable. */
function dayOf(ts) {
    const s = String(ts == null ? '' : ts);
    const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
    return m ? m[1] : null;
}

/**
 * Public, indexable pages: the fixed ones plus every public room, each with a real lastmod.
 * This is the one page catalogue: /sitemap.xml takes its paths and /llms-full.txt takes its titles
 * and descriptions, so the two can never describe different sites.
 */
async function publicPages(config) {
    const pages = (await rooms.list(null, { limit: 100 })).public;
    const out = [
        { path: '/', title: 'Global chat', text: 'The whole-network public chat: read the newest messages without an account and without JavaScript; signed-in people post here.', changefreq: 'hourly', priority: 1.0, lastmod: async () => await newestGlobalMessage() },
        { path: '/vibe', title: 'Actor, your agent', text: 'Chat with your Actor: it searches the web and OpenVibe, reads pages and pictures, remembers what it is asked to and sets up recurring work; each conversation is private to its person.', changefreq: 'weekly', priority: 0.9 },
        { path: '/rooms', title: 'Public rooms', text: 'Every public room without a server, with its topic and activity; anyone can read a public room.', changefreq: 'daily', priority: 0.8, lastmod: () => newestRoomActivity(pages) },
        { path: '/servers', title: 'Public servers', text: 'Public servers: groups with text and voice channels, roles and invites; anyone can read, signed-in people join.', changefreq: 'daily', priority: 0.8 },
        { path: '/updates', title: 'What shipped on OpenVibe.Chat and Party', text: 'The shared changelog for OpenVibe.Chat, newest first.', changefreq: 'daily', priority: 0.5 },
        { path: '/developers', title: 'Developers', text: 'Add a support inbox or a room to any website with one tag, use the visitor API, openvibe-sdk/chat, feeds from Claude Code and signed webhooks; the limits are stated here.', changefreq: 'weekly', priority: 0.6 },
    ];
    // The archive index joins the catalogue only with the pages themselves (on by default; CHAT_ARCHIVE_PAGES=0 drops both).
    if (config?.archivePages?.enabled) out.push({ path: '/logs', title: 'Chat logs archive', text: 'Every public message on OpenVibe.Chat — global chat and public rooms — searchable and crawlable; direct messages, private rooms and removed messages are never here.', changefreq: 'daily', priority: 0.8 });
    for (const r of pages) {
        out.push({
            path: `/r/${r.slug}`,
            title: `${r.name} — public room`,
            text: `Public room${r.topic ? ` about ${r.topic}` : ''}; ${r.kind === 'call' ? 'a voice and video call in the page' : 'a text room'} with ${r.message_count || 0} messages. Anyone can read it.`,
            changefreq: 'daily', priority: 0.6, lastmod: () => dayOf(r.last_message_at || r.created_at),
        });
    }
    // Public servers (server/rooms/servers.js): their front page, the first text channel.
    for (const sv of (await require('../rooms/servers').list(null, { limit: 100 })).public) {
        out.push({
            path: `/s/${sv.slug}`,
            title: `${sv.name} — public server`,
            text: `Public server${sv.description ? `: ${sv.description}` : ''}, with ${sv.members || 0} members and its text and voice channels. Anyone can read it.`,
            changefreq: 'daily', priority: 0.6, lastmod: () => dayOf(sv.created_at),
        });
    }
    return out;
}

/** The legal pages every OpenVibe site serves, named from the shared kit rather than retyped here. */
function legalPages() {
    const labels = { '/terms': 'Terms of use', '/privacy': 'Privacy policy', '/dmca': 'DMCA and takedown policy' };
    return require('openvibe-shared/legal').PATHS.map((path) => ({
        path, title: labels[path] || path.slice(1), text: `The ${(labels[path] || path.slice(1)).toLowerCase()} for OpenVibe.Chat, served by the site itself.`,
    }));
}

async function newestGlobalMessage() {
    try {
        const row = (await historyStore.page('global', { limit: 1 })).messages[0];
        return row ? dayOf(row.timestamp) : null;
    } catch { return null; }
}

function newestRoomActivity(pages) {
    const days = pages.map((r) => dayOf(r.last_message_at || r.created_at)).filter(Boolean).sort();
    return days.length ? days[days.length - 1] : null;
}

/**
 * The home page's JSON-LD: the site as a WebSite, the chat itself as the site's primary type (the
 * shared kit's WebApplication) and the page that carries it. Nothing about the reader or their
 * messages: the same three nodes for every crawler.
 */
function homeJsonLd(config) {
    const site = String(config.web.baseUrl).replace(/\/+$/, '');
    const name = 'OpenVibe.Chat';
    const description = 'Free chat rooms and group chat on OpenVibe.Chat: chat with everyone on the network, start a server with text and voice channels, message friends and call them. Free and open source.';
    return [
        seo.jsonLd.website({ name, url: site, description }),
        {
            ...seo.jsonLd.softwareApp({
                name, url: site, description, category: 'SocialNetworkingApplication',
                keywords: 'free chat rooms, group chat, chat rooms online, voice chat, AI assistant, community servers, video calls, direct messages, discord alternative, openvibe',
            }),
            featureList: [
                'Free public chat rooms anyone can read without an account',
                'Group chat and servers with text and voice channels, roles and invite links',
                'Direct messages and group conversations between people',
                'Voice and video calls for up to eight people',
                'Chat beside every OpenVibe.Live stream, with emotes and moderation',
                'One free OpenVibe account across every site',
            ],
        },
        seo.jsonLd.webPage({ name: 'Global chat', url: `${site}/`, description, siteUrl: site }),
    ];
}

function createDiscoveryRoutes({ config }) {
    const router = express.Router();
    const site = String(config.web.baseUrl).replace(/\/+$/, '');
    const abs = (p) => `${site}${p}`;
    const archiveOn = !!(config && config.archivePages && config.archivePages.enabled);
    const commandLine = () => `## Command line

Public rooms, servers, API paths and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${site}/api/chat/rooms" | jq '.public | map({slug, name})'
curl -fsS "${site}/api/chat/servers" | jq '.public | map({slug, name})'
curl -fsS "${site}/openapi.json" | jq '.paths | keys | length'
curl -fsS -H "Accept: text/markdown" "${site}/" | head -20
\`\`\`${archiveOn ? `

Public chat archive (public messages only; removed and private messages are never returned; the settings account opt-out hides messages from OpenVibe accounts, while relayed platform messages in the relay log are removed by the separate archive-removal process):

\`\`\`sh
curl -fsS "${site}/api/v1/archive/search?q=openvibe&limit=20" | jq '.messages[:3] | map({ref, permalink: "${site}/logs/m/" + .ref})'
curl -fsS "${site}/api/v1/archive/search?q=hello&scope=relay&platform=twitch&limit=20" | jq '.nextCursor'
curl -fsS "${site}/logs/sitemap.xml" | head -20
\`\`\`` : ''}`;

    // The prefetch rules the Speculation-Rules header names on Chat's pages (server/web/layout.js, plan 7.2).
    router.get('/speculation-rules.json', (req, res) => {
        res.set('Cache-Control', 'public, max-age=3600').type('application/speculationrules+json')
            .send(JSON.stringify(require('./layout').SPECULATION_RULES));
    });

    router.get('/robots.txt', (req, res) => {
        // The same rules as before, plus the search and AI crawlers the shared kit names by name and
        // the sitemap. Every previous Disallow is kept.
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(seo.robotsTxt({
            sitemaps: config.archivePages.enabled ? [abs('/sitemap.xml'), abs('/logs/sitemap.xml')] : [abs('/sitemap.xml')],
            allow: config.archivePages.enabled ? ['/', '/vibe', '/updates', '/developers', '/rooms', '/r/', '/servers', '/s/', '/logs/'] : ['/', '/vibe', '/updates', '/developers', '/rooms', '/r/', '/servers', '/s/'],
            // A person's own Vibe chats and memory (/vibe/…) are theirs: never crawled. /vibe itself is the app's front.
            disallow: ['/r/*/settings', '/s/*/settings', '/join/', '/messages', '/settings', '/auth/', '/api/', '/vibe/'],
        }) + `# Agent manifest: ${abs('/.well-known/agent.json')}\n`);
    });

    router.get('/llms.txt', (req, res) => {
        const archiveSection = { title: 'Public chat archive', links: [
            { title: 'Chat logs archive', url: abs('/logs'), note: 'every public message on OpenVibe.Chat — global chat and public rooms — readable without JavaScript, searchable and crawlable; direct messages, private rooms and removed messages are never in it' },
            // The search page is intentionally noindex (no Markdown twin), so keep its HTML URL.
            { title: 'Search the archive', url: abs('/logs/search'), html: true, note: 'whole-word search of public messages with filters for place, platform, author and time; the public JSON API is GET /api/v1/archive/search' },
            // /logs/u is a form entry point that redirects back to the index without ?name=; point at the index's
            // search box (which offers a name's page) and name the /logs/u/<name> pattern (or its required ?name= parameter) to reach a listing.
            { title: 'A person\'s public messages', url: abs('/logs'), html: true, note: 'type the name in the archive index\'s search box, or open /logs/u/<name> directly (GET /logs/u?name=<name>); a person or relayed name, newest first, with permalinks to each message' },
        ] };
        const optional = [
            { title: 'What shipped on OpenVibe.Chat and Party', url: abs('/updates') },
            { title: 'Sitemap', url: abs('/sitemap.xml'), note: 'the public pages above' },
            ...(archiveOn ? [{ title: 'Public archive sitemap', url: abs('/logs/sitemap.xml'), note: 'the archive day pages in the public chat archive' }] : []),
            { title: 'robots.txt', url: abs('/robots.txt') },
            { title: 'Full text for language models', url: abs('/llms-full.txt') },
        ];
        const llms = seo.llmsTxt({
            name: 'OpenVibe.Chat',
            // AGT-5: own pages link their Markdown twins (openvibe-shared 4.108.0). ## Optional is what an agent may skip.
            markdown: true,
            base: site,
            summary: 'OpenVibe.Chat: Vibe, OpenVibe\'s free assistant, global chat for the whole OpenVibe network, the chat of every stream on OpenVibe.Live, servers with text and voice channels, rooms, direct messages, calls and AI members.',
            details: 'One OpenVibe account works here and on every other OpenVibe site. Anons can read the global chat and public rooms without an account. Sign in to post in rooms and servers and to send direct messages. The global chat and the public room pages are readable as plain HTML without JavaScript and update live over the site\'s own WebSocket. Direct messages, room settings and per-person API routes are never listed here.'
                + (archiveOn ? ' Public chat is archived: public messages are searchable, crawlable and available through the public archive API; direct messages, private rooms, removed messages and opted-out messages are never included, and a person can hide their own public messages in settings.' : ''),
            sections: [
                { title: 'Start here', links: [
                    { title: 'Actor', url: abs('/vibe'), note: 'Your agent: searches the web and OpenVibe, reads pages and pictures, remembers what it is asked to, sets up recurring work; chats are private to the signed-in person' },
                    { title: 'Global chat', url: abs('/'), note: 'one room for everyone on OpenVibe, newest messages at the end' },
                    { title: 'Rooms', url: abs('/rooms'), note: 'every public room, with its topic and activity' },
                    { title: 'Servers', url: abs('/servers'), note: 'public servers: groups with text and voice channels, roles and invites' },
                ] },
                ...(archiveOn ? [archiveSection] : []),
                { title: 'Elsewhere on OpenVibe', links: [
                    { title: 'Go live free from your browser on OpenVibe.Live', url: 'https://openvibe.live/', note: 'free live streaming with or without OBS: browser and phone streaming, free RTMP for OBS, chat beside every stream' },
                    { title: 'Watch recordings and upload video free on OpenVibe.Video', url: 'https://openvibe.video/', note: 'stream recordings and clips, plus free video uploads with AI captions and chapters' },
                    { title: 'Public media library on OpenVibe.Media', url: 'https://openvibe.media/', note: 'every public video, clip, image and file on the network, playable without an account' },
                    { title: 'One free account for every OpenVibe site', url: 'https://openvibe.network/', note: 'one sign-in for chat, streaming, video, tools and games; open source and community run' },
                ] },
                { title: 'Build with it', links: [
                    { title: 'Developers', url: abs('/developers'), note: 'a support inbox or a room on any website with one tag, the visitor API, openvibe-sdk/chat, feeds from Claude Code, signed webhooks, the limits' },
                ] },
                { title: 'API and agents', links: [
                    { title: 'OpenAPI 3.1 document', url: abs('/openapi.json'), note: 'the public Chat API' },
                    { title: 'Agent descriptor', url: abs('/.well-known/agent.json'), note: 'API, OpenAPI, docs and policy' },
                    { title: 'MCP servers', url: abs('/.well-known/mcp.json'), note: 'the OpenVibe network MCP server' },
                    { title: 'The OpenVibe network for agents', url: 'https://openvibe.network/agents', note: 'every site and tool, MCP tools and CLI recipes' },
                ] },
            ],
            optional,
        });
        const body = llms.includes('\n## Optional\n')
            ? llms.replace('\n## Optional\n', `\n${commandLine()}\n\n## Optional\n`)
            : `${llms}\n${commandLine()}`;
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(body);
    });

    // The full AI map: the llms.txt header, then every public page with what it is. The page list comes
    // from publicPages() — the same catalogue the sitemap uses — plus the shared legal routes, so a page
    // cannot be added to one artifact and forgotten in the other.
    router.get('/llms-full.txt', async (req, res) => {
        const pages = [...(await publicPages(config)), ...legalPages()].map((p) => ({ url: abs(p.path), title: p.title, text: p.text }));
        res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(seo.llmsFull({
            site: 'OpenVibe.Chat',
            summary: 'OpenVibe.Chat: the global chat for the whole OpenVibe network, public rooms and servers with text and voice channels, Vibe the assistant, direct messages and calls.',
            base: site,
            maxBytes: 512 * 1024,
            sections: [
                // Recipes first so the 512 KiB truncation drops pages, never the command line.
                { title: 'Command line', pages: [{ title: 'curl and jq recipes', url: abs('/llms.txt'), text: commandLine().replace(/^## Command line\n\n/, '') }] },
                { title: 'Pages', pages },
            ],
        }));
    });

    router.get('/sitemap.xml', async (req, res) => {
        const urls = [];
        for (const p of await publicPages(config)) {
            const lastmod = p.lastmod ? await p.lastmod() : null;
            urls.push({ loc: abs(p.path), ...(lastmod ? { lastmod } : {}), changefreq: p.changefreq, priority: p.priority });
        }
        res.type('application/xml').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(seo.sitemapXml(urls));
    });

    // RFC 9116 (SEO-30). Contact, Expires and Canonical are required; Canonical is this site's own, from
    // the config, never a constant. Policy is listed only while https://openvibe.network/security answers
    // 200 (checked 2026-10-29). Expires is the date the file must be refreshed by: one year on, a person
    // re-reads and re-commits it.
    router.get('/.well-known/security.txt', (_req, res) => {
        res.type('text/plain; charset=utf-8').set('Cache-Control', 'public, max-age=86400').send([
            'Contact: mailto:security@openvibe.network',
            `Expires: ${SECURITY_EXPIRES}`,
            'Preferred-Languages: en',
            `Canonical: ${abs('/.well-known/security.txt')}`,
            'Policy: https://openvibe.network/security',
            '',
        ].join('\n'));
    });

    return router;
}

module.exports = { createDiscoveryRoutes, publicPages, dayOf, homeJsonLd };
