/* channel-embed.js — the live half of /channel/:username (M8-PIPCHAT): join the channel's room on
   /ws/chat the way Live's client does (join by channel name, chat-server.js), append what arrives, and send
   the shared composer's words into the same room. The page without this file is the server-rendered history,
   read-only when signed out. User text is always set with textContent, never parsed as HTML.
   Review round (12-20): sending waits for the socket's confirmed auth for THIS channel (the join's auth
   reply arrives only after the server has put the socket in the room), the active stream id rides the
   join and is re-joined on `stream_changed` (live<->offline swaps keep one room, the draft and the
   scrollback — Live chat.js's rejoin), a typed draft stays put until the room echoes it or refuses it,
   edit frames carry the edited row as an object, and the newest lines start on screen. */
(function () {
    'use strict';
    var cfg = (window.__OV_PAGE && window.__OV_PAGE.chat) || {};
    if (!cfg.channel) return;
    var feed = document.getElementById('oc-feed');
    var form = document.getElementById('oc-compose');
    // The shared composer (ov-composer) may replace #oc-input with its own element after this script
    // runs, copying its disabled state: always re-query by id instead of holding the first node.
    var inputEl = () => document.getElementById('oc-input');
    var input = inputEl();
    var note = document.getElementById('oc-channel-note');
    if (!feed) return;

    function sessionToken() {
        var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || '');
        return m ? decodeURIComponent(m[1]) : undefined;
    }
    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    var noteTimer = 0;
    function showNote(text) {
        if (!note) return;
        note.textContent = text;
        note.hidden = false;
        window.clearTimeout(noteTimer);
        noteTimer = window.setTimeout(() => { note.hidden = true; }, 6000);
    }
    function clock(iso) {
        var d = new Date(iso || Date.now());
        return isNaN(d.getTime()) ? '' : String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    // ||Spoilers|| render masked exactly like the main chat client (chat.js textWithLinks): the hidden
    // part in a span.oc-spoiler, revealed on click/keyboard — on new rows and on edits alike.
    function fillText(parent, text) {
        parent.textContent = '';
        var raw = String(text || ''), sre = /\|\|([\s\S]+?)\|\|/g, last = 0, m;
        while ((m = sre.exec(raw))) {
            if (!m[1].trim()) continue;
            parent.appendChild(document.createTextNode(raw.slice(last, m.index)));
            var s = el('span', 'oc-spoiler');
            s.tabIndex = 0; s.setAttribute('role', 'button'); s.setAttribute('aria-label', 'Spoiler, select to show');
            s.appendChild(document.createTextNode(m[1]));
            parent.appendChild(s);
            last = m.index + m[0].length;
        }
        parent.appendChild(document.createTextNode(raw.slice(last)));
    }
    function reveal(e) {
        var s = e.target && e.target.closest ? e.target.closest('.oc-spoiler:not(.revealed)') : null;
        if (!s || (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ')) return;
        e.preventDefault(); e.stopPropagation();
        s.classList.add('revealed'); s.removeAttribute('role'); s.removeAttribute('aria-label');
        s.removeAttribute('tabindex');
    }
    document.addEventListener('click', reveal, true);
    document.addEventListener('keydown', reveal, true);
    function rowFor(m) {
        var li = el('li', 'oc-msg');
        li.dataset.id = String(m.id || 0);
        li.dataset.user = String(m.user_id || 0);
        var time = el('time', 'oc-time', clock(m.timestamp));
        if (m.timestamp) time.dateTime = String(m.timestamp);
        li.appendChild(time);
        li.appendChild(document.createTextNode(' '));
        li.appendChild(el('span', 'oc-name', m.display_name || m.core_username || m.username || m.anon_id || 'someone'));
        li.appendChild(document.createTextNode(' '));
        var body = el('span', 'oc-text');
        fillText(body, String(m.message || ''));
        li.appendChild(body);
        return li;
    }
    function nearBottom() { return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160; }
    function mine(m) { return cfg.me != null && m.user_id != null && Number(m.user_id) === Number(cfg.me); }
    function appendRow(m) {
        var id = String(m.id || 0);
        if (id !== '0' && feed.querySelector('[data-id="' + id + '"]')) return;
        var empty = feed.querySelector('.oc-empty');
        if (empty) empty.remove();
        var stick = nearBottom() || mine(m);
        feed.appendChild(rowFor(m));
        if (stick) feed.scrollTop = feed.scrollHeight;
    }

    // Sending is armed only by the join's auth reply: the server sends it after the socket is in the
    // intended channel room, authenticated as this person — before that a send could land as a guest
    // or not land at all, with the words already cleared.
    var confirmed = false;
    function setControls(on) {
        var cur = inputEl(); if (cur) cur.disabled = !on;
        if (form) form.querySelectorAll('button').forEach((b) => { b.disabled = !on; });
    }
    if (form) setControls(false);

    // The draft stays in the input until the room echoes it back (or refuses it): a refused or lost
    // send never eats what the person typed.
    var pending = null, pendingTimer = 0;
    // The room echoes the server's normalized text (trimmed, whitespace-collapsed), not always the
    // exact bytes typed: settle on the normalized comparison, and clear only what is still there.
    var norm = (v) => String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
    function settlePending(sent) {
        if (!pending) return;
        var p = pending; pending = null;
        window.clearTimeout(pendingTimer);
        var cur2 = inputEl();
        if (sent && cur2 && norm(cur2.value) === norm(p.text)) {
            cur2.value = '';
            cur2.dispatchEvent(new Event('input', { bubbles: true }));
        }
    }

    function joinMsg() {
        var m = { type: 'join', channel: cfg.channel, token: sessionToken() };
        if (cfg.channelUserId != null) m.channelUserId = cfg.channelUserId;
        if (cfg.streamId != null) m.streamId = cfg.streamId;
        return JSON.stringify(m);
    }

    // Missed history on reconnect: the socket only streams from the join on, so a drop silently loses
    // lines said while away. On every join after the first, backfill from the channel history API
    // (server-filtered like the page) and append what's missing (dedupe by id in appendRow).
    var joinedOnce = false;
    function backfill() {
        if (!cfg.subjectId) return;
        fetch('/api/chat/channel/by-subject/' + encodeURIComponent(cfg.subjectId) + '/history?limit=50', { credentials: 'same-origin' })
            .then((r) => (r.ok ? r.json() : null))
            .then((out) => {
                var rows = (out && out.messages) || [];
                rows.slice().reverse().forEach(function (m) {
                    if (m.channel_user_id != null && cfg.channelUserId != null && Number(m.channel_user_id) !== Number(cfg.channelUserId)) return;
                    appendRow(m);
                    // A send whose echo was missed in a drop lands here instead of the live handler:
                    // it is accepted, so it settles the pending draft exactly like the live echo does.
                    if (pending && mine(m) && norm(m.message) === norm(pending.text)) settlePending(true);
                });
            })
            .catch(() => { /* the next reconnect tries again */ });
    }
    var ws = null, retry = null;
    function connect() {
        if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
        ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
        ws.onopen = function () { ws.send(joinMsg()); if (joinedOnce) backfill(); joinedOnce = true; };
        ws.onmessage = function (ev) {
            var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
            if (!m || typeof m !== 'object') return;
            if (m.type === 'auth') {
                if (m.authenticated && cfg.me != null && m.user_id != null && Number(m.user_id) !== Number(cfg.me)) {
                    // Authenticated as someone else than the page was rendered for: not the intended
                    // sign-in for this room — stay read-only rather than send as them.
                    confirmed = false;
                    if (form) form.hidden = true;
                    showNote('Sign in to chat here.');
                    return;
                }
                confirmed = !!m.authenticated;
                if (!m.authenticated && form) {
                    // The cookie sign-in did not hold on the socket: stay read-only rather than send as a guest.
                    form.hidden = true;
                    showNote('Sign in to chat here.');
                } else if (form) setControls(true);
                return;
            }
            if (m.type === 'stream_changed') {
                if (cfg.channelUserId != null && m.channel_user_id != null && Number(m.channel_user_id) !== Number(cfg.channelUserId)) return;
                // Live<->offline swap (or a new live part): rejoin the same socket on the new stream id,
                // keeping the room, the scrollback and the draft — messages now reach the new stream's
                // replay/rewards. Sending re-arms on the new join's auth reply.
                cfg.streamId = m.stream_id || null;
                var st = document.getElementById('oc-channel-status');
                if (st) st.textContent = cfg.streamId ? 'Live now' : '@' + cfg.channel;
                confirmed = false;
                if (form) setControls(false);
                if (ws && ws.readyState === 1) ws.send(joinMsg());
                return;
            }
            if (m.type === 'chat') {
                if (m.channel_user_id != null && cfg.channelUserId != null && Number(m.channel_user_id) !== Number(cfg.channelUserId)) return;
                appendRow(m);
                if (pending && mine(m) && norm(m.message) === norm(pending.text)) settlePending(true);
                return;
            }
            if (m.type === 'chat_edited' && m.id) {
                // The edit frame carries the edited row as an object (chat/routes.js PATCH), sometimes as text.
                var txt = typeof m.message === 'string' ? m.message : (m.message && typeof m.message.message === 'string' ? m.message.message : null);
                var liText = feed.querySelector('[data-id="' + m.id + '"] .oc-text');
                if (liText && txt != null) fillText(liText, txt);
                return;
            }
            if (m.type === 'delete-messages') {
                (m.ids || (m.id ? [m.id] : [])).forEach(function (id) {
                    var row = feed.querySelector('[data-id="' + id + '"]');
                    if (row) row.remove();
                });
                return;
            }
            // Actual refusals: the server answers a refused send privately as system/error (banned,
            // slowmode and sub-only rules, too long, links off — chat-server.js _chatRulesBlock and
            // friends). While a draft is pending, show that reason verbatim and keep the words.
            // Only 'error' settles the pending send as failed: a system/notice frame is ambiguous — the
            // first-chat welcome is broadcast as system BEFORE the echo of the accepted line, so settling
            // on it would strand the draft under a landed row. Show the words and keep waiting instead:
            // the echo clears an accepted draft, and the pending timer keeps a refused one's words.
            if ((m.type === 'error' || m.type === 'notice' || m.type === 'system' || m.type === 'slowmode' || m.type === 'subonly') && m.message) {
                var hadPending = !!pending;
                if (hadPending && m.type === 'error') settlePending(false);
                if (hadPending) showNote(String(m.message) + ' Your draft is kept.');
                else if (m.type !== 'system') showNote(String(m.message));
            }
        };
        ws.onclose = function () {
            confirmed = false;
            if (form) setControls(false);
            window.clearTimeout(retry);
            retry = window.setTimeout(connect, 2000);
        };
        ws.onerror = function () { try { ws.close(); } catch (e) { /* the close path reconnects */ } };
    }

    if (form && input) {
        // Capture phase: the shared composer's own submit wiring (composer.js) must not also send this as a
        // room/global post — the channel room is ours to send into, over the socket joined above.
        form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            ev.stopImmediatePropagation();
            var elem = inputEl();
            var text = elem ? elem.value.trim() : '';
            if (!text) return;
            if (!confirmed) { showNote('Still signing you in — your draft is kept.'); return; }
            if (!ws || ws.readyState !== 1) { showNote('Still connecting — your draft is kept.'); return; }
            settlePending(false);
            pending = { text: text };
            ws.send(JSON.stringify({ type: 'chat', message: text }));
            window.clearTimeout(pendingTimer);
            pendingTimer = window.setTimeout(function () {
                if (pending) { pending = null; showNote('That did not reach the room — your words are still here; send again when ready.'); }
            }, 8000);
            if (elem) elem.focus();
        }, true);
    }
    connect();
    // Newest history starts on screen (and stays there while arrivals land at the bottom).
    function toBottom() { feed.scrollTop = feed.scrollHeight; }
    requestAnimationFrame(toBottom);
    window.addEventListener('load', toBottom);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && (!ws || ws.readyState > 1)) connect(); });
})();
