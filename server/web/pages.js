'use strict';
/**
 * openvibe.chat, the site (roadmap WS-I task 8): the network-wide chat room, your direct messages and
 * your chat settings, served by OpenVibe.Chat itself, so it keeps working while OpenVibe.Live is down.
 *
 *   GET  /                    global chat: the last messages server-rendered (readable without
 *                             JavaScript); public/web/chat.js adds the live feed over /ws/chat
 *   POST /send                the composer without JavaScript (the same handler as POST /api/chat/send)
 *   GET  /messages            your inbox: conversations with unread counts, people you blocked;
 *                             POST /messages/new starts one by username; POST /messages/unblock/:userId
 *   GET  /messages/:id        one conversation (participants only); POST /messages/:id replies;
 *                             POST /messages/:id/block blocks the other person of a 1:1 conversation;
 *                             POST /messages/:id/call rings them (the call-user route) and opens /call/<channel>
 *   GET  /call/:channel       a 1:1 call's page (its caller and the people it invited): public/web/call.js joins
 *                             it only when the person presses "Turn on microphone", and while the caller waits
 *                             it says ringing until the answer comes
 *   GET  /rooms, /r/:slug     rooms: community, call (a voice/video call in the page, public/web/call.js)
 *                             and system (staff announcements); /r/:slug/settings for moderators
 *   GET  /settings            your portable chat settings (Network module chat.preferences); POST saves
 *   GET  /updates             what shipped on openvibe.chat (the shared changelog)
 *   GET  /robots.txt, /sitemap.xml
 *   /auth/*                   sign in with OpenVibe.Network (./session.js), cookies host-only
 *
 * Forms go through the same API handlers the JavaScript client calls (apiBridge), so rate limits,
 * bans, blocks, spam checks and DM participation are enforced in one place. Posts must come from this
 * site (Origin check; the session cookie is SameSite=Lax).
 *
 * Working with Live down: nothing here waits on OpenVibe.Live. People are signed in from their Network
 * token and the ctx_users projection (auth/network-session.js), and every page reads Chat's own
 * tables; the only openvibe.live URLs are links to people's profiles (navigation, never fetched).
 * test/live-down.test.js renders every page and uses the core APIs with Live refusing and hanging.
 */
const showcase = require('openvibe-shared/showcase');
const brands = require('openvibe-shared/brands');
const eventCards = require('./event-cards');
const { nameAttr } = require('./names');
const { globalTimeline } = require('./insight-block');
const { isSubject } = require('../chat/references');
const { ICONS } = require('./icons');
const shell = require('./shell');
const path = require('path');
const express = require('express');
const rateLimit = require('express-rate-limit');
const ovServe = require('openvibe-shared/serve');
const frame = require('openvibe-shared/frame');
const cache = require('openvibe-shared/cache-policy');
const { renderPage, legalPages, contentSecurityPolicy, inlineScriptHashes, assetVersion, esc, SITE_NAME } = require('./layout');
const { insightBlock, insightTicker, dayStrip } = require('./insight-block');
const { globalTitle, globalToolbar, globalNavigation, langButton } = require('./global-toolbar');
const { createSessionRoutes } = require('./session');
const { createDiscoveryRoutes, homeJsonLd } = require('./discovery');
const home = require('./home');
const globalRooms = require('./global-room-feed');
const { pickBlock, foldBlock } = require('./short');
const sharedSeo = require('openvibe-shared/seo');
const session = require('../auth/network-session');
const historyStore = require('../chat/history-store');
const aiTraining = require('../archive/ai-training');
const { noTraining } = require('openvibe-shared/agent-layer');
const dm = require('../chat/dm');
const cover = require('../chat/dm-cover');
const { previewOf: coverPreview, modeOf: coverModeOf, setMode: setCoverMode } = cover;
const dmCallConfirm = require('./dm-call-confirm');
const prefs = require('../prefs/chat-preferences');
const prefStores = require('../prefs/stores');
const ctx = require('../live-context');
const permissions = require('../auth/permissions');
const presence = require('../presence');
const db = require('../db/database');
const ui = require('./ui');

const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public', 'web');
// Each conversation's participants, in the order of `convs`, from one query (not one per conversation).
async function participantsOf(convs) {
    const byConv = await dm.getParticipantsOf(convs.map((c) => c.id));
    return convs.map((c) => byConv.get(Number(c.id)) || []);
}
const ANON = Object.freeze({ kind: 'anonymous' });
const LIVE = 'https://openvibe.live';
const FONT_SCALES = { small: 0.88, default: null, large: 1.18 };

async function viewerOf(req) {
    const token = req.cookies && req.cookies.ov_token;
    if (!token) return ANON;
    const u = await session.authenticate(token).catch(() => null);
    if (!u || u.auth_source === 'api_token') return ANON;
    return { kind: 'user', user: u, token };
}

async function prefsOf(actor) {
    if (actor.kind !== 'user' || !actor.user.subject_id) return {};
    try { return (await prefs.get(actor.user.subject_id)).preferences || {}; } catch { return {}; }
}

const hhmm = (ts) => {
    const d = new Date(String(ts || '').includes('T') ? ts : `${String(ts || '').replace(' ', 'T')}Z`);
    return Number.isNaN(d.getTime()) ? { iso: '', text: '' } : { iso: d.toISOString(), text: d.toISOString().slice(11, 16) };
};
/** Plain text with http(s) links, escaped. */
// ||Spoilers|| (and /spoiler, sent as one): hidden until selected. The raw text is split before escaping, so a marker
// never lands inside a link; without JavaScript a spoiler shows while it has focus, chat.js keeps it shown.
const SPOILER_RE = /\|\|([\s\S]+?)\|\|/g;
function linkify(text, mentions) {
    const raw = String(text ?? '');
    let out = '';
    let last = 0;
    for (const m of raw.matchAll(SPOILER_RE)) {
        if (!m[1].trim()) continue;
        out += linkifyPart(raw.slice(last, m.index), mentions) + `<span class="oc-spoiler" tabindex="0" role="button" aria-label="Spoiler, select to show">${linkifyPart(m[1], mentions)}</span>`;
        last = m.index + m[0].length;
    }
    return out + linkifyPart(raw.slice(last), mentions);
}

// Only the immutable bindings saved with this message can create person links.
// Match on the raw text, then escape each part, never post-process HTML attributes.
function linkifyPart(text, mentions) {
    const tokens = /https?:\/\/[^\s<>"']+|(?<![\p{L}\p{N}\p{M}_@/])@([A-Za-z0-9_]{3,24})(?![\p{L}\p{N}\p{M}_])/gu;
    let out = '', last = 0;
    for (const m of text.matchAll(tokens)) {
        out += esc(text.slice(last, m.index));
        const label = esc(m[0]);
        const ref = m[1] && Array.isArray(mentions) && mentions.find(r => r?.username === m[1].toLowerCase() && isSubject(r.subject_id));
        if (!m[1]) out += `<a href="${label}" rel="nofollow ugc noopener" target="_blank">${label}</a>`;
        else out += ref ? `<a class="oc-mention" href="https://openvibe.network/u/${ref.subject_id}" data-ov-subject="${ref.subject_id}">${label}</a>` : label;
        last = m.index + m[0].length;
    }
    return out + esc(text.slice(last));
}
/** The author's badge, from the staff map (ADR-022): staff run the site, moderators moderate chat. */
function roleBadge(role) {
    const who = { role: String(role || 'user') };
    if (permissions.can(who, 'staff.site.configure')) return '<span class="oc-badge oc-badge-staff" title="OpenVibe staff">staff</span>';
    if (permissions.can(who, 'staff.moderation.chat')) return '<span class="oc-badge oc-badge-mod" title="Moderator">mod</span>';
    return '';
}
// The name effect a person wears (OpenVibe.Inventory through Live's decor): a class openvibe-shared items.css draws.
const NAME_FX_RE = /^name-fx-[a-z]{2,24}$/;
const nameFxClass = (m) => (m && m.nameFX && NAME_FX_RE.test(String(m.nameFX.cssClass || '')) ? m.nameFX.cssClass : null);
// The hat they wear (m.hatFX: its emoji and Live's float/pulse/warp motion), just before the name (items.css .ov-hat).
const HAT_MOTION = ['float', 'pulse', 'warp'];
function hatHtml(m) {
    // A community badge (the Workshop, m.badgeFX): its reviewed image on OpenVibe.Media, first.
    const b = m && m.badgeFX && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(m.badgeFX.mediaId || '')) ? `<img class="ov-badge" src="https://openvibe.media/o/${m.badgeFX.mediaId}?w=96" alt="" width="16" height="16" loading="lazy" aria-hidden="true">` : '';
    return b + hatOnly(m);
}
function hatOnly(m) {
    const h = m && m.hatFX;
    const glyph = h && typeof h.hatChar === 'string' ? h.hatChar.slice(0, 8) : '';
    if (!glyph) return '';
    return `<span class="ov-hat${HAT_MOTION.includes(h.animated) ? ` ov-hat-${h.animated}` : ''}" aria-hidden="true">${esc(glyph)}</span>`;
}
// Where a Global line was said, and from which platform (12-16, the owner on Global: "i cant see what channel/stream/global
// people are chatting in", "chat badges when it comes from a different site or platform"). A line said in someone's
// stream chat carries a chip: a screen glyph and their channel, linking to it. A line Live relayed from another platform
// arrives named "[Twitch] someone": the platform is its logo (openvibe-shared/brands), the name is the person's.
const WHERE_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="19" height="13" rx="2.5"/><path d="M8 21h8"/><path d="m10 9.5 4.5 2.5-4.5 2.5z" fill="currentColor" stroke="none"/></svg>';
// Every platform, its spellings, name, mark and colour: the one list (server/chat/platforms.js); public/web/chat.js reads it too.
const platforms = require('../chat/platforms');
const relayLines = require('openvibe-shared/ov-relay-lines');
const platformSlug = (raw) => platforms.canon(raw, { unknown: true });
const platformOf = (name) => platforms.tagOf(name);
function platformBadge(slug) {
    const p = platforms.get(slug) || { id: slug, name: slug, mark: String(slug).slice(0, 2).toUpperCase(), colour: '' };
    const b = brands.get(p.id);
    const title = `From ${p.name}`;
    return `<span class="oc-plat" style="--pc:${b ? b.hex : p.colour || 'currentColor'}" title="${esc(title)}">${b ? brands.svg(p.id, { size: 12, title }) : esc(p.mark)}</span>`;
}
/**
 * Where a Global line was said (12-16, the owner: "not using my display name formatting/capitalization", "it should show
 * title from the stream it came from like it used to", "and should look nicer"): the channel as its owner writes it
 * ("Alex"), the stream's title after it, and a red pulse when that stream is live now; the address by its username. Small
 * and at the row's right end (the owner's place for it); the whole title is its tooltip.
 */
