/* A chat room in a frame on any website (server/web/room-embed-pages.js /embed/room/:slug). Anyone reads; the room's
   messages arrive over the chat socket (join_room). To write, a person signs in through a window on openvibe.chat:
   this frame makes a random ticket, opens /embed/signin#t=…, and asks /embed/ticket until the window has bound it
   to their session; the token it gets back is kept in this frame's own storage (partitioned by the site embedding
   it) and sent with join_room. Everything a person wrote is set with textContent; links are made with DOM nodes. */
(function () {
  'use strict';
  var root = document.getElementById('re');
  if (!root) return;
  var slug = root.getAttribute('data-room');
  var agentId = root.getAttribute('data-agent');
  var secret = root.getAttribute('data-k') || '';
  var agentBase = agentId ? '/api/chat/agent-rooms/' + encodeURIComponent(agentId) + '?k=' + encodeURIComponent(secret) : null;
  var KEY = 'ov-embed-token';
  var thread = document.getElementById('re-thread');
  var form = document.getElementById('re-form');
  var input = document.getElementById('re-input');
  var dock = document.getElementById('re-dock');
  var signinBtn = document.getElementById('re-signin');
  var whoEl = document.getElementById('re-who');
  var errEl = root.querySelector('.em-error');
  var pollEl = document.getElementById('re-poll');
  var token = store(function (s) { return s.getItem(KEY); }) || null;
  var ws = null, delay = 1000, latest = 0, can = {}, role = null, polling = null;

  function store(fn) { try { return fn(window.localStorage); } catch (e) { return null; } }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function toParent(msg) { try { window.parent.postMessage(Object.assign({ ov: 'chat' }, msg), '*'); } catch (e) { /* not framed */ } }
  function bottom() { thread.scrollTop = thread.scrollHeight; }
  function error(text) { errEl.textContent = text || ''; errEl.hidden = !text; }
  function nearBottom() { return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 120; }

  // Text with its http(s) links as links, built from nodes.
  function textNodes(parent, text) {
    var re = /https?:\/\/[^\s<>"']+/g, last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      var url = m[0].replace(/[.,!?)]+$/, ''); var a = el('a', null, url); a.href = url; a.target = '_blank'; a.rel = 'noopener nofollow ugc';
      parent.appendChild(a); last = m.index + url.length; re.lastIndex = last;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }
  // Live's latest announced decor by person, kept for rows drawn after the update arrives, and
  // applied with the same shared items renderer as the main chat (items.js/items.css).
  var decorByUser = {};
  function decorRender(decor) {
    var d = decor && typeof decor === 'object' ? decor : {};
    var slots = {}, defs = new Map(), hat = d.hatFX;
    if (d.nameFX && /^name-fx-[a-z]{2,24}$/.test(String(d.nameFX.cssClass || ''))) slots['live.name_effect'] = { token: d.nameFX.cssClass };
    if (d.badgeFX && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(d.badgeFX.mediaId || ''))) slots['network.badge'] = { media_id: d.badgeFX.mediaId };
    if (hat && ((typeof hat.hatChar === 'string' && hat.hatChar) || /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(hat.mediaId || '')))) {
      var art = /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(hat.mediaId || '')) ? hat.mediaId : null;
      var glyph = typeof hat.hatChar === 'string' ? hat.hatChar.slice(0, 8) : '';
      defs.set('decor:hat', { art: Object.assign(art ? { media_id: art } : {}, glyph ? { emoji: glyph } : {}), attributes: { animated: ['float', 'pulse', 'warp'].indexOf(hat.animated) >= 0 ? hat.animated : null } });
      slots['live.hat'] = { definition_id: 'decor:hat' };
    }
    if (d.particleFX && /^px-[a-z]{2,24}$/.test(String(d.particleFX.cssClass || '')) && typeof d.particleFX.chars === 'string' && d.particleFX.chars) {
      defs.set('decor:particle', { attributes: { chars: d.particleFX.chars.slice(0, 16) } });
      slots['live.particle'] = { token: d.particleFX.cssClass, definition_id: 'decor:particle' };
    }
    return { slots: slots, defs: defs };
  }
  function applyNameDecor(nameEl, decor) {
    if (!nameEl || !window.OpenVibeItems || typeof window.OpenVibeItems.apply !== 'function') return false;
    var rendered = decorRender(decor);
    try {
      window.OpenVibeItems.apply(nameEl, rendered.slots, rendered.defs);
      if (nameEl.dataset) nameEl.dataset.ovItems = '1';
      return true;
    } catch (e) { return false; }
  }
  function applyKnownDecor(li) {
    var id = li && li.dataset ? Number(li.dataset.user) : 0;
    if (!id || !Object.prototype.hasOwnProperty.call(decorByUser, id)) return false;
    return applyNameDecor(li.querySelector('.re-name'), decorByUser[id]);
  }
  function decorateRow(li) {
    if (!li || !window.OpenVibeItems || typeof window.OpenVibeItems.decorate !== 'function') return;
    try {
      Promise.resolve(window.OpenVibeItems.decorate(li)).catch(function () {}).then(function () { applyKnownDecor(li); });
    } catch (e) { /* names stay plain */ }
  }
  function applyDecorUpdate(m) {
    if (!m || m.user_id == null) return;
    var id = Number(m.user_id); if (!id) return;
    var decor = m.decor && typeof m.decor === 'object' ? m.decor : {};
    decorByUser[id] = decor;
    Array.prototype.forEach.call(thread.querySelectorAll('.re-msg[data-user]'), function (li) {
      if (Number(li.dataset.user) !== id) return;
      applyNameDecor(li.querySelector('.re-name'), decor);
    });
  }
  function render(m) {
    if (!m || thread.querySelector('[data-id="' + m.id + '"]')) return;
    var empty = document.getElementById('re-empty'); if (empty) empty.remove();
    var stick = nearBottom();
    var li = el('li', 're-msg' + (m.ai_member_id != null ? ' re-ai' : '')); li.dataset.id = String(m.id); li.dataset.user = m.user_id != null ? String(m.user_id) : '';
    var mwho = el('b', 're-name'), marked = false;
    if (m.ai_member_id == null) {
      if (typeof m.subject === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(m.subject)) { mwho.setAttribute('data-ov-subject', m.subject); marked = true; }
      else if (/^[A-Za-z0-9_.-]{1,40}$/.test(String(m.username || ''))) { mwho.setAttribute('data-ov-user', String(m.username)); marked = true; }
    }
    mwho.appendChild(document.createTextNode(m.display_name || m.username || 'someone'));
    li.appendChild(mwho);
    if (m.ai_member_id != null) li.appendChild(el('span', 're-badge', 'AI'));
    li.appendChild(document.createTextNode(' '));
    var t = el('span', 're-text'); textNodes(t, String(m.message || '')); li.appendChild(t);
    thread.appendChild(li);
    latest = Math.max(latest, Number(m.id) || 0);
    if (stick) bottom();
    if (m.ai_member_id == null) {
      // Live's announcement wins; a marked name is the shared renderer's (Inventory); a name it cannot look up wears
      // Live's decor from the row (rooms.js decorateRows), drawn by the same renderer so an announcement replaces it.
      if (!applyKnownDecor(li)) {
        if (marked) decorateRow(li);
        else if (m.nameFX || m.hatFX || m.badgeFX) applyNameDecor(mwho, { nameFX: m.nameFX, hatFX: m.hatFX, badgeFX: m.badgeFX });
      }
      toParent({ type: 'message', author: 'room' });
    }
  }
  // The server's first page: links, and where the newest is.
  Array.prototype.forEach.call(thread.querySelectorAll('.re-msg'), function (li) {
    latest = Math.max(latest, Number(li.dataset.id) || 0);
    var t = li.querySelector('.re-text'); if (t) { var raw = t.textContent; t.textContent = ''; textNodes(t, raw); }
  });

  function dockState() {
    form.hidden = !(token && can.post);
    dock.textContent = '';
    if (!token) { dock.appendChild(signinBtn); signinBtn.disabled = !!polling; signinBtn.textContent = polling ? 'Finish signing in in the window…' : 'Sign in with OpenVibe to chat'; }
    else if (!can.post && !role && !agentId) { var j = el('button', 're-signin', 'Join this room to chat'); j.type = 'button'; j.addEventListener('click', join); dock.appendChild(j); }
    else if (!can.post) dock.appendChild(el('p', 'em-system', 'You can read this room but not write in it.'));
    whoEl.textContent = '';
    if (token) {
      whoEl.appendChild(document.createTextNode(' · '));
      var out = el('a', null, 'Sign out'); out.href = '#'; out.addEventListener('click', function (e) { e.preventDefault(); signOut(); });
      whoEl.appendChild(out);
    }
  }

  function connect() {
    if (agentId) {
      loadAgent();
      setInterval(catchUp, 2500);
      return;
    }
    if (!window.WebSocket) return;
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
    ws.onopen = function () { delay = 1000; ws.send(JSON.stringify({ type: 'join_room', room: slug, token: token || undefined })); catchUp(); };
    ws.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type === 'room_joined' && m.room === slug) { can = m.can || {}; role = m.role || null; dockState(); }
      else if (m.type === 'room_message' && m.room === slug) render(m.message);
      else if (m.type === 'decor-updated') applyDecorUpdate(m);
      else if (m.type === 'room_error') error(m.message || 'Something went wrong.');
    };
    ws.onclose = function () { setTimeout(connect, delay); delay = Math.min(delay * 2, 30000); };
  }
  function reconnect() { if (ws) { ws.onclose = null; try { ws.close(); } catch (e) { /* closed */ } } if (agentId) loadAgent(); else connect(); }
  // The agent's poll (plan 7.10, 12-09): its question and options with the counts so far, or the last result for a few
  // minutes; a signed-in viewer presses an option to vote, and pressing another changes the vote. Read on load, every
  // 15 seconds, and after a vote. Every word the agent wrote is set with textContent.
  var pollTimer = null;
  function drawPoll(d) {
    if (!pollEl) return;
    var p = d && d.poll;
    if (!p || !p.options || !p.options.length) { pollEl.hidden = true; pollEl.textContent = ''; return; }
    var open = p.state === 'open';
    var total = p.options.reduce(function (n, o) { return n + (Number(o.votes) || 0); }, 0);
    pollEl.textContent = '';
    var head = el('p', 're-poll-head');
    head.appendChild(el('span', 're-poll-tag', open ? 'Poll' : 'Poll result'));
    head.appendChild(el('b', null, p.question));
    pollEl.appendChild(head);
    var list = el('div', 're-poll-options');
    p.options.forEach(function (o, i) {
      var n = Number(o.votes) || 0, pct = total ? Math.round(n * 100 / total) : 0;
      var b = el('button', 're-poll-option' + (d.mine === o.id ? ' is-mine' : '') + (!open && p.result && p.result.winner === o.id ? ' is-winner' : ''));
      b.type = 'button';
      b.disabled = !open;
      b.style.setProperty('--pct', pct + '%');
      b.setAttribute('aria-pressed', d.mine === o.id ? 'true' : 'false');
      b.appendChild(el('span', 're-poll-key', String(i + 1)));
      b.appendChild(el('span', 're-poll-label', o.label));
      b.appendChild(el('span', 're-poll-count', total ? pct + '%' : ''));
      b.addEventListener('click', function () { vote(o.id); });
      list.appendChild(b);
    });
    pollEl.appendChild(list);
    pollEl.appendChild(el('p', 're-poll-foot', (total === 1 ? '1 vote' : total + ' votes') + (open ? (token ? ' · press to vote, again to change it' : ' · sign in to vote') : '')));
    pollEl.hidden = false;
  }
  function loadPoll() {
    if (!agentId || !pollEl) return;
    fetch(agentBase.replace('?k=', '/poll?k='), { credentials: 'omit', headers: token ? { Authorization: 'Bearer ' + token } : {} })
      .then(function (r) { return r.ok ? r.json() : null; }).then(drawPoll).catch(function () {});
  }
  function vote(option) {
    if (!token) { error('Sign in to vote.'); return; }
    fetch(agentBase.replace('?k=', '/poll/vote?k='), { method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ option: option }) })
      .then(function (r) { if (r.status === 401) { signOut(); return null; } return r.json().then(function (d) { if (!r.ok) { error((d && d.error) || 'That vote did not count.'); loadPoll(); return null; } return d; }); })
      .then(function (d) { if (d) { error(''); drawPoll(d); } })
      .catch(function () { error('You seem to be offline.'); });
  }
  function loadAgent() {
    loadPoll();
    if (!pollTimer && pollEl) pollTimer = setInterval(loadPoll, 15000);
    fetch(agentBase, { credentials: 'omit', headers: token ? { Authorization: 'Bearer ' + token } : {} })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
        can = d && d.can || {}; role = d && d.role || (token && can.post ? 'member' : null); dockState();
      }).catch(function () { error('The chat is unavailable right now.'); });
  }
  function catchUp() {
    if (!latest && !agentId) return;
    var url = agentId ? agentBase + '&after=' + latest : '/api/chat/rooms/' + encodeURIComponent(slug) + '/messages?after=' + latest;
    fetch(url, { credentials: 'omit' })
      .then(function (r) { return r.ok ? r.json() : null; }).then(function (d) { if (d && d.messages) d.messages.forEach(render); }).catch(function () {});
  }

  // Sign in through a window on openvibe.chat, then collect the token with the ticket.
  function newTicket() {
    var b = new Uint8Array(32); crypto.getRandomValues(b);
    return btoa(String.fromCharCode.apply(null, b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  signinBtn.addEventListener('click', function () {
    var ticket = newTicket();
    // The ticket rides in the fragment: the window keeps it in its own storage, and no server or log sees it.
    var w = window.open('/embed/signin#t=' + ticket, 'ovchat-signin', 'width=480,height=680');
    if (!w) { error('Allow pop-ups for this site to sign in, or open the room on OpenVibe.'); return; }
    error('');
    var started = Date.now();
    polling = setInterval(function () {
      if (Date.now() - started > 120000) { clearInterval(polling); polling = null; dockState(); return; }
      fetch('/embed/ticket', { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: ticket }) })
        .then(function (r) { return r.json(); }).then(function (d) {
          if (!d || !d.token) return;
          clearInterval(polling); polling = null;
          token = d.token; store(function (s) { s.setItem(KEY, token); });
          dockState(); reconnect(); input.focus();
        }).catch(function () {});
    }, 1500);
    dockState();
  });
  function signOut() { token = null; can = {}; role = null; store(function (s) { s.removeItem(KEY); }); dockState(); reconnect(); }
  function join() {
    fetch('/api/chat/rooms/' + encodeURIComponent(slug) + '/join', { method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer ' + token } })
      .then(function (r) { if (r.status === 401) { signOut(); return; } if (!r.ok) return r.json().then(function (d) { error((d && d.error) || 'That did not work.'); }); reconnect(); })
      .catch(function () { error('You seem to be offline.'); });
  }

  function grow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 120) + 'px'; }
  input.addEventListener('input', grow);
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit')); } });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (agentId) {
      if (!text || !token) return;
      fetch(agentBase.replace('?k=', '/messages?k='), { method: 'POST', credentials: 'omit', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text }) })
        .then(function (r) { if (r.status === 401) { signOut(); return null; } return r.json().then(function (d) { if (!r.ok) { error(d.error || 'That did not work.'); return null; } return d; }); })
        .then(function (d) { if (d && d.message) { render(d.message); input.value = ''; grow(); bottom(); } })
        .catch(function () { error('You seem to be offline.'); });
      return;
    }
    if (!text || !ws || ws.readyState !== 1) return;
    error('');
    ws.send(JSON.stringify({ type: 'room_message', message: text }));
    input.value = ''; grow(); bottom();
  });
  var close = root.querySelector('[data-close]');
  if (close) close.addEventListener('click', function () { toParent({ type: 'close' }); });
  window.addEventListener('message', function (e) { if (e.data && e.data.ov === 'chat' && e.data.type === 'visible' && e.data.visible) bottom(); });

  dockState();
  bottom();
  Array.prototype.forEach.call(thread.querySelectorAll('.re-msg[data-user]'), function (li) {
    if (!applyKnownDecor(li) && li.querySelector('.re-name')) decorateRow(li);
  });
  connect();
})();
