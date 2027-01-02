'use strict';
const { nameAttr } = require('./names');
/**
 * Support inboxes on openvibe.chat (server/inbox/inbox.js, docs/platform.md):
 *
 *   GET  /widget.js                  the one-tag loader any website includes (public/web/widget.js)
 *   GET  /embed/inbox/:id            the chat panel the widget opens in an iframe (public/web/embed.js); its
 *                                    Content-Security-Policy frame-ancestors are the inbox's allowed sites (any when none)
 *   GET  /inbox                      the inboxes a person works in, and a form to make one
 *   GET  /inbox/:id                  the inbox, on the network's conversation kit: the conversations in the kit's sidebar
 *                                    (the filters, then a row per visitor, waiting first), one open as the kit's thread,
 *                                    the reply box its composer; live through public/web/inbox.js (inbox_watch), styled
 *                                    by public/web/inbox.css. ?c=<conversation>&f=active|mine|waiting|resolved
 *   GET  /inbox/:id/settings         name, greeting, colour, Vibe's instructions and pages, allowed sites, people, the snippet
 *   POST /inbox · /inbox/:id/settings · /inbox/:id/members · /inbox/:id/members/:uid/delete ·
 *        /inbox/:id/c/:cid (reply) · /inbox/:id/c/:cid/status       forms, so all of it works without JavaScript
 */
const path = require('path');
const md = require('../../public/web/vibe-md.js');
const inboxes = require('../inbox/inbox');
const webhooks = require('../inbox/webhooks');
const actions = require('../inbox/actions');
const pictures = require('../rooms/pictures');
const { embedOf, sendExport } = require('../inbox/routes');
const records = require('../inbox/records');
const { esc, asset } = require('./layout');
const ui = require('./ui');
const shell = require('./shell');
const kit = require('openvibe-shared/kit');
const thread = require('openvibe-shared/thread');
// A visitor's initial, in a circle, beside their row.
const initialMark = (name) => `<span class="ib-av" aria-hidden="true">${esc(String(name || 'V').slice(0, 1).toUpperCase())}</span>`;
// A preview line without Markdown's marks (Vibe's answers are Markdown).
const plainText = (t) => String(t || '').replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`~]+|^#+\s*|^>\s*/gm, '').replace(/\s+/g, ' ').trim().slice(0, 140);

const WIDGET = path.join(__dirname, '..', '..', 'public', 'web', 'widget.js');
const TR_LANGS = [['en', 'English'], ['es', 'Spanish'], ['pt', 'Portuguese'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['nl', 'Dutch'], ['pl', 'Polish'], ['tr', 'Turkish'], ['ru', 'Russian'], ['uk', 'Ukrainian'], ['ar', 'Arabic'], ['hi', 'Hindi'], ['id', 'Indonesian'], ['vi', 'Vietnamese'], ['th', 'Thai'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese'], ['sv', 'Swedish']];
const STATUS = { bot: ['Vibe', 'ib-st-bot'], waiting: ['Waiting', 'ib-st-wait'], open: ['Open', 'ib-st-open'], resolved: ['Resolved', 'ib-st-done'] };
const json = (v, d) => { if (Array.isArray(v)) return v; try { return JSON.parse(v || 'null') || d; } catch { return d; } };
const ago = (ts) => {
    const t = Date.parse(String(ts || '').includes('T') ? ts : `${String(ts || '').replace(' ', 'T')}Z`);
    if (!Number.isFinite(t)) return '';
    const m = Math.round((Date.now() - t) / 60000);
    return m < 1 ? 'now' : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
};

function embedHtml(inbox) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Chat with ${esc(inbox.name)}</title>
<meta name="robots" content="noindex, nofollow">
<link rel="stylesheet" href="${asset('embed.css')}">
<link rel="stylesheet" href="/shared/ov-upload.css">
<script src="/shared/ov-upload.js" defer></script>
<script src="${asset('vibe-md.js')}" defer></script>
<script src="${asset('support-call.js')}" defer></script>
<script src="${asset('inbox-history.js')}" defer></script>
<script src="${asset('embed.js')}" defer></script>
</head>
<body style="--accent:${esc(inbox.color)}">
<div class="em" id="em" data-inbox="${esc(inbox.id)}" data-ai="${Number(inbox.ai_enabled) ? '1' : '0'}" data-people="${inboxes.peopleAnswer(inbox) ? '1' : '0'}" data-pics="${esc(pictures.publicUrl())}">
<header class="em-head"><span class="em-mark" aria-hidden="true">${esc(inbox.name.slice(0, 1).toUpperCase())}</span>
<div><b>${esc(inbox.name)}</b><span id="em-state">${(() => { const away = inboxes.publicConfig(inbox).away; return !Number(inbox.ai_enabled) ? (away ? `We're away: back ${away}.` : 'We usually reply within a few hours.') : !inboxes.peopleAnswer(inbox) ? 'Vibe, the assistant, answers right away.' : away ? `Vibe answers now; the team is back ${away}.` : 'Vibe answers right away. Ask for a person any time.'; })()}</span></div>
<button class="em-x" type="button" data-close aria-label="Close the chat">&times;</button></header>
<ol class="em-thread" id="em-thread" aria-live="polite"><li class="em-earlier" hidden><button type="button" data-inbox-earlier>Earlier messages</button></li><li class="em-msg em-them"><small>${esc(inbox.name)}</small><div class="em-bubble">${esc(inbox.greeting)}</div></li></ol>
<div class="em-handoff"><button type="button" id="em-person" hidden>Talk to a person</button></div>
<form class="em-composer" id="em-form"><label class="em-sr" for="em-input" hidden>Your message</label>
${pictures.enabled() ? '<button type="button" class="em-attach" id="em-attach" aria-label="Send a picture" title="Send a picture"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="2"/><path d="m21 16-5-5-9 9"/></svg></button>' : ''}
<textarea id="em-input" rows="1" maxlength="4000" placeholder="Write a message" aria-label="Your message"></textarea>
<button type="submit" aria-label="Send">&#8593;</button></form>
${pictures.enabled() ? `<dialog class="em-upload" data-em-upload-dialog aria-labelledby="em-upload-h"><div class="em-upload-head"><h2 id="em-upload-h">Send a picture</h2><button type="button" data-em-upload-close aria-label="Close"><svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div><div class="em-upload-body"><div data-em-upload data-accept="image/jpeg,image/png,image/gif,image/webp,image/avif"></div><div data-em-progress hidden></div></div></dialog>` : ''}
<p class="em-foot">Chat by <a href="https://openvibe.chat" target="_blank" rel="noopener">OpenVibe</a>${Number(inbox.ai_enabled) ? ' · Vibe can get things wrong' : ''}<span id="em-account"></span></p>
</div>
<noscript><p style="padding:16px">This chat needs JavaScript.</p></noscript>
</body>
</html>`;
}

function mountInboxPages(router, { page, viewerOf, needUser, sameSite, formLimit, notice, config }) {
    router.get('/widget.js', (req, res) => {
        res.set('Cache-Control', 'public, max-age=300').type('application/javascript').sendFile(WIDGET);
    });

    router.get('/embed/inbox/:id', async (req, res) => {
        const inbox = await inboxes.get(req.params.id);
        if (!inbox) return res.status(404).set('Cache-Control', 'no-store').type('html').send('<!DOCTYPE html><meta charset="utf-8"><title>Chat not found</title><p style="font-family:system-ui;padding:16px">This chat is not available.</p>');
        const origins = json(inbox.allowed_origins, []);
        const wsOrigin = config.web.baseUrl.replace(/^http/, 'ws');
        res.set('Content-Security-Policy', [
            "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: https:",
            `connect-src 'self' ${wsOrigin}`, `frame-ancestors ${origins.length ? origins.join(' ') : '*'}`,
            "base-uri 'self'", "form-action 'self'", "object-src 'none'",
        ].join('; ')).set('Cache-Control', 'no-store').set('X-Robots-Tag', 'noindex').type('html').send(embedHtml(inbox));
    });

    // ── The inbox's people ──
    const statusChip = (s) => `<span class="ib-st ${STATUS[s] ? STATUS[s][1] : ''}">${esc(STATUS[s] ? STATUS[s][0] : s)}</span>`;

    router.get('/inbox', async (req, res) => {
        const actor = await needUser(req, res, { about: 'A support inbox for your website: one tag puts a chat on your pages, Vibe answers from your pages, and you and your team reply here.' }); if (!actor) return;
        const mine = await inboxes.mine(actor.user);
        const list = mine.length
            ? `<ul class="ib-list">${mine.map((i) => `<li><a href="/inbox/${esc(i.id)}"><span class="ib-dot" style="background:${esc(i.color)}"></span><b>${esc(i.name)}</b>
<span class="oc-muted">${i.waiting ? `${i.waiting} waiting · ` : ''}${i.open} open · ${i.role === 'owner' ? 'owner' : 'agent'}</span></a></li>`).join('')}</ul>`
            : kit.empty({ icon: 'mail', title: 'No inboxes yet', text: 'Make one below, paste its snippet into your site, and visitors can write to you: Vibe answers first, you take over when it matters.' });
        const mineServers = (await require('../rooms/servers').list(actor.user)).mine;
        const dmUnread = await require('../chat/dm').getTotalUnread(actor.user.id);
        await page(req, res, 200, {
            actor, title: 'Inbox', path: '/inbox', active: 'inbox', robots: 'noindex, nofollow', shell: true, footer: 'none',
            body: shell.shell({
                rail: shell.rail({ dmUnread, servers: shell.railServers(mineServers) }),
                side: shell.sideInbox({ inboxes: mine, you: { name: actor.user.display_name || actor.user.username, status: 'Online', avatarUrl: actor.user.avatar_url || '' } }),
                sideLabel: 'Inbox',
                main: `<h1>Inbox</h1>