function whereChip(m) {
    const channel = m && (m.stream_channel || m.source_channel);
    if (!channel) return '';
    const name = String(m.stream_channel_name || channel).slice(0, 60);
    const title = String(m.source_stream_title || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const live = m.source_is_live === true || Number(m.source_is_live) === 1;
    const tip = `Said in ${name}'s stream${title ? `: ${title}` : ''}${live ? ' (live now)' : ''}`;
    return ` <a class="oc-where${live ? ' is-live' : ''}" ${isSubject(m.stream_channel_subject) ? `href="${LIVE}/u/${m.stream_channel_subject}"` : ''} title="${esc(tip)}"><span class="oc-where-ic" aria-hidden="true">${live ? '<i class="oc-where-dot"></i>' : WHERE_ICON}</span><b class="oc-where-n">${esc(name)}</b>${title ? `<span class="oc-where-t">${esc(title)}</span>` : ''}</a>`;
}
function personCardAttrs(subject, handle) {
    return isSubject(subject) && handle
        ? ' href="' + LIVE + '/u/' + subject + '" data-subject="' + subject + '" data-handle="' + esc(handle) + '" aria-haspopup="dialog"'
        : '';
}
function dmAuthor(m, cls) {
    const attrs = personCardAttrs(m.subject || m.sender_subject_id, m.username);
    const tag = attrs ? 'a' : 'span';
    return '<' + tag + ' class="' + cls + '"' + attrs + nameAttr(m) + '>' + esc(m.display_name || m.username) + '</' + tag + '>';
}
/** Task CN: a channel sound command relayed to Global draws the same "played !name" pill as the channel room. */
function channelSoundPillHtml(m) {
    let snd = null;
    if (m.message_type === 'channel-sound') {
        snd = m.sound && typeof m.sound === 'object' ? m.sound : null;
        if (!snd) { try { const meta = typeof m.metadata === 'string' ? JSON.parse(m.metadata) : m.metadata; snd = meta && meta.sound && typeof meta.sound === 'object' ? meta.sound : null; } catch { snd = null; } }
    }
    if (!snd) return '';
    const cmd = String(snd.command || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
    // Never echo raw user arguments: only the canonical command and the parsed speed/pitch modifiers below.
    const label = `played !${cmd}`;
    let mods = '';
    const sp = Number(snd.speed || 1);
    if (Math.abs(sp - 1) > 0.001) mods += `<span class="channel-sound-mod"><i class="fa-solid fa-gauge-high" aria-hidden="true"></i> ${esc(sp.toFixed(2))}x</span>`;
    const ps = Number(snd.pitchShift || 0);
    if (Math.abs(ps) > 0.5) mods += `<span class="channel-sound-mod"><i class="fa-solid fa-music" aria-hidden="true"></i> ${ps > 0 ? '+' : ''}${esc(String(Math.round(ps)))}</span>`;
    return `<span class="channel-sound-pill"><i class="fa-solid fa-volume-high" aria-hidden="true"></i> ${esc(label)}${mods}</span>`;
}
// Serialize the freshly resolved public quote; legacy raw rows can expose only a neutral reference.
function eventReplyAttrs(m) {
    const helper = require('../chat/reply-ref');
    const r = m && (m.reply_to?.ref ? helper.display({ ...m.reply_to.ref, title: m.reply_to.title, url: m.reply_to.url }) : helper.removed(m.reply_ref));
    return r && r.ref && r.ref.kind === 'event' ? ` data-reply-event="${esc(r.ref.id)}" data-reply-title="${esc(r.title)}"${r.url ? ` data-reply-url="${esc(r.url)}"` : ''}` : '';
}
// A stream's typed line (a donation, a clip, a sound) is answered as what it is, as public/web/channel-embed.js rowFor marks
// one that arrives live; the server takes its words from the line itself (reply-ref.js knownRow).
const TYPED = ['system', 'clip', 'channel-sound', 'soundboard', 'donation'];
function typedReplyAttrs(m) {
    if (!Number(m.id) || !TYPED.includes(m.message_type)) return '';
    let meta = m.metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
    const title = Array.from(String((meta && typeof meta.title === 'string' && meta.title) || m.message || '')).slice(0, 140).join('');
    const url = require('../chat/reply-ref').ownUrl(meta && meta.url);
    return title ? ` data-event-ref="chat:${Number(m.id)}" data-event-title="${esc(title)}"${url ? ` data-event-url="${esc(url)}"` : ''}` : '';
}
function cardReplyAttrs(m, scope) {
    const card = require('../chat/reply-ref').cardOf(m);
    if (!card || !Number(m.id)) return '';
    return ` data-card-ref="1" data-event-ref="${scope}:${Number(m.id)}" data-event-title="${esc(card.title)}"${card.url ? ` data-event-url="${esc(card.url)}"` : ''}`;
}
const heldLines = require('../chat/held-lines');
/** A foreign line's translation, under it (chat-server _maybeTranslate keeps it with the line; public/web/chat.js draws the same). */
function translationHtml(m) {
    if (m.edited_at) return '';   // it translated the words before the edit
    let meta = m.metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch { meta = null; } }
    const tr = meta && meta.translation;
    if (!tr || typeof tr.text !== 'string' || !tr.text) return '';
    const lang = /^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(String(tr.to || '')) ? ` lang="${tr.to}"` : '';
    return `<div class="oc-translation"${lang} title="Translated${tr.from ? ` from ${esc(String(tr.from).slice(0, 8))}` : ''}">${TRANSLATE_ICON}<span class="oc-translation-text">${esc(tr.text)}</span></div>`;
}
const TRANSLATE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h9M8.5 4v2M11 6c-.8 3.6-3 6.3-6.5 8M6 9.5c1.2 2 3 3.6 5.5 4.5M12.5 20l4-9.5 4 9.5M13.9 17h5.2"/></svg>';
function globalMessage(m, { room = false, tag = '', typed = false } = {}) {
    const t = hhmm(m.timestamp);
    // An announcement (someone went live, a broadcast saved, updates shipped, a Rundown story) is its card (event-cards.js).
    const ev = eventCards.eventOf(m);
    if (ev) return eventCards.rowHtml(ev, m.id, t);
    const handle = m.core_username || (m.user_id ? m.username : null);
    const shownName = m.display_name || m.username || m.anon_id || 'someone';
    const sp = platformSlug(m.source_platform);
    const plat = (sp ? { slug: sp, rest: shownName } : null) || platformOf(shownName) || platformOf(m.username);
    // Only the line's own platform's label comes off: a Vaughn Live writer's own "[Twitch] Sam" is their name, whole.
    const ownTag = platformOf(shownName);
    const bare = plat ? (ownTag && ownTag.slug === plat.slug ? ownTag.rest : shownName) || 'someone' : shownName;
    // A marked name wears its items through shared 4.457.0's navbar: the old per-message hat/effect is not drawn beside
    // it (12-16, the owner: "users are still missing their hats/equips/name effects … on user's names everywhere").
    // The old drawing stays only for a sender that cannot be marked: anonymous, or a relayed platform name.
    const attrs = nameAttr(m, plat ? null : handle);
    const fx = attrs ? '' : nameFxClass(m);
    // A relayed name has no OpenVibe account: it is a button for the small relay card (platform, name, "Said in …",
    // "Hide their lines" in this browser), and the line carries the platform:name key so the page can collapse it.
    const relay = !handle && !!plat;
    const relayKey = relay ? `${plat.slug}:${String(bare).trim().toLowerCase()}` : '';
    // The grouping key is the relay's handle, not the separately rendered display spelling.
    let relayAuthor = '';
    if (relay) {
        let raw = String(m.username || '').trim();
        const tagged = platformOf(raw);
        if (tagged && tagged.slug === plat.slug) raw = tagged.rest.trim();
        else {
            const label = /^([a-z]+):(.+)$/i.exec(raw);
            if (label && platforms.canon(label[1]) === plat.slug) raw = label[2].trim();
        }
        if (raw) relayAuthor = `${plat.slug}:${raw.toLowerCase()}`;
    }
    const name = attrs
        ? (plat ? platformBadge(plat.slug) : '') + `<span class="oc-name-text"${attrs}>${esc(bare)}</span>`
        : (plat ? platformBadge(plat.slug) : '') + (fx ? `<span class="ov-fx ${fx}">${esc(bare)}</span>` : esc(bare));
    // The person card (public/web/chat.js) reads who it is from the link: the handle, and the picture when it is one of ours.
    const av = /^(https:\/\/|\/[^/])/.test(String(m.avatar_url || '')) ? ` data-av="${esc(m.avatar_url)}"` : '';
    const relayAttrs = relay ? ` data-relay-platform="${esc(plat.slug)}" data-relay-name="${esc(bare)}"` : '';
    const who = handle
        ? `<a class="oc-name" ${isSubject(m.subject) ? `href="${LIVE}/u/${m.subject}" data-subject="${m.subject}" data-handle="${esc(handle)}"` : ''}${av} style="--nc:${esc(/^#[0-9a-f]{3,8}$/i.test(m.profile_color || '') ? m.profile_color : 'inherit')}">${attrs ? '' : hatHtml(m)}${name}</a>`
        : relay
            ? `<button type="button" class="oc-name oc-anon oc-relay-name"${relayAttrs} aria-haspopup="dialog">${attrs ? '' : hatHtml(m)}${name}</button>`
            : `<span class="oc-name oc-anon">${name}</span>`;
    const where = room ? tag : whereChip(m);
    const soundPill = channelSoundPillHtml(m);
    // What the platform says was paid or gifted, drawn by openvibe-shared's ov-relay-lines.js paid() (the browser's decorate()
    // in public/web/chat.js and channel-embed.js, and Live's chat, draw the same).
    const paid = soundPill ? null : relayLines.paid(m.metadata, plat ? (platforms.get(plat.slug) || {}).colour : '');
    const textHtml = soundPill || (paid ? paid.html : '') + linkify(m.message, m.mentions);
    const sourceStream = Number(m.source_stream_id || m.stream_id);
    const channelOwner = Number(m.channel_user_id);
    const avatar = String(m.avatar_url || '');
    const rowAvatar = /^https:\/\/[^\s"')]+$/.test(avatar)
        ? (/^https:\/\/openvibe\.media\/o\/med_[0-9A-Z]{26}$/.test(avatar) ? avatar + '?w=80&fmt=webp' : avatar) : '';
    // Held back by the global room: only an admin's page has it (chat/held-lines.js; the browser's markHeld draws the same).
    const held = m.held && m.held.why ? heldLines.WHY[m.held.why] || heldLines.WHY.word : '';
    return `<li class="oc-msg${held ? ' oc-held' : ''}${paid && paid.rowClass ? ` ${paid.rowClass}` : ''}"${paid && paid.style ? ` style="${esc(paid.style)}"` : ''} data-id="${Number(m.id) || 0}" data-user="${Number(m.user_id) || 0}"${globalRooms.roomRowAttrs(m)}${sourceStream ? ` data-stream="${sourceStream}"` : ''}${channelOwner ? ` data-channel-owner="${channelOwner}"` : ''}${relayAuthor ? ` data-author-relay="${esc(relayAuthor)}"` : ''}${rowAvatar ? ` data-av="${esc(rowAvatar)}"` : ''}${Number(m.reply_to_id) ? ` data-reply-to="${Number(m.reply_to_id)}"` : ''}${eventReplyAttrs(m)}${typed ? typedReplyAttrs(m) : ''}${cardReplyAttrs(m, 'chat')}${relayKey ? ` data-relay-id="${esc(relayKey)}"` : ''}${relay && m.line_person ? ` data-line-person="${esc(JSON.stringify(m.line_person))}"` : ''}><time class="oc-time" datetime="${t.iso}">${t.text}</time> ${who}${globalRooms.mark ? globalRooms.mark.html(m) : ''}${roleBadge(m.role)}${where} <span class="oc-text${paid && paid.textClass ? ` ${paid.textClass}` : ''}">${textHtml}</span>${m.edited_at ? ` <span class="oc-muted oc-edited" data-edited-at="${esc(m.edited_at)}">edited · ${esc(hhmm(m.edited_at).text)}</span>` : ''}${ui.messageAttachments(m)}${ui.messageCards(m)}${translationHtml(m)}${held ? `<div class="oc-held-bar"><span>Hidden from everyone else: ${esc(held)}</span><button type="button" data-held="show">Show to everyone</button><button type="button" data-held="delete">Delete</button></div>` : ''}</li>`;
}
function dmMessage(m, me, view = 'room') {
    const t = hhmm(m.created_at);
    // Vibe's answer (dm_messages.ai_name, dm-vibe.js): its own name, never "mine" though the asker sent it.
    const ai = m.ai_name ? String(m.ai_name) : null;
    const mine = !ai && me && m.sender_id === me.id;
    if (ai && view === 'bubbles') return `<li class="oc-bubble-row oc-bubble-ai" data-id="${Number(m.id) || 0}" data-ai="1"><span class="oc-bubble-author">${esc(ai)} <span class="oc-ai-tag">AI</span></span><div class="oc-bubble">${linkify(m.message, m.mentions)}</div><time class="oc-bubble-time" datetime="${t.iso}">${t.text}</time></li>`;
    if (ai) return `<li class="oc-msg oc-ai" data-id="${Number(m.id) || 0}" data-ai="1"><time class="oc-time" datetime="${t.iso}">${t.text}</time> <span class="oc-name">${esc(ai)} <span class="oc-ai-tag">AI</span></span> <span class="oc-text">${linkify(m.message, m.mentions)}</span></li>`;
    if (view === 'bubbles') return `<li class="oc-bubble-row${mine ? ' oc-bubble-mine' : ''}" data-id="${Number(m.id) || 0}" data-user="${Number(m.sender_id) || 0}">${!mine ? `${dmAuthor(m, 'oc-bubble-author')}` : ''}<div class="oc-bubble">${linkify(m.message, m.mentions)}</div>${ui.messageAttachments({ media_attachments: m.attachments })}${ui.messageCards(m)}<time class="oc-bubble-time" datetime="${t.iso}">${t.text}${m.edited_at ? ` <span class="oc-edited" data-edited-at="${esc(m.edited_at)}">· edited ${esc(hhmm(m.edited_at).text)}</span>` : ''}</time></li>`;
    return `<li class="oc-msg${mine ? ' oc-mine' : ''}" data-id="${Number(m.id) || 0}" data-user="${Number(m.sender_id) || 0}"><time class="oc-time" datetime="${t.iso}">${t.text}</time> ${dmAuthor(m, 'oc-name')} <span class="oc-text">${linkify(m.message, m.mentions)}</span>${m.edited_at ? ` <span class="oc-muted oc-edited" data-edited-at="${esc(m.edited_at)}">edited · ${esc(hhmm(m.edited_at).text)}</span>` : ''}${ui.messageAttachments({ media_attachments: m.attachments })}${ui.messageCards(m)}</li>`;
}
// Vibe, OpenVibe's assistant, as a room's AI member (one click on the room's settings; a person's own chats with it are
// server/rooms/vibe.js): how it should be in a group.
const VIBE_IN_ROOMS = 'Vibe, OpenVibe\'s assistant: helpful, quick and friendly. Answers whoever asks, and helps the group decide, plan and find things, with links.';
const notice = (kind, text) => `<p class="oc-notice oc-${kind}" role="${kind === 'error' ? 'alert' : 'status'}">${esc(text)}</p>`;

/**
 * Run a form through an existing JSON API handler: the route is re-dispatched under `apiPath`, and its
 * JSON answer becomes a redirect (success) or an error page. One set of checks for both clients.
 */
function apiBridge(apiRouter, apiPath, { body, ok, fail }) {
    return (req, res, next) => {
        const original = req.url;
        req.url = typeof apiPath === 'function' ? apiPath(req) : apiPath;
        if (body) req.body = body(req);
        res.json = (payload) => {
            req.url = original;
            if (res.statusCode < 400) return ok(req, res, payload || {});
            return fail(req, res, res.statusCode, (payload && payload.error) || 'That did not work');
        };
        apiRouter(req, res, (err) => { req.url = original; next(err); });
    };
}

/**
 * A file address (robots.txt, sitemap.xml, /.well-known/…), not a page: it never has a Markdown twin. A trailing slash
 * does not make it a page: Express routes /robots.txt/ to /robots.txt, so it is the same file (SEARCH-02 review, 12-22).
 */
// A request this router sent to the agent layer for its Markdown-first Accept alone, and one the layer sent back.
const PREFERS_MARKDOWN = Symbol('prefers Markdown');
const TWIN_DECLINED = Symbol('no twin, the page');

const isFilePath = (p) => { const f = p.replace(/\/+$/, ''); return /\.[a-z0-9]{1,12}$/i.test(f) || /^\/\.well-known\//i.test(f); };

function createWebRoutes({ config }) {
    const router = express.Router();
    // Markdown twin requests and the agent manifest/MCP card go to openvibe-shared/agent-layer, mounted after this
    // router: .md paths, ?format=markdown, an explicit text/markdown preference, and the manifest/MCP paths (the
    // rest of /.well-known/ is this router's — security.txt above all).
    // A preference alone is for pages: a file (robots.txt, llms.txt, sitemap.xml, security.txt) has no twin, and
    // sent to the layer it answered an agent's Markdown-first Accept with the JSON 404 (SEARCH-02, 12-22).
    // A page the layer has no twin for (a signed-in person's /messages, /settings, a private room) comes back here by
    // pagesAfterTwin below and is the page itself, in HTML: before 12-23 the layer's "no twin" went on to the JSON 404.
    router.use((req, res, next) => {
        if (req[TWIN_DECLINED]) return next();
        const p = String(req.path || '');
        const agentPath = p === '/.well-known/agent.json' || p === '/.well-known/mcp.json' || p === '/.well-known/mcp';
        if (agentPath || p.endsWith('.md') || (req.query && req.query.format === 'markdown')) return next('router');
        if (!isFilePath(p) && req.accepts(['html', 'text/markdown']) === 'text/markdown') {
            req[PREFERS_MARKDOWN] = true;
            return next('router');
        }
        return next();
    });
    /** Mounted after the agent layer: a reader who only preferred Markdown, and got no twin, gets the page. */
    router.pagesAfterTwin = (req, res, next) => {
        if (!req[PREFERS_MARKDOWN] || req[TWIN_DECLINED] || res.headersSent) return next();
        req[TWIN_DECLINED] = true;
        return router(req, res, next);
    };
    const site = config.web.baseUrl;
    const siteOrigin = (() => { try { return new URL(site).origin; } catch { return null; } })();
    const webConfig = { ...config, baseUrl: site };
    const viewers = { resolve: async (req) => await viewerOf(req) };
    const formLimit = rateLimit({ windowMs: 60_000, max: 30, standardHeaders: true, legacyHeaders: false });
    const sameSite = (req, res, next) => {
        const o = req.get('origin');
        if (o && o !== siteOrigin && o !== 'null') return res.status(403).type('text').send('Forms are only accepted from this site.');
        next();
    };
    const countsOf = async (actor) => {
        if (actor.kind !== 'user') return {};
        const n = async (fn) => { try { return Number(await fn()) || 0; } catch { return 0; } };
        const rooms = require('../rooms/rooms');
        // The Activity place carries the same dot as the menu (the plan, AB.52): the Network's unread count, the
        // number the menu's bell shows, when the Network answers. Chat's own count is the fallback, so the dot is
        // never wrong for a person the Network does not know.
        let network = null;
        try {
            // A block whose clear the Network did not take is tried again here, so the dot does not keep counting it.
            require('../chat/activity-notify').withdrawLater(actor.user.id);
            const v = await require('../chat/activity-notify').networkUnread(actor);
            network = v == null ? null : Number(v) || 0;
        } catch { network = null; }
        return {
            messages: await n(async () => await dm.getTotalUnread(actor.user.id)),
            rooms: await n(async () => await rooms.unreadTotal(actor.user)),
            servers: await n(async () => await rooms.unreadTotal(actor.user, { servers: true })),
            activity: network == null ? await n(async () => await require('../chat/activity').unreadCount(actor.user)) : network,
        };
    };
    // Under the global room on the front page: what openvibe.chat is for (openvibe-shared/showcase), each card a real
    // place to go. Every line is true today (calls run since CHAT_CALLS=1; rooms, messages and settings are pages here).
    const whatChatDoes = (signedIn) => showcase.features({
        id: 'what-chat-does', title: 'What OpenVibe.Chat does',
        lede: 'The chat behind every OpenVibe site, with one account and one set of preferences everywhere.',
        items: [
            { icon: 'ov:chat', title: 'One room for the network', text: 'Global chat reaches everyone on Live, Tools, Games and the rest, and reads without an account.', href: '#oc-h' },
            { icon: 'ov:live', title: 'Stream chat on Live', text: 'Every channel on OpenVibe.Live has its room, with the streamer\'s moderators, timeouts, bans, emotes and text to speech.', href: 'https://openvibe.live/' },
            { icon: 'ov:community', title: 'Servers and rooms', text: 'Start a server with text and voice channels, roles and invite links, or a single room, public or private.', href: '/servers' },
            { icon: 'ov:account', title: 'Direct messages', text: 'One-to-one and group conversations. You choose who may start one, and whether groups may add you.', href: signedIn ? '/messages' : '/auth/login?next=%2Fmessages' },
            { icon: 'ov:stream', title: 'Voice and video calls', text: 'Call a person, open a call room, or join a stream\'s call: up to eight people, with mute, camera and kick controls.', href: '/rooms' },
            { icon: 'ov:theme', title: 'Your preferences everywhere', text: 'Compact mode, timestamps, text size, badges and emotes follow your account to every site.', href: signedIn ? '/settings' : '/auth/login?next=%2Fsettings' },
        ],
    });

    // Plan 7.2 (12-09): the policy names the page's inline scripts by hash, not a fresh nonce, so a page that has not
    // changed is the same bytes and its ETag answers 304; the navbar's prefetch rules come from the Speculation-Rules
    // header (a crawler gets none, as the navbar gives it none).
    // 12-09 (Codex's recheck of 7.2): `private, no-store` kept the browser from keeping a page at all, so it never asked
    // with If-None-Match and the stable ETag above never answered 304. A guest's page and the public pages (rooms,
    // servers, feeds, the docs) now say `private, no-cache`: kept in this browser only (never at Cloudflare), and asked
    // again every time, which a page that has not changed answers with 304. A signed-in person's own pages (inbox,
    // messages, settings, activity, work, calls) stay no-store.
    // 12-22 (plan 142): that list named path prefixes, and a path does not say who a page was drawn for. A signed-in
    // person's page carries their name, preferences and unread counts in the frame, and around a public room or server
    // their own rooms, servers and conversations (private ones too) in the rail and the side list; the path list kept
    // all of that on disk. Now the audience decides: only a page drawn for nobody (no session, no Authorization), that
    // shows nothing private (`privatePage`: a private room, server or invite, Vibe) and answers a GET or HEAD with a
    // 200 revalidates; everything else is `private, no-store`. No page may name its own policy (the `cache` option is
    // gone: /updates said `public, max-age=300` for a signed-in person's page too).
    // "Nobody" is a request that carries no credential at all: an ov_token cookie the session check could not resolve
    // (Network or Live slow or failing, an hbt_ token) still reaches the services a page reads with it (the forum view
    // asks Community with the cookie), so that page is the person's even though its frame is a guest's.
    const pageCache = (req, actor, status, o = {}) => {
        const nobody = actor.kind !== 'user' && !(req.cookies && req.cookies.ov_token) && !req.get('authorization');
        const read = req.method === 'GET' || req.method === 'HEAD';
        return nobody && read && status === 200 && !o.privatePage ? 'private, no-cache' : cache.htmlHeaders({ private: true });
    };
    const page = async (req, res, status, o) => {
        const actor = o.actor || await viewerOf(req);
        if (/^index/.test(o.robots || '')) {
            const twin = require('openvibe-shared/agent-layer').linkHeaderTags(`${config.web.baseUrl}${o.path || '/'}`, `${config.web.baseUrl}/llms.txt`);
            res.set('Link', twin.header);
        }
        // In another OpenVibe site's frame (12-11, app-embed-pages.js): no bar or footer of Chat's own, those sites may frame it.
        const embed = require('./app-embed-pages');
        const origins = embed.frameAncestorsFor(req, config);
        const embedded = !!origins;
        // o.lines: the chat lines the page shows (the front page's Global, a room, a server channel). A person on it who said
        // no to AI training makes the page and its Markdown copy say no, as on the chat log (archive/ai-training.js); the
        // lines all stay and the page stays indexed.
        const { lines, ...drawn } = o;
        const train = lines ? await aiTraining.linesTrain(lines) : undefined;
        const html = renderPage({ config, actor, prefs: await prefsOf(actor), counts: await countsOf(actor), nonce: null, ringScript: actor.kind === 'user' && !!(config.calls && config.calls.enabled), ...drawn, ...(train === undefined ? {} : { train }), ...(embedded ? { embedded: true, embedOrigins: origins } : {}) });
        if (train === false) noTraining(res);
        if (!sharedSeo.isCrawler(req.get('user-agent') || '')) res.set('Speculation-Rules', '"/speculation-rules.json"');
        // One address, several answers: the HTML here and its Markdown twin by Accept (the agent layer), and the page
        // drawn for whoever the cookies (ov_token, ov_embed) or an Authorization header name. A cache keys on all three,
        // so a kept guest page and its ETag are never offered for a signed-in request (plan 142).
        res.vary('Accept').vary('Cookie').vary('Authorization');
        res.status(status).set('Cache-Control', pageCache(req, actor, status, o)).set('Content-Security-Policy', contentSecurityPolicy(null, undefined, false, inlineScriptHashes(html), embedded ? origins.join(' ') : "'self'")).type('html')
            .send(html);
    };
    // `about`: one line on what the page does, for a signed-out visitor and a crawler (the owner, 11-21: a sign-in
    // page answers with a real page, not a 401); a page that has one answers 200.
    const needUser = async (req, res, { status = 401, about = '' } = {}) => {
        const actor = await viewerOf(req);
        if (actor.kind === 'user') return actor;
        // A gated page answers here, noindex, instead of redirecting to Network sign-in: a crawler that
        // followed the redirect read openvibe.network's canonical as this page's (audit SEO-7). The page
        // links to sign-in, one click from where the redirect went. A form still gets a redirect: a
        // person submitting one has a session that ended, and sign-in brings them back to the page.
        if (req.method !== 'GET') {
            res.redirect(303, `/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
            return null;
        }
        // The visible link goes back to the path only. A query string on a private page holds words that must
        // never come back in an anonymous response — the security suite reads every 401 body for the private
        // room's words, and echoing ?q= here put them there (SEO-7 review, 2026-10-29).
        // What the page is, in its heading (UI note #1093: "Sign in to continue" on Inbox never said what it opens).
        const WHAT = [[/^\/inbox/, 'Sign in to view your inbox'], [/^\/messages/, 'Sign in to see your messages'], [/^\/settings/, 'Sign in to change your chat settings'],
            [/^\/activity/, 'Sign in to see your activity'], [/^\/vibe/, 'Sign in to chat with Vibe'], [/^\/rooms/, 'Sign in to see your rooms']];
        const heading = (WHAT.find(([re]) => re.test(req.path)) || [null, 'Sign in to continue'])[1];
        await page(req, res, about ? 200 : status, {
            actor, title: heading, path: req.path, active: null, footer: 'compact', robots: 'noindex, nofollow',
            body: `<h1>${esc(heading)}</h1>
${about ? `<p>${esc(about)}</p>
` : ''}<p class="oc-muted">This page is for OpenVibe accounts. Sign in and you come straight back here.</p>
<p><a class="oc-button" href="/auth/login?next=${encodeURIComponent(req.path)}">Sign in with OpenVibe</a></p>`,
        });
        return null;
    };

    router.use('/auth', createSessionRoutes({ config: webConfig, viewers }));
    router.use('/shared', ovServe.handler());
    // A /web asset is content-addressed by layout.asset()'s ?v=: only that exact version is immutable,
    // anything else (a stale link, a hand-typed URL) gets the short public window.
    router.use('/web', express.static(PUBLIC_DIR, {
        index: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: !!v && v === assetVersion(rel) }));
        },
    }));

    // ── Global chat ──
    router.get('/', async (req, res) => {
        const actor = await viewerOf(req);
        const embeddedHere = !!require('./app-embed-pages').frameAncestorsFor(req, config);
        const message = /^\d{1,15}$/.test(req.query.message || '') ? Number(req.query.message) : null;
        const { messages, latest_id, more: historyMore, next_before: historyBefore } = await historyStore.page('global', {
            limit: 50, ...(message ? { before: message + 24 } : {}),
        });
        // Not the lines of people this reader blocked on the network (chat/network-blocks.js).
        const hidden = actor.kind === 'user' ? await require('../chat/network-blocks').blockedUserIds(actor.user) : new Set();
        // And not what OpenVibe's global room does not show of other rooms' lines (chat/global-standard.js).
        // Held lines: a signed-in writer still finds their own, an admin those said in Global itself, in red (chat/held-lines.js).
        const mine = await heldLines.forReader({ messages, more: historyMore }, heldLines.readerOf(actor.kind === 'user' ? actor.user : null, null), { before: message ? message + 24 : null });
        const shown = heldLines.stamp(mine.messages.map((m) => ({ ...m })), mine.marks)
            // 12-16: the announcements Global carries (live, a saved broadcast, updates, a Rundown story) show as their cards.
            .filter((m) => !m.is_deleted && ((m.message_type || 'chat') === 'chat' || m.message_type === 'channel-sound' || eventCards.eventOf(m)) && !(m.user_id && hidden.has(Number(m.user_id))));
        // What people wear: their name effects, from the decor cache (one Live read per 200 people, kept a minute). The
        // page waits for that read a quarter of a second at most: Live slow or down never holds the page, the names just
        // stay plain until the cache is warm.
        try {
            const warm = ctx.ensureDecor(shown.map((m) => m.user_id).filter(Boolean)).catch(() => {});
            await Promise.race([warm, new Promise((r) => { const tm = setTimeout(r, 250); if (tm.unref) tm.unref(); })]);
            for (const m of shown) {
                if (!m.user_id) continue;
                const prof = ctx.getCosmeticProfile(m.user_id);
                if (!m.nameFX && prof.nameFX) m.nameFX = prof.nameFX;
                if (!m.hatFX && prof.hatFX) m.hatFX = prof.hatFX;
                if (!m.badgeFX && prof.badgeFX) m.badgeFX = prof.badgeFX;
            }
        } catch { /* the names stay plain */ }
        // A linked writer's Twitch, Kick or YouTube line is drawn as them when Network's answer is known; else it is asked
        // about now and its `line-person` frame follows (chat/linked-people.js). The page never waits on Network.
        await require('../chat/linked-people').forRows(require('../chat/chat-server'), shown);
        const composer = actor.kind === 'user'
            ? (actor.user.is_banned ? notice('error', 'Your account is banned from chat.') : shell.composer({ action: '/send', label: 'Message to everyone', placeholder: 'Message everyone on OpenVibe', max: 500, media: Boolean(isSubject(actor.user.subject_id) && require('../chat/global-attachments').enabled()) }))
            // A guest writes too (the owner, 2026-12-26: "anons should be able to chat tho"), over the socket;
            // the page fills in the name the chat gave them. A guest's line goes only over the socket
            // (/send is for members), so the box is drawn closed: chat.js opens it once the socket says it is an anon, and
            // without JavaScript the page says how to write instead of a Send that ends at sign-in.
            : shell.composer({ action: '/send', label: 'Message to everyone', placeholder: 'Message everyone on OpenVibe', max: 500, guest: true, disabled: true,
                note: '<p class="oc-guest" id="oc-guest">You chat as <b data-oc-guest-name>an anon</b>. <a href="/auth/login?next=%2F">Sign in</a> to pick a name.</p>'
                    + '<noscript><p class="oc-guest">Chatting as an anon needs JavaScript. <a href="/auth/login?next=%2F">Sign in</a> to chat without it.</p></noscript>' });
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        const signedIn = actor.kind === 'user';
        // The room's AI insight (server/chat/room-insight.js): a local read of the stored summary, so the page
        // never waits on OpenVibe.AI. Public like the room: signed out too.
        const insight = await require('../chat/room-insight').global().catch(() => null);
        const insightHtml = insight ? insightBlock(insight, { spark: true }) : '';
        // Today's AI timeline strip (insight-block dayStrip): the stored global
        // events since UTC midnight, one local read; quiet days render nothing.
        // publicGlobal: only moments whose source is still a public Global line, read
        // with its current text, as the timeline panel and the overview show them.
        const dayNow = new Date();
        const dayStartMs = Date.UTC(dayNow.getUTCFullYear(), dayNow.getUTCMonth(), dayNow.getUTCDate());
        // Full day goes to /logs/global/<day> only for a viewer that page opens for (archive on, or staff-only and let in).
        const fullDay = require('../archive/access').canOpenArchive(config, actor);
        const dayLineHtml = dayStrip(await require('../chat/global-timeline').dayEvents({ since: dayStartMs, before: dayStartMs + 86400000, limit: 60 }).catch(() => []), dayNow, { fullDay, insight });
        // Around the room: the real activity (server/web/home.js, read once a minute). Someone signed in gets the app: the
        // room first at the screen's height, Ask Vibe in one line, compact lists, and no introduction or questions (those,
        // the hero and the full footer, are for people who are new here, and for search).
        const activity = await home.activity();
        const parts = home.sections(activity, { app: signedIn });
        // On a phone the front page is one or two screens (the owner's short-pages rule, 2026-10-30): the sections
        // after the room become one pick block (a row of chips, one at a time) and the parts a reader rarely needs
        // become folds. Every section stays in the page for crawlers; a wider screen shows them all, with no chips.
        // The panes keep the order the sections had, so a wide screen reads as it did; the first one is what a phone
        // shows first.
        const panes = [
            { id: 'pane-streams', label: 'Stream chats', html: parts.streams },
            { id: 'pane-servers', label: 'Servers', html: parts.servers },
            { id: 'pane-rooms', label: 'Rooms', html: parts.rooms },
            { id: 'pane-what', label: 'What Chat does', html: whatChatDoes(signedIn) },
            { id: 'pane-how', label: 'How it works', html: parts.steps },
        ].filter((pane) => pane.html);
        const explore = pickBlock({ key: 'explore', label: 'Explore OpenVibe.Chat', head: 'Explore OpenVibe.Chat', panes });
        const inlineStyles = [];
        // Rooms where only AI viewers talk fold into one line (Ask 53), counted here from who wrote, in every room's lines
        // Global shows this reader (history-store roomPeopleSince), not only this page's; the browser carries on from the
        // same count (data-ai-heard: when a person last wrote in each room, on this server's clock). The clock
        // itself goes in the Server-Timing header, not the page: a "now" in the bytes made every response new, so the
        // page's ETag never held (web.test.js).
        const quietMs = require('../config').globalAiRooms.quietMs;
        const foldNow = Date.now();
        const heardAt = globalRooms.mark ? await globalRooms.peopleHeard(shown, { read: historyStore.roomPeopleSince, hidden, now: foldNow, quietMs }) : null;
        const rows = globalRooms.renderRows(shown.slice().reverse(), globalMessage, globalRooms.mark, heardAt && { heardAt, now: foldNow, quietMs });
        if (heardAt) res.append('Server-Timing', 'clock;dur=' + foldNow);
        // An admin's one more view choice (its switch is in Chat settings, server/web/admin-rows.js) is read before the rows.
        const filters = (globalRooms.mark ? globalRooms.filterHtml() : '') + require('./admin-rows').bootHtml(signedIn ? actor.user : null);
        const feedList = `<ol class="oc-feed${signedIn ? ' oc-srv-feed' : ''}" id="oc-feed" data-oc-global-feed${globalRooms.mark ? ` data-room-filter="all" data-ai-quiet="${quietMs}" data-ai-heard="${esc(globalRooms.heardAttr(heardAt))}"` : ''} aria-live="polite" aria-label="Messages"><li id="oc-history-state" class="oc-muted" hidden aria-live="polite"></li>${rows || '<li class="oc-empty oc-muted">No messages yet. Say hello.</li>'}</ol>`;
        // Someone signed in gets the app shell (the plan, 2026-11-09, stage V2): Global chat is a destination on the
        // rail, the side column is Home's, and the feed fills the middle with the composer at its foot.
        // 12-16 (the owner: "make it so you can still access all the other features of our chat system like friends,
        // servers … from the chat tab of live tho, not just global"): in another site's frame someone signed out gets the
        // app too: the rail (Global, Explore's public servers, and Home and New that ask the host to sign in) around Global.
        const appShell = signedIn || embeddedHere;
        const shellBody = appShell ? await (async () => {
            const me = signedIn ? actor.user : null;
            const convs = me ? await dm.getConversations(me.id) : [];
            const participants = await participantsOf(convs);
            if (me) await presence.attachTo(me.subject_id, participants.flat());
            const dms = convs.map((c, i) => {
                const others = participants[i].filter((p) => p.id !== me.id);
                return {
                    id: c.id, title: c.name || others.map((p) => p.display_name || p.username).join(', ') || 'Just you',
                    preview: coverPreview(c),
                    unread: Number(c.unread_count) || 0, presence: others.length === 1 ? others[0].presence : null,
                    avatarUrl: others.length === 1 ? others[0].avatar_url : '', who: others.length === 1 ? others[0] : null,
                };
            });
            const mineServers = me ? (await require('../rooms/servers').list(me)).mine : [];
            const globalNavOpen = req.query.panel === 'side';
            return shell.shell({
                rail: shell.rail({ global: true, anon: !me, dmUnread: dms.reduce((n, d) => n + d.unread, 0), servers: shell.railServers(mineServers) }),
                // The rail belongs to this same page. Opening it keeps Global selected and the feed mounted.
                panel: globalNavOpen ? 'side' : 'main', side: globalNavigation(), sideLabel: 'Global chat navigation',
                main: `${globalToolbar({ me, insight, navOpen: globalNavOpen, filters })}${dayLineHtml}
${error}
${feedList}
${composer}`,
                mainLabel: 'Global chat',
            });
        })() : '';
        await page(req, res, 200, {
            actor, fullTitle: 'OpenVibe.Chat: global chat, servers, rooms and calls', path: '/', active: 'global', robots: 'index, follow', script: true, scripts: ['global-timeline.js', 'emote-picker.js'], lines: shown,
            description: 'Free chat rooms and group chat on OpenVibe.Chat: chat with everyone on the network, start a server with text and voice channels, message friends and call them. Free and open source.',
            // The same JSON-LD for every reader (discovery.test.js): the questions are the site's, shown to visitors.
            jsonLd: [...homeJsonLd(config), sharedSeo.jsonLd.faq(home.FAQ)],
            viewOpens: [{ service: 'chat', kind: 'room', id: 'global', site: 'chat' }],
            page: { view: 'global', roomCards: !!globalRooms.mark, latest: latest_id, historyMore, historyBefore, signedIn, me: signedIn ? actor.user.id : null,
                openRef: { service: 'chat', kind: 'room', id: 'global', site: 'chat' } },
            shell: appShell, footer: appShell ? 'none' : 'full',
            // In another OpenVibe site's frame, signed in or out: the app (12-16; it was the room alone, 12-11). Chat's own
            // welcome, its questions and its links are for openvibe.chat itself.
            body: appShell ? shellBody + ((insight || dayLineHtml) ? globalTimeline() : '') : `<header class="oc-hero">
<h1>Chat with everyone on OpenVibe, or start your own server</h1>
<p class="oc-lede">The chat on every stream, servers with voice channels, messages and calls, and Vibe, your assistant. One free account, everywhere.</p>
<p class="oc-hero-actions"><a class="oc-button" href="/vibe">Chat with Vibe</a> <a class="oc-button oc-button--quiet" href="${signedIn ? '/servers#oc-new-server' : '/auth/login?next=%2Fservers'}">${signedIn ? 'Start a server' : 'Sign in to start a server'}</a></p>
${parts.stats}</header>
${parts.vibe}
<section class="oc-room" aria-labelledby="oc-h">
<div class="oc-room-title oc-global-public-toolbar"><h2 id="oc-h">${globalTitle()} <span class="oc-live" id="oc-live" hidden>● live</span></h2><button type="button" class="oc-icon-btn oc-find-btn" id="oc-find" aria-haspopup="dialog" aria-expanded="false" aria-label="Search Global" title="Search Global" hidden><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg></button>${langButton()}<button type="button" class="oc-here-btn" id="oc-here" aria-haspopup="dialog" aria-expanded="false" aria-controls="oc-here-pop" hidden><span class="oc-here-faces" aria-hidden="true"></span><span class="oc-here-n"></span></button>${insightHtml}${filters}</div>${dayLineHtml}
${error}
${feedList}
${composer}
<p class="oc-muted">One room for everyone on OpenVibe: streamers, viewers and players, from every site.</p>
</section>
${explore}
${foldBlock({ id: 'faq', head: '<h2 id="oc-h-faq">Questions</h2>', html: parts.faq })}
${foldBlock({ id: 'more', head: '<h2 id="oc-h-more">More on OpenVibe</h2>', html: parts.more })}${(insight || dayLineHtml) ? globalTimeline() : ''}`,
            showcase: true,
            inlineStyles,
        });
    });

    const chatApi = require('../chat/routes');
    const globalFiles = require('../chat/global-attachments');
    let globalUploads = 0;
    const receiveGlobalFile = require('multer')({ storage: require('multer').memoryStorage(),
        limits: { files: 1, fields: 0, fileSize: globalFiles.MAX_UPLOAD } }).single('file');
    router.post('/global/attachments', formLimit, async (req, res, next) => {
        if (!siteOrigin || req.get('origin') !== siteOrigin) return res.status(403).json({ error: 'Upload only from Chat.' });
        if (!globalFiles.enabled()) return res.status(503).json({ error: 'Global Chat attachments are unavailable.' });
        const actor = await viewerOf(req);
        if (actor.kind !== 'user') return res.status(401).json({ error: 'Sign in to attach files.' });
        if (!isSubject(actor.user.subject_id) || actor.user.is_banned) return res.status(403).json({ error: 'You cannot attach files in Global Chat.' });
        if (globalUploads >= 4) return res.status(429).json({ error: 'Uploads are busy. Try again in a moment.' });
        globalUploads++;
        let counting = true;
        const release = () => { if (counting) { counting = false; globalUploads--; } };
        res.once('finish', release).once('close', release);
        return receiveGlobalFile(req, res, (err) => {
            if (err) return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: 'Attach one file up to 10 MB.' });
            next();
        });
    }, async (req, res) => {
        try { return res.status(201).json(await globalFiles.upload(req.file, req.cookies.ov_token)); }
        catch (err) { return res.status(err.status || 502).json({ error: err.status ? err.message : 'The file did not upload.' }); }
    });
    router.post('/send', formLimit, sameSite, async (req, res, next) => {
        const json = req.is('application/json');
        if (json && (!siteOrigin || req.get('origin') !== siteOrigin)) return res.status(403).json({ error: 'Send only from Chat.' });
        if (!(await needUser(req, res))) return;
        req.headers.authorization = 'Bearer ' + req.cookies.ov_token;
        return apiBridge(chatApi, '/send', {
            body: (r) => ({ message: String((r.body && r.body.message) || '').slice(0, 6000), attachments: r.body?.attachments, reply_to_id: r.body?.reply_to_id, reply_ref: r.body?.reply_ref }),
            ok: (r, s) => json ? s.type('json').send(JSON.stringify({ ok: true })) : s.redirect(303, '/#oc-compose'),
            fail: (r, s, status, error) => json ? s.status(status).type('json').send(JSON.stringify({ error })) : s.redirect(303, '/?error=' + encodeURIComponent(error) + '#oc-compose'),
        })(req, res, next);
    });

    // ── Direct messages ──
    const dmApi = require('../chat/dm-routes');
    const { ICONS: IC } = require('./icons');
    /**
     * A room's AI insight (/r/:slug), plain markup behind the head's AI button (plan 2026-11-10, part 1).
     * Server-rendered, so it reads without JavaScript; no JavaScript is needed to open it either (<details>).
     * The look is Fable's: this is only text, topics and the recent timeline in kit classes. Global uses
     * insight-block.js's overview (the banner's panel); this has its own name so it never shadows that import.
     */
    const roomInsightBlock = (insight) => {
        const o = insight.overview || {};
        const topics = (o.topics || []).slice(0, 8);
        const events = (insight.timeline || []).slice(0, 6);
        const ready = insight.state === 'ready' && !!o.text;
        const when = o.updated_at ? ui.when(o.updated_at) : null;
        const meta = [o.people ? `${o.people} ${o.people === 1 ? 'person' : 'people'}` : '', o.messages ? `${o.messages} messages` : '', when && when.text ? `updated ${when.text}` : ''].filter(Boolean);
        return `<details class="oc-more oc-insight"><summary class="oc-icon-btn" aria-label="AI overview of this room" title="AI overview">${IC.spark}</summary><div class="oc-pop oc-insight-pop">`
            + (ready ? `<p>${esc(o.text)}</p>` : '<p class="oc-muted">Quiet right now: there is nothing new to summarise.</p>')
            + (topics.length ? `<ul class="oc-insight-topics">${topics.map((t) => `<li>${esc(t.label)} <span class="oc-muted">${Number(t.count) || 0}</span></li>`).join('')}</ul>` : '')
            + (events.length ? `<ol class="oc-insight-timeline">${events.map((e) => `<li><time>${esc(ui.when(e.at).text || '')}</time> <strong>${esc(e.title)}</strong>${e.text ? ` <span class="oc-muted">${esc(e.text)}</span>` : ''}</li>`).join('')}</ol>` : '')
            + (meta.length ? `<p class="oc-muted oc-insight-meta">${esc(meta.join(' · '))}</p>` : '')
            + '</div></details>';
    };
    /** One conversation in a list: initials, name and time on one line, the last message under it, unread marked. */
    const convRow = ({ href, title, preview, at, unread = 0, badge = '', personPresence = null, avatarUrl = '', who = null, covered = null }) => {
        const t = ui.when(at);
        // A covered row (server/chat/dm-cover.js) has a soft bar where its line was; the eye fills it for 15 seconds.
        const bar = covered && at ? '<span class="oc-cover-bar" aria-hidden="true"></span>' : '';
        return `<li class="oc-row${unread ? ' oc-unread' : ''}${covered ? ' oc-row-covered' : ''}"${covered ? ` data-conv="${Number(covered)}"` : ''}><a href="${esc(href)}">${ui.initials(title, personPresence, { avatarUrl })}<span class="oc-row-main"><span class="oc-row-top"><strong${who ? nameAttr(who, who.username) : ''}>${esc(title)}</strong>${badge}${t.text ? `<time datetime="${t.iso}">${esc(t.text)}</time>` : ''}</span>`
            + `<span class="oc-row-sub">${bar}<span class="oc-cover-says">${esc(preview)}</span>${unread ? `<span class="oc-dot" aria-label="${unread} new">${unread > 9 ? '9+' : unread}</span>` : ''}</span></span></a></li>`;
    };
    // ── Logs (the rail's place): the public log as a tool in the app (./logs-tool.js) ──
    require('./logs-tool').mountLogsTool(router, { config, page, viewerOf });

    // ── Activity (the bottom bar's fourth place): what is waiting for you, in one page. People who asked to be your
    // friend, conversations with something new, and the channels and rooms with unread messages, each a row that opens
    // the place. Nothing waiting is said as that, with the two places most people go next. ──
    router.get('/activity', async (req, res) => {
        // 200 signed out too: Activity is a page people can be sent to, with the way to sign in in it.
        const actor = await needUser(req, res, { status: 200 }); if (!actor) return;
        const me = actor.user;
        const serversApi = require('../rooms/servers');
        const convs = await dm.getConversations(me.id);
        const participants = await participantsOf(convs);
        await presence.attachTo(me.subject_id, participants.flat());
        const dms = convs.map((c, i) => {
            const others = participants[i].filter((p) => p.id !== me.id);
            return {
                id: c.id, title: c.name || others.map((p) => p.display_name || p.username).join(', ') || 'Just you',
                preview: coverPreview(c), at: c.last_message_at,
                unread: Number(c.unread_count) || 0, presence: others.length === 1 ? others[0].presence : null,
                avatarUrl: others.length === 1 ? others[0].avatar_url : '', who: others.length === 1 ? others[0] : null,
            };
        });
        const unread = dms.reduce((n, d) => n + d.unread, 0);
        const mineServers = (await serversApi.list(me)).mine;
        const contacts = await require('../chat/contacts').of(me.id);
        // The channels with something new, by server (a dozen servers at most: the rest are on the Servers page).
        const busy = mineServers.filter((sv) => sv.unread).slice(0, 12);
        const busyChannels = await Promise.all(busy.map(async (sv) => {
            try { return (await serversApi.channels(await serversApi.bySlug(sv.slug), me)).filter((ch) => ch.unread); } catch { return []; }
        }));
        const myRooms = (await require('../rooms/rooms').list(me)).mine.filter((r) => r.unread);
        const requests = contacts.requests || [];
        // A friend request is answered in place (2026-11-15 redo): Accept or Decline, and the page comes back here.
        const answerForm = (r, act, label, quiet) => `<form class="oc-inline" method="post" action="/messages/contacts/${Number(r.id)}/${act}"><input type="hidden" name="next" value="/activity"><button type="submit"${quiet ? ' class="oc-button--quiet"' : ''}>${label}</button></form>`;
        const requestRows = requests.map((r) => `<li class="oc-row oc-act-row"><span class="oc-act-who">${ui.initials(r.display_name || r.username || '?', null, { avatarUrl: r.avatar_url, subject: shell.subjectOf(r) })}<span class="oc-row-main"><span class="oc-row-top"><strong${nameAttr(r, r.username)}>${esc(r.display_name || r.username || '?')}</strong></span><span class="oc-row-sub">@${esc(r.username || '')} asked to be your friend</span></span></span><span class="oc-act-answer">${answerForm(r, 'accept', 'Accept', false)}${answerForm(r, 'remove', 'Decline', true)}</span></li>`);
        const convRows = dms.filter((d) => d.unread).map((d) => convRow({ href: `/messages/${d.id}`, title: d.title, preview: d.preview, at: d.at, unread: d.unread, personPresence: d.presence, avatarUrl: d.avatarUrl, who: d.who || null }));
        const serverBlocks = busy.map((sv, i) => `<li class="oc-act-server"><a class="oc-act-server-head" href="/s/${esc(sv.slug)}">${ui.serverMark(sv)}<strong>${esc(sv.name)}</strong></a>
<ul class="oc-act-chans">${busyChannels[i].map((ch) => `<li><a class="oc-chan is-unread" href="/s/${esc(sv.slug)}/${esc(ch.slug)}">${ch.kind === 'voice' ? IC.voice : '<span class="oc-chan-hash" aria-hidden="true">#</span>'}<span class="oc-chan-name">${esc(ch.name)}</span><span class="oc-chan-dot" aria-label="${ch.unread} unread">${ch.unread > 99 ? '99+' : ch.unread}</span></a></li>`).join('')}</ul></li>`);
        const roomRows = myRooms.map((r) => `<li><a class="oc-chan is-unread" href="/r/${esc(r.slug)}"><span class="oc-chan-hash" aria-hidden="true">#</span><span class="oc-chan-name">${esc(r.name)}</span><span class="oc-chan-dot" aria-label="${r.unread} unread">${r.unread > 99 ? '99+' : r.unread}</span></a></li>`);
        const section = (id, title, n, inner) => (n ? `<section class="oc-act-sec" aria-labelledby="${id}"><h2 class="oc-list-head" id="${id}">${title} <span class="oc-muted">${n}</span></h2>${inner}</section>` : '');
        const waiting = requests.length + convRows.length + busy.length + roomRows.length;
        // 2026-11-15 redo (the owner: "extremely buggy and broken … redo it completely"): one column. What needs you
        // comes first (friend requests answered in place, new messages, unread channels), then every notification
        // from across OpenVibe: the Network's whole list with its filters, loading more as you scroll (it was the
        // menu's three-card preview, so most of it was "just not there"). "All caught up" is said once, by the list
        // itself, never under things still listed.
        const happened = await require('./activity').whatHappened(me, { network: true, nothingWaiting: !waiting });
        const body = waiting
            ? `<div class="oc-act-waiting">${[
                section('oc-act-requests', 'Friend requests', requests.length, `<ul class="oc-list">${requestRows.join('')}</ul>`),
                section('oc-act-convs', 'New messages', convRows.length, `<ul class="oc-list">${convRows.join('\n')}</ul>`),
                section('oc-act-servers', 'In your servers', busy.length, `<ul class="oc-act-servers">${serverBlocks.join('')}</ul>`),
                section('oc-act-rooms', 'In your rooms', roomRows.length, `<ul class="oc-act-chans oc-act-rooms">${roomRows.join('')}</ul>`),
            ].join('\n')}</div>`
            : '';
        await page(req, res, 200, {
            actor, shell: true, title: 'Activity', path: '/activity', active: 'activity', robots: 'noindex, nofollow', footer: 'none',
            scripts: ['activity-notifications.js'],
            body: shell.shell({
                // A phone gives Activity the whole width: the bottom bar is the way around, not the server rail.
                phoneRail: false,
                rail: shell.rail({ dmUnread: unread, servers: shell.railServers(mineServers), list: 'Chats' }),
                side: shell.sideHome({ dms, friends: contacts.friends, requests: contacts.requests, you: { name: me.display_name || me.username, status: 'Online', avatarUrl: me.avatar_url || '' } }),
                sideLabel: 'Home',
                main: `<div class="oc-act">${ui.head({ title: 'Activity', sub: waiting ? `${waiting} waiting for you` : '' })}\n${body}\n${happened}</div>`,
                mainLabel: 'Activity',
                page: true,
            }),
        });
    });

    router.get('/messages', async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const me = actor.user;
        const convs = await dm.getConversations(me.id);
        // One Network read for every person in the list (cached 30 s, as the viewer). A group's mark is the
        // conversation's, not a person's, so only a one-to-one chat takes a dot.
        const participants = await participantsOf(convs);
        await presence.attachTo(me.subject_id, participants.flat());
        const rows = convs.map((c, i) => {
            const others = participants[i].filter((p) => p.id !== me.id);
            const title = c.name || others.map((p) => p.display_name || p.username).join(', ') || 'Just you';
            const personPresence = others.length === 1 ? others[0].presence : null;
            return convRow({ href: `/messages/${c.id}`, title, preview: coverPreview(c), at: c.last_message_at, unread: Number(c.unread_count) || 0, personPresence, avatarUrl: others.length === 1 ? others[0].avatar_url : '', who: others.length === 1 ? others[0] : null, covered: c.covered ? c.id : null });
        });
        const recentPeople = [...new Map(participants.flat().filter((person) => person.id !== me.id).map((person) => [person.id, person])).values()].slice(0, 6);
        const recentPicker = recentPeople.map((person) => `<li><form method="post" action="/messages/new"><input type="hidden" name="subject_id" value="${isSubject(person.subject_id) ? person.subject_id : ''}"><button type="submit">${ui.initials(person.display_name || person.username, person.presence, { avatarUrl: person.avatar_url })}<span><span${nameAttr(person, person.username)}>${esc(person.display_name || person.username)}</span>${person.username ? ` <small>@${esc(person.username)}</small>` : ''}</span></button></form></li>`).join('');
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        const done = req.query.unblocked ? notice('ok', 'Unblocked. They can message you again, and you them.') : '';
        const blocked = await dm.getBlockedUsers(me.id);
        const blockedList = blocked.length ? `<details class="oc-blocked"><summary>People you blocked (${blocked.length})</summary><ul class="oc-members">${blocked.map((b) => `<li><strong${nameAttr(b, b.username)}>${esc(b.display_name || b.username)}</strong> <span class="oc-muted">@${esc(b.username || '')}</span><form class="oc-inline" method="post" action="/messages/unblock/${Number(b.id)}"><button type="submit" class="oc-link">Unblock</button></form></li>`).join('')}</ul></details>` : '';
        const unread = convs.reduce((n, c) => n + (Number(c.unread_count) || 0), 0);
        // Covered because of a stream (server/chat/dm-cover.js): the list says why, once a stream.
        const coverNote = convs.some((c) => c.covered) && cover.tellOnce(me.id, await cover.stateOf(me.id));
        // Support conversations with sites' chats, where they signed in to OpenVibe (server/inbox/: theirs to follow up).
        const support = await require('../inbox/inbox').mySupport(me, { limit: 20 }).catch(() => []);
        const STATUS = { bot: 'Vibe', waiting: 'Waiting', open: 'Open', resolved: 'Resolved' };
        const supportList = support.length ? `<h2 class="oc-list-head">Support</h2><ul class="oc-list">${support.map((c) => convRow({ href: `/support/${c.id}`, title: c.inbox.name, preview: c.preview || '', at: c.last_message_at, badge: ` <span class="oc-badge">${esc(STATUS[c.status] || c.status)}</span>` })).join('')}</ul>` : '';
        // The rail, the side column (Home) and the list: the app shell (the plan, 2026-11-09, stage V2).
        const mineServers = (await require('../rooms/servers').list(me)).mine;
        const contacts = await require('../chat/contacts').of(me.id);
        const dms = convs.map((c, i) => {
            const others = participants[i].filter((p) => p.id !== me.id);
            const title = c.name || others.map((p) => p.display_name || p.username).join(', ') || 'Just you';
            return {
                id: c.id, title, preview: coverPreview(c), covered: !!c.covered,
                unread: Number(c.unread_count) || 0, presence: others.length === 1 ? others[0].presence : null,
                avatarUrl: others.length === 1 ? others[0].avatar_url : '', who: others.length === 1 ? others[0] : null,
            };
        });
        await page(req, res, 200, {
            actor, shell: true, title: 'Messages', path: '/messages', active: 'messages', robots: 'noindex, nofollow', script: true, footer: 'none',
            page: { view: 'inbox', unread, me: me.id },
            body: shell.shell({
                rail: shell.rail({ home: true, dmUnread: unread, servers: shell.railServers(mineServers) }),
                side: shell.sideHome({ dms, coverNote, friends: contacts.friends, requests: contacts.requests, you: { name: me.display_name || me.username, status: 'Online', avatarUrl: me.avatar_url || '' } }),
                sideLabel: 'Home',
                main: `${ui.head({ title: 'Messages', sub: `<span id="oc-inbox-status" aria-live="polite">${unread ? `${unread} unread` : 'All caught up'}</span>`, actions: [`<details class="oc-new-picker" id="oc-new"><summary class="oc-icon-btn" aria-label="New message" title="New message">${IC.pencil}<span>New</span></summary><div class="oc-new-pop"><label for="oc-people-search">Find someone</label><input id="oc-people-search" type="search" minlength="2" autocomplete="off" placeholder="Search people"><ul id="oc-people-results" aria-live="polite">${recentPicker || '<li class="oc-muted">Search by name or username</li>'}</ul></div></details>`] })}${error}${done}
<ul class="oc-list" id="oc-convs">${rows.join('\n') || '<li class="oc-row-empty"><span class="oc-muted">No conversations yet.</span> <button type="button" class="oc-button" data-oc-open-new>New message</button></li>'}</ul>
${supportList}
${blockedList}`,
                mainLabel: 'Messages',
                page: true,
            }),
        });
    });

    router.post('/messages/unblock/:userId', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const id = parseInt(req.params.userId, 10);
        if (Number.isInteger(id) && id > 0) await dm.unblockUser(actor.user.id, id);
        const back = /^\/messages\/\d+$/.test(String(req.body && req.body.back)) ? req.body.back : '/messages?unblocked=1';
        res.redirect(303, back);
    });

    // ── Friends and requests (the side column on Home) ──
    router.post('/messages/contacts', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const name = String((req.body && req.body.username) || '').trim();
        const back = '/messages';
        if (!/^[A-Za-z0-9_]{3,24}$/.test(name)) return res.redirect(303, `${back}?error=${encodeURIComponent('That is not a username')}`);
        const target = await require('../chat/references').one(name);
        if (!target) return res.redirect(303, `${back}?error=${encodeURIComponent(`Nobody called ${name.slice(0, 24)} on OpenVibe`)}`);
        if (Number(target.id) === Number(actor.user.id)) return res.redirect(303, back);
        const status = await require('../chat/contacts').add(actor.user.id, target.id);
        res.redirect(303, status === 'friend' ? `${back}?added=1` : `${back}?asked=1`);
    });

    // Answered from Activity, the page comes back to Activity; anywhere else, to the messages.
    const contactsBack = (req) => (req.body && req.body.next === '/activity' ? '/activity' : '/messages');
    router.post('/messages/contacts/:userId/accept', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        await require('../chat/contacts').accept(actor.user.id, Number(req.params.userId));
        res.redirect(303, contactsBack(req));
    });

    router.post('/messages/contacts/:userId/remove', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        await require('../chat/contacts').remove(actor.user.id, Number(req.params.userId));
        res.redirect(303, contactsBack(req));
    });

    // ── Send in Chat (12-12, the owner: "need to interconnect the websites and services between chat, community, deals,
    // pics, video, etc everything better"): any site's Share sheet (openvibe-shared ov-share.js) opens
    // /share?url=…&title=…: the thing, a message ready with its title and link, and the person's conversations (or a new
    // one by @name) to send it to. Sent as the person through the DM API, then the conversation opens. ──
    const shareTarget = (q) => {
        let url = null;
        try { const u = new URL(String(q.url || '')); if (u.protocol === 'https:' || u.protocol === 'http:') url = u.href; } catch { url = null; }
        const title = String(q.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
        return { url, title };
    };
    router.get('/share', async (req, res) => {
        const { url, title } = shareTarget(req.query || {});
        const actor = await needUser(req, res); if (!actor) return;
        const kit = require('openvibe-shared/kit');
        const me = actor.user;
        const convs = url ? await dm.getConversations(me.id).catch(() => []) : [];
        const people = await participantsOf(convs.slice(0, 30)).catch(() => convs.slice(0, 30).map(() => []));
        const rows = convs.slice(0, 30).map((c, i) => {
            const others = people[i].filter((p) => p.id !== me.id);
            const name = c.name || others.map((p) => p.display_name || p.username).join(', ') || 'Just you';
            const one = others.length === 1 ? others[0] : null;
            return `<li class="ovk-row oc-share-to"><label><input type="radio" name="to" value="dm:${Number(c.id)}"${i === 0 ? ' checked' : ''}>${kit.mark({ name, src: one && one.avatar_url || '', size: 36 })}<span class="ovk-row-main"><span class="ovk-row-top"><strong>${esc(name)}</strong></span>${c.last_message ? `<span class="ovk-row-sub"><span>${esc(String(c.last_message).slice(0, 80))}</span></span>` : ''}</span></label></li>`;
        });
        let host = '';
        try { host = url ? new URL(url).hostname.replace(/^www\./, '') : ''; } catch { host = ''; }
        const ready = url ? `${title ? `${title}\n` : ''}${url}` : '';
        const body = url ? `<section class="oc-page oc-share">
${kit.head({ title: 'Send in Chat', sub: 'To a conversation, or someone new' })}
${req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : ''}
<a class="oc-share-thing" href="${esc(url)}" target="_blank" rel="noopener"><strong>${esc(title || host)}</strong><small>${esc(host)}</small></a>
<form class="oc-form oc-share-form" method="post" action="/share">
<input type="hidden" name="url" value="${esc(url)}"><input type="hidden" name="title" value="${esc(title)}">
<label>Message <textarea name="message" rows="3" maxlength="2000">${esc(ready)}</textarea></label>
<fieldset class="oc-share-who"><legend>Send to</legend>
${rows.length ? `<ul class="ovk-list">${rows.join('')}</ul>` : '<p class="oc-muted">No conversations yet: send it to someone by their name.</p>'}
<label class="oc-share-new"><input type="radio" name="to" value="new"${rows.length ? '' : ' checked'}> Someone new: <input name="username" placeholder="@username" autocomplete="off" pattern="@?[A-Za-z0-9_]{3,24}"></label>
</fieldset>
<p class="oc-share-go">${kit.button({ label: 'Send', icon: 'send' })}</p>
</form></section>` : kit.empty({ icon: 'chat', title: 'Nothing to send', text: 'Open a share link from a picture, a video or a post to send it here.', action: { href: '/messages', label: 'Your messages' } });
        return await page(req, res, 200, { actor, shell: true, kit: true, title: 'Send in Chat', path: '/share', active: 'messages', robots: 'noindex', body: shell.shell({
            rail: shell.rail({ home: true, dmUnread: await dm.getTotalUnread(me.id).catch(() => 0), servers: shell.railServers((await require('../rooms/servers').list(me).catch(() => ({ mine: [] }))).mine) }),
            main: body, mainLabel: 'Send in Chat', page: true, phoneRail: false }) });
    });
    router.post('/share', formLimit, sameSite, async (req, res, next) => {
        const actor = await needUser(req, res); if (!actor) return;
        const b = req.body || {};
        const message = String(b.message || '').trim().slice(0, 2000);
        const back = `/share?url=${encodeURIComponent(String(b.url || ''))}&title=${encodeURIComponent(String(b.title || ''))}`;
        if (!message) return res.redirect(303, back);
        req.headers.authorization = `Bearer ${req.cookies.ov_token}`;
        const to = String(b.to || '');
        const sendTo = (id) => apiBridge(dmApi, `/conversations/${id}/messages`, {
            body: () => ({ message }),
            ok: (r, s) => s.redirect(303, `/messages/${id}#oc-compose`),
            fail: (r, s, status, error) => s.redirect(303, `${back}&error=${encodeURIComponent(error)}`),
        })(req, res, next);
        const m = /^dm:(\d{1,12})$/.exec(to);
        if (m) {
            const id = Number(m[1]);
            const mine = await dm.getConversations(actor.user.id).catch(() => []);
            if (!mine.some((c) => Number(c.id) === id)) return res.redirect(303, back);
            return sendTo(id);
        }
        // Someone new: open (or find) the conversation through the DM API, as POST /messages/new does, so their
        // "who can start one" choice, bans, blocks, the account-age and the new-conversation limits all apply here
        // too; then send to the id it answered, and only to that.
        const name = String(b.username || '').trim().replace(/^@/, '');
        if (!/^[A-Za-z0-9_]{3,24}$/.test(name)) return res.redirect(303, `${back}&error=${encodeURIComponent('Type their @username')}`);
        const target = await require('../chat/references').one(name);
        if (!target) return res.redirect(303, `${back}&error=${encodeURIComponent(`Nobody called ${name} on OpenVibe`)}`);
        return apiBridge(dmApi, '/conversations', {
            body: () => ({ usernames: [name] }),
            ok: (r, s, p) => {
                const id = Number(p.conversation?.id);
                if (!Number.isSafeInteger(id) || id <= 0) return s.redirect(303, `${back}&error=${encodeURIComponent('That conversation could not open')}`);
                return sendTo(id);
            },
            fail: (r, s, status, error) => s.redirect(303, `${back}&error=${encodeURIComponent(error)}`),
        })(req, res, next);
    });

    router.post('/messages/new', formLimit, sameSite, async (req, res, next) => {
        const actor = await needUser(req, res); if (!actor) return;
        const name = String((req.body && req.body.username) || '').trim();
        const subject = req.body?.subject_id;
        const call = req.body?.intent === 'call';
        // The new external deep link only asks; a real same-origin confirmation is required before it can ring.
        if (call && (!siteOrigin || req.get('origin') !== siteOrigin)) return res.status(403).type('text').send('Confirm the call on Chat.');
        if ((call || subject !== undefined) && (!isSubject(subject) || name)) return res.redirect(303, '/messages?error=Recipient%20unavailable');
        if (call && !require('../config').calls.enabled) return res.redirect(303, '/messages?error=Calls%20are%20not%20available%20right%20now');
        req.headers.authorization = `Bearer ${req.cookies.ov_token}`;
        return apiBridge(dmApi, '/conversations', {
            body: () => subject ? { subject_ids: [subject] } : { usernames: [name] },
            ok: (r, s, p) => {
                const id = Number(p.conversation?.id || p.id);
                if (!id) return s.redirect(303, '/messages');
                if (call) return ringDm(r, s, next, actor, id, subject).catch(next);
                return s.redirect(303, `/messages/${id}`);
            },
            fail: (r, s, status, error) => s.redirect(303, `/messages?error=${encodeURIComponent(error)}`),
        })(req, res, next);
    });

    const callPromptCookie = (req) => {
        const embedded = require('./app-embed-pages').isEmbedded(req, config);
        return { path: '/messages', httpOnly: true, secure: embedded || siteOrigin?.startsWith('https:'),
            sameSite: embedded ? 'none' : 'lax', ...(embedded ? { partitioned: true } : {}) };
    };
    const unavailableRecipient = '/messages?error=Recipient%20unavailable';

    // Public Message/Call links only land here. GET, reload and login redirects never ring someone.
    router.get('/messages/new', async (req, res) => {
        const to = typeof req.query.to === 'string' ? req.query.to.trim().replace(/^@/, '') : '';
        const subject = req.query.subject;
        const call = req.query.call === '1';
        if (!/^[A-Za-z0-9_.-]{2,32}$/.test(to) || (subject !== undefined && !isSubject(subject))) return res.redirect(303, '/messages');
        const clean = `/messages/new?to=${encodeURIComponent(to)}${subject ? '&subject=' + encodeURIComponent(subject) : ''}`;
        const actor = await viewerOf(req);
        if (actor.kind !== 'user') {
            res.set('X-Robots-Tag', 'noindex');
            return res.redirect(303, `/auth/login?next=${encodeURIComponent(clean + (call && subject ? '&call=1' : ''))}`);
        }
        let label = to, field = `<input type="hidden" name="username" value="${esc(to)}">`;
        if (call && !subject) return res.redirect(303, clean);
        if (subject) {
            const me = actor.user;
            const refs = require('../chat/references');
            const person = (await refs.forNames([to], me.subject_id))?.[0];
            // The current handle must still belong to this exact subject, before selecting any action.
            if (!person || person.subject_id !== subject || person.subject_id === me.subject_id) {
                return res.redirect(303, unavailableRecipient);
            }
            label = person.username;
            field = `<input type="hidden" name="subject_id" value="${esc(person.subject_id)}">`;
            if (call) {
                const existing = await dm.findDirectConversation(me.id, person.id);
                if (await dm.isBlockedEither(me.id, person.id)) return res.redirect(303, unavailableRecipient);
                const dest = existing ? `/messages/${Number(existing.id)}` : clean;
                if (config.calls?.enabled) dmCallConfirm.remember(res, callPromptCookie(req), me.subject_id, subject, dest, person.username);
                return res.set('Cache-Control', 'private, no-store').redirect(303, dest);
            }
            if (dmCallConfirm.take(req, res, callPromptCookie(req), me.subject_id, subject, clean) && config.calls?.enabled) {
                const other = await ctx.getUserById(person.id);
                if (!other || other.subject_id !== subject || await dm.isBlockedEither(me.id, person.id)) return res.redirect(303, unavailableRecipient);
                const existing = await dm.findDirectConversation(me.id, person.id);
                if (existing) {
                    const dest = `/messages/${Number(existing.id)}`;
                    dmCallConfirm.remember(res, callPromptCookie(req), me.subject_id, subject, dest, person.username);
                    return res.set('Cache-Control', 'private, no-store').redirect(303, dest);
                }
                const name = other.display_name || person.username;
                // First contact is a private draft. Merely opening the link creates no inbox entry.
                return page(req, res, 200, {
                    actor, shell: true, title: name, path: '/messages/new', active: 'messages', robots: 'noindex, nofollow', footer: 'none',
                    scripts: ['dm-call-confirm.js'],
                    body: shell.shell({
                        phoneRail: false,
                        rail: shell.rail({ home: true }),
                        side: shell.sideHome({ you: { name: me.display_name || me.username, status: 'Online', avatarUrl: me.avatar_url || '' } }),
                        sideLabel: 'Home', mainLabel: name,
                        main: `${ui.head({ title: esc(name), back: { href: '/messages', label: 'All chats', list: true }, cls: 'oc-dm-head' })}
${dmCallConfirm.render(other, { dismiss: clean })}<ol class="oc-feed oc-room-feed" aria-label="Messages"><li class="oc-empty oc-muted">No messages yet.</li></ol>`,
                    }),
                });
            }
        }
        const title = `Message @${label}`;
        await page(req, res, 200, {
            actor, title, path: '/messages/new', robots: 'noindex, nofollow', footer: 'full',
            body: `<section class="oc-hero"><h1>${esc(title)}</h1><p>A private conversation, just the two of you.</p>
<form method="post" action="/messages/new">${field}<button class="oc-button" type="submit">Open the conversation</button></form></section>`,
        });
    });

    router.get('/messages/:id', async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const me = actor.user;
        const preferences = await prefsOf(actor);
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id) || !await dm.isParticipant(id, me.id)) return await page(req, res, 404, { actor, title: 'Not found', path: req.path, robots: 'noindex', body: '<h1>No such conversation</h1><p><a href="/messages">Back to your messages</a></p>' });
        const others = (await dm.getParticipants(id)).filter((p) => p.id !== me.id);
        await presence.attachTo(me.subject_id, others);
        const conv = await dm.getConversation(id);
        const title = (conv && conv.name) || others.map((p) => p.display_name || p.username).join(', ') || 'Conversation';
        // Covered (server/chat/dm-cover.js): no message is read for the page; the writer's name and "Show this conversation".
        const coverOn = (await cover.stateOf(me.id)).on;
        const covered = coverOn && await cover.coveredFor(me.id, id);
        const dmPage = covered ? { messages: [], more: false } : await dm.getMessagesPage(id, { limit: 50 });
        const msgs = dmPage.messages.slice().reverse();
        const savedView = await db.get('SELECT view FROM dm_view_preferences WHERE user_id = ? AND conversation_id = ?', [me.id, id]).catch(() => null);
        const viewKind = others.length <= 1 ? 'one_to_one' : 'group';
        const viewDefaults = await require('../chat/view-defaults').of(me.id);
        const view = savedView?.view || viewDefaults[viewKind] || (viewKind === 'one_to_one' ? 'bubbles' : 'room');
        try { await dm.markRead(id, me.id, msgs.map((m) => m.id)); } catch { /* best effort */ }
        try { await dm.noteConversationOpen(id); } catch { /* best effort */ }
        // Polish C1: no opens/seen line under the header (the counts stay in the stats API for participants).
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        // A 1:1 conversation: block or unblock the other person here; a block (either way) closes the composer.
        const other = conv && !conv.is_group && others.length === 1 ? others[0] : null;
        const iBlocked = other ? await dm.hasBlocked(me.id, other.id) : false;
        const closed = other ? await dm.isBlockedEither(me.id, other.id) : false;
        const otherName = other ? esc(other.display_name || other.username) : '';
        // A 1:1 header: their picture with their dot, and one muted line with their state. Offline is the
        // absence of a state: the line falls back to @username, never to "last seen". Groups keep the count.
        const otherPresence = other ? other.presence : null;
        const liveHref = otherPresence && (otherPresence.channel_url || otherPresence.url);
        // No @handle under a name that already says it (12-12, the owner's phone: FINDITFIXITLOOOOVER over @finditfixitloooover).
        const sameName = other && String(other.display_name || '').trim().toLowerCase() === String(other.username || '').trim().toLowerCase();
        const subLine = other ? (ui.presenceLine(otherPresence, { liveHref }) || (sameName ? '' : `@${esc(other.username || '')}`)) : `${others.length + 1} people`;
        const avatar = other ? ui.initials(other.display_name || other.username || '?', otherPresence, { large: true, id: 'oc-dm-avatar', avatarUrl: other.avatar_url }) : '';
        // 11-15 (the owner: DMs on the shared composer, "file support and images … all file types"): the box sends the
        // files it takes to Media as they are picked and puts their ids on the form, like a room's.
        let composer = shell.composer({ action: `/messages/${id}`, label: 'Reply', placeholder: 'Write a message', media: true });
        if (covered) composer = '';
        else if (iBlocked) composer = `${notice('error', `You blocked ${other.display_name || other.username}. Neither of you can message the other.`)}<form class="oc-inline" method="post" action="/messages/unblock/${Number(other.id)}"><input type="hidden" name="back" value="/messages/${id}"><button type="submit">Unblock ${otherName}</button></form>`;
        else if (closed) composer = notice('error', 'You cannot message this person.');
        // Blocking is in the conversation's "more" menu: one tap on an icon in the header should never block someone.
        // The network's own drop-down (kit.css .ovk-more/.ovk-pop, 12-12; the owner's phone: "all messed up"): it was
        // .oc-more, which is also the class of the "more streams" grid, so the menu took that grid's columns and muted text.
        const tools = !closed ? `<details class="ovk-more oc-conv-more"><summary class="oc-icon-btn" aria-label="More" title="More">${IC.more}</summary><div class="ovk-pop" role="menu"><button type="button" class="ovk-pop-item" role="menuitem" id="oc-view-toggle" aria-label="Show as ${view === 'bubbles' ? 'a chat room' : 'bubbles'}" data-view="${view}">${IC.view}<span>${view === 'bubbles' ? 'Show as a chat room' : 'Show as bubbles'}</span></button>${other && !iBlocked ? `<form method="post" action="/messages/${id}/block"><button type="submit" class="ovk-pop-item ovk-pop-item--danger" role="menuitem">${IC.ban}<span>Block ${otherName}</span></button></form>` : ''}</div></details>` : '';
        // A 1:1 conversation nobody blocked can become a call (POST /messages/:id/call rings the other person).
        const canCall = other && !closed && config.calls?.enabled;
        const selected = other && dmCallConfirm.take(req, res, callPromptCookie(req), me.subject_id, other.subject_id, `/messages/${id}`);
        // A rename between the preselection and its redirect still can't present the wrong recipient.
        const named = selected && canCall && (await require('../chat/references').forNames([selected], me.subject_id))?.[0];
        const callPrompt = named && named.subject_id === other.subject_id
            ? dmCallConfirm.render(other, { conversationId: id, dismiss: `/messages/${id}` }) : '';
        // Shown while covering: one press covers it again.
        const coverAgain = coverOn && !covered ? `<form class="oc-inline" method="post" action="/messages/${id}/cover"><button type="submit" class="oc-icon-btn" aria-label="Cover this conversation" title="Cover this conversation">${IC.eyeOff}</button></form>` : '';
        const coveredBlock = `<li class="oc-covered" id="oc-covered"><strong>${other ? `<span${nameAttr({ subject: other.subject_id }, other.username)}>${otherName}</span>` : esc(title)}</strong><form method="post" action="/messages/${id}/show"><button type="submit" class="oc-button oc-button--quiet">${IC.eye}<span>Show this conversation</span></button></form></li>`;
        const callForm = canCall && !callPrompt
            ? `<form class="oc-inline oc-dm-call" method="post" action="/messages/${id}/call"><button type="submit" class="oc-icon-btn" aria-label="Call ${otherName}" title="Call ${otherName}">${IC.phone}<span class="oc-call-label">Call</span></button></form>` : '';
        // The DMs down the side, so the conversation can be swapped without going back (the app shell).
        const convs = await dm.getConversations(me.id);
        const parts = await participantsOf(convs);
        await presence.attachTo(me.subject_id, parts.flat());
        const dms = convs.map((c, i) => {
            const others = parts[i].filter((p) => p.id !== me.id);
            const name = c.name || others.map((p) => p.display_name || p.username).join(', ') || 'Just you';
            return {
                id: c.id, title: name, preview: coverPreview(c), covered: !!c.covered,
                unread: Number(c.unread_count) || 0, presence: others.length === 1 ? others[0].presence : null,
                avatarUrl: others.length === 1 ? others[0].avatar_url : '', current: Number(c.id) === Number(id), who: others.length === 1 ? others[0] : null,
            };
        });
        const contacts = await require('../chat/contacts').of(me.id);
        const mineServers = (await require('../rooms/servers').list(me)).mine;
        const dmUnread = dms.reduce((n, d) => n + (d.current ? 0 : d.unread), 0);
        await page(req, res, 200, {
            actor, shell: true, title, path: `/messages/${id}`, active: 'messages', robots: 'noindex, nofollow', script: true, footer: 'none',
            scripts: callPrompt ? ['dm-call-confirm.js'] : [],
            // A DM never gets a view ref and never writes a room audience row (views plan step 5, Task 20): a DM is
            // private to its two people, so no DM id is ever put in Media or in room_audience_opens.
            page: { view: 'dm', conversation: id, covered, messageView: view, latest: msgs.length ? msgs[msgs.length - 1].id : 0, historyMore: dmPage.more, me: me.id, other: other ? { id: other.id, username: other.username || '' } : null },
            body: shell.shell({
                rail: shell.rail({ home: true, dmUnread, servers: shell.railServers(mineServers) }),
                side: shell.sideHome({ dms, friends: contacts.friends, requests: contacts.requests, you: { name: me.display_name || me.username, status: 'Online', avatarUrl: me.avatar_url || '' } }),
                sideLabel: 'Home',
                main: `${ui.head({ title: other ? `<span${nameAttr({ subject: other.subject_id }, other.username)}>${esc(other.display_name || other.username)}</span>` : esc(title), sub: `<span id="oc-dm-status">${subLine}</span>`, avatar, back: { href: '/messages', label: 'All chats', list: true }, actions: [coverAgain, callForm, tools].filter(Boolean), cls: 'oc-dm-head' })}${callPrompt}${error}
<ol class="oc-feed oc-room-feed${view === 'bubbles' ? ' oc-bubbles' : ''}" id="oc-feed" aria-live="polite" aria-label="Messages"><li id="oc-history-state" class="oc-muted" hidden aria-live="polite"></li>${covered ? coveredBlock : msgs.map((m) => dmMessage(m, me, view)).join('\n') || '<li class="oc-empty oc-muted">No messages yet.</li>'}</ol>
${composer}`,
                mainLabel: title,
            }),
        });
    });

    // Ring the other person of a 1:1 conversation through the call-user route (its limits, block check and ring
    // lifecycle), then wait for them on the call's page.
    async function ringDm(req, res, next, actor, id, expectedSubject) {
        const me = actor.user;
        if (!Number.isInteger(id) || !await dm.isParticipant(id, me.id)) return res.redirect(303, '/messages');
        const back = (error) => res.redirect(303, `/messages/${id}?error=${encodeURIComponent(error)}`);
        if (!require('../config').calls.enabled) return back('Calls are not available right now.');
        const conv = await dm.getConversation(id);
        const others = (await dm.getParticipants(id)).filter((p) => p.id !== me.id);
        if (!conv || conv.is_group || others.length !== 1) return back('Only a one-to-one conversation has someone to call.');
        const other = others[0];
        if (expectedSubject && other.subject_id !== expectedSubject) return back('Recipient unavailable');
        req.headers.authorization = `Bearer ${req.cookies.ov_token}`;
        return apiBridge(require('../calls/routes'), '/voice-channels/call-user', {
            body: () => ({ user_id: other.id, ...(expectedSubject ? { subject_id: expectedSubject } : {}) }),
            ok: (r, s, d) => (d.channel && d.channel.id ? s.redirect(303, `/call/${encodeURIComponent(d.channel.id)}?to=${Number(other.id)}&from=${id}`) : back('The call could not start.')),
            fail: (r, s, status, error) => back(error),
        })(req, res, next);
    }
    router.post('/messages/:id/call', formLimit, sameSite, async (req, res, next) => {
        const actor = await needUser(req, res); if (!actor) return;
        const confirmation = req.body?.confirm_subject;
        if (confirmation !== undefined && (!isSubject(confirmation) || !siteOrigin || req.get('origin') !== siteOrigin)) {
            return res.status(403).type('text').send('Confirm the call on Chat.');
        }
        return ringDm(req, res, next, actor, parseInt(req.params.id, 10), confirmation);
    });

    router.get('/call/:channel', async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const me = actor.user;
        const callServer = require('../calls/call-server');
        const ch = require('../config').calls.enabled ? await callServer.getChannel(String(req.params.channel).slice(0, 80), me) : null;
        const ended = '<h1>This call has ended</h1><p><a href="/messages">Back to your messages</a></p>';
        // Only a person's own call channel is a call page; a room's or a stream's call lives on its own page.
        if (!ch || ch.roomSlug || ch.streamId || ch.permanent) return await page(req, res, 404, { actor, title: 'No such call', path: req.path, robots: 'noindex', body: ended });
        const nameOf = (u) => (u ? u.display_name || u.username : 'Someone');
        const toId = parseInt(req.query.to, 10);
        const ringing = ch.createdBy === me.id && toId > 0 && callServer.hasInvite(ch.id, toId) ? await ctx.getUserById(toId) : null;
        const host = ch.createdBy !== me.id ? await ctx.getUserById(ch.createdBy) : null;
        const title = ringing ? `Calling ${nameOf(ringing)}` : host ? `Call with ${nameOf(host)}` : ch.name;
        const from = parseInt(req.query.from, 10);
        const backLink = Number.isInteger(from) && await dm.isParticipant(from, me.id) ? `/messages/${from}` : '/messages';
        const people = ch.participants.length
            ? ch.participants.map((p) => `<li>${esc(p.displayName || p.username || 'Anon')}</li>`).join('')
            : '<li class="oc-muted">Nobody is in the call yet.</li>';
        await page(req, res, 200, {
            actor, title, path: `/call/${ch.id}`, active: 'messages', robots: 'noindex, nofollow', callScript: true,
            page: { view: 'call', me: me.id, call: { channel: ch.id, join: true, talk: true, ring: ringing ? { id: Number(ringing.id), name: nameOf(ringing) } : null } },
            body: `<p><a href="${backLink}">${ICONS.back} Back to the conversation</a></p>
<section class="oc-call oc-call-page" aria-labelledby="oc-call-h" id="oc-call">
<h1 id="oc-call-h">${esc(title)} <span class="oc-muted oc-call-count" id="oc-call-count">${ch.participantCount ? `· ${ch.participantCount} in` : ''}</span></h1>
<p class="oc-muted" id="oc-call-how">Through OpenVibe's relay: your microphone, and your camera if you turn it on, go only to the people in the call, and nobody sees your address.</p>
<ul class="oc-call-people" id="oc-call-people">${people}</ul>
<p class="oc-call-controls"><button type="button" id="oc-call-join" hidden>Turn on microphone</button> <button type="button" id="oc-call-mute" hidden aria-pressed="false">Mute</button> <button type="button" id="oc-call-leave" hidden>Leave the call</button></p>
<p class="oc-muted oc-call-join-note">Join the voice call with the people listed above. Nothing is asked until you press it.</p>
<p class="oc-muted oc-call-status" id="oc-call-status" role="status" aria-live="polite"></p>
<noscript><p class="oc-muted">A call needs JavaScript.</p></noscript>
</section>`,
        });
    });

    // "Show this conversation" while covered, and cover it again (server/chat/dm-cover.js): until the cover ends.
    for (const [action, on] of [['show', true], ['cover', false]]) router.post(`/messages/:id/${action}`, formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id) || !await dm.isParticipant(id, actor.user.id)) return res.redirect(303, '/messages');
        cover.setShown(actor.user.id, id, on);
        res.redirect(303, `/messages/${id}`);
    });
    router.post('/messages/:id/block', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const me = actor.user;
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id) || !await dm.isParticipant(id, me.id)) return res.redirect(303, '/messages');
        const conv = await dm.getConversation(id);
        const others = (await dm.getParticipants(id)).filter((p) => p.id !== me.id);
        if (!conv || conv.is_group || others.length !== 1) return res.redirect(303, `/messages/${id}?error=${encodeURIComponent('Only a one-to-one conversation has someone to block')}`);
        await dm.blockUser(me.id, others[0].id);
        res.redirect(303, `/messages/${id}`);
    });

    router.post('/messages/:id', formLimit, sameSite, async (req, res, next) => {
        if (!(await needUser(req, res))) return;
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id)) return res.redirect(303, '/messages');
        req.headers.authorization = `Bearer ${req.cookies.ov_token}`;
        return apiBridge(dmApi, `/conversations/${id}/messages`, {
            body: (r) => ({ message: String((r.body && r.body.message) || '').slice(0, 2000), attachments: require('../rooms/attachments').namedAttachments(r.body && r.body.attachments) }),
            ok: (r, s) => s.redirect(303, `/messages/${id}#oc-compose`),
            fail: (r, s, status, error) => s.redirect(303, `/messages/${id}?error=${encodeURIComponent(error)}#oc-compose`),
        })(req, res, next);
    });

    // ── Settings: the chat.* user modules (server/prefs/stores.js), the same records Live's chat reads ──
    // Speech reads lines from OpenVibe and from each platform the log has a line of (server/chat/platforms.js seen), and keeps
    // offering one turned off, so it can be turned on again. The form says which it showed: one it did not stays as it was.
    // Only the sources the record can keep are offered: chat.tts_defaults names each one (openvibe-contracts), and a save
    // with any other is refused whole, so a platform's box comes once the contract has it.
    const TTS_KEEPS = new Set(Object.keys(require('openvibe-contracts').modules.get('chat.tts_defaults').schema.properties.sources.properties));
    const ttsSource = (k) => TTS_KEEPS.has(k) && (k === 'native' || platforms.canon(k, { unknown: true }) === k);
    const ttsSources = (seen, src = {}) => ['native', ...new Set([...seen, ...Object.keys(src).filter((k) => src[k] === false)])].filter(ttsSource);
    // A page opened before the one list names nothing it showed: it showed these.
    const TTS_SOURCES_BEFORE = ['native', 'kick', 'youtube', 'twitch'];
    const ttsLabel = (k) => (k === 'native' ? 'OpenVibe chat' : platforms.nameOf(k));
    router.get('/settings', async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const sid = actor.user.subject_id;
        // Each Network store as it really is, or null when it could not be read: that part of the page says it is
        // unavailable and has no fields, and the save leaves it alone (only the stores named in `stores` are written).
        const [p, tts, dmSet, pres, viewDefaults] = await Promise.all([prefStores.loadedOf(prefStores.preferences, sid), prefStores.loadedOf(prefStores.tts, sid), prefStores.loadedOf(prefStores.dm, sid), prefStores.loadedOf(prefStores.presence, sid), require('../chat/view-defaults').of(actor.user.id)]);
        const shownStores = Object.entries({ preferences: p, dm: dmSet, presence: pres, tts }).filter(([, v]) => v).map(([k]) => k).join(' ');
        const unavailableRow = (label) => `<div class="oc-set-row"><span class="oc-set-text">${label}<small>We could not load these right now, so they stay as they were. Try again in a minute.</small></span><span class="oc-set-actions"><span class="oc-pill" aria-disabled="true">Unavailable</span></span></div>`;
        const dmPreviews = await require('../chat/dm-preview-settings').enabledFor(actor.user.id);
        const coverMode = await coverModeOf(actor.user.id);
        const covers = [['live', 'While I am live'], ['always', 'Always'], ['never', 'Never']].map(([v, label]) => `<label class="oc-seg-opt"><input type="radio" name="dm_cover" value="${v}"${v === coverMode ? ' checked' : ''}><span>${label}</span></label>`).join('');
        // Archive visibility state, isolated: a lookup failure (or a subjectless account,
        // which has no opt-out identity) shows the control as unavailable — never as on,
        // and never takes the rest of Settings down with it.
        let archiveOptedOut = false, archiveUnavailable = !sid, archiveLookupFailed = false;
        if (sid) {
            try { archiveOptedOut = !!(await db.get('SELECT 1 AS x FROM archive_opt_outs WHERE subject_id = ?', [sid])); }
            catch (err) { console.warn('[Settings] archive preference lookup failed:', err.message); archiveUnavailable = true; archiveLookupFailed = true; }
        }
        // Your AI notes: public, private or off. A failed lookup shows the choice as unavailable, never as one of the three.
        let notesChoice = null;
        try { notesChoice = await require('../ai/person-memory').visibility(actor.user.id); }
        catch (err) { console.warn('[Settings] AI notes lookup failed:', err.message); }
        const src = (tts && tts.sources) || {};
        const shownSources = ttsSources(await platforms.seen(require('../db/database')), src);
        // A settings row: what it does on the left (with one muted line when it needs saying), the switch on the right.
        const box = (name, label, on, hint = '') => `<label class="oc-set-row"><span class="oc-set-text">${label}${hint ? `<small>${hint}</small>` : ''}</span><input type="checkbox" class="oc-switch" name="${name}" value="1"${on ? ' checked' : ''}></label>`;
        const volume = (name, label, v) => { const val = Number.isInteger(v) ? v : 80; return `<label class="oc-set-row oc-set-range"><span class="oc-set-text">${label}</span><input type="range" name="${name}" min="0" max="100" step="5" value="${val}" aria-valuetext="${val} percent"></label>`; };
        const size = !p || p.font_scale == null ? 'default' : p.font_scale < 0.95 ? 'small' : p.font_scale > 1.05 ? 'large' : 'default';
        const sizes = ['small', 'default', 'large'].map((v) => `<label class="oc-seg-opt"><input type="radio" name="font_size" value="${v}"${v === size ? ' checked' : ''}><span>${v[0].toUpperCase()}${v.slice(1)}</span></label>`).join('');
        const saved = req.query.saved === 'partial' ? notice('ok', 'Saved. The parts marked unavailable were left as they were.')
            : req.query.saved ? notice('ok', 'Saved. These settings follow you to Live chat and every device.') : '';
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        const mineServers = (await require('../rooms/servers').list(actor.user)).mine;
        const dmUnread = await dm.getTotalUnread(actor.user.id);
        const sections = [
            { href: '#oc-set-look', label: 'Messages look' },
            { href: '#oc-set-dm', label: 'Direct messages' },
            { href: '#oc-set-agents', label: 'AI agents' },
            { href: '#oc-set-sound', label: 'Speech and sounds' },
            { href: '#oc-set-data', label: 'Your data' },
        ];
        if (require('../rooms/ai-members').enabled()) sections.push({ href: '#oc-ai-key', label: 'Your AI key' });
        const adminRows = require('./admin-rows'), adminSection = adminRows.settingsHtml(actor.user);   // '' for anybody but an admin
        if (adminSection) sections.splice(sections.findIndex((x) => x.href === '#oc-set-data'), 0, { href: `#${adminRows.ANCHOR}`, label: 'Admin' });   // where it stands on the page
        await page(req, res, 200, {
            actor, title: 'Chat settings', path: '/settings', active: 'settings', robots: 'noindex, nofollow', shell: true, footer: 'none',
            body: shell.shell({
                rail: shell.rail({ dmUnread, servers: shell.railServers(mineServers) }),
                side: shell.sideSettings({ items: sections, you: { name: actor.user.display_name || actor.user.username, status: 'Online', avatarUrl: actor.user.avatar_url || '' } }),
                sideLabel: 'Settings',
                main: `${ui.head({ title: 'Settings', sub: 'Saved to your account: here, in Live chat and on every device' })}${saved}${error}
<form class="oc-settings" method="post" action="/settings">
<input type="hidden" name="stores" value="${shownStores}">
<section class="oc-set" aria-labelledby="oc-set-look"><h2 id="oc-set-look">Messages look</h2>
${p ? `${box('timestamps', 'Times next to messages', p.timestamps === true)}
${box('compact', 'Compact messages', p.compact === true)}
${box('show_badges', 'Staff and moderator badges', p.show_badges !== false)}
${box('hide_emotes', 'Hide emotes', p.hide_emotes === true)}
<div class="oc-set-row"><span class="oc-set-text" id="oc-size-l">Text size</span><span class="oc-seg" role="radiogroup" aria-labelledby="oc-size-l">${sizes}</span></div>` : unavailableRow('Times, compact messages, badges, emotes and text size')}
<h3>Conversation view</h3>
${[['one_to_one','One-to-one chats','bubbles'],['ai','Chats with Vibe','bubbles'],['group','Group conversations','room'],['channel','Channels and stream chat','room']].map(([key,label,fallback]) => `<label class="oc-set-row"><span class="oc-set-text">${label}</span><select name="view_${key}"><option value="bubbles"${((viewDefaults && viewDefaults[key]) || fallback) === 'bubbles' ? ' selected' : ''}>Bubbles</option><option value="room"${((viewDefaults && viewDefaults[key]) || fallback) === 'room' ? ' selected' : ''}>Chat room</option></select></label>`).join('')}
</section>
<section class="oc-set" aria-labelledby="oc-set-dm"><h2 id="oc-set-dm">Direct messages</h2>
${dmSet ? `<label class="oc-set-row"><span class="oc-set-text">Who can start one with you</span><select name="new_conversations"><option value="everyone"${dmSet.new_conversations !== 'nobody' ? ' selected' : ''}>Everyone</option><option value="nobody"${dmSet.new_conversations === 'nobody' ? ' selected' : ''}>Nobody</option></select></label>
${box('group_invites', 'People can add me to groups', dmSet.group_invites !== false)}
${box('previews', 'Message text in notifications', dmSet.previews !== false)}` : unavailableRow('Who can start one with you, group invites and message text in notifications')}
<div class="oc-set-row"><span class="oc-set-text" id="oc-cover-l">Hide what messages say<small id="oc-cover-d">On a stream nobody reads along.</small></span><span class="oc-seg" role="radiogroup" aria-labelledby="oc-cover-l" aria-describedby="oc-cover-d">${covers}</span></div>
${box('dm_link_previews', 'Link previews in direct messages', dmPreviews, 'Only when everyone in the conversation has them on')}
${pres ? box('show_in_user_list', 'My name in chat user lists', pres.show_in_user_list !== false, 'Off: you are counted, not named') : unavailableRow('My name in chat user lists')}
</section>
<section class="oc-set" aria-labelledby="oc-set-agents"><h2 id="oc-set-agents">AI agents</h2>
${p ? `${box('agents_skip_me', "Agents don't read my messages", p.agents_read_messages === false, 'On: co-pilot rooms leave you out of what the agent reads')}
<input type="hidden" name="agents_form" value="2">` : unavailableRow("Agents don't read my messages")}
</section>
<section class="oc-set" aria-labelledby="oc-set-sound"><h2 id="oc-set-sound">Speech and sounds</h2>
${tts ? `${box('tts_send', 'Read my messages aloud', tts.send !== false, 'Where the streamer has text-to-speech on')}
${box('tts_send_while_live', 'Also while I broadcast', tts.send_while_live !== false)}
${volume('tts_volume', 'Speech volume', tts.volume)}
${box('tts_sounds', 'Chat sounds', tts.sounds !== false)}
${volume('tts_sound_volume', 'Sound volume', tts.sound_volume)}
<div class="oc-set-row oc-set-chips"><span class="oc-set-text">Read messages from</span><span class="oc-chips"><input type="hidden" name="tts_src_shown" value="${esc(shownSources.join(' '))}">${shownSources.map((k) => `<label class="oc-chip"><input type="checkbox" name="tts_src_${k}" value="1"${src[k] !== false ? ' checked' : ''}><span>${esc(ttsLabel(k))}</span></label>`).join('')}</span></div>` : unavailableRow('Speech and sounds')}
</section>
<p class="oc-set-save"><button type="submit">Save settings</button></p>
</form>
${adminSection}
<section class="oc-set" aria-labelledby="oc-set-data"><h2 id="oc-set-data">Your data</h2>
<div class="oc-set-row"><span class="oc-set-text">Every message you sent that is still visible<small>In Live chat and here</small></span><span class="oc-set-actions"><a class="oc-pill" href="/api/chat/me/export" download>${IC.download}<span>JSON</span></a><a class="oc-pill" href="/api/chat/me/export?format=csv" download>${IC.download}<span>CSV</span></a></span></div>
${archiveUnavailable
    ? `<div class="oc-set-row"><span class="oc-set-text">Show my public chat messages in the public archive<small>Unavailable for this account right now. ${archiveLookupFailed ? 'We could not check your current archive setting — that does not change whether your messages are archived.' : 'Your messages are not in the public archive meanwhile.'}</small></span><span class="oc-set-actions"><span class="oc-pill" aria-disabled="true">Unavailable</span></span></div>`
    : `<form method="post" action="/settings/archive-visibility">
${box('archive_visible', 'Show my public chat messages in the public archive', !archiveOptedOut, 'Anyone can read and search these public messages, and search engines index them. Off hides every message of yours from the archive at once. Direct messages are never archived.')}
<p class="oc-set-save"><button type="submit">Save archive setting</button></p>
</form>`}
${notesChoice
    ? `<form method="post" action="/settings/ai-notes" id="oc-ai-notes"><fieldset class="oc-set-group"><legend class="oc-set-legend"><span class="oc-set-text">Your AI notes<small>What the AI writes about how you chat: the summary on your name card and channel timeline, which search and the AI read too.</small></span></legend>
${[['public', 'Public', 'Anyone can read them. The default.'], ['private', 'Private: only I see them', 'Still made, shown only to you. Gone from public places within a minute.'], ['off', 'Off', 'Deletes them and makes no more.']]
    .map(([v, label, hint]) => `<label class="oc-set-row"><span class="oc-set-text">${label}<small>${hint}</small></span><input type="radio" name="ai_notes" value="${v}"${v === notesChoice ? ' checked' : ''}></label>`).join('')}
</fieldset><p class="oc-set-save"><button type="submit">Save AI notes setting</button></p></form>`
    : '<div class="oc-set-row"><span class="oc-set-text">Your AI notes<small>We could not check this setting right now. Try again in a minute.</small></span><span class="oc-set-actions"><span class="oc-pill" aria-disabled="true">Unavailable</span></span></div>'}
</section>
${await aiKeySection(actor, req.query || {})}`,
                mainLabel: 'Settings',
                page: true,
            }),
        });
    });

    // ── Your own AI key (server/ai/credentials.js): AI members you set up can think with your provider and model ──
    const credentials = require('../ai/credentials');
    async function aiKeySection(actor, q = {}) {
        if (!require('../rooms/ai-members').enabled()) return '';
        let key = null, unreachable = false;
        try { key = await credentials.get(actor.user.subject_id); } catch { unreachable = true; }
        const opt = (v, label, cur) => `<option value="${v}"${v === cur ? ' selected' : ''}>${label}</option>`;
        const spent = key ? `$${key.spent_usd_today.toFixed(2)} of ${key.budget_usd_per_day ? `$${key.budget_usd_per_day.toFixed(2)}` : 'no cap'} used today` : '';
        // From openvibe.link/machines, "Use these models in OpenVibe.Chat": a model on your own computer, filled in.
        const offered = q.own === 'link' && /^(dev_[0-9A-HJKMNP-TV-Z]{26}|any)$/.test(String(q.machine || '')) ? { machine: String(q.machine), model: /^[A-Za-z0-9._:/-]{1,120}$/.test(String(q.model || '')) ? String(q.model) : '' } : null;
        const provider = offered ? 'link' : key ? key.provider : 'openai';
        const machineValue = offered ? offered.machine : (key && key.machine) || '';
        const modelValue = offered && offered.model ? offered.model : (key && key.model) || '';
        const keyLine = key && key.provider === 'link' ? `${key.machine === 'any' ? 'on whichever of your computers is on, the fastest first' : `on your computer <code>${esc(key.machine || '')}</code>`} · nothing spent` : key ? `key ending ${esc(key.key_hint || '····')} · ${esc(spent)}` : '';
        const vibeOwn = key ? (await require('../rooms/vibe').engineOf(actor.user)).own : false;
        const vibeBox = require('../rooms/vibe').enabled() ? `<label class="oc-check"><input type="checkbox" name="vibe" value="1"${vibeOwn || offered ? ' checked' : ''}> Vibe thinks with it too (in all your chats with Vibe; its answers then have no daily limit)</label>` : '';
        const open = offered || q.saved || q.error ? ' open' : '';
        return `<details class="oc-card oc-fold oc-aikey" id="oc-ai-key"${open}><summary><span>Your AI key${key ? ` <span class="oc-muted">· ${esc(credentials.label(key))}</span>` : ''}</span>${IC.chevron}</summary>
<p class="oc-muted">AI members you add to a room, your Vibe among them, can think with your own provider and model instead of OpenVibe's: OpenAI, Anthropic, any OpenAI-compatible endpoint (OpenRouter, Groq, Together, your own server), or <strong>a model on your own computer</strong> (Ollama, LM Studio or llama.cpp through the OpenVibe Link, free, with no port opened: turn on "Let my AI use this computer's models" for it on <a href="https://openvibe.link/machines">openvibe.link/machines</a>). A key is kept encrypted in OpenVibe.AI and never shown again; the room's messages go to your provider or your computer when one of those members answers, and a key's replies count against your daily budget, not the room's limit.</p>
${offered ? notice('ok', `Save to let your AI members think with ${offered.model || 'a model'} on ${offered.machine === 'any' ? 'whichever of your computers is on' : 'your own computer'}.`) : ''}
${unreachable ? notice('error', 'OpenVibe.AI did not answer, so your key cannot be shown or changed right now.') : `${key ? `<p><strong>${esc(credentials.label(key))}</strong> <span class="oc-muted">· ${keyLine}${vibeOwn ? ' · Vibe thinks with it' : ''}</span></p>` : '<p class="oc-muted">No key yet.</p>'}
<form class="oc-form oc-ai-form" method="post" action="/settings/ai-key">
<label>Provider <select name="provider">${opt('openai', 'OpenAI or OpenAI-compatible', provider)}${opt('anthropic', 'Anthropic', provider)}${opt('link', 'A model on my own computer', provider)}</select></label>
<div class="oc-if-node" data-ov-machines data-needs="models" data-name="machine" data-value="${esc(machineValue === 'any' ? '' : machineValue)}"></div>
<label class="oc-check oc-if-node"><input type="checkbox" name="machine_any" value="1"${machineValue === 'any' ? ' checked' : ''}> Any of my computers that is on with this model (the fastest first, the next when one is busy)</label>
<label class="oc-if-openai">Endpoint <input name="base_url" type="url" maxlength="300" inputmode="url" placeholder="https://openrouter.ai/api/v1 (leave empty for OpenAI itself)" value="${esc((key && key.base_url) || '')}"></label>
<label>Model <input name="model" required maxlength="120" placeholder="gpt-4o-mini, or llama3.1:8b on your computer" value="${esc(modelValue)}" autocomplete="off" spellcheck="false"></label>
<label class="oc-not-node">API key <input name="api_key" type="password" maxlength="400" autocomplete="off" spellcheck="false" placeholder="${key ? 'Leave empty to keep the current key' : 'sk-… (none for your own computer)'}"></label>
<label class="oc-not-node">Daily budget, US dollars <input name="budget_usd_per_day" type="number" min="0" max="1000" step="0.5" value="${key && key.budget_usd_per_day != null ? key.budget_usd_per_day : 1}"> <span class="oc-muted">0 means no cap</span></label>
${vibeBox}
<p><button type="submit">${key ? 'Save' : 'Add key'}</button></p>
</form>
${key ? `<form class="oc-inline oc-danger-row" method="post" action="/settings/ai-key/delete"><button type="submit" class="oc-pill oc-pill-danger">${IC.trash}<span>Remove my key</span></button> <span class="oc-muted">AI members that use it go back to OpenVibe's model</span></form>` : ''}`}</details>`;
    }
    router.post('/settings/ai-key', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const b = req.body || {};
        try {
            const key = await credentials.put(actor.user.subject_id, { provider: b.provider, base_url: b.provider === 'openai' ? b.base_url : undefined, api_key: b.api_key, model: b.model, budget_usd_per_day: b.budget_usd_per_day, machine: b.machine_any === '1' ? 'any' : b.machine });
            await require('../rooms/ai-members').relabelKey(actor.user.subject_id, key, actor.user);
            const vibe = require('../rooms/vibe');
            if (vibe.enabled()) await vibe.setEngine(actor.user, b.vibe === '1');
            return res.redirect(303, '/settings?saved=1#oc-ai-key');
        } catch (err) { return res.redirect(303, `/settings?error=${encodeURIComponent(err.message || 'Could not save your key right now')}#oc-ai-key`); }
    });
    router.post('/settings/ai-key/delete', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        try {
            await credentials.remove(actor.user.subject_id);
            await require('../rooms/ai-members').dropKey(actor.user.subject_id);
            return res.redirect(303, '/settings?saved=1#oc-ai-key');
        } catch (err) { return res.redirect(303, `/settings?error=${encodeURIComponent(err.message || 'Could not remove your key right now')}#oc-ai-key`); }
    });

    // Public archive visibility (plan-public-chat-1218 piece 5): one row in archive_opt_outs
    // hides every archived message of this subject, in pages, search, API and sitemap alike.
    router.post('/settings/archive-visibility', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const sid = actor.user.subject_id;
        if (!sid) return res.redirect(303, `/settings?error=${encodeURIComponent('This setting needs your Network subject id, which this account does not have')}#oc-set-data`);
        try {
            if ((req.body || {}).archive_visible === '1') await db.run('DELETE FROM archive_opt_outs WHERE subject_id = ?', [sid]);
            else await db.run('INSERT INTO archive_opt_outs (subject_id) VALUES (?) ON CONFLICT (subject_id) DO NOTHING', [sid]);
            return res.redirect(303, '/settings?saved=1#oc-set-data');
        } catch (err) { return res.redirect(303, `/settings?error=${encodeURIComponent(err.message || 'Could not save that setting right now')}#oc-set-data`); }
    });

    // Your AI notes (server/ai/person-memory.js): public, private (only you) or off (deleted, none made).
    router.post('/settings/ai-notes', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const choice = String((req.body || {}).ai_notes || '');
        if (!['public', 'private', 'off'].includes(choice)) return res.redirect(303, `/settings?error=${encodeURIComponent('Pick public, private or off')}#oc-ai-notes`);
        try {
            await require('../ai/person-memory').setVisibility(actor.user.id, choice);
            return res.redirect(303, '/settings?saved=1#oc-ai-notes');
        } catch (err) { return res.redirect(303, `/settings?error=${encodeURIComponent('Could not save that setting right now')}#oc-ai-notes`); }
    });

    router.post('/settings', formLimit, sameSite, async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const b = req.body || {};
        // Only the stores the page showed are written: one Network could not read is not on the page, and its
        // missing fields must not count as "off". A page from before this field names none, so it saves nothing.
        if (typeof b.stores !== 'string') return res.redirect(303, `/settings?error=${encodeURIComponent('This page was out of date, so nothing was saved. Check your settings and save again.')}`);
        const shown = new Set(b.stores.split(/\s+/).filter(Boolean));
        const patch = {
            timestamps: b.timestamps === '1' ? true : null,
            compact: b.compact === '1' ? true : null,
            show_badges: b.show_badges === '1' ? null : false,
            hide_emotes: b.hide_emotes === '1' ? true : null,
            // The switch says "Agents don't read my messages": on is false. It was the other way round from 2026-11-06 to 2026-12-06 (on by
            // default, and turning it off was what kept agents out). Only the corrected form (agents_form 2) changes it: an unticked box sends nothing,
            // so a page opened before the fix would otherwise let agents read someone who had kept them out.
            ...(b.agents_form === '2' ? { agents_read_messages: b.agents_skip_me === '1' ? false : null } : {}),
            font_scale: Object.prototype.hasOwnProperty.call(FONT_SCALES, b.font_size) ? FONT_SCALES[b.font_size] : null,
        };
        const on = (k) => b[k] === '1';
        const pct = (k) => { const n = Math.round(Number(b[k])); return Number.isFinite(n) && n >= 0 && n <= 100 && n !== 80 ? n : null; };
        const shownSrc = typeof b.tts_src_shown === 'string' ? [...new Set(b.tts_src_shown.split(' '))].filter(ttsSource) : TTS_SOURCES_BEFORE;
        const sources = Object.fromEntries(shownSrc.filter((k) => !on(`tts_src_${k}`)).map((k) => [k, false]));
        const sid = actor.user.subject_id;
        try {
            await require('../chat/dm-preview-settings').setEnabled(actor.user.id, on('dm_link_previews'));
            // A form without the choice (a page opened before it existed) leaves it as it was.
            if (typeof b.dm_cover === 'string') await setCoverMode(actor.user.id, b.dm_cover);
            if (shown.has('preferences')) await prefs.update(sid, patch);
            // The view defaults are Chat's own (server/chat/view-defaults.js): the Network module has no field for
            // them yet, and a refused patch would lose the whole save.
            await require('../chat/view-defaults').save(actor.user.id, {
                one_to_one: b.view_one_to_one === 'room' ? 'room' : 'bubbles',
                ai: b.view_ai === 'room' ? 'room' : 'bubbles',
                group: b.view_group === 'bubbles' ? 'bubbles' : 'room',
                channel: b.view_channel === 'bubbles' ? 'bubbles' : 'room',
            });
            if (shown.has('dm')) await prefStores.dm.update(sid, { new_conversations: b.new_conversations === 'nobody' ? 'nobody' : null, group_invites: on('group_invites') ? null : false, previews: on('previews') ? null : false });
            if (shown.has('presence')) await prefStores.presence.update(sid, { show_in_user_list: on('show_in_user_list') ? null : false });
            if (shown.has('tts')) {
                await prefStores.tts.update(sid, {
                    send: on('tts_send') ? null : false, send_while_live: on('tts_send_while_live') ? null : false, volume: pct('tts_volume'),
                    sounds: on('tts_sounds') ? null : false, sound_volume: pct('tts_sound_volume'), sources: Object.keys(sources).length ? sources : null,
                });
            }
            const all = ['preferences', 'dm', 'presence', 'tts'].every((k) => shown.has(k));
            return res.redirect(303, `/settings?saved=${all ? '1' : 'partial'}`);
        } catch (err) { return res.redirect(303, `/settings?error=${encodeURIComponent(err.message || 'Could not save right now')}`); }
    });

    // ── Rooms (server/rooms/) ──
    const rooms = require('../rooms/rooms');
    const roomHooks = require('../rooms/hooks');
    const pictures = require('../rooms/pictures');
    const aiMembers = require('../rooms/ai-members');
    const md = require('../../public/web/vibe-md.js');
    const { ICONS } = require('./icons');
    // A picture sent from the room's form (server/rooms/pictures.js): one image, kept in memory only until Pics has it.
    const pictureForm = require('multer')({ storage: require('multer').memoryStorage(), limits: { fileSize: (require('../config').pics.maxBytes || 20 * 1024 * 1024), files: 1, fields: 4 } }).single('picture');
    /** The "Add a picture" form under a room's or channel's composer (rooms where the person may post). */
    const pictureComposer = (room, back) => (pictures.enabled() ? `<details class="oc-pic-compose" id="oc-add-panel"><summary class="oc-icon-btn" aria-label="Add a picture" title="Add a picture">${ICONS.image}</summary>
<form class="oc-form oc-pic-form" method="post" action="/r/${esc(room.slug)}/picture" data-room="${esc(room.slug)}" data-picture-upload-form>
<input type="hidden" name="back" value="${esc(back)}">
<div class="oc-field oc-field--wide"><span>Picture</span>
<div data-picture-upload data-required data-accept="image/jpeg,image/png,image/gif,image/webp,image/avif"></div>
<p class="oc-muted" data-picture-status role="status" aria-live="polite"></p>
<div data-picture-progress hidden></div>
</div>
<label>Caption <input name="caption" maxlength="500" placeholder="Say something about it (optional)"></label>
<p class="oc-muted">It goes to <a href="${esc(pictures.publicUrl())}">OpenVibe.Pics</a> as yours (location and camera details removed), where you can delete it, and the room gets its link.</p>
<p><button type="submit">Send picture</button></p></form></details>` : '');
    const roomRoutes = require('../rooms/routes');
    const roomsOrError = (fn) => async (req, res, next) => {
        try { return await fn(req, res, next); } catch (err) {
            if (err instanceof rooms.RoomError || err instanceof require('../rooms/memory').MemoryError) return res.redirect(303, `${req.roomBack || '/rooms'}${(req.roomBack || '').includes('?') ? '&' : '?'}error=${encodeURIComponent(err.message)}`);
            return next(err);
        }
    };
    const KIND_LABEL = { community: '', call: 'call', system: 'announcements', agent_stream: 'co-pilot' };
    const ROLE_LABEL = { owner: 'owner', mod: 'moderator', speaker: 'speaker', participant: 'participant', member: 'member', viewer: 'viewer', blocked: 'blocked' };
    /**
     * How a room works, in its own words (market outcome: every room shows its rules and rate limits on the page): what a
     * message may be, how fast one may post, slow mode, what is filtered, and who reads. The numbers are the ones
     * rooms.post enforces (rooms.LIMITS), so the page can never promise one thing and do another.
     */
    function roomRules(room) {
        const L = require('../rooms/rooms').LIMITS;
        const items = [
            `Messages up to ${L.maxText.toLocaleString('en-US')} characters`,
            `At most ${L.rateMax} messages in ${L.rateSeconds} seconds each`,
            room.slow_seconds > 0 ? `Slow mode: one message every ${Number(room.slow_seconds)} seconds (moderators are not slowed)` : 'No slow mode',
            'Obvious spam is refused, and a word filter masks slurs',
            'Moderators can remove messages',
            room.visibility === 'private' ? 'Private: only the people invited read and post' : 'Anyone can read; members post',
        ];
        return `<details class="oc-rules"><summary>How this room works</summary><ul>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></details>`;
    }

    const kindBadge = (r) => (KIND_LABEL[r.kind] ? ` <span class="oc-badge oc-kind-${esc(r.kind)}">${KIND_LABEL[r.kind]}</span>` : '');
    // One room in a list: its initials, name with its kind and a lock when private, the topic or the members under it.
    /** The agent's poll in a Co-pilot room: a card with one button per option, and close/veto for moderators. */
    const agentPollCard = (r, v, can) => `<section class="oc-agent-poll" aria-labelledby="oc-poll-q"><h2 id="oc-poll-q">${esc(v.question)}</h2>
<form method="post" action="/r/${esc(r.slug)}/poll" class="oc-agent-poll-vote"><input type="hidden" name="poll_id" value="${esc(v.poll_id)}"><ol>${v.options.map((o) => `<li><button type="submit" name="option" value="${esc(o.id)}"><span>${esc(o.label)}</span><small>${o.votes} vote${o.votes === 1 ? '' : 's'}</small></button></li>`).join('')}</ol></form>
<p class="oc-muted">One vote each. ${v.options.length > 1 ? `Type !1 to !${v.options.length} too.` : ''}</p>${can && can.moderate ? `<form method="post" action="/r/${esc(r.slug)}/poll/close" class="oc-inline"><input type="hidden" name="poll_id" value="${esc(v.poll_id)}"><button class="oc-pill" type="submit" name="action" value="close">Close poll</button><button class="oc-pill" type="submit" name="action" value="veto">Veto result</button></form>` : ''}</section>`;
    // A room's second line: its topic, unless the topic only repeats the name (UI note #642, 12-12: two private rooms both
    // read "MMO Raid Boss Run with Squad" twice, nothing to tell them apart); then who is in it and when it last moved.
    const roomSub = (r) => {
        const same = (x) => String(x || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (r.topic && same(r.topic) !== same(r.name)) return r.topic;
        const n = Number(r.members) || 0;
        const people = `${n} member${n === 1 ? '' : 's'}`;
        const at = (iso) => { const s = String(iso || ''); const ms = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : `${s.replace(' ', 'T')}Z`); return Number.isFinite(ms) ? ms : null; };
        const when = (ms) => {
            const days = Math.floor((Date.now() - ms) / 86400000);
            if (days <= 0) return 'today';
            if (days === 1) return 'yesterday';
            if (days < 7) return `${days} days ago`;
            return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
        };
        const last = at(r.last_message_at);
        if (last != null) return `${people} · active ${when(last)}`;
        const made = at(r.created_at);
        return made != null ? `${people} · started ${when(made)}` : people;
    };
    const roomCard = (r) => `<li class="oc-row${r.unread ? ' oc-unread' : ''}"><a href="/r/${esc(r.slug)}">${ui.initials(r.name)}<span class="oc-row-main"><span class="oc-row-top"><strong>${esc(r.name)}</strong>${kindBadge(r)}${r.visibility === 'private' ? `<span class="oc-row-lock" title="Private">${IC.lock}<span class="oc-sr">private</span></span>` : ''}</span>`
        + `<span class="oc-row-sub">${esc(roomSub(r))}${r.unread ? `<span class="oc-dot" aria-label="${r.unread} new">${r.unread > 9 ? '9+' : r.unread}</span>` : ''}</span></span></a></li>`;
    const roomMessage = (m, can, slug, me, emojis = null) => {
        const t = hhmm(m.created_at);
        const ai = m.ai_member_id != null;
        const agent = !!m.agent_stream;
        const del = (can.moderate || (me && !ai && !agent && m.user_id === me.id)) ? `<form class="oc-del" method="post" action="/r/${esc(slug)}/delete/${Number(m.id)}"><button type="submit" title="Delete this message" aria-label="Delete this message">${ICONS.trash}</button></form>` : '';
        const who = agent
            ? `<span class="oc-name oc-ai-name">${esc(m.display_name || 'AI agent')}</span> <span class="oc-badge oc-ai" title="The stream's AI agent">AI agent</span>`
            : ai
            ? `<span class="oc-name oc-ai-name">${esc(m.display_name || 'AI')}</span> <span class="oc-badge oc-ai" title="An AI member of this room">AI</span>`
            : `<a class="oc-name"${personCardAttrs(m.subject, m.username)}${/^#[0-9a-f]{3,8}$/i.test(m.profile_color || '') ? ` style="--nc:${esc(m.profile_color)}"` : ''}><span class="oc-name-text"${nameAttr(m, m.username)}>${esc(m.display_name || m.username || 'someone')}</span></a>${roleBadge(m.user_role)}`;
        // An AI member writes Markdown (lists, bold, links): vibe-md.js escapes every character first, then marks it up.
        // The cards of this message: the author and the room's moderators may take them back, and put them back.
        const mayHide = !!(can.moderate || (me && !ai && !agent && Number(m.user_id) === Number(me.id)));
        const hideAction = mayHide ? `/r/${esc(slug)}/embeds/${Number(m.id) || 0}/hidden` : null;
        const cards = m.embeds_hidden
            ? `<span class="oc-card-hidden-note">Previews hidden</span>${mayHide ? ui.showForm(hideAction) : ''}`
            : ui.messageCards(m, { hide: hideAction });
        const text = ai ? `<div class="oc-text vb-md">${md.render(m.message)}</div>` : `<span class="oc-text">${emojis ? require('../chat/emoji-text').render(m.message, emojis, text => linkify(text, m.mentions), esc) : linkify(m.message, m.mentions)}</span>`;
        // The files the message carries (Media's composer attachments): a video plays, a picture shows, a sound
        // gets a bar, a file is a link.
        const files = ui.messageAttachments(m);
        const viewerMark = !ai && !agent && globalRooms.mark ? globalRooms.mark.html(m) : '';
        return `<li class="oc-msg${ai ? ' oc-msg-ai' : ''}${agent ? ' oc-msg-agent' : ''}" data-id="${Number(m.id) || 0}" data-user="${Number(m.user_id) || 0}"${Number(m.reply_to_id) ? ` data-reply-to="${Number(m.reply_to_id)}"` : ''}${eventReplyAttrs(m)}${cardReplyAttrs(m, 'room')}><time class="oc-time" datetime="${t.iso}">${t.text}</time> ${who}${viewerMark} ${text}${m.edited_at ? ` <span class="oc-muted oc-edited" data-edited-at="${esc(m.edited_at)}">edited · ${esc(hhmm(m.edited_at).text)}</span>` : ''}${ai ? '' : pictures.pageHtml(m.message)}${files}${cards}${can.moderate && m.edited_at ? '<button type="button" class="ovk-btn ovk-btn--quiet oc-edits">Earlier versions</button>' : ''}${del}</li>`;
    };
    const applyRoomChange = async (room) => await roomRoutes.applyRoomChange(room);

    router.get('/rooms', async (req, res) => {
        const actor = await viewerOf(req);
        const me = actor.kind === 'user' ? actor.user : null;
        const { public: pub, mine } = await rooms.list(me);
        // Your rooms are listed once, in their own list.
        const yours = new Set(mine.map((r) => r.slug));
        const others = pub.filter((r) => !yours.has(r.slug));
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        const staff = !!me && permissions.can(me, 'staff.moderation.chat');
        // ?new=workspace (other OpenVibe sites link "Work on it together" here) picks the workspace kind and fills the name.
        const wantWork = req.query.new === 'workspace';
        const preName = wantWork && typeof req.query.name === 'string' ? req.query.name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 40) : '';
        // 2026-11-15 (the owner's phone shot of /rooms): starting a room is a sheet behind the + (open by itself when
        // there is no room yet, from "Work on it together", or after an error); its kinds are cards, the call's own
        // choice shows only for a call, and Private is a switch. No script: :target and :has().
        const openNow = wantWork || !!req.query.error || (!mine.length && !pub.length);
        const create = me ? `<a class="oc-create-dim" href="#" aria-label="Close" tabindex="-1"></a><form class="oc-form oc-grid-form oc-create${openNow ? ' oc-create--open' : ''}" id="oc-new-room" method="post" action="/rooms/new">
<div class="oc-create-h"><h2>Start a room</h2><a class="oc-icon-btn oc-create-x" href="#" aria-label="Close">${IC.close}</a></div>
<label>Name <input name="name" required minlength="3" maxlength="40" placeholder="Night Owls" value="${esc(preName)}"${wantWork ? ' autofocus' : ''}></label>
<label>Topic <input name="topic" maxlength="200" placeholder="What it is about (optional)"></label>
<fieldset class="oc-fieldset oc-kinds"><legend>Kind</legend>
<label class="oc-kind"><input type="radio" name="kind" value="community"${wantWork ? '' : ' checked'}><span><b>Chat room</b><small>People write to each other</small></span></label>
<label class="oc-kind"><input type="radio" name="kind" value="workspace"${wantWork ? ' checked' : ''}><span><b>Workspace</b><small>A team and your agent work together: a work queue, alerts from other systems, a shared screen</small></span></label>
<label class="oc-kind"><input type="radio" name="kind" value="call"><span><b>Call room</b><small>A voice call with a text chat beside it</small></span></label>
${staff ? '<label class="oc-kind"><input type="radio" name="kind" value="system"><span><b>Announcements</b><small>Only OpenVibe staff post (staff)</small></span></label>' : ''}
</fieldset>
<fieldset class="oc-fieldset oc-join"><legend>People who join the call</legend><div class="oc-seg">
<label><input type="radio" name="join_role" value="participant" checked><span>Listen and write</span></label>
<label><input type="radio" name="join_role" value="speaker"><span>Can talk</span></label>
<label><input type="radio" name="join_role" value="viewer"><span>Listen and read</span></label></div></fieldset>
<label class="oc-switch-row"><span><b>Private</b><small>Only people you invite can read and post</small></span><input type="checkbox" role="switch" name="private" value="1"><i class="oc-switch" aria-hidden="true"></i></label>
<p><button type="submit">Create room</button></p>
</form>` : `<p class="oc-signin"><a class="oc-button" href="/auth/login?next=${wantWork ? '%2Frooms%3Fnew%3Dworkspace' : '%2Frooms'}">Sign in to start or join a room</a></p>`;
        const mineServers = me ? (await require('../rooms/servers').list(me)).mine : [];
        const dmUnread = me ? await require('../chat/dm').getTotalUnread(me.id) : 0;
        const sideRooms = shell.sideRooms({
            mine: mine.map((r) => ({ slug: r.slug, name: r.name, unread: r.unread, private: r.visibility === 'private' })),
            public: others.map((r) => ({ slug: r.slug, name: r.name, unread: r.unread, private: r.visibility === 'private' })),
            you: me ? { name: me.display_name || me.username, status: 'Online', avatarUrl: me.avatar_url || '' } : {},
        });
        const content = `${ui.head({ title: 'Rooms', sub: 'Group chats, calls and workspaces', actions: me ? [`<a class="oc-icon-btn" href="#oc-new-room" aria-label="Start a room" title="Start a room">${IC.plus}</a>`] : [] })}${error}
${mine.length ? `<h2 class="oc-list-head">Your rooms</h2><ul class="oc-list">${mine.map(roomCard).join('')}</ul>` : ''}
<h2 class="oc-list-head">${mine.length ? 'More public rooms' : 'Public rooms'}</h2>${others.length ? `<ul class="oc-list">${others.map(roomCard).join('')}</ul>` : mine.length ? '<p class="oc-rooms-empty oc-muted">No other public room yet.</p>' : `<div class="oc-rooms-empty">
<p><strong>No public room is open right now: start the first one below.</strong> A room can be about anything, private to the people you invite, a voice call, or a group chat with AI members who know the context.</p>
<p>Meanwhile the conversation is here:</p>
<ul class="oc-goto"><li><a href="/">Global chat</a>: everyone on OpenVibe, readable without an account</li>
<li><a href="/servers">Servers</a>: channels, voice, roles and invite links, Discord-style</li>
<li><a href="/messages">Messages</a>: direct messages with anyone on OpenVibe</li></ul></div>`}
${create}
<p class="oc-muted">Building something? A <a href="/feeds">feed</a> shows your coding session live in a room, on your Live channel or on your site.</p>`;
        // The WebPage's name is the page's own title: a name the page does not show is a claim a crawler cannot
        // check (Host's browser check, jsonld: "WebPage: Free chat rooms online" was in neither the title nor the text).
        const roomsTitle = 'Free chat rooms';
        await page(req, res, 200, {
            actor, title: roomsTitle, path: '/rooms', active: 'rooms', robots: 'index, follow', shell: true, footer: 'none',
            description: 'Free chat rooms online on OpenVibe.Chat: start a group chat or call room about anything, invite people, or join a public room. Anyone can read public rooms without an account.',
            jsonLd: [
                sharedSeo.jsonLd.webPage({ name: roomsTitle, url: `${config.web.baseUrl}/rooms`, description: 'Free chat rooms online on OpenVibe.Chat: start a group chat or call room, invite people, or join a public room.', siteUrl: config.web.baseUrl }),
                sharedSeo.jsonLd.breadcrumbs([{ name: 'OpenVibe.Chat', url: `${config.web.baseUrl}/` }, { name: 'Free chat rooms', url: `${config.web.baseUrl}/rooms` }]),
            ],
            body: shell.shell({
                rail: shell.rail({ dmUnread, servers: shell.railServers(mineServers) }),
                side: sideRooms,
                sideLabel: 'Rooms',
                main: content,
                mainLabel: 'Rooms',
                page: true,
            }),
        });
    });

    // "Work together" in every OpenVibe site's account menu (openvibe-shared navbar): start a workspace room.
    router.get('/work', (req, res) => res.redirect(302, '/rooms?new=workspace#oc-new-room'));

    router.post('/rooms/new', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const b = req.body || {};
        const work = b.kind === 'workspace';
        const kind = rooms.KINDS.includes(b.kind) ? b.kind : 'community';
        const room = await rooms.create(actor.user, { name: b.name, topic: b.topic, visibility: b.private === '1' ? 'private' : 'public', kind, join_role: kind === 'call' ? b.join_role || null : null });
        if (work) {
            const made = await rooms.bySlug(room.slug);
            await rooms.update(made, actor.user, { workspace: true });
            if (aiMembers.enabled()) await aiMembers.add(made, actor.user, await rooms.access(made, actor.user), { name: 'Vibe', persona: VIBE_IN_ROOMS }).catch(() => null);
        }
        res.redirect(303, `/r/${room.slug}`);
    }));

    const loadRoom = async (req, res) => {
        const actor = await viewerOf(req);
        const me = actor.kind === 'user' ? actor.user : null;
        const room = await rooms.bySlug(req.params.slug);
        const can = room ? await rooms.access(room, me) : null;
        if (!room || !can.read) { await page(req, res, 404, { actor, title: 'No such room', path: req.path, robots: 'noindex', body: '<h1>No such room</h1><p><a href="/rooms">All rooms</a></p>' }); return null; }
        req.roomBack = `/r/${room.slug}`;
        return { actor, me, room, can };
    };

    // Workspace rooms' work queue (server/web/workspace-pages.js): the panel beside the conversation and its pages.
    const { queuePanel } = require('./workspace-pages').createWorkspacePages({ router, page, loadRoom, needUser, sameSite, formLimit, esc, linkify, hhmm, notice });

    /** A call room's call: who is in, and the button public/web/call.js turns into the call. */
    function callPanel(room, can, me) {
        const call = roomRoutes.callOf(room) || { enabled: false, participants: 0, people: [] };
        if (!call.enabled) return `<section class="oc-call" aria-labelledby="oc-call-h"><h2 id="oc-call-h">Call</h2><p class="oc-muted">Calls are not available right now. The room's chat works as usual.</p></section>`;
        const people = call.people.length
            ? `<ul class="oc-call-people" id="oc-call-people">${call.people.map((p) => `<li>${esc(p.display_name || p.username || 'Anon')}${p.listening ? ' <span class="oc-muted">(listening)</span>' : ''}</li>`).join('')}</ul>`
            : '<ul class="oc-call-people" id="oc-call-people"><li class="oc-muted">Nobody is in the call yet.</li></ul>';
        const how = can.talk ? 'You can talk in this call.' : me ? 'You join listening. The owner or a moderator can make you a speaker.' : 'Anyone can listen. Sign in to be made a speaker.';
        return `<section class="oc-call" aria-labelledby="oc-call-h" id="oc-call">
<h2 id="oc-call-h">Call <span class="oc-muted oc-call-count" id="oc-call-count">${call.participants ? `· ${call.participants} in` : ''}</span></h2>
<p class="oc-muted" id="oc-call-how">${how}</p>
${people}
<p class="oc-call-controls"><button type="button" id="oc-call-join" hidden>${can.talk ? 'Join the call' : 'Listen in'}</button> <button type="button" id="oc-call-mute" hidden aria-pressed="false">Mute</button> <button type="button" id="oc-call-leave" hidden>Leave the call</button></p>
<p class="oc-muted oc-call-status" id="oc-call-status" role="status"></p>
<noscript><p class="oc-muted">The call needs JavaScript; the room's chat works without it.</p></noscript>
</section>`;
    }

    // A server's channel has one page, in its server (server-pages.js).
    const channelUrl = async (room, rest = '') => {
        const s = await require('../rooms/servers').byId(room.server_id);
        return s ? `/s/${s.slug}${rest || `/${room.channel_slug}`}` : '/servers';
    };

    router.get('/r/:slug', async (req, res) => {
        const x = await loadRoom(req, res); if (!x) return;
        const { actor, me, room, can } = x;
        if (room.server_id) return res.redirect(302, await channelUrl(room));
        // A person's own Vibe chat opens in the Vibe app (its links in task pages and messages name /r/<slug>).
        if (me && Number(room.assistant) === 1 && await require('../rooms/vibe').ownChat(room.slug, me)) return res.redirect(302, `/vibe/${encodeURIComponent(room.slug)}`);
        if (Number(room.assistant) !== 1) await require('../rooms/audience').noteOpen(req, String(room.id), me);
        // Only a public room is counted in Media (its open and its posters' chat views); a private room or a Vibe chat
        // keeps its audience in Chat's own rollup and its page carries no ref. The owner is bound in the background
        // and read again right before the send: a render never waits for Media.
        const counted = room.visibility === 'public' && Number(room.assistant) !== 1;
        const openRef = counted ? { service: 'chat', kind: 'room', id: String(room.id), site: 'chat' } : null;
        if (counted) {
            const sv = require('./server-views');
            sv.bindOwnershipSoon([{ kind: 'room', id: String(room.id), owner: room.owner_subject || null }], () => sv.currentRoomRefs(room.id));
        }
        const roomPage = await rooms.historyPage(room, { limit: 50 });
        const msgs = roomPage.messages.slice().reverse();
        if (me && can.role) await rooms.markRead(room, me);
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        const joinLabel = room.kind === 'system' ? 'Follow these announcements' : 'Join this room';
        let composer;
        if (!me) composer = `<p class="oc-signin"><a class="oc-button" href="/auth/login?next=${encodeURIComponent(`/r/${room.slug}`)}">Sign in with OpenVibe</a> to join the conversation.</p>`;
        // A room's box takes files: they go to Media's composer attachments as they are picked (any video,
        // picture, sound, PDF or text, at Media's limits) and the room's server keeps them with the message.
        else if (can.post) composer = shell.composer({ action: `/r/${room.slug}`, label: `Message to ${room.name}`, placeholder: room.kind === 'system' ? 'Post an announcement' : 'Write a message', add: room.kind === 'system' ? '' : pictureComposer(room, `/r/${room.slug}`), media: true });
        else if (!can.role) composer = `<form method="post" action="/r/${esc(room.slug)}/join"><button type="submit">${joinLabel}</button></form>`;
        else if (room.kind === 'system') composer = `<p class="oc-muted">Announcements from OpenVibe staff. You will see new ones counted in Rooms.</p>`;
        else if (can.role === 'viewer') composer = `<p class="oc-muted">You can read this room but not write in it (viewer).</p>`;
        else composer = notice('error', 'You cannot post here right now.');
        const leave = me && can.role && can.role !== 'owner' ? `<form class="oc-inline" method="post" action="/r/${esc(room.slug)}/leave"><button type="submit" class="oc-icon-btn" aria-label="Leave this room" title="Leave this room">${ICONS.leave}</button></form>` : '';
        const manage = can.moderate ? `<a class="oc-icon-btn" href="/r/${esc(room.slug)}/settings" aria-label="${can.manage ? 'Room settings' : 'Members'}" title="${can.manage ? 'Room settings' : 'Members'}">${can.manage ? ICONS.gear : ICONS.members}</a>` : '';
        const YOU_ARE = { owner: 'the owner', mod: 'a moderator', speaker: 'a speaker', participant: 'a participant', member: 'a member', viewer: 'a viewer' };
        const yourRole = me && YOU_ARE[can.role] ? ` · you are ${YOU_ARE[can.role]}` : '';
        const isCall = room.kind === 'call';
        const callReady = isCall && !!require('../config').calls.enabled;
        // A Co-pilot room says what it is before anyone types, and shows the agent's poll when one is open.
        const isAgentRoom = room.kind === 'agent_stream';
        const agentPollModule = isAgentRoom ? require('../chat/agent-poll') : null;
        const agentPollRow = isAgentRoom ? await agentPollModule.openPoll(room.id) : null;
        const agentPollView = agentPollRow ? agentPollModule.pollView(agentPollRow, await agentPollModule.votesOf(agentPollRow.id)) : null;
        const ais = aiMembers.enabled() ? (await aiMembers.list(room)).filter((a) => Number(a.enabled)) : [];
        // A feed the owner shows here (server/feeds/): its card above the messages.
        const feed = await require('../feeds/feeds').forRoom(room.id);
        const work = rooms.isWorkspace(room) ? await require('../rooms/workspace').list(room, me, { limit: 40 }) : null;
        const aiHere = ais.length ? `<p class="oc-ai-here">${ICONS.spark}<span>${ais.map((a) => `<strong>${esc(a.name)}</strong> <span class="oc-muted oc-ai-model">(${esc(aiMembers.modelOf(a))})</span>`).join(', ')} ${ais.length > 1 ? 'are' : 'is'} here: write ${ais.map((a) => `<code>@${esc(a.handle)}</code>`).join(' or ')} to ask</span></p>` : '';
        const memberCount = (await rooms.publicRoom(room)).members;
        const insight = await require('../chat/room-insight').room(room, { enabled: rooms.insightOn(room) }).catch(() => null);
        const insightHtml = insight ? roomInsightBlock(insight) : '';
        // A public room's own line when it has one long enough to read as a description; otherwise its name, size
        // and what the page is for. Escaped by the layout's head builder like every other description.
        const topic = typeof room.topic === 'string' ? room.topic.trim() : '';
        const description = topic.length >= 40 ? topic
            : `${room.name}: a ${room.visibility === 'public' ? 'public' : 'private'} room on OpenVibe.Chat with ${memberCount} ${memberCount === 1 ? 'member' : 'members'}. Read along, or sign in to talk.`;
        const mineServers = me ? (await require('../rooms/servers').list(me)).mine : [];
        const listed = await rooms.list(me);
        const dmUnread = me ? await require('../chat/dm').getTotalUnread(me.id) : 0;
        await page(req, res, 200, {
            actor, title: room.name, path: `/r/${room.slug}`, active: 'rooms', robots: room.visibility === 'public' ? 'index, follow' : 'noindex, nofollow', script: true, lines: msgs,
            privatePage: room.visibility !== 'public' || Number(room.assistant) === 1, callScript: callReady, feedView: !!feed,
            viewOpens: openRef ? [openRef] : [], viewOpensAfterJoin: true,
            footer: 'none', shell: true, upload: pictures.enabled(), player: true, scripts: [...(ais.length ? ['vibe-md.js'] : []), ...(pictures.enabled() ? ['picture-upload.js'] : [])],
            description,
            // Only a public room gets structured data a crawler may use; a private room's page carries none.
            jsonLd: room.visibility === 'public' ? [
                sharedSeo.jsonLd.webPage({ name: room.name, url: `${config.web.baseUrl}/r/${room.slug}`, description, siteUrl: config.web.baseUrl }),
                sharedSeo.jsonLd.breadcrumbs([{ name: 'OpenVibe.Chat', url: `${config.web.baseUrl}/` }, { name: 'Free chat rooms', url: `${config.web.baseUrl}/rooms` }, { name: room.name, url: `${config.web.baseUrl}/r/${room.slug}` }]),
            ] : undefined,
            page: { view: 'room', room: room.slug, kind: room.kind, pics: pictures.enabled() ? pictures.publicUrl() : null, ai: ais.map((a) => a.handle), latest: msgs.length ? msgs[msgs.length - 1].id : 0, historyMore: roomPage.more, me: me ? me.id : null, moderate: can.moderate, post: can.post, role: can.role,
                roomBan: can.moderate && !room.server_id && Number(room.assistant) !== 1, roomOwner: isSubject(room.owner_subject) ? room.owner_subject : null,
                ...(openRef ? { openRef } : {}),
                ...(callReady ? { call: { channel: `room-${room.slug}`, join: can.join, talk: can.talk } } : {}) },
            body: shell.shell({
                rail: shell.rail({ dmUnread, servers: shell.railServers(mineServers) }),
                side: shell.sideRooms({
                    mine: listed.mine.map((r) => ({ slug: r.slug, name: r.name, unread: r.unread, private: r.visibility === 'private', current: r.slug === room.slug })),
                    public: listed.public.map((r) => ({ slug: r.slug, name: r.name, unread: r.unread, private: r.visibility === 'private', current: r.slug === room.slug })),
                    you: me ? { name: me.display_name || me.username, status: 'Online', avatarUrl: me.avatar_url || '' } : {},
                }),
                sideLabel: 'Rooms',
            main: `<header class="oc-room-head">
<a class="oc-icon-btn" href="/rooms" aria-label="All rooms" title="All rooms">${ICONS.back}</a>
<div class="oc-room-id"><h1>${esc(room.name)}${room.visibility === 'private' ? `<span class="oc-room-lock" title="Private: only people invited read and post">${ICONS.lock}<span class="oc-sr">private</span></span>` : ''}${kindBadge(room)}</h1>
<p class="oc-muted oc-room-sub">${room.topic && !isAgentRoom ? `${esc(room.topic)} · ` : ''}${memberCount} ${memberCount === 1 ? 'member' : 'members'}${room.slow_seconds ? ` · slow mode ${room.slow_seconds}s` : ''}${yourRole} <span class="oc-live" id="oc-live" hidden>● live</span></p>${roomRules(room)}</div>
<div class="oc-room-tools">${manage}${leave}${insightHtml}</div>
</header>${insight ? insightTicker(insight) : ''}
${isAgentRoom ? `<aside class="oc-agent-banner" role="note"><strong>Co-pilot room</strong> ${esc(require('../chat/agent-room').BANNER)}</aside>` : ''}
${agentPollView ? agentPollCard(room, agentPollView, can) : ''}
${aiHere}${error}
${isCall ? callPanel(room, can, me) : ''}
${feed ? `<div class="fv oc-room-fv" data-feed="${esc(feed.id)}"></div>` : ''}
${work && room.screen_url && can.role ? `<details class="oc-screen" open><summary>Shared screen</summary><iframe src="${esc(room.screen_url)}" title="The room's shared screen" loading="lazy" referrerpolicy="no-referrer" allow="clipboard-write; fullscreen"></iframe></details>` : ''}
${work ? '<div class="oc-ws"><div class="oc-ws-main">' : ''}<ol class="oc-feed oc-srv-feed" id="oc-feed" aria-live="polite" aria-label="Messages"><li id="oc-history-state" class="oc-muted" hidden aria-live="polite"></li>${msgs.map((m) => roomMessage(m, can, room.slug, me)).join('\n') || `<li class="oc-empty oc-muted">${room.kind === 'system' ? 'No announcements yet.' : 'No messages yet. Say hello.'}</li>`}</ol>
${composer}${work ? `</div>${queuePanel(room, can, me, work)}</div>` : ''}`,
                mainLabel: room.name,
            }),
        });
    });

    router.post('/r/:slug', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}`;
        // The form may name the files Media stored for the sender (the room's box), one plain att_ id per file.
        const message = await rooms.post(room, actor.user, req.body && req.body.message, {
            attachments: require('../rooms/attachments').namedAttachments(req.body && req.body.attachments),
            reply_to_id: req.body?.reply_to_id, reply_ref: req.body?.reply_ref,
        });
        require('../chat/chat-server').broadcastToRoom(room.id, { type: 'room_message', room: room.slug, message });
        res.redirect(303, `/r/${room.slug}#oc-compose`);
    }));

    // A Co-pilot room's poll: one vote each, and the owner or a moderator may close it or veto its result.
    router.post('/r/:slug/poll', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        const poll = require('../chat/agent-poll');
        const body = req.body || {};
        const row = await db.get('SELECT * FROM agent_room_polls WHERE id = ? AND room_id = ?', [String(body.poll_id || ''), room.id]);
        if (row) await poll.castVote({ poll: row, user: actor.user, optionId: body.option });
        res.redirect(303, `/r/${room.slug}#oc-poll-q`);
    }));
    router.post('/r/:slug/poll/close', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).moderate) return res.redirect(303, '/rooms');
        const poll = require('../chat/agent-poll');
        const body = req.body || {};
        const row = await db.get('SELECT * FROM agent_room_polls WHERE id = ? AND room_id = ?', [String(body.poll_id || ''), room.id]);
        if (row && row.state === 'open') {
            if (body.action === 'veto') await poll.vetoPoll(row, String(actor.user.username || actor.user.subject_id || 'moderator'));
            else await poll.closePoll(row);
        }
        res.redirect(303, `/r/${room.slug}`);
    }));
    router.post('/r/:slug/picture', formLimit, sameSite, (req, res, next) => pictureForm(req, res, (err) => {
        if (!err) return next();
        const why = err.code === 'LIMIT_FILE_SIZE' ? `A picture can be up to ${Math.round((require('../config').pics.maxBytes || 20 * 1024 * 1024) / 1024 / 1024)} MB.` : 'That upload did not work.';
        return res.redirect(303, `/r/${encodeURIComponent(req.params.slug)}?error=${encodeURIComponent(why)}`);
    }), roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        const back = String((req.body && req.body.back) || '');
        // A room, a server channel, or a server channel's text pane (a page that keeps a strip call): the picture lands
        // where it was sent from.
        req.roomBack = /^\/(r|s)\/[a-z0-9-]+(\/[a-z0-9-]+)?$|^\/s\/[a-z0-9-]+\/[a-z0-9-]+\?text-pane=1$/.test(back) ? back : `/r/${room.slug}`;
        const f = req.file;
        await roomRoutes.postPicture(room, actor.user, { token: actor.token, buffer: f ? f.buffer : null, contentType: f ? f.mimetype : '', caption: req.body && req.body.caption, ip: req.ip });
        res.redirect(303, `${req.roomBack}#oc-compose`);
    }));

    router.post('/r/:slug/join', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}`;
        await rooms.join(room, actor.user);
        await applyRoomChange(room);
        res.redirect(303, `/r/${room.slug}`);
    }));

    router.post('/r/:slug/leave', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}`;
        await rooms.leave(room, actor.user);
        require('../chat/chat-server').removeFromRoom(room.id, actor.user.id);
        await applyRoomChange(room);
        res.redirect(303, '/rooms');
    }));

    router.post('/r/:slug/delete/:id', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}`;
        const id = await rooms.deleteMessage(room, actor.user, parseInt(req.params.id, 10));
        require('../chat/chat-server').broadcastToRoom(room.id, { type: 'room_message_deleted', room: room.slug, id });
        res.redirect(303, `/r/${room.slug}`);
    }));

    // The cards of a message, taken back or put back: the same checks, the same answer and the same event as the
    // API route (server/rooms/routes.js), so a form and the JavaScript client behave the same way.
    router.post('/r/:slug/embeds/:id/hidden', formLimit, sameSite, roomsOrError(async (req, res, next) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}`;
        const id = parseInt(req.params.id, 10);
        const raw = String((req.body && req.body.hidden) === undefined ? '1' : (req.body && req.body.hidden));
        const hidden = !(raw === '0' || raw === 'off' || raw === 'false' || raw === 'no');
        return apiBridge(roomRoutes, `/${encodeURIComponent(room.slug)}/messages/${Number(id) || 0}/embeds/hidden`, {
            body: () => ({ hidden }),
            ok: (r, s) => s.redirect(303, `/r/${room.slug}`),
            fail: (r, s, status, error) => s.redirect(303, `/r/${room.slug}?error=${encodeURIComponent(error || 'That did not work')}`),
        })(req, res, next);
    }));

    // The room's link previews switch: its owner and its moderators set it (server/rooms/rooms.js).
    router.post('/r/:slug/link-previews', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/settings`;
        const b = req.body || {};
        const on = b.has_link_previews ? (b.link_previews === '1' || b.link_previews === 'on' || b.link_previews === 'true') : true;
        await rooms.setLinkPreviews(room, actor.user, on);
        res.redirect(303, `/r/${room.slug}/settings?saved=1`);
    }));

    router.get('/r/:slug/settings', async (req, res) => {
        const x = await loadRoom(req, res); if (!x) return;
        const { actor, room, can } = x;
        // A server's channel is set up on the server's settings page; only its AI members are set here (server admins).
        if (room.server_id && !can.manage) return res.redirect(302, await channelUrl(room, '/settings'));
        if (!can.moderate) return res.redirect(303, `/r/${room.slug}`);
        const saved = req.query.saved ? notice('ok', 'Saved.') : '';
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        const members = await rooms.members(room, { seen: true, subjects: true });
        await presence.attachTo(actor.user.subject_id, members);
        // Online and live first, then away/dnd, then everyone else; the stable sort keeps roles in order inside a group.
        members.sort((a, b) => ui.presenceOrder(a.presence) - ui.presenceOrder(b.presence));
        const online = members.filter((m) => ui.presenceOrder(m.presence) === 0).length;
        const kindRoles = rooms.KIND_ROLES[room.kind] || rooms.KIND_ROLES.community;
        const choices = [...kindRoles.filter((r) => r !== 'owner' && (r !== 'mod' || can.manage)), 'none'];
        const roleOption = (r, current) => `<option value="${r}"${r === current ? ' selected' : ''}>${r === 'none' ? 'remove' : ROLE_LABEL[r] || r}</option>`;
        const seen = (m) => { const t = ui.when(m.last_seen_at); return t.text ? ` · seen <time datetime="${t.iso}">${esc(t.text)}</time>` : ''; };
        const roleForm = (m) => m.role === 'owner' ? '<span class="oc-muted oc-role">owner</span>'
            : (m.role === 'mod' && !can.manage) ? '<span class="oc-muted oc-role">moderator</span>'
                : `<form class="oc-role-form" method="post" action="/r/${esc(room.slug)}/members"><input type="hidden" name="subject" value="${esc(m.subject_id || '')}"><select name="role" aria-label="Role for ${esc(m.username || '')}">${choices.map((r) => roleOption(r, m.role)).join('')}</select><button type="submit" class="oc-icon-btn" aria-label="Set the role of ${esc(m.username || '')}" title="Set">${IC.check}</button></form>`;
        const memberRow = (m) => `<li class="oc-row oc-row-static">${ui.initials(m.display_name || m.username || '?', m.presence)}<span class="oc-row-main"><span class="oc-row-top"><strong${nameAttr(m, m.username)}>${esc(m.display_name || m.username || '?')}</strong></span><span class="oc-row-sub">@${esc(m.username || '')}${seen(m)}</span></span>${roleForm(m)}</li>`;
        const addRole = rooms.joinRoleOf(room);
        const attachments = can.manage ? await rooms.attachments(room) : [];
        const ais = can.manage && room.kind !== 'system' ? await aiMembers.list(room) : [];
        const actorMembersOn = !!(aiMembers.actorMembersEnabled() && room.server_id);
        const actorAgents = actorMembersOn && can.manage && actor.user.subject_id
            ? (await require('../rooms/vibe-agents').list(actor.user.subject_id)).agents || [] : [];
        let myKey = null;
        if (can.manage && room.kind !== 'system' && aiMembers.enabled()) { try { myKey = await credentials.get(actor.user.subject_id); } catch { myKey = null; } }
        const engineField = (a) => {
            const cur = a ? (a.engine || 'openvibe') : 'openvibe';
            const ownLabel = a && cur === 'own' ? aiMembers.modelOf(a) : myKey && myKey.provider === 'link' ? `Your own computer: ${myKey.model || 'its model'}` : myKey ? `Your own key: ${credentials.label(myKey)}` : 'Your own key (add one in your chat settings first)';
            return `<label>Thinks with <select name="engine"><option value="openvibe"${cur === 'openvibe' ? ' selected' : ''}>OpenVibe's model</option><option value="own"${cur === 'own' ? ' selected' : ''}${cur === 'own' || myKey ? '' : ' disabled'}>${esc(ownLabel)}</option></select></label>
${myKey || cur === 'own' ? '' : '<p class="oc-muted">To give it a different model (yours, from OpenAI, Anthropic or an OpenAI-compatible provider, or a model on your own computer), <a href="/settings#oc-ai-key">add your AI key</a>.</p>'}`;
        };
        const aiForm = (a) => a && a.link_service === 'actor'
            ? `<form class="oc-form oc-ai-form" method="post" action="/r/${esc(room.slug)}/ai-members/${Number(a.id)}"><p>Runs as your OpenVibe Actor agent. Its owner can change its instructions and budget on <a href="https://openvibe.actor/me/agents/${esc(a.link_resource)}">Actor</a>.</p><label class="oc-check"><input type="checkbox" name="enabled" value="1"${Number(a.enabled) ? ' checked' : ''}> Answers when someone writes @${esc(a.handle)}</label><button class="ovk-btn ovk-btn--quiet" type="submit">Save</button></form>`
            : `<form class="oc-form oc-ai-form oc-grid-form" method="post" action="/r/${esc(room.slug)}/ai-members${a ? `/${Number(a.id)}` : ''}">
${a ? '' : '<h3>Add an AI member</h3>'}
<label>Name <input name="name" required minlength="2" maxlength="24" value="${a ? esc(a.name) : ''}" placeholder="Pantry"></label>
<label>How it should be <textarea name="persona" rows="2" maxlength="1000" placeholder="A cheerful cook who keeps meals cheap and quick">${a ? esc(a.persona) : ''}</textarea></label>
<label>Notes it always knows <textarea name="memory" rows="3" maxlength="2000" placeholder="Lee is vegetarian. We shop on Saturdays. Budget: $80 a week.">${a ? esc(a.memory) : ''}</textarea></label>
${engineField(a)}
${a ? `<label class="oc-check"><input type="checkbox" name="enabled" value="1"${Number(a.enabled) ? ' checked' : ''}> Answers when someone writes @${esc(a.handle)}</label>` : ''}
<p><button type="submit">${a ? 'Save' : 'Add'}</button></p></form>`;
        const aiSection = can.manage && room.kind !== 'system' ? `<details class="oc-card oc-fold" id="oc-ai"${ais.length ? '' : ' open'}><summary><span>AI members${ais.length ? ` <span class="oc-muted">· ${ais.map((a) => esc(a.name)).join(', ')}</span>` : ''}</span>${IC.chevron}</summary>
${aiMembers.enabled() ? '' : notice('error', 'AI members are switched off on this server right now.')}
<p class="oc-muted oc-small">An AI member answers when someone writes its name with an @ (for example @${esc(ais[0] ? ais[0].handle : 'pantry')}). Standard members use OpenVibe.AI or your own key and stay in chat. An attached Actor agent uses its owner's budget and approval rules, and posts its result here. At most ${aiMembers.MAX_PER_ROOM}.</p>
${ais.map((a) => `<section class="oc-ai-member"><h3><span class="oc-badge oc-ai">AI</span> ${esc(a.name)} <span class="oc-muted">@${esc(a.handle)} · ${esc(aiMembers.modelOf(a))}</span>${a.link_service === 'food' ? ' <span class="oc-badge">knows the household\'s pantry (OpenVibe.Food)</span>' : ''}</h3>${aiForm(a)}<form class="oc-inline" method="post" action="/r/${esc(room.slug)}/ai-members/${Number(a.id)}/delete"><button type="submit" class="oc-pill oc-pill-danger">${IC.trash}<span>Remove ${esc(a.name)}</span></button></form></section>`).join('')}
${ais.length < aiMembers.MAX_PER_ROOM && !ais.some((a) => a.handle === 'vibe') ? `<form class="oc-form oc-ai-quick" method="post" action="/r/${esc(room.slug)}/ai-members"><input type="hidden" name="name" value="Vibe"><input type="hidden" name="persona" value="${esc(VIBE_IN_ROOMS)}"><p><button type="submit">Add Vibe</button> <span class="oc-muted">OpenVibe's assistant joins the room: anyone here can ask it with @vibe.</span></p></form>` : ''}
${actorMembersOn && ais.length < aiMembers.MAX_PER_ROOM ? `<form class="oc-form" method="post" action="/r/${esc(room.slug)}/ai-members"><h3>Add one of your Actor agents</h3><p class="oc-muted">Anyone who can post here can ask it. Runs use your Actor budget and daily cap; the answer is public to this channel. Its approval rules still apply.</p><label>Agent <select name="actor_agent_id" required><option value="">Choose an agent</option>${actorAgents.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select></label><button class="ovk-btn ovk-btn--primary" type="submit"${actorAgents.length ? '' : ' disabled'}>Add agent</button>${actorAgents.length ? '' : '<p><a href="https://openvibe.actor/me/agents">Create an agent on Actor</a> first.</p>'}</form>` : ''}
${ais.length < aiMembers.MAX_PER_ROOM ? aiForm(null) : ''}</details>` : '';
        const mineServers = (await require('../rooms/servers').list(actor.user)).mine;
        const listedRooms = await rooms.list(actor.user);
        const dmUnread = await require('../chat/dm').getTotalUnread(actor.user.id);
        const roomShell = (main) => shell.shell({
            rail: shell.rail({ dmUnread, servers: shell.railServers(mineServers) }),
            side: shell.sideRooms({
                mine: listedRooms.mine.map((r) => ({ slug: r.slug, name: r.name, unread: r.unread, private: r.visibility === 'private', current: r.slug === room.slug })),
                public: listedRooms.public.map((r) => ({ slug: r.slug, name: r.name, unread: r.unread, private: r.visibility === 'private', current: r.slug === room.slug })),
                you: { name: actor.user.display_name || actor.user.username, status: 'Online', avatarUrl: actor.user.avatar_url || '' },
            }),
            sideLabel: 'Rooms', main, mainLabel: 'Settings', page: true,
        });
        if (room.server_id) {
            return await page(req, res, 200, {
                actor, title: `#${room.name}: AI members`, path: `/r/${room.slug}/settings`, active: 'servers', robots: 'noindex, nofollow', shell: true, footer: 'none',
                body: roomShell(`${ui.head({ title: `AI members in #${esc(room.name)}`, back: { href: await channelUrl(room, '/settings'), label: 'Server settings' } })}${saved}${error}
${can.manage ? `<section class="oc-set"><h2>AI insight</h2><form class="oc-form oc-set-form" method="post" action="/r/${esc(room.slug)}/settings">
<input type="hidden" name="has_ai_insight" value="1"><label class="oc-set-row oc-set-inline"><span class="oc-set-text">Summarise this channel<small>An overview and timeline of the channel, written for someone arriving now. Only messages from people who allowed AI use of them are read.</small></span><input type="checkbox" class="oc-switch" name="ai_insight" value="1"${rooms.insightOn(room) ? ' checked' : ''}></label>
<p><button type="submit">Save</button></p></form>
<p><a href="/r/${esc(room.slug)}/memory">What this channel remembers</a></p></section>` : ''}
${aiSection}`),
            });
        }
        const hookList = can.manage && rooms.isWorkspace(room) ? await roomHooks.list(room) : [];
        const hookSection = can.manage && rooms.isWorkspace(room) ? `<details class="oc-card oc-fold" id="oc-hooks"><summary><span>Alerts into this room${hookList.length ? ` <span class="oc-muted">· ${hookList.length}</span>` : ''}</span>${IC.chevron}</summary>
<p class="oc-muted oc-small">Other systems post here through a hook: an OpenVibe.Watch webhook action, an OpenVibe.Events subscription, or anything that signs its POST the same way. Each one arrives as a message from the room's Vibe, and can add a task to the queue for you. At most ${roomHooks.MAX_PER_ROOM}.</p>
${hookList.length ? `<ul class="oc-members">${hookList.map((h) => `<li><strong>${esc(h.label)}</strong> <span class="oc-muted">${h.queue_kind ? `queues ${esc(h.queue_kind)} work` : 'a message only'} · ${h.deliveries} received${h.last_at ? ` · last ${esc(String(h.last_at).slice(0, 16))}` : ''}</span><form class="oc-inline" method="post" action="/r/${esc(room.slug)}/hooks/${encodeURIComponent(h.id)}/delete"><button type="submit" class="oc-link">Delete</button></form></li>`).join('')}</ul>` : ''}
${hookList.length < roomHooks.MAX_PER_ROOM ? `<form class="oc-form" method="post" action="/r/${esc(room.slug)}/hooks">
<label>Name <input name="label" required minlength="2" maxlength="60" placeholder="Site errors"></label>
<label>Each alert <select name="queue_kind"><option value="">posts a message</option><option value="research">posts and asks Vibe to look into it (research, runs on your allowance)</option><option value="code">posts and queues a code task for a worker</option><option value="other">posts and queues a task for a worker</option></select></label>
<p><button type="submit">Make a hook</button></p></form>` : ''}</details>` : '';
        const communityUrl = config.web.communityUrl;
        const attachList = can.manage ? `<section class="oc-set"><h2>Attached to</h2>${attachments.length ? `<ul class="oc-members">${attachments.map((a) => `<li><a href="${esc(a.service === 'community' ? `${communityUrl}/forum/${encodeURIComponent(a.resource)}` : '#')}">${esc(a.title || a.resource)}</a> <span class="oc-muted">${esc(a.service === 'community' ? 'OpenVibe.Community space' : a.service)}</span><form class="oc-inline" method="post" action="/r/${esc(room.slug)}/attachments/${encodeURIComponent(a.service)}/${encodeURIComponent(a.resource)}/detach"><button type="submit" class="oc-link">Detach</button></form></li>`).join('')}</ul>` : '<p class="oc-muted oc-set-note">Not attached anywhere. A Community space you own can attach this room from the space\'s page.</p>'}</section>` : '';
        await page(req, res, 200, {
            actor, title: `${room.name}: settings`, path: `/r/${room.slug}/settings`, active: 'rooms', robots: 'noindex, nofollow', shell: true, footer: 'none', script: true, page: { view: 'settings' },
            body: roomShell(`${ui.head({ title: 'Room settings', sub: esc(room.name), back: { href: `/r/${room.slug}`, label: 'Back to the room' } })}${saved}${error}
${can.manage ? `<section class="oc-set"><h2>Room</h2><form class="oc-form oc-grid-form oc-set-form" method="post" action="/r/${esc(room.slug)}/settings">
<label>Name <input name="name" required minlength="3" maxlength="40" value="${esc(room.name)}"></label>
<label>Topic <input name="topic" maxlength="200" value="${esc(room.topic || '')}"></label>
<label>Who can read <select name="visibility"><option value="public"${room.visibility === 'public' ? ' selected' : ''}>Anyone (public)</option><option value="private"${room.visibility === 'private' ? ' selected' : ''}>Members only (private)</option></select></label>
${room.kind === 'call' ? `<label>People who join <select name="join_role">${rooms.JOIN_ROLES_CALL.map((r) => `<option value="${r}"${r === addRole ? ' selected' : ''}>${{ speaker: 'can talk (speakers)', participant: 'listen and write (participants)', viewer: 'listen and read (viewers)' }[r]}</option>`).join('')}</select></label>` : ''}
<label>Slow mode: seconds between messages (0 is off) <input name="slow_seconds" type="number" min="0" max="600" value="${Number(room.slow_seconds) || 0}"></label>
<input type="hidden" name="has_ai_insight" value="1"><label class="oc-set-row oc-set-inline"><span class="oc-set-text">AI insight<small>An overview and timeline of this room, written for someone arriving now. Only messages from people who allowed AI use of them are read; a private room is off until you turn this on.</small></span><input type="checkbox" class="oc-switch" name="ai_insight" value="1"${rooms.insightOn(room) ? ' checked' : ''}></label>
${room.slug !== 'staff' && (room.kind || 'community') === 'community' && Number(room.assistant) !== 1 ? `<input type="hidden" name="has_workspace" value="1"><label class="oc-set-row oc-set-inline"><span class="oc-set-text">Work together here<small>A work queue beside the conversation, alerts from other systems and a shared screen</small></span><input type="checkbox" class="oc-switch" name="workspace" value="1"${rooms.isWorkspace(room) ? ' checked' : ''}></label>` : ''}
${rooms.isWorkspace(room) ? `<label>Shared screen <input name="screen_url" type="url" value="${esc(room.screen_url || '')}" placeholder="https://openvibe.bot/screen/…"> <span class="oc-muted oc-small">A screen share link from OpenVibe.Bot (a computer's owner makes it on its screen page). Members see the screen beside the conversation; with a "use" link they can click and type on it. Empty: no screen.</span></label>` : ''}
<p><button type="submit">Save</button></p></form>
<p><a href="/r/${esc(room.slug)}/memory">What this room remembers</a> <span class="oc-muted oc-small">— the notes the AI keeps between summaries; you can correct or remove them.</span></p></section>` : ''}
${can.moderate ? `<section class="oc-set"><h2>Link previews</h2><form class="oc-form oc-set-form" method="post" action="/r/${esc(room.slug)}/link-previews">
<input type="hidden" name="has_link_previews" value="1"><label class="oc-set-row oc-set-inline"><span class="oc-set-text">Cards under a message<small>When a message carries a web address, a card under it shows the page. Off: nothing is fetched for this room, and no cards are shown.</small></span><input type="checkbox" class="oc-switch" name="link_previews" value="1"${room.link_previews !== false ? ' checked' : ''}></label>
<p><button type="submit">Save</button></p></form></section>` : ''}
<section class="oc-set" aria-labelledby="oc-members-h"><h2 id="oc-members-h">Members <span class="oc-count">${members.length}</span></h2>
<p class="oc-muted oc-set-note">${esc(roleHelp(room.kind))}</p>
<form class="oc-find oc-find-inset" method="post" action="/r/${esc(room.slug)}/members">${IC.plus}<label for="oc-invite" class="oc-sr">Add someone by their username</label><input id="oc-invite" name="username" required pattern="[A-Za-z0-9_]{3,24}" placeholder="Add by username" autocomplete="off"><select name="role" aria-label="Their role">${choices.filter((r) => r !== 'none' && r !== 'blocked').map((r) => roleOption(r, addRole)).join('')}</select><button type="submit" class="oc-send" aria-label="Add" title="Add">${IC.send}</button></form>
<p class="oc-muted oc-members-online">${online} online</p>
<ul class="oc-list oc-list-flush">${members.map(memberRow).join('')}</ul>
</section>
${hookSection}
${can.manage && await require('./room-embed-pages').embeddable(room) ? `<details class="oc-card oc-fold" id="oc-embed"><summary><span>Put this room on your site</span>${IC.chevron}</summary>
<p class="oc-muted oc-small">Anyone can read it there; people sign in with OpenVibe to write, and the room's moderation applies. A chat bubble:</p>
<div class="oc-snip"><button type="button" class="oc-icon-btn" data-oc-copy="#oc-snip-bubble" aria-label="Copy" title="Copy" hidden>${IC.copy}</button><pre class="ib-snippet" tabindex="0" id="oc-snip-bubble"><code>${esc(`<script src="${config.web.baseUrl}/widget.js" data-room="${room.slug}" async></script>`)}</code></pre></div>
<p class="oc-muted oc-small">Or in a part of your page (an element with id="chat"):</p>
<div class="oc-snip"><button type="button" class="oc-icon-btn" data-oc-copy="#oc-snip-inline" aria-label="Copy" title="Copy" hidden>${IC.copy}</button><pre class="ib-snippet" tabindex="0" id="oc-snip-inline"><code>${esc(`<script src="${config.web.baseUrl}/widget.js" data-room="${room.slug}" data-target="#chat" data-height="520" async></script>`)}</code></pre></div></details>` : ''}
${aiSection}
${attachList}`),
        });
    });

    // ── What this room remembers (plan 2026-11-10, part 3): the summariser's shared notes, with where each
    // one came from, a moderator's correction/removal and a person's own "forget mine". Plain markup. ──
    router.get('/r/:slug/memory', async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || Number(room.assistant) === 1) return res.redirect(303, '/rooms');
        const can = await rooms.access(room, actor.user);
        if (!can.read || (!can.role && !can.moderate)) return res.redirect(303, '/rooms');
        const memory = require('../rooms/memory');
        const entries = await memory.forRoom(room, { subject: actor.user.subject_id || null });
        const saved = req.query.saved ? notice('ok', 'Saved.') : '';
        const error = req.query.error ? notice('error', String(req.query.error).slice(0, 200)) : '';
        const mineServers = (await require('../rooms/servers').list(actor.user)).mine;
        const listed = await rooms.list(actor.user);
        const dmUnread = await require('../chat/dm').getTotalUnread(actor.user.id);
        const kindOptions = (cur) => ['topic', 'fact', 'decision', 'request'].map((k) => `<option value="${k}"${k === cur ? ' selected' : ''}>${k}</option>`).join('');
        const entryView = (e) => `<li class="oc-card oc-memory-entry">
<details class="oc-fold"><summary><span><span class="oc-badge">${esc(e.kind)}</span> ${esc(e.text)} <span class="oc-muted oc-small">${Number(e.confidence) || 0}% · learned ${esc(ui.when(e.learned_at).text || '')}</span></span>${IC.chevron}</summary>
${e.sources.length ? `<ul class="oc-muted oc-small">${e.sources.map((m) => `<li><strong>${esc(m.author)}</strong> <time>${esc(ui.when(m.at).text || '')}</time>: ${esc(m.text)}</li>`).join('')}</ul>` : '<p class="oc-muted oc-small">Its source messages are gone.</p>'}
${can.moderate ? `<form class="oc-form oc-grid-form" method="post" action="/r/${esc(room.slug)}/memory/${Number(e.id)}/edit">
<label>Words <input name="text" maxlength="400" value="${esc(e.text)}"></label>
<label>Kind <select name="kind">${kindOptions(e.kind)}</select></label>
<label>Confidence <input name="confidence" type="number" min="0" max="100" value="${Number(e.confidence) || 0}"></label>
<button type="submit">Save</button></form>
<form class="oc-inline" method="post" action="/r/${esc(room.slug)}/memory/${Number(e.id)}/remove"><button type="submit" class="oc-pill oc-pill-danger">${IC.trash}<span>Remove</span></button></form>`
: e.mine ? `<form class="oc-inline" method="post" action="/r/${esc(room.slug)}/memory/${Number(e.id)}/remove"><button type="submit" class="oc-link">Remove this (it came from my messages)</button></form>` : ''}
</details></li>`;
        const addForm = can.moderate ? `<section class="oc-set"><h2>Add something it should remember</h2><form class="oc-form oc-grid-form" method="post" action="/r/${esc(room.slug)}/memory">
<label>What <input name="text" required minlength="3" maxlength="400" placeholder="The stream is on Fridays"></label>
<label>Kind <select name="kind">${kindOptions('fact')}</select></label>
<label>Confidence <input name="confidence" type="number" min="0" max="100" value="80"></label>
<button type="submit">Add</button></form></section>` : '';
        const forgetMine = entries.some((e) => e.mine) ? `<form class="oc-inline" method="post" action="/r/${esc(room.slug)}/memory/forget-mine"><button type="submit" class="oc-link">Forget everything learned from my messages in this room</button></form>` : '';
        const body = shell.shell({
            rail: shell.rail({ dmUnread, servers: shell.railServers(mineServers) }),
            side: shell.sideRooms({
                mine: listed.mine.map((r) => ({ slug: r.slug, name: r.name, unread: r.unread, private: r.visibility === 'private', current: r.slug === room.slug })),
                public: listed.public.map((r) => ({ slug: r.slug, name: r.name, unread: r.unread, private: r.visibility === 'private', current: r.slug === room.slug })),
                you: { name: actor.user.display_name || actor.user.username, status: 'Online', avatarUrl: actor.user.avatar_url || '' },
            }),
            sideLabel: 'Rooms',
            main: `${ui.head({ title: 'What this room remembers', sub: room.name, back: { href: `/r/${room.slug}`, label: 'Back to the room' } })}${saved}${error}
<p class="oc-muted">The notes the AI keeps about this room between summaries: running topics, standing facts, decisions and asks, each with the messages it came from. A moderator corrects or removes any; anyone can remove what was learned from their own messages.</p>
${forgetMine}
${addForm}
${entries.length ? `<ul class="oc-list">${entries.map(entryView).join('')}</ul>` : '<p class="oc-muted">Nothing yet. The notes build up as the room talks and the summariser runs.</p>'}`,
            mainLabel: 'What this room remembers',
        });
        await page(req, res, 200, {
            actor, title: `What ${room.name} remembers`, path: `/r/${room.slug}/memory`, active: 'rooms', robots: 'noindex, nofollow', shell: true, footer: 'none',
            body,
        });
    });

    router.post('/r/:slug/memory', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/memory`;
        if (!(await rooms.access(room, actor.user)).moderate) return res.redirect(303, `/r/${room.slug}/memory?error=${encodeURIComponent('Only a moderator adds to the room\'s memory')}`);
        const b = req.body || {};
        await require('../rooms/memory').add(room, actor.user, { text: b.text, kind: b.kind, confidence: b.confidence });
        return res.redirect(303, `/r/${room.slug}/memory?saved=1`);
    }));

    router.post('/r/:slug/memory/:id/edit', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/memory`;
        if (!(await rooms.access(room, actor.user)).moderate) return res.redirect(303, `/r/${room.slug}/memory?error=${encodeURIComponent('Only a moderator corrects the room\'s memory')}`);
        const b = req.body || {};
        await require('../rooms/memory').correct(room, actor.user, Number(req.params.id), { text: b.text, kind: b.kind, confidence: b.confidence });
        return res.redirect(303, `/r/${room.slug}/memory?saved=1`);
    }));

    router.post('/r/:slug/memory/:id/remove', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/memory`;
        const can = await rooms.access(room, actor.user);
        await require('../rooms/memory').remove(room, actor.user, Number(req.params.id), { canModerate: !!can.moderate });
        return res.redirect(303, `/r/${room.slug}/memory?saved=1`);
    }));

    router.post('/r/:slug/memory/forget-mine', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/memory`;
        await require('../rooms/memory').removeMine(room, actor.user.subject_id);
        return res.redirect(303, `/r/${room.slug}/memory?saved=1`);
    }));

    function roleHelp(kind) {
        if (kind === 'call') return 'Speakers, moderators and the owner talk in the call; participants listen and write in the chat; viewers listen and read.';
        if (kind === 'system') return 'Only the owner and moderators post; everyone else reads (viewers).';
        return 'Members write; viewers only read; moderators delete messages and manage members.';
    }

    router.post('/r/:slug/settings', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/settings`;
        const b = req.body || {};
        const workspace = b.has_workspace ? [].concat(b.workspace || []).includes('1') : undefined;
        const updated = await rooms.update(room, actor.user, { name: b.name, topic: b.topic, visibility: b.visibility, slow_seconds: b.slow_seconds === undefined ? undefined : Number(b.slow_seconds), join_role: room.kind === 'call' ? b.join_role : undefined,
            ...(workspace !== undefined ? { workspace } : {}),
            ...(b.has_ai_insight ? { ai_insight: b.ai_insight === '1' } : {}),
            ...(rooms.isWorkspace(room) && b.screen_url !== undefined ? { screen_url: b.screen_url } : {}) });
        // A room that just became a workspace gets Vibe, who runs and announces its work, when it has room for one more.
        if (workspace && !rooms.isWorkspace(room) && updated.workspace && aiMembers.enabled()) {
            const ais = await aiMembers.list(room);
            if (!ais.some((a) => a.handle === 'vibe') && ais.length < aiMembers.MAX_PER_ROOM) {
                const can = await rooms.access(room, actor.user);
                await aiMembers.add(room, actor.user, can, { name: 'Vibe', persona: VIBE_IN_ROOMS }).catch(() => null);
            }
        }
        await applyRoomChange(room);
        res.redirect(303, `/r/${room.slug}/settings?saved=1`);
    }));

    router.post('/r/:slug/hooks', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/settings`;
        let made;
        try { made = await roomHooks.create(room, actor.user, { label: req.body && req.body.label, queue_kind: (req.body && req.body.queue_kind) || null }); } catch (err) {
            if (err instanceof roomHooks.HookError) return res.redirect(303, `/r/${room.slug}/settings?error=${encodeURIComponent(err.message)}#oc-hooks`);
            throw err;
        }
        const address = `${config.web.baseUrl}/api/chat/hooks/${made.hook.id}`;
        res.set('Cache-Control', 'no-store');
        await page(req, res, 200, {
            actor, title: `${room.name}: new hook`, path: req.path, active: 'rooms', robots: 'noindex, nofollow',
            body: `<p><a href="/r/${esc(room.slug)}/settings#oc-hooks">${ICONS.back} Room settings</a></p><h1>Hook "${esc(made.hook.label)}" is ready</h1>
${notice('ok', 'Copy the secret now: it is not shown again. Anyone with the address and the secret can post in the room.')}
<label class="oc-form">Address <input readonly value="${esc(address)}"></label>
<label class="oc-form">Secret <input readonly value="${esc(made.secret)}"></label>
<h2>From OpenVibe.Watch</h2>
<ol><li>On openvibe.services, open your project's Secrets page, save the secret (for example as <code>staff_room_hook</code>) and grant it to <code>watch</code>.</li>
<li>On the watch, add a webhook action to the address above, with that secret as its <code>secret_ref</code> (the watch names the project).</li>
<li>Each time the watch fires, Vibe says so here${made.hook.queue_kind ? `, and a ${esc(made.hook.queue_kind)} task joins the queue for you` : ''}.</li></ol>
<h2>From anything else</h2>
<p>POST JSON (<code>{"text": "…"}</code>, or an OpenVibe event <code>{"event": {"type", "data"}}</code>) signed like an OpenVibe.Events delivery: <code>openvibe-sdk/events</code> <code>signDeliveryHeaders(body, secret)</code> gives the headers.</p>`,
        });
    }));
    router.post('/r/:slug/hooks/:id/delete', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        try { await roomHooks.remove(room, actor.user, req.params.id); } catch (err) {
            if (err instanceof roomHooks.HookError) return res.redirect(303, `/r/${room.slug}/settings?error=${encodeURIComponent(err.message)}#oc-hooks`);
            throw err;
        }
        res.redirect(303, `/r/${room.slug}/settings?saved=1#oc-hooks`);
    }));

    router.post('/r/:slug/members', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/settings`;
        const name = String((req.body && req.body.username) || '').trim();
        const target = await require('../chat/references').one(name, req.body?.subject);
        if (!target) return res.redirect(303, `/r/${room.slug}/settings?error=${encodeURIComponent(`Nobody called ${name.slice(0, 24)} on OpenVibe`)}`);
        const role = await rooms.setRole(room, actor.user, target.id, String((req.body && req.body.role) || rooms.joinRoleOf(room)));
        if (role === 'blocked' || (room.visibility === 'private' && role === 'none')) require('../chat/chat-server').removeFromRoom(room.id, target.id);
        await applyRoomChange(room);
        res.redirect(303, `/r/${room.slug}/settings?saved=1`);
    }));

    // ── AI members: add, change, remove (the room's managers; server/rooms/ai-members.js decides) ──
    const aiMemberForm = (fn) => roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/settings`;
        try {
            await fn(room, actor, await rooms.access(room, actor.user), req.body || {}, req);
        } catch (err) {
            if (err instanceof aiMembers.AiMemberError) return res.redirect(303, `/r/${room.slug}/settings?error=${encodeURIComponent(err.message)}#oc-ai`);
            throw err;
        }
        res.redirect(303, `/r/${room.slug}/settings?saved=1`);
    });
    router.post('/r/:slug/ai-members', formLimit, sameSite, aiMemberForm(async (room, actor, can, b) => { await aiMembers.add(room, actor.user, can, { name: b.name, persona: b.persona, memory: b.memory, engine: b.engine, actor_agent_id: b.actor_agent_id }); }));
    router.post('/r/:slug/ai-members/:id', formLimit, sameSite, aiMemberForm(async (room, actor, can, b, req) => { await aiMembers.update(room, can, req.params.id, { name: b.name, persona: b.persona, memory: b.memory, enabled: b.enabled === '1', engine: b.engine }, actor.user); }));
    router.post('/r/:slug/ai-members/:id/delete', formLimit, sameSite, aiMemberForm(async (room, actor, can, b, req) => { await aiMembers.remove(room, can, req.params.id); }));

    router.post('/r/:slug/attachments/:service/:resource/detach', formLimit, sameSite, roomsOrError(async (req, res) => {
        const actor = await needUser(req, res); if (!actor) return;
        const room = await rooms.bySlug(req.params.slug);
        if (!room || !(await rooms.access(room, actor.user)).read) return res.redirect(303, '/rooms');
        req.roomBack = `/r/${room.slug}/settings`;
        await rooms.detach(room, actor.user, req.params.service, req.params.resource);
        res.redirect(303, `/r/${room.slug}/settings?saved=1`);
    }));

    // ── What shipped, robots, sitemap ──
    // ── Servers (server/rooms/servers.js): text and voice channels, roles, invites ──
    require('./vibe-pages').mountVibePages(router, { page, viewerOf, needUser, sameSite, formLimit, notice });
    require('./persona-admin').mountPersonaAdmin(router, { page, needUser, sameSite, formLimit, notice });
    require('./inbox-pages').mountInboxPages(router, { page, viewerOf, needUser, sameSite, formLimit, notice, config });
    require('./room-embed-pages').mountRoomEmbedPages(router, { viewerOf, sameSite, config });
    require('./app-embed-pages').mountAppEmbedPages(router, { viewerOf, config });
    // ── A Live channel's chat room, built to be framed (M8-PIPCHAT): the shared mini-player (overlay.js)
    // opens this page in its side sheet on any OpenVibe site, through ov-chat-embed's bootstrap, which signs
    // the frame in with the framing site's Network token and points frame-ancestors at that site alone
    // (page()'s embedded branch above). The room is the channel room Live's client joins on /ws/chat by
    // streamer (`join {channel}` — chat-server.js), so the player and the channel popout share one room.
    // Signed out it is read-only: history without a composer.
    router.get('/channel/:username', async (req, res, next) => {
        try {
            const username = String(req.params.username || '');
            if (!/^[A-Za-z0-9._-]{1,80}$/.test(username)) return res.status(404).type('text').send('No such channel');
            // The regular channel resolver (chat-server.js's _channelOwnerByName): a cold but valid
            // channel — its owner not yet in this projection — resolves through Live instead of 404ing.
            const owner = await ctx.ensureUserByUsername(username).catch(() => null);
            if (!owner || !owner.id) return res.status(404).type('text').send('No such channel');
            const actor = await viewerOf(req).catch(() => null);
            const me = actor && actor.kind === 'user' ? actor.user : null;
            const { visibleChannelRows, channelStream, seesEverySlot } = require('../chat/channel-history');
            const reader = { every: await seesEverySlot(me, owner.id).catch(() => false) };
            const [rows, liveRow] = await Promise.all([
                historyStore.page(`channel:${owner.id}`, { limit: 50, fresh: true, reader })
                    .then(({ messages }) => visibleChannelRows(me, messages)).catch(() => []),
                channelStream(owner.id).catch(() => null),
            ]);
            const name = owner.display_name || owner.username;
            const avatar = ui.initials(name, null, { large: true, avatarUrl: owner.avatar_url || '' });
            // Disabled in the served HTML too: Send arms only when the socket confirms auth+room
            // (channel-embed.js), so even before/without JS the box cannot send as the wrong person.
            const composer = me
                ? shell.composer({ action: req.path, label: `Message ${name}`, placeholder: `Message ${name}…`, disabled: true })
                : `<p class="oc-muted oc-channel-signin">Sign in to chat in ${esc(name)}'s channel. <a href="/auth/login?next=${encodeURIComponent(req.path)}">Sign in</a></p>`;
            await page(req, res, 200, {
                actor, shell: true, title: `${name} — channel chat`, path: req.path, robots: 'noindex, nofollow', script: false, footer: 'none', relayLines: true, scripts: ['relay-platforms.js', 'channel-embed.js'],
                page: { view: 'channel', channel: owner.username, channelUserId: owner.id, subjectId: owner.subject_id || null, communityUrl: config.web.communityUrl, streamId: liveRow && liveRow.is_live ? liveRow.id : null, me: me ? me.id : null },
                body: `<div class="oc-channel-page">${shell.shell({
                    side: '<button type="button" class="oc-channel-return" data-oc-panel="main">Back to channel chat</button>' + shell.sideHome({ dms: [], friends: null, requests: null, you: me ? { name: me.display_name || me.username, status: 'Online', avatarUrl: me.avatar_url || '' } : null }),
                    sideLabel: 'Home',
                    main: `${ui.head({ title: `<span${nameAttr({ subject: owner.subject_id }, owner.username)}>${esc(name)}</span>`, sub: liveRow && liveRow.is_live ? '<span id="oc-channel-status">Live now</span>' : `<span id="oc-channel-status">@${esc(owner.username)}</span>`, avatar, actions: ['<button type="button" class="oc-button oc-tolist oc-channel-nav" data-oc-panel="side" aria-expanded="false">All chats</button>'], cls: 'oc-dm-head' })}
<ol class="oc-feed oc-room-feed" id="oc-feed" aria-live="polite" aria-label="Channel chat">${rows.slice().reverse().map((m) => globalMessage(m, { typed: true })).join('\n') || '<li class="oc-empty oc-muted">No messages yet.</li>'}</ol>
<p class="oc-muted oc-channel-note" id="oc-channel-note" role="status" hidden></p>
${composer}`,
                    mainLabel: `${name} channel chat`,
                })}</div>`,
            });
        } catch (err) { next(err); }
    });
    require('./developer-pages').mountDeveloperPages(router, { page, config });
    require('./feed-pages').mountFeedPages(router, { page, needUser, sameSite, formLimit, notice, config });
    require('./server-pages').mountServerPages(router, { page, needUser, viewerOf, sameSite, formLimit, notice, roomMessage, callPanel, applyRoomChange, pictureComposer, config });

    router.get('/updates', async (req, res) => await page(req, res, 200, {
        title: `What shipped on ${SITE_NAME} and Party`, path: '/updates', robots: 'index, follow',
        body: frame.updatesBody({ service: 'chat', siteName: `${SITE_NAME} and Party` }) + `<script src="${ovServe.url('shipped.js')}" defer></script>`,
    }));
    // ── Terms, privacy and DMCA for this site (openvibe-shared/legal): the Frame's footer links them here ──
    router.get(require('openvibe-shared/legal').PATHS, legalPages());
    // ── robots.txt, llms.txt, sitemap.xml: server/web/discovery.js, the shared SEO kit ──
    router.use(createDiscoveryRoutes({ config }));

    // ── Nothing here: a browser asking for a page gets the site's 404 page (the browser check found
    // JSON). The API, /internal/, /ws/ and any client not asking for HTML keep the JSON 404 that
    // server/app.js answers after this router.
    router.use(async (req, res, next) => {
        if ((req.method !== 'GET' && req.method !== 'HEAD') || /^\/(api|internal|ws)(\/|$)/.test(req.path)
            || String(req.path || '').startsWith('/.well-known/')
            || !/\btext\/html\b/.test(req.get('accept') || '')) return next();
        try {
            // The shared not-found card (12-13, the owner, of a not-found page on a phone: "the button styles are lame, need
            // icons, and the overall layout and design for these kinda pages needs overhaul").
            const kit = require('openvibe-shared/kit');
            await page(req, res, 404, {
                title: 'Page not found', path: req.path, robots: 'noindex', kit: true,
                body: kit.gone({
                    status: 404, title: 'Page not found', icon: 'link-off',
                    text: `There is no page at ${req.path.slice(0, 120)}. It may have moved, or the link may be wrong.`,
                    actions: [{ href: '/', label: 'Global chat', icon: 'chat' }, { href: '/rooms', label: 'Rooms', icon: 'list' }, { href: '/messages', label: 'Messages', icon: 'user' }],
                    report: { href: 'https://openvibe.help/tickets/new?site=openvibe.chat', label: 'Report a broken link' },
                }),
            });
        } catch (err) { next(err); }
    });

    return router;
}

module.exports = { createWebRoutes, apiBridge, globalMessage, dmMessage, linkify, nameFxClass, hatHtml, viewerOf };
