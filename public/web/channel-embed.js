/* Channel chat uses the existing room socket and authoritative history. Sending waits for
   the exact join confirmation; only a private durable receipt confirms a draft. */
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
        try { return m ? decodeURIComponent(m[1]) : undefined; } catch (_) { return undefined; }
    }
    function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
    var noteTimer = 0;
    function pasteAnchor(href) {
        if (typeof href === 'string' && cfg.communityUrl) {
            try {
                var base = new URL(cfg.communityUrl), url = new URL(href);
                var path = base.pathname.replace(/\/+$/, '') + '/p/';
                if (url.protocol === 'https:' && url.origin === base.origin && !url.username && !url.password
                    && !url.search && !url.hash && url.pathname.startsWith(path)
                    && /^[a-z0-9][a-z0-9_-]{0,159}$/i.test(url.pathname.slice(path.length))) {
                    var link = el('a', 'oc-channel-paste', 'Open paste');
                    link.href = url.href; link.target = '_blank'; link.rel = 'noopener';
                    return link;
                }
            } catch (_) { /* Unrecognized paste URL. */ }
        }
        return null;
    }
    function showNote(text, href) {
        if (!note) return;
        note.textContent = text;
        note.hidden = false;
        window.clearTimeout(noteTimer);
        var link = pasteAnchor(href);
        if (link) {
            note.appendChild(document.createTextNode(' '));
            note.appendChild(link);
            return;
        }
        noteTimer = window.setTimeout(() => { note.hidden = true; }, 6000);
    }
    function clock(iso) {
        var d = new Date(iso || Date.now());
        return isNaN(d.getTime()) ? '' : String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
    }
    // Use the same HTTP(S) token rule as the server-rendered channel and normal Chat.
    // Create nodes, never HTML; all other message text stays text.
    function appendLinks(parent, text) {
        var re = /https?:\/\/[^\s<>"']+/g, last = 0, m;
        while ((m = re.exec(text))) {
            if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
            var link = el('a', null, m[0]);
            link.href = m[0]; link.rel = 'nofollow ugc noopener'; link.target = '_blank';
            parent.appendChild(link);
            last = m.index + m[0].length;
        }
        if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
    }
    // ||Spoilers|| render masked exactly like the main chat client (chat.js textWithLinks): the hidden
    // part in a span.oc-spoiler, revealed on click/keyboard — on new rows and on edits alike.
    function fillText(parent, text) {
        parent.textContent = '';
        var raw = String(text || ''), sre = /\|\|([\s\S]+?)\|\|/g, last = 0, m;
        while ((m = sre.exec(raw))) {
            if (!m[1].trim()) continue;
            appendLinks(parent, raw.slice(last, m.index));
            var s = el('span', 'oc-spoiler');
            s.tabIndex = 0; s.setAttribute('role', 'button'); s.setAttribute('aria-label', 'Spoiler, select to show');
            appendLinks(s, m[1]);
            parent.appendChild(s);
            last = m.index + m[0].length;
        }
        appendLinks(parent, raw.slice(last));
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
        if (idOf(m.id)) li.dataset.id = String(m.id);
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
        // The saved and live ingress shapes carry the same system metadata. Do not turn a
        // chatter's arbitrary text into a recording link, or accept non-HTTPS destinations.
        var meta = m.metadata;
        if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (_) { meta = null; } }
        if (m.message_type === 'system' && meta?.kind === 'vod_link' && typeof meta.url === 'string'
            && /^https:\/\/[^\s"'<>]+$/i.test(meta.url)) {
            var watch = el('a', 'oc-ev oc-ev--vod', (meta.title ? String(meta.title).slice(0, 160) + ' · ' : '') + 'Watch');
            watch.href = meta.url; watch.target = '_blank'; watch.rel = 'noopener';
            li.appendChild(document.createTextNode(' ')); li.appendChild(watch);
        }
        if (m.edited_at) markEdited(li, m.edited_at);
        if (m.held && m.held.why) markHeld(li, m.held.why);
        return li;
    }
    // A line Anti-Slur Nudge holds back (server/chat/held-lines.js): only the streamer, their moderators and staff get `held`.
    var HELD_WHY = { word: 'Anti-Slur Nudge', name: 'Anti-Slur Nudge, for the name it was said under', sender: 'Anti-Slur Nudge, they kept trying' };
    function markHeld(li, why) {
        var bar = li.querySelector('.oc-held-bar'); if (bar) bar.remove();
        li.classList.toggle('oc-held', !!why);
        if (li.isConnected && document.documentElement.classList.contains('oc-admin-rows-off')) document.dispatchEvent(new Event('oc-admin-rows'));
        if (!why) return;
        bar = el('div', 'oc-held-bar'); bar.appendChild(el('span', '', 'Viewers do not see this: ' + (HELD_WHY[why] || HELD_WHY.word)));
        [['show', 'Show to everyone'], ['delete', 'Delete']].forEach(function (x) {
            var button = el('button', '', x[1]); button.type = 'button';
            button.addEventListener('click', function () {
                button.disabled = true;
                fetch('/api/chat/held/' + encodeURIComponent(li.dataset.id), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ do: x[0] }) })
                    .then(function (r) { if (!r.ok) throw Error('refused'); if (x[0] === 'delete') li.remove(); else markHeld(li, null); })
                    .catch(function () { button.disabled = false; button.textContent = 'Try again'; });
            });
            bar.appendChild(button);
        });
        li.appendChild(bar);
    }
    function markEdited(row, version) {
        row.dataset.ocEdited = version;
        var label = row.querySelector('.oc-edited');
        if (!label) { label = el('span', 'oc-muted oc-edited'); row.appendChild(label); }
        label.dataset.editedAt = version;
        label.textContent = ' edited · ' + clock(version);
    }
    function nearBottom() { return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 160; }
    function toBottom() { feed.scrollTop = feed.scrollHeight; }
    function same(a, b) { return a != null && b != null && String(a) === String(b); }
    function idOf(value) { var id = String(value == null ? '' : value); return /^[1-9][0-9]*$/.test(id) ? id : ''; }
    function byId(a, b) { return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0); }
    function existing(id) {
        return id && Array.from(feed.children).find((r) => r.dataset.id === id);
    }
    function rowVersion(r) { return r.dataset.ocEdited || r.querySelector('[data-edited-at]')?.dataset.editedAt || ''; }
    function visibleRow(m) {
        return m && !m.is_deleted && Number(m.is_filtered) !== 1 && m.filtered !== true && (!m.auto_delete_at || Date.parse(m.auto_delete_at) > Date.now())
            && (m.channel_user_id == null || same(m.channel_user_id, cfg.channelUserId));
    }
    function emptyMessage(text) {
        var old = feed.querySelector('.oc-empty');
        if (old) old.remove();
        if (text) feed.appendChild(el('li', 'oc-empty oc-muted', text));
    }
    function syncRows(rows) {
        var stick = nearBottom(), old = new Map(), next = new Map();
        for (var row of feed.children) if (idOf(row.dataset.id)) old.set(row.dataset.id, row);
        for (var m of rows) {
            var id = m && idOf(m.id);
            if (!id || !visibleRow(m)) continue;
            var keep = old.get(id);
            // Keep server-rendered decorations/recording cards and revealed spoilers when the
            // authoritative version is unchanged. A removed or changed ID cannot leave stale HTML.
            next.set(id, keep && rowVersion(keep) === String(m.edited_at || '') ? keep : rowFor(m));
        }
        var frag = document.createDocumentFragment();
        for (var id of [...next.keys()].sort(byId)) frag.appendChild(next.get(id));
        feed.replaceChildren(frag);
        if (!next.size) emptyMessage('No messages yet.');
        if (stick) toBottom();
    }
    function isRoomContent(m) {
        return m.type === 'gotti' || (m.type === 'system' && m.kind === 'paste_shared');
    }
    function contentRow(m) {
        if (!same(m.channel_user_id, cfg.channelUserId) || (m.stream_id || null) !== stream) return null;
        var item, row;
        if (m.type === 'gotti') {
            if (typeof m.gif_url !== 'string' || !/^https:\/\/media1\.tenor\.com\/[a-z0-9/_-]+\.gif$/i.test(m.gif_url)) return null;
            item = el('img', 'oc-channel-gif');
            item.alt = 'Gotti GIF'; item.referrerPolicy = 'no-referrer'; item.src = m.gif_url;
            row = rowFor(m);
        } else {
            item = pasteAnchor(m.href);
            if (!item) return null;
            row = rowFor({ ...m, message: 'shared a paste.' });
        }
        var body = row.querySelector('.oc-text');
        body.appendChild(document.createTextNode(' '));
        body.appendChild(item);
        return row;
    }
    function apply(m) {
        var id = idOf(m.id), row = existing(id);
        if (m.type === 'clear') {
            feed.replaceChildren();
            emptyMessage('Chat cleared on this screen.');
        } else if ((isRoomContent(m) || (m.type === 'chat' && (id || m.is_action === true || m.transient_action === true))) && visibleRow(m)) {
            if (row) return; // snapshot already includes this saved line
            var stick = nearBottom() || same(cfg.me, m.user_id), fresh = isRoomContent(m) ? contentRow(m) : rowFor(m);
            if (!fresh) return;
            emptyMessage('');
            var before = id && Array.from(feed.children).find((r) => idOf(r.dataset.id) && byId(id, r.dataset.id) < 0);
            feed.insertBefore(fresh, before || null);
            if (stick) toBottom();
        } else if (m.type === 'chat_edited' && row) {
            var edit = m.message;
            var txt = typeof edit === 'string' ? edit : edit && edit.message;
            var version = String(m.edited_at || (edit && edit.edited_at) || '');
            if (edit && (Number(edit.is_filtered) === 1 || edit.filtered === true)) {
                if (!version || Date.parse(version) >= (Date.parse(rowVersion(row)) || 0)) row.remove();
                if (!feed.querySelector('.oc-msg')) emptyMessage('No messages yet.');
                return;
            }
            var body = row.querySelector('.oc-text');
            if (body && typeof txt === 'string' && (!version || Date.parse(version) >= (Date.parse(rowVersion(row)) || 0))) {
                fillText(body, txt);
                if (version) markEdited(row, version);
            }
        } else if (m.type === 'chat_held' && Array.isArray(m.ids)) {
            m.ids.forEach((v) => { var row = existing(idOf(v)); if (row) markHeld(row, m.why); });
        } else if (m.type === 'delete-messages') {
            var removed = Array.isArray(m.ids) ? m.ids : [m.id];
            removed.forEach((v) => existing(idOf(v))?.remove());
            if (!feed.querySelector('.oc-msg')) emptyMessage('No messages yet.');
        }
    }

    var confirmed = false, roomReady = false, stream = null;
    function setControls(on) {
        var cur = inputEl(); if (cur) cur.disabled = !on;
        if (form) form.querySelectorAll('button').forEach((b) => { b.disabled = !on; });
    }
    function pause() { confirmed = false; roomReady = false; if (form) setControls(false); }
    pause();

    // A draft is a *particular edit*, even if its text is identical to an older message or another
    // draft. A timeout permits a manual retry with the same ID; nothing is automatically resent.
    var pending = null, retryable = null, revision = 0, attempts = 0;
    var pendingTimer = 0, receiptTimer = 0;
    if (form) form.addEventListener('input', (e) => { if (e.target.id === 'oc-input') revision += 1; }, true);
    function sameDraft(p) {
        var cur = inputEl();
        return cur && cur.value === p.raw && revision === p.revision;
    }
    function stopReceipt() { window.clearTimeout(receiptTimer); receiptTimer = 0; }
    function checkReceipt() {
        stopReceipt();
        var target = pending || (retryable && sameDraft(retryable) ? retryable : null);
        if (!target || target.transient || !confirmed || !ws || ws.readyState !== 1 || attempts >= 5) return;
        attempts++;
        ws.send(JSON.stringify({ type: 'channel_receipt', channel_user_id: cfg.channelUserId, send_id: target.id }));
        receiptTimer = window.setTimeout(checkReceipt, 1200);
    }
    function settle(m) {
        var target = pending?.id === m.send_id ? pending : retryable?.id === m.send_id ? retryable : null;
        if (!target || !['sent', 'performed', 'refused', 'uncertain'].includes(m.status)) return;
        if (target === pending) {
            pending = null;
            window.clearTimeout(pendingTimer);
        }
        if (target === retryable) retryable = null;
        if (!pending) stopReceipt();
        if (m.status === 'uncertain') {
            if (sameDraft(target)) retryable = target;
            showNote((typeof m.message === 'string' ? m.message + ' ' : '') +
                'It may already have run. Your draft is kept; edit it to send again.');
        } else if ((m.status === 'sent' && idOf(m.id)) || m.status === 'performed') {
            if (sameDraft(target)) {
                var cur = inputEl();
                cur.value = '';
                cur.dispatchEvent(new Event('input', { bubbles: true }));
                if (note) note.hidden = true;
            }
            if (typeof m.message === 'string') showNote(m.message, m.status === 'performed' ? m.href : null);
        } else {
            // A refusal identifies this attempt, never some unrelated welcome/slow-mode update.
            if (typeof m.message === 'string') showNote(m.message + ' Your draft is kept.');
        }
    }

    var snapshot = null, historyRetry = 0;
    function stopHistory() {
        window.clearTimeout(historyRetry);
        if (snapshot) snapshot.abort.abort();
        snapshot = null;
    }
    function backfill() {
        stopHistory();
        var next = { abort: new AbortController(), events: [] };
        snapshot = next;
        var url = '/api/chat/channel/' + encodeURIComponent(cfg.channelUserId) + '/history?limit=50&snapshot=1';
        if (cfg.me != null) url += '&reader=' + encodeURIComponent(cfg.me);
        fetch(url, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.any([next.abort.signal, AbortSignal.timeout(8000)]) })
            .then((r) => { if (!r.ok) throw new Error('History unavailable'); return r.json(); })
            .then((out) => {
                if (snapshot !== next || !roomReady) return;
                if (!Array.isArray(out.messages)) throw new Error('Invalid history');
                snapshot = null;
                syncRows(out.messages);
                next.events.forEach(apply);
            }).catch(() => {
                if (snapshot !== next || !roomReady) return;
                snapshot = null;
                // Do not retain a potentially no-longer-visible saved page for a signed-in reader
                // when the current visibility check fails. Retry with the same reader/session.
                if (cfg.me != null) feed.replaceChildren();
                emptyMessage('Chat history is reconnecting…');
                historyRetry = window.setTimeout(backfill, 2500);
            });
    }

    var ws = null, retry = 0, joinTimer = 0, joinId = 0, waiting = 0, changed = false, reconnectMs = 1000;
    function join(sock) {
        pause();
        stopHistory();
        stopReceipt();
        waiting = ++joinId;
        changed = false;
        sock.send(JSON.stringify({ type: 'join', channel: cfg.channel, channelUserId: cfg.channelUserId,
            token: sessionToken(), channel_embed: true, join_id: waiting }));
        window.clearTimeout(joinTimer);
        joinTimer = window.setTimeout(() => { if (ws === sock && waiting) sock.close(); }, 12000);
    }
    function connect() {
        if (ws && ws.readyState < 2) return;
        var sock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
        ws = sock;
        sock.onopen = function () { if (ws === sock) join(sock); };
        sock.onmessage = function (ev) {
            if (ws !== sock) return;
            var m; try { m = JSON.parse(ev.data); } catch (_) { return; }
            if (!m || typeof m !== 'object') return;
            if (m.type === 'auth') {
                if (!waiting || m.join_id !== waiting) return;
                waiting = 0;
                window.clearTimeout(joinTimer);
                if (!same(m.channel_user_id, cfg.channelUserId) ||
                    (cfg.me != null && (!m.authenticated || !same(m.user_id, cfg.me)))) {
                    pause();
                    if (form) showNote('Reconnecting your sign-in. Your draft is kept.');
                    sock.close();
                    return;
                }
                if (changed) { join(sock); return; }
                reconnectMs = 1000;
                stream = m.stream_id || null;
                var status = document.getElementById('oc-channel-status');
                if (status) status.textContent = stream ? 'Live now' : '@' + cfg.channel;
                roomReady = true;
                confirmed = !!form && cfg.me != null;
                if (form) setControls(confirmed);
                backfill();
                attempts = 0;
                checkReceipt();
                return;
            }
            if (m.type === 'stream_changed') {
                if (!same(m.channel_user_id, cfg.channelUserId)) return;
                if (waiting) changed = true;
                else join(sock);
                return;
            }
            if (m.type === 'channel_send_result') { settle(m); return; }
            if (roomReady && (isRoomContent(m) || ['chat', 'chat_edited', 'chat_held', 'delete-messages', 'clear'].includes(m.type))) {
                if (snapshot?.events.length === 300) backfill();
                if (snapshot) snapshot.events.push(m);
                apply(m);
            } else if (m.type === 'notice' && m.message) showNote(String(m.message));
        };
        sock.onclose = function () {
            if (ws !== sock) return;
            pause();
            stopHistory();
            stopReceipt();
            waiting = 0;
            window.clearTimeout(joinTimer);
            window.clearTimeout(retry);
            retry = window.setTimeout(connect, reconnectMs);
            reconnectMs = Math.min(8000, reconnectMs * 2);
        };
        sock.onerror = () => sock.close();
    }

    if (form && input) {
        form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            ev.stopImmediatePropagation();  // This is not the Shared room/global form handler.
            var elem = inputEl();
            var text = elem ? elem.value.trim() : '';
            if (!text) return;
            if (!confirmed || !ws || ws.readyState !== 1) { showNote('Still connecting. Your draft is kept.'); return; }
            if (pending) { showNote('Waiting for the last send. Your draft is kept.'); return; }
            if (!window.crypto?.randomUUID) { showNote('Unable to confirm sends in this browser. Your draft is kept.'); return; }
            // Commands may have effects but do not have durable chat-row receipts. Do not repeat
            // an unchanged uncertain command. /spoiler transforms into an ordinary saved row.
            if (retryable?.transient && sameDraft(retryable)) {
                showNote('That action may already have appeared or run. Edit the draft to send it again.');
                return;
            }
            pending = retryable && sameDraft(retryable) ? retryable : { id: window.crypto.randomUUID(), raw: elem.value, revision,
                transient: /^[!/]/.test(text) && !/^\/spoiler(?:\s|$)/i.test(text) };
            retryable = null;
            attempts = 0;
            ws.send(JSON.stringify({ type: 'chat', message: text, send_id: pending.id,
                channel_user_id: cfg.channelUserId, stream_id: stream }));
            window.clearTimeout(pendingTimer);
            pendingTimer = window.setTimeout(() => {
                if (!pending) return;
                retryable = pending;
                pending = null;
                showNote(retryable.transient ? 'That action may already have appeared or run. Edit the draft to send it again.'
                    : 'That send was not confirmed. Your words are still here; send again when ready.');
                checkReceipt();
            }, 8000);
            if (elem) elem.focus();
        }, true);
    }
    connect();
    requestAnimationFrame(toBottom);
    window.addEventListener('load', toBottom);
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && (!ws || ws.readyState > 1)) connect();
    });
})();
