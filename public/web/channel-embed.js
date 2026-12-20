/* channel-embed.js — the live half of /embed/channel/:username (M8-PIPCHAT): join the channel's room on
   /ws/chat the way Live's client does (join by channel name, chat-server.js), append what arrives, and send
   the shared composer's words into the same room. The page without this file is the server-rendered history,
   read-only when signed out. User text is always set with textContent, never parsed as HTML. */
(function () {
    'use strict';
    var cfg = (window.__OV_PAGE && window.__OV_PAGE.chat) || {};
    if (!cfg.channel) return;
    var feed = document.getElementById('oc-feed');
    var form = document.getElementById('oc-compose');
    var input = document.getElementById('oc-input');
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
        li.appendChild(el('span', 'oc-text', String(m.message || '')));
        return li;
    }
    function nearBottom() { return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160; }
    function appendRow(m) {
        var id = String(m.id || 0);
        if (id !== '0' && feed.querySelector('[data-id="' + id + '"]')) return;
        var empty = feed.querySelector('.oc-empty');
        if (empty) empty.remove();
        var stick = nearBottom();
        feed.appendChild(rowFor(m));
        if (stick) feed.scrollTop = feed.scrollHeight;
    }

    var ws = null, retry = null;
    function connect() {
        if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
        ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
        ws.onopen = function () {
            ws.send(JSON.stringify({ type: 'join', channel: cfg.channel, token: sessionToken() }));
        };
        ws.onmessage = function (ev) {
            var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
            if (!m || typeof m !== 'object') return;
            if (m.type === 'auth') {
                if (!m.authenticated && form) {
                    // The cookie sign-in did not hold on the socket: stay read-only rather than send as a guest.
                    form.hidden = true;
                    showNote('Sign in to chat here.');
                }
                return;
            }
            if (m.type === 'chat') {
                if (m.channel_user_id != null && cfg.channelUserId != null && Number(m.channel_user_id) !== Number(cfg.channelUserId)) return;
                appendRow(m);
                return;
            }
            if (m.type === 'chat_edited' && m.id) {
                var li = feed.querySelector('[data-id="' + m.id + '"] .oc-text');
                if (li && typeof m.message === 'string') li.textContent = m.message;
                return;
            }
            if (m.type === 'delete-messages') {
                (m.ids || (m.id ? [m.id] : [])).forEach(function (id) {
                    var row = feed.querySelector('[data-id="' + id + '"]');
                    if (row) row.remove();
                });
                return;
            }
            if ((m.type === 'error' || m.type === 'notice') && m.message) showNote(String(m.message));
        };
        ws.onclose = function () {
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
            var text = input.value.trim();
            if (!text) return;
            if (!ws || ws.readyState !== 1) { showNote('Still connecting — try again in a moment.'); return; }
            ws.send(JSON.stringify({ type: 'chat', message: text }));
            input.value = '';
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.focus();
        }, true);
    }
    connect();
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && (!ws || ws.readyState > 1)) connect(); });
})();