<p class="oc-muted">Live chat for your website or community: one line of HTML adds a chat bubble. Vibe, OpenVibe's assistant, answers visitors from your own instructions and pages, and hands them to you or your team when they ask for a person.</p>
${req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : ''}
${list}
<h2 id="oc-new-inbox">Make an inbox</h2>
<form class="oc-form oc-form--stack" method="post" action="/inbox">
<label>Name <input name="name" required minlength="2" maxlength="60" placeholder="Acme support"></label>
<label>Greeting <input name="greeting" maxlength="300" placeholder="Hi! Ask us anything."></label>
<label>What Vibe should know <textarea name="ai_instructions" rows="4" maxlength="4000" placeholder="We ship worldwide in 3-5 days. Refunds within 30 days. Hours: 9-5 PT."></textarea></label>
<label>Pages Vibe may read (one per line) <textarea name="knowledge_urls" rows="3" placeholder="https://example.com/faq"></textarea></label>
<p><button type="submit">Make the inbox</button></p></form>`,
                mainLabel: 'Inbox',
                page: true,
            }),
        });
    });

    router.post('/inbox', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        try { const inbox = await inboxes.create(actor.user, req.body || {}); res.redirect(303, `/inbox/${inbox.id}/settings?made=1`); }
        catch (err) { res.redirect(303, `/inbox?error=${encodeURIComponent(err.message || 'That did not work')}`); }
    });

    async function agentInbox(req, res) {
        // A whole number is a conversation, never a support inbox (those are inb_…): the Dock's Chat on every site
        // opened a remembered conversation at /inbox/<id> (Shared 4.405.0-4.409.0), and the owner saw "Inbox not found"
        // (12-12). It goes to the conversation, query kept.
        if (/^\d{1,12}$/.test(String(req.params.id || '')) && req.method === 'GET' && req.path === `/inbox/${req.params.id}`) {
            const q = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
            res.redirect(302, `/messages/${req.params.id}${q}`);
            return null;
        }
        const actor = await needUser(req, res); if (!actor) return null;
        const inbox = await inboxes.get(req.params.id);
        const role = inbox ? (await inboxes.access(inbox, actor.user)).role : null;
        if (!inbox || !role) { await page(req, res, 404, { actor, title: 'Inbox not found', path: '/inbox', robots: 'noindex, nofollow', body: '<h1>Inbox not found</h1><p><a href="/inbox">Your inboxes</a></p>' }); return null; }
        return { actor, inbox, role };
    }

    router.get('/inbox/:id', async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        await inboxPage(req, res, a, { open: req.query.c || null });
    });

    // The inbox page, with `open` as the conversation shown. A reply that did not send comes back here with its words in
    // the box and the reason under it (`draft`, `error`), so a form posted without JavaScript loses nothing.
    async function inboxPage(req, res, a, { open = null, status = 200, error = '', draft = '' } = {}) {
        const { actor, inbox } = a;
        const filter = ['active', 'mine', 'waiting', 'resolved'].includes(req.query.f) ? req.query.f : 'active';
        const list = await inboxes.conversations(inbox, { status: filter, user: actor.user });
        const team = await inboxes.members(inbox);
        const counts = (await inboxes.mine(actor.user)).find((i) => i.id === inbox.id) || { waiting: 0 };
        const nameOf = (id) => { const m = team.find((x) => x.user_id === Number(id)); return m ? (m.display_name || m.username) : null; };
        const current = open ? await inboxes.conversation(inbox, open) : null;
        const saved = await inboxes.savedReplies(inbox);
        const msgs = current ? await inboxes.messages(current) : [];
        if (current) await inboxes.markRead(inbox, current);
        const me = Number(actor.user.id);
        // The shell's side column lists the conversations; the main column is the DM-like thread (head, turns, composer).
        const pane = thread.page({
            sidebar: '',
            head: thread.head({ title: current ? (current.visitor_name || 'Visitor') : inbox.name, sidebar: null, actions: headActions({ inbox, current, team, me }) }),
            turns: current ? [...facts(current), ...msgs.map((m) => inboxTurn(m, current))] : [],
            empty: `<div class="ib-hello"><h2>${list.length ? 'Pick a conversation' : 'No conversations yet'}</h2><p>${list.length ? 'Waiting ones come first: those visitors asked for a person.' : 'Paste the snippet from Settings into your site. Visitors write; Vibe answers; you take over when it matters.'}</p></div>`,
            composer: current ? replyBox({ inbox, current, actor, saved, error, draft }) : '',
            label: current ? `Conversation with ${current.visitor_name || 'a visitor'}` : inbox.name,
        });
        const mineServers = (await require('../rooms/servers').list(actor.user)).mine;
        const dmUnread = await require('../chat/dm').getTotalUnread(actor.user.id);
        const body = `<div class="ibk" id="ib" data-inbox="${esc(inbox.id)}" data-conv="${current ? esc(current.id) : ''}">${shell.shell({
            rail: shell.rail({ dmUnread, servers: shell.railServers(mineServers) }),
            side: conversationsRail({ inbox, list, filter, current, me, nameOf, waiting: counts.waiting }),
            sideLabel: 'Conversations',
            main: pane,
            mainLabel: current ? `Conversation with ${current.visitor_name || 'a visitor'}` : inbox.name,
        })}</div>`;
        await page(req, res, status, {
            actor, shell: true, kit: true, upload: pictures.enabled(), appStyle: 'inbox.css', scripts: ['support-call.js', 'inbox.js'], active: 'inbox', path: `/inbox/${inbox.id}`, title: `${current ? `${current.visitor_name || 'Visitor'} · ` : ''}${inbox.name} · Inbox`, robots: 'noindex, nofollow', footer: 'none', body,
            page: { view: 'inbox', inbox: inbox.id, conversation: current ? current.id : null, call: !!(current && inboxes.convShape(current).call), latest: msgs.length ? msgs[msgs.length - 1].id : 0, me, filter, saved: saved.map((r) => ({ shortcut: r.shortcut, body: r.body })) },
        });
    }

    // ── The inbox on the network's conversation kit (openvibe-shared/thread and kit.sidebar, plan L55 C4) ──────────
    // The conversations are the kit's sidebar: the four filters as its rows, then one row per visitor (their initial,
    // name, when, a dot when they wait for a person, and a second line: who answers, then their last words). The open
    // conversation is the kit's thread: the visitor on the left with their initial, Vibe and the team on the right,
    // each bubble captioned with who wrote it; the reply box is the kit's composer. public/web/inbox.js keeps it live
    // and draws new rows and turns with the same markup.
    function conversationsRail({ inbox, list, filter, current, me, nameOf, waiting }) {
        const base = `/inbox/${inbox.id}`;
        const answeredBy = (c) => (c.assignee_id && c.status !== 'resolved' ? (Number(c.assignee_id) === me ? 'You' : nameOf(c.assignee_id) || 'Someone') : c.status === 'bot' ? 'Vibe' : '');
        const item = (c) => {
            const who = answeredBy(c);
            return {
                href: `${base}?c=${c.id}&f=${filter}`, label: `${c.visitor_name || 'Visitor'}${Number(c.verified) ? ' ✓' : ''}`,
                meta: `${c.rating ? (Number(c.rating) > 0 ? '👍 ' : '👎 ') : ''}${ago(c.last_message_at)}`,
                dot: c.status === 'waiting' ? 'needs' : null, mark: initialMark(c.visitor_name),
                sub: [who, plainText(c.preview)].filter(Boolean).join(' · ') || 'No messages yet',
                here: !!(current && c.id === current.id), attrs: { 'data-conv': c.id, 'data-who': who },
            };
        };
        const tab = (k, label, icon, extra = {}) => ({ href: `${base}?f=${k}`, label, icon, here: k === filter, ...extra });
        return kit.sidebar({
            id: 'ib-rail', label: 'Conversations',
            action: { href: `${base}/settings`, label: 'Settings and snippet', icon: 'pencil' },
            nav: [tab('active', 'Active', 'chat'), tab('mine', 'Mine', 'hand'), tab('waiting', 'Waiting', 'bell', { count: waiting }), tab('resolved', 'Resolved', 'check')],
            sections: [{ title: inbox.name, items: list.map(item), empty: filter === 'active' ? 'No conversations yet. Add the snippet from Settings to your site.' : 'None here.' }],
            foot: '<p class="ovt-side-foot"><a href="/inbox">All your inboxes</a></p>',
        });
    }

    // The head: who is on the line, then what can be done (resolve or reopen, a call, and More: who answers, back to Vibe).
    function headActions({ inbox, current, team, me }) {
        if (!current) return '';
        const base = `/inbox/${esc(inbox.id)}/c/${esc(current.id)}`;
        const tags = `<span class="ib-tags">${Number(current.verified) ? '<span class="ib-ok" title="Verified by your site">✓</span>' : ''}${statusChip(current.status)}${current.rating ? `<span class="ib-rate" title="${esc(current.rating_comment || 'The visitor\'s rating')}">${Number(current.rating) > 0 ? '👍' : '👎'}</span>` : ''}</span>`;
        const status = `<form method="post" action="${base}/status" class="ib-status">${current.status !== 'resolved' ? '<button class="ib-btn" name="status" value="resolved">Resolve</button>' : '<button class="ib-btn" name="status" value="open">Reopen</button>'}</form>`;
        const call = current.status !== 'resolved' && config.calls.enabled ? '<button type="button" class="ib-btn ib-call-btn" id="ib-call" hidden>Call</button>' : '';
        const assign = `<form method="post" action="${base}/assign" class="ib-assign"><label for="ib-assignee">Answered by</label><select id="ib-assignee" name="assignee" data-autosubmit><option value="">nobody yet</option>${team.map((m) => `<option value="${m.user_id}"${Number(current.assignee_id) === m.user_id ? ' selected' : ''}>${esc(m.user_id === me ? 'me' : (m.display_name || m.username))}</option>`).join('')}</select><noscript><button type="submit" class="ib-btn">Assign</button></noscript></form>`;
        const back = Number(inbox.ai_enabled) && current.status !== 'bot' && current.status !== 'resolved' ? `<form method="post" action="${base}/status"><button class="ib-btn" name="status" value="bot">Hand back to Vibe</button></form>` : '';
        return `<div class="ib-head-acts">${tags}${status}${call}<details class="ib-more"><summary class="ovt-btn" aria-label="More for this conversation" title="More">${thread.icon('more')}</summary><div class="ib-pop">${assign}${back}</div></details></div>`;
    }

    // What the team should know first: verified by their site, the rating, the page they wrote from. A line, not a turn.
    function facts(current) {
        const lines = [];
        if (Number(current.verified)) lines.push(`Verified by your site${current.visitor_email ? ` · <a href="mailto:${esc(current.visitor_email)}">${esc(current.visitor_email)}</a>` : ''} · id ${esc(current.external_id || '')}`);
        if (current.rating_comment) lines.push(`Rated ${Number(current.rating) > 0 ? '👍' : '👎'}: “${esc(current.rating_comment)}”`);
        if (current.page_url) lines.push(`From <a href="${esc(current.page_url)}" rel="noopener nofollow" target="_blank">${esc(current.page_url)}</a>`);
        return lines.length ? [`<li class="ib-facts">${lines.map((l) => `<p>${l}</p>`).join('')}</li>`] : [];
    }

    // One message as the kit's turn. The same markup as public/web/inbox.js turn().
    function inboxTurn(m, current) {
        const shown = m.author === 'agent' || m.account ? pictures.withoutLinks(m.body) : m.body;
        if (m.author === 'system') return `<li class="ovt-divider" data-id="${m.id}"><span>${esc(m.body)}</span></li>`;
        if (m.author === 'visitor') {
            const name = current.visitor_name || 'Visitor';
            return thread.turn({
                who: { name, initials: name.slice(0, 1).toUpperCase() },
                reply: `${shown ? `<div class="ovt-answer ib-text">${esc(shown)}</div>` : ''}${m.account ? pictures.pageHtml(m.body) : ''}${ui.linkCard(m.card)}`,
                attrs: { 'data-id': m.id, 'data-author': 'visitor' },
            });
        }
        const ai = m.author === 'ai';
        return thread.turn({
            you: { caption: ai ? 'Vibe (AI)' : (m.author_name || 'Agent'), html: `${ai ? `<div class="vb-md">${md.render(m.body)}</div>` : `<span class="ib-text">${esc(shown)}</span>${m.author === 'agent' ? pictures.pageHtml(m.body) : ''}`}${ui.linkCard(m.card)}` },
            reply: null, attrs: { 'data-id': m.id, 'data-author': ai ? 'ai' : 'agent' },
        });
    }

    // The reply box: the kit's composer, with a picture, a translation and the call above it while one is open.
    function replyBox({ inbox, current, actor, saved, error = '', draft = '' }) {
        const pic = pictures.enabled() ? `<button type="button" class="ovt-btn ib-pic-btn" id="ib-pic" title="Send a picture" aria-label="Send a picture">${thread.icon('attach')}<span class="ovt-sr">Send a picture</span></button><dialog class="ovk-sheet ib-upload" data-ib-upload-dialog aria-labelledby="ib-upload-h"><div class="ovk-sheet-head" data-ov-sheet-head><h2 id="ib-upload-h">Send a picture</h2><button type="button" class="ovk-icon-btn" data-ib-upload-close aria-label="Close">${thread.icon('close')}</button></div><div class="ovk-sheet-body"><div data-ib-upload data-accept="image/jpeg,image/png,image/gif,image/webp,image/avif"></div><div data-ib-progress hidden></div></div></dialog>` : '';
        const tr = `<label class="ib-tr-pick" hidden><span>Translate my reply into</span> <select id="ib-tr-to"><option value="">a language…</option>${TR_LANGS.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>`;
        const call = `<figure class="ib-screen" id="ib-screen" hidden><figcaption id="ib-screen-who"></figcaption><video id="ib-screen-video" autoplay playsinline muted></video><button type="button" id="ib-screen-full">Full screen</button></figure><div class="ib-callbar" id="ib-callbar" role="group" aria-label="Voice call" hidden><span class="ib-call-text" id="ib-call-text"></span><button type="button" id="ib-call-join" hidden>Join the call</button><button type="button" id="ib-call-mute" aria-pressed="false" hidden>Mute</button><button type="button" class="ib-call-end" id="ib-call-end">End call</button></div>`;
        return call + thread.composer({
            action: `/inbox/${inbox.id}/c/${current.id}`, name: 'message', id: 'ib-composer', label: 'Reply', maxlength: 4000,
            placeholder: `Reply as ${actor.user.display_name || actor.user.username}${saved.length ? ' · / for saved replies' : ''}`,
            tools: pic + tr, value: draft, note: error,
            foot: '<p class="ib-fine">Replying takes the conversation from Vibe.</p>',
        });
    }

    // A form message that did not send: its own words back, and why in plain words (a refusal says its reason; anything
    // else is a try-again). The page is drawn again rather than redirected, so the words never travel in an address.
    function unsent(err, text) {
        const refused = err instanceof inboxes.InboxError;
        if (!refused) console.warn(`[Inbox] a form message did not send: ${err && err.message}`);
        return {
            status: refused ? err.status : 503,
            error: refused ? err.message : 'That did not send. Please try again.',
            draft: String(text == null ? '' : text).slice(0, inboxes.LIMITS.body),
        };
    }

    router.post('/inbox/:id/c/:cid', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        const conv = await inboxes.conversation(a.inbox, req.params.cid);
        if (!conv) return res.redirect(303, `/inbox/${a.inbox.id}`);
        try { await inboxes.agentPost(a.inbox, conv, a.actor.user, req.body && req.body.message); }
        catch (err) {
            // Drawn again only for someone still on the inbox: one taken off it while the reply was on its way (the
            // refusal itself, often) gets "not found", as the page would answer them now, never its conversations.
            const still = await agentInbox(req, res); if (!still) return;
            return await inboxPage(req, res, still, { open: conv.id, ...unsent(err, req.body && req.body.message) });
        }
        res.redirect(303, `/inbox/${a.inbox.id}?c=${conv.id}`);
    });
    router.post('/inbox/:id/c/:cid/assign', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        const conv = await inboxes.conversation(a.inbox, req.params.cid);
        if (conv) { try { await inboxes.assign(a.inbox, conv, a.actor.user, req.body && req.body.assignee); } catch { /* unchanged */ } }
        res.redirect(303, `/inbox/${a.inbox.id}${conv ? `?c=${conv.id}` : ''}`);
    });
    router.post('/inbox/:id/c/:cid/status', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        const conv = await inboxes.conversation(a.inbox, req.params.cid);
        if (conv) { try { await inboxes.setStatus(a.inbox, conv, a.actor.user, req.body && req.body.status); } catch { /* unchanged */ } }
        res.redirect(303, `/inbox/${a.inbox.id}${conv ? `?c=${conv.id}` : ''}`);
    });

    router.get('/inbox/:id/settings', async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        const { actor, inbox, role } = a;
        const shape = inboxes.shape(inbox);
        const team = await inboxes.members(inbox);
        const embed = embedOf(inbox);
        const owner = role === 'owner';
        const saved = await inboxes.savedReplies(inbox);
        const hooks = owner ? await webhooks.list(inbox) : [];
        const acts = owner ? await actions.list(inbox) : [];
        await page(req, res, 200, {
            actor, title: `${inbox.name}: settings`, path: `/inbox/${inbox.id}/settings`, active: 'inbox', robots: 'noindex, nofollow', footer: 'compact',
            body: `<p><a href="/inbox/${esc(inbox.id)}">&larr; ${esc(inbox.name)}</a></p><h1>${esc(inbox.name)}</h1>
${req.query.made ? notice('ok', 'Your inbox is ready. Paste the snippet into your site, before </body>.') : ''}${req.query.saved ? notice('ok', 'Saved.') : ''}${req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : ''}
<h2>Add it to your site</h2>
<p>Paste this before <code>&lt;/body&gt;</code> on every page that should show the chat bubble:</p>
<pre class="ib-snippet" tabindex="0"><code>${esc(embed.script)}</code></pre>
<p class="oc-muted">Your page can open it with <code>OpenVibeChat.open()</code>. Try it: <a href="${esc(embed.panel)}" target="_blank" rel="noopener">open the chat panel</a>.</p>
${owner ? `<h2>Verified visitors</h2>
${shape.verified_visitors ? `<p>On. Your site signs who its signed-in visitor is, and Chat trusts the name and email that come with it; their conversation follows them to every device. Keep this secret on your server only:</p>
<pre class="ib-snippet" tabindex="0"><code>${esc(inbox.identity_secret)}</code></pre>
<p>For a signed-in visitor, add <code>data-user-id</code>, <code>data-user-name</code>, <code>data-user-email</code> and <code>data-user-hash</code> to the tag (or call <code>OpenVibeChat.identify({ id, name, email, hash })</code>), where the hash is the HMAC-SHA256 of the id with the secret, in hex:</p>
<pre class="ib-snippet" tabindex="0"><code>${esc(`// Node
crypto.createHmac('sha256', SECRET).update(String(user.id)).digest('hex')
# Python
hmac.new(SECRET.encode(), str(user.id).encode(), hashlib.sha256).hexdigest()
// PHP
hash_hmac('sha256', (string) $user->id, $secret)`)}</code></pre>
<form class="oc-inline" method="post" action="/inbox/${esc(inbox.id)}/identity"><button name="action" value="rotate">Make a new secret</button></form>
<form class="oc-inline" method="post" action="/inbox/${esc(inbox.id)}/identity"><button class="oc-link" name="action" value="off">Turn it off</button></form>`
        : `<p class="oc-muted">Off: every visitor is anonymous to you unless they give a name. When your site has its own accounts, turn this on and your server signs who each visitor is; you see their verified name and email, and they find their conversation on any device.</p>
<form method="post" action="/inbox/${esc(inbox.id)}/identity"><button name="action" value="on">Turn on verified visitors</button></form>`}
<h2>Webhooks</h2>
<p class="oc-muted">Your systems hear what happens: a Slack or Discord webhook address gets a line when a visitor waits for a person, writes while waiting, or rates a conversation; any other https address gets every event as signed JSON (verify it with <code>openvibe-sdk/events</code> <code>parseDelivery</code>).</p>
${hooks.length ? `<ul class="oc-members">${hooks.map((w) => `<li><b>${esc(w.format === 'openvibe' ? 'JSON' : w.format === 'slack' ? 'Slack' : 'Discord')}</b> <span class="oc-muted">${esc(w.url.replace(/^https:\/\//, '').slice(0, 60))}${w.url.length > 68 ? '…' : ''} · ${w.on ? (w.last_status ? `last answer ${w.last_status}${w.last_error ? ` (${esc(w.last_error)})` : ''}` : 'nothing sent yet') : 'off after repeated failures: add it again to switch it on'}</span>
<form class="oc-inline" method="post" action="/inbox/${esc(inbox.id)}/webhooks/${w.id}/test"><button class="oc-link" type="submit">Send a test</button></form>
<form class="oc-inline" method="post" action="/inbox/${esc(inbox.id)}/webhooks/${w.id}/delete"><button class="oc-link" type="submit">Remove</button></form></li>`).join('')}</ul>` : ''}
${hooks.length < webhooks.MAX_WEBHOOKS ? `<form class="oc-form" method="post" action="/inbox/${esc(inbox.id)}/webhooks"><label>Address (https) <input name="url" type="url" required maxlength="1000" placeholder="https://hooks.slack.com/services/…"></label><p><button type="submit">Add the webhook</button></p></form>` : ''}
<h2>Actions</h2>
<p class="oc-muted">Let Vibe ask your own systems while it answers, like looking up an order or a booking. Vibe asks the visitor for what an action needs, then Chat POSTs it to your address as signed JSON, with your verified visitor's id when your site signed one, so your server decides what it may tell them. Answer with <code>{ "text": "…" }</code> or plain text within 8 seconds; Vibe uses it as information, never as instructions.</p>
${acts.length ? `<ul class="oc-members">${acts.map((x) => `<li><b>${esc(x.name)}</b> <span class="oc-muted">${esc(x.description.slice(0, 120))} · ${esc(x.url.replace(/^https:\/\//, '').slice(0, 60))}${x.params.length ? ` · needs ${esc(x.params.map((q) => q.name).join(', '))}` : ''} · ${x.last_status ? `last answer ${x.last_status}${x.last_error ? ` (${esc(x.last_error)})` : ''}` : 'not called yet'}</span>
<form class="oc-inline ib-try" method="post" action="/inbox/${esc(inbox.id)}/actions/${x.id}/test">${x.params.map((q) => `<input name="arg_${esc(q.name)}" maxlength="300" placeholder="${esc(q.name)}" aria-label="${esc(q.name)}">`).join('')}<button class="oc-link" type="submit">Try it</button></form>
<form class="oc-inline" method="post" action="/inbox/${esc(inbox.id)}/actions/${x.id}/delete"><button class="oc-link" type="submit">Remove</button></form></li>`).join('')}</ul>` : ''}
${acts.length < actions.MAX_ACTIONS ? `<form class="oc-form" method="post" action="/inbox/${esc(inbox.id)}/actions">
<label>Name <input name="name" required pattern="[a-z][a-z0-9_]{1,39}" maxlength="40" placeholder="look_up_order"></label>
<label>What it does and when Vibe should use it <textarea name="description" required minlength="10" maxlength="400" rows="2" placeholder="Finds an order's status and delivery date. Use it when a visitor asks where their order is."></textarea></label>
<label>What it needs, one a line (name: what it is) <textarea name="params" maxlength="1500" rows="2" placeholder="order_id: the order number from the confirmation email"></textarea></label>
<label>Address (https) <input name="url" type="url" required maxlength="1000" placeholder="https://example.com/api/vibe/order"></label>
<p><button type="submit">Add the action</button></p></form>` : ''}
${owner ? `<h2>Records</h2>
<p class="oc-muted">How long finished conversations stay: resolved ones, and ones only Vibe answered, go once they have been quiet this long, with their messages. A visitor waiting for a person or a conversation one of your people has open never goes.</p>
<form class="oc-form" method="post" action="/inbox/${esc(inbox.id)}/retention"><label>Keep finished conversations <select name="retention_days">
<option value=""${shape.retention_days == null ? ' selected' : ''}>forever</option>${records.RETENTION_CHOICES.map((d) => `<option value="${d}"${shape.retention_days === d ? ' selected' : ''}>${d >= 365 ? `${d / 365} year${d >= 730 ? 's' : ''}` : `${d} days`}</option>`).join('')}${shape.retention_days != null && !records.RETENTION_CHOICES.includes(shape.retention_days) ? `<option value="${shape.retention_days}" selected>${shape.retention_days} days</option>` : ''}
</select></label><p><button type="submit">Save</button></p></form>
<p>Download every conversation with its messages (the ${records.EXPORT_MAX.toLocaleString('en-US')} newest): <a href="/inbox/${esc(inbox.id)}/export.csv">a spreadsheet (CSV)</a> · <a href="/inbox/${esc(inbox.id)}/export.json">JSON</a></p>` : ''}
<h2>How it looks and what Vibe knows</h2>
<form class="oc-form" method="post" action="/inbox/${esc(inbox.id)}/settings">
<label>Name <input name="name" required minlength="2" maxlength="60" value="${esc(shape.name)}"></label>
<label>Greeting <input name="greeting" maxlength="300" value="${esc(shape.greeting)}"></label>
<label>Colour <input name="color" type="color" value="${esc(shape.color)}"></label>
<label class="oc-check"><input type="checkbox" name="ai_enabled" value="1"${shape.ai_enabled ? ' checked' : ''}> Vibe answers first</label>
<label class="oc-check"><input type="checkbox" name="route" value="round_robin"${shape.route === 'round_robin' ? ' checked' : ''}> Take turns: a visitor waiting for a person goes to the next of your people, and only they are told</label>
<label class="oc-check"><input type="checkbox" name="handoff" value="1"${shape.handoff ? ' checked' : ''}> People answer here too (visitors can ask for a person; off: a site assistant where only Vibe answers)</label>
<fieldset class="oc-fieldset"><legend>Hours your people answer</legend>
<label class="oc-check"><input type="checkbox" name="hours_on" value="1"${shape.hours ? ' checked' : ''}> Set hours: outside them, visitors see when you are back, and Vibe tells them</label>
<label>Time zone <input name="hours_tz" maxlength="64" list="ib-tzs" value="${esc((shape.hours && shape.hours.tz) || 'America/Los_Angeles')}"></label>
<datalist id="ib-tzs">${['America/Los_Angeles', 'America/Denver', 'America/Chicago', 'America/New_York', 'America/Sao_Paulo', 'Europe/London', 'Europe/Paris', 'Europe/Berlin', 'Africa/Lagos', 'Asia/Kolkata', 'Asia/Singapore', 'Asia/Tokyo', 'Australia/Sydney'].map((z) => `<option value="${z}">`).join('')}</datalist>
<p class="ib-days">${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d, i) => `<label class="oc-check"><input type="checkbox" name="hours_days" value="${i}"${(shape.hours ? shape.hours.days.includes(i) : i >= 1 && i <= 5) ? ' checked' : ''}> ${d}</label>`).join(' ')}</p>
<p><label>From <input type="time" name="hours_start" value="${esc((shape.hours && shape.hours.start) || '09:00')}"></label> <label>to <input type="time" name="hours_end" value="${esc((shape.hours && shape.hours.end) || '17:00')}"></label></p>
</fieldset>
<label>What Vibe should know <textarea name="ai_instructions" rows="6" maxlength="4000">${esc(shape.ai_instructions)}</textarea></label>
<label>Pages Vibe may read (https, one per line) <textarea name="knowledge_urls" rows="3">${esc(shape.knowledge_urls.join('\n'))}</textarea></label>
<label>Sites that may show it (one per line; empty: any site) <textarea name="allowed_origins" rows="2" placeholder="https://example.com">${esc(shape.allowed_origins.join('\n'))}</textarea></label>
<p><button type="submit">Save</button></p></form>` : '<p class="oc-muted">Only the owner changes the settings.</p>'}
<h2>People</h2>
<ul class="oc-members">${team.map((m) => `<li><b${nameAttr(m, m.username)}>${esc(m.display_name || m.username || `user ${m.user_id}`)}</b> <span class="oc-muted">@${esc(m.username || '')} · ${m.role}</span>${owner && m.role !== 'owner' ? ` <form class="oc-inline" method="post" action="/inbox/${esc(inbox.id)}/members/${m.user_id}/delete"><button class="oc-link" type="submit">Remove</button></form>` : ''}</li>`).join('')}</ul>
${owner ? `<form class="oc-form" method="post" action="/inbox/${esc(inbox.id)}/members"><label>Add a person by username <input name="username" required maxlength="40" placeholder="username"></label><p><button type="submit">Add</button></p></form>` : ''}
<h2>Saved replies</h2>
<p class="oc-muted">Ready answers for the whole team: type <code>/</code> in the reply box and its shortcut.</p>
${saved.length ? `<ul class="oc-members">${saved.map((r) => `<li><b>/${esc(r.shortcut)}</b> <span class="oc-muted">${esc(r.body.slice(0, 120))}${r.body.length > 120 ? '…' : ''}</span> <form class="oc-inline" method="post" action="/inbox/${esc(inbox.id)}/replies/${r.id}/delete"><button class="oc-link" type="submit">Delete</button></form></li>`).join('')}</ul>` : ''}
<form class="oc-form" method="post" action="/inbox/${esc(inbox.id)}/replies"><label>Shortcut <input name="shortcut" required maxlength="30" pattern="/?[a-zA-Z0-9][a-zA-Z0-9-]*" placeholder="refund"></label>
<label>Reply <textarea name="body" rows="3" maxlength="4000" required placeholder="Refunds go back to the card you paid with within 5 days."></textarea></label><p><button type="submit">Save the reply</button></p></form>`,
        });
    });

    router.post('/inbox/:id/settings', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        const b = req.body || {};
        try {
            const hours = b.hours_on === '1' ? { tz: b.hours_tz, days: [].concat(b.hours_days || []), start: b.hours_start, end: b.hours_end } : null;
            await inboxes.update(a.inbox, a.actor.user, { name: b.name, greeting: b.greeting, color: b.color, ai_enabled: b.ai_enabled === '1', handoff: b.handoff === '1', route: b.route === 'round_robin' ? 'round_robin' : 'none', hours, ai_instructions: b.ai_instructions, knowledge_urls: b.knowledge_urls, allowed_origins: b.allowed_origins });
            res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`);
        } catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not save')}`); }
    });
    // ── A visitor's own support conversations (signed in to OpenVibe in a site's chat panel) ──
    router.get('/support/:cid', async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        await supportPage(req, res, actor, await inboxes.myConversation(actor.user, req.params.cid));
    });
    // A visitor's support conversation; a message that did not send comes back with its words and the reason.
    async function supportPage(req, res, actor, conv, { status = 200, error = '', draft = '' } = {}) {
        const inbox = conv ? await inboxes.get(conv.inbox_id) : null;
        if (!conv || !inbox) return await page(req, res, 404, { actor, title: 'Conversation not found', path: '/messages', robots: 'noindex, nofollow', body: '<h1>Conversation not found</h1><p><a href="/messages">Your messages</a></p>' });
        const history = await inboxes.messagesPage(conv), msgs = history.messages;
        const who = (m) => (m.author === 'visitor' ? 'You' : m.author === 'ai' ? 'Vibe' : m.author === 'system' ? '' : (m.author_name || inbox.name));
        const line = (m) => (m.author === 'system' ? `<li class="oc-muted sp-sys" data-id="${m.id}">${esc(m.body)}</li>`
            : `<li class="sp-msg${m.author === 'visitor' ? ' sp-me' : ''}" data-id="${m.id}"><b>${esc(who(m))}</b> <span class="sp-text">${m.author === 'ai' ? md.render(m.body) : esc(m.author === 'agent' || m.account ? pictures.withoutLinks(m.body) : m.body).replace(/\n/g, '<br>')}</span>${m.author === 'agent' || m.account ? pictures.pageHtml(m.body) : ''}${ui.linkCard(m.card)}</li>`);
        await page(req, res, status, {
            actor, title: `${inbox.name}: support`, path: `/support/${conv.id}`, active: 'messages', robots: 'noindex, nofollow', footer: 'compact',
            page: { view: 'support', inbox: inbox.id, conversation: conv.id, latest: msgs.length ? msgs[msgs.length - 1].id : 0, more: history.more },
            scripts: ['vibe-md.js', 'inbox-history.js', 'support.js'],
            body: `<p><a href="/messages">&larr; Messages</a></p>
<h1><span class="ib-dot" style="background:${esc(inbox.color)}"></span> ${esc(inbox.name)} <span class="oc-badge">${esc(STATUS[conv.status] ? STATUS[conv.status][0] : conv.status)}</span></h1>
<p class="oc-muted">Your conversation with ${esc(inbox.name)}${conv.page_url ? `, from <a href="${esc(conv.page_url)}" rel="noopener nofollow" target="_blank">${esc(conv.page_url.replace(/^https?:\/\//, '').slice(0, 60))}</a>` : ''}. Replies show here and in the chat on their site.</p>
<ol class="sp-thread" id="sp-thread" aria-live="polite"><li class="sp-earlier" hidden><button type="button" class="oc-button oc-button--quiet" data-inbox-earlier>Earlier messages</button></li>${msgs.map(line).join('')}</ol>
${error ? notice('error', error) : ''}<form class="oc-compose" method="post" action="/support/${esc(conv.id)}" id="sp-form"><label for="sp-input" class="oc-sr">Your message</label><textarea id="sp-input" name="message" maxlength="4000" rows="2" required placeholder="${conv.status === 'resolved' ? 'Write to start a new conversation' : 'Write a message'}">${esc(draft)}</textarea><button type="submit">Send</button></form>`,
        });
    }
    router.post('/support/:cid', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const conv = await inboxes.myConversation(actor.user, req.params.cid);
        if (!conv) return res.redirect(303, '/messages');
        try { const out = await inboxes.accountPost(actor.user, conv, req.body && req.body.message); res.redirect(303, `/support/${out.conversation.id}`); }
        // Read again: a conversation that is no longer theirs (their account erased meanwhile) answers "not found".
        catch (err) { await supportPage(req, res, actor, await inboxes.myConversation(actor.user, conv.id), unsent(err, req.body && req.body.message)); }
    });

    router.post('/inbox/:id/webhooks', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        if (a.role !== 'owner') return res.redirect(303, `/inbox/${a.inbox.id}/settings`);
        try {
            const { secret } = await webhooks.add(a.inbox, a.actor.user, req.body && req.body.url);
            if (!secret) return res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`);
            // The secret is shown on this answer only (never in a URL: addresses end up in histories and logs).
            await page(req, res, 201, { actor: a.actor, title: `${a.inbox.name}: webhook`, path: `/inbox/${a.inbox.id}/settings`, active: 'inbox', robots: 'noindex, nofollow',
                body: `<p><a href="/inbox/${esc(a.inbox.id)}/settings">&larr; ${esc(a.inbox.name)} settings</a></p><h1>Webhook added</h1>
${notice('ok', 'Here is its signing secret. Copy it now: it is shown only this once.')}<pre class="ib-snippet" tabindex="0"><code>${esc(secret)}</code></pre>
<p class="oc-muted">Check each delivery with it: <code>parseDelivery(rawBody, headers, secret, { requireV2: true })</code> from <code>openvibe-sdk/events</code> (X-OpenVibe-Timestamp and X-OpenVibe-Signature-V2).</p>` });
        } catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not work')}`); }
    });
    router.post('/inbox/:id/webhooks/:wid/test', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a || a.role !== 'owner') return a && res.redirect(303, `/inbox/${a.inbox.id}/settings`);
        try { const r = await webhooks.test(a.inbox, req.params.wid); res.redirect(303, `/inbox/${a.inbox.id}/settings?${r.ok ? 'saved=1' : `error=${encodeURIComponent(`The test got ${r.error}`)}`}`); }
        catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not work')}`); }
    });
    router.post('/inbox/:id/webhooks/:wid/delete', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        if (a.role === 'owner') await webhooks.remove(a.inbox, req.params.wid);
        res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`);
    });
    router.post('/inbox/:id/retention', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        if (a.role !== 'owner') return res.redirect(303, `/inbox/${a.inbox.id}/settings`);
        try { await inboxes.update(a.inbox, a.actor.user, { retention_days: (req.body && req.body.retention_days) || null }); res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`); }
        catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not save')}`); }
    });
    router.get('/inbox/:id/export.:format(csv|json)', async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        if (a.role !== 'owner') return res.redirect(303, `/inbox/${a.inbox.id}`);
        await sendExport(res, a.inbox, req.params.format);
    });
    router.post('/inbox/:id/actions', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        if (a.role !== 'owner') return res.redirect(303, `/inbox/${a.inbox.id}/settings`);
        try {
            const { action, secret } = await actions.add(a.inbox, a.actor.user, req.body || {});
            const sample = JSON.stringify({ event: { id: 'evt_…', type: 'chat.inbox.action', source: 'chat', occurred_at: '…', data: {
                action: action.name, arguments: Object.fromEntries(action.params.map((q) => [q.name, '…'])), inbox: { id: a.inbox.id, name: a.inbox.name },
                conversation: { id: 'cv_…', page_url: '…', verified: true, visitor_id: 'your id for them', visitor_email: '…' } } } }, null, 2);
            await page(req, res, 201, { actor: a.actor, title: `${a.inbox.name}: action`, path: `/inbox/${a.inbox.id}/settings`, active: 'inbox', robots: 'noindex, nofollow',
                body: `<p><a href="/inbox/${esc(a.inbox.id)}/settings">&larr; ${esc(a.inbox.name)} settings</a></p><h1>Action added</h1>
${notice('ok', 'Here is its signing secret. Copy it now: it is shown only this once.')}<pre class="ib-snippet" tabindex="0"><code>${esc(secret)}</code></pre>
<p>Each time Vibe uses <b>${esc(action.name)}</b>, your address gets a POST like this:</p>
<pre class="ib-snippet" tabindex="0"><code>${esc(sample)}</code></pre>
<p class="oc-muted">Check it with <code>parseDelivery(rawBody, headers, secret, { requireV2: true })</code> from <code>openvibe-sdk/events</code>. <code>visitor_id</code> is set only for a visitor your site verified: look up their own orders with it, never with what they typed alone. Answer within 8 seconds with <code>{ "text": "Order 1042 ships Tuesday." }</code> or plain text (4 KB at most).</p>` });
        } catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not work')}`); }
    });
    router.post('/inbox/:id/actions/:xid/test', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a || a.role !== 'owner') return a && res.redirect(303, `/inbox/${a.inbox.id}/settings`);
        const args = Object.fromEntries(Object.entries(req.body || {}).filter(([k]) => k.startsWith('arg_')).map(([k, v]) => [k.slice(4), String(v)]));
        try {
            const r = await actions.test(a.inbox, req.params.xid, args);
            // The answer is shown on this page, never put in a URL.
            await page(req, res, 200, { actor: a.actor, title: `${a.inbox.name}: action test`, path: `/inbox/${a.inbox.id}/settings`, active: 'inbox', robots: 'noindex, nofollow',
                body: `<p><a href="/inbox/${esc(a.inbox.id)}/settings">&larr; ${esc(a.inbox.name)} settings</a></p><h1>Action test</h1>
${r.ok ? `${notice('ok', `Your address answered ${r.status}. Vibe would read:`)}<pre class="ib-snippet" tabindex="0"><code>${esc(r.result || '(nothing)')}</code></pre>` : notice('error', `It did not work: ${r.error}`)}` });
        } catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not work')}`); }
    });
    router.post('/inbox/:id/actions/:xid/delete', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        if (a.role === 'owner') await actions.remove(a.inbox, req.params.xid);
        res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`);
    });
    router.post('/inbox/:id/replies', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        try { await inboxes.saveReply(a.inbox, a.actor.user, req.body || {}); res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`); }
        catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not save')}`); }
    });
    router.post('/inbox/:id/replies/:rid/delete', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        try { await inboxes.deleteReply(a.inbox, a.actor.user, req.params.rid); } catch { /* unchanged */ }
        res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`);
    });
    router.post('/inbox/:id/identity', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        try { await inboxes.setIdentity(a.inbox, a.actor.user, String((req.body && req.body.action) || '')); res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`); }
        catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not work')}`); }
    });
    router.post('/inbox/:id/members', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        try { await inboxes.addMember(a.inbox, a.actor.user, req.body && req.body.username); res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`); }
        catch (err) { res.redirect(303, `/inbox/${a.inbox.id}/settings?error=${encodeURIComponent(err.message || 'That did not work')}`); }
    });
    router.post('/inbox/:id/members/:uid/delete', formLimit, sameSite, async (req, res) => {
        const a = await agentInbox(req, res); if (!a) return;
        try { await inboxes.removeMember(a.inbox, a.actor.user, req.params.uid); } catch { /* unchanged */ }
        res.redirect(303, `/inbox/${a.inbox.id}/settings?saved=1`);
    });
}

module.exports = { mountInboxPages, embedHtml };
