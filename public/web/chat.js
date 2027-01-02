/* openvibe.chat client: the live global feed over /ws/chat and a quicker composer; DMs and the inbox
   refresh every few seconds. Pages work without this file (server-rendered, forms post); it only adds
   liveness. User text is always set with textContent, never parsed as HTML. */
(function () {
  'use strict';
  var cfg = (window.__OV_PAGE && window.__OV_PAGE.chat) || null;
  if (!cfg) return;
  // Room and server opens (12-26): the page's <main data-ov-view-open="chat:room:<id>"> (and, for a public server's
  // channel with CHAT_VIEWS_SERVER_OPENS on, a hidden data-ov-view-open="chat:server:<slug>" marker) are opened by
  // openvibe-shared's ov-views.js by itself, once each, and stopped when the page is left; nothing here calls
  // OpenVibeViews.open. A room's or channel's page carries them as data-oc-view-wait until its socket confirms a
  // public join (startViewOpens below). A private room and a private server's page carry neither. A DM never gets a ref here: a DM
  // is private to its two people.
  // A post in this room (12-16, views in Chat): the poster is a chatter in it, not a lurker. Guarded (older shared
  // pins have no chat()); a DM, a private room and a private server's channel never reach here because their pages
  // carry no openRef - a DM is recorded for nobody, ever.
  function recordChatView() {
    var ref = cfg.openRef;
    // A room's page records a post only while its socket has confirmed a public join (viewsLive, below).
    if (!ref || (!viewsLive && viewMarks('data-oc-view-wait').length) || !window.OpenVibeViews || typeof window.OpenVibeViews.chat !== 'function') return;
    try { window.OpenVibeViews.chat(ref); } catch (e) { /* view counting is optional */ }
  }
  // A room's, a channel's or a forum's page (server/web/layout.js viewOpensAfterJoin) carries its markers as
  // data-oc-view-wait, which ov-views.js does not read: they open only once this page's room socket has confirmed a
  // public join (room_joined counted: true), and pause when that socket closes, so a tab whose socket never joins, or is
  // cut off while the owner makes the room or server private, sends Media no further open time (review of #942,
  // 12-28, point 1). A rejoin that is confirmed public opens them again.
  function viewMarks(attr) { return document.querySelectorAll ? document.querySelectorAll('[' + attr + ']') : []; }
  var viewsLive = false, viewsDone = false;
  function startViewOpens() {
    if (viewsDone || viewsLive) return;
    var waiting = viewMarks('data-oc-view-wait');
    viewsLive = true;
    for (var i = 0; i < waiting.length; i++) waiting[i].setAttribute('data-ov-view-open', waiting[i].getAttribute('data-oc-view-wait'));
  }
  // The socket closed: ov-views stops each open (one last sample of the time seen while it was confirmed public).
  function pauseViewOpens() {
    viewsLive = false;
    var waiting = viewMarks('data-oc-view-wait');
    for (var i = 0; i < waiting.length; i++) waiting[i].removeAttribute('data-ov-view-open');
  }
  // The room or its server was made private while this page is open (the room socket's counted: false, on joining and
  // on every access change): the page's opens stop at once, for good. Without its data-ov-view-open markers ov-views.js
  // stops the room's and the server's opens (one last sample of the time seen so far), and a post records no chatter
  // either. A member keeps their role, so nothing else reloads the page; a private room's page never reports again.
  function stopViewOpens() {
    viewsDone = true; viewsLive = false;
    cfg.openRef = null;
    var marked = viewMarks('data-ov-view-open'), waiting = viewMarks('data-oc-view-wait'), all = [], i;
    for (i = 0; i < marked.length; i++) all.push(marked[i]);
    for (i = 0; i < waiting.length; i++) all.push(waiting[i]);
    for (i = 0; i < all.length; i++) {
      all[i].removeAttribute('data-oc-view-wait');
      all[i].removeAttribute('data-ov-view-site');
      all[i].removeAttribute('data-ov-view-open');
    }
  }
  // With this file running, a message's delete button waits for a tap on the message on a touch screen (chat.css).
  if (document.documentElement && document.documentElement.classList) document.documentElement.classList.add('oc-js');
  // The icons the server draws (server/web/icons.js), for controls made here: constant markup, never user text.
  var TRASH = '<svg class="oc-i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
  var SMILE = '<svg class="oc-i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><circle cx="12" cy="12" r="9"/><path d="M8.5 14.5a4.5 4.5 0 0 0 7 0"/><path d="M9 9.5h.01M15 9.5h.01"/></svg>';
  var feed = document.getElementById('oc-feed');
  var aiMark = window.ovChatAiMark;
  var roomCards = feed && cfg.view === 'global' && (cfg.roomCards || feed.hasAttribute && feed.hasAttribute('data-room-filter'));
  var roomFeed = roomCards && window.OvGlobalRoomFeed ? window.OvGlobalRoomFeed(feed) : null;
  function isAiMessage(m) {
    return aiMark ? aiMark.isMessage(m) : !!m && (m.source_platform === 'ai' || m.is_ai === true);
  }
  function renderGlobal(m) {
    if (roomFeed) return roomFeed.render(m, globalItem);
    // Keep AI viewer messages inside labeled room cards if the card renderer fails to load.
    if (roomCards && isAiMessage(m)) return null;
    return globalItem(m);
  }
  function addAiMark(row, m) {
    if (aiMark && aiMark.isMessage(m)) {
      // This HTML contains only the Shared helper's constant badge; no message text.
      row.insertAdjacentHTML('beforeend', aiMark.html(m));
      row.dataset.ai = '1';
    }
  }
  var form = document.getElementById('oc-compose');
  var input = document.getElementById('oc-input');
  if (cfg.commandServer && input && form) {
    var commandMenu = el('div', 'oc-command-menu'); commandMenu.setAttribute('role', 'listbox'); commandMenu.setAttribute('aria-label', 'Commands'); commandMenu.id = 'oc-command-menu'; commandMenu.hidden = true;
    input.setAttribute('aria-controls', 'oc-command-menu');
    form.insertBefore(commandMenu, form.firstChild);
    var commandTimer = 0;
    input.addEventListener('input', function () {
      window.clearTimeout(commandTimer);
      var found = /^\/([a-z0-9_-]*)$/i.exec(input.value);
      if (!found) { commandMenu.hidden = true; return; }
      commandTimer = window.setTimeout(function () {
        fetch('/api/chat/commands?server=' + encodeURIComponent(cfg.commandServer) + '&q=' + encodeURIComponent(found[1]), { credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : { commands: [] }; }).then(function (body) {
            if (input.value !== '/' + found[1]) return;
            commandMenu.replaceChildren();
            (body.commands || []).forEach(function (command, i) {
              // A row: the command in the accent, what it does under it (Opus, 2026-11-11).
              var button = el('button', 'oc-cmd');
              button.type = 'button'; button.setAttribute('role', 'option'); button.id = 'oc-cmd-' + i;
              button.setAttribute('aria-selected', i === 0 ? 'true' : 'false');
              button.appendChild(el('b', '', '/' + command.name));
              if (command.description) button.appendChild(el('span', '', command.description));
              button.addEventListener('click', function () { input.value = '/' + command.name + ' '; commandMenu.hidden = true; input.removeAttribute('aria-activedescendant'); input.focus(); });
              commandMenu.appendChild(button);
            });
            commandMenu.hidden = !commandMenu.children.length;
            if (!commandMenu.hidden) input.setAttribute('aria-activedescendant', 'oc-cmd-0');
          }).catch(function () { commandMenu.hidden = true; });
      }, 120);
    });
    // Up and down move through the commands, Enter or Tab takes the one marked, Escape closes the list.
    input.addEventListener('keydown', function (event) {
      if (commandMenu.hidden) return;
      var rows = Array.prototype.slice.call(commandMenu.querySelectorAll('.oc-cmd'));
      var at = rows.findIndex(function (r) { return r.getAttribute('aria-selected') === 'true'; });
      if (event.key === 'Escape') { commandMenu.hidden = true; input.removeAttribute('aria-activedescendant'); return; }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault(); event.stopImmediatePropagation();
        var next = rows[(at + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length];
        rows.forEach(function (r) { r.setAttribute('aria-selected', r === next ? 'true' : 'false'); });
        input.setAttribute('aria-activedescendant', next.id); next.scrollIntoView({ block: 'nearest' });
        return;
      }
      // Taken here, not sent: Enter-to-send (composer.js enterSends, on the form) never sees it.
      if ((event.key === 'Enter' || event.key === 'Tab') && rows[at]) { event.preventDefault(); event.stopImmediatePropagation(); rows[at].click(); }
    });
  }
  var serverEmojis = new Map((Array.isArray(cfg.serverEmojis) ? cfg.serverEmojis : []).map(function (e) { return [String(e.name).toLowerCase(), e]; }));
  function textWithRoomEmoji(parent, text, mentions) {
    if (!cfg.serverEmojiSlug) { textWithLinks(parent, text, mentions); return; }
    var raw = String(text || ''), re = /:([a-z0-9_]{2,32}):/gi, last = 0, m;
    while ((m = re.exec(raw))) {
      textWithLinks(parent, raw.slice(last, m.index), mentions);
      var emoji = serverEmojis.get(m[1].toLowerCase());
      if (emoji && /^https:\/\//.test(String(emoji.url || ''))) {
        var img = el('img', 'oc-server-emoji'); img.src = emoji.url; img.alt = m[0]; img.width = 22; img.height = 22; img.loading = 'lazy';
        img.addEventListener('error', function () { this.replaceWith(document.createTextNode(this.alt)); });
        parent.appendChild(img);
      } else parent.appendChild(document.createTextNode(m[0]));
      last = re.lastIndex;
    }
    textWithLinks(parent, raw.slice(last), mentions);
  }
  if (cfg.serverEmojiSlug && form && input) {
    var picker = el('details', 'oc-emoji-picker');
    var toggle = el('summary', 'oc-emoji-toggle'); toggle.setAttribute('aria-label', 'Choose server emoji'); toggle.title = 'Server emoji';
    toggle.innerHTML = SMILE; picker.appendChild(toggle);
    var choices = el('div', 'oc-emoji-choices'); picker.appendChild(choices);
    function showChoices() {
      choices.replaceChildren();
      Array.from(serverEmojis.values()).forEach(function (emoji) {
        var button = el('button', 'oc-emoji-choice'); button.type = 'button'; button.title = ':' + emoji.name + ':'; button.setAttribute('aria-label', ':' + emoji.name + ':');
        var img = el('img', 'oc-server-emoji'); img.src = emoji.url; img.alt = ''; img.width = 28; img.height = 28;
        img.addEventListener('error', function () { this.replaceWith(document.createTextNode(':' + emoji.name + ':')); });
        button.appendChild(img);
        button.addEventListener('click', function () {
          var start = input.selectionStart, end = input.selectionEnd, value = ':' + emoji.name + ':';
          input.setRangeText(value, start, end, 'end'); input.dispatchEvent(new Event('input', { bubbles: true })); input.focus(); picker.open = false;
        });
        choices.appendChild(button);
      });
      if (!choices.children.length) choices.appendChild(el('p', 'oc-emoji-none', 'No server emoji yet.'));
      else {
        var report = el('a', 'oc-emoji-report', 'Report an emoji');
        report.href = 'https://openvibe.community/submissions?kind=report#submit';
        choices.appendChild(report);
      }
    }
    showChoices();
    picker.addEventListener('toggle', function () {
      if (!picker.open) return;
      fetch('/api/chat/servers/' + encodeURIComponent(cfg.serverEmojiSlug) + '/emojis', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; }).then(function (body) {
          if (!body || !Array.isArray(body.emojis)) return;
          serverEmojis = new Map(body.emojis.map(function (e) { return [String(e.name).toLowerCase(), e]; })); showChoices();
        }).catch(function () {});
    });
    input.parentNode.insertBefore(picker, input);
  }
  var latest = Number(cfg.latest) || 0;
  var LIVE = 'https://openvibe.live';
  // A drop-down closes when you tap elsewhere or press Escape (kit-web.js does it where the page loads it).
  document.addEventListener('click', function (e) {
    var open = document.querySelectorAll('details.oc-conv-more[open]');
    for (var i = 0; i < open.length; i++) if (!open[i].contains(e.target)) open[i].removeAttribute('open');
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var d = document.querySelector('details.oc-conv-more[open]'); if (d) { d.removeAttribute('open'); var s = d.querySelector('summary'); if (s) s.focus(); }
  });
  // The banner (a room's ticker; on Global the quiet line) and the toolbar button share the same overview.
  var insight = document.querySelector('details.oc-insight');
  var ticker = document.querySelector('[data-oc-ticker]');
  if (insight) {
    var insightButton = insight.querySelector('summary');
    var globalInsight = insight.classList.contains('oc-insight--spark');
    var insightOpener = insightButton;
    var insightPanel = insight.querySelector('.oc-insight-pop');
    // Where the Global overview & timeline dialog is mounted (global-timeline.js), both openers open that dialog: it
    // owns the opening, the modal focus, Escape and the return of focus, so the inline panel's own handling stays off.
    var timelineDialog = globalInsight ? document.getElementById('oc-global-timeline') : null;
    var dialogOwns = Boolean(timelineDialog && typeof timelineDialog.showModal === 'function');
    var shown = function (el) { return Boolean(el && el.getClientRects().length); };
    if (dialogOwns && ticker && insightButton) {
      var syncDialog = function () { ticker.setAttribute('aria-expanded', String(timelineDialog.open)); };
      new MutationObserver(syncDialog).observe(timelineDialog, { attributes: true, attributeFilter: ['open'] });
      syncDialog();
      // The dialog gives focus back to its opener only while that is visible: an opener a resize hid (the sparkle
      // below 900px) hands it to the banner instead of leaving it nowhere.
      timelineDialog.addEventListener('close', function () {
        var active = document.activeElement;
        if (!timelineDialog.open && (!active || active === document.body || !shown(active)) && shown(ticker)) ticker.focus();
      });
      // Only trade the narrow native summary for a working, focusable banner (Global's quiet line, insight-block dayStrip).
      insight.classList.add('oc-insight--ticker-bound');
    } else if (ticker && insightPanel && insightButton) {
      ticker.addEventListener('click', function () {
        insightOpener = ticker;
        // On Global the banner is a disclosure button: activating it again closes the overview it opened.
        if (globalInsight && insight.open) { insight.open = false; ticker.focus(); return; }
        insight.open = true;
        (globalInsight ? insightPanel : insightButton).focus();
      });
      // Only trade the narrow native summary for a working, focusable banner.
      if (globalInsight) {
        var syncExpanded = function () { ticker.setAttribute('aria-expanded', String(insight.open)); };
        insight.addEventListener('toggle', syncExpanded);
        syncExpanded();
        if (insightPanel.id) ticker.setAttribute('aria-controls', insightPanel.id);
        insight.classList.add('oc-insight--ticker-bound');
      }
    }
    if (globalInsight && !dialogOwns) {
      // One contract for both openers, signed in or out, in the app shell or the plain page: either button toggles the
      // same overview; Escape, a tap on the dim and Tab out of the overview close it and put focus back on a visible
      // opener; a tap or focus anywhere else closes it; an opener a resize hides hands focus to the open overview.
      var ownsFocus = function (el) { return Boolean(el && (insight.contains(el) || (ticker && ticker.contains(el)))); };
      var overviewHadFocus = false;
      insightButton.addEventListener('click', function () { insightOpener = insightButton; });
      function dismissInsight() {
        insight.open = false;
        var target = shown(insightOpener) ? insightOpener : (shown(ticker) ? ticker : insightButton);
        if (target) target.focus();
      }
      document.addEventListener('click', function (e) {
        if (!insight.open) return;
        if (e.target === insight) dismissInsight();
        else if (!ownsFocus(e.target)) insight.open = false;
      });
      document.addEventListener('keydown', function (e) {
        if (!insight.open) return;
        if (e.key === 'Escape') { dismissInsight(); return; }
        if (e.key !== 'Tab' || !insightPanel || !insightPanel.contains(document.activeElement)) return;
        var stops = Array.prototype.filter.call(insightPanel.querySelectorAll('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])'), shown);
        var edge = e.shiftKey ? stops[0] : stops[stops.length - 1];
        var leaving = document.activeElement === insightPanel ? (e.shiftKey || !stops.length) : document.activeElement === edge;
        if (leaving) { e.preventDefault(); dismissInsight(); }
      });
      document.addEventListener('focusin', function (e) {
        overviewHadFocus = ownsFocus(e.target);
        if (insight.open && !overviewHadFocus) insight.open = false;
      });
      window.addEventListener('resize', function () {
        if (!insight.open || !overviewHadFocus) return;
        var active = document.activeElement;
        if (active && active !== document.body && shown(active)) return;
        if (!shown(insightOpener) && ticker) insightOpener = ticker;
        if (insightPanel && shown(insightPanel)) insightPanel.focus();
      });
    }
  }
  var viewToggle = document.getElementById('oc-view-toggle');
  if (viewToggle && cfg.conversation) viewToggle.addEventListener('click', function () {
    var next = viewToggle.dataset.view === 'bubbles' ? 'room' : 'bubbles';
    viewToggle.disabled = true;
    fetch('/api/dm/conversations/' + encodeURIComponent(cfg.conversation) + '/view', {
      method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ view: next })
    }).then(function (response) { if (!response.ok) throw new Error('Could not save view'); window.location.reload(); })
      .catch(function () { viewToggle.disabled = false; });
  });
  var peopleSearch = document.getElementById('oc-people-search');
  var peopleResults = document.getElementById('oc-people-results');
  if (peopleSearch && peopleResults) {
    var recentPeopleMarkup = peopleResults.innerHTML;
    var peopleTimer = 0;
    peopleSearch.addEventListener('input', function () {
      window.clearTimeout(peopleTimer);
      peopleTimer = window.setTimeout(function () {
        var q = peopleSearch.value.trim();
        peopleResults.replaceChildren();
        if (q.length < 2) { peopleResults.innerHTML = recentPeopleMarkup; return; }
        fetch('/api/dm/users/search?q=' + encodeURIComponent(q), { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : { users: [] }; }).then(function (data) {
          if (peopleSearch.value.trim() !== q) return;
          (data.users || []).forEach(function (person) {
            var li = document.createElement('li'), form = document.createElement('form'), username = String(person.username || '');
            form.method = 'post'; form.action = '/messages/new';
            var field = document.createElement('input'); field.type = 'hidden'; field.name = 'subject_id'; field.value = OV_SUBJECT.test(person.subject_id) ? person.subject_id : '';
            var button = document.createElement('button'); button.type = 'submit'; button.textContent = String(person.display_name || username) + (username ? ' · @' + username : '');
            form.appendChild(field); form.appendChild(button); li.appendChild(form); peopleResults.appendChild(li);
          });
          if (!peopleResults.children.length) { var empty = el('li', 'oc-muted', 'No people found'); peopleResults.appendChild(empty); }
        }).catch(function () { peopleResults.replaceChildren(); });
      }, 180);
    });
  }

  // The session token (the ov_token cookie is JS-readable), presented in each socket's first message.
  function sessionToken() {
    var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || '');
    return m ? decodeURIComponent(m[1]) : undefined;
  }
  function nearBottom() { return !feed || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 120; }
  function toBottom() { if (feed) feed.scrollTop = feed.scrollHeight; }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  // The presence dot (openvibe-shared/presence.js .ovp-dot's look). The avatar's accessible name carries the state;
  // the dot is aria-hidden. Offline and invisible have no dot at all.
  var PRESENCE = {
    online: { label: 'Online', a11y: 'online', color: '#22c55e' },
    away: { label: 'Away', a11y: 'away', color: '#f59e0b' },
    dnd: { label: 'Do not disturb', a11y: 'do not disturb', color: '#ef4444' },
    live: { label: 'Live now', a11y: 'live', color: '#ef4444' }
  };
  function presenceState(p) { if (!p) return null; var s = p.live ? 'live' : String(p.state || ''); return PRESENCE[s] ? s : null; }
  function presenceLine(p) { var s = presenceState(p); return s ? PRESENCE[s].label + (p.status_text ? ' \u00b7 ' + String(p.status_text).slice(0, 80) : '') : ''; }
  // A channel link never carries a section: openvibe.live/@name#about is the channel page (ask 285).
  function channelHref(href) {
    if (typeof href !== 'string') return href;
    var u; try { u = new URL(href, 'https://openvibe.live'); } catch (_) { return href; }
    if (u.origin !== 'https://openvibe.live' || !/^\/@[A-Za-z0-9_]{3,24}\/?$/.test(u.pathname)) return href;
    var clean = '/@' + u.pathname.slice(2).replace(/\/$/, '');
    return /^https:\/\//i.test(href) ? 'https://openvibe.live' + clean : clean;
  }
  function presenceHref(p) {
    var href = p && (p.channel_url || p.url);
    if (typeof href !== 'string') return null;
    href = channelHref(href);
    return (/^https:\/\//i.test(href) || /^\/(?!\/)/.test(href)) ? href : null;
  }
  function setPresenceLine(box, p, username) {
    if (!box) return;
    var s = presenceState(p);
    if (!s) { box.textContent = username ? '@' + username : ''; return; }
    var href = s === 'live' ? presenceHref(p) : null;
    if (!href) { box.textContent = presenceLine(p); return; }
    box.textContent = '';
    var a = el('a', null, PRESENCE[s].label); a.href = href; box.appendChild(a);
    if (p.status_text) box.appendChild(document.createTextNode(' \u00b7 ' + String(p.status_text).slice(0, 80)));
  }
  function paintPresence(av, name, p) {
    if (!av) return;
    var old = av.querySelector('.oc-pdot'); if (old) old.remove();
    var s = presenceState(p);
    if (!s) { av.removeAttribute('role'); av.removeAttribute('aria-label'); av.setAttribute('aria-hidden', 'true'); return; }
    av.removeAttribute('aria-hidden'); av.setAttribute('role', 'img'); av.setAttribute('aria-label', String(name || '?') + ', ' + PRESENCE[s].a11y);
    var dot = el('span', 'oc-pdot'); dot.dataset.state = s; dot.style.setProperty('--ovp', PRESENCE[s].color); dot.setAttribute('aria-hidden', 'true'); av.appendChild(dot);
  }
  function clock(ts) {
    var d = new Date(ts && String(ts).indexOf('T') < 0 ? String(ts).replace(' ', 'T') + 'Z' : ts);
    var t = el('time', 'oc-time', isNaN(d) ? '' : d.toISOString().slice(11, 16));
    if (!isNaN(d)) t.dateTime = d.toISOString();
    return t;
  }
  // ||Spoilers||: each hidden part goes in a span.oc-spoiler (pages.js renders the same), shown once selected.
  function textWithLinks(parent, text, mentions) {
    var raw = String(text || ''), sre = /\|\|([\s\S]+?)\|\|/g, last = 0, m;
    while ((m = sre.exec(raw))) {
      if (!m[1].trim()) continue;
      linksIn(parent, raw.slice(last, m.index), mentions);
      var s = el('span', 'oc-spoiler'); s.tabIndex = 0; s.setAttribute('role', 'button'); s.setAttribute('aria-label', 'Spoiler, select to show');
      linksIn(s, m[1], mentions); parent.appendChild(s);
      last = m.index + m[0].length;
    }
    linksIn(parent, raw.slice(last), mentions);
  }
  function reveal(e) {
    var s = e.target && e.target.closest ? e.target.closest('.oc-spoiler:not(.revealed)') : null;
    if (!s || (e.type === 'keydown' && e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault(); e.stopPropagation();
    s.classList.add('revealed'); s.removeAttribute('role'); s.removeAttribute('aria-label');
  }
  document.addEventListener('click', reveal, true);
  // An empty inbox's New message (UI note #168, 12-08: it said "Write a username above" with no field there) opens the
  // header's picker and puts the cursor in its search.
  document.addEventListener('click', function (e) {
    var t = e.target && e.target.closest && e.target.closest('[data-oc-open-new]');
    if (!t) return;
    var picker = document.getElementById('oc-new');
    if (!picker) return;
    picker.open = true;
    var find = document.getElementById('oc-people-search');
    if (find) find.focus();
  });
  document.addEventListener('keydown', reveal, true);
  function linksIn(parent, text, mentions) {
    var re = /https?:\/\/[^\s<>"']+|(?<![\p{L}\p{N}\p{M}_@/])@([A-Za-z0-9_]{3,24})(?![\p{L}\p{N}\p{M}_])/gu, last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) {
        var key = m[1].toLowerCase();
        var ref = Array.isArray(mentions) && mentions.find(function (r) { return r && r.username === key && OV_SUBJECT.test(r.subject_id); });
        if (ref) {
          var person = el('a', 'oc-mention', m[0]);
          person.href = 'https://openvibe.network/u/' + ref.subject_id;
          person.setAttribute('data-ov-subject', ref.subject_id);
          parent.appendChild(person);
        } else parent.appendChild(document.createTextNode(m[0]));
      } else {
        var a = el('a', null, m[0]); a.href = m[0]; a.rel = 'nofollow ugc noopener'; a.target = '_blank';
        parent.appendChild(a);
      }
      last = m.index + m[0].length;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }
  // A card's picture that does not load is dropped (server/web/ui.js draws the same markup): the picture goes,
  // the card stays (its title, its description, its link). A picture that never loaded (it failed before this
  // file ran) is dropped as well.
  function dropCardPicture(img) {
    if (!img) return;
    var wrap = img.closest ? img.closest('.oc-card-pic') : null;
    var node = wrap || img;
    if (node.parentNode) node.parentNode.removeChild(node);
    else if (node.remove) node.remove();
  }
  function watchCardPicture(img) {
    if (!img || img.__ovCardPic) return;
    img.__ovCardPic = true;
    img.addEventListener('error', function () { dropCardPicture(img); });
    if (img.complete && img.naturalWidth === 0) dropCardPicture(img);
  }
  // The server draws the cards too, so every picture on the page is watched, not only the ones made here.
  if (document.querySelectorAll) {
    Array.prototype.forEach.call(document.querySelectorAll('img[data-oc-card-pic]'), watchCardPicture);
  }
  if (document.addEventListener) {
    document.addEventListener('error', function (ev) {
      var t = ev && ev.target;
      if (t && t.tagName === 'IMG' && t.hasAttribute && t.hasAttribute('data-oc-card-pic')) dropCardPicture(t);
    }, true);
  }
  window.OpenVibeChatCards = { dropPicture: dropCardPicture, watchPicture: watchCardPicture };
  // A known OpenVibe link's card under its message (server/chat/link-cards.js, server/web/ui.js draws the same):
  // the picture when there is one, the title, one line and the one move as a button. Every field is data: set with
  // textContent, and a link or picture only when it is https (openvibe.media for the picture).
  function httpsHref(v) {
    try { var u = new URL(String(v)); return u.protocol === 'https:' ? u.href : null; } catch (e) { return null; }
  }
  function linkCard(c) {
    if (!c || typeof c !== 'object' || typeof c.title !== 'string' || !c.title) return null;
    var url = httpsHref(c.url), action = c.action && httpsHref(c.action.href);
    var box = el('div', 'oc-card'); box.dataset.kind = typeof c.kind === 'string' ? c.kind : 'link';
    var img = typeof c.image === 'string' && /^https:\/\/openvibe\.media\/[^\s"'<>]+$/.test(c.image) ? httpsHref(c.image) : null;
    if (img) {
      var href = url || img;
      var a = el('a', 'oc-card-pic'); a.href = href; a.target = '_blank'; a.rel = 'noopener nofollow';
      var picture = document.createElement('img'); picture.src = img; picture.alt = ''; picture.loading = 'lazy'; picture.decoding = 'async';
      picture.setAttribute('data-oc-card-pic', '1');
      a.appendChild(picture); box.appendChild(a);
      watchCardPicture(picture);
    }
    var body = el('div', 'oc-card-body');
    if (url) {
      var title = el('a', 'oc-card-title', c.title); title.href = url; title.target = '_blank'; title.rel = 'noopener nofollow';
      body.appendChild(title);
    } else body.appendChild(el('span', 'oc-card-title', c.title));
    if (typeof c.line === 'string' && c.line) body.appendChild(el('p', 'oc-card-line', c.line));
    if (typeof c.note === 'string' && c.note) body.appendChild(el('p', 'oc-card-note', c.note));
    if (action && c.action && typeof c.action.label === 'string' && c.action.label) {
      var go = el('a', 'oc-card-go', c.action.label); go.href = action; go.target = '_blank'; go.rel = 'noopener nofollow';
      body.appendChild(go);
    }
    box.appendChild(body);
    return box;
  }
  // An address preview (server/chat/link-previews.js): the picture when there is one, the title as the link, the
  // description, and by/LIVE for OpenVibe's own kinds. Every field is data: textContent, and https only for links
  // and pictures (openvibe.media for the picture).
  var EMBED_KINDS = ['link', 'video', 'image', 'live', 'picture', 'design', 'post', 'profile', 'game', 'deal'];
  // The cards of a message can be taken back by its author or by a room moderator (server/rooms/routes.js):
  // a small × on each card, for those who may, and for nobody else.
  function mayHideCards(userId) {
    if (!cfg || cfg.view !== 'room') return false;
    if (cfg.moderate) return true;
    return !!(cfg.me && Number(userId) === Number(cfg.me));
  }
  function hideButton(messageId, label) {
    var b = el('button', 'oc-card-hide-btn'); b.type = 'button';
    b.setAttribute('aria-label', label || 'Hide the preview'); b.title = label || 'Hide the preview';
    b.textContent = '×';
    b.addEventListener('click', function () { setHidden(messageId, true); });
    return b;
  }
  function embedCard(e, mayHide, messageId) {
    if (!e || typeof e !== 'object' || typeof e.title !== 'string' || !e.title) return null;
    if (e.kind === 'agent-run') {
      var run = String(e.run_url || ''), events = String(e.events_url || '');
      if (!/^https:\/\/openvibe\.network\/api\/frame\/(?:codes-runs|agent-runs\/actor)\/tsk_[0-9A-HJKMNP-TV-Z]{26}(?:~[1-9][0-9]*)?$/.test(run) || events !== run + '/events') return null;
      var host = el('div', 'oc-agent-run'); host.dataset.ovRunUrl = run; host.dataset.ovEventsUrl = events; host.dataset.ovRunTitle = e.title;
      var link = el('a', '', e.title); link.href = /^https:\/\/openvibe\.(?:actor\/tasks|codes\/run\/tasks)\/tsk_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(e.url || '')) ? e.url : '#'; link.rel = 'noopener'; host.appendChild(link);
      return host;
    }
    // An address preview is Shared's card (ov-linkcard.js), as the server draws it; Chat's own when the script is missing.
    if (window.OVLinkCard && typeof window.OVLinkCard.make === 'function') {
      return window.OVLinkCard.make(e, mayHide && messageId ? { onHide: function () { setHidden(messageId, true); }, hideLabel: 'Hide the preview' } : {});
    }
    var url = httpsHref(e.url);
    var box = el('div', 'oc-card'); box.dataset.kind = EMBED_KINDS.indexOf(e.kind) >= 0 ? e.kind : 'link';
    var img = typeof e.image === 'string' && /^https:\/\/openvibe\.media\/[^\s"'<>]+$/.test(e.image) ? httpsHref(e.image) : null;
    if (img) {
      var picLink = el('a', 'oc-card-pic'); picLink.href = url || img; picLink.target = '_blank'; picLink.rel = 'noopener nofollow';
      var picture = document.createElement('img'); picture.src = img; picture.alt = ''; picture.loading = 'lazy'; picture.decoding = 'async';
      picture.setAttribute('data-oc-card-pic', '1');
      picLink.appendChild(picture); box.appendChild(picLink);
      watchCardPicture(picture);
    }
    var body = el('div', 'oc-card-body');
    if (url) { var title = el('a', 'oc-card-title', e.title); title.href = url; title.target = '_blank'; title.rel = 'noopener nofollow'; body.appendChild(title); }
    else body.appendChild(el('span', 'oc-card-title', e.title));
    if (typeof e.price === 'string' && e.price) {
      var pr = el('p', 'oc-card-line oc-card-price'); pr.appendChild(el('b', '', e.price));
      if (typeof e.was === 'string' && e.was) { pr.appendChild(document.createTextNode(' ')); pr.appendChild(el('s', '', e.was)); }
      body.appendChild(pr);
    }
    if (typeof e.description === 'string' && e.description) body.appendChild(el('p', 'oc-card-line', e.description));
    if (typeof e.by === 'string' && e.by) body.appendChild(el('p', 'oc-card-line', 'by ' + e.by));
    if (e.live === true) { var live = el('p', 'oc-card-note'); live.appendChild(el('span', 'oc-badge oc-badge-mod', 'LIVE')); body.appendChild(live); }
    box.appendChild(body);
    if (mayHide && messageId) box.appendChild(hideButton(messageId));
    return box;
  }
  function addCard(li, m) {
    markCardReply(li,m);
    var mayHide = mayHideCards(li ? li.dataset.user : 0);
    if (m && Array.isArray(m.embeds) && m.embeds.length) {
      var mid = Number(m.id || (li && li.dataset.id) || 0);
      m.embeds.slice(0, 3).forEach(function (e) {
        var c = embedCard(e, mayHide, mid);
        if (c) li.appendChild(c);
      });
      mountRunCards(li); offerCardReply(li);
      return;
    }
    var c = m && m.card && m.card.kind === 'agent-run' ? embedCard(m.card) : linkCard(m && m.card); if (c) li.appendChild(c);
    mountRunCards(li); offerCardReply(li);
  }
  function offerCardReply(li) {
    if (!li || !li.dataset.cardRef || !li.dataset.eventTitle || !cfg.me || !document.getElementById('oc-input')) return;
    // Chat's own card or Shared's (ov-linkcard.js draws an address preview as .ovlc).
    var card=li.querySelector('.oc-card, .ovlc'), title=card&&card.querySelector('.oc-card-title, .ovlc-title');
    var same=function(a){return String(a||'').replace(/\s+/g,' ').trim();};
    if(!title || same(title.textContent)!==same(li.dataset.eventTitle) || card.querySelector('.oc-card-reply'))return;
    var b=el('button','oc-card-reply');b.type='button';b.setAttribute('aria-label','Reply to card');b.title='Reply to card';
    // The shared reply drawing, hidden beside the text until a live preview is too narrow for its words.
    b.innerHTML='<svg class="oc-i oc-card-reply-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M9.2 5.8L4 11l5.1 5.1M4 11h10.3a6.2 6.2 0 0 1 6.2 6.2v1"/></svg>';
    b.appendChild(el('span','oc-card-reply-label','Reply to card'));
    b.addEventListener('click',function(e){e.stopPropagation();var ref={kind:'event',id:li.dataset.eventRef,title:Array.from(li.dataset.eventTitle).slice(0,140).join(''),...(li.dataset.eventUrl?{url:li.dataset.eventUrl}:{})};paintReply({ref:ref,name:ref.title,text:''});});
    card.appendChild(b);
  }
  // The card a reply names is the one the row shows first: its first address preview (also one that landed after the
  // message: room_message_embeds, chat_embeds), else the card stored when it was sent (server/chat/reply-ref.js cardOf).
  function cardOfMessage(m) {
    if (!m || m.embeds_hidden) return null;
    if (Array.isArray(m.embeds) && m.embeds.length) {
      var e = m.embeds[0];
      return e && e.kind !== 'agent-run' && typeof e.title === 'string' && e.title ? { title: e.title, url: e.url } : null;
    }
    var c = m.card;
    return c && c.kind !== 'agent-run' && typeof c.title === 'string' && c.title ? { title: c.title, url: c.url || c.href } : null;
  }
  function markCardReply(li, m) {
    // Only Global and a room's rows answer a card (a DM sends no reply_ref).
    if (!li || li.classList.contains('oc-ev-row') || (cfg.view !== 'global' && cfg.view !== 'room')) return;
    var card = m && Number(m.id) ? cardOfMessage(m) : null;
    if (!card) {
      if (li.dataset.cardRef) { delete li.dataset.cardRef; delete li.dataset.eventRef; delete li.dataset.eventTitle; delete li.dataset.eventUrl; var box = li.querySelector('.oc-event-replies'); if (box) box.remove(); }
      return;
    }
    li.dataset.cardRef='1';li.dataset.eventRef=(cfg.view==='room'?'room:':'chat:')+Number(m.id);li.dataset.eventTitle=card.title;
    if(typeof card.url==='string'&&card.url)li.dataset.eventUrl=card.url; else delete li.dataset.eventUrl;
  }
  // A preview that landed after its message: replace the line's cards with the finished list. A message whose
  // cards were taken back shows the note instead, and the ones who may put them back get the button.
  function updateEmbeds(id, embeds, hidden) {
    if (!feed || !Array.isArray(embeds)) return;
    var li = feed.querySelector('[data-id="' + Number(id) + '"]');
    if (!li) return;
    Array.prototype.forEach.call(li.querySelectorAll('.oc-card, .ovlc, .oc-agent-run'), function (c) { c.remove(); });
    var note = li.querySelector('.oc-card-hidden-note');
    if (note) note.remove();
    if (hidden) { if (li.dataset.cardRef) { delete li.dataset.cardRef; delete li.dataset.eventRef; delete li.dataset.eventTitle; delete li.dataset.eventUrl; } li.querySelector('.oc-event-replies')?.remove(); li.appendChild(hiddenNote(li, Number(id))); return; }
    addCard(li, { embeds: embeds, id: Number(id) });
  }
  // The note under a message whose cards were taken back.
  function hiddenNote(li, id) {
    var box = el('span', 'oc-card-hidden-note');
    box.appendChild(el('span', '', 'Previews hidden'));
    if (mayHideCards(li ? li.dataset.user : 0)) {
      var show = el('button', 'oc-link', 'Show previews'); show.type = 'button';
      show.addEventListener('click', function () { setHidden(id, false); });
      box.appendChild(show);
    }
    return box;
  }
  // Take a message's cards back, or put them back (server/rooms/routes.js).
  function setHidden(id, hidden) {
    if (!cfg || !cfg.room) return;
    var api = '/api/chat/rooms/' + encodeURIComponent(cfg.room) + '/messages/' + Number(id) + '/embeds/hidden';
    fetch(api, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hidden: !!hidden }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (out) { if (out) updateEmbeds(id, out.embeds || [], !!out.hidden); })
      .catch(function () {});
  }

  function mountRunCards(root) { if (window.OpenVibeAgentRunCards) window.OpenVibeAgentRunCards.mountAll(root); }
  // A message's text element for an edit or an "edited" mark (a room line, a DM line, a bubble).
  function rowText(li) { return li && li.querySelector('.oc-text, .oc-bubble'); }
  function rowMine(li) {
    if (!li || !cfg.me) return false;
    if (cfg.view === 'dm') return li.classList.contains('oc-mine') || li.classList.contains('oc-bubble-mine') || Number(li.dataset.user) === Number(cfg.me);
    return Number(li.dataset.user) === Number(cfg.me);
  }
  function rowMessage(li) {
    var mark = li && li.querySelector('.oc-edited');
    var t = rowText(li);
    return {
      id: li ? Number(li.dataset.id) || 0 : 0,
      user_id: li ? Number(li.dataset.user) || 0 : 0,
      message: t ? String(t.textContent || '').trim() : '',
      edited_at: mark ? mark.getAttribute('data-edited-at') || null : null,
    };
  }
  // openvibe.design rule 138: one cluster at the row's corner, never in its words (shared messages.js).
  function offerActions(li, m, mine) {
    if (!li || !m || !m.id || !window.OVMessages) return;
    // The same shared row cluster for messages and events. A read-only room has no composer.
    if ((cfg.view === 'global' || cfg.view === 'room') && cfg.me && document.getElementById('oc-input')) {
      var event = li.dataset.eventRef && !li.dataset.cardRef;
      var ids = event ? ['reply'] : (mine ? ['reply', 'edit', 'copy'] : ['reply', 'copy']);
      if (mine && !event && cfg.view === 'room') ids.push('delete');
      window.OVMessages.actions(li, ids, { message: m, mine: !!mine && !event, onAction: onMessageAction });
      li.__ovm = m;
      li.tabIndex = 0;
      if (mine && cfg.view === 'room') { var old = li.querySelector('.oc-del'); if (old) old.hidden = true; }
      return;
    }
    if (!mine) return;
    var ids = ['edit'];
    if (cfg.view === 'room' || cfg.view === 'dm') ids.push('delete');
    var old = li.querySelector('.oc-del');
    if (old) old.hidden = true;
    window.OVMessages.actions(li, ids, { message: m, mine: true, onAction: onMessageAction });
    li.__ovm = m;
  }
  function applyEdit(id, m) {
    if (!feed) return;
    var li = feed.querySelector('[data-id="' + Number(id) + '"]');
    if (!li) return;
    var t = rowText(li);
    if (t) { t.textContent = ''; t.removeAttribute('data-emotes'); if (cfg.view === 'room') textWithRoomEmoji(t, m.message, m.mentions); else { textWithLinks(t, m.message, m.mentions); if (cfg.view === 'global') emotify(t, li.dataset.stream); } }
    Array.prototype.forEach.call(li.querySelectorAll('.oc-edited, .ovm-edited, .oc-translation'), function (x) { x.remove(); });
    if (cfg.view === 'global') { langForget(li); langAsk(li); }   // the new words in my language too
    if (t && m.edited_at && window.OVMessages) window.OVMessages.edited(t, m.edited_at);
    var mm = { id: Number(m.id) || Number(id), user_id: Number(m.user_id) || 0, message: String(m.message || ''), edited_at: m.edited_at || null };
    li.__ovm = mm;
    if (rowMine(li)) offerActions(li, mm, true);
    Array.prototype.forEach.call(li.querySelectorAll('.oc-card'), function (c) { c.remove(); });
    if(li.dataset.cardRef){delete li.dataset.cardRef;delete li.dataset.eventRef;delete li.dataset.eventTitle;delete li.dataset.eventUrl;li.querySelector('.oc-event-replies')?.remove();}
    markCardReply(li,m);addCard(li, m);
    typedQuote(li,m.reply_to);resolveReplies();
    if (roomFeed) roomFeed.refresh();
    // An edited reply to a card is read again under its card: never its old words.
    if (cfg.view === 'global' || cfg.view === 'room') eventReplyCounts();
  }
  function editBase() {
    if (cfg.view === 'dm') return '/api/dm/conversations/' + encodeURIComponent(cfg.conversation);
    if (cfg.view === 'room') return '/api/chat/rooms/' + encodeURIComponent(cfg.room);
    return '/api/chat';
  }
  function saveEdit(m, body) {
    if (!m || !m.id) return Promise.resolve(false);
    return fetch(editBase() + '/messages/' + encodeURIComponent(m.id), {
      method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: body }),
    }).then(function (r) {
      return r.json().then(function (d) { if (!r.ok) throw Error(d.error || 'Could not edit'); applyEdit(m.id, d.message); return true; });
    }).catch(function (err) { showError(err.message); return false; });
  }
  // A view whose box is not on mount() gets the same bar and keys in plain markup (Vibe has its own).
  function plainEdit(li, m) {
    if (!form || !input) return;
    var bar = form.querySelector('.oc-edit-bar');
    if (!bar) {
      bar = el('div', 'oc-bar oc-edit-bar');
      bar.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/></svg><b>Editing your message</b><span>Enter saves · Esc cancels</span>';
      var x = el('button', 'oc-bar-x', '×'); x.type = 'button'; x.setAttribute('aria-label', 'Stop editing');
      x.addEventListener('click', function () { stopPlainEdit(); });
      bar.appendChild(x); form.insertBefore(bar, form.firstChild);
    }
    var draft = input.value;
    function stopPlainEdit() { if (bar) bar.remove(); input.value = draft; input.dispatchEvent(new Event('input', { bubbles: true })); form.__plainEdit = null; input.focus(); }
    function keydown(e) {
      if (!form.__plainEdit) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); stopPlainEdit(); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); e.stopPropagation(); saveEdit(m, input.value.trim()).then(function (ok) { if (ok) stopPlainEdit(); }); }
    }
    input.value = m.message; input.focus(); input.setSelectionRange(input.value.length, input.value.length);
    form.__plainEdit = { stop: stopPlainEdit };
    input.addEventListener('keydown', keydown, true);
    var oldStop = stopPlainEdit;
    stopPlainEdit = function () { input.removeEventListener('keydown', keydown, true); oldStop(); };
  }
  function startEdit(li) {
    var m = li && (li.__ovm || rowMessage(li));
    if (!m || !m.id) return;
    var c = form && form.__ovcComposer;
    if (c && typeof c.edit === 'function') {
      c.edit({ text: m.message, onSave: function (next) { return saveEdit(m, next); } });
      return;
    }
    plainEdit(li, m);
  }
  function deleteRow(li, m) {
    var f = li && li.querySelector('.oc-del form');
    if (f) { if (f.requestSubmit) f.requestSubmit(); else f.submit(); return; }
    if (cfg.view === 'dm') {
      fetch('/api/dm/conversations/' + encodeURIComponent(cfg.conversation) + '/messages/' + encodeURIComponent(m.id), { method: 'DELETE', credentials: 'same-origin' })
        .then(function (r) { if (!r.ok) throw Error('Could not delete this message'); li.remove(); })
        .catch(function (err) { showError(err.message); });
      return;
    }
    showError('This message cannot be deleted here.');
  }
  function onMessageAction(action, m, li) {
    if (action === 'edit') startEdit(li);
    else if (action === 'delete') deleteRow(li, m);
    else if (action === 'reply') startReply(li, m);
    else if (action === 'copy') copyRow(li);
  }
  // ── Replies on Global (the chat server keeps reply_to_id and sends the parent's words with a new line) ──
  var replying = null;   // { id, name, text }
  // This page has been told these source rows were deleted. An unloaded row is not a deletion, but a
  // late frame or history response must never restore the quote of a known-deleted row.
  var deletedReplyTargets = new Set();
  function replyTarget(ref) { return ref.eventId || (ref.id ? (cfg.view === 'room' ? 'room:' : 'chat:') + String(ref.id) : null); }
  function removeReplyQuotes(ids) {
    var scope = cfg.view === 'room' ? 'room:' : 'chat:';
    ids.forEach(function(id) { if (/^[1-9][0-9]*$/.test(String(id))) deletedReplyTargets.add(scope + String(id)); });
    feed.querySelectorAll('[data-reply-event], [data-reply-to]').forEach(function(li) {
      var ref = { eventId: li.dataset.replyEvent, id: li.dataset.replyTo };
      if (deletedReplyTargets.has(replyTarget(ref))) quoteFor(li, ref);
    });
    if (replying && deletedReplyTargets.has(replyTarget({ eventId: replying.ref && replying.ref.id, id: replying.id }))) {
      stopReply(); var bar = document.getElementById('oc-replying'); if (bar) bar.replaceChildren();
    }
  }
  // The name alone: a worn effect throws its characters into the name as the pointer comes (openvibe-shared items.js), and that is
  // the moment Reply is pressed ("Replying to Ann\u2726\u2727", 12-30).
  function nameOf(li) {
    var n = li && li.querySelector('.oc-name'); if (!n) return 'someone';
    n = (n.querySelector('.oc-name-text') || n).cloneNode(true);
    Array.prototype.forEach.call(n.querySelectorAll('[aria-hidden="true"]'), function (e) { e.remove(); });
    return String(n.textContent || '').trim() || 'someone';
  }
  function hideReplySource(li) {
    return roomCards && li && li.hasAttribute('data-ai');
  }
  function eventRef(li) {
    if (!li || li.dataset.cardRef || !li.dataset.eventRef || !li.dataset.eventTitle) return null;
    return { kind: 'event', id: li.dataset.eventRef, title: Array.from(li.dataset.eventTitle).slice(0, 140).join(''), ...(li.dataset.eventUrl ? { url: li.dataset.eventUrl } : {}) };
  }
  function replyFields(reply) {
    if (!reply) return {};
    return reply.ref ? { reply_ref: reply.ref } : (reply.id ? { reply_to_id: reply.id } : {});
  }
  function paintReply(reply) {
    var input = document.getElementById('oc-input') || document.querySelector('#oc-compose textarea, #oc-compose input[type="text"]');
    var form = input && input.form;
    if (!form || !reply) return;
    replying = reply;
    var bar = document.getElementById('oc-replying');
    if (!bar) {
      bar = el('div', 'oc-replying'); bar.id = 'oc-replying'; bar.setAttribute('role', 'status');
      form.parentNode.insertBefore(bar, form);
    }
    bar.textContent = '';
    if (replying.ref) { var glyph = el('span','oc-reply-glyph','↪'); glyph.setAttribute('aria-hidden','true'); bar.appendChild(glyph); }
    var words = el('span', 'oc-replying-words');
    words.appendChild(document.createTextNode('Replying to '));
    words.appendChild(el('b', null, replying.name));
    if (replying.text) words.appendChild(el('span', 'oc-replying-quote', replying.text));
    bar.appendChild(words);
    var x = el('button', 'oc-replying-x', '\u00d7'); x.type = 'button'; x.setAttribute('aria-label', 'Do not reply');
    x.addEventListener('click', function () { stopReply(); input.focus(); });
    bar.appendChild(x);
    bar.hidden = false;
    input.focus();
  }
  function startReply(li, m) {
    var hidden = hideReplySource(li);
    if (hidden) return;
    var ref = eventRef(li);
    var t = rowText(li);
    var reply = ref ? { ref: ref, name: ref.title, text: '' } : { id: Number(m && m.id) || Number(li.dataset.id) || 0, name: nameOf(li), text: t ? String(t.textContent || '').trim().slice(0, 100) : '' };
    if (reply.id || reply.ref) paintReply(reply);
  }
  function stopReply() { replying = null; var bar = document.getElementById('oc-replying'); if (bar) bar.hidden = true; }
  function copyRow(li) {
    var t = rowText(li); var words = t ? String(t.textContent || '').trim() : '';
    if (!words) return;
    var done = function () { li.classList.add('oc-copied'); setTimeout(function () { li.classList.remove('oc-copied'); }, 1200); };
    try { navigator.clipboard.writeText(words).then(done, function () {}); } catch (e) { /* no clipboard here */ }
  }
  // A reply shows the line it answers: from the message (a new line carries reply_to), or from that line in the feed.
  // What it answered was deleted (the server's title 'Removed item'): it says so, and quotes nothing.
  var GONE = 'The original was removed';
  function quoteFor(li, ref) {
    if (!li) return;
    var removed = ref.removed || deletedReplyTargets.has(replyTarget(ref));
    var old = li.querySelector('.oc-reply-to');
    if (removed) {
      if (ref.eventId) { li.dataset.replyTitle = 'Removed item'; delete li.dataset.replyUrl; }
      delete li.dataset.replyText;
      li.classList.add('oc-has-quote');
      if (old && old.dataset.replyRemoved) return;
      if (old) old.remove();
      ref = { eventId: ref.eventId, id: ref.id, name: '', text: GONE };
    } else if (old) return;
    var q = el('button', 'oc-reply-to'); q.type = 'button';
    q.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 6 6v5"/></svg>';
    // A message's quote names who said it; a card, an update or a line of a stream is quoted by its own words alone.
    if (!removed && !ref.eventId) q.appendChild(el('b', null, ref.name || 'someone'));
    q.appendChild(el('span', null, ref.text || 'an earlier message'));
    q.title = removed ? GONE : ref.eventId ? 'Show what this answers' : 'Show the message this answers';
    if (removed) { q.dataset.replyRemoved = '1'; q.disabled = true; }
    else q.addEventListener('click', function () {
      var p = ref.eventId ? findEventRow(ref.eventId) : feed && feed.querySelector('[data-id="' + Number(ref.id) + '"]');
      if (!p) { if (ref.eventId && typeof ref.url === 'string' && /^https:\/\/[^\s]+$/.test(ref.url)) window.open(ref.url, '_blank', 'noopener,noreferrer'); return; }
      if (roomFeed) roomFeed.reveal(p);
      p.scrollIntoView({ block: 'center', behavior: document.documentElement.getAttribute('data-ov-motion') === 'off' ? 'auto' : 'smooth' });
      p.classList.remove('oc-flash'); void p.offsetWidth; p.classList.add('oc-flash');
    });
    // Above the line, as a reference to what it answers (the line's own words keep their place).
    li.insertBefore(q, li.firstChild);
  }
  function findEventRow(id) {
    if (!feed || !id) return null;
    return Array.prototype.find.call(feed.querySelectorAll('[data-event-ref]'), function(row) { return row.dataset.eventRef === id; }) || null;
  }
  function typedQuote(li, reply) {
    if (!reply || !reply.ref || reply.ref.kind !== 'event' || typeof reply.ref.id !== 'string' || typeof reply.title !== 'string') return;
    // The reply's own edit time is unrelated to the target's visibility. Replace a changed quote and
    // its old click handler; a neutral authoritative quote never retains a previous destination.
    var changed = li.dataset.replyEvent !== reply.ref.id || li.dataset.replyTitle !== reply.title || (li.dataset.replyUrl || '') !== (reply.url || '');
    if (changed) li.querySelector('.oc-reply-to')?.remove();
    li.dataset.replyEvent = reply.ref.id; li.dataset.replyTitle = reply.title;
    if (reply.url) li.dataset.replyUrl = reply.url; else delete li.dataset.replyUrl;
    li.classList.add('oc-has-quote');
    quoteFor(li, { eventId: reply.ref.id, name: '', text: reply.title, url: reply.url, removed: reply.title === 'Removed item' && !reply.url });
  }
  // Counts and unfolding use only the loaded, visible reply rows. Never move or duplicate the originals.
  function eventReplyCounts() {
    if (!feed) return;
    Array.prototype.forEach.call(feed.querySelectorAll('[data-event-ref]'), function(parent) {
      var id=parent.dataset.eventRef;
      var children=Array.prototype.filter.call(feed.querySelectorAll('[data-reply-event]'),function(row){return row.dataset.replyEvent===id && !row.hidden && !row.classList.contains('oc-hidden-line') && !(roomFeed && roomFeed.isFolded(row));});
      var box=parent.querySelector(':scope > .oc-event-replies');
      if (!children.length) { if(box)box.remove();return; }
      var open=box && box.open;
      if(!box){box=el('details','oc-event-replies');parent.appendChild(box);}
      var summary=box.querySelector('summary');
      if (!summary) { summary=el('summary');box.appendChild(summary); }
      summary.textContent=children.length+' '+(children.length===1?'reply':'replies');
      var list=box.querySelector('.oc-event-reply-list');
      if(!list){list=el('div','oc-event-reply-list');box.appendChild(list);} list.replaceChildren();
      children.forEach(function(row){var text=rowText(row), b=el('button','oc-event-reply-line',nameOf(row)+': '+String(text?text.textContent:'').trim().slice(0,140));b.type='button';b.addEventListener('click',function(){if(roomFeed)roomFeed.reveal(row);row.scrollIntoView({block:'center',behavior:'auto'});row.classList.add('oc-flash');});list.appendChild(b);});
      box.open=!!open;
    });
  }
  function resolveReplies() {
    if (!feed) return;
    Array.prototype.forEach.call(feed.querySelectorAll('li[data-reply-event]:not(.oc-has-quote)'), function(li){typedQuote(li,{ref:{kind:'event',id:li.dataset.replyEvent},title:li.dataset.replyTitle,url:li.dataset.replyUrl});});
    Array.prototype.forEach.call(feed.querySelectorAll('li[data-reply-to]:not(.oc-has-quote)'), function (li) {
      var id = Number(li.dataset.replyTo); if (!id) return;
      var p = feed.querySelector('[data-id="' + id + '"]');
      li.classList.add('oc-has-quote');
      var visible = p && !hideReplySource(p);
      var pt = visible && rowText(p);
      quoteFor(li, { id: id, name: visible ? nameOf(p) : '', text: pt ? String(pt.textContent || '').trim().slice(0, 100) : '' });
    });
  }
  // The server draws the first page: give its rows the same cluster and "edited" word as a row that arrives live.
  function hydrateFeed() {
    if (!feed || !window.OVMessages) return;
    if (typeof window.OVMessages.tapToAct === 'function') window.OVMessages.tapToAct(feed);
    Array.prototype.forEach.call(feed.querySelectorAll('[data-id]'), function (li) {
      if (li.__ovmHydrated) return; li.__ovmHydrated = true;
      var m = rowMessage(li); if (!m.id) return;
      var mark = li.querySelector('.oc-edited'), t = rowText(li);
      if (mark) {
        var at = mark.getAttribute('data-edited-at');
        mark.remove();
        if (at && t) window.OVMessages.edited(t, at);
      }
      if (rowMine(li)) { m.user_id = Number(cfg.me); offerActions(li, m, true); }
      else if (cfg.view === 'global' || cfg.view === 'room') offerActions(li, m, false);
      if (cfg.view === 'global' && t) emotify(t, li.dataset.stream);
      offerCardReply(li);
    });
    if (cfg.view === 'global' || cfg.view === 'room') { resolveReplies(); eventReplyCounts(); }
  }
  // The moderators' Earlier versions, in a small sheet (never window.alert).
  function showEditions(versions) {
    var d = document.createElement('dialog'); d.className = 'oc-edits-sheet'; d.setAttribute('aria-label', 'Earlier versions');
    var head = document.createElement('header');
    var h = document.createElement('b'); h.textContent = 'Earlier versions'; head.appendChild(h);
    var x = document.createElement('button'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.textContent = '×';
    x.addEventListener('click', function () { d.close(); }); head.appendChild(x);
    var list = document.createElement('ol');
    (Array.isArray(versions) ? versions : []).forEach(function (v) {
      var li = document.createElement('li'); var time = document.createElement('time');
      var at = v && v.edited_at ? new Date(String(v.edited_at).replace(' ', 'T') + (/[zZ]|[+-]\d{2}:?\d{2}$/.test(String(v.edited_at)) ? '' : 'Z')) : null;
      time.textContent = at && !isNaN(at) ? at.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
      var p = document.createElement('p'); p.textContent = String(v && v.message || '');
      li.append(time, p); list.appendChild(li);
    });
    if (!list.children.length) { var p = document.createElement('p'); p.textContent = 'No earlier versions.'; list.appendChild(p); }
    d.append(head, list);
    d.addEventListener('click', function (e) { if (e.target === d) d.close(); });
    document.body.appendChild(d);
    if (d.showModal) d.showModal(); else d.setAttribute('open', '');
  }
  if (feed) feed.addEventListener('click', function (e) {
    var earlier = e.target.closest && e.target.closest('.oc-edits');
    if (!earlier || !cfg.room) return;
    var li = earlier.closest('[data-id]'); if (!li) return;
    fetch('/api/chat/rooms/' + encodeURIComponent(cfg.room) + '/messages/' + encodeURIComponent(li.dataset.id) + '/edits', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { showEditions(d && d.versions); })
      .catch(function () { showError('Could not load earlier versions'); });
  });

  // Display only (the server decides who may do what): the same badges the page renders.
  var BADGES = { admin: ['oc-badge oc-badge-staff', 'staff'], global_mod: ['oc-badge oc-badge-mod', 'mod'] };
  function badge(role) { var b = BADGES[role]; return b ? el('span', b[0], b[1]) : null; }
  function removeEmpty() { var e = feed && feed.querySelector('.oc-empty'); if (e) e.remove(); }
  // ── Global's personal relay hiding and new-lines pill (12-16, Task K) ──
  // A relayed name ("[Kick] someone") has no OpenVibe account. Hiding their lines is this browser's choice, kept per
  // platform+name in localStorage; hidden lines collapse to a one-line "N hidden line(s)" row that expands on click.
  var HIDDEN_RELAY_KEY = 'ov-chat-hidden-relays';
  var hiddenRelays = null, relayToast = null, relayToastTimer = 0, newPillRow = null, newCount = 0;
  function relayKey(platform, name) { return String(platform || '').toLowerCase() + ':' + String(name || '').trim().toLowerCase(); }
  function readHiddenRelays() {
    if (hiddenRelays) return hiddenRelays;
    try {
      var raw = window.localStorage.getItem(HIDDEN_RELAY_KEY);
      var list = raw ? JSON.parse(raw) : [];
      hiddenRelays = Array.isArray(list) ? list.filter(function (x) { return typeof x === 'string'; }) : [];
    } catch (e) { hiddenRelays = []; }
    return hiddenRelays;
  }
  function saveHiddenRelays(list) {
    hiddenRelays = list;
    try {
      if (list.length) window.localStorage.setItem(HIDDEN_RELAY_KEY, JSON.stringify(list));
      else window.localStorage.removeItem(HIDDEN_RELAY_KEY);
    } catch (e) { /* storage blocked: hidden for this page anyway */ }
  }
  function relayIsHidden(key) { return readHiddenRelays().indexOf(key) >= 0; }
  function setRelayHidden(platform, name, hide) {
    var key = relayKey(platform, name), list = readHiddenRelays().slice(), at = list.indexOf(key);
    if (hide && at < 0) list.push(key);
    if (!hide && at >= 0) list.splice(at, 1);
    saveHiddenRelays(list);
    if (feed) Array.prototype.forEach.call(feed.querySelectorAll('.oc-msg[data-relay-id]'), function (li) {
      if (li.dataset.relayId === key && hide) li.__ovRevealed = false;
    });
    rebuildHiddenRows();
  }
  function dismissRelayToast() {
    clearTimeout(relayToastTimer);
    if (relayToast && relayToast.parentNode) relayToast.parentNode.removeChild(relayToast);
    relayToast = null;
  }
  function showRelayToast(text, undo) {
    dismissRelayToast();
    relayToast = el('div', 'oc-toast'); relayToast.setAttribute('role', 'status');
    relayToast.appendChild(el('span', 'oc-toast-msg', text));
    var b = el('button', 'oc-toast-act', 'Undo'); b.type = 'button';
    b.addEventListener('click', function () { dismissRelayToast(); undo(); });
    relayToast.appendChild(b);
    document.body.appendChild(relayToast);
    relayToastTimer = setTimeout(dismissRelayToast, 8000);
  }
  function rebuildHiddenRows() {
    if (!feed || cfg.view !== 'global' || typeof feed.querySelectorAll !== 'function') return;
    rebuildHiddenIn(feed);
    if (roomFeed) {
      Array.prototype.forEach.call(feed.querySelectorAll('.oc-global-room-lines'), rebuildHiddenIn);
      roomFeed.refresh();
    }
    eventReplyCounts();
  }
  function rebuildHiddenIn(list) {
    Array.prototype.forEach.call(list.querySelectorAll(':scope > .oc-hidden-row'), function (n) { n.remove(); });
    var kids = Array.prototype.slice.call(list.children);
    for (var i = 0; i < kids.length; i++) {
      var li = kids[i];
      if (!li.classList || !li.classList.contains('oc-msg') || !li.dataset.relayId) continue;
      var hide = relayIsHidden(li.dataset.relayId) && !li.__ovRevealed;
      li.classList.toggle('oc-hidden-line', hide);
      if (!hide) continue;
      var run = [li], j = i + 1;
      while (j < kids.length) {
        var n = kids[j];
        if (n.classList && n.classList.contains('oc-msg') && n.dataset.relayId && relayIsHidden(n.dataset.relayId) && !n.__ovRevealed) {
          n.classList.add('oc-hidden-line'); run.push(n); j++;
        } else if (n.classList && (n.classList.contains('oc-hidden-row') || n.id === 'oc-history-state')) { j++; }
        else break;
      }
      var row = el('li', 'oc-hidden-row');
      var btn = el('button', 'oc-hidden-toggle', run.length + ' hidden ' + (run.length === 1 ? 'line' : 'lines'));
      btn.type = 'button'; btn.setAttribute('aria-expanded', 'false');
      btn.addEventListener('click', (function (lines) {
        return function () {
          lines.forEach(function (x) { x.__ovRevealed = true; x.classList.remove('oc-hidden-line'); });
          rebuildHiddenRows();
        };
      })(run));
      row.appendChild(btn);
      list.insertBefore(row, run[0]);
      i = j - 1;
    }
  }
  function clearNewPill() {
    newCount = 0;
    if (newPillRow && newPillRow.parentNode) newPillRow.parentNode.removeChild(newPillRow);
    newPillRow = null;
  }
  function showNewPill(n) {
    if (!feed || cfg.view !== 'global' || n <= 0) { clearNewPill(); return; }
    newCount = n;
    if (!newPillRow) {
      newPillRow = el('li', 'oc-new-pill-row');
      var b = el('button', 'oc-new-pill'); b.type = 'button';
      b.addEventListener('click', function () { clearNewPill(); toBottom(); });
      newPillRow.appendChild(b);
    }
    newPillRow.querySelector('.oc-new-pill').textContent = n + ' new';
    feed.appendChild(newPillRow);
  }
  function append(li, id) {
    if (!feed || !li) return;
    if (id && feed.querySelector('[data-id="' + id + '"]')) return;
    var stick = nearBottom();
    removeEmpty();
    if (roomFeed) {
      roomFeed.tail(li);
      var rows = feed.querySelectorAll('.oc-msg[data-id]');
      for (var i = 0; i < rows.length - 300; i++) rows[i].remove();
    } else {
      feed.appendChild(li);
      while (feed.children.length > 300) {
        var oldest = feed.querySelector('[data-id]');
        if (!oldest) break;
        oldest.remove();
      }
    }
    applyKnownDecorRow(li);
    resolveReplies();
    if (cfg.view === 'global') {
      rebuildHiddenRows(); eventReplyCounts();
      // A line folded away (a hidden author, a room only AI viewers talk in) is not news.
      if (li.classList.contains('oc-hidden-line') || (li.classList.contains('oc-held') && document.documentElement.classList.contains('oc-admin-rows-off'))
        || (roomFeed && roomFeed.isFolded(li))) { if (stick) toBottom(); }
      else if (stick) { clearNewPill(); toBottom(); }
      else showNewPill(newCount + 1);
    } else { eventReplyCounts(); if (stick) toBottom(); }
  }
  function showError(text) {
    var p = document.querySelector('.oc-live-error');
    if (!p) { p = el('p', 'oc-notice oc-error oc-live-error'); p.setAttribute('role', 'alert'); (form || feed).insertAdjacentElement('beforebegin', p); }
    p.textContent = text;
    clearTimeout(showError.t); showError.t = setTimeout(function () { p.remove(); }, 6000);
  }

  // Names wear their items through shared 4.457.0's navbar (12-16, the owner: "users are still missing their
  // hats/equips/name effects … on user's names everywhere"): the element that holds the name text carries
  // data-ov-subject="usr_…", never a possibly recycled username. A marked name does not also
  // draw the old per-message hat/effect (the hat would show twice); the old drawing stays only for a sender that
  // cannot be marked: anonymous, or a relayed platform name.
  var OV_SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
  function nameMeta(m, user) {
    var keys = ['subject', 'subject_id', 'sender_subject_id', 'user_subject', 'actor_subject'];
    if (m) for (var i = 0; i < keys.length; i++) { var v = m[keys[i]]; if (typeof v === 'string' && OV_SUBJECT.test(v)) return ['data-ov-subject', v]; }
    return null;
  }
  function personName(m, cls) {
    var meta = nameMeta(m);
    var linked = !!(meta && m.username);
    var who = el(linked ? 'a' : 'span', cls);
    who.appendChild(wearing(m, m.display_name || m.username || 'someone', m.username));
    if (linked) {
      who.href = LIVE + '/u/' + meta[1];
      who.setAttribute('data-subject', meta[1]);
      who.setAttribute('data-handle', m.username);
      who.setAttribute('aria-haspopup', 'dialog');
    }
    return who;
  }
  // A name with the effect its person wears (m.nameFX from Live's decor; openvibe-shared items.css draws it).
  // Their hat (m.hatFX) goes just before the name, outside the effect so a gradient cannot hide it.
  // Live's latest announced decor by person, kept for rows drawn after the update arrives.
  var decorByUser = {};
  function knownDecor(m) {
    var id = m && m.user_id != null ? Number(m.user_id) : 0;
    return id && Object.prototype.hasOwnProperty.call(decorByUser, id) ? decorByUser[id] : null;
  }
  function applyKnownDecorRow(li) {
    if (!li || !li.dataset) return;
    var decor = knownDecor({ user_id: li.dataset.user });
    if (!decor) return;
    Array.prototype.forEach.call(li.querySelectorAll('.oc-name-text'), function (nameEl) {
      applyNameDecor(nameEl, decor);
    });
  }
  function wearing(m, text, user) {
    var meta = nameMeta(m, user);
    if (meta) {
      var marked = document.createElement('span');
      marked.setAttribute(meta[0], meta[1]);
      marked.className = 'oc-name-text';
      marked.appendChild(document.createTextNode(String(text == null ? '' : text)));
      return marked;
    }
    var frag = document.createDocumentFragment();
    var bf = m && m.badgeFX;
    if (bf && /^med_[0-9A-HJKMNP-TV-Z]{26}$/.test(String(bf.mediaId || ''))) {
      var img = document.createElement('img');
      img.className = 'ov-badge'; img.src = 'https://openvibe.media/o/' + bf.mediaId + '?w=96'; img.alt = ''; img.width = 16; img.height = 16;
      img.setAttribute('loading', 'lazy'); img.setAttribute('aria-hidden', 'true');
      frag.appendChild(img);
    }
    var h = m && m.hatFX;
    var glyph = h && typeof h.hatChar === 'string' ? h.hatChar.slice(0, 8) : '';
    if (glyph) {
      var hat = el('span', 'ov-hat' + (['float', 'pulse', 'warp'].indexOf(h.animated) >= 0 ? ' ov-hat-' + h.animated : ''), glyph);
      hat.setAttribute('aria-hidden', 'true');
      frag.appendChild(hat);
    }
    var cls = m && m.nameFX && /^name-fx-[a-z]{2,24}$/.test(String(m.nameFX.cssClass || '')) ? m.nameFX.cssClass : null;
    var nameEl = cls ? el('span', 'oc-name-text ov-fx ' + cls, text) : el('span', 'oc-name-text', text);
    frag.appendChild(nameEl);
    return frag;
  }
  // A decor update from Live (through Chat's ingress): draw the person's new hat, name effect and
  // badge with the shared items renderer on every message already on screen.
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
  // The names this file dressed from Live's decor. The shared renderer (navbar.js -> OpenVibeItems.decorate) marks a
  // name (data-ov-items) before it asks Inventory and dresses that same node when the answer comes, so an answer that
  // lands after Live's announcement would draw the older set over the newer one. Such a name is swapped for a copy
  // first: the late answer then dresses the detached node, and the copy (still marked) is never asked about again.
  var decorOwned = typeof WeakSet === 'function' ? new WeakSet() : null;
  function claimName(el) {
    if (decorOwned && !decorOwned.has(el) && el.dataset && el.dataset.ovItems && el.parentNode) {
      var copy = el.cloneNode(true);
      el.parentNode.replaceChild(copy, el);
      el = copy;
    }
    if (el.dataset) el.dataset.ovItems = '1';
    if (decorOwned) decorOwned.add(el);
    return el;
  }
  function applyNameDecor(el, decor) {
    if (!el || !window.OpenVibeItems || typeof window.OpenVibeItems.apply !== 'function') return false;
    var rendered = decorRender(decor);
    try {
      el = claimName(el);
      window.OpenVibeItems.apply(el, rendered.slots, rendered.defs);
      if (el.dataset) el.dataset.ovItems = '1';
      return true;
    } catch (e) { return false; }
  }
  function applyDecorUpdate(msg) {
    if (!msg || msg.user_id == null) return;
    var id = Number(msg.user_id); if (!id) return;
    var decor = msg.decor && typeof msg.decor === 'object' ? msg.decor : {};
    decorByUser[id] = decor;
    Array.prototype.forEach.call(document.querySelectorAll('.oc-msg[data-user], .oc-bubble-row[data-user]'), function (li) {
      if (Number(li.dataset.user) !== id) return;
      Array.prototype.forEach.call(li.querySelectorAll('.oc-name-text'), function (nameEl) {
        applyNameDecor(nameEl, decor);
      });
    });
  }

  // ── Global chat ──
  // Where a line was said and from which platform (12-16; pages.js whereChip / platformBadge draw the same for the first
  // page): a chip with a screen glyph and the channel, and a relayed "[Twitch] someone" as the platform's logo and the
  // person's name. The logos come from openvibe-shared/brands, loaded the first time one is needed.
  var WHERE_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5" width="19" height="13" rx="2.5"/><path d="M8 21h8"/><path d="m10 9.5 4.5 2.5-4.5 2.5z" fill="currentColor" stroke="none"/></svg>';
  // Every platform, its spellings, name, mark and colour: the one list (public/web/relay-platforms.js, loaded before this).
  var PLATFORMS = window.OVRelayPlatforms || { canon: function () { return ''; }, get: function () { return null; }, tagOf: function () { return null; } };
  function platformSlug(raw) { return PLATFORMS.canon(raw, { unknown: true }); }
  function platformOf(name) { return PLATFORMS.tagOf(name); }
  function platformInfo(slug) { return PLATFORMS.get(slug) || { id: slug, name: slug, mark: String(slug || '').slice(0, 2).toUpperCase(), colour: '' }; }
  var brandsWait = null;
  function withBrands(fn) {
    if (window.OVBrands) return fn(window.OVBrands);
    if (!brandsWait) {
      brandsWait = [];
      var s = document.createElement('script'); s.src = '/shared/brands.js'; s.async = true;
      s.onload = function () { var q = brandsWait || []; brandsWait = null; q.forEach(function (f) { try { f(window.OVBrands); } catch (e) { /* a letter stays */ } }); };
      document.head.appendChild(s);
    }
    if (brandsWait) brandsWait.push(fn);
  }
  function platformBadge(slug) {
    var p = platformInfo(slug), title = 'From ' + p.name;
    var b = el('span', 'oc-plat', p.mark);
    b.title = title;
    if (p.colour) b.style.setProperty('--pc', p.colour);
    withBrands(function (B) {
      var info = B && B.get(slug);
      if (!info) return;
      b.style.setProperty('--pc', info.hex);
      b.innerHTML = B.svg(slug, { size: 12, title: title });
    });
    return b;
  }
  // Where a Global line was said: the channel's display name, its stream's title, a red pulse when it is live now
  // (server/web/pages.js whereChip draws the same for the first page).
  function whereChip(m) {
    var channel = String(m.stream_channel || m.source_channel);
    var name = String(m.stream_channel_name || channel).slice(0, 60);
    var title = String(m.source_stream_title || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    var live = m.source_is_live === true || Number(m.source_is_live) === 1;
    var a = el('a', 'oc-where' + (live ? ' is-live' : ''));
    if (OV_SUBJECT.test(m.stream_channel_subject)) a.href = LIVE + '/u/' + m.stream_channel_subject;
    a.title = 'Said in ' + name + "'s stream" + (title ? ': ' + title : '') + (live ? ' (live now)' : '');
    var ic = el('span', 'oc-where-ic'); ic.setAttribute('aria-hidden', 'true');
    if (live) ic.appendChild(el('i', 'oc-where-dot')); else ic.innerHTML = WHERE_ICON;
    a.appendChild(ic);
    a.appendChild(el('b', 'oc-where-n', name));
    if (title) a.appendChild(el('span', 'oc-where-t', title));
    return a;
  }
  // Global's announcements as cards (server/web/event-cards.js draws the same for the first page).
  var EV_ICON = {
    quest: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z"/></svg>',
    live: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/><path d="M7.8 16.2a6 6 0 0 1 0-8.4M16.2 7.8a6 6 0 0 1 0 8.4M4.9 19.1a10 10 0 0 1 0-14.2M19.1 4.9a10 10 0 0 1 0 14.2"/></svg>',
    vod: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"/><path d="m10 9.5 5 2.5-5 2.5z" fill="currentColor" stroke="none"/></svg>',
    deploy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 15c-1.5 1.3-2 4-2 6 2 0 4.7-.5 6-2"/><path d="M9 15 15 9c2-2 5-4 6-6-2 1-4 4-6 6l-6 6"/><path d="M9 15l-3-3 3-1M9 15l3 3 1-3"/></svg>',
    rundown: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h11a2 2 0 0 1 2 2v13a1 1 0 0 0 2 0V8"/><path d="M5 4v15a1 1 0 0 0 1 1h14"/><path d="M8 8h6M8 12h6M8 16h4"/></svg>'
  };
  var EV_KICKER = { live: 'Live now', vod: 'Saved broadcast', deploy: 'Updates', rundown: 'The Rundown' };
  var EV_FROM = { quest: ['OpenVibe', 'Quest'], live: ['OpenVibe', 'Live'], vod: ['OpenVibe', 'Live'], deploy: ['OpenVibe', 'Updates'], rundown: ['The Rundown', ''] };
  var OWN_HOST = /^https:\/\/([a-z0-9-]+\.)*(openvibe\.[a-z]+|openre\.stream)(\/|$)/i;
  function httpsUrl(u) { return typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : null; }
  function ownUrl(u) { return httpsUrl(u) && OWN_HOST.test(u) ? u : null; }
  // A live card's picture: the stream's first frame (Live keeps it 30 days); a line saved with a live frame points there.
  function liveThumb(u) { var own = ownUrl(u); if (!own) return null; var x = /^(https:\/\/[^/]+)\/api\/thumbnails\/stream-(\d{1,12})-\d+\.jpg$/.exec(own); return x ? x[1] + '/api/thumbnails/first-' + x[2] + '.jpg' : own; }
  function spanOf(s) { s = Math.max(0, Math.round(Number(s) || 0)); var h = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60); return h ? h + 'h ' + (mm < 10 ? '0' : '') + mm + 'm' : Math.max(1, mm) + ' min'; }
  function lengthOf(s) { s = Math.max(0, Math.round(Number(s) || 0)); var h = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60); return h ? h + 'h ' + (mm < 10 ? '0' : '') + mm + 'm' : mm + 'm'; }
  var liveCardSeen = {};
  function eventOf(m) {
    if (!m || (m.message_type || 'chat') !== 'system') return null;
    var meta = m.metadata; if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (e) { meta = null; } }
    meta = meta || {};
    // A reply quotes a quest card as its row's link says it (event-cards.js questTitle).
    if (meta.kind === 'quest' && meta.card && meta.card.achievements) return { kind: 'quest', card: meta.card, title: ((meta.card.actor && meta.card.actor.name || 'A member') + ' ' + String(meta.card.title || 'finished a quest').toLowerCase()).replace(/\s+/g, ' ').trim().slice(0, 160), url: httpsUrl(meta.card.url) };
    // 12-16: the streamer, never the poster (OpenVibe.Live): the metadata's name, else the name the line says (event-cards.js).
    var said = function (re) { return String(meta.name || (re.exec(String(m.message || '')) || [])[1] || m.display_name || m.username || 'Someone').trim().slice(0, 80); };
    if (meta.kind === 'live_link' && httpsUrl(meta.url)) {
      var who = said(/^\u{1F534}\s*(.{1,80}?) is live\b/u), about = String(meta.title || m.source_stream_title || '').slice(0, 160);
      // 12-23: the stream ended: a card of the past, its button to the recording or the channel (event-cards.js, live-cards.js).
      var seen = liveCardSeen[Number(m.id)], lc = seen && (!m.live_card || (seen.public_state && !m.live_card.public_state) || Number(m.live_card.checked_at) <= Number(seen.checked_at)) ? seen : m.live_card;
      var was = lc && lc.live === false ? lc : null;
      if (was) return { kind: 'vod', ended: true, streamState: 'stream ended', checkedAt: Number(was.checked_at) || 0, publicState: was.public_state === true, refresh: was.settled !== true,
        url: httpsUrl(was.url) || meta.url, thumb: ownUrl(was.thumb) || liveThumb(meta.thumb), title: who + ' was live' + (was.seconds > 0 ? ' · ' + spanOf(was.seconds) : ''), name: who, replyTitle: who + ' — stream ended',
        sub: [about, was.seconds > 0 ? spanOf(was.seconds) : ''].filter(Boolean).join(' · '), badge: was.rec_seconds > 0 ? lengthOf(was.rec_seconds) : '', action: httpsUrl(was.url) ? 'Replay' : '' };
      return { kind: 'live', streamState: 'is live', checkedAt: Number(lc && lc.checked_at) || 0, publicState: !!(lc && lc.public_state), refresh: true,
        url: meta.url, thumb: liveThumb(meta.thumb), title: who + ' is live', name: who, replyTitle: who + ' is live', sub: about, action: 'Watch' };
    }
    var name = said(/^\u{1F4FC}\s*(.{1,80}?) saved a broadcast\b/u);
    if (meta.kind === 'vod_link' && httpsUrl(meta.url)) return { kind: 'vod', url: meta.url, thumb: ownUrl(meta.thumbnail_url), title: meta.title ? String(meta.title).slice(0, 160) : 'A saved broadcast', sub: name + ' saved a broadcast', badge: meta.duration ? lengthOf(meta.duration) : '', action: 'Watch' };
    // The server already left out the lines still switched off (public-rows.js); none left = the short form.
    if (meta.kind === 'deploy' && Array.isArray(meta.commits)) {
      var subjects = meta.commits.map(function (c) { return String((c && c.subject) || '').replace(/\s*\(#\d+\)\s*$/, '').replace(/\s*\((?=[^)]*[\/<>`{}=_])[^)]*\)/g, '').replace(/\s{2,}/g, ' ').trim(); }).filter(Boolean);
      if (!subjects.length) return { kind: 'deploy', url: 'https://openvibe.network/updates', title: 'Updates shipped', action: 'See what shipped' };
      return { kind: 'deploy', url: 'https://openvibe.network/updates', title: subjects.length + ' update' + (subjects.length === 1 ? '' : 's') + ' shipped', items: subjects.slice(0, 3), more: Math.max(0, subjects.length - 3), action: 'See what shipped' };
    }
    var r = /^📰\s*([^:]{1,60}):\s*[“"](.{1,200})[”"]\s*at\s*(https:\/\/\S+)\s*$/.exec(String(m.message || ''));
    if (r && httpsUrl(r[3])) return { kind: 'rundown', url: r[3], title: r[2], sub: 'From ' + r[1].trim() + "'s stream", action: 'Read' };
    return null;
  }
  function cardFor(ev) {
    if (ev.kind === 'quest') {
      var host = el('div'); host.setAttribute('data-ov-achievement-card', JSON.stringify(ev.card));
      var fallback = el('a', '', (ev.card.actor && ev.card.actor.name || 'A member') + ' ' + ev.card.title.toLowerCase()); fallback.href = ev.card.url; host.appendChild(fallback);
      // Shared draws it from 4.550.0 on; an older Shared (or none) leaves the link above, and nothing throws.
      setTimeout(function () { var H = window.OpenVibeHome; if (H && typeof H.enhanceAchievements === 'function') H.enhanceAchievements(host.parentNode || document); }, 0);
      return host;
    }
    var a = el('a', 'oc-ev oc-ev--' + ev.kind + (ev.ended ? ' oc-ev--ended' : '') + (ev.thumb ? '' : ' oc-ev--nopic')); a.href = ev.url; a.target = '_blank'; a.rel = 'noopener';
    if (ev.thumb) {
      var pic = el('span', 'oc-ev-pic'); var img = el('img'); img.src = ev.thumb; img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.width = 128; img.height = 72; pic.appendChild(img);
      if (ev.kind === 'live') pic.appendChild(el('span', 'oc-ev-live', 'LIVE'));
      if (ev.badge) pic.appendChild(el('span', 'oc-ev-len', ev.badge));
      a.appendChild(pic);
    } else { var ico = el('span', 'oc-ev-ico'); ico.setAttribute('aria-hidden', 'true'); ico.innerHTML = EV_ICON[ev.kind]; a.appendChild(ico); }
    var body = el('span', 'oc-ev-body');
    if (ev.streamState) {
      body.appendChild(el('span', 'oc-ev-title', ev.name)); body.appendChild(document.createTextNode(' '));
      body.appendChild(el('span', 'oc-ev-kick oc-ev-stream-state', ev.streamState));
    } else {
      body.appendChild(el('span', 'oc-ev-kick', ev.kick || EV_KICKER[ev.kind])); body.appendChild(el('span', 'oc-ev-title', ev.title));
    }
    if (ev.sub) body.appendChild(el('span', 'oc-ev-sub', ev.sub));
    if (ev.items) { var ul = el('ul', 'oc-ev-items'); ev.items.forEach(function (s) { ul.appendChild(el('li', null, s)); }); if (ev.more) ul.appendChild(el('li', 'oc-ev-more', 'and ' + ev.more + ' more')); body.appendChild(ul); }
    a.appendChild(body);
    if (ev.action) a.appendChild(el('span', 'oc-ev-go', ev.action));
    return a;
  }

  // A card picture that does not load (12-16, UI note #1649: older go-live cards for streams that kept no first frame
  // and have no recording show a broken picture, /api/thumbnails/first-<id>.jpg answers 404): the picture box goes, the
  // card gets oc-ev--nopic, and the kind's glyph tile stands where the picture was. One delegated error listener on the
  // feed, capture phase (a picture's error does not bubble); the CSP allows no inline onerror.
  function evCardNoPic(img) {
    var pic = img && img.closest ? img.closest('.oc-ev-pic') : null;
    var card = pic && pic.closest ? pic.closest('.oc-ev') : null;
    if (!pic || !card) return;
    var found = /(?:^|\s)oc-ev--([a-z]+)/.exec(card.className || '');
    var kind = found ? found[1] : '';
    card.classList.add('oc-ev--nopic');
    var ico = document.createElement('span');
    ico.className = 'oc-ev-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.innerHTML = EV_ICON[kind] || EV_ICON.rundown;
    pic.replaceWith(ico);
  }
  if (feed) {
    feed.addEventListener('error', function (ev) {
      var t = ev && ev.target;
      if (!t || t.tagName !== 'IMG' || !t.closest || !t.closest('.oc-ev-pic')) return;
      evCardNoPic(t);
    }, true);
  }
  // Task CN: a channel !sound command relayed to Global is the same "played !name" pill as in the channel, never
  // dropped or shown as raw text. The sound payload rides on the live frame as m.sound and in history under
  // metadata.sound; old rows carry only metadata.
  function channelSoundOf(m) {
    if (!m) return null;
    if (m.message_type === 'channel-sound') {
      if (m.sound && typeof m.sound === 'object') return m.sound;
      var meta = m.metadata;
      if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (e) { meta = null; } }
      return meta && meta.sound && typeof meta.sound === 'object' ? meta.sound : null;
    }
    return null;
  }
  function channelSoundPill(m) {
    var snd = channelSoundOf(m);
    if (!snd) return null;
    var cmd = String(snd.command || '').replace(/[^a-z0-9_-]/gi, '').slice(0, 40);
    // Never echo raw user arguments: only the canonical command and the parsed speed/pitch modifiers drawn below.
    var label = 'played !' + cmd;
    var pill = el('span', 'channel-sound-pill');
    var ic = document.createElement('i'); ic.className = 'fa-solid fa-volume-high'; ic.setAttribute('aria-hidden', 'true'); pill.appendChild(ic);
    pill.appendChild(document.createTextNode(' ' + label));
    var sp = Number(snd.speed || 1);
    if (Math.abs(sp - 1) > 0.001) {
      var bs = el('span', 'channel-sound-mod'); bs.appendChild(el('i', 'fa-solid fa-gauge-high')); bs.appendChild(document.createTextNode(' ' + sp.toFixed(2) + 'x')); pill.appendChild(bs);
    }
    var ps = Number(snd.pitchShift || 0);
    if (Math.abs(ps) > 0.5) {
      var bp = el('span', 'channel-sound-mod'); bp.appendChild(el('i', 'fa-solid fa-music')); bp.appendChild(document.createTextNode(' ' + (ps > 0 ? '+' : '') + Math.round(ps))); pill.appendChild(bp);
    }
    return pill;
  }
  // A go-live card's state as the server last said it (live-card frames, a delta's live_cards; checked_at orders them): a
  // row drawn later from an older read still shows the newest (eventOf reads liveCardSeen), and a card on screen is
  // drawn again when it changes.
  function liveCardNews(msg) {
    var st = msg && msg.live_card, id = Number(msg && msg.id), was = liveCardSeen[id];
    if (!id || !st || typeof st !== 'object' || (was && ((was.public_state && !st.public_state) || Number(was.checked_at) > Number(st.checked_at)))) return;
    var old = feed && feed.querySelector('.oc-ev-row[data-id="' + id + '"]');
    if (old && ((old.hasAttribute('data-live-card-public') && !st.public_state) || Number(old.dataset.liveCardAt) > Number(st.checked_at))) return;
    liveCardSeen[id] = st;
    var row = old && globalItem(msg);
    if (row && row.classList.contains('oc-ev-row')) {
      var focused = old.querySelector('.oc-ev') === document.activeElement;
      var before = old.querySelector('.oc-ev'), after = row.querySelector('.oc-ev');
      // Repeated polling of the same visible card does not replace the link or steal focus.
      if (before && after && before.outerHTML === after.outerHTML) {
        old.dataset.liveCardAt = row.dataset.liveCardAt;
        old.toggleAttribute('data-live-card-public', row.hasAttribute('data-live-card-public'));
        old.toggleAttribute('data-live-card-refresh', row.hasAttribute('data-live-card-refresh'));
      } else { old.replaceWith(row); if (focused && after) after.focus({ preventScroll: true }); }
    }
  }
  // ── A foreign line's translation, under it (2026-12-26, the owner: "i do like the auto translations tho that is missing
  // from latest version of global"): Chat asks for it once a line is said (chat-server _maybeTranslate), sends it as
  // chat_translation and keeps it with the line (metadata.translation).
  var TRANSLATE = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h9M8.5 4v2M11 6c-.8 3.6-3 6.3-6.5 8M6 9.5c1.2 2 3 3.6 5.5 4.5M12.5 20l4-9.5 4 9.5M13.9 17h5.2"/></svg>';
  function translationOf(m) {
    if (!m || m.edited_at) return null;   // it translated the words before the edit
    var meta = m.metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (e) { meta = null; } }
    var tr = (m && m.translation) || (meta && meta.translation);
    return tr && typeof tr.text === 'string' && tr.text ? tr : null;
  }
  function translated(li, tr) {
    if (!li || !tr || !tr.text) return;
    var box = li.querySelector('.oc-translation');
    if (!box) {
      box = el('div', 'oc-translation'); box.innerHTML = TRANSLATE; box.appendChild(el('span', 'oc-translation-text'));
      var text = li.querySelector('.oc-text');
      if (text && text.nextSibling) li.insertBefore(box, text.nextSibling); else li.appendChild(box);
    }
    box.querySelector('.oc-translation-text').textContent = tr.text;
    if (/^[a-z]{2}(-[A-Za-z]{2,4})?$/.test(String(tr.to || ''))) box.lang = tr.to;
    box.title = 'Translated' + (tr.from ? ' from ' + String(tr.from).slice(0, 8) : '');
  }
  // ── "Show chat in my language" (server/chat/reader-translate.js) ── the reader's own switch, kept in this browser (an anon
  // has it too). Every line is drawn as it was said at once; the lines of others are asked for in a batch, and a translation
  // that changes the words takes the original's place softly. The mark after the words shows the original again, one press.
  var LANG_KEY = 'ov-chat-my-language', langBtn = document.getElementById('oc-lang');
  var myLang = (function () {
    if (!langBtn) return null;
    var have = String(langBtn.getAttribute('data-langs') || '').split(' ');
    var list = navigator.languages && navigator.languages.length ? navigator.languages : [navigator.language || ''];
    for (var i = 0; i < list.length; i++) { var l = String(list[i] || '').toLowerCase().split('-')[0]; if (l && have.indexOf(l) >= 0) return l; }
    return null;
  })();
  var langOn = false, langQueue = [], langTimer = null, langAsked = {};
  try { langOn = !!myLang && window.localStorage.getItem(LANG_KEY) === '1'; } catch (e) { /* storage off: the switch starts off */ }
  function langAsk(li) {
    if (!langOn || !li || !li.dataset || !li.dataset.id || langAsked[li.dataset.id] || rowMine(li) || li.classList.contains('oc-ev-row')
      || li.classList.contains('oc-channel-sound') || li.classList.contains('oc-held') || !li.querySelector('.oc-text')) return;
    langAsked[li.dataset.id] = 1; langQueue.push(Number(li.dataset.id));
    if (!langTimer) langTimer = setTimeout(langSend, 250);
  }
  function langSend() {
    langTimer = null;
    var ids = langQueue.splice(0, 50);
    if (langQueue.length) langTimer = setTimeout(langSend, 250);
    if (!ids.length) return;
    fetch('/api/chat/translations', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ lang: myLang, ids: ids }) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (body) { ((body && body.translations) || []).forEach(function (x) { inMyLang(feed && feed.querySelector('li[data-id="' + Number(x.id) + '"]'), x.text); }); })
      .catch(function () { ids.forEach(function (id) { delete langAsked[id]; }); });
  }
  function inMyLang(li, text) {
    var t = li && li.querySelector('.oc-text');
    if (!t || typeof text !== 'string' || !text || !langOn) return;
    var tr = li.querySelector('.oc-text-tr'), flip = li.querySelector('.oc-lang-flip');
    if (!tr) { tr = el('span', 'oc-text-tr'); tr.lang = myLang; t.parentNode.insertBefore(tr, t.nextSibling); }
    tr.textContent = ''; tr.removeAttribute('data-emotes');
    textWithLinks(tr, text, null); emotify(tr, li.dataset.stream);
    if (!flip) { flip = el('button', 'oc-lang-flip'); flip.type = 'button'; flip.innerHTML = TRANSLATE; }
    tr.appendChild(flip);   // showMine moves it after the words that show
    li.classList.add('oc-in-my-lang');
    showMine(li, true);
  }
  function showMine(li, mine) {
    var t = li.querySelector('.oc-text'), tr = li.querySelector('.oc-text-tr'), flip = li.querySelector('.oc-lang-flip');
    if (!t || !tr || !flip) return;
    t.hidden = mine; tr.hidden = !mine;
    (mine ? tr : t).appendChild(flip);   // after the words that show, on their line
    var say = mine ? 'Show the original words' : 'Show it in my language';
    flip.setAttribute('aria-pressed', mine ? 'false' : 'true'); flip.setAttribute('aria-label', say); flip.title = say;
  }
  function langForget(li) {
    if (!li) return;
    Array.prototype.forEach.call(li.querySelectorAll('.oc-text-tr, .oc-lang-flip'), function (x) { x.remove(); });
    var t = li.querySelector('.oc-text'); if (t) t.hidden = false;
    li.classList.remove('oc-in-my-lang');
    if (li.dataset) delete langAsked[li.dataset.id];
  }
  function langEach(fn) { if (feed) Array.prototype.forEach.call(feed.querySelectorAll('li.oc-msg[data-id]'), fn); }
  if (langBtn && myLang && feed && cfg.view === 'global') {
    var langName = '';
    try { langName = new Intl.DisplayNames([myLang], { type: 'language' }).of(myLang) || ''; } catch (e) { /* the code is enough */ }
    langBtn.title = 'Show chat in my language' + (langName ? ' (' + langName + ')' : '');
    langBtn.setAttribute('aria-pressed', langOn ? 'true' : 'false');
    langBtn.hidden = false;
    langBtn.addEventListener('click', function () {
      langOn = !langOn;
      try { if (langOn) window.localStorage.setItem(LANG_KEY, '1'); else window.localStorage.removeItem(LANG_KEY); } catch (e) { /* this page only */ }
      langBtn.setAttribute('aria-pressed', langOn ? 'true' : 'false');
      langEach(langOn ? langAsk : langForget);
    });
    document.addEventListener('click', function (e) {
      var flip = e.target && e.target.closest && e.target.closest('.oc-lang-flip'), li = flip && flip.closest('li[data-id]');
      var t = li && li.querySelector('.oc-text');
      if (t) showMine(li, !t.hidden);
    });
    if (typeof MutationObserver === 'function') new MutationObserver(function (list) {
      list.forEach(function (m) { Array.prototype.forEach.call(m.addedNodes, function (n) {
        if (n.nodeType !== 1) return;
        if (n.matches('li.oc-msg[data-id]')) langAsk(n); else Array.prototype.forEach.call(n.querySelectorAll('li.oc-msg[data-id]'), langAsk);
      }); });
    }).observe(feed, { childList: true, subtree: true });
    langEach(langAsk);
  }
  // ── What a room with Anti-Slur Nudge holds back (server/chat/held-lines.js) ── only an admin's page ever gets `held`: the line in
  // red, why, and the two things to do with it. For everybody else such a line is not there at all.
  var HELD_WHY = { word: 'Anti-Slur Nudge', name: 'Anti-Slur Nudge, for the name it was said under', sender: 'Anti-Slur Nudge, they kept trying' };
  function markHeld(li, why) {
    if (!li || !li.classList) return li;
    var bar = li.querySelector('.oc-held-bar'); if (bar) bar.remove();
    li.classList.toggle('oc-held', !!why);
    if (li.isConnected && document.documentElement.classList.contains('oc-admin-rows-off')) document.dispatchEvent(new Event('oc-admin-rows'));
    if (!why) return li;
    bar = el('div', 'oc-held-bar'); bar.appendChild(el('span', '', 'Hidden from everyone else: ' + (HELD_WHY[why] || HELD_WHY.word)));
    [['show', 'Show to everyone'], ['delete', 'Delete']].forEach(function (x) {
      var button = el('button', '', x[1]); button.type = 'button'; button.setAttribute('data-held', x[0]); bar.appendChild(button);
    });
    li.appendChild(bar);
    return li;
  }
  document.addEventListener('click', function (e) {
    var button = e.target && e.target.closest && e.target.closest('.oc-held-bar button[data-held]'), li = button && button.closest('[data-id]');
    if (!li) return;
    var all = li.querySelectorAll('.oc-held-bar button'), off = function (v) { Array.prototype.forEach.call(all, function (x) { x.disabled = v; }); };
    off(true);
    fetch('/api/chat/held/' + encodeURIComponent(li.dataset.id), { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ do: button.getAttribute('data-held') }) })
      .then(function (r) { if (!r.ok) throw Error('refused'); if (button.getAttribute('data-held') === 'delete') li.remove(); else markHeld(li, null); })
      .catch(function () { off(false); showError('That did not work. Try again.'); });
  });
  // ── A paid line (public/web/paid-lines.js reads it; server/web/pages.js draws the same): the amount is one solid chip
  // before the words, the line sits on a calm ground with an edge in its platform's colour and is a step larger by tier.
  // A gift and a membership's months are a quiet note. Nothing here moves.
  function paidLine(li, t, m, slug) {
    if (window.OVPaidLines) window.OVPaidLines.decorate(li, t, m && m.metadata, slug ? platformInfo(slug).colour : '');
  }
  function globalItem(m, room) {
    var ev = eventOf(m);
    if (ev) {
      // 12-16: the kind's mark where a person's picture sits, who it is from and when, then the card (event-cards.js rowHtml).
      var row = el('li', 'oc-msg oc-ev-row oc-ev-row--' + ev.kind); row.dataset.id = m.id || '';
      var mark = el('span', 'oc-ev-mark'); mark.setAttribute('aria-hidden', 'true'); mark.innerHTML = EV_ICON[ev.kind]; row.appendChild(mark);
      var f = EV_FROM[ev.kind] || ['OpenVibe', ''];
      var from = el('span', 'oc-ev-from', f[0]); if (f[1]) { from.appendChild(el('span', 'oc-ev-dot', '.')); from.appendChild(el('span', 'oc-ev-tld', f[1])); }
      row.appendChild(from); row.appendChild(document.createTextNode(' '));
      row.appendChild(clock(m.timestamp)); row.appendChild(document.createTextNode(' ')); row.appendChild(cardFor(ev));
      if (ev.streamState) { row.dataset.liveCardAt = String(ev.checkedAt || 0); if (ev.publicState) row.setAttribute('data-live-card-public', ''); if (ev.refresh) row.setAttribute('data-live-card-refresh', ''); }
      if(m.id){row.dataset.eventRef='chat:'+m.id;row.dataset.eventTitle=ev.replyTitle||ev.title;row.dataset.eventUrl=ev.url||'';offerActions(row,m,false);}
      return row;
    }
    var li = el('li', 'oc-msg'); li.dataset.id = m.id || ''; li.dataset.user = m.user_id || '';
    // The picture the message names (12-18): Media pictures at 80 px WebP (an item SVG at its raw address never draws).
    if (typeof m.avatar_url === 'string' && /^https:\/\/[^\s"')]+$/.test(m.avatar_url)) li.dataset.av = /^https:\/\/openvibe\.media\/o\/med_[0-9A-Z]{26}$/.test(m.avatar_url) ? m.avatar_url + '?w=80&fmt=webp' : m.avatar_url;
    li.appendChild(clock(m.timestamp)); li.appendChild(document.createTextNode(' '));
    var handle = m.core_username || (m.user_id ? m.username : null);
    var name = m.display_name || m.username || m.anon_id || 'someone';
    var sp = platformSlug(m.source_platform);
    var plat = (sp ? { slug: sp, rest: name } : null) || platformOf(name) || platformOf(m.username);
    // Only the line's own platform's label comes off (server/web/pages.js the same): "[Twitch] Sam" on Vaughn Live stays whole.
    var ownTag = platformOf(name);
    if (plat && ownTag && ownTag.slug === plat.slug) name = ownTag.rest || 'someone';
    var isRelay = !handle && !!plat;
    if (isRelay) {
      li.dataset.relayId = relayKey(plat.slug, name);
      // Use the relay's actual handle, never the display name used for its badge/card.
      var raw = String(m.username || '').trim(), tagged = platformOf(raw);
      if (tagged && tagged.slug === plat.slug) raw = tagged.rest.trim();
      else {
        var label = /^([a-z]+):(.+)$/i.exec(raw);
        if (label && PLATFORMS.canon(label[1]) === plat.slug) raw = label[2].trim();
      }
      if (raw) li.dataset.authorRelay = relayKey(plat.slug, raw);
    }
    var who;
    if (handle) { who = el('a', 'oc-name'); who.appendChild(wearing(m, name, handle)); if (OV_SUBJECT.test(m.subject)) { who.href = LIVE + '/u/' + m.subject; who.setAttribute('data-subject', m.subject); who.setAttribute('data-handle', handle); } if (/^(https:\/\/|\/[^/])/.test(String(m.avatar_url || ''))) who.setAttribute('data-av', m.avatar_url); if (/^#[0-9a-f]{3,8}$/i.test(m.profile_color || '')) who.style.setProperty('--nc', m.profile_color); }
    else if (isRelay) { who = el('button', 'oc-name oc-anon oc-relay-name'); who.type = 'button'; who.setAttribute('data-relay-platform', plat.slug); who.setAttribute('data-relay-name', name); who.setAttribute('aria-haspopup', 'dialog'); who.appendChild(wearing(m, name, null)); }
    else { who = el('span', 'oc-name oc-anon'); who.appendChild(wearing(m, name, null)); }
    if (plat) who.insertBefore(platformBadge(plat.slug), who.firstChild);
    li.appendChild(who);
    addAiMark(li, m);
    var b = badge(m.role); if (b) li.appendChild(b);
    if (!room && (m.stream_channel || m.source_channel)) { li.appendChild(document.createTextNode(' ')); li.appendChild(whereChip(m)); }
    li.appendChild(document.createTextNode(' '));
    var t = el('span', 'oc-text');
    var soundPill = channelSoundPill(m);
    if (soundPill) { li.classList.add('oc-channel-sound'); t.appendChild(soundPill); }
    else textWithLinks(t, m.message, m.mentions);
    li.appendChild(t);
    var sourceStream = m.source_stream_id || m.stream_id;
    if (sourceStream) li.dataset.stream = sourceStream;
    if (m.channel_user_id) li.dataset.channelOwner = m.channel_user_id;
    if (!soundPill) { emotify(t, m.stream_id); paidLine(li, t, m, plat && plat.slug); }
    if (m.edited_at && window.OVMessages) window.OVMessages.edited(t, m.edited_at);
    var attached = mediaAttachments(m.media_attachments); if (attached) li.appendChild(attached);
    addCard(li, m);
    offerActions(li, { id: m.id, user_id: m.user_id, message: m.message, edited_at: m.edited_at }, Number(m.user_id) === Number(cfg.me));
    if (m.reply_to && m.reply_to.ref) typedQuote(li,m.reply_to);
    else if (m.reply_to && m.reply_to.id) {
      li.classList.add('oc-has-quote'); li.dataset.replyTo = m.reply_to.id;
      var hiddenAi = roomCards && isAiMessage(m.reply_to);
      quoteFor(li, { id: m.reply_to.id, name: hiddenAi ? '' : m.reply_to.username, text: hiddenAi ? '' : m.reply_to.message });
    }
    else if (m.reply_to_id) li.dataset.replyTo = m.reply_to_id;
    // A row drawn after Live's decor announcement (live, catch-up or earlier history) carries the latest
    // equipped decor rather than whatever server snapshot its message came with.
    applyKnownDecorRow(li);
    translated(li, translationOf(m));
    if (m.held && m.held.why) markHeld(li, m.held.why);
    return li;
  }
  // One person, known everywhere (server/chat/linked-people.js): a Twitch, Kick or YouTube line whose writer linked that
  // account and shows it in chats becomes them where it stands: their name, worn items and card, their picture when they
  // show it, the platform's mark beside the name. person null gives the line its platform name back (they switched it off).
  function linePerson(li, p, as) {
    var who = li && li.querySelector('.oc-name'), ok = p && OV_SUBJECT.test(String(p.subject || '')) && typeof p.username === 'string';
    if (!who || (!li.__asPlatform && (!ok || !who.classList.contains('oc-relay-name')))) return;
    if (!li.__asPlatform) li.__asPlatform = { who: who, av: li.style.getPropertyValue('--av-img') };
    var was = li.__asPlatform, next = was.who;
    if (ok) {
      var plat = was.who.getAttribute('data-relay-platform');
      next = el('a', 'oc-name oc-linked-name');
      next.appendChild(wearing({ subject: p.subject }, p.display_name || p.username, p.username));
      next.href = LIVE + '/u/' + p.subject; next.setAttribute('data-subject', p.subject); next.setAttribute('data-handle', p.username);
      next.setAttribute('aria-haspopup', 'dialog');
      if (as && typeof as.name === 'string' && as.name) next.setAttribute('data-writes-as', 'Writes on ' + platformInfo(plat).name + ' as ' + as.name);
      next.insertBefore(platformBadge(plat), next.firstChild);
      if (p.avatar_url && /^https:\/\/[^\s"')]+$/.test(p.avatar_url)) { next.setAttribute('data-av', p.avatar_url); li.style.setProperty('--av-img', 'url("' + p.avatar_url + '")'); }
      else if (was.av) li.style.setProperty('--av-img', was.av); else li.style.removeProperty('--av-img');
    } else {
      delete li.__asPlatform;
      if (was.av) li.style.setProperty('--av-img', was.av); else li.style.removeProperty('--av-img');
    }
    who.replaceWith(next);
  }
  function removeIds(ids, withdrawQuotes = true) {
    if (!feed || !Array.isArray(ids)) return;
    ids.forEach(function (id) { var x = feed.querySelector('[data-id="' + Number(id) + '"]'); if (x) x.remove(); });
    if (withdrawQuotes) removeReplyQuotes(ids);
    if (roomFeed) rebuildHiddenRows();
    if (cfg.view === 'global' || cfg.view === 'room') eventReplyCounts();
  }
  // ── Where you stopped reading Global (the owner, 11-17: "remember where you were in the chat last … save it
  // locally and on the server … new messages … wherever you last read"): the same mark as the menu's Global on every
  // OpenVibe site (GET/POST /api/chat/global/read). The room opens at a New messages line when lines came after it; a
  // line counts as read once it has been on screen a moment (or comes while you are at the end), so the menu's count
  // follows what you read here.
  function globalReads() {
    if (!cfg.me || !feed) return { seen: function () {} };
    var sent = 0, want = 0, timer = null, dwell = null;
    var idOf = function (x) { return Number(x && x.dataset && x.dataset.id) || 0; };
    function flush(leaving) {
      clearTimeout(timer);
      if (want <= sent) return;
      var id = want; var prev = sent; sent = id;
      fetch('/api/chat/global/read', { method: 'POST', credentials: 'same-origin', keepalive: !!leaving, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: id }) })
        .then(function (r) { if (!r.ok && sent === id) sent = prev; }, function () { if (sent === id) sent = prev; });
    }
    function mark(id) { if (id <= want) return; want = id; clearTimeout(timer); timer = setTimeout(function () { flush(false); }, 1200); }
    /** The newest line whose middle is on screen. */
    function lastOnScreen() {
      var box = feed.getBoundingClientRect(), items = feed.querySelectorAll('[data-id]');
      for (var i = items.length - 1; i >= 0; i--) {
        var target = roomFeed ? roomFeed.visualAnchor(items[i]) : items[i];
        var r = target.getBoundingClientRect(), mid = (r.top + r.bottom) / 2;
        if ((!roomFeed || r.height) && mid < box.bottom && mid > box.top) return idOf(items[i]);
      }
      return 0;
    }
    function settle() {
      clearTimeout(dwell);
      dwell = setTimeout(function () {
        if (document.hidden) return;
        var id = lastOnScreen(); if (!id) return;
        mark(id);
        Array.prototype.forEach.call(feed.querySelectorAll('.oc-new'), function (x) { if (idOf(x) <= id) { x.classList.remove('oc-new'); x.classList.add('oc-was-new'); } });
      }, 450);
    }
    feed.addEventListener('scroll', settle, { passive: true });
    document.addEventListener('visibilitychange', function () { if (document.hidden) flush(true); else settle(); });
    window.addEventListener('pagehide', function () { flush(true); });
    fetch('/api/chat/global/read', { credentials: 'same-origin', cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var last = d ? Number(d.last_read_id) || 0 : 0;
        if (last > sent) sent = last;
        var first = null;
        if (last) Array.prototype.forEach.call(feed.querySelectorAll('[data-id]'), function (x) {
          if (idOf(x) > last && String(x.dataset.user || '') !== String(cfg.me)) { x.classList.add('oc-new'); if (!first) first = x; }
        });
        if (roomFeed) first = roomFeed.cardOf(first) || first;
        if (first && first.previousElementSibling) {
          var line = el('li', 'oc-new-line'); line.setAttribute('role', 'separator'); line.setAttribute('aria-label', 'New messages below');
          line.appendChild(el('span', '', 'New messages'));
          feed.insertBefore(line, first);
          feed.scrollTop = Math.max(0, feed.scrollTop + line.getBoundingClientRect().top - feed.getBoundingClientRect().top - Math.min(feed.clientHeight * 0.22, 140));
        }
        settle();
      }).catch(function () { settle(); });
    return { seen: function () { if (nearBottom()) settle(); } };
  }
  var reads = { seen: function () {} };

  // ── Who is here (12-16, the owner on Global: "you cant view who is live in the chat room like you could in old global
  // … add users list type shit"): the header's button shows a live-first facepile and count; it opens the list,
  // who is live first (with the way to their stream), then everyone else here, then the guests. The chat server builds
  // it per viewer (getUserList: a stranger's state is never disclosed, someone hidden from user lists is only counted).
  function hereGlyph(name) {
    var icon = el('i'); icon.setAttribute('data-ov-icon', name); icon.setAttribute('aria-hidden', 'true');
    return icon;
  }
  function hereClose(onClose) {
    var button = el('button', 'oc-here-x'); button.type = 'button'; button.setAttribute('aria-label', 'Close');
    button.appendChild(hereGlyph('close')); button.addEventListener('click', onClose);
    return button;
  }
  function hereList() {
    var btn = document.getElementById('oc-here');
    if (!btn) return { update: function () {}, ask: function () {} };
    var pop = null, last = null, ask = function () {};
    var self = btn.querySelector('.oc-global-self');
    // A person here is linked and pictured by their stable subject (plan 06 ID-02, 12-22): after a rename their old
    // /@name, or a Network picture addressed by it (/avatar/<name>), can be someone else's. Without a subject the
    // identity is unconfirmed: no link and no picture at all (not even one of their own), only the local letter.
    function hereSubject(u) { return u && typeof u.subject === 'string' && OV_SUBJECT.test(u.subject) ? u.subject : null; }
    // A picture is bound to the row's subject. The person's own picture (Media, …) is kept; one addressed through an
    // avatar or /@ path (…/avatar, …/avatar/<name>, /avatar/u/<someone else>, /@<name>: on any host, read after the URL
    // is normalised and decoded) is replaced by Network's picture of this subject, /avatar/u/<subject>.
    function facePicture(u) {
      var subject = hereSubject(u);
      if (!subject) return null;
      var mine = 'https://openvibe.network/avatar/u/' + subject + '?s=80';
      var url, path;
      try { url = new URL(String(u.avatar_url || '')); path = decodeURIComponent(url.pathname); } catch (e) { return mine; }
      if (url.protocol !== 'https:' || url.username || url.password) return mine;
      if (/(^|\/)(avatar(\/|$)|@)/i.test(path)) return mine;
      return url.href;
    }
    // The letter is always drawn (pile and list alike): it shows while the picture loads, and stays when the picture
    // cannot be had (removed, 404, offline), so a face is never an empty circle.
    function face(u) {
      var f = el('span', 'oc-here-face'), src = facePicture(u);
      var letter = el('span', 'oc-here-initial', String(u.display_name || u.username || '?').trim().charAt(0).toUpperCase() || '?');
      letter.setAttribute('aria-hidden', 'true'); f.appendChild(letter);
      if (src) {
        var img = el('img'); img.alt = ''; img.loading = 'lazy'; img.decoding = 'async'; img.width = 28; img.height = 28;
        f.dataset.pic = 'pending';
        img.addEventListener('load', function () { if (img.parentNode === f) f.dataset.pic = 'ready'; });
        img.addEventListener('error', function () { img.remove(); f.dataset.pic = 'none'; });
        img.src = src; f.appendChild(img);
      }
      var s = presenceState(u.presence);
      if (s) { f.dataset.state = s; f.style.setProperty('--ovp', PRESENCE[s].color); }
      return f;
    }
    // 12-19 (the owner, on Maticus asking where the Global guest list went: "displays the avatars stacked up of the
    // people/anons that are online in the room, so that users don't get confused"): guests get a face in the pile too.
    function guestFace() {
      var g = el('span', 'oc-here-face oc-here-guest');
      g.appendChild(hereGlyph('user'));
      return g;
    }
    function row(u) {
      var li = el('li', 'oc-here-row');
      var subject = hereSubject(u), who = el(subject ? 'a' : 'span', 'oc-here-who');
      if (subject) { who.href = LIVE + '/u/' + subject; who.setAttribute('data-subject', subject); }
      who.appendChild(face(u));
      var name = el('span', 'oc-here-name'); name.appendChild(wearing(u, u.display_name || u.username, u.username)); who.appendChild(name);
      li.appendChild(who);
      var b = badge(u.role); if (b) li.appendChild(b);
      var s = presenceState(u.presence);
      if (s === 'live') { var href = presenceHref(u.presence); var w = el(href ? 'a' : 'span', 'oc-here-watch', 'Live'); if (href) { w.href = href; w.title = 'Watch ' + (u.display_name || u.username); } li.appendChild(w); }
      return li;
    }
    function draw() {
      if (!pop) return;
      var body = pop.querySelector('.oc-here-body'); body.textContent = '';
      if (!last) { body.appendChild(el('p', 'oc-here-more', 'Room activity is not available yet.')); return; }
      var users = Array.isArray(last.logged) ? last.logged : [];
      var liveOnes = users.filter(function (u) { return presenceState(u.presence) === 'live'; });
      var rest = users.filter(function (u) { return presenceState(u.presence) !== 'live'; });
      function section(title, list) {
        if (!list.length) return;
        body.appendChild(el('h3', 'oc-here-h', title + ' \u00b7 ' + list.length));
        var ul = el('ul', 'oc-here-list'); list.forEach(function (u) { ul.appendChild(row(u)); }); body.appendChild(ul);
      }
      section('Live now', liveOnes);
      section('Here', rest);
      var extra = [];
      if (last.anonCount) extra.push(last.anonCount + (last.anonCount === 1 ? ' anon' : ' anons'));
      if (last.hiddenCount) extra.push(last.hiddenCount + ' keeping their name to themselves');
      if (extra.length) body.appendChild(el('p', 'oc-here-more', '+ ' + extra.join(' \u00b7 ')));
      if (!users.length && !extra.length) body.appendChild(el('p', 'oc-here-more', 'Just you for now.'));
    }
    function close() { if (!pop) return; pop.remove(); pop = null; btn.setAttribute('aria-expanded', 'false'); }
    function open() {
      pop = el('div', 'oc-here-pop'); pop.id = 'oc-here-pop'; pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', "Who's here");
      var head = el('div', 'oc-here-top'); head.appendChild(el('strong', null, "Who's here"));
      var x = hereClose(function () { close(); btn.focus(); });
      head.appendChild(x); pop.appendChild(head); pop.appendChild(el('div', 'oc-here-body'));
      btn.parentNode.appendChild(pop);
      btn.setAttribute('aria-expanded', 'true');
      draw(); ask();
    }
    btn.addEventListener('click', function () { if (pop) close(); else open(); });
    // One face on the narrowest screens, up to three on other phones, four on wide screens.
    var narrow = window.matchMedia && window.matchMedia('(max-width: 375px)');
    var phone = window.matchMedia && window.matchMedia('(max-width: 520px)');
    var toolbar = btn.closest('.oc-global-toolbar');
    var identity = toolbar && toolbar.querySelector('.oc-global-identity');
    var title = identity && identity.querySelector('.oc-chan-title');
    var tools = toolbar && toolbar.querySelector('.oc-chan-tools');
    function paintPile() {
      if (!last) return;
      var users = Array.isArray(last.logged) ? last.logged : [];
      var guests = Number(last.anonCount) || 0; // Hidden people count toward +N, not toward the guest glyph.
      var total = users.length + guests + (Number(last.hiddenCount) || 0);
      var mineSubject = self && self.dataset.ocSelfSubject;
      var rank = function (u) { return presenceState(u.presence) === 'live' ? 0 : (mineSubject && u.subject === mineSubject ? 2 : 1); };
      var order = users.slice().sort(function (a, b) { return rank(a) - rank(b); });
      var roomFor = narrow && narrow.matches ? 1 : phone && phone.matches ? 3 : 4;
      var faces = btn.querySelector('.oc-here-faces');
      do {
        faces.textContent = '';
        var people = order.slice(0, roomFor);
        people.forEach(function (u) { faces.appendChild(face(u)); });
        var guestShown = guests > 0 && people.length < roomFor ? 1 : 0;
        if (guestShown) faces.appendChild(guestFace());
        var more = total - people.length - guestShown;
        if (more > 0) faces.appendChild(el('span', 'oc-here-face oc-here-more-n', more > 99 ? '99+' : '+' + more));
        btn.classList.toggle('has-pile', faces.childNodes.length > 0);
        // Keep the actual unshrunk title and dot together. If the tools wrap, give back one face
        // at a time; the overflow chip and the full accessible roster still count everyone.
        if (!(phone && phone.matches && identity && tools && tools.getBoundingClientRect().top >= identity.getBoundingClientRect().bottom)) break;
      } while (--roomFor > 0);
    }
    [narrow, phone].filter(Boolean).forEach(function (m) {
      if (m.addEventListener) m.addEventListener('change', paintPile); else if (m.addListener) m.addListener(paintPile);
    });
    if (toolbar && title && window.ResizeObserver) {
      var headerWidth, titleWidth;
      var fit = new ResizeObserver(function () {
        var width = toolbar.clientWidth, textWidth = title.getBoundingClientRect().width;
        if (width === headerWidth && textWidth === titleWidth) return;
        headerWidth = width; titleWidth = textWidth;
        paintPile();
      });
      fit.observe(toolbar); fit.observe(title);
    }
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && pop) { close(); btn.focus(); } });
    document.addEventListener('click', function (e) { if (pop && !pop.contains(e.target) && !btn.contains(e.target)) close(); });
    return {
      ask: function (fn) { ask = fn; },
      update: function (list) {
        if (!list || typeof list !== 'object') return;
        last = list;
        var users = Array.isArray(list.logged) ? list.logged : [];
        var n = users.length + (Number(list.anonCount) || 0) + (Number(list.hiddenCount) || 0);
        var ownState = null;
        if (self) {
          var mark = self.querySelector('.oc-av');
          var mine = users.find(function (u) { return u.subject && u.subject === self.dataset.ocSelfSubject; });
          ownState = mine ? presenceState(mine.presence) : null;
          if (ownState) { mark.dataset.state = ownState; mark.style.setProperty('--ovp', PRESENCE[ownState].color); }
          else { delete mark.dataset.state; mark.style.removeProperty('--ovp'); }
        }
        btn.classList.add('has-roster');
        btn.hidden = false;
        paintPile();
        var liveN = users.filter(function (u) { return presenceState(u.presence) === 'live'; }).length;
        btn.querySelector('.oc-here-n').textContent = n + ' here' + (liveN ? ' \u00b7 ' + liveN + ' live' : '');
        btn.setAttribute('aria-label', n + ' here' + (liveN ? ', ' + liveN + ' live' : '') + ": who's here" + (ownState ? ', your presence: ' + PRESENCE[ownState].a11y : ''));
        btn.classList.toggle('has-live', liveN > 0);
        draw();
      },
    };
  }

  // ── Emotes on Global (12-16, the owner: "it supports all the same emotes shared across all sites"): a line's words that
  // are emote codes are drawn as the emotes Live's chats draw: its own stream's channel emotes first, then OpenVibe's, the
  // defaults, 7TV, BTTV and FFZ (GET /api/emotes/all/<stream>, once a stream, cached). Whole words only; never inside a
  // link or a marked search word; the code stays the image's words.
  var emoteSets = {};
  var EMOTE_ORDER = ['channel', 'global', 'defaults', '7tv', 'bttv', 'ffz'];
  function emoteMap(streamId) {
    var key = String(Number(streamId) || 0);
    if (emoteSets[key]) return emoteSets[key];
    if (key !== '0' && Object.keys(emoteSets).length > 24) return emoteMap(0);
    emoteSets[key] = fetch('/api/emotes/all/' + key, { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) {
        var map = new Map();
        if (d) EMOTE_ORDER.forEach(function (k) { (Array.isArray(d[k]) ? d[k] : []).forEach(function (e) { if (e && e.code && e.url && !map.has(e.code)) map.set(String(e.code), e); }); });
        return map;
      })
      .catch(function () { return new Map(); });
    return emoteSets[key];
  }
  function emotify(span, streamId) {
    if (!span || !span.textContent || span.getAttribute('data-emotes') === '1') return;
    span.setAttribute('data-emotes', '1');
    emoteMap(streamId).then(function (map) {
      if (!map.size || !span.isConnected) return;
      var nodes = [], walker = document.createTreeWalker(span, 4);
      while (walker.nextNode()) { var tn = walker.currentNode; if (!(tn.parentNode && tn.parentNode.closest && tn.parentNode.closest('a, mark'))) nodes.push(tn); }
      nodes.forEach(function (n) {
        var parts = String(n.nodeValue).split(/(\s+)/);
        if (!parts.some(function (p) { return map.has(p); })) return;
        var frag = document.createDocumentFragment();
        parts.forEach(function (p) {
          var e = map.get(p), u = e ? String(e.url || '') : '';
          if (!e || !(/^https:\/\//.test(u) || /^\/api\/emotes\//.test(u))) { frag.appendChild(document.createTextNode(p)); return; }
          var img = document.createElement('img');
          img.className = 'oc-emote' + (e.animated ? ' is-animated' : ''); img.src = u; img.alt = p; img.title = p;
          img.loading = 'lazy'; img.decoding = 'async';
          frag.appendChild(img);
        });
        n.parentNode.replaceChild(frag, n);
      });
    });
  }

  // ── Search Global (12-16, the owner: "timeline features, search, etc"): the header's search opens a panel; words as you
  // type (2 to 80 characters) find the lines that say them, newest first, the words marked; a line in the feed is a tap
  // away, an older one opens with the lines around it. GET /api/chat/global/search.
  function findPanel() {
    var btn = document.getElementById('oc-find');
    if (!btn) return;
    btn.hidden = false;
    var pop = null, timer = 0, seq = 0, lastQ = '';
    function marked(box, words, q) {
      var s = String(words || ''), low = s.toLowerCase(), lq = q.toLowerCase(), at = 0, i;
      while (lq && (i = low.indexOf(lq, at)) >= 0) {
        if (i > at) box.appendChild(document.createTextNode(s.slice(at, i)));
        box.appendChild(el('mark', null, s.slice(i, i + q.length)));
        at = i + q.length;
      }
      if (at < s.length) box.appendChild(document.createTextNode(s.slice(at)));
    }
    function line(m, q, hit) {
      var li = el('li', 'oc-find-row' + (hit ? ' is-hit' : ''));
      var b = el('button', 'oc-find-go'); b.type = 'button';
      var head = el('span', 'oc-find-head');
      var findHandle = m.core_username || (m.user_id ? m.username : null);
      var findName = el('b', null); findName.appendChild(wearing(m, m.display_name || m.username || m.anon_id || 'someone', findHandle)); head.appendChild(findName);
      if (m.stream_channel) head.appendChild(el('span', 'oc-find-where', m.stream_channel));
      var t = new Date(m.timestamp); head.appendChild(el('time', null, isNaN(t) ? '' : t.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })));
      b.appendChild(head);
      var words = el('span', 'oc-find-words'); marked(words, m.message, q || ''); b.appendChild(words);
      b.addEventListener('click', function () { open(m); });
      li.appendChild(b);
      return li;
    }
    function list() { return pop && pop.querySelector('.oc-find-list'); }
    function say(text) { var st = pop && pop.querySelector('.oc-find-state'); if (st) { st.textContent = text || ''; st.hidden = !text; } }
    function search(q, before) {
      var my = ++seq; lastQ = q;
      if (!before) { list().textContent = ''; }
      if (q.length < 2) { say(q ? 'Two letters or more' : ''); return; }
      say('Searching');
      fetch('/api/chat/global/search?q=' + encodeURIComponent(q) + (before ? '&before=' + Number(before) : ''), { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (my !== seq || !pop) return;
          var ms = d && Array.isArray(d.messages) ? d.messages : [];
          var ul = list(); var more = pop.querySelector('.oc-find-more'); if (more) more.remove();
          ms.forEach(function (m) { if (showSearchLine(m)) ul.appendChild(line(m, q, false)); });
          say(ul.children.length ? '' : 'No line in Global says that');
          var next = d && Number(d.next_before || (ms.length && ms[ms.length - 1].id));
          if (d && d.more && next && (!before || next < before)) {
            var mb = el('button', 'oc-find-more', 'Older'); mb.type = 'button';
            mb.addEventListener('click', function () { search(q, next); });
            ul.parentNode.appendChild(mb);
          }
        }).catch(function () { if (my === seq) say('Search did not answer just now'); });
    }
    function showSearchLine(m) {
      return !roomCards || !isAiMessage(m) && (!aiMark || !!aiMark.classifyGlobalRoomOrigin(m));
    }
    // A line: in the feed, go there; older, the lines around it here.
    function open(m) {
      if (!showSearchLine(m)) return;
      var my = ++seq;
      var row = feed && feed.querySelector('[data-id="' + Number(m.id) + '"]');
      if (row) {
        close();
        if (roomFeed) roomFeed.reveal(row);
        row.scrollIntoView({ block: 'center', behavior: document.documentElement.getAttribute('data-ov-motion') === 'off' ? 'auto' : 'smooth' });
        row.classList.remove('oc-flash'); void row.offsetWidth; row.classList.add('oc-flash');
        return;
      }
      var ul = list(); ul.textContent = ''; say('Opening');
      var more = pop.querySelector('.oc-find-more'); if (more) more.remove();
      fetch('/api/chat/global/history?before=' + (Number(m.id) + 12) + '&limit=24', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!pop || my !== seq) return;
          var ms = d && Array.isArray(d.messages) ? d.messages.slice().reverse() : [];
          var back = el('button', 'oc-find-more', 'Back to the results'); back.type = 'button';
          back.addEventListener('click', function () { search(lastQ); });
          ul.parentNode.insertBefore(back, ul);
          ms.forEach(function (x) { if (showSearchLine(x) && ((x.message_type || 'chat') === 'chat' || x.message_type === 'channel-sound')) ul.appendChild(line(x, Number(x.id) === Number(m.id) ? lastQ : '', Number(x.id) === Number(m.id))); });
          say('');
          var hit = ul.querySelector('.is-hit'); if (hit) hit.scrollIntoView({ block: 'center' });
        }).catch(function () { if (pop && my === seq) say('That part of Global did not load'); });
    }
    function close() { if (!pop) return; ++seq; clearTimeout(timer); pop.remove(); pop = null; btn.setAttribute('aria-expanded', 'false'); }
    function show() {
      pop = el('div', 'oc-find-pop'); pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-label', 'Search Global');
      var top = el('div', 'oc-find-top');
      var input = el('input', 'oc-find-input'); input.type = 'search'; input.placeholder = 'Search Global'; input.setAttribute('aria-label', 'Search Global'); input.maxLength = 80;
      input.addEventListener('input', function () { ++seq; clearTimeout(timer); var q = input.value.trim(); timer = setTimeout(function () { var b = pop && pop.querySelector('.oc-find-more'); if (b) b.remove(); search(q); }, 250); });
      var x = hereClose(function () { close(); btn.focus(); });
      top.appendChild(input); top.appendChild(x); pop.appendChild(top);
      var st = el('p', 'oc-find-state'); st.setAttribute('role', 'status'); st.hidden = true; pop.appendChild(st);
      var wrap = el('div', 'oc-find-body'); wrap.appendChild(el('ol', 'oc-find-list')); pop.appendChild(wrap);
      btn.parentNode.appendChild(pop);
      btn.setAttribute('aria-expanded', 'true');
      input.focus();
    }
    btn.addEventListener('click', function () { if (pop) close(); else show(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && pop) { close(); btn.focus(); } });
    document.addEventListener('click', function (e) {
      // Opening older context replaces the clicked result before the event reaches document.
      var path = e.composedPath();
      if (pop && path.indexOf(pop) === -1 && path.indexOf(btn) === -1) close();
    });
  }

  function startGlobal() {
    reads = globalReads();
    findPanel();
    var here = hereList(), hereTimer = 0;
    var live = document.getElementById('oc-live');
    var ws = null, delay = 1000, opened = false, joined = false;
    var replay = null;
    var replayLimit = 300;
    var historyState = document.getElementById('oc-history-state');
    function renderHistoryGlobal(m) {
      var li = renderGlobal(m);
      applyKnownDecorRow(li);
      return li;
    }
    window.OvChatHistory.attach(feed, historyState, function (before) {
      return fetch('/api/chat/global/history?before=' + encodeURIComponent(before) + '&limit=50', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; });
    }, renderHistoryGlobal, cfg.historyMore, roomFeed, function () {
      rebuildHiddenRows();
      resolveReplies();
    }, cfg.historyBefore);
    // Who the box posts as (#1169). The page was drawn for one person (cfg.me, a member's id) or for a guest (no id), and
    // its box and its "You chat as" line say so; every socket says who it is in its auth frame. A tab whose socket comes
    // back as somebody else (signed in, signed out or switched account in another tab) would post under a name the page
    // does not show, so its box is closed until the page is reloaded. A guest's box is drawn closed (it posts only over
    // the socket) and opens once its socket says it is an anon.
    var pageMe = Number(cfg.me) || null;
    var asPage = !(form && form.hasAttribute('data-oc-guest'));
    var posting = false;   // files are on their way: Send stays closed until their answer, whatever the connection does meanwhile
    function setBox(ok, why) {
      asPage = ok;
      var box = form && form.__ovcComposer;
      var send = form && form.querySelector('button[type="submit"]');
      if (input) input.disabled = !ok;
      if (box && typeof box.setBusy === 'function') box.setBusy(!ok);
      else if (send) send.disabled = !ok;
      if (ok && posting && send) send.disabled = true;
      var note = document.getElementById('oc-as');
      if (ok) { if (note) note.remove(); return; }
      if (!why || !form) return;
      if (!note) {
        note = el('p', 'oc-notice oc-error'); note.id = 'oc-as'; note.setAttribute('role', 'alert');
        form.insertAdjacentElement('beforebegin', note);
      }
      note.textContent = why + ' ';
      var again = el('button', 'oc-as-reload', 'Reload'); again.type = 'button';
      again.addEventListener('click', function () { location.reload(); });
      note.appendChild(again);
    }
    function confirmIdentity(m) {
      var sockMe = m.authenticated ? (Number(m.user_id) || -1) : null;
      if (sockMe === pageMe) {
        var guest = !pageMe && document.querySelector('[data-oc-guest-name]');
        if (guest && m.username) guest.textContent = String(m.username).slice(0, 40);
        setBox(true);
        return;
      }
      var name = String(m.username || '').slice(0, 40);
      setBox(false, m.authenticated && name ? 'You are signed in as ' + name + ' now. Reload the page to chat as ' + name + '.'
        : 'You are not signed in here any more. Reload the page to chat.');
    }
    if (!asPage) setBox(false);
    // A line for Global's feed. Lines said in a stream's chat (people there, and the lines Live relays from Twitch,
    // Kick and YouTube) reach Global through the server's forwardToGlobal / forwardToGlobalByChannel: the same
    // frame the stream's room got, still is_global: false, plus where it was said (stream_channel, source_*). The
    // server sends those only to a pure Global socket, so they belong here. Until 12-16 this read only is_global,
    // so every stream line was dropped: Maticus heard each one read aloud and saw none until a reload.
    function forGlobal(m) {
      return !!m && m.type === 'chat' && !!(m.is_global || m.stream_channel || m.source_channel || m.source_stream_id);
    }
    // A system line the server said to this socket alone (chat-server sendTo marks it private): why a line did not go
    // (a wall, too fast, a guest's day is full). A system line the whole room got ("bob has been banned.") is not this
    // person's error and is not shown above their box.
    function saidToMe(m) {
      return !!m && m.type === 'system' && m.private === true && !!m.message && !m.id;
    }
    function historyGlobal(m) {
      return m && !m.is_deleted && ((m.message_type || 'chat') === 'chat' || m.message_type === 'channel-sound' || eventOf(m));
    }
    function notifyNewLines() {
      resolveReplies();
      reads.seen();
    }
    // A quest card that grew (quest-notice.js folds a later completion into the person's row for that hour).
    // A drawn row of Shared's card says which completion it is (data-ov-achievement-id, ov-home.js itemRow). A row of a
    // Shared before 4.552 has no id: its key is everything drawn for it (the title, every reward, the link), so two
    // completions of one quest with other rewards are two keys (#1189 review).
    function questKey(title, rewards, url) {
      return JSON.stringify([String(title || '').slice(0, 200), rewards.slice(0, 8).map(function (r) { return String(r).slice(0, 160); }), String(url || '')]);
    }
    function questHref(u) { try { return new URL(String(u)).href; } catch (e) { return ''; } }
    function questItemKey(a) { return questKey(a && a.title, a && Array.isArray(a.rewards) ? a.rewards : [], a && questHref(a.url)); }
    function questRowKey(row) {
      var b = row.querySelector('.ovfd-achievement-info > b'), link = row.querySelector('.ovfd-achievement-try');
      var li = row.querySelectorAll('.ovfd-achievement-rewards > li'), rewards = [];
      for (var j = 0; j < li.length; j++) rewards.push(li[j].textContent);
      return questKey(b && b.textContent, rewards, link && link.getAttribute('href'));
    }
    function applyQuestCard(m) {
      var prior = feed.querySelector('[data-id="' + Number(m.id) + '"]');
      var next = m.metadata && m.metadata.card;
      if (!prior || !next || !Array.isArray(next.achievements)) return;
      // A card only grows (quest-notice.js appends), so its length orders Chat's copies. A fold that waited in the
      // replay, or was broadcast behind a later one, may be older than the copy this row was given: it must not shrink it.
      var host = prior.querySelector('[data-ov-achievement-card]');
      var given = null;
      try { given = host && JSON.parse(host.getAttribute('data-ov-achievement-card')); } catch (e) { given = null; }
      if (given && Array.isArray(given.achievements) && given.achievements.length >= next.achievements.length) return;
      // By identity: a copy that lacks a completion the row was given is not a later fold of it.
      var has = {};
      next.achievements.forEach(function (a) { if (a && a.id) has[a.id] = true; });
      if (given && Array.isArray(given.achievements) && given.achievements.some(function (a) { return !(a && a.id && has[a.id]); })) return;
      var card = host && host.querySelector('.ovfd-post');
      if (!card) { prior.replaceWith(globalItem(m)); return; }
      // Once drawn, Shared also grows the card itself (its event stream, Network's read), so it can show more than Chat
      // gave it, and ov-achievement-data replaces its list. Send only a copy that has every row on screen and more.
      var want = {};
      next.achievements.forEach(function (a) { var k = questItemKey(a); want[k] = (want[k] || 0) + 1; });
      var rows = card.querySelectorAll('.ovfd-achievement-item');
      if (rows.length >= next.achievements.length) return;
      for (var i = 0; i < rows.length; i++) {
        var id = rows[i].getAttribute('data-ov-achievement-id');
        if (id) { if (!has[id]) return; continue; }
        var k = questRowKey(rows[i]);
        if (!want[k]) return;   // Shared shows a completion this copy lacks: Chat's later fold has it
        want[k] -= 1;
      }
      host.setAttribute('data-ov-achievement-card', JSON.stringify(next));
      card.dispatchEvent(new CustomEvent('ov-achievement-data', { detail: next }));
    }
    function receive(m) {
      if (forGlobal(m)) {
        var row = renderGlobal(m);
        if (!row) return;
        append(row, m.id);
        if (m.id) latest = Math.max(latest, Number(m.id));
        notifyNewLines();
      } else if (m.type === 'users-list' && m.users) {
        here.update(m.users);
      } else if (m.type === 'chat_embeds' && m.id) {
        updateEmbeds(m.id, m.embeds);
      } else if (m.type === 'chat_edited' && m.message) {
        applyEdit(m.id, m.message);
      } else if (m.type === 'quest-card' && m.id) {
        applyQuestCard(m);
      } else if (m.type === 'delete-messages' && Array.isArray(m.ids || m.message_ids)) {
        removeIds(m.ids || m.message_ids);
      } else if (m.type === 'chat_translation' && m.id) {
        translated(feed.querySelector('[data-id="' + Number(m.id) + '"]'), m);
      } else if (m.type === 'chat_held' && Array.isArray(m.ids)) {
        m.ids.forEach(function (id) { markHeld(feed.querySelector('[data-id="' + Number(id) + '"]'), m.why); });
      } else if (m.type === 'decor-updated') {
        applyDecorUpdate(m);
      } else if (m.type === 'line-person' && Array.isArray(m.ids)) {
        // Each line is stamped with its account's mark; a change (every) reaches all the lines of that account kept here, not
        // only the ids the server still remembers (a busy writer's older lines on Global follow a rename too).
        var acct = typeof m.account === 'string' && /^[0-9a-f]{16,64}$/.test(m.account) ? m.account : null;
        var rows = m.ids.map(function (id) { return feed.querySelector('li.oc-msg[data-id="' + Number(id) + '"]'); }).filter(Boolean);
        if (acct) {
          rows.forEach(function (li) { li.setAttribute('data-linked-account', acct); });
          if (m.every) feed.querySelectorAll('li.oc-msg[data-linked-account="' + acct + '"]').forEach(function (li) { if (rows.indexOf(li) < 0) rows.push(li); });
        }
        rows.forEach(function (li) { linePerson(li, m.person, m.as); });
      } else if (m.type === 'live-card' && m.message) {
        liveCardNews(m.message);
        if (Array.isArray(m.joined)) removeIds(m.joined, false); // folded into a live card, not deleted
      } else if (saidToMe(m) || (m.type === 'error' && m.message)) {
        refused(m.ref, String(m.message));
      } else if (m.type === 'auth_revoked') {
        setBox(false, 'You were signed out. Reload the page to keep chatting.');   // the next socket is a guest's, not this page's
      }
    }
    // On a gap, only completed history pages advance the cursor. Tail frames wait until the
    // subscription is joined and every page is read; a later join always needs its own snapshot.
    function getReplay() {
      return replay || (replay = { socket: [], removed: new Set(), staleFrom: Infinity, retryDelay: 1000 });
    }
    function catchUp() {
      var pending = getReplay();
      if (pending.inFlight) pending.again = true;
      else readReplay(pending);
    }
    function readReplay(pending) {
      if (!joined) return;
      clearTimeout(pending.timer);
      pending.inFlight = true;
      pending.again = pending.overflow = pending.discardPage = false;
      pending.staleFrom = Infinity;
      var after = latest;
      var opts = { credentials: 'same-origin', cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(5000);
      fetch('/api/chat/global/history?after_id=' + after + '&limit=100', opts)
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          var next = Number(d && d.latest_id);
          if (!d || !Array.isArray(d.messages) || !Number.isSafeInteger(next) || next < after ||
              (d.complete === false && next === after)) throw Error('Global history did not advance');
          var discard = pending.discardPage || next >= pending.staleFrom;
          if (!discard) {
            d.messages.forEach(function (m) {
              if (historyGlobal(m) && !pending.removed.has(Number(m.id))) append(renderGlobal(m), m.id);
            });
            removeIds(d.deleted_ids);
            if (Array.isArray(d.live_cards)) d.live_cards.forEach(liveCardNews);
            latest = next;
            pending.removed.forEach(function (id) { if (id <= latest) pending.removed.delete(id); });
            notifyNewLines();
          }
          pending.inFlight = false;
          pending.retryDelay = 1000;
          if (!joined || pending.again || discard || d.complete === false) {
            // Chat rows received before another authoritative read will be in that read (unless
            // removed or filtered). Don't re-append them when the new socket had a gap.
            pending.socket = pending.socket.filter(function (m) { return !forGlobal(m); });
            readReplay(pending);
            return;
          }
          replay = null;
          var committed = latest;
          pending.socket.forEach(function (m) {
            if (!forGlobal(m) || (Number(m.id) > committed && !pending.removed.has(Number(m.id)))) receive(m);
          });
        }).catch(function () {
          // Keep the queue and the last committed cursor through a transient history failure.
          pending.inFlight = false;
          if (!joined || replay !== pending) return;
          pending.timer = setTimeout(function () { readReplay(pending); }, pending.retryDelay);
          pending.retryDelay = Math.min(pending.retryDelay * 2, 30000);
        });
    }
    function receiveOverflow(pending, m) {
      if (forGlobal(m)) return;
      var id = Number(m.id);
      if ((m.type === 'chat_edited' || m.type === 'chat_embeds' || m.type === 'quest-card') &&
          Number.isSafeInteger(id) && id > latest && !feed.querySelector('[data-id="' + id + '"]')) {
        // The update was stored before broadcast. If the outstanding snapshot reaches
        // this unrendered row, it may be stale: reread it before committing any cursor.
        pending.staleFrom = Math.min(pending.staleFrom, id);
        return;
      }
      receive(m);
    }
    function queueReplay(m) {
      var pending = replay;
      if (m.type === 'delete-messages') {
        // Deletes of already-rendered rows are also applied between reads. Tombstones stop a
        // late snapshot or queued chat frame from putting a row back.
        receive(m);
        var ids = m.ids || m.message_ids;
        if (!Array.isArray(ids)) return;
        for (var i = 0; i < ids.length; i++) {
          var id = Number(ids[i]);
          if (!(id > latest)) continue;
          if (pending.removed.size >= replayLimit && !pending.removed.has(id)) {
            // The next read starts after these deletions; the in-flight page is no longer safe.
            pending.again = pending.discardPage = true;
            pending.removed.clear();
          }
          pending.removed.add(id);
        }
        return;
      }
      if (!pending.overflow && pending.socket.length < replayLimit) { pending.socket.push(m); return; }
      // Do not flush chat and jump past an uncommitted page on overflow. The persisted feed
      // supplies those rows on a further read. Apply edits/previews to rows already on screen.
      if (!pending.overflow) {
        pending.socket.forEach(function (row) { receiveOverflow(pending, row); });
        pending.socket.length = 0;
        pending.overflow = true;
      }
      receiveOverflow(pending, m);
      pending.again = true;
    }
    // CHAT-UX-01: each line this box sends carries a short ref, and its words (and what it answered) are kept for a
    // minute. A refusal (too fast, said already, a wall, the guest limit, banned, not saved: nothing was stored) names
    // that ref: the reason shows, and the words go back in the box with focus. If something was typed since, or a reply
    // was picked since (the box is then someone's next line too), it stays and the refused words show with the reason
    // instead, so two lines never merge and a line never moves under another reply. Each ref is answered once: a second
    // frame naming a ref already answered leaves the box and the notice as they are.
    var sent = {};
    function withRef(frame) {
      var now = Date.now(), ref = 'g' + now.toString(36) + Math.random().toString(36).slice(2, 8);
      Object.keys(sent).forEach(function (k) { if (now - sent[k].at > 60000) delete sent[k]; });
      sent[ref] = { text: frame.message, reply: frame.reply_ref && replying ? Object.assign({}, replying) : frame.reply_to_id ? { id: frame.reply_to_id } : null, at: now };
      frame.ref = ref;
      return frame;
    }
    function refused(ref, why) {
      var line = typeof ref === 'string' && Object.prototype.hasOwnProperty.call(sent, ref) ? sent[ref] : null;
      if (line && line.answered) return;
      if (line) line.answered = true;   // kept until the minute is out, so a repeat is known as one
      if (!line || !input || Date.now() - line.at > 60000) { showError(why); return; }
      if (input.value.trim() || replying) { showError(why + ' Not sent: ' + line.text); return; }
      showError(why);
      input.value = line.text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      // The reply comes back only while what it answers is still on the page: a card, an update or an event by its ref.
      if (line.reply && line.reply.ref) {
        var ev = Array.prototype.find.call(feed.querySelectorAll('[data-event-ref]'), function (r) { return r.dataset.eventRef === line.reply.ref.id; });
        if (ev) paintReply(line.reply);
      } else {
        var to = line.reply && feed.querySelector('[data-id="' + Number(line.reply.id) + '"]');
        if (to) startReply(to, { id: line.reply.id });
      }
      input.focus();
    }
    function connect() {
      var socket = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
      socket.onopen = function () {
        delay = 1000;
        socket.send(JSON.stringify({ type: 'join', token: sessionToken() }));
        // The live dot waits for the server's auth frame below: until it comes the box keeps the words and says
        // "Connecting", so a dot shown at open said live while a line could not go out yet.
        // Who is here: asked now, again every 30 s while the page is in view, and whenever the list is opened.
        var askUsers = function () { try { if (ws && ws.readyState === 1 && !document.hidden) ws.send(JSON.stringify({ type: 'get-users' })); } catch (e) { /* the socket closed */ } };
        here.ask(askUsers);
        setTimeout(askUsers, 400);
        if (typeof clearInterval === 'function') clearInterval(hereTimer);
        if (typeof setInterval === 'function') hereTimer = setInterval(askUsers, 30000);
      };
      socket.onmessage = function (ev) {
        if (ws !== socket) return;
        var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (!m || typeof m !== 'object') return;
        if (m.type === 'auth' && !joined) {
          joined = true;
          if (live) live.hidden = false;
          confirmIdentity(m);
          if (opened || replay) catchUp();
          opened = true;
          return;
        }
        // A row change (edit, preview, a quest card that grew) waits with the replay: its row may still be in the
        // history page being read, and that page's older copy of the row must not land after it.
        var canWait = forGlobal(m) || m.type === 'chat_embeds' || m.type === 'chat_edited' || m.type === 'quest-card' || m.type === 'delete-messages';
        if (replay && canWait) queueReplay(m);
        else receive(m);
      };
      socket.onclose = function () {
        if (ws !== socket) return;
        joined = false;
        if (opened) clearTimeout(getReplay().timer);
        if (live) live.hidden = true;
        setTimeout(connect, delay); delay = Math.min(delay * 2, 30000);
      };
    }
    connect();
    // Open Global cards use the same public history annotation as a reload. Do not advance the message
    // cursor or redraw off-page rows from this read, and keep retrying unknown/failed answers.
    var cardsReading = false;
    function refreshLiveCards() {
      if (cardsReading || document.hidden || !latest || !feed.querySelector('[data-live-card-refresh]')) return;
      cardsReading = true;
      var opts = { credentials: 'same-origin', cache: 'no-store' };
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) opts.signal = AbortSignal.timeout(5000);
      fetch('/api/chat/global/history?after_id=' + latest + '&limit=1', opts)
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (document.hidden || !d || !Array.isArray(d.live_cards)) return;
          d.live_cards.forEach(function (m) { if (m && Number(m.id) > 0 && feed.querySelector('.oc-ev-row[data-id="' + Number(m.id) + '"]')) liveCardNews(m); });
        }).catch(function () {}).finally(function () { cardsReading = false; });
    }
    if (typeof setInterval === 'function') setInterval(refreshLiveCards, 30000);
    document.addEventListener('visibilitychange', refreshLiveCards);
    if (form && input) {
      form.addEventListener('submit', function (e) {
        // Not as the page shows (above): nothing goes, by the socket, by /send or with files.
        if (!asPage) { e.preventDefault(); showError(document.getElementById('oc-as') ? 'Reload the page before you send.' : 'Connecting. Try again in a moment.'); return; }
        // Connected again, but the server has not said yet who this is: a line sent now could go out as an anon's. The text stays in the box.
        if (ws && ws.readyState === 1 && !joined) { e.preventDefault(); showError('Connecting. Try again in a moment.'); return; }
        if (posting) { e.preventDefault(); return; }
        var text = input.value.trim();
        var ids = Array.prototype.map.call(form.querySelectorAll('input[type="hidden"][name="attachments"]'), function (h) { return h.value; }).filter(Boolean);
        if (ids.length) {
          e.preventDefault();
          var button = form.querySelector('button[type="submit"]');
          if (button && button.disabled) return;
          if (button) button.disabled = true;
          posting = true;
          fetch('/send', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.assign({ message: text, attachments: ids }, replying ? replyFields(replying) : { reply_to_id: null })) })
            .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'That did not send.'); }); })
            .then(function () {
              var c = form.__ovcComposer; if (c && typeof c.clearFiles === 'function') c.clearFiles();
              recordChatView(); stopReply();
              input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
              catchUp();
            }).catch(function (err) { showError(err.message || 'That did not send.'); })
            .finally(function () { posting = false; if (button) button.disabled = !asPage; });
          return;
        }
        if (!text) { e.preventDefault(); return; }
        // Not connected: a member's form posts as without JavaScript; a guest has no page to post to.
        if ((!ws || ws.readyState !== 1) && !form.hasAttribute('data-oc-guest')) return;
        e.preventDefault();
        if (!ws || ws.readyState !== 1) { showError('Connecting. Try again in a moment.'); return; }
        ws.send(JSON.stringify(withRef(Object.assign({ type: 'chat', message: text }, replying && replyFields(replying)))));
        recordChatView();
        stopReply();
        input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
      });
    }
  }

  // ── A conversation ──
  // 11-29: a message sent or arriving here is drawn as the page drew the rest: bubbles when the page shows bubbles (it was
  // a "time name text" line until a reload, the owner's screenshot), and Vibe's answer (ai_name) under Vibe's name.
  function dmBubble(m) {
    var ai = m.ai_name ? String(m.ai_name) : '';
    var mine = !ai && Number(m.sender_id) === Number(cfg.me);
    var li = el('li', 'oc-bubble-row' + (mine ? ' oc-bubble-mine' : '') + (ai ? ' oc-bubble-ai' : '')); li.dataset.id = m.id || '';
    if (ai) li.dataset.ai = '1'; else li.dataset.user = m.sender_id || '';
    if (!mine) {
      var who;
      if (ai) { who = el('span', 'oc-bubble-author', ai); who.appendChild(document.createTextNode(' ')); who.appendChild(el('span', 'oc-ai-tag', 'AI')); }
      else who = personName(m, 'oc-bubble-author');
      li.appendChild(who);
    }
    var b = el('div', 'oc-bubble'); textWithLinks(b, m.message, m.mentions); li.appendChild(b);
    if (!ai) { var files = mediaAttachments(m.attachments); if (files) li.appendChild(files); addCard(li, m); }
    var tm = clock(m.created_at); tm.className = 'oc-bubble-time'; li.appendChild(tm);
    if (m.edited_at && window.OVMessages) window.OVMessages.edited(b, m.edited_at);
    if (!ai) offerActions(li, { id: m.id, user_id: m.sender_id, message: m.message, edited_at: m.edited_at }, mine);
    return li;
  }
  function dmItem(m) {
    var feedEl = document.getElementById('oc-feed');
    if (feedEl && feedEl.classList.contains('oc-bubbles')) return dmBubble(m);
    if (m.ai_name) { var row = el('li', 'oc-msg oc-ai'); row.dataset.id = m.id || ''; row.dataset.ai = '1'; row.appendChild(clock(m.created_at)); row.appendChild(document.createTextNode(' ')); var n = el('span', 'oc-name', String(m.ai_name)); n.appendChild(document.createTextNode(' ')); n.appendChild(el('span', 'oc-ai-tag', 'AI')); row.appendChild(n); row.appendChild(document.createTextNode(' ')); var tx = el('span', 'oc-text'); textWithLinks(tx, m.message); row.appendChild(tx); return row; }
    var li = el('li', 'oc-msg' + (m.sender_id === cfg.me ? ' oc-mine' : '')); li.dataset.id = m.id || ''; li.dataset.user = m.sender_id || '';
    li.appendChild(clock(m.created_at)); li.appendChild(document.createTextNode(' '));
    var dmWho = personName(m, 'oc-name'); li.appendChild(dmWho);
    li.appendChild(document.createTextNode(' '));
    var t = el('span', 'oc-text'); textWithLinks(t, m.message, m.mentions); li.appendChild(t);
    if (m.edited_at && window.OVMessages) window.OVMessages.edited(t, m.edited_at);
    // The files it carries (11-15): drawn as a room's are.
    var files = mediaAttachments(m.attachments); if (files) li.appendChild(files);
    addCard(li, m);
    offerActions(li, { id: m.id, user_id: m.sender_id, message: m.message, edited_at: m.edited_at }, Number(m.sender_id) === Number(cfg.me));
    return li;
  }
  function startDm() {
    var base = '/api/dm/conversations/' + encodeURIComponent(cfg.conversation);
    var receiptsSent = {}, receiptTimer = 0, receiptRetryTimer = 0, receiptBackoffMs = 1000;
    var receiptsSuspended = false;   // after 401/403 no receipt is sent until an authenticated conversation read succeeds again
    var receiptDenialGen = 0;        // bumped on every 401/403; only a read started after the latest denial may resume receipts
    var RECEIPT_BATCH_MAX = 500;   // the server's markRead limit: chunk to it and mark only accepted ids
    function hasRetryableReceipts() {
      return Object.keys(receiptsSent).some(function (k) { return receiptsSent[k] === 'failed' || receiptsSent[k] === 'parked'; });
    }
    function scheduleReceiptRetry() {
      if (receiptRetryTimer || receiptsSuspended) return;
      var delay = receiptBackoffMs;
      receiptBackoffMs = Math.min(Math.max(receiptBackoffMs * 2, 1000), 60000);
      receiptRetryTimer = setTimeout(function () { receiptRetryTimer = 0; flushReceipts(); }, delay);
    }
    function sendReceiptBatch(batch) {
      if (receiptsSuspended) return;
      batch.forEach(function (id) { receiptsSent[id] = 'pending'; });
      fetch(base + '/read', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message_ids: batch }) })
        .then(function (r) {
          if (r.status === 401 || r.status === 403) return { denied: true };
          if (!r.ok) throw new Error('read failed');
          if (typeof r.json !== 'function') return { ok: true, accepted: null };
          return r.json().then(function (d) {
            return { ok: true, accepted: d && Array.isArray(d.accepted) ? d.accepted.map(Number) : null };
          }, function () { return { ok: true, accepted: null }; });
        })
        .then(function (out) {
          if (out && out.denied) {
            // A permission failure suspends receipts for the whole conversation and parks the batch for reauthorization:
            // an authenticated conversation read (or a fresh session) started after this denial sends the parked ids.
            receiptDenialGen++;
            receiptsSuspended = true;
            if (receiptRetryTimer) { clearTimeout(receiptRetryTimer); receiptRetryTimer = 0; }
            batch.forEach(function (id) { if (receiptsSent[id] === 'pending') receiptsSent[id] = 'parked'; });
            return;
          }
          // Only ids the server explicitly acknowledged are cleared; missing/unparseable acknowledgements stay retryable.
          if (!out || !Array.isArray(out.accepted)) {
            batch.forEach(function (id) { if (receiptsSent[id] === 'pending') receiptsSent[id] = 'failed'; });
            scheduleReceiptRetry();
            return;
          }
          var acceptedSet = {};
          out.accepted.forEach(function (id) { acceptedSet[Number(id)] = true; });
          batch.forEach(function (id) {
            if (acceptedSet[id]) receiptsSent[id] = true;
            else if (receiptsSent[id] === 'pending') receiptsSent[id] = 'failed';
          });
          if (hasRetryableReceipts()) scheduleReceiptRetry();
          else receiptBackoffMs = 1000;
        })
        .catch(function () {
          // Retain every observed id until its POST succeeds: a scroll away must not lose a failed receipt. Transient
          // errors back off (1 s, 2 s, 4 s ... up to a minute) instead of hammering the route every second.
          batch.forEach(function (id) { if (receiptsSent[id] === 'pending') receiptsSent[id] = 'failed'; });
          scheduleReceiptRetry();
        });
    }
    function receiptReadDenied() { receiptDenialGen++; receiptsSuspended = true; if (receiptRetryTimer) { clearTimeout(receiptRetryTimer); receiptRetryTimer = 0; } }
    function receiptAccessConfirmed(gen) {
      if (gen !== receiptDenialGen || !receiptsSuspended) return;   // a read started before the latest denial is not proof
      receiptsSuspended = false;
      receiptBackoffMs = 1000;
      if (hasRetryableReceipts()) flushReceipts(); else scheduleReceipts();
    }
    function markDelivered(ids) {
      if (receiptsSuspended) return;
      var seen = {};
      var delivered = (ids || []).map(Number).filter(function (id) {
        if (!(id > 0) || seen[id] || (receiptsSent[id] && receiptsSent[id] !== 'failed' && receiptsSent[id] !== 'parked')) return false;
        seen[id] = true; return true;
      });
      for (var i = 0; i < delivered.length; i += RECEIPT_BATCH_MAX) sendReceiptBatch(delivered.slice(i, i + RECEIPT_BATCH_MAX));
    }
    function flushReceipts() {
      if (receiptsSuspended) return;
      var retry = [];
      Object.keys(receiptsSent).forEach(function (k) {
        if (receiptsSent[k] === 'failed' || receiptsSent[k] === 'parked') retry.push(Number(k));
      });
      if (retry.length) markDelivered(retry);
      else receiptBackoffMs = 1000;
    }
    // A message is seen only once its row is actually in the visible feed and the browser viewport: history prefetch
    // and polling can render rows off-screen (scroll restoration keeps them above), and those stay unread until seen.
    function scheduleReceipts() {
      clearTimeout(receiptTimer);
      receiptTimer = setTimeout(function () {
        if (receiptsSuspended || document.hidden || !feed) return;
        var box = feed.getBoundingClientRect();
        var vw = window.innerWidth || document.documentElement.clientWidth || 0;
        var vh = window.innerHeight || document.documentElement.clientHeight || 0;
        var top = Math.max(box.top, 0), bottom = Math.min(box.bottom, vh);
        var left = Math.max(box.left, 0), right = Math.min(box.right, vw);
        var ids = [];
        Array.prototype.forEach.call(feed.querySelectorAll('[data-id]'), function (x) {
          var r = x.getBoundingClientRect(), id = Number(x.dataset.id) || 0;
          var midY = (r.top + r.bottom) / 2, midX = (r.left + r.right) / 2;
          if (id && !receiptsSent[id] && r.height > 0 && midY >= top && midY <= bottom && midX >= left && midX <= right) {
            ids.push(id);
          }
        });
        if (ids.length) markDelivered(ids);
      }, 150);
    }
    feed.addEventListener('scroll', scheduleReceipts, { passive: true });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) scheduleReceipts(); });
    function connectDm() {
      var dmSocket = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
      dmSocket.onopen = function () { dmSocket.send(JSON.stringify({ type: 'join', token: sessionToken() })); };
      dmSocket.onmessage = function (ev) { var m; try { m = JSON.parse(ev.data); } catch (_) { return; } if (Number(m.conversation_id) !== Number(cfg.conversation)) return; if (m.type === 'dm_edited' && m.message) applyEdit(m.message.id, m.message); else if (m.type === 'dm_embeds') updateEmbeds(m.id, m.embeds); };
      dmSocket.onclose = function () { setTimeout(connectDm, 3000); };
    }
    connectDm();
    window.OvChatHistory.attach(feed, document.getElementById('oc-history-state'), function (before) {
      var gen = receiptDenialGen;
      return fetch(base + '/messages?before=' + encodeURIComponent(before) + '&limit=50', { credentials: 'same-origin' })
        .then(function (r) {
          if (r.status === 401 || r.status === 403) { receiptReadDenied(); return null; }
          if (!r.ok) return null;
          receiptAccessConfirmed(gen);
          return r.json();
        });
    }, dmItem, cfg.historyMore);
    function poll() {
      if (document.hidden) return;
      var gen = receiptDenialGen;
      fetch(base + '/messages?after=' + latest + '&limit=100', { credentials: 'same-origin' })
        .then(function (r) {
          if (r.status === 401 || r.status === 403) { receiptReadDenied(); return null; }
          if (!r.ok) return null;
          receiptAccessConfirmed(gen);
          return r.json();
        })
        .then(function (d) {
          // Covered, or uncovered, since the page was made (server/chat/dm-cover.js: a stream started or ended): the
          // page is made again, covered or open, without anyone reloading it.
          if (d && !!d.covered !== !!cfg.covered) { location.reload(); return; }
          if (!d || !d.messages || !d.messages.length) return;
          d.messages.forEach(function (m) { latest = Math.max(latest, Number(m.id) || 0); append(dmItem(m), m.id); });
          scheduleReceipts();
        }).catch(function () {});
    }
    setInterval(poll, 4000);
    document.addEventListener('visibilitychange', poll);
    scheduleReceipts();
    // The header's dot and state line refresh every 60 s while the tab is visible (Network's read is cached 30 s).
    if (cfg.other) {
      var refreshPresence = function () {
        if (document.hidden) return;
        fetch(base, { credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) {
            var others = d && d.conversation && Array.isArray(d.conversation.participants) ? d.conversation.participants.filter(function (p) { return p.id !== cfg.me; }) : [];
            var p = others.length === 1 ? others[0] : null;
            if (!p) return;
            var name = p.display_name || p.username || '?';
            paintPresence(document.getElementById('oc-dm-avatar'), name, p.presence);
            var status = document.getElementById('oc-dm-status');
            // Offline falls back to @username, unless that is just the name again (12-12).
            var same = String(p.display_name || '').trim().toLowerCase() === String(p.username || '').trim().toLowerCase();
            setPresenceLine(status, p.presence, same ? '' : p.username);
          }).catch(function () {});
      };
      setInterval(refreshPresence, 60000);
      document.addEventListener('visibilitychange', function () { if (!document.hidden) refreshPresence(); });
    }
    if (form && input) {
      form.addEventListener('submit', function (e) {
        var text = input.value.trim();
        // The files the composer put in Media (their att_ ids on the form): a file alone is a message.
        var ids = Array.prototype.map.call(form.querySelectorAll('input[type="hidden"][name="' + (form.getAttribute('data-ovc-ids') || 'attachments') + '"]'), function (h) { return h.value; }).filter(Boolean);
        if (!text && !ids.length) { e.preventDefault(); return; }
        e.preventDefault();
        var btn = form.querySelector('[data-ovt-send]') || form.querySelector('.oc-send') || form.querySelector('button'); if (btn) btn.disabled = true;
        fetch(base + '/messages', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message: text, attachments: ids }) })
          .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
          .then(function (x) {
            if (!x.ok) { showError((x.d && x.d.error) || 'Could not send'); return; }
            if (x.d && x.d.message) { latest = Math.max(latest, Number(x.d.message.id) || 0); append(dmItem(x.d.message), x.d.message.id); }
            input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
            var c = form.__ovcComposer; if (c && typeof c.clearFiles === 'function') c.clearFiles();
            Array.prototype.forEach.call(form.querySelectorAll('input[type="hidden"][name="' + (form.getAttribute('data-ovc-ids') || 'attachments') + '"]'), function (h) { h.remove(); });
          })
          .catch(function () { form.submit(); })
          .then(function () { if (btn) btn.disabled = false; });
      });
    }
  }

  // ── A room ──
  // The files a message carries (Media's composer attachments): a video plays in the network's player (Media's
  // web copy, its poster, its size), a video whose copy is still being made shows its first frame and a link to
  // the file, a picture shows, a sound gets a bar, a file is a link. Only https on openvibe.media is ever shown.
  function mediaUrl(v) {
    try {
      var u = new URL(String(v || ''));
      if (u.protocol !== 'https:' || u.port || u.username || u.password) return null;
      if (u.hostname.toLowerCase() !== 'openvibe.media') return null;
      if (u.pathname.indexOf('/a/') !== 0) return null;
      return u.href;
    } catch (e) { return null; }
  }
  function mediaAttachments(list) {
    var items = Array.isArray(list) ? list : [];
    if (!items.length) return null;
    var box = el('div', 'oc-attach');
    items.forEach(function (a) {
      var url = mediaUrl(a && a.url);
      if (!url) return;
      var poster = mediaUrl(a.poster);
      var type = String(a.media_type || '');
      var kind = a.kind || (type.indexOf('video/') === 0 ? 'video' : type.indexOf('image/') === 0 ? 'image' : type.indexOf('audio/') === 0 ? 'audio' : 'file');
      var title = a.name || (kind === 'video' ? 'Video' : kind === 'image' ? 'Picture' : kind === 'audio' ? 'Sound' : 'Attached file');
      if (kind === 'video') {
        var pb = a.playback && a.playback.ready ? mediaUrl(a.playback.url) : null;
        if (!pb) {
          var prep = el('a', 'oc-attach-item oc-attach-video is-preparing');
          prep.href = url; prep.target = '_blank'; prep.rel = 'noopener noreferrer';
          if (poster) { var first = document.createElement('img'); first.src = poster; first.alt = ''; first.loading = 'lazy'; prep.appendChild(first); }
          prep.appendChild(el('span', null, 'Getting the video ready to play here. Open the file'));
          box.appendChild(prep);
          return;
        }
        var fig = el('figure', 'oc-attach-item oc-attach-video');
        var video = document.createElement('video');
        video.setAttribute('data-ov-player', ''); video.controls = true; video.preload = 'none'; video.playsInline = true;
        video.src = pb; if (poster) video.poster = poster;
        var w = Number(a.width) || 0, h = Number(a.height) || 0;
        if (w > 0 && h > 0 && w <= 10000 && h <= 10000) { video.width = Math.round(w); video.height = Math.round(h); }
        video.setAttribute('aria-label', title);
        fig.appendChild(video);
        var secs = Number(a.duration_s);
        if (isFinite(secs) && secs > 0) fig.appendChild(el('figcaption', null, title + ' · ' + Math.floor(secs / 60) + ':' + String(Math.round(secs % 60)).padStart(2, '0')));
        box.appendChild(fig);
        // The network's player wraps a video that arrives later (Shared's player.js).
        if (window.OpenVibePlayer && window.OpenVibePlayer.enhance) { try { window.OpenVibePlayer.enhance(video); } catch (e) { /* the browser's own controls stay */ } }
        return;
      }
      if (kind === 'image') {
        var link = el('a', 'oc-attach-item oc-attach-image'); link.href = url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        var img = document.createElement('img'); img.src = poster || url; img.alt = title; img.loading = 'lazy'; img.width = 160;
        link.appendChild(img); box.appendChild(link); return;
      }
      if (kind === 'audio') {
        var afig = el('figure', 'oc-attach-item oc-attach-audio');
        var audio = document.createElement('audio'); audio.controls = true; audio.preload = 'none'; audio.src = url; audio.setAttribute('aria-label', title);
        afig.appendChild(audio); afig.appendChild(el('figcaption', null, title)); box.appendChild(afig); return;
      }
      var flink = el('a', 'oc-attach-item oc-attach-file', title); flink.href = url; flink.target = '_blank'; flink.rel = 'noopener noreferrer';
      box.appendChild(flink);
    });
    return box.childNodes.length ? box : null;
  }
  // The files the box picked: Media stored them and the form carries their ids (one hidden field per file).
  function pickedFiles(form) {
    var ids = [];
    if (!form) return ids;
    Array.prototype.forEach.call(form.querySelectorAll('input[name="attachments"]'), function (input) {
      var v = String(input.value || '').trim();
      if (/^att_[0-9A-HJKMNP-TV-Z]{26}$/.test(v) && ids.indexOf(v) < 0) ids.push(v);
    });
    return ids;
  }
  // The files the box picked, put back on the tray (they travel with the message).
  function clearPickedFiles(form) {
    var c = form && form.__ovcComposer;
    if (c && typeof c.clearFiles === 'function') { try { c.clearFiles(); } catch (e) { /* the tray stays */ } }
    Array.prototype.forEach.call((form || document).querySelectorAll('input[name="attachments"]'), function (input) { input.remove(); });
  }
  function roomItem(m) {
    var ai = m.ai_member_id != null;
    var li = el('li', 'oc-msg' + (ai ? ' oc-msg-ai' : '')); li.dataset.id = m.id || ''; li.dataset.user = m.user_id || '';
    li.appendChild(clock(m.created_at)); li.appendChild(document.createTextNode(' '));
    if (ai) {
      // An AI member of the room: its name and an AI badge, never a profile link.
      li.appendChild(el('span', 'oc-name oc-ai-name', m.display_name || 'AI'));
      li.appendChild(document.createTextNode(' '));
      var ab = el('span', 'oc-badge oc-ai', 'AI'); ab.title = 'An AI member of this room'; li.appendChild(ab);
      clearThinking();
    } else {
      var who = personName(m, 'oc-name');
      if (/^#[0-9a-f]{3,8}$/i.test(m.profile_color || '')) who.style.setProperty('--nc', m.profile_color);
      li.appendChild(who);
      var b = badge(m.user_role); if (b) li.appendChild(b);
      addAiMark(li, m);
    }
    li.appendChild(document.createTextNode(' '));
    // An AI member writes Markdown: rendered by VibeMarkdown, which escapes every character first (as the server does).
    var t;
    if (ai && window.VibeMarkdown) { t = el('div', 'oc-text vb-md'); t.innerHTML = window.VibeMarkdown.render(m.message); }
    else { t = el('span', 'oc-text'); textWithRoomEmoji(t, m.message, m.mentions); }
    li.appendChild(t);
    if (m.edited_at && window.OVMessages) window.OVMessages.edited(t, m.edited_at);
    if (cfg.moderate && m.edited_at) { var versions = el('button', 'ovk-btn ovk-btn--quiet oc-edits', 'Earlier versions'); versions.type = 'button'; li.appendChild(versions); }
    if (!ai && cfg.pics) { var pw = pictureThumbs(m.message); if (pw) li.appendChild(pw); }
    // The files the message carries: a video plays, a picture shows, a sound gets a bar, a file is a link.
    var files = mediaAttachments(m.media_attachments); if (files) li.appendChild(files);
    // Cards that were taken back are not sent with the message: the line says so instead.
    if (m.embeds_hidden) li.appendChild(hiddenNote(li, Number(m.id) || 0));
    else addCard(li, m);
    var mine = !ai && Number(m.user_id) === Number(cfg.me);
    if (cfg.moderate || mine) {
      var f = el('form', 'oc-del'); f.method = 'post'; f.action = '/r/' + encodeURIComponent(cfg.room) + '/delete/' + m.id;
      var x = el('button'); x.type = 'submit'; x.title = 'Delete this message'; x.setAttribute('aria-label', 'Delete this message'); x.innerHTML = TRASH;
      f.appendChild(x); li.appendChild(f);
    }
    offerActions(li, { id: m.id, user_id: m.user_id, message: m.message, edited_at: m.edited_at }, mine);
    if(m.reply_to && m.reply_to.ref) typedQuote(li,m.reply_to);
    else if(m.reply_to_id) li.dataset.replyTo=m.reply_to_id;
    applyKnownDecorRow(li);
    return li;
  }
  // OpenVibe.Pics pictures a message links (server/rooms/pictures.js): thumbnails linked to the picture's page.
  function pictureThumbs(text) {
    var base = String(cfg.pics).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    var re = new RegExp(base + '/i/([2-9a-km-zA-HJ-NP-Z]{8})\\.(jpg|png|gif|webp|avif)(?![\\w/.-])', 'g');
    var seen = {}, wrap = null, m, n = 0;
    while ((m = re.exec(String(text || ''))) && n < 4) {
      if (seen[m[1]]) continue;
      seen[m[1]] = true; n++;
      if (!wrap) wrap = el('span', 'oc-pics');
      var a = el('a', 'oc-pic'); a.href = cfg.pics + '/i/' + m[1]; a.target = '_blank'; a.rel = 'noopener';
      var img = document.createElement('img'); img.src = cfg.pics + '/i/' + m[1] + '/thumb.webp'; img.alt = 'A picture on OpenVibe.Pics'; img.loading = 'lazy'; img.decoding = 'async';
      a.appendChild(img); wrap.appendChild(a);
    }
    return wrap;
  }
  // The "Add a picture" form sends the file to the API; the message then arrives over the socket like any other.
  function startPictureForm() {
    var f = document.querySelector ? document.querySelector('.oc-pic-form') : null;
    if (!f || !window.fetch) return;
    f.addEventListener('submit', function (e) {
      var file = f.picture && f.picture.files && f.picture.files[0];
      if (!file) return;
      e.preventDefault();
      var btn = f.querySelector('button'); if (btn) { btn.disabled = true; btn.textContent = 'Sending\u2026'; }
      fetch('/api/chat/rooms/' + encodeURIComponent(f.getAttribute('data-room')) + '/pictures', {
        method: 'POST', credentials: 'same-origin', body: file,
        headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-Caption': encodeURIComponent((f.caption && f.caption.value) || '') },
      }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }, function () { return { ok: r.ok, d: null }; }); })
        .then(function (x) {
          if (!x.ok) { showError((x.d && x.d.error) || 'The picture did not go. Try again.'); return; }
          f.reset(); var det = f.closest ? f.closest('details') : null; if (det) det.open = false;
        })
        .catch(function () { f.submit(); })
        .then(function () { if (btn) { btn.disabled = false; btn.textContent = 'Send picture'; } });
    });
  }
  // "Pantry is writing…" while a room's AI member answers (room_ai_typing), until its message arrives or 40 s pass.
  var thinking = null, thinkingTimer = null;
  function clearThinking() { if (thinking) { thinking.remove(); thinking = null; } if (thinkingTimer) { clearTimeout(thinkingTimer); thinkingTimer = null; } }
  function showThinking(name) {
    clearThinking();
    thinking = el('li', 'oc-msg oc-msg-ai oc-thinking', (name || 'The AI member') + ' is writing\u2026');
    thinking.setAttribute('aria-live', 'polite');
    feed.appendChild(thinking);
    thinkingTimer = setTimeout(clearThinking, 40000);
  }
  function startRoom() {
    var live = document.getElementById('oc-live');
    var ws = null, delay = 1000, opened = false, retired = false, reconnectTimer = null;
    var api = '/api/chat/rooms/' + encodeURIComponent(cfg.room);
    // A workspace room's queue (server/web/workspace-pages.js): its panel reloads when the socket says it changed.
    // (11-28: this lived in startGlobal, which never calls it, so a room's room_task message threw "refreshQueue is not
    // defined" and the queue never reloaded.)
    var queueBox = document.getElementById('oc-queue'), queueTimer = null;
    function refreshQueue() {
      if (retired || !queueBox || queueTimer) return;
      queueTimer = setTimeout(function () {
        queueTimer = null;
        if (queueBox.querySelector('form :focus, details[open] input:not(:placeholder-shown), details[open] textarea:not(:placeholder-shown)')) return;
        fetch(queueBox.getAttribute('data-queue'), { credentials: 'same-origin', cache: 'no-store' })
          .then(function (r) { return r.ok ? r.text() : null; })
          .then(function (html) { if (!retired && html) queueBox.innerHTML = html; })
          .catch(function () {});
      }, 400);
    }
    function renderHistoryRoom(m) {
      var li = roomItem(m);
      applyKnownDecorRow(li);
      return li;
    }
    window.OvChatHistory.attach(feed, document.getElementById('oc-history-state'), function (before) {
      if (retired) return Promise.resolve(null);
      return fetch(api + '/messages?before=' + encodeURIComponent(before) + '&limit=50', { credentials: 'same-origin' })
        .then(function (r) { return !retired && r.ok ? r.json() : null; });
    }, renderHistoryRoom, cfg.historyMore);
    // The messages deleted while this page is open: a catch-up or a recovery that raced the deletion never shows one again.
    var gone = {};
    // behind: where the next catch-up reads the room from when a send's answer was lost (an unknown answer, a closed
    // socket) or a read for it failed. That send's id is above its cursor, though `latest` may already be past it: a
    // newer message reached the page first. Reading only after `latest` would never show it, and the person, told to
    // check the room first, would not find it and send it again. A failed read is tried again, never taken as "none".
    var behind = null, behindTimer = null, behindDelay = 2000;
    function markBehind(from) {
      from = Number(from);
      if (!(from >= 0)) from = latest;
      behind = behind == null ? from : Math.min(behind, from);
    }
    function lookBack(from) {
      if (retired) return;
      markBehind(from);
      if (behindTimer) return;
      behindTimer = setTimeout(function () { behindTimer = null; catchUpRoom(); }, behindDelay);
      behindDelay = Math.min(behindDelay * 2, 30000);
    }
    // A room message read back from the server, in id order, never one this page was told is deleted, never twice.
    function placeRoomMessage(m) {
      if (retired) return;
      var id = Number(m && m.id) || 0;
      if (!(id > 0) || m.is_deleted || gone[id] || feed.querySelector('[data-id="' + id + '"]')) return;
      var li = roomItem(m); if (!li) return;
      var later = [].filter.call(feed.querySelectorAll('[data-id]'), function (x) { return Number(x.getAttribute('data-id')) > id; })[0];
      if (later) later.insertAdjacentElement('beforebegin', li); else append(li, id);
      latest = Math.max(latest, id);
    }
    function catchUpRoom() {
      if (retired) return;
      var from = behind == null ? latest : Math.min(behind, latest);
      behind = null;
      return fetch(api + '/messages?after=' + from + '&limit=100', { credentials: 'same-origin' })
        .then(function (r) { if (r.status >= 500 || r.status === 429) throw new Error('the room could not be read: ' + r.status); return r.ok ? r.json() : null; })
        .then(function (d) {
          if (retired) return;
          var list = (d && d.messages) || [];
          behindDelay = 2000;
          list.forEach(placeRoomMessage);
          // A full page: there is more after it (the server reads at most 100 at a time), read on from its last id.
          if (list.length >= 100) { markBehind(Number(list[list.length - 1].id) || latest); catchUpRoom(); }
        }, function () { lookBack(from); })
        .catch(function () {});
    }
    // One stored message by its id (a send the room took, though its broadcast never came). Not the cursor: a newer
    // message may already have moved `latest` past it. The read skips a deleted message, and it lands in id order.
    function recoverRoomMessage(id) {
      if (retired || !(id > 0) || gone[id] || feed.querySelector('[data-id="' + id + '"]')) return;
      fetch(api + '/messages?after=' + (id - 1) + '&limit=1', { credentials: 'same-origin' })
        .then(function (r) { if (r.status >= 500 || r.status === 429) throw new Error('the message could not be read: ' + r.status); return r.ok ? r.json() : null; })
        .then(function (d) {
          var m = d && d.messages && d.messages[0];
          if (m && Number(m.id) === id) placeRoomMessage(m);
        }, function () { lookBack(id - 1); })
        .catch(function () {});
    }
    function connect() {
      if (retired) return;
      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
      answered = null;
      ws.onopen = function () { if (retired) return; delay = 1000; ws.send(JSON.stringify({ type: 'join_room', room: cfg.room, token: sessionToken() })); if (opened) catchUpRoom(); opened = true; };
      ws.onmessage = function (ev) {
        if (retired) return;
        var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.type === 'room_joined') {
          if (live) live.hidden = false;
          // Only a join the server confirms as counted opens the page's markers; anything else leaves them waiting.
          if (m.counted === true) startViewOpens(); else if (m.counted === false) stopViewOpens();
          // A server that does not answer sends by their ref (the previous release, during a deploy or after a
          // rollback) would never settle one: they are not kept for it, or each stored one would be listed as not confirmed.
          answered = !!m.answers_by_ref;
          if (!answered) pending = {};
        }
        else if (m.type === 'room_message' && m.room === cfg.room && m.message) {
          latest = Math.max(latest, Number(m.message.id) || 0);
          append(roomItem(m.message), m.message.id);
          if (!document.hidden && cfg.me) fetch(api + '/read', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ last_id: latest }) }).catch(function () {});
        } else if (m.type === 'room_task' && m.room === cfg.room) {
          refreshQueue();
        } else if (m.type === 'room_ai_typing' && m.room === cfg.room) {
          showThinking(m.name);
        } else if (m.type === 'room_message_embeds' && m.room === cfg.room) {
          updateEmbeds(m.id, m.embeds, !!m.hidden);
        } else if (m.type === 'room_message_edited' && m.room === cfg.room && m.message) {
          applyEdit(m.message.id, m.message);
        } else if (m.type === 'room_message_deleted' && m.room === cfg.room) {
          gone[Number(m.id)] = true;
          removeIds([m.id]);
        } else if (m.type === 'decor-updated') {
          applyDecorUpdate(m);
        } else if (m.type === 'room_sent') {
          settle(m.ref, null);
          // Stored, though the room's broadcast may not have come (a read failed after it was stored): fetch it by id.
          recoverRoomMessage(Number(m.id));
        } else if (m.type === 'room_error' && m.message) {
          // The room is gone or private to this reader (joining again after it changed): its opens stop as on room_left.
          if (m.code === 'rooms.not_found') stopViewOpens();
          settle(m.ref, m);
          showError(m.message);
        } else if (m.type === 'room_left') {
          stopViewOpens();
          showError('You can no longer read this room.'); setTimeout(function () { if (!retired) location.href = cfg.back || '/rooms'; }, 1500);
        } else if (m.type === 'room_access' && m.room === cfg.room && m.can) {
          if (m.counted === false) stopViewOpens();
          // Your role changed (a moderator made you a member, a speaker, a viewer…): the page shows what you may do now.
          if (!!m.can.post !== !!cfg.post || !!m.can.moderate !== !!cfg.moderate || (m.role || null) !== (cfg.role || null)) {
            cfg.moderate = !!m.can.moderate; cfg.post = !!m.can.post;
            showError('Your role in this room changed.'); setTimeout(function () { if (!retired) location.reload(); }, 1200);
          }
        } else if (m.type === 'auth_revoked') {
          showError('You were signed out. Sign in again to keep chatting.');
        }
      };
      ws.onclose = function () {
        if (retired) return;
        if (live) live.hidden = true;
        pauseViewOpens();
        // A send this socket carried and never heard back about may or may not be stored: it is listed as not
        // confirmed, never left waiting unseen (the answer would come on this socket, which is gone). The catch-up
        // when the socket opens again reads from its cursor, so a stored one shows even behind a newer message.
        Object.keys(pending).forEach(function (ref) { var send = pending[ref]; delete pending[ref]; markBehind(send.after); if (input) hold(send, false); });
        reconnectTimer = setTimeout(connect, delay); delay = Math.min(delay * 2, 30000);
      };
    }
    connect();
    // CHAT-UX-01 (12-21): each send is kept (its words and its files) until the room answers it by its ref.
    // Accepted (room_sent): forgotten. Refused (a room rule said no, nothing stored): the words go back in the box only
    // when the box is empty and the send had no files; otherwise the send waits in the "Not sent" list above the box,
    // apart from what is being typed, so two refusals, a late one, or the same words twice never merge into one
    // message. Unknown (it may be stored): never back in the box, listed as not confirmed. Nothing is sent again
    // unless the person presses Send again.
    // answered: whether this socket's server answers each send by its ref (room_joined.answers_by_ref); null until it joins.
    var pending = {}, held = null, answered = null;
    function newRef() { return 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }
    function boxEmpty() { return !input.value.trim() && !pickedFiles(form).length; }
    function sendRoom(send) {
      var ref = newRef();
      // Its id will be above every id the page has now: a lost answer is looked for from here (lookBack).
      send.after = latest;
      if (answered !== false) pending[ref] = send;
      ws.send(JSON.stringify(Object.assign({ type: 'room_message', message: send.text, attachments: send.files, ref: ref }, replyFields(send.reply))));
      recordChatView();
    }
    function settle(ref, err) {
      var send = ref && Object.prototype.hasOwnProperty.call(pending, ref) ? pending[ref] : null;
      if (ref) delete pending[ref];
      if (!send || !err || !input) return;
      var refused = err.outcome === 'refused';
      if (!refused) { markBehind(send.after); catchUpRoom(); }
      if (refused && send.text && !send.files.length && boxEmpty() && !replying) {
        input.value = send.text;
        if(send.reply)paintReply(send.reply);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.focus();
        return;
      }
      hold(send, refused);
    }
    function hold(send, refused) {
      if (!held) {
        held = el('ul', 'oc-held'); held.setAttribute('aria-label', 'Messages not sent');
        (form || feed).insertAdjacentElement('beforebegin', held);
      }
      var li = el('li', 'oc-held-item' + (refused ? '' : ' oc-held-unknown'));
      li.appendChild(el('span', 'oc-held-state', refused ? 'Not sent' : 'Not confirmed: check the room first'));
      if (send.text) li.appendChild(el('span', 'oc-held-text', send.text));
      if (send.files.length) li.appendChild(el('span', 'oc-held-files', send.files.length === 1 ? '1 file' : send.files.length + ' files'));
      function drop() { li.remove(); if (held && !held.children.length) { held.remove(); held = null; } }
      function button(label, run) { var x = el('button', 'ovk-btn ovk-btn--quiet', label); x.type = 'button'; x.addEventListener('click', run); li.appendChild(x); }
      button('Send again', function () {
        if (!ws || ws.readyState !== 1) { showError('Not connected yet. Try again in a moment.'); return; }
        drop(); sendRoom(send);
      });
      if (send.text && !send.files.length) button('Edit', function () {
        if (!boxEmpty()) { showError('Send or clear what is in the box first.'); return; }
        drop();
        input.value = send.text; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
      });
      button('Discard', drop);
      held.appendChild(li);
    }
    if (form && input) {
      form.addEventListener('submit', function (e) {
        var text = input.value.trim();
        // The files the box picked travel with the message (the room's server checks them with Media).
        var files = pickedFiles(form);
        if (!text && !files.length) { e.preventDefault(); return; }
        if (!ws || ws.readyState !== 1) return;
        e.preventDefault();
        sendRoom({ text: text, files: files, reply: replying });
        stopReply();
        input.value = ''; input.dispatchEvent(new Event('input', { bubbles: true })); input.focus();
        clearPickedFiles(form);
      });
    }
    // A strip call stays in the outer document. Only its text room retires when the new room is ready.
    // Never throw away a draft, picked file, edit, or a send awaiting its receipt just to change channels.
    if (cfg.serverText || cfg.textPane) {
      function canLeaveText() {
        var c = form && form.__ovcComposer;
        return !retired && (!input || !input.value.trim()) && !replying && !Object.keys(pending).length && !held
          && !pickedFiles(form).length && !(c && typeof c.files === 'function' && c.files().length)
          && !(form && (form.__plainEdit || form.classList.contains('is-busy') || form.classList.contains('is-running')))
          && !document.querySelector('dialog[open]') && !Array.prototype.some.call(document.querySelectorAll('.oc-pic-form input[type=file]'), function (f) { return f.files && f.files.length; });
      }
      window.OVChatTextRoom = {
        canLeave: canLeaveText,
        retire: function () {
          if (!canLeaveText()) return false;
          retired = true;
          clearTimeout(reconnectTimer); clearTimeout(behindTimer); clearTimeout(queueTimer); clearThinking();
          pauseViewOpens();
          if (ws) { ws.onopen = ws.onmessage = ws.onclose = null; try { ws.close(); } catch (_) {} }
          if (live) live.hidden = true;
          return true;
        }
      };
    }
    if (feed) feed.addEventListener('submit', function (e) {
      var f = e.target; if (!f.classList || !f.classList.contains('oc-del')) return;
      e.preventDefault();
      var li = f.closest('.oc-msg');
      fetch(api + '/messages/' + encodeURIComponent(li.dataset.id), { method: 'DELETE', credentials: 'same-origin' })
        .then(function (r) { if (r.ok) li.remove(); else return r.json().then(function (d) { showError((d && d.error) || 'Could not delete'); }); })
        .catch(function () { f.submit(); });
    });
  }

  // ── The inbox: conversations and unread counts, refreshed while the page is open ──
  // When a message was, at a glance (server/web/ui.js when()): 14:05 today, Yesterday, a weekday this week, Oct 20, or the date.
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  function whenText(d) {
    var now = new Date(), DAY = 86400000;
    var startToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()), t = d.getTime();
    if (t >= startToday) return d.toISOString().slice(11, 16);
    if (t >= startToday - DAY) return 'Yesterday';
    if (t >= startToday - 6 * DAY) return WEEKDAYS[d.getUTCDay()];
    if (d.getUTCFullYear() === now.getUTCFullYear()) return MONTHS[d.getUTCMonth()] + ' ' + d.getUTCDate();
    return d.toISOString().slice(0, 10);
  }
  // A person's initials in a round mark, its colour from the name (server/web/ui.js initials()).
  function initialsMark(name, personPresence) {
    var words = String(name || '?').replace(/[^\p{L}\p{N} ]/gu, ' ').trim().split(/\s+/).filter(Boolean);
    var letters = (words.length > 1 ? words[0][0] + words[1][0] : (words[0] || '?').slice(0, 2)).toUpperCase();
    var h = 0;
    for (var ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) % 360;
    var m = el('span', 'oc-av', letters); m.style.setProperty('--av', String(h)); paintPresence(m, name, personPresence);
    return m;
  }
  function convItem(c, me) {
    var unread = Number(c.unread_count) || 0;
    var li = el('li', 'oc-row' + (unread ? ' oc-unread' : '') + (c.covered ? ' oc-row-covered' : ''));
    if (c.covered) li.setAttribute('data-conv', String(Number(c.id)));
    var a = el('a'); a.href = '/messages/' + encodeURIComponent(c.id);
    var others = (c.participants || []).filter(function (p) { return p.id !== me; });
    var title = c.name || others.map(function (p) { return p.display_name || p.username; }).join(', ') || 'Just you';
    var person = others.length === 1 ? others[0] : null;
    a.appendChild(initialsMark(title, person && person.presence));
    var main = el('span', 'oc-row-main'), top = el('span', 'oc-row-top'), sub = el('span', 'oc-row-sub');
    if (c.covered && c.last_message_at) { var bar = el('span', 'oc-cover-bar'); bar.setAttribute('aria-hidden', 'true'); sub.appendChild(bar); }
    sub.appendChild(el('span', 'oc-cover-says', c.covered ? (!c.last_message_at ? 'No messages yet' : unread ? 'New message' : '') : c.last_message ? String(c.last_message).slice(0, 120) : 'No messages yet'));
    top.appendChild(el('strong', null, title));
    if (c.last_message_at) {
      var d = new Date(String(c.last_message_at).indexOf('T') < 0 ? String(c.last_message_at).replace(' ', 'T') + 'Z' : c.last_message_at);
      if (!isNaN(d)) { var t = el('time', null, whenText(d)); t.dateTime = d.toISOString(); top.appendChild(t); }
    }
    if (unread) { var dot = el('span', 'oc-dot', unread > 9 ? '9+' : String(unread)); dot.setAttribute('aria-label', unread + ' new'); sub.appendChild(dot); }
    main.appendChild(top); main.appendChild(sub); a.appendChild(main); li.appendChild(a);
    return li;
  }
  // A forum channel's page (server/web/server-pages.js) has no room feed but carries the room's and the server's view
  // markers: a socket that only follows the room's access stops them when the room or its server is made private,
  // or when this reader may no longer read it (review of #942, point 2).
  function watchRoomViews() {
    var delay = 1000, done = false;
    function connect() {
      if (done || typeof WebSocket !== 'function') return;
      var ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
      ws.onopen = function () { delay = 1000; ws.send(JSON.stringify({ type: 'join_room', room: cfg.watch, token: sessionToken() })); };
      ws.onmessage = function (ev) {
        var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        if (m.type === 'room_joined' && m.room === cfg.watch && m.counted === true) { startViewOpens(); return; }
        var stop = ((m.type === 'room_joined' || m.type === 'room_access') && m.room === cfg.watch && m.counted === false)
          || m.type === 'room_left' || (m.type === 'room_error' && m.code === 'rooms.not_found');
        if (!stop) return;
        done = true; stopViewOpens();
        try { ws.close(); } catch (e) { /* closing */ }
      };
      ws.onclose = function () { pauseViewOpens(); if (!done) { setTimeout(connect, delay); delay = Math.min(delay * 2, 30000); } };
    }
    connect();
  }
  function startInbox() {
    var list = document.getElementById('oc-convs');
    var status = document.getElementById('oc-inbox-status');
    var me = Number(cfg.me) || null;
    function poll() {
      if (document.hidden || !list || peeking) return;
      fetch('/api/dm/conversations', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (!d || !Array.isArray(d.conversations)) return;
          var unread = 0;
          list.textContent = '';
          d.conversations.forEach(function (c) { unread += Number(c.unread_count) || 0; list.appendChild(convItem(c, me)); });
          if (!d.conversations.length) {
            var none = el('li', 'oc-row-empty');
            none.appendChild(el('span', 'oc-muted', 'No conversations yet. '));
            var start = el('button', 'oc-button', 'New message'); start.type = 'button'; start.setAttribute('data-oc-open-new', '');
            none.appendChild(start);
            list.appendChild(none);
          }
          if (status) status.textContent = unread ? unread + ' unread' : 'All caught up';
        }).catch(function () {});
    }
    setInterval(poll, 15000);
    document.addEventListener('visibilitychange', poll);
  }
  // The eye at the head of a covered list of direct messages (server/web/shell.js sideHome; server/chat/dm-cover.js): a
  // press asks for the last lines and shows them in every covered row on the page for 15 seconds while a ring runs
  // down (chat.css .oc-eye-ring), then they fold back into their bars by themselves; a second press folds them at
  // once. The lines are in the page only while they show, and the inbox's poll waits meanwhile.
  var peeking = false;
  function startEye() {
    var eye = document.getElementById('oc-eye'), timer = 0, asked = 0;
    if (!eye) return;
    function fold() {
      clearTimeout(timer); timer = 0; asked++; peeking = false;
      eye.setAttribute('aria-pressed', 'false'); eye.setAttribute('aria-label', 'Show the last lines for 15 seconds');
      Array.prototype.forEach.call(document.querySelectorAll('.oc-peek-line'), function (line) { line.closest('li').classList.remove('oc-peek'); line.remove(); });
    }
    eye.addEventListener('click', function () {
      if (eye.getAttribute('aria-pressed') === 'true') { fold(); return; }
      var mine = ++asked;
      peeking = true;
      fetch('/api/dm/conversations?peek=1', { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (d) {
          if (mine !== asked) return;
          if (!d || !Array.isArray(d.conversations)) { peeking = false; return; }
          d.conversations.forEach(function (c) {
            if (!c.last_message) return;
            Array.prototype.forEach.call(document.querySelectorAll('li[data-conv="' + Number(c.id) + '"]'), function (li) {
              var sub = li.querySelector('.oc-row-sub');
              if (!sub) return;
              sub.insertBefore(el('span', 'oc-peek-line', String(c.last_message).slice(0, 120)), sub.firstChild);
              li.classList.add('oc-peek');
            });
          });
          eye.setAttribute('aria-pressed', 'true'); eye.setAttribute('aria-label', 'Cover the last lines');
          timer = setTimeout(fold, 15000);
        }).catch(function () { if (mine === asked) peeking = false; });
    });
  }

  // Enter sends: composer.js's enterSends, the one rule for every Chat box (the stream's chat too).
  // A server's channel list folds away on a phone: the channel's own header says where you are.
  var chans = document.querySelector ? document.querySelector('.oc-srv-channels') : null;
  if (chans && window.matchMedia && window.matchMedia('(max-width: 760px)').matches) chans.open = false;
  // A tap on a message (not on its links or buttons) shows its delete button on a touch screen; another hides it.
  if (feed) feed.addEventListener('click', function (e) {
    if (!e.target.closest || e.target.closest('a, button, input, summary, .oc-spoiler')) return;
    var li = e.target.closest('.oc-msg');
    if (!li || !li.querySelector('.oc-del')) return;
    var on = !li.classList.contains('oc-sel');
    Array.prototype.forEach.call(feed.querySelectorAll('.oc-sel'), function (x) { x.classList.remove('oc-sel'); });
    if (on) li.classList.add('oc-sel');
  });
  // Copy buttons (a task's result): shown only where the clipboard works.
  if (navigator.clipboard && document.querySelectorAll) {
    Array.prototype.forEach.call(document.querySelectorAll('[data-oc-copy]'), function (b) {
      var target = document.querySelector(b.getAttribute('data-oc-copy'));
      if (!target) return;
      b.hidden = false;
      b.addEventListener('click', function () {
        navigator.clipboard.writeText(target.innerText || target.textContent || '').then(function () {
          b.classList.add('is-done'); b.setAttribute('aria-label', 'Copied'); b.title = 'Copied';
          setTimeout(function () { b.classList.remove('is-done'); b.setAttribute('aria-label', 'Copy the result'); b.title = 'Copy'; }, 1800);
        }, function () {});
      });
    });
  }
  // Server-rendered cards whose picture failed before this deferred script ran: fix them at once, as the listener would.
  if (document.querySelectorAll) {
    Array.prototype.forEach.call(document.querySelectorAll('.oc-ev-pic img'), function (img) {
      if (img.complete && img.naturalWidth === 0) evCardNoPic(img);
    });
  }
  // A name in Global opens a card about the person (12-16, Maticus: "the click on name is still cut off and very
  // limited"). Global took over from Live's global chat, where a name opened a card; here it only followed its link,
  // and inside Live's /chat frame that loaded a whole Live page into the chat. The card is fixed to the window, so no
  // scroll box clips it: under the name (above it when there is no room below) on a wide screen, a sheet from the
  // bottom on a phone. A click with a modifier key, or the middle button, still opens the profile.
  if (feed && ['global', 'room', 'dm'].includes(cfg.view)) (function () {
    var card = null, from = null;
    function close() {
      if (!card) return;
      card.remove(); card = null;
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onOutside, true);
      window.removeEventListener('resize', close);
      feed.removeEventListener('scroll', close);
      if (from && from.focus) { try { from.focus({ preventScroll: true }); } catch (e) { /* gone */ } }
      from = null;
    }
    function onKey(e) { if (e.key === 'Escape') { e.preventDefault(); close(); } }
    function onOutside(e) { if (card && !card.contains(e.target) && !(from && from.contains(e.target))) close(); }
    // Where a line was said: its stream's chip, or on Global its room card's "in Ann’s room". The card names its room
    // once, on its first shown line (12-27), and every line in the card was said there, so a later line asks its card.
    function placeOf(li) {
      if (!li) return null;
      var chip = li.querySelector('.oc-where');
      if (chip) return chip;
      var room = li.closest('.oc-global-room');
      return room && room.querySelector('.oc-global-room-link');
    }
    function placeText(where) {
      if (!where) return '';
      if (!where.classList.contains('oc-where')) return where.textContent.trim();
      var name = (where.querySelector('.oc-where-n') || where).textContent.trim();
      return name ? 'in ' + name : '';
    }
    function act(tag, cls, text) { var b = el(tag, 'oc-pcard-act ' + cls); b.appendChild(el('span', null, text)); return b; }
    function place(a) {
      if (window.matchMedia && window.matchMedia('(max-width: 640px)').matches) { card.classList.add('is-sheet'); return; }
      var r = a.getBoundingClientRect(), w = card.offsetWidth, h = card.offsetHeight, gap = 6, m = 8;
      var top = r.bottom + gap;
      if (top + h > window.innerHeight - m) top = Math.max(m, r.top - gap - h);
      var left = Math.min(Math.max(m, r.left), Math.max(m, window.innerWidth - w - m));
      card.style.top = Math.round(top) + 'px'; card.style.left = Math.round(left) + 'px';
    }
    // Older Shared installs keep the existing account card until the universal one ships. A relay's local card never changes.
    var sharedCard = window.OpenVibeUserCard;
    var universal = sharedCard && typeof sharedCard.show === 'function' && window.OVUser &&
      typeof window.OVUser.show === 'function' && typeof window.OVUser.register === 'function' ? window.OVUser : null;
    var target = null, opening = false, openTicket = 0, pendingAction = false;
    function dismissShared() {
      ++openTicket;
      target = null; opening = false;
      if (universal) sharedCard.close();
    }
    function member(person) {
      var subject = person && (person.subject_id || person.subject?.id || person.subject);
      return cfg.me && target && subject === target.subject && target.name.isConnected &&
        target.name.dataset.subject === target.subject && feed.contains(target.name) && Number(target.row?.dataset.user) !== Number(cfg.me) ? target : null;
    }
    function roomMember(person) { return cfg.view === 'room' && cfg.moderate ? member(person) : null; }
    function recent(person) {
      var t = roomMember(person);
      if (!t) return [];
      var cutoff = Date.now() - 5 * 60 * 1000;
      return Array.from(feed.querySelectorAll('.oc-msg[data-user][data-id]')).reverse().filter(function (row) {
        var id = Number(row.dataset.id);
        return Number.isSafeInteger(id) && id > 0 && row.querySelector('a.oc-name[data-subject]')?.dataset.subject === t.subject &&
          Date.parse(row.querySelector('time')?.dateTime || '') >= cutoff;
      }).slice(0, 10);
    }
    function applyAction(person, label, operation) {
      var t = roomMember(person);
      if (!t || pendingAction) return;
      // Browser prompts can be blocked inside an embedded site. Confirm inside this Chat document.
      var prompt = el('dialog', 'oc-edits-sheet oc-person-action');
      if (!prompt.showModal) return;
      pendingAction = true;
      prompt.setAttribute('aria-labelledby', 'oc-person-action-label');
      var labelEl = el('p', '', label); labelEl.id = 'oc-person-action-label';
      var choices = el('div', 'oc-sheet-head');
      var cancel = el('button', 'oc-sheet-close', 'Cancel'), confirm = el('button', 'oc-sheet-close', 'Confirm');
      cancel.type = confirm.type = 'button'; cancel.autofocus = true;
      choices.append(cancel, confirm); prompt.append(labelEl, choices);
      var accepted = false;
      prompt.addEventListener('close', function () {
        prompt.remove();
        if (!accepted) { pendingAction = false; if (t.name.isConnected) t.name.focus({ preventScroll: true }); }
      }, { once: true });
      cancel.addEventListener('click', function () { prompt.close(); });
      confirm.addEventListener('click', function () {
        if (!prompt.open || accepted) return;
        if (roomMember(person) !== t) { prompt.close(); return; }
        accepted = true; prompt.close();
        var api = '/api/chat/rooms/' + encodeURIComponent(cfg.room);
        var send = async function (path, method, data) {
          var res = await fetch(api + path, {
            method: method, credentials: 'same-origin', headers: data ? { 'Content-Type': 'application/json' } : undefined,
            body: data ? JSON.stringify(data) : undefined
          });
          if (!res.ok) {
            var err = await res.json().catch(function () { return {}; });
            throw new Error(err.error || 'Chat could not do that.');
          }
          return res.json();
        };
        Promise.resolve().then(function () { return operation(send); }).catch(function (err) {
          showError(err.message || 'Chat could not do that.');
        }).finally(function () { pendingAction = false; if (t.name.isConnected) t.name.focus({ preventScroll: true }); });
      });
      document.body.appendChild(prompt);
      prompt.showModal();
    }
    if (universal) {
      var canMention = function (person) { return !!(input && form && cfg.view !== 'dm' && member(person) && /^[A-Za-z0-9_]{3,24}$/.test(person.username)); };
      universal.register({ id: 'chat-mention', label: 'Mention', icon: 'at', when: canMention, onSelect: function (person) {
        if (!canMention(person)) return;
        var tag = '@' + person.username + ' ', v = input.value;
        input.value = v && !/\s$/.test(v) ? v + ' ' + tag : v + tag;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        requestAnimationFrame(function () { input.focus(); });
      } });
      var canTimeout = function (person) {
        var t = roomMember(person);
        return !!(cfg.commandServer && cfg.post && t && t.subject !== cfg.roomOwner);
      };
      universal.register({ id: 'chat-timeout', label: 'Timeout', icon: 'clock', when: canTimeout, onSelect: function (person) {
        if (!canTimeout(person)) return;
        var subject = target.subject;
        applyAction(person, 'Time out @' + person.username + ' in this server for 5 minutes?', function (send) {
          return send('/messages', 'POST', { message: '/timeout ' + subject + ' 300' });
        });
      } });
      var canBan = function (person) {
        var t = roomMember(person);
        return !!(cfg.roomBan && t && t.subject !== cfg.roomOwner);
      };
      universal.register({ id: 'chat-room-ban', label: 'Ban from this room', icon: 'slash', when: canBan, onSelect: function (person) {
        if (!canBan(person)) return;
        var subject = target.subject;
        applyAction(person, 'Ban @' + person.username + ' from this room?', function (send) {
          return send('/members', 'POST', { subject: subject, role: 'blocked' });
        });
      } });
      universal.register({ id: 'chat-room-delete-recent', label: 'Delete their recent messages', icon: 'trash', when: function (person) { return recent(person).length > 0; },
        onSelect: function (person) {
          var rows = recent(person);
          if (!rows.length) return;
          var ids = rows.map(function (row) { return Number(row.dataset.id); });
          applyAction(person, 'Delete ' + ids.length + ' shown message' + (ids.length === 1 ? '' : 's') + ' by @' + person.username + ' from the last five minutes in this room?', async function (send) {
            for (var id of ids) await send('/messages/' + id, 'DELETE');
          });
        }
      });
    }
    function openShared(a) {
      var subject = a.dataset.subject;
      if (!OV_SUBJECT.test(subject)) return;
      var same = target?.name === a && (opening || document.querySelector('[data-ov-window="ov-user-card"]:not(.is-out),#openvibe-usercard-overlay'));
      dismissShared();
      if (same) return;
      var row = a.closest('.oc-msg, .oc-bubble-row');
      var where = [placeText(placeOf(row)), a.getAttribute('data-writes-as')].filter(Boolean).join(' · ');
      var ticket = openTicket;
      target = { name: a, row: row, subject: subject }; opening = true;
      sharedCard.init({ apiBase: 'https://openvibe.network', token: cfg.me ? sessionToken() : null });
      // The bridge resolves a usr_… subject, then checks the modern card against it. If the window
      // cannot load, its legacy request still uses the same immutable subject, never a recycled handle.
      sharedCard.show(subject, a, { where: where }).catch(function () {
        if (ticket === openTicket) { target = null; open(a); }
      }).finally(function () { if (ticket === openTicket) opening = false; });
    }
    function open(a) {
      close();
      var handle = a.getAttribute('data-handle'), subject = a.getAttribute('data-subject'); if (!handle || !OV_SUBJECT.test(subject)) return;
      var li = a.closest('.oc-msg, .oc-bubble-row');
      // Shared's temporary name particles are visual only. Read a copy without them, not the live name's text.
      var plain = (a.querySelector('.oc-name-text') || a).cloneNode(true);
      Array.prototype.forEach.call(plain.querySelectorAll('.ov-px-p'), function (p) { p.remove(); });
      var shown = String(plain.textContent || '').trim() || handle;
      from = a;
      card = el('div', 'oc-pcard'); card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', shown);
      var nc = a.style.getPropertyValue('--nc'); if (nc && nc !== 'inherit') card.style.setProperty('--nc', nc);
      var head = el('div', 'oc-pcard-head');
      var av = el('span', 'oc-pcard-av'); av.setAttribute('aria-hidden', 'true');
      var initial = function () { av.textContent = shown.charAt(0).toUpperCase(); };
      // The line's own picture (the feed's --av-img, a Network avatar at 80 px), larger; else the one the message named.
      var face = /url\(["']?([^"')]+)["']?\)/.exec((li && li.style.getPropertyValue('--av-img')) || '');
      var src = (face && /^(https:\/\/|\/[^/])/.test(face[1]) ? face[1].replace(/([?&]s=)\d+/, '$1160') : '') || a.getAttribute('data-av');
      if (src) { var img = document.createElement('img'); img.alt = ''; img.decoding = 'async'; img.addEventListener('error', function () { img.remove(); initial(); }); img.src = src; av.appendChild(img); } else initial();
      var id = el('div', 'oc-pcard-id');
      var nm = el('span', 'oc-pcard-name'); Array.prototype.forEach.call(a.childNodes, function (n) { nm.appendChild(n.cloneNode(true)); });
      id.appendChild(nm);
      var sub = el('span', 'oc-pcard-handle', '@' + handle);
      var role = li && li.querySelector('.oc-badge'); if (role) { sub.appendChild(document.createTextNode(' ')); sub.appendChild(role.cloneNode(true)); }
      id.appendChild(sub);
      var x = el('button', 'oc-pcard-x'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.addEventListener('click', close);
      head.append(av, id, x);
      card.appendChild(head);
      var where = placeOf(li); if (where) { var w = el('p', 'oc-pcard-where'); w.appendChild(where.cloneNode(true)); card.appendChild(w); }
      if (a.getAttribute('data-writes-as')) card.appendChild(el('p', 'oc-pcard-where oc-pcard-as', a.getAttribute('data-writes-as')));
      var acts = el('div', 'oc-pcard-acts');
      var profile = act('a', 'oc-pcard-profile', 'Profile'); profile.href = LIVE + '/u/' + subject; profile.target = '_blank'; profile.rel = 'noopener';
      acts.appendChild(profile);
      var mine = cfg.me && li && Number(li.dataset.user) === Number(cfg.me);
      if (cfg.me && !mine && cfg.view !== 'dm') {
        var f = el('form', 'oc-pcard-dm'); f.method = 'post'; f.action = '/messages/new';
        var field = el('input'); field.type = 'hidden'; field.name = 'subject_id'; field.value = subject;
        var send = act('button', 'oc-pcard-message', 'Message'); send.type = 'submit';
        f.append(field, send); acts.appendChild(f);
      }
      if (input && form && !mine && cfg.view !== 'dm') {
        var at = act('button', 'oc-pcard-mention', 'Mention'); at.type = 'button';
        at.addEventListener('click', function () {
          var v = input.value, tag = '@' + handle + ' ';
          input.value = v && !/\s$/.test(v) ? v + ' ' + tag : v + tag;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          close(); input.focus();
        });
        acts.appendChild(at);
      }
      card.appendChild(acts);
      document.body.appendChild(card);
      place(a);
      document.addEventListener('keydown', onKey, true);
      document.addEventListener('pointerdown', onOutside, true);
      window.addEventListener('resize', close);
      feed.addEventListener('scroll', close, { passive: true });
      profile.focus({ preventScroll: true });
    }
    // A relayed name has no account: its card shows the platform mark and name, where the line was said, and the
    // one personal action, hiding this person's lines in this browser.
    function openRelay(a) {
      close();
      var plat = a.getAttribute('data-relay-platform') || '';
      var shown = a.getAttribute('data-relay-name') || '';
      if (!plat || !shown) return;
      var li = a.closest('.oc-msg, .oc-bubble-row');
      from = a;
      card = el('div', 'oc-pcard oc-pcard--relay'); card.setAttribute('role', 'dialog'); card.setAttribute('aria-label', shown);
      var head = el('div', 'oc-pcard-head');
      var av = el('span', 'oc-pcard-av oc-pcard-av--relay'); av.setAttribute('aria-hidden', 'true');
      av.appendChild(platformBadge(plat));
      var id = el('div', 'oc-pcard-id');
      id.appendChild(el('span', 'oc-pcard-name', shown));
      id.appendChild(el('span', 'oc-pcard-handle', platformInfo(plat).name));
      var x = el('button', 'oc-pcard-x'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.addEventListener('click', close);
      head.append(av, id, x);
      card.appendChild(head);
      var where = placeOf(li);
      if (where) {
        var w = el('p', 'oc-pcard-where');
        w.appendChild(document.createTextNode(where.classList.contains('oc-where') ? 'Said in ' : 'Said '));
        w.appendChild(where.cloneNode(true));
        card.appendChild(w);
      }
      var acts = el('div', 'oc-pcard-acts');
      var hide = act('button', 'oc-pcard-hide', 'Hide their lines'); hide.type = 'button';
      hide.addEventListener('click', function () {
        from = null; close();
        setRelayHidden(plat, shown, true);
        showRelayToast('Hidden lines from ' + shown, function () { setRelayHidden(plat, shown, false); });
      });
      acts.appendChild(hide);
      card.appendChild(acts);
      document.body.appendChild(card);
      place(a);
      document.addEventListener('keydown', onKey, true);
      document.addEventListener('pointerdown', onOutside, true);
      window.addEventListener('resize', close);
      feed.addEventListener('scroll', close, { passive: true });
      hide.focus({ preventScroll: true });
    }
    feed.addEventListener('click', function (e) {
      var a = e.target.closest && e.target.closest('a[data-subject][data-handle], button.oc-relay-name');
      if (!a || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      if (card && from === a) { close(); return; }
      if (a.tagName === 'BUTTON') { dismissShared(); openRelay(a); }
      else if (universal) { close(); openShared(a); }
      else open(a);
    });
    if (cfg.view !== 'global') return;
    rebuildHiddenRows();
    feed.addEventListener('scroll', function () { if (newCount && nearBottom()) clearNewPill(); }, { passive: true });
    // Older lines loaded into the feed (chat-history.js) are collapsed too.
    if (typeof MutationObserver === 'function') new MutationObserver(function (list) {
      var added = list.some(function (m) {
        return Array.prototype.some.call(m.addedNodes, function (n) {
          return n.nodeType === 1 && ((n.matches && n.matches('.oc-msg[data-relay-id]')) || (n.querySelector && n.querySelector('.oc-msg[data-relay-id]')));
        });
      });
      if (added) rebuildHiddenRows();
    }).observe(feed, { childList: true, subtree: true });
  })();

  if(feed && (cfg.view==='global'||cfg.view==='room')) {
    feed.addEventListener('keydown',function(e){if(e.key.toLowerCase()==='r'&&!e.ctrlKey&&!e.altKey&&!e.metaKey){var row=e.target.closest('.oc-msg.ovm-has-actions');if(row&&e.target===row){e.preventDefault();startReply(row,row.__ovm||rowMessage(row));}}});
    var start=null, timer=0;
    feed.addEventListener('pointerdown',function(e){if(e.pointerType!=='touch')return;var row=e.target.closest('.oc-msg.ovm-has-actions');if(!row||e.target.closest('button,input,textarea'))return;start={row:row,x:e.clientX,y:e.clientY,id:e.pointerId};clearTimeout(timer);timer=setTimeout(function(){if(start&&start.row===row){start.held=true;row.classList.add('is-acting');}},500);},{passive:true});
    feed.addEventListener('pointermove',function(e){if(start&&start.id===e.pointerId&&(Math.abs(e.clientY-start.y)>20||Math.abs(e.clientX-start.x)>20))clearTimeout(timer);},{passive:true});
    feed.addEventListener('pointercancel',function(){clearTimeout(timer);start=null;});
    feed.addEventListener('pointerup',function(e){clearTimeout(timer);var saved=start;start=null;if(!saved||saved.id!==e.pointerId)return;var swipe=e.clientX-saved.x>55&&Math.abs(e.clientY-saved.y)<26;if(swipe||saved.held){e.preventDefault();var suppress=function(ev){ev.preventDefault();ev.stopPropagation();};saved.row.addEventListener('click',suppress,{capture:true,once:true});setTimeout(function(){saved.row.removeEventListener('click',suppress,true);},350);}if(swipe)startReply(saved.row,saved.row.__ovm||rowMessage(saved.row));});
    document.addEventListener('keydown',function(e){if(e.key==='Escape'&&replying)stopReply();});
    // A reply to a card taken away (a moderator's delete, its writer's, a held line dropped, Global's purge): its words
    // leave the card's unfolded list too, whichever path removed the row.
    if (typeof MutationObserver === 'function') new MutationObserver(function (list) {
      var gone = list.some(function (m) {
        return Array.prototype.some.call(m.removedNodes || [], function (n) {
          return n.nodeType === 1 && ((n.matches && n.matches('[data-reply-event]')) || (n.querySelector && n.querySelector('[data-reply-event]')));
        });
      });
      if (gone) eventReplyCounts();
    }).observe(feed, { childList: true, subtree: true });
  }
  hydrateFeed();
  toBottom();
  if (cfg.view === 'global') startGlobal();
  else if (cfg.view === 'dm') startDm();
  else if (cfg.view === 'room') { startRoom(); startPictureForm(); }
  else if (cfg.view === 'inbox') startInbox();
  else if (cfg.watch) watchRoomViews();
  startEye();
})();
