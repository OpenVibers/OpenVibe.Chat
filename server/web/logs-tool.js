'use strict';
/**
 * Logs, a place in the chat (the owner, 12-31: "built into openvibe.chat as a feature … so the logs are a more easily
 * accessible and feature rich tool"): the rail's Logs tile opens /logs/look in the app's own shell, so openvibe.chat, the
 * chat window and openvibe.live/chat (the same pages in a frame) all have it. One search field; the newest public lines
 * first, or the lines with the words, each word lit; older lines come as the end comes near (public/web/logs-tool.js).
 *
 * It reads only through the public archive (server/archive/archive.js), as /logs and /api/v1/archive do, and draws each
 * line as /logs draws it (server/archive/look.js): what is out of the log stays out, held lines and covered words
 * included. It is there while the log is open to everybody (config.archivePages.enabled): before it opens (staff only)
 * there is no such page and no tile. The /logs pages stay for search engines, links and people without the app.
 *
 *   GET /logs/look?q=&cursor=          the page (it works without script: the form and an "Older lines" link)
 *   GET /logs/look?q=&cursor=&part=1   the lines alone for the script: { html, next, n, say, foot }, never kept
 */
const { esc } = require('./layout');
const shell = require('./shell');
const { ICONS: IC } = require('./icons');
const look = require('../archive/look');
const { createChatArchive } = require('../archive/archive');

const PAGE = 50;           // lines per answer: the first screen on a computer and a few more
const WORDS_MAX = 200;
let archive = null;
const arc = () => archive || (archive = createChatArchive(require('../db/database')));

/** What was typed, as one line of words (one value: ?q=a&q=b is its first). */
const wordsOf = (v) => String((Array.isArray(v) ? v[0] : v) || '').replace(/\s+/g, ' ').trim().slice(0, WORDS_MAX);
const cursorOf = (v) => { const c = Array.isArray(v) ? v[0] : v; return typeof c === 'string' && c.length <= 2000 ? c : undefined; };

/** One answer: the lines (newest first) as /logs draws them, and where the next older ones start. */
async function read({ q, cursor }) {
    const page = q
        ? await arc().search({ q, order: 'desc', limit: PAGE, cursor })
        : await arc().messages({ order: 'desc', limit: PAGE, cursor });
    return { html: page.messages.length ? look.messageList(page.messages, { q }) : '', next: page.nextCursor || null, n: page.messages.length, lines: page.messages };
}

const lookHref = (q, cursor) => {
    const s = new URLSearchParams({ ...(q ? { q } : {}), ...(cursor ? { cursor } : {}) }).toString();
    return `/logs/look${s ? `?${s}` : ''}`;
};
const sayOf = (q, n) => (n ? (q ? 'Lines with these words, newest first.' : 'What was said in public, newest first.')
    : (q ? 'No public lines with these words. Lines taken out of the log never show.' : 'No public lines yet.'));

/** Under the lines: the way to the older ones, or that the log starts there. */
const footOf = (q, got) => (got.next ? `<a class="oc-logs-more" data-oc-logs-more href="${esc(lookHref(q, got.next))}" rel="next">${IC.down}<span>Older lines</span></a>`
    : got.n ? '<span class="oc-muted">That is where the log starts.</span>' : '');

// The field looks in the log alone: the network's trending searches (openvibe-shared ov-trending) stay off it, and ↓ goes
// from it into the lines (public/web/logs-tool.js), not into trending chips.
function body({ q, got, cursor }) {
    return `<div class="oc-logs" data-oc-logs>
<header class="oc-logs-head">${shell.toList}<h1>Logs</h1><a class="oc-logs-pub" href="/logs">${IC.open}<span>Public pages</span></a></header>
<form class="oc-logs-find" method="get" action="/logs/look" role="search">
<label class="oc-logs-field">${IC.search}<input type="search" name="q" value="${esc(q)}" maxlength="${WORDS_MAX}" aria-label="Search the log" placeholder="Search the log" enterkeyhint="search" autocomplete="off" spellcheck="false" data-ov-trending="off" data-oc-logs-q><kbd aria-hidden="true">/</kbd></label>
<button type="submit" class="oc-logs-go">Search</button></form>
<p class="oc-logs-say" role="status" data-oc-logs-say>${esc(cursor ? 'Older lines.' : sayOf(q, got.n))}</p>
<div class="ov-logs oc-logs-lines" data-oc-logs-lines>${got.html}</div>
<p class="oc-logs-foot" data-oc-logs-foot>${footOf(q, got)}</p>
</div>`;
}

/** Mounts GET /logs/look on the site's router. page/viewerOf: server/web/pages.js's. */
function mountLogsTool(router, { config, page, viewerOf }) {
    router.get('/logs/look', async (req, res, next) => {
        try {
            if (!config.archivePages.enabled) return next();
            const q = wordsOf(req.query.q), cursor = cursorOf(req.query.cursor);
            const got = await read({ q, cursor });
            if (req.query.part === '1') return res.set('Cache-Control', 'no-store').json({ html: got.html, next: got.next, n: got.n, say: sayOf(q, got.n), foot: footOf(q, got) });
            const actor = await viewerOf(req);
            const me = actor.kind === 'user' ? actor.user : null;
            const [mine, dmUnread] = me ? await Promise.all([
                require('../rooms/servers').list(me).then((x) => x.mine).catch(() => []),
                require('../chat/dm').getTotalUnread(me.id).catch(() => 0),
            ]) : [[], 0];
            return await page(req, res, 200, {
                actor, shell: true, title: q ? `Logs: ${q}` : 'Logs', path: '/logs/look', robots: 'noindex, follow', footer: 'none',
                // A person on it who said no to AI training makes the page say no, as on the log (archive/ai-training.js).
                appStyle: 'logs-tool.css',
                lines: got.lines.map((m) => ({ subject: m.author.subjectId, source_platform: m.author.kind === 'relay' ? m.author.platform : null, username: m.author.name })),
                inlineStyles: [look.CSS], scripts: ['logs-tool.js'],
                body: shell.shell({
                    phoneRail: false,
                    rail: shell.rail({ logs: true, anon: !me, dmUnread, servers: shell.railServers(mine) }),
                    main: body({ q, got, cursor }), mainLabel: 'Logs', page: true,
                }),
            });
        } catch (err) { return next(err); }
    });
}

module.exports = { mountLogsTool, read, wordsOf, PAGE };
