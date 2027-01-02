/* Vibe on openvibe.chat (server/web/vibe-pages.js): makes the app live. The page is the network's conversation UI
   (openvibe-shared/thread, plan L55 C4): ov-thread.js grows the composer, sends on Enter, adds Copy, filters the chats
   and keeps the thread at the bottom; kit-web.js opens the chats on a phone. The page works without either (forms
   post, the server renders every message). Here: a first message starts the chat in place, answers arrive over the
   room socket (/ws/chat join_room, room_message, room_ai_typing, room_ai_delta) and are written in as they come, a
   picture or a text file goes with a message, the modes, Stop, Try again, and a draft typed while signed out survives
   the sign-in. A person's text is always set with textContent; Vibe's answers go through VibeMarkdown
   (public/web/vibe-md.js), which escapes everything first. */
(function () {
  'use strict';
  var cfg = (window.__OV_PAGE && window.__OV_PAGE.chat) || null;
  if (!cfg || cfg.view !== 'vibe') return;
  var MD = window.VibeMarkdown;
  var DRAFT = 'ov-vibe-draft';
  var app = document.getElementById('vb');
  if (!app) return;
  var box = app.querySelector('[data-ovt]');
  var form = document.getElementById('vb-composer');
  var input = form && form.querySelector('[data-ovt-text]');
  var sendBtn = form && form.querySelector('[data-ovt-send]');
  var stopBtn = form && form.querySelector('[data-ovt-stop]');
  var room = cfg.room || null;
  var latest = Number(cfg.latest) || 0;
  var ws = null, delay = 1000, sending = false, waitTimer = null;
  var previewEl = document.getElementById('vb-preview');
  var filesTray = document.getElementById('vb-files');
  var progressEl = document.querySelector('[data-vb-progress]');
  var uploadDialog = document.querySelector('[data-vb-upload-dialog]');
  var uploadRoot = document.querySelector('[data-vb-upload]');
  var picture = null;   // { file, url }: a picture waiting to go with the next message
  var attachments = []; // { file, row, xhr, ref }: files waiting to go with the next message (Media references)
  var reduce = document.documentElement.getAttribute('data-ov-motion') === 'off';
  var chosenModels = Array.isArray(cfg.models) ? cfg.models.slice(0, 3) : [];
  try { var requested = new URLSearchParams(location.search).get('models'); if (requested) chosenModels = requested.split(',').filter(Boolean).slice(0, 3); } catch (_) {}
  // Shared sends { choices } even if Compare currently holds only one routing mode or no models.
  // Preserve that intent independently of the visible models; a standalone Economy is still valid.
  var comparing = chosenModels.length > 1;
  function modelsForTurn() {
    return comparing ? chosenModels.filter(function (m) {
      return !['openvibe/auto', 'openvibe', 'openvibe/economy', 'openvibe/cheapest'].includes(String(m).toLowerCase());
    }) : chosenModels;
  }
  function persistModelChoice() {
    if (!room) return;
    fetch('/api/vibe/settings', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: room, models: modelsForTurn() }) }).catch(function () { notice('Model choice could not be saved.'); });
  }
  // Shared's maker-chip picker emits 'ai-choice' on explicit selection. Standalone Auto clears the room override.
  var modelPicker = document.querySelector('.vb-model-picker [data-ai-choice]');
  // A model's name as the picker said it (its id's last part until then): the guest note names what they picked.
  var modelNames = {};
  function modelLabel(id) { return modelNames[id] || String(id || '').split('/').pop(); }
  function syncModelChip() {
    var label = modelPicker && modelPicker.querySelector('[data-ai-label]');
    if (label) label.textContent = chosenModels.length > 1 ? chosenModels.length + ' models' : chosenModels.length ? modelLabel(chosenModels[0]) : 'Auto';
  }
  if (modelPicker) modelPicker.addEventListener('ai-choice', function (e) {
    var d = e.detail || {};
    comparing = Array.isArray(d.choices);
    var list = comparing ? d.choices : [d];
    list.forEach(function (c) { if (c && c.model && c.name) modelNames[c.model] = String(c.name); });
    chosenModels = list.map(function (c) { return c && c.model; }).filter(function (m) { return m && (comparing || m !== 'openvibe/auto'); }).slice(0, 3);
    persistModelChoice();
  });
  // Answer settings open above the settings button, from its left. Beside the right edge, or over a composer kept at
  // the bottom of a short frame (an embed), that leaves the screen: on opening it moves in from the edges, opens below
  // when there is more room there, and scrolls inside what room there is.
  var settings = document.querySelector('.vb-model-settings');
  var settingsPop = settings && settings.querySelector('.vb-model-settings-pop');
  function fitSettings() {
    if (!settingsPop || !settings.open) return;
    var s = settingsPop.style;
    s.left = s.top = s.bottom = s.maxHeight = s.overflowY = '';
    var edge = 8, gap = 8, vw = document.documentElement.clientWidth, vh = window.innerHeight;
    var anchor = settings.getBoundingClientRect(), pop = settingsPop.getBoundingClientRect();
    var shift = Math.max(edge - pop.left, Math.min(0, vw - edge - pop.right));
    if (shift) s.left = Math.round(shift) + 'px';
    var above = anchor.top - gap - edge, below = vh - anchor.bottom - gap - edge;
    if (pop.height <= above) return;
    var room = above;
    if (pop.height <= below || below > above) { s.bottom = 'auto'; s.top = 'calc(100% + ' + gap + 'px)'; room = below; }
    if (pop.height > room) { s.maxHeight = Math.max(0, Math.floor(room)) + 'px'; s.overflowY = 'auto'; }
  }
  if (settings) settings.addEventListener('toggle', fitSettings);
  window.addEventListener('resize', fitSettings);
  var systemPrompt = document.getElementById('vb-system-prompt'), temperature = document.getElementById('vb-temperature');
  if (systemPrompt) systemPrompt.value = cfg.system_prompt || '';
  if (temperature) temperature.value = cfg.temperature == null ? 1 : cfg.temperature;
  var importNotice = document.getElementById('vb-import');
  if (importNotice) fetch('/api/vibe/import', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
    if (!d || !d.show) return;
    importNotice.hidden = false;
    var title = document.createElement('span'); title.textContent = 'Bring your ' + d.count + ' chats from Exchange'; importNotice.appendChild(title);
    var bring = document.createElement('button'); bring.type = 'button'; bring.textContent = 'Bring chats'; importNotice.appendChild(bring);
    var dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.textContent = 'Dismiss'; importNotice.appendChild(dismiss);
    bring.addEventListener('click', function () { bring.disabled = true; fetch('/api/vibe/import', { method: 'POST', credentials: 'same-origin' }).then(function (r) { if (!r.ok) throw new Error('Import could not finish'); location.reload(); }).catch(function () { bring.disabled = false; notice('Import could not finish. Try again.'); }); });
    dismiss.addEventListener('click', function () { fetch('/api/vibe/import/dismiss', { method: 'POST', credentials: 'same-origin' }).then(function () { importNotice.hidden = true; }); });
  }).catch(function () {});
  if (form) form.addEventListener('submit', function (e) {
    if ((!comparing && !chosenModels.length) || (e.submitter && e.submitter === stopBtn) || form.dataset.signin) return;
    var models = modelsForTurn();
    // An empty comparison falls back to Vibe without stealing file, picture or agent-mode sends.
    if (!models.length && (picture || attachments.length || form.querySelector('input[name="mode"]:checked:not([value="chat"])'))) return;
    var message = input.value.trim(); if (!message || sending) { e.preventDefault(); return; }
    e.preventDefault(); e.stopImmediatePropagation(); sending = true;
    // Explicitly send [] when comparing only routing modes, so the server cannot reuse an older room selection.
    var body = { message: message, slug: room, models: models, timezone: timezone(), system_prompt: document.getElementById('vb-system-prompt').value,
      temperature: Number(document.getElementById('vb-temperature').value) };
    // New chat is always a new chat, as its ordinary send (/api/chat/vibe) is: without fresh the server would post into
    // the chat that moved in the last six hours (the Dock's resume). That stays for every other caller.
    if (!room) body.fresh = true;
    fetch('/api/vibe/ask', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Could not send'); return d; }); })
      .then(function (d) { location.href = '/vibe/' + encodeURIComponent(d.chat.slug); })
      .catch(function (err) { sending = false; notice(err.message); });
  });

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function token() { var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || ''); return m ? decodeURIComponent(m[1]) : undefined; }
  function store(fn) { try { return fn(window.localStorage); } catch (e) { return null; } }
  // The browser's IANA zone (America/New_York) with each message: Vibe's prompt then states the person's local date.
  function timezone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || null; } catch (e) { return null; } }
  // The page scrolls as a whole (the kit has no inner scroll box).
  function nearBottom() { return window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 220; }
  function toBottom() { window.scrollTo({ top: document.documentElement.scrollHeight, behavior: reduce ? 'auto' : 'smooth' }); }
  function kitEnhance(scope) { if (window.OVThread && window.OVThread.enhance) window.OVThread.enhance(scope); }
  // The kit's composer reads its own input event (it grows and wakes Send); a box filled from here sends one too.
  function changed() { if (input) input.dispatchEvent(new Event('input', { bubbles: true })); }

  // ── The composer ──
  if (input) {
    // A picture or a file alone may be sent: Send wakes for it even with no words (the kit wakes it only for words).
    input.addEventListener('input', function () { if ((picture || attachments.length) && sendBtn) sendBtn.disabled = false; });
    var saved = cfg.signedIn ? store(function (s) { var v = s.getItem(DRAFT); s.removeItem(DRAFT); return v; }) : null;
    if (saved && !input.value) { input.value = saved; changed(); }
    if (!('ontouchstart' in window)) input.focus();
  }
  [].forEach.call(document.querySelectorAll('.vb-chip[data-prompt]'), function (b) {
    b.addEventListener('click', function () { input.value = b.getAttribute('data-prompt'); changed(); if (form.requestSubmit) form.requestSubmit(); else form.submit(); });
  });

  // ── A picture with the message: it goes to OpenVibe.Pics as the person, and Vibe sees it ──
  var PIC_TYPES = /^image\/(jpeg|png|gif|webp|avif)$/;
  function clearPicture() {
    if (picture && picture.url) URL.revokeObjectURL(picture.url);
    picture = null;
    if (previewEl) { previewEl.textContent = ''; previewEl.hidden = true; }
    if (input) input.required = true;
    changed();
  }
  function choosePicture(file) {
    if (!file) return;
    if (!PIC_TYPES.test(file.type)) { addAttachmentItem(file); return; }
    if (file.size > 20 * 1024 * 1024) { notice('A picture can be up to 20 MB.'); return; }
    clearPicture();
    picture = { file: file, url: URL.createObjectURL(file) };
    var fig = el('figure');
    var img = el('img'); img.src = picture.url; img.alt = 'The picture you are sending';
    var rm = el('button', null, '×'); rm.type = 'button'; rm.setAttribute('aria-label', 'Remove the picture');
    rm.addEventListener('click', function () { clearPicture(); input.focus(); });
    fig.appendChild(img); fig.appendChild(rm);
    previewEl.appendChild(fig); previewEl.hidden = false;
    input.required = false;
    if (sendBtn) sendBtn.disabled = false;
    input.focus();
  }
  // ── Any file with the message, through the shared upload kit: each one is a kit row (name, size, remove)
  //    and uploads to Media as the person (POST /api/chat/vibe/files). The message carries its Media reference;
  //    Vibe's turn reads it (ai.file@1). Pictures pasted or picked as pictures keep the Pics path. ──
  var MAX_FILES = 10;
  var MAX_FILE_BYTES = 10 * 1024 * 1024;
  var picker = null;
  function filesChanged() {
    if (filesTray) filesTray.hidden = !attachments.length;
    if (attachments.length) form.classList.remove('is-empty');
    changed();
    if (attachments.length && sendBtn) sendBtn.disabled = false;
  }
  function findAttachment(file) {
    for (var i = 0; i < attachments.length; i++) if (attachments[i].file === file) return attachments[i];
    return null;
  }
  function dropAttachment(item) {
    if (!item) return;
    var i = attachments.indexOf(item);
    if (i < 0) return;
    attachments.splice(i, 1);
    if (item.xhr) { try { item.xhr.abort(); } catch (_) {} }
    if (item.row && item.row.parentNode) item.row.remove();
    filesChanged();
  }
  function uploadAttachment(item) {
    if (item.xhr) { try { item.xhr.abort(); } catch (_) {} }
    var xhr = new XMLHttpRequest();
    item.xhr = xhr;
    xhr.open('POST', '/api/chat/vibe/files');
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', item.file.type || 'application/octet-stream');
    try { xhr.setRequestHeader('X-Filename', encodeURIComponent(item.file.name || 'file')); } catch (_) {}
    function failed(message) {
      if (item.meter) item.meter.update({ state: 'failed', message: message || 'The upload did not go through.' });
      notice(message || 'The file did not upload. Try again.');
    }
    xhr.upload.onprogress = function (e) { if (e.lengthComputable && item.meter) item.meter.update({ state: 'sending', done: e.loaded, total: e.total }); };
    xhr.onload = function () {
      var body = null; try { body = JSON.parse(xhr.responseText || 'null'); } catch (_) { body = null; }
      if (xhr.status < 200 || xhr.status >= 300 || !body || !body.file) return failed((body && body.error) || 'The file did not upload.');
      item.ref = body.file;
      if (item.meter) item.meter.update({ state: 'done', done: item.file.size, total: item.file.size });
      filesChanged();
    };
    xhr.onerror = function () { failed('You seem to be offline. The file did not upload.'); };
    if (item.meter) item.meter.update({ state: 'sending', done: 0, total: item.file.size });
    xhr.send(item.file);
  }
  function addAttachmentItem(file) {
    if (!file) return;
    if (attachments.length >= MAX_FILES) { notice('Up to ' + MAX_FILES + ' files can go with a message.'); return; }
    if (file.size > MAX_FILE_BYTES) { notice('A file can be up to 10 MB.'); return; }
    if (!picker) return;
    picker.add([file]);
  }
  function takeRow(file, row) {
    var item = { file: file, row: row, ref: null, xhr: null, meter: null };
    row.remove(); filesTray.appendChild(row); filesTray.hidden = false;
    row.addEventListener('remove', function () { dropAttachment(item); });
    var meterRoot = el('div', 'ov-upload__meter'); row.appendChild(meterRoot); row.classList.add('has-meter');
    item.meter = window.OVUpload.progress(meterRoot, { compact: true, onRetry: function () { uploadAttachment(item); } });
    attachments.push(item);
    filesChanged();
    uploadAttachment(item);
  }
  function clearAttachments() {
    attachments.slice().forEach(function (item) { if (item.xhr) { try { item.xhr.abort(); } catch (_) {} } if (item.row && item.row.parentNode) item.row.remove(); });
    attachments = [];
    filesChanged();
  }
  function pendingFiles() { return attachments.some(function (a) { return !a.ref; }); }
  var attachBtn = app.querySelector('[data-vb-attach]');
  if (attachBtn && uploadDialog && uploadRoot && filesTray && window.OVUpload) {
    var meter = progressEl ? window.OVUpload.progress(progressEl) : null;
    picker = window.OVUpload.picker(uploadRoot, {
      label: 'Choose a file', accept: '', multiple: true,
      onFile: function (file, row) {
        uploadDialog.close();
        if (PIC_TYPES.test(file.type)) choosePicture(file); else takeRow(file, row);
      },
      onRemove: function (file) { var item = findAttachment(file); if (item) dropAttachment(item); }
    });
    attachBtn.addEventListener('click', function () { uploadDialog.showModal(); });
    var closeUpload = uploadDialog.querySelector('[data-vb-upload-close]');
    if (closeUpload) closeUpload.addEventListener('click', function () { uploadDialog.close(); });
    // A picture pasted into the composer keeps the picture path; any other pasted file attaches.
    input.addEventListener('paste', function (e) {
      var items = (e.clipboardData && e.clipboardData.files) || [];
      if (!items.length) return;
      e.preventDefault();
      if (PIC_TYPES.test(items[0].type)) choosePicture(items[0]); else addAttachmentItem(items[0]);
    });
  } else if (attachBtn) {
    attachBtn.hidden = true;
  }
  function pictureRequest(url, file, headers) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', url);
      xhr.withCredentials = true;
      Object.keys(headers || {}).forEach(function (k) { xhr.setRequestHeader(k, headers[k]); });
      xhr.upload.onprogress = function (e) { if (e.lengthComputable && meter) meter.update({ state: 'sending', done: e.loaded, total: e.total }); };
      xhr.onload = function () {
        var body = null; try { body = JSON.parse(xhr.responseText || 'null'); } catch (_) { body = null; }
        resolve({ ok: xhr.status >= 200 && xhr.status < 300, d: body });
      };
      xhr.onerror = function () { reject(new Error('The connection dropped.')); };
      xhr.send(file);
    });
  }

  // ── The thread (the kit's markup: a turn is the person's message and the answer under it) ──
  function threadEl() {
    var t = app.querySelector('[data-ovt-thread]');
    // The first message: the welcome goes, and the composer docks at the bottom.
    if (box) box.classList.remove('is-start');
    var hello = app.querySelector('.ovt-empty-state'); if (hello) hello.hidden = true;
    return t;
  }
  function have(id) { return id && app.querySelector('[data-me="' + Number(id) + '"],[data-ai="' + Number(id) + '"]'); }
  function lastTurn() { var t = threadEl(); return t && t.lastElementChild; }
  function meTurn(text, id, localPicture) {
    var li = el('li', 'ovt-turn is-new'); if (id) li.setAttribute('data-me', String(id));
    var you = el('div', 'ovt-you');
    var b = el('div', 'ovt-bubble');
    b.appendChild(el('span', 'oc-sr', 'You said:'));
    b.appendChild(document.createTextNode(String(text)));
    if (localPicture) { var img = el('img', 'vb-local'); img.src = localPicture; img.alt = 'Your picture'; b.appendChild(img); }
    b.dataset.raw = String(text);
    you.appendChild(b); li.appendChild(you);
    if (id) vibeActions(li);
    return li;
  }
  // The answer side of a turn: Vibe's mark, then its reply.
  function botOf(li) {
    var bot = li.querySelector('.ovt-bot');
    if (!bot) {
      bot = el('div', 'ovt-bot');
      var av = el('span', 'ovt-avatar'); av.setAttribute('aria-hidden', 'true');
      bot.appendChild(av); bot.appendChild(el('div', 'ovt-reply'));
      li.appendChild(bot);
    }
    return bot.querySelector('.ovt-reply');
  }
  // Vibe's answer, as the server draws it (answerOf in server/web/vibe-pages.js): Undo is the same plain form.
  function companySaysUnder(body, answer) {
    var existing = body.parentNode.querySelector('.vb-company-says');
    var says = typeof answer.company_says === 'string' ? answer.company_says.trim() : '';
    if (!says) { if (existing) existing.remove(); return; }
    if (existing) existing.textContent = 'Company says: ' + says;
    else body.parentNode.insertBefore(el('p', 'vb-company-says', 'Company says: ' + says), body.nextSibling);
  }
  function fillAnswer(reply, m) {
    reply.textContent = '';
    reply.appendChild(el('p', 'oc-sr', 'Vibe said:'));
    var ans = el('div', 'ovt-answer'); ans.setAttribute('data-ovt-answer', '');
    if (MD) ans.innerHTML = MD.render(m.message); else ans.textContent = m.message;
    reply.appendChild(ans);
    companySaysUnder(ans, m);
    if (m.card && m.card.kind === 'agent-run') {
      var run = String(m.card.run_url || ''), events = String(m.card.events_url || '');
      if (/^https:\/\/openvibe\.network\/api\/frame\/(?:codes-runs|agent-runs\/actor)\/tsk_[0-9A-HJKMNP-TV-Z]{26}(?:~[1-9][0-9]*)?$/.test(run) && events === run + '/events') {
        var card = el('div', 'oc-agent-run'); card.dataset.ovRunUrl = run; card.dataset.ovEventsUrl = events; card.dataset.ovRunTitle = String(m.card.title || 'Agent run');
        var link = el('a', '', String(m.card.title || 'Agent run')); link.href = /^https:\/\/openvibe\.actor\/tasks\/tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(m.card.url || '')) ? m.card.url : '#'; card.appendChild(link);
        reply.appendChild(card);
        if (window.OpenVibeAgentRunCards) window.OpenVibeAgentRunCards.mountAll(reply);
      }
    }
    var res = Array.isArray(m.results) ? m.results : [];
    if (res.length && room) {
      var resBox = el('div', 'vb-res');
      res.slice(0, 4).forEach(function (r, i) {
        if (!r || (r.kind !== 'reminder' && r.kind !== 'timer')) return;
        var set = r.action === 'set';
        var c = el('div', 'vb-res-c' + (set ? '' : ' is-stopped'));
        var t = el('div', 'vb-res-t');
        t.appendChild(el('b', '', (r.kind === 'timer' ? (set ? 'Timer' : 'Timer stopped') : (set ? 'Reminder set' : 'Reminder stopped')) + ':'));
        t.appendChild(document.createTextNode(' ' + String(r.title || '')));
        if (r.when && set) t.appendChild(el('small', '', String(r.when)));
        c.appendChild(t);
        var a = el('div', 'vb-res-a');
        if (set) {
          var f = el('form'); f.method = 'post'; f.action = '/vibe/' + room + '/undo';
          [['message_id', String(m.id)], ['index', String(i)]].forEach(function (kv) { var h = el('input'); h.type = 'hidden'; h.name = kv[0]; h.value = kv[1]; f.appendChild(h); });
          var u = el('button', 'ovt-act', 'Undo'); u.type = 'submit'; f.appendChild(u); a.appendChild(f);
        }
        if (r.url && /^https:\/\//.test(r.url)) { var o = el('a', 'ovt-act', 'Open'); o.href = r.url; a.appendChild(o); }
        if (a.childNodes.length) c.appendChild(a);
        resBox.appendChild(c);
      });
      reply.appendChild(resBox);
    }
    // Copy (ov-thread.js shows it where the clipboard works), and Try again under the newest answer to the person's
    // last message (it moves here from an older one).
    var meta = el('div', 'ovt-meta'); var acts = el('span', 'ovt-acts');
    var copy = el('button', 'ovt-act'); copy.type = 'button'; copy.setAttribute('data-ovt-copy', ''); copy.hidden = true;
    copy.appendChild(el('span', null, 'Copy'));
    acts.appendChild(copy);
    if (room && reply.closest('.ovt-turn').querySelector('.ovt-you')) {
      [].forEach.call(app.querySelectorAll('.vb-retry'), function (f) { f.remove(); });
      var again = el('form', 'vb-retry'); again.method = 'post'; again.action = '/vibe/' + room + '/retry';
      var b = el('button', 'ovt-act', 'Try again'); b.type = 'submit'; again.appendChild(b);
      acts.appendChild(again);
    }
    meta.appendChild(acts); reply.appendChild(meta);
  }
  // "How Vibe did this" under an agent task's answer that arrives while the page is open (the server folds it on load).
  function attachHow(li, id) {
    if (!room) return;
    fetch('/api/chat/vibe/' + encodeURIComponent(room) + '/how', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      renderHow(li, d && d.how && d.how[String(id)]);
    }).catch(function () {});
  }
  // A chat answer that arrives with its steps and sources (message.how: { steps, sources, citations }, server/rooms/how.js).
  function sourceSite(u) {
    try { return new URL(String(u)).hostname.replace(/^www\./, ''); } catch (e) { return String(u || ''); }
  }
  function sourceDate(ts) {
    var t = Date.parse(String(ts || ''));
    if (!isFinite(t)) return null;
    try { return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }); } catch (e) { return null; }
  }
  // The same sources the server folds into the answer: resolved URLs, the site they open, and the result's date.
  function sourceChips(info) {
    var out = [], seen = {};
    function add(url, c) {
      url = String(url || '');
      if (!/^https?:\/\//.test(url) || seen[url] || out.length >= 6) return;
      seen[url] = 1;
      out.push({ url: url, site: sourceSite(url), date: sourceDate(c && (c.published_at || c.retrieved_at)) });
    }
    (info.citations || []).forEach(function (c) { add(c.url, c); });
    (info.sources || []).forEach(function (u) { add(u, null); });
    return out;
  }
  function chipLink(c) {
    var a = el('a', 'vb-source'); a.href = c.url; a.rel = 'nofollow ugc noopener'; a.target = '_blank';
    a.appendChild(el('span', 'vb-source-site', c.site));
    if (c.date) a.appendChild(el('span', 'vb-source-date', c.date));
    return a;
  }
  // The id "How Vibe did this" links to: the answer's one set of chips, never a second copy.
  function sourcesId(li) {
    var id = li && li.getAttribute('data-ai');
    return id ? 'vb-sources-' + String(id).replace(/[^a-zA-Z0-9_-]/g, '') : null;
  }
  function renderSources(li, info) {
    var reply = li.querySelector('.ovt-reply');
    if (!info || !reply || reply.querySelector('.vb-sources')) return;
    var links = sourceChips(info);
    if (!links.length) return;
    var ul = el('ul', 'vb-sources'); ul.setAttribute('aria-label', 'Sources');
    var sid = sourcesId(li); if (sid) ul.id = sid;
    links.forEach(function (c) { var row = el('li'); row.appendChild(chipLink(c)); ul.appendChild(row); });
    var ans = reply.querySelector('.ovt-answer');
    if (ans && ans.nextSibling) reply.insertBefore(ul, ans.nextSibling); else reply.appendChild(ul);
  }
  function stepsOf(raw) {
    var h = null; try { h = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch (e) { h = null; }
    return h && h.steps && h.steps.length ? { lines: h.steps, sources: h.sources || [], citations: h.citations || [] } : null;
  }
  function renderHow(li, info) {
    var reply = li.querySelector('.ovt-reply');
    if (!info || !reply || reply.querySelector('.vb-how')) return;
    renderSources(li, info);
    var det = el('details', 'vb-how'); det.appendChild(el('summary', null, 'How Vibe did this'));
    var ul = el('ul');
    (info.lines || []).forEach(function (l) { ul.appendChild(el('li', null, l)); });
    var links = sourceChips(info);
    if (links.length) {
      var src = el('li', 'vb-how-sources');
      var link = el('a', null, 'Sources (' + links.length + ') under this answer');
      var sid = sourcesId(li); if (sid) link.href = '#' + sid;
      src.appendChild(link);
      ul.appendChild(src);
    }
    if (info.actor_url && /^https:\/\/openvibe\.actor\//.test(info.actor_url)) { var li2 = el('li'); var a2 = el('a', null, 'Every step on OpenVibe Agents'); a2.href = info.actor_url; li2.appendChild(a2); ul.appendChild(li2); }
    det.appendChild(ul);
    var meta = reply.querySelector('.ovt-meta');
    if (meta) reply.insertBefore(det, meta); else reply.appendChild(det);
  }

  // ── Vibe writing ──
  // The turn that waits for Vibe: the newest one, open, its live line breathing (nothing spins).
  function waitingTurn() { return app.querySelector('[data-ovt-thread] > .ovt-turn[data-open]'); }
  function setStop(on) { if (stopBtn) stopBtn.hidden = !(on && room); if (sendBtn) sendBtn.hidden = !!(on && room); }
  function clearWait() {
    var w = waitingTurn();
    if (w) {
      w.removeAttribute('data-open');
      var bot = w.querySelector('.ovt-bot');
      if (bot && !bot.querySelector('[data-ovt-answer]:not(.vb-streaming)')) bot.remove();
    }
    if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
    setStop(false);
  }
  function giveUpLater() {
    if (waitTimer) clearTimeout(waitTimer);
    // An answer takes up to a minute with tools; after two the live line gives way to a way forward.
    waitTimer = setTimeout(function () { clearWait(); notice('Vibe did not answer this time. Send your message again, or try again in a minute.'); }, 120000);
  }
  function showWait() {
    var li = waitingTurn();
    if (!li) {
      li = lastTurn();
      if (!li || li.querySelector('.ovt-bot')) { li = el('li', 'ovt-turn'); threadEl().appendChild(li); }
      li.setAttribute('data-open', '');
      var reply = botOf(li);
      var work = el('details', 'ovt-work'); work.open = true; work.setAttribute('data-open', '');
      var sum = el('summary'); var line = el('span', 'ovt-w-live', 'Vibe is writing…'); line.setAttribute('data-ovt-live', '');
      sum.appendChild(line); work.appendChild(sum);
      reply.appendChild(work);
    }
    setStop(true);
    giveUpLater();
  }
  // The answer as it is written (room_ai_delta: the whole text so far): the waiting turn shows it, rendered like the
  // finished answer, until that message arrives and takes its place. Screen readers hear the finished one only.
  function streamText(text) {
    showWait();
    var w = waitingTurn(); if (!w) return;
    var stick = nearBottom();
    var reply = botOf(w);
    var ans = reply.querySelector('.vb-streaming');
    if (!ans) { ans = el('div', 'ovt-answer vb-streaming'); ans.setAttribute('aria-hidden', 'true'); reply.appendChild(ans); }
    if (MD) ans.innerHTML = MD.render(String(text || '')); else ans.textContent = String(text || '');
    giveUpLater();
    if (stick) toBottom();
  }
  function notice(text) {
    var old = app.querySelector('.vb-live-notice'); if (old) old.remove();
    var p = el('p', 'oc-notice oc-error vb-live-notice', text); p.setAttribute('role', 'alert');
    var scroll = app.querySelector('.ovt-scroll'); (scroll || app).appendChild(p); toBottom();
  }
  function add(m) {
    if (!m || have(m.id)) return;
    latest = Math.max(latest, Number(m.id) || 0);
    var stick = nearBottom();
    if (m.ai_member_id) {
      // The answer takes the waiting turn's place, or the newest turn that has none yet, or a turn of its own.
      var li = waitingTurn() || lastTurn();
      if (!li || (li.querySelector('.ovt-bot') && !li.hasAttribute('data-open'))) { li = el('li', 'ovt-turn'); threadEl().appendChild(li); }
      if (waitTimer) { clearTimeout(waitTimer); waitTimer = null; }
      setStop(false);
      li.removeAttribute('data-open');
      li.setAttribute('data-ai', String(m.id));
      fillAnswer(botOf(li), m);
      // A finished answer: read aloud when the person turned it on (public/web/vibe-speak.js decides).
      try { app.dispatchEvent(new CustomEvent('vb-answer', { detail: m })); } catch (e) {}
      li.classList.add('is-fresh');
      kitEnhance(li);
      refreshRail();
      if (/^✅ Done:/.test(String(m.message || ''))) attachHow(li, m.id);
      else if (m.how) renderHow(li, stepsOf(m.how));
    } else {
      // The line sent from here already shows (without an id until the server answered): give it its id.
      var pending = app.querySelector('[data-ovt-thread] > .ovt-turn:not([data-me]) > .ovt-you');
      if (pending && Number(m.user_id) === Number(cfg.me)) pending.parentNode.setAttribute('data-me', String(m.id));
      else threadEl().appendChild(meTurn(m.message, m.id));
    }
    if (stick) toBottom();
  }
  function vibeActions(li) {
    if (!li || !window.OVMessages || !room) return;
    var id = li.getAttribute('data-me'); if (!id) return;
    var bubble = li.querySelector('.ovt-you .ovt-bubble'); if (!bubble) return;
    var raw = bubble.dataset.raw || String(bubble.textContent || '').replace(/^You said:/, '');
    window.OVMessages.actions(li, ['edit'], { mine: true, message: { id: Number(id), message: raw, edited_at: bubble.dataset.editedAt || null }, onAction: function (a) { if (a === 'edit') startVibeEdit(li); } });
  }
  function applyEdited(m) {
    var li = have(m && m.id), bubble = li && li.querySelector('.ovt-you .ovt-bubble');
    if (!bubble) return;
    bubble.textContent = '';
    bubble.appendChild(el('span', 'oc-sr', 'You said:'));
    bubble.appendChild(document.createTextNode(String(m.message || '')));
    bubble.dataset.raw = String(m.message || '');
    Array.prototype.forEach.call(li.querySelectorAll('.vb-edited, .ovm-edited'), function (x) { x.remove(); });
    if (m.edited_at && window.OVMessages) window.OVMessages.edited(bubble, m.edited_at);
    vibeActions(li);
  }
  // Editing your own message, in Vibe's box: the same bar and keys as the shared composer (rule 138).
  var vibeEditing = null;
  function startVibeEdit(li) {
    if (!li || !room || !form) return;
    var bubble = li.querySelector('.ovt-you .ovt-bubble'); if (!bubble) return;
    var id = li.getAttribute('data-me'); if (!id) return;
    var raw = bubble.dataset.raw || String(bubble.textContent || '').replace(/^You said:/, '');
    cancelVibeEdit();
    var draft = input.value;
    var bar = el('div', 'oc-bar vb-edit-bar');
    bar.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/></svg><b>Editing your message</b><span>Enter saves · Esc cancels</span>';
    var x = el('button', 'oc-bar-x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Stop editing');
    bar.appendChild(x);
    form.insertBefore(bar, form.firstChild);
    form.classList.add('is-editing');
    input.value = raw; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    function stop(restore) {
      input.removeEventListener('keydown', keys, true);
      form.removeEventListener('submit', submit, true);
      if (bar.parentNode) bar.remove();
      form.classList.remove('is-editing');
      input.value = restore ? draft : draft;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      vibeEditing = null;
      input.focus();
    }
    function save() {
      var body = input.value.trim();
      if (!body) { notice('A message can\'t be empty.'); return; }
      fetch('/api/chat/rooms/' + encodeURIComponent(room) + '/messages/' + encodeURIComponent(id), { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: body }) })
        .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw Error(d.error || 'Could not edit'); applyEdited(d.message); stop(false); }); })
        .catch(function (err) { notice(err.message); });
    }
    function keys(e) {
      if (!vibeEditing) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); stop(true); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.stopImmediatePropagation(); save(); }
    }
    function submit(e) { if (!vibeEditing) return; e.preventDefault(); e.stopImmediatePropagation(); save(); }
    x.addEventListener('click', function () { stop(true); });
    input.addEventListener('keydown', keys, true);
    form.addEventListener('submit', submit, true);
    vibeEditing = { stop: stop };
  }
  function cancelVibeEdit() { if (vibeEditing) vibeEditing.stop(true); }
  function hydrateVibe() {
    if (!window.OVMessages) return;
    Array.prototype.forEach.call(app.querySelectorAll('.ovt-turn[data-me]'), function (li) {
      var bubble = li.querySelector('.ovt-you .ovt-bubble'); if (!bubble) return;
      var mark = li.querySelector('.vb-edited');
      if (mark) { var at = mark.getAttribute('data-edited-at'); mark.remove(); if (at) { bubble.dataset.editedAt = at; window.OVMessages.edited(bubble, at); } }
      if (!bubble.dataset.raw) bubble.dataset.raw = String(bubble.textContent || '').replace(/^You said:/, '');
      vibeActions(li);
    });
  }

  // ── The canvas (plan HO9): the agent's data panel beside the chat ─────────────────────────────────────────────
  // Only the newest task in the chat, and only when OpenVibe.Actor holds it (the task's actor_task is the tsk_…
  // thread). The document is read in the browser with the person's own Network token — the Actor API allows that one
  // read from openvibe.chat and refuses cookies — and drawn by openvibe-shared's ov-canvas.js. It is read-only here:
  // checklist boxes disabled, buttons not drawn, and one link to the Actor thread where the person can tick or press.
  // The wide third column and the closed fold above the composer share the same document, as on Actor.
  var ACTOR = 'https://openvibe.actor';
  var CANVAS_THREAD = /^tsk_[0-9A-HJKMNP-TV-Z]{26}$/;
  var canvas = cfg.canvas && CANVAS_THREAD.test(String(cfg.canvas.thread || '')) ? cfg.canvas : null;
  var canvasVersion = 0, canvasTimer = 0, canvasBusy = false, canvasUpdatedTimer = 0;
  function canvasRoot() { return app.querySelector('.ovt[data-ovt]'); }
  function canvasIsOpen() { return !!(canvas && (canvas.status === 'queued' || canvas.status === 'running')); }
  function canvasItems(n) { return n + (n === 1 ? ' item' : ' items'); }
  function canvasCountSpan() { var span = el('span', 'vbc-count'); span.setAttribute('data-vb-canvas-count', ''); return span; }
  function canvasLink() {
    var a = el('a', 'vbc-link', 'Open in Actor to tick or press');
    a.href = ACTOR + '/chat/' + encodeURIComponent(canvas.thread);
    a.target = '_blank'; a.rel = 'noopener';
    return a;
  }
  function canvasBody() {
    var body = el('div', 'vbc-body');
    var host = el('div', 'vbc-host'); host.setAttribute('data-vb-canvas-host', '');
    body.appendChild(host); body.appendChild(canvasLink());
    return body;
  }
  function canvasWide() {
    var root = canvasRoot(); if (!root || !canvas) return null;
    var box = root.querySelector('.vbc-wide');
    if (box) return box;
    box = el('aside', 'ovt-panel vbc vbc-wide');
    box.setAttribute('aria-label', 'Canvas'); box.setAttribute('data-vb-canvas', ''); box.setAttribute('data-thread', canvas.thread);
    var head = el('div', 'ovt-panel-head');
    head.appendChild(el('h2', null, 'Canvas')); head.appendChild(canvasCountSpan());
    box.appendChild(head); box.appendChild(canvasBody());
    root.appendChild(box); root.classList.add('has-panel');
    return box;
  }
  function canvasPhone() {
    var root = canvasRoot(); if (!root || !canvas) return null;
    var box = root.querySelector('.vbc-phone');
    if (box) return box;
    var dock = root.querySelector('.ovt-dock'); if (!dock) return null;
    box = el('details', 'vbc vbc-phone');
    box.setAttribute('data-vb-canvas', ''); box.setAttribute('data-thread', canvas.thread);
    var sum = el('summary');
    sum.appendChild(el('span', 'vbc-label', 'Canvas'));
    var sep = el('span', 'vbc-sep', '·'); sep.setAttribute('aria-hidden', 'true'); sum.appendChild(sep);
    sum.appendChild(canvasCountSpan());
    var up = el('span', 'vbc-updated', 'updated');
    up.setAttribute('data-vb-canvas-updated', ''); up.setAttribute('aria-live', 'polite'); up.hidden = true; sum.appendChild(up);
    var chev = el('span', 'vbc-chev', '▾'); chev.setAttribute('aria-hidden', 'true'); sum.appendChild(chev);
    box.appendChild(sum); box.appendChild(canvasBody());
    dock.insertBefore(box, dock.firstChild);
    // Closed first; the person's choice lasts for this visit, as on Actor.
    var key = 'ov-canvas-open:' + canvas.thread;
    try { if (window.sessionStorage && sessionStorage.getItem(key) === '1') box.open = true; } catch (e) { /* private mode */ }
    box.addEventListener('toggle', function () {
      try { if (window.sessionStorage) sessionStorage.setItem(key, box.open ? '1' : '0'); } catch (e) { /* private mode */ }
    });
    return box;
  }
  function canvasPaint(doc) {
    if (!canvas || !doc || !window.OVCanvas) return;
    // A canvas never acts here: the buttons live on the Actor thread the link opens. The checklist draws disabled
    // because no onCheck is given, which is the renderer's own read-only mode.
    var shown = {
      canvas: doc.canvas, version: doc.version, title: doc.title, updated_at: doc.updated_at,
      blocks: (Array.isArray(doc.blocks) ? doc.blocks : []).filter(function (b) { return b && b.type !== 'button'; }),
    };
    if (!window.OVCanvas.valid(shown)) return;
    [canvasWide(), canvasPhone()].forEach(function (box) {
      var host = box && box.querySelector('[data-vb-canvas-host]');
      if (host) window.OVCanvas.render(host, shown, {});
    });
    [].forEach.call(app.querySelectorAll('[data-vb-canvas-count]'), function (node) { node.textContent = canvasItems(shown.blocks.length); });
    canvasVersion = Number(doc.version) || canvasVersion;
  }
  function canvasClear() {
    [].forEach.call(app.querySelectorAll('[data-vb-canvas]'), function (box) { box.remove(); });
    var root = canvasRoot(); if (root) root.classList.remove('has-panel');
    canvasVersion = 0;
  }
  function canvasUpdated() {
    var node = app.querySelector('.vbc-phone [data-vb-canvas-updated]');
    if (!node) return;
    node.hidden = false;
    if (canvasUpdatedTimer) clearTimeout(canvasUpdatedTimer);
    canvasUpdatedTimer = setTimeout(function () { node.hidden = true; canvasUpdatedTimer = 0; }, 4000);
  }
  function canvasSchedule() {
    if (canvasTimer) { clearTimeout(canvasTimer); canvasTimer = 0; }
    if (!canvasIsOpen()) return;
    canvasTimer = setTimeout(function () { canvasTimer = 0; canvasFetch(); }, 30000);
  }
  function canvasFetch() {
    if (!canvas || !cfg.signedIn || canvasBusy || !CANVAS_THREAD.test(String(canvas.thread || ''))) return;
    var tok = token(); if (!tok) return;
    canvasBusy = true;
    fetch(ACTOR + '/api/v1/me/canvases?thread=' + encodeURIComponent(canvas.thread), {
      // The person's own Bearer, no credentials mode: Actor refuses a cookie from another site.
      credentials: 'omit', headers: { authorization: 'Bearer ' + tok, accept: 'application/json' },
    }).then(function (r) {
      if (r.status === 401 || r.status === 403) return { stop: true };
      return r.ok ? r.json() : null;
    }).then(function (j) {
      if (j && j.stop) { canvas = null; canvasClear(); return; }
      var doc = j && Array.isArray(j.canvases) ? j.canvases[0] : null;
      if (!doc) { canvasClear(); return; }
      if (canvasVersion && Number(doc.version) > canvasVersion) canvasUpdated();
      canvasPaint(doc);
    }).catch(function () { /* offline: the panel stays as it was, and asks again while the task runs */ })
      .then(function () { canvasBusy = false; canvasSchedule(); });
  }
  function canvasRefreshNow() {
    if (canvasTimer) { clearTimeout(canvasTimer); canvasTimer = 0; }
    canvasFetch();
  }
  function canvasWatch(task) {
    var thread = task && task.actor_task ? String(task.actor_task) : '';
    if (!CANVAS_THREAD.test(thread)) return false;
    canvas = { thread: thread, task: task.id, status: task.status };
    canvasClear();
    canvasRefreshNow();
    return true;
  }
  function canvasTaskStatus(task) {
    if (!canvas || !task || Number(task.id) !== Number(canvas.task)) return;
    var status = String(task.status || canvas.status);
    if (status === canvas.status) return;
    canvas.status = status;
    canvasRefreshNow();
  }
  function canvasInit() { if (canvas) canvasFetch(); }

  // ── Live ──
  function catchUp() {
    if (!room) return Promise.resolve();
    return fetch('/api/chat/rooms/' + encodeURIComponent(room) + '/messages?after=' + latest + '&limit=200', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d && d.messages) d.messages.forEach(add); })
      .catch(function () {});
  }
  function removeMessage(id) {
    // An answer taken back is no longer read aloud (public/web/vibe-speak.js), nor paid for.
    try { app.dispatchEvent(new CustomEvent('vb-answer-gone', { detail: { id: Number(id) } })); } catch (e) {}
    var li = have(id); if (!li) return;
    if (li.getAttribute('data-me') === String(Number(id))) li.remove();
    else { var bot = li.querySelector('.ovt-bot'); if (bot) bot.remove(); li.removeAttribute('data-ai'); if (!li.querySelector('.ovt-you')) li.remove(); }
  }
  function connect() {
    if (!room || !window.WebSocket) return;
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
    ws.onopen = function () { delay = 1000; ws.send(JSON.stringify({ type: 'join_room', room: room, token: token() })); };
    ws.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type === 'room_joined') catchUp();
      else if (m.type === 'room_message' && m.room === room) add(m.message);
      else if (m.type === 'room_message_edited' && m.room === room) applyEdited(m.message);
      else if (m.type === 'room_ai_typing' && m.room === room) { showWait(); if (nearBottom()) toBottom(); }
      else if (m.type === 'room_ai_delta' && m.room === room) streamText(m.text);
      else if (m.type === 'room_message_deleted' && m.room === room) removeMessage(m.id);
      else if (m.type === 'room_task' && m.room === room) canvasTaskStatus(m.task);
      else if (m.type === 'auth_revoked') notice('You were signed out. Sign in again to keep chatting.');
    };
    ws.onclose = function () { ws = null; if (room) { setTimeout(connect, delay); delay = Math.min(delay * 2, 30000); } };
  }

  // ── The chats (the network's sidebar, kit.sidebar): rebuilt from data with text nodes after each answer ──
  function refreshRail() {
    fetch('/api/chat/vibe?limit=100', { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
      if (!d) return;
      var allow = document.getElementById('vb-allow');
      if (allow && d.allowance && !allow.hasAttribute('data-own')) allow.textContent = Math.max(0, d.allowance.per_day - d.allowance.used_today) + ' of ' + d.allowance.per_day + ' answers left today';
      var secs = app.querySelector('#vb-rail .ovk-sidebar-secs'); if (!secs || !d.chats) return;
      if (new URLSearchParams(location.search).get('q')) return;   // search results stay until the search is left
      var start = new Date(); start.setUTCHours(0, 0, 0, 0);
      var groups = [{ label: 'Today', chats: [] }, { label: 'Earlier', chats: [] }];
      d.chats.forEach(function (c) { var at = Date.parse(String(c.last_message_at).indexOf('T') < 0 ? String(c.last_message_at).replace(' ', 'T') + 'Z' : c.last_message_at); (at >= start.getTime() ? groups[0] : groups[1]).chats.push(c); });
      secs.textContent = '';
      groups.forEach(function (g) {
        if (!g.chats.length) return;
        var sec = el('section', 'ovk-sidebar-sec');
        sec.appendChild(el('h2', 'ovk-sidebar-h', g.label));
        g.chats.forEach(function (c) {
          var a = el('a', 'ovk-sidebar-item' + (c.slug === room ? ' is-here' : '')); a.href = '/vibe/' + c.slug;
          if (c.slug === room) a.setAttribute('aria-current', 'page');
          a.appendChild(el('span', 'ovk-sidebar-t', c.name));
          sec.appendChild(a);
        });
        secs.appendChild(sec);
      });
    }).catch(function () {});
  }
  // The search's words come back into the box from the address (the page never repeats them).
  var q = app.querySelector('#vb-rail .ovk-sidebar-find input');
  var searched = null;
  try { searched = new URLSearchParams(location.search).get('q'); } catch (e) { searched = null; }
  if (q && searched) q.value = searched.slice(0, 80);
  // Forms that undo something (Memory's "Forget everything") ask first.
  [].forEach.call(app.querySelectorAll('form[data-vb-confirm]'), function (f) { f.addEventListener('submit', function (e) { if (!window.confirm(f.getAttribute('data-vb-confirm'))) e.preventDefault(); }); });
  var del = app.querySelector('[data-vb-delete]');
  if (del) del.addEventListener('submit', function (e) { if (!window.confirm('Delete this chat? Its messages go too.')) e.preventDefault(); });

  // ── Modes: the box says what the chosen one will do ──
  if (form) [].forEach.call(form.querySelectorAll('input[name="mode"]'), function (r) {
    r.addEventListener('change', function () { if (r.checked && input && r.getAttribute('data-placeholder') && !form.dataset.signin) input.placeholder = r.getAttribute('data-placeholder'); input.focus(); });
  });

  // ── Stop: what Vibe wrote so far stays as its answer (POST /api/chat/vibe/:slug/stop) ──
  if (stopBtn) stopBtn.addEventListener('click', function (e) {
    e.preventDefault();
    if (!room) return;
    stopBtn.disabled = true;
    fetch('/api/chat/vibe/' + encodeURIComponent(room) + '/stop', { method: 'POST', credentials: 'same-origin' })
      .catch(function () {}).then(function () { stopBtn.disabled = false; });
  });

  // ── A guest's question (11-20; plan §V.1, the owner's register #801) ──
  // OpenVibeGuestAsk (openvibe-shared 4.330.0, served at /shared/ov-guest-ask.js) does the quick check and asks
  // Network; the turn is drawn here like any other (the answer through VibeMarkdown, which escapes first). Where the
  // script is not there (an older Shared), the visitor signs in as before, the draft kept.
  var guestBusy = false, guestLoading = null;
  function guestLib() {
    if (window.OpenVibeGuestAsk) return Promise.resolve(window.OpenVibeGuestAsk);
    if (guestLoading) return guestLoading;
    guestLoading = new Promise(function (resolve, reject) {
      var sc = document.createElement('script'); sc.src = '/shared/ov-guest-ask.js'; sc.async = true;
      sc.onload = function () { if (window.OpenVibeGuestAsk) resolve(window.OpenVibeGuestAsk); else reject(new Error('ov-guest-ask.js')); };
      sc.onerror = function () { guestLoading = null; sc.remove(); reject(new Error('ov-guest-ask.js')); };
      document.head.appendChild(sc);
    });
    return guestLoading;
  }
  function signInLink(label) {
    // The models a guest picked come with them through the sign-in (12-08: a guest's picks were dropped).
    var models = modelsForTurn();
    var next = location.pathname + (models.length ? '?models=' + models.join(',') : '');
    var a = el('a', 'vb-guest-signin', label); a.href = '/auth/login?next=' + encodeURIComponent(next);
    return a;
  }
  function guestAsk(text) {
    // Busy from the first send, before the script has loaded: a second send then would ask (and count) twice.
    if (guestBusy) return;
    guestBusy = true;
    guestLib().then(function (G) {
      var li = meTurn(text, null); threadEl().appendChild(li);
      var reply = botOf(li);
      var work = el('details', 'ovt-work'); work.open = true;
      var sum = el('summary'); sum.appendChild(el('span', 'ovt-w-live', 'Vibe is writing\u2026')); work.appendChild(sum);
      reply.appendChild(work);
      input.value = ''; changed(); toBottom();
      return G.ask(text, { site: 'chat' }).then(function (d) {
        work.remove();
        var ans = el('div', 'ovt-answer');
        if (MD) ans.innerHTML = MD.render(String(d.answer || '')); else ans.textContent = String(d.answer || '');
        reply.appendChild(ans);
        // A guest is answered by Auto whatever they picked (12-08, the config agent's walk: three models picked, one answer,
        // and nothing said so). Say it, and let the sign-in ask the ones they picked.
        var models = modelsForTurn();
        var picked = models.length > 1 ? 'the ' + models.length + ' models you picked' : models.length ? modelLabel(models[0]) : '';
        var left = d.left == null ? 'Answered as an anon. ' : d.left > 0 ? d.left + ' more today as an anon. ' : 'Your last anon question today. ';
        // Network's receipt (plan #329): an answer it did not count says so, not that one was spent.
        if (d.counted === false) left = 'That one did not count. ' + (d.left == null ? '' : left);
        var note = el('p', 'vb-guest-note', picked ? 'Answered by Auto as an anon, not ' + picked + '. ' + left : left);
        note.appendChild(signInLink(picked ? 'Sign in (free) to ask ' + (models.length > 1 ? 'them side by side' : 'it') : 'Sign in (free) for 100 a day'));
        reply.appendChild(note);
      }, function (err) {
        work.remove();
        if (err && err.code === 'guest.cancelled') return;
        // Plan #329 (12-22): a refusal or an empty reply is not an answer, so it is drawn muted, not as an error.
        // A refusal counted, and the same words would be refused and counted again: they stay out of the box. An empty
        // reply did not count: the words go back to be asked another way. Nothing left today: only the sign-in.
        // (An ov-guest-ask.js without kind(): limited or failed, as before.)
        var kind = typeof G.kind === 'function' ? G.kind(err) : G.limited(err) ? 'limited' : 'failed';
        // Muted by its code too: a refusal or an empty reply that left none today is still not an answer.
        var code = err && err.code;
        var none = kind === 'refused' || kind === 'empty' || code === 'guest.answer_refused' || code === 'guest.answer_empty';
        var words = (err && err.message) || 'Vibe could not answer right now. Try again in a moment.';
        // Older Network versions use the old name in their quota receipts. Only adapt that UI phrase,
        // not authored answers, the endpoint, or the error code.
        if (typeof code === 'string' && code.startsWith('guest.')) {
          words = words.replace(/\b([Gg])uest (?=questions?\b)/g, function (_, first) { return first === 'G' ? 'Anon ' : 'anon '; });
        }
        // Network's words carry the receipt; where they do not (only its fields came), say it from them.
        if (err && typeof err.counted === 'boolean' && !/\bcount/i.test(words)) {
          words += err.left == null ? (err.counted ? ' That counted.' : ' That did not count.')
            : ' That ' + (err.counted ? 'counted' : 'did not count') + ': ' + (err.left === 0 ? 'no' : err.left) + ' anon question' + (err.left === 1 ? '' : 's') + ' left today.';
        }
        var p = el('p', none ? 'vb-guest-note is-none' : 'oc-notice oc-error vb-guest-note', words);
        p.setAttribute('role', none ? 'status' : 'alert');
        if (kind !== 'failed') { p.appendChild(document.createTextNode(' ')); p.appendChild(signInLink(kind === 'limited' ? 'Sign in (free)' : 'Sign in (free) to ask more')); }
        if ((kind === 'empty' || kind === 'failed') && !input.value) { input.value = text; changed(); }
        reply.appendChild(p);
      }).then(function () { guestBusy = false; toBottom(); });
    }, function () {
      guestBusy = false;
      // No guest core here: sign in as before, the draft kept.
      store(function (s) { s.setItem(DRAFT, text); });
      location.href = '/auth/login?next=' + encodeURIComponent(location.pathname);
    });
  }

  // ── Sending ──
  if (form) form.addEventListener('submit', function (e) {
    if (e.submitter && e.submitter === stopBtn) { e.preventDefault(); return; }
    var text = input.value.trim();
    if (!text && !picture && !attachments.length) { e.preventDefault(); return; }
    if (form.dataset.signin) {
      e.preventDefault();
      // 11-20 (plan §V.1 guests): a signed-out visitor's question in Chat mode is answered here, three a day
      // (openvibe-shared ov-guest-ask.js through OpenVibe.Network). A picture, files or another mode sign in first.
      var guestMode = form.querySelector('input[name="mode"]:checked');
      if (text && !picture && !attachments.length && (!guestMode || guestMode.value === 'chat')) { guestAsk(text); return; }
      // Signed out: the draft waits in this browser while they sign in, and comes back in the composer.
      store(function (s) { s.setItem(DRAFT, text); });
      location.href = '/auth/login?next=' + encodeURIComponent(location.pathname);
      return;
    }
    if (!window.fetch || sending) return;
    var modeEl = form.querySelector('input[name="mode"]:checked'), mode = modeEl ? modeEl.value : 'chat';
    if (mode !== 'chat' && attachments.length) { e.preventDefault(); notice('Files go with a Chat message. Switch to Chat.'); return; }
    if (pendingFiles()) { e.preventDefault(); notice('Give the files a moment to finish uploading.'); return; }
    if (picture && attachments.length) { e.preventDefault(); notice('Send the picture or the files, one at a time.'); return; }
    e.preventDefault();
    sending = true;
    var old = app.querySelector('.vb-live-notice'); if (old) old.remove();
    var sendingPicture = picture;
    var sendingFiles = attachments.map(function (a) { return a.ref; });
    var mine = meTurn(text, null, sendingPicture && sendingPicture.url);
    threadEl().appendChild(mine);
    showWait(); toBottom();
    input.value = ''; picture = null; if (previewEl) { previewEl.textContent = ''; previewEl.hidden = true; } input.required = true; changed();
    var url, init;
    if (mode !== 'chat' && !sendingPicture) {
      // Research, Agent or Code: an agent task of this chat; Vibe says it is on it, and the result comes back here.
      url = room ? '/api/chat/vibe/' + encodeURIComponent(room) + '/ask' : '/api/chat/vibe';
      init = { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text, mode: mode }) };
    } else if (sendingPicture) {
      // The picture is the body; the question rides in X-Caption. A new chat starts with it (/api/chat/vibe/picture).
      url = room ? '/api/chat/rooms/' + encodeURIComponent(room) + '/pictures' : '/api/chat/vibe/picture';
      init = { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': sendingPicture.file.type, 'X-Caption': encodeURIComponent(text) }, body: sendingPicture.file };
    } else {
      url = room ? '/api/chat/rooms/' + encodeURIComponent(room) + '/messages' : '/api/chat/vibe';
      init = { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text, timezone: timezone(), files: sendingFiles }) };
    }
    function putBack(msg) { mine.remove(); clearWait(); input.value = text; if (sendingPicture) { choosePicture(sendingPicture.file); if (meter) meter.update({ state: 'failed', message: msg }); } changed(); notice(msg); }
    var request;
    if (sendingPicture) {
      if (progressEl) progressEl.hidden = false;
      if (meter) meter.update({ state: 'sending', done: 0, total: sendingPicture.file.size });
      request = pictureRequest(url, sendingPicture.file, init.headers);
    } else {
      request = fetch(url, init).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }, function () { return { ok: r.ok, d: null }; }); });
    }
    request
      .then(function (x) {
        if (!x.ok) { putBack((x.d && x.d.error) || 'That did not send. Try again.'); return; }
        if (x.d.message && x.d.message.id) { mine.setAttribute('data-me', String(x.d.message.id)); latest = Math.max(latest, Number(x.d.message.id)); }
        clearAttachments();
        // A Research, Agent or Code task just became the chat's newest: its canvas is the one to draw from now on.
        if (x.d && x.d.task && !canvasWatch(x.d.task)) { canvas = null; canvasClear(); }
        if (!room && x.d.room) {
          room = x.d.room.slug;
          history.replaceState(null, '', '/vibe/' + room);
          var titleEl = app.querySelector('.ovt-title'); if (titleEl) titleEl.textContent = x.d.room.name;
          document.title = x.d.room.name + ' · Vibe · OpenVibe.Chat';
          form.action = '/vibe/' + room;
          setStop(true);
          refreshRail();
          connect();
        }
      })
      .catch(function () { putBack('You seem to be offline. Your message is back in the box.'); })
      .then(function () {
        sending = false;
        if (sendingPicture && meter) {
          meter.update({ state: 'done', done: sendingPicture.file.size, total: sendingPicture.file.size });
          if (progressEl) setTimeout(function () { progressEl.hidden = true; }, 900);
        }
      });
  });

  // Try again: Vibe's last answer goes and a new one is written (POST /api/chat/vibe/:slug/retry).
  app.addEventListener('submit', function (e) {
    var f = e.target.closest('.vb-retry'); if (!f || !room) return;
    e.preventDefault();
    var li = f.closest('.ovt-turn');
    var answerId = li ? Number(li.getAttribute('data-ai')) || 0 : 0;
    fetch('/api/chat/vibe/' + encodeURIComponent(room) + '/retry', { method: 'POST', credentials: 'same-origin' })
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }, function () { return { ok: r.ok, d: null }; }); })
      .then(function (x) {
        if (!x.ok) { notice((x.d && x.d.error) || 'That did not work. Try again in a minute.'); return; }
        // The answer it replaces is no longer read aloud (public/web/vibe-speak.js).
        var removed = Number(x.d && x.d.removed) || answerId;
        if (removed) { try { app.dispatchEvent(new CustomEvent('vb-answer-gone', { detail: { id: removed } })); } catch (e) {} }
        if (li) { var bot = li.querySelector('.ovt-bot'); if (bot) bot.remove(); li.removeAttribute('data-ai'); }
        showWait(); toBottom();
      })
      .catch(function () { notice('You seem to be offline.'); });
  });
  if (cfg.waiting) showWait();
  var compareRows = app.querySelectorAll('[data-vb-question]');
  if (compareRows.length) {
    app.addEventListener('click', function (e) {
      var tab = e.target.closest('[data-vb-tab]');
      if (tab) {
        var wrap = tab.closest('[data-vb-question]'), index = tab.getAttribute('data-vb-tab');
        wrap.querySelectorAll('[data-vb-tab]').forEach(function (x) { x.classList.toggle('is-active', x === tab); x.setAttribute('aria-selected', String(x === tab)); });
        wrap.querySelectorAll('[data-vb-answer]').forEach(function (x) { x.classList.toggle('is-active', x.getAttribute('data-vb-answer') === index); });
        return;
      }
      var copy = e.target.closest('[data-vb-copy]');
      if (copy) { var section = copy.closest('[data-vb-answer]'); if (navigator.clipboard) navigator.clipboard.writeText(section.querySelector('[data-vb-text]').textContent); return; }
      var pick = e.target.closest('[data-vb-pick]'), prefer = e.target.closest('[data-vb-prefer]');
      if (!pick && !prefer) return;
      var button = pick || prefer, model = button.getAttribute(pick ? 'data-vb-pick' : 'data-vb-prefer');
      fetch(pick ? '/api/vibe/pick' : '/api/vibe/prefer', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message_id: Number(button.getAttribute('data-vb-message')), model: model }) })
        .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'That did not work'); return d; }); })
        .then(function () { if (pick) { comparing = false; chosenModels = [model]; syncModelChip(); } else { button.textContent = 'Preference recorded'; button.disabled = true; } })
        .catch(function (err) { notice(err.message); });
    });
    // Read aloud (public/web/vibe-speak.js decides whether): a comparison still being written when the page opened is
    // handed over once every model is done, as one answer: the open tab's when it finished, else the first finished.
    // Its own name: `comparing` (above) is the model choice, and a var here would be that same variable.
    var pendingCompare = {};
    compareRows.forEach(function (w) { if (w.querySelector('.vb-pulse')) pendingCompare[w.getAttribute('data-vb-question')] = true; });
    function compareEnded(wrap, m) {
      var key = String(Number(m.id));
      if (!pendingCompare[key]) return;
      for (var k = 0; k < m.answers.length; k++) if (m.answers[k].status !== 'finished' && m.answers[k].status !== 'failed') return;
      delete pendingCompare[key];
      var tab = wrap.querySelector('[data-vb-tab].is-active'), at = tab ? Number(tab.getAttribute('data-vb-tab')) : 0;
      var one = m.answers[at] && m.answers[at].status === 'finished' ? m.answers[at] : m.answers.filter(function (a) { return a.status === 'finished'; })[0];
      if (!one) return;
      try { app.dispatchEvent(new CustomEvent('vb-answer', { detail: { compare: Number(m.id), model: modelLabel(one.model), message: one.text } })); } catch (e) {}
    }
    // A refused answer's receipt (what OpenVibe AI said, its code, the run or request), folded under it as the page draws it.
    function receiptUnder(body, lines, id, messageId, slot) {
      if (!Array.isArray(lines) || !lines.length || body.parentNode.querySelector('.vb-how')) return;
      var details = el('details', 'vb-how'); details.appendChild(el('summary', null, 'How Vibe did this'));
      var list = el('ul'); lines.forEach(function (l) { list.appendChild(el('li', null, String(l))); }); details.appendChild(list);
      body.parentNode.insertBefore(details, body.nextSibling);
      if (typeof id !== 'string' || id.length !== 31 || !/^rcpt_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) return;
      var target = 'compare-receipt-' + Number(messageId) + '-' + slot;
      var entry = el('li', null, 'Receipt: ' + id + ' · '); entry.id = target; entry.tabIndex = -1;
      var api = el('a', 'vb-receipt-link', 'Receipt API'); api.href = 'https://ai.openvibe.services/v1/receipts/' + encodeURIComponent(id); api.rel = 'noreferrer';
      entry.appendChild(api); list.appendChild(entry);
      var jump = el('a', 'vb-receipt-link', 'View refusal receipt'); jump.href = '#' + target;
      body.parentNode.insertBefore(jump, details);
    }
    function refreshCompare() {
      if (!room) return;
      fetch('/api/vibe/chat?slug=' + encodeURIComponent(room), { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
        if (!d) return;
        (d.messages || []).forEach(function (m) {
          if (!m.answers) return;
          var wrap = app.querySelector('[data-vb-question="' + m.id + '"]'); if (!wrap) return;
          m.answers.forEach(function (a, i) {
            var panel = wrap.querySelector('[data-vb-answer="' + i + '"]'); if (!panel) return;
            var body = panel.querySelector('[data-vb-text]');
            if (a.status === 'finished') body.innerHTML = MD.render(a.text);
            else if (a.status === 'failed') { body.textContent = a.error || 'Could not answer'; receiptUnder(body, a.receipt, a.receipt_id, m.id, i); }
            companySaysUnder(body, a.status === 'finished' ? a : {});
            var head = panel.querySelector('small'); if (head && a.status === 'finished') head.textContent = [a.provider, a.cost_usd == null ? null : '$' + Number(a.cost_usd).toFixed(4), a.ms == null ? null : (a.ms / 1000).toFixed(1) + 's'].filter(Boolean).join(' · ');
            var dot = wrap.querySelector('[data-vb-tab="' + i + '"] span'); if (dot) dot.textContent = a.status === 'finished' ? '●' : '○';
          });
          compareEnded(wrap, m);
        });
      }).catch(function () {});
    }
    refreshCompare(); setInterval(refreshCompare, 1500);
  }
  hydrateVibe();
  canvasInit();
  connect();
  window.addEventListener('pagehide', function () { var w = ws; room = null; if (w) w.close(); });
})();
