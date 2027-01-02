/* The chat panel (server/web/inbox-pages.js /embed/inbox/:id) a website opens with openvibe.chat/widget.js. The visitor
   is known by a token kept in this frame's own storage (partitioned by the site embedding it); their conversation comes
   from /api/chat/widget/inbox/:id and lives over the chat socket (inbox_watch). Text the visitor or an agent wrote is
   set with textContent; Vibe's answers go through VibeMarkdown (vibe-md.js), which escapes everything first. */
(function () {
  'use strict';
  var root = document.getElementById('em');
  if (!root) return;
  var inbox = root.getAttribute('data-inbox');
  var api = '/api/chat/widget/inbox/' + inbox;
  var KEY = 'ov-inbox-' + inbox;
  var thread = document.getElementById('em-thread');
  var form = document.getElementById('em-form');
  var input = form.querySelector('textarea');
  var sendBtn = form.querySelector('button[type=submit]');
  var attachBtn = document.getElementById('em-attach');
  var uploadDialog = document.querySelector('[data-em-upload-dialog]');
  var uploadRoot = document.querySelector('[data-em-upload]');
  var progressEl = document.querySelector('[data-em-progress]');
  var uploadMeter = progressEl && window.OVUpload ? window.OVUpload.progress(progressEl) : null;
  var personBtn = document.getElementById('em-person');
  var stateEl = document.getElementById('em-state');
  var page = new URLSearchParams(location.search).get('page') || '';
  var token = null, conv = null, latest = 0, ws = null, delay = 1000, aiOn = root.getAttribute('data-ai') === '1', typingEl = null;
  var people = root.getAttribute('data-people') !== '0', rateEl = null, away = null;

  // A person's reply, or a signed-in visitor's message, may hold OpenVibe.Pics pictures: shown inline, only that host, at most four.
  var picsBase = root.getAttribute('data-pics') || 'https://openvibe.pics';
  var PICS = new RegExp(picsBase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/i/([2-9a-km-zA-HJ-NP-Z]{8})\\.(?:jpg|png|gif|webp|avif)(?![\\w/.-])', 'g');
  function picsOf(text, earlier) {
    var box = null, m, n = 0; PICS.lastIndex = 0;
    while ((m = PICS.exec(String(text || ''))) && n < 4) {
      if (!box) box = el('div', 'em-pics');
      var a = el('a', 'em-pic'); a.href = picsBase + '/i/' + m[1]; a.target = '_blank'; a.rel = 'noopener';
      var img = el('img'); img.src = picsBase + '/i/' + m[1] + '/thumb.webp'; img.alt = 'A picture'; img.loading = 'lazy';
      img.addEventListener('load', function () { if (!earlier && thread.scrollHeight - thread.scrollTop - thread.clientHeight < 400) bottom(); });   // it grows the thread once loaded
      a.appendChild(img); box.appendChild(a); n++;
    }
    return box;
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function store(fn) { try { return fn(window.localStorage); } catch (e) { return null; } }
  function toParent(msg) { try { window.parent.postMessage(Object.assign({ ov: 'chat' }, msg), '*'); } catch (e) { /* not embedded */ } }
  function bottom() { thread.scrollTop = thread.scrollHeight; }
  var STATE = {
    bot: people ? 'Vibe answers right away. Ask for a person any time.' : 'Vibe, the assistant, answers right away.',
    waiting: 'Waiting for a person. You can leave; this conversation stays here.',
    away: 'The team is away: a person replies when they are back. You can leave; this conversation stays here.',
    open: 'A person is here.',
    resolved: 'Resolved. Write again any time.',
  };
  function setStatus(s) {
    if (conv) conv.status = s;
    stateEl.textContent = (s === 'waiting' && away ? 'The team is away: a person replies ' + away + '. You can leave; this conversation stays here.' : s === 'bot' && away ? 'Vibe answers now; the team is back ' + away + '.' : STATE[s]) || stateEl.textContent;
    personBtn.hidden = !(aiOn && people && conv && s === 'bot');
    if (s === 'resolved') askRating(); else if (rateEl) { rateEl.remove(); rateEl = null; }
    // A resolved conversation is no longer the visitor's open one, the only one their token reads: no earlier page, and
    // a read already on its way is not drawn.
    if (s === 'resolved' && history) history.reset(false);
  }
  // A resolved conversation asks how it went: good or bad, then a line if they like.
  function askRating() {
    if (rateEl || !conv || conv.rating) return;
    rateEl = el('li', 'em-rate');
    rateEl.appendChild(el('span', null, 'How was this?'));
    [[1, '👍', 'Good'], [-1, '👎', 'Not good']].forEach(function (r) {
      var b = el('button', null, r[1]); b.type = 'button'; b.setAttribute('aria-label', r[2]);
      b.addEventListener('click', function () { sendRating(r[0]); });
      rateEl.appendChild(b);
    });
    thread.appendChild(rateEl); bottom();
  }
  function sendRating(value, comment) {
    post('/rating', { rating: value, comment: comment || '', conversation: conv.id }).then(function (x) {
      if (!x.ok) { errorLine((x.d && x.d.error) || 'That did not send.'); return; }
      conv.rating = value;
      if (comment != null) { rateEl.textContent = 'Thanks!'; return; }
      rateEl.textContent = '';
      var f = el('form', 'em-rate-more'); var i = el('input'); i.maxLength = 500; i.placeholder = 'Thanks! Anything to add?'; i.setAttribute('aria-label', 'Anything to add');
      var s2 = el('button', null, 'Send'); s2.type = 'submit'; f.appendChild(i); f.appendChild(s2); rateEl.appendChild(f); i.focus();
      f.addEventListener('submit', function (e) { e.preventDefault(); if (i.value.trim()) sendRating(value, i.value.trim()); else rateEl.textContent = 'Thanks!'; });
    }).catch(function () { errorLine('You seem to be offline.'); });
  }
  function clearTyping() { if (typingEl) { typingEl.remove(); typingEl = null; } }
  function showTyping(who) {
    clearTyping();
    typingEl = el('li', 'em-msg em-them em-typing');
    typingEl.appendChild(el('small', null, who || 'Vibe'));
    var b = el('div', 'em-bubble'); var d = el('span', 'em-dots'); d.setAttribute('aria-label', 'writing');
    d.appendChild(el('i')); d.appendChild(el('i')); d.appendChild(el('i')); b.appendChild(d); typingEl.appendChild(b);
    thread.appendChild(typingEl); bottom();
    setTimeout(clearTyping, 60000);
  }
  function claimWaiting(m) {
    var waiting = thread.querySelectorAll('.em-me:not([data-id]):not(.em-sending)');
    for (var i = 0; i < waiting.length; i++) if (waiting[i].ovSent === m.body) { waiting[i].dataset.id = String(m.id); waiting[i].ovTook = m; return true; }
    return false;
  }
  // A line whose send failed goes; a line the socket gave it (it is on the server) is drawn as its own.
  function dropWaiting(pending) { var took = pending.ovTook; pending.remove(); if (took) render(took); }
  function render(m, earlier) {
    if (m.id && thread.querySelector('[data-id="' + m.id + '"]')) return;
    // The visitor's own line, back over the socket before the POST answered: the waiting line with the same words is
    // it. A line they wrote meanwhile on another device (signed in, the same conversation) is drawn as its own.
    if (!earlier && m.author === 'visitor' && claimWaiting(m)) { latest = Math.max(latest, Number(m.id)); return; }
    if (m.id) latest = Math.max(latest, Number(m.id));
    var li;
    if (m.author === 'system') { li = el('li', 'em-system', m.body); }
    else {
      var mine = m.author === 'visitor';
      li = el('li', 'em-msg ' + (mine ? 'em-me' : 'em-them'));
      if (!mine) li.appendChild(el('small', null, m.author === 'ai' ? 'Vibe' : (m.author_name || 'Support')));
      var pics = m.author === 'agent' || m.account ? picsOf(m.body, earlier) : null;
      var text = pics ? String(m.body).replace(PICS, '').replace(/[ \t]+$/gm, '').trim() : m.body;   // the pictures show, not their links
      var b = el('div', 'em-bubble');
      if (m.author === 'ai' && window.VibeMarkdown) b.innerHTML = window.VibeMarkdown.render(m.body); else b.textContent = text;
      if (text) li.appendChild(b);
      if (pics) li.appendChild(pics);
      if (!mine && !earlier) { clearTyping(); toParent({ type: 'message', author: m.author }); }
    }
    if (m.id) li.dataset.id = String(m.id);
    if (earlier) thread.insertBefore(li, earlier); else { thread.appendChild(li); bottom(); }
    return li;
  }
  function errorLine(text) {
    var p = root.querySelector('.em-error'); if (!p) { p = el('p', 'em-error'); p.setAttribute('role', 'alert'); form.parentNode.insertBefore(p, form); }
    p.textContent = text || ''; p.hidden = !text;
  }

  function watch() {
    if (!conv || !ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify({ type: 'inbox_watch', inbox: inbox, conversation: conv.id, visitor_token: token }));
  }
  function connect() {
    if (!window.WebSocket) return;
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
    ws.onopen = function () { delay = 1000; watch(); catchUp(); };
    ws.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (!conv || m.conversation !== conv.id) return;
      if (m.type === 'inbox_message') render(m.message);
      else if (m.type === 'inbox_status') setStatus(m.status);
      else if (m.type === 'inbox_typing') showTyping(m.who);
      else if (m.type === 'inbox_call') { if (m.state === 'ringing') callCard(m.by); else endCallCard(); }
    };
    ws.onclose = function () { setTimeout(connect, delay); delay = Math.min(delay * 2, 30000); };
  }
  // A reconnect reads every line it missed: a page at a time (the server's is 200), each from the last line the page
  // before ended on (not `latest`, which a line over the socket meanwhile moves past the ones still to come), until a
  // short page. A new visit (another token or conversation) or a newer catch-up ends it; a line drawn already is not
  // drawn again. `gap` is where an unfinished catch-up stands (the last line it knows the thread complete to): a newer
  // catch-up of the same visit (another reconnect, the handoff) goes on from there, not from `latest`, and so does the
  // next one after a read that failed. Only a short page closes it.
  var PAGE = 200, catching = 0, gap = null;
  function catchUp() {
    if (!token) return;
    var gen = ++catching, t = token, c = conv ? conv.id : null;
    function current() { return gen === catching && token === t && (conv ? conv.id : null) === c; }
    var start = gap && gap.t === t && gap.c === c ? Math.min(gap.from, latest) : latest;
    var mine = gap = { t: t, c: c, from: start };
    (function page(after) {
      fetch(api + '/messages?after=' + after, { headers: headers({ 'X-Visitor-Token': t }) }).then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d || !current()) return;
          var list = d.messages || [];
          list.forEach(function (m) { render(m); });
          if (d.conversation) setStatus(d.conversation.status);
          var last = list.length ? Number(list[list.length - 1].id) : 0;
          if (list.length >= PAGE && last > after) { mine.from = last; page(last); }
          else if (gap === mine) gap = null;
        }).catch(function () {});
    })(start);
  }

  // A visitor may sign in to OpenVibe here (the same ticket window as a room on a site): their conversations are theirs,
  // in their openvibe.chat Messages and on every device. The token stays in this frame's own storage.
  var ACCT = 'ov-embed-token', acct = store(function (s) { return s.getItem(ACCT); }) || null, acctName = null, polling = null;
  function headers(extra) { var hd = Object.assign({ 'Content-Type': 'application/json' }, extra || {}); if (acct) hd.Authorization = 'Bearer ' + acct; return hd; }
  function post(path, body) {
    return fetch(api + path, { method: 'POST', headers: headers(), body: JSON.stringify(Object.assign({ token: token, user: identity || undefined }, body || {})) })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }, function () { return { ok: r.ok, d: {} }; }); });
  }

  // A site that knows its visitor passes a signed identity (widget.js data-user-*, OpenVibeChat.identify()); with ?id=1
  // the frame waits for it (three seconds at most) before its first visit, and a later one starts the visit again: a
  // verified person's token is their own, the same on every device, so their conversation follows them.
  var identity = null, started = false, wantId = new URLSearchParams(location.search).get('id') === '1';
  var history = window.OvInboxHistory ? window.OvInboxHistory(thread, function (before) {
    var t = token, c = conv && conv.id;
    if (!t || !c) return null;
    return fetch(api + '/messages?before=' + before, { headers: headers({ 'X-Visitor-Token': t }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        if (!d || token !== t || !conv || conv.id !== c) return null;
        // The read answers for the open conversation only: once this one was resolved (or another is open) there is no
        // earlier page of it to offer, not a read to try again.
        return d.conversation && d.conversation.id === c ? d : { messages: [], more: false };
      });
  }, render, thread) : { reset: function () {} };
  var visitSeq = 0;
  function begin() {
    started = true;
    var visit = ++visitSeq; history.reset(false);
    var before = token, prior = conv && conv.id;
    post('/visit', { token: store(function (s) { return s.getItem(KEY); }) }).then(function (x) {
      if (visit !== visitSeq) return;
      if (!x.ok) { errorLine((x.d && x.d.error) || 'This chat is not available right now.'); return; }
      token = x.d.token; store(function (s) { s.setItem(KEY, token); });
      aiOn = !!(x.d.inbox && x.d.inbox.ai);
      people = !(x.d.inbox && x.d.inbox.people === false);
      away = (x.d.inbox && x.d.inbox.away) || null;
      if (x.d.inbox && x.d.inbox.color) toParent({ type: 'color', color: x.d.inbox.color });
      if ((before && before !== token) || (prior && prior !== (x.d.conversation && x.d.conversation.id))) {
        Array.prototype.forEach.call(thread.querySelectorAll('[data-id], .em-rate'), function (n) { n.remove(); });
        latest = 0; rateEl = null; clearTyping();
      }
      if (acct && !x.d.account) { acct = null; store(function (s) { s.removeItem(ACCT); }); }   // a sign-in that expired
      acctName = x.d.account ? x.d.account.name : null; accountLine();
      conv = x.d.conversation;
      (x.d.messages || []).forEach(function (m) { render(m); });
      history.reset(x.d.more);
      if (conv) setStatus(conv.status);
      if (conv && conv.call) callCard(null);
      if (!ws) connect(); else watch();
    }).catch(function () { if (visit === visitSeq) errorLine('You seem to be offline.'); });
  }
  var acctEl = document.getElementById('em-account');
  function newTicket() { var b = new Uint8Array(32); crypto.getRandomValues(b); return btoa(String.fromCharCode.apply(null, b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
  function accountLine() {
    if (!acctEl) return;
    acctEl.textContent = ' · ';
    var a = el('a', null, acctName ? 'Signed in as ' + acctName + ' · Sign out' : polling ? 'Finish signing in in the window…' : 'Keep this conversation: sign in');
    a.href = '#';
    a.addEventListener('click', function (e) { e.preventDefault(); if (acctName) signOut(); else if (!polling) signIn(); });
    acctEl.appendChild(a);
  }
  function signIn() {
    var ticket = newTicket();
    var w = window.open('/embed/signin#t=' + ticket, 'ovchat-signin', 'width=480,height=680');
    if (!w) { errorLine('Allow pop-ups for this site to sign in.'); return; }
    var started = Date.now();
    polling = setInterval(function () {
      if (Date.now() - started > 120000) { clearInterval(polling); polling = null; accountLine(); return; }
      fetch('/embed/ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: ticket }) })
        .then(function (r) { return r.json(); }).then(function (d) {
          if (!d || !d.token) return;
          clearInterval(polling); polling = null;
          acct = d.token; store(function (s) { s.setItem(ACCT, acct); });
          begin();
        }).catch(function () {});
    }, 1500);
    accountLine();
  }
  function signOut() { acct = null; acctName = null; store(function (s) { s.removeItem(ACCT); s.removeItem(KEY); }); token = null; begin(); }
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent || !e.data || e.data.ov !== 'chat' || e.data.type !== 'identify') return;
    var u = e.data.user;
    identity = u && typeof u === 'object' && u.id && u.hash ? { id: String(u.id), name: u.name ? String(u.name) : undefined, email: u.email ? String(u.email) : undefined, hash: String(u.hash) } : null;
    if (started || wantId) begin();
  });
  if (wantId) setTimeout(function () { if (!started) begin(); }, 3000); else begin();

  function grow() { input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 140) + 'px'; }
  input.addEventListener('input', grow);
  input.addEventListener('keydown', function (e) { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit')); } });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text || !token || sendBtn.disabled) return;
    sendBtn.disabled = true; errorLine('');
    var pending = el('li', 'em-msg em-me'); var b = el('div', 'em-bubble', text); pending.appendChild(b); pending.ovSent = text; thread.appendChild(pending); bottom();
    input.value = ''; grow();
    post('/messages', { message: text, page_url: page }).then(function (x) {
      if (!x.ok) { dropWaiting(pending); input.value = text; errorLine((x.d && x.d.error) || 'That did not send. Try again.'); return; }
      // The socket may have drawn this line first (in the server's words): then that one stays. The very same words
      // from another device may have taken this line: theirs is drawn as its own once more.
      var own = String(x.d.message.id), took = pending.ovTook && String(pending.ovTook.id) !== own ? pending.ovTook : null;
      var copy = thread.querySelector('[data-id="' + own + '"]');
      pending.ovTook = null;
      if (copy && copy !== pending) pending.remove(); else pending.dataset.id = own;
      if (took) render(took);
      latest = Math.max(latest, Number(own));
      var fresh = !conv || conv.id !== x.d.conversation.id;
      conv = x.d.conversation; setStatus(conv.status);
      if (fresh) { history.reset(false); watch(); }
      if (conv.status === 'bot') showTyping('Vibe');
    }).catch(function () { dropWaiting(pending); input.value = text; errorLine('You seem to be offline. Your message is back in the box.'); })
      .then(function () { sendBtn.disabled = false; input.focus(); });
  });
  // A picture: signed in to OpenVibe only (it goes to OpenVibe.Pics as them); what is in the box goes with it as its line.
  function sendPicture(file) {
    if (!file || !token) return;
    if (file.size > 20 * 1024 * 1024) { errorLine('That picture is too large (20 MB at most).'); return; }
    attachBtn.disabled = true; errorLine('');
    var caption = input.value.trim();
    var pending = el('li', 'em-msg em-me em-sending'); pending.appendChild(el('div', 'em-bubble', 'Sending a picture…')); thread.appendChild(pending); bottom();
    if (progressEl) progressEl.hidden = false;
    if (uploadMeter) uploadMeter.update({ state: 'sending', done: 0, total: file.size });
    new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', api + '/picture');
      xhr.withCredentials = true;
      var h = headers({ 'Content-Type': file.type || 'application/octet-stream', 'X-Visitor-Token': token, 'X-Caption': encodeURIComponent(caption) });
      Object.keys(h).forEach(function (k) { xhr.setRequestHeader(k, h[k]); });
      xhr.upload.onprogress = function (e) { if (e.lengthComputable && uploadMeter) uploadMeter.update({ state: 'sending', done: e.loaded, total: e.total }); };
      xhr.onload = function () {
        var d = null; try { d = JSON.parse(xhr.responseText || '{}'); } catch (_) { d = {}; }
        resolve({ ok: xhr.status >= 200 && xhr.status < 300, d: d });
      };
      xhr.onerror = function () { reject(new Error('offline')); };
      xhr.send(file);
    })
      .then(function (x) {
        pending.remove();
        if (!x.ok) { if (uploadMeter) uploadMeter.update({ state: 'failed', message: (x.d && x.d.error) || 'That picture did not send.' }); errorLine((x.d && x.d.error) || 'That picture did not send. Try again.'); return; }
        if (uploadMeter) uploadMeter.update({ state: 'done', done: file.size, total: file.size });
        if (progressEl) setTimeout(function () { progressEl.hidden = true; }, 800);
        if (caption) { input.value = ''; grow(); }
        render(x.d.message);
        var fresh = !conv || conv.id !== x.d.conversation.id;
        conv = x.d.conversation; setStatus(conv.status);
        if (fresh) { history.reset(false); watch(); }
        if (conv.status === 'bot') showTyping('Vibe');
      })
      .catch(function () { pending.remove(); if (uploadMeter) uploadMeter.update({ state: 'failed', message: 'You seem to be offline.' }); errorLine('You seem to be offline.'); })
      .then(function () { attachBtn.disabled = false; });
  }
  if (attachBtn && uploadDialog && uploadRoot && window.OVUpload) {
    window.OVUpload.picker(uploadRoot, { label: 'Choose a picture', accept: uploadRoot.getAttribute('data-accept') || 'image/*', onFile: function (file) { uploadDialog.close(); sendPicture(file); } });
    attachBtn.addEventListener('click', function () {
      if (!acctName) { errorLine('Sign in to send a picture: it goes to OpenVibe.Pics as you.'); if (!polling) signIn(); return; }
      uploadDialog.showModal();
    });
    var closeUpload = uploadDialog.querySelector('[data-em-upload-close]');
    if (closeUpload) closeUpload.addEventListener('click', function () { uploadDialog.close(); });
  }
  // A voice call one of the team started (server/inbox/inbox.js startCall): a card in the thread to join it, peer to
  // peer through support-call.js with this visitor's token; "Not now" or hanging up ends it for everyone.
  var callEl = null, call = null;
  function callCard(by) {
    if (!conv || !window.OVSupportCall) return;
    if (!callEl) { callEl = el('li', 'em-call'); callEl.setAttribute('role', 'group'); callEl.setAttribute('aria-label', 'Voice call'); thread.appendChild(callEl); }
    if (call) return;
    callEl.textContent = '';
    callEl.appendChild(el('p', 'em-call-text', (by || 'The team') + ' would like to talk. Join the voice call?'));
    var row = el('div', 'em-call-row');
    var yes = el('button', 'em-call-join', 'Join the call'); yes.type = 'button';
    var no = el('button', 'em-call-no', 'Not now'); no.type = 'button';
    yes.addEventListener('click', joinCall);
    no.addEventListener('click', function () { post('/call/end').catch(function () {}); endCallCard(); });
    row.appendChild(yes); row.appendChild(no); callEl.appendChild(row);
    bottom(); toParent({ type: 'message', author: 'agent' });
  }
  function joinCall() {
    var text = el('p', 'em-call-text', 'Joining the call…');
    callEl.textContent = ''; callEl.appendChild(text);
    var row = el('div', 'em-call-row');
    var mute = el('button', 'em-call-no', 'Mute'); mute.type = 'button'; mute.setAttribute('aria-pressed', 'false');
    var hang = el('button', 'em-call-hang', 'Hang up'); hang.type = 'button';
    var shareBtn = el('button', 'em-call-no', 'Share my screen'); shareBtn.type = 'button';
    row.appendChild(mute);
    if (navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia) row.appendChild(shareBtn);   // not on phones
    row.appendChild(hang); callEl.appendChild(row);
    shareBtn.addEventListener('click', function () { if (!call) return; if (call.sharing) call.stopSharing(); else call.share(); });
    call = window.OVSupportCall.join({
      channel: 'support-' + conv.id, visitorToken: token,
      onState: function (s, t) { if (s === 'in') text.textContent = t || 'You are in the call.'; else if (s === 'ended' || s === 'error') { call = null; endCallCard(t); } else text.textContent = t; },
      onPeople: function (names) { text.textContent = names.length ? 'In the call with ' + names.join(', ') + '.' : 'Waiting for the team to join…'; },
      onSharing: function (on) { shareBtn.textContent = on ? 'Stop sharing' : 'Share my screen'; shareBtn.setAttribute('aria-pressed', on ? 'true' : 'false'); },
    });
    mute.addEventListener('click', function () { if (!call) return; call.mute(!call.muted); mute.textContent = call.muted ? 'Unmute' : 'Mute'; mute.setAttribute('aria-pressed', call.muted ? 'true' : 'false'); });
    hang.addEventListener('click', function () { post('/call/end').catch(function () {}); if (call) call.leave(); });
  }
  function endCallCard(text) {
    if (call) { var c = call; call = null; c.leave(); }
    if (callEl) { callEl.remove(); callEl = null; }
    if (text && text !== 'You left the call.') errorLine('');
  }
  personBtn.addEventListener('click', function () {
    personBtn.disabled = true;
    post('/handoff').then(function (x) { if (x.ok && x.d.conversation) { setStatus(x.d.conversation.status); catchUp(); } else errorLine((x.d && x.d.error) || 'Try again in a moment.'); })
      .then(function () { personBtn.disabled = false; });
  });
  var close = root.querySelector('[data-close]');
  if (close) close.addEventListener('click', function () { toParent({ type: 'close' }); });
  window.addEventListener('message', function (e) { if (e.data && e.data.ov === 'chat' && e.data.type === 'visible' && e.data.visible) { input.focus(); bottom(); } });
})();
