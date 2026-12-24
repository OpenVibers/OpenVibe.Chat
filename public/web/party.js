/* openvibe.party: watch together (plan R1, Party watch v1; Opus's design). The page shell (server/web) gives
   <main data-party> with five empty regions and the party's view as JSON in #party-data. This script builds:

   - the stage: Shared's player (<video data-ov-player>) kept on the room's timeline by Shared's ov-sync over Chat's
     room socket (common.sync-clock@1), with honest states over it: waiting for the host, catching up (only past a
     second of drift), reconnecting;
   - the remote pill under it (common.control-lease@1): who has it and the one move that makes sense for you (Ask for
     it, Pass it, Take it, and Take it back for the room's owner, which always wins);
   - the people: faces, the one with the remote marked, the away ones dimmed while their seat waits;
   - the room's chat, with reactions that also float over the stage;
   - Invite: Shared's share sheet (the link and a QR code).

   Everything a person wrote is set with textContent; links are built from nodes. No tabs: on a phone the stage, a row
   of faces and the chat stack in one column. */
(function () {
  'use strict';
  var root = document.querySelector('main[data-party]');
  var dataEl = document.getElementById('party-data');
  if (!root || !dataEl) return;
  var data;
  try { data = JSON.parse(dataEl.textContent || '{}'); } catch (e) { return; }
  // The shell (server/web/party-pages.js) sends { party: view, self }: the slug is its id, the host its subject, self
  // the signed-in viewer (12-08: without it the host's End party never appeared until the socket said who joined).
  if (data && data.party) {
    var v = data.party;
    var shellSelf = data.self || null;
    data = {
      self: shellSelf,
      slug: v.id, title: v.title, kind: v.kind, radio: v.radio || null, music: v.music || null, desktop: v.desktop || null, ended_at: v.ended_at || null, media: v.media, source_url: v.source_url, member: v.member,
      server_time_ms: data.server_time_ms,
      host: { subject: v.host, name: v.host_name || null },
      members: (v.members || []).map(function (m) { return { subject: m.subject, name: m.name }; }),
      // The shell's join_url never carries the key (the secret is not echoed into a page): only a URL that has one
      // is an invitation; otherwise the key kept from the link the person came by makes it (inviteUrl).
      clock: v.clock || null, lease: v.lease || null, invite_url: v.join_url && /[?&]k=/.test(v.join_url) ? v.join_url : null,
    };
  }

  var slug = root.getAttribute('data-party') || data.slug;
  var region = function (name) { return root.querySelector('[data-party-' + name + ']'); };
  var stage = region('stage'), people = region('people'), chat = region('chat'), remote = region('remote'), invite = region('invite'), musicBox = region('music');
  var REACTIONS = ['😂', '😮', '🔥', '❤️', '👏'];
  var DRIFT_SHOWN_MS = 1000;
  var self = data.self || null;                     // { subject, name } for a signed-in member
  var owner = data.host ? data.host.subject : null; // the room's owner: Take it back always works for them
  var names = {};
  (data.members || []).forEach(function (m) { if (m && m.subject) names[m.subject] = m.name || 'Someone'; });
  if (data.host && data.host.subject) names[data.host.subject] = data.host.name || names[data.host.subject] || 'The host';
  if (self && self.subject) names[self.subject] = self.name || names[self.subject] || 'You';
  var isRadio = data.kind === 'radio', isDesktop = data.kind === 'desktop', radio = data.radio || null, music = data.music || null, guestListening = false;
  var serverOffset = Number(data.server_time_ms) ? Number(data.server_time_ms) - Date.now() : 0;
  var bestClockRtt = Infinity;
  var catalogue = [];
  var catalogueDown = false;  // the last catalogue load failed: Radio is not answering, which is not an empty catalogue
  var musicAudio = null, musicNeedsTap = false, MUSIC_VOLUME_KEY = 'ov-party-volume', musicVolume = 0.8;
  var lease = data.lease || null, clock = data.clock || null, asked = null, everPlayed = !!(clock && (!clock.paused || clock.position_ms > 0));
  var away = {};                                    // subject -> when they left (their seat waits a minute)
  var ws = null, sync = null, delay = 1000, latest = 0, joined = false, reconnectTimer = null, polls = [];

  // ── small helpers ────────────────────────────────────────────────────────────
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function nameOf(subject) { return subject === (self && self.subject) ? 'You' : (names[subject] || 'Someone'); }
  function initials(name) { var p = String(name || '?').trim().split(/\s+/); return ((p[0] || '?')[0] + (p[1] ? p[1][0] : '')).toUpperCase(); }
  // FNV-1a over the whole subject, so two subjects that differ in one letter still get far-apart colours.
  function hue(s) { var h = 2166136261; s = String(s || ''); for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return (h % 12) * 30; }
  function realName(subject) { return names[subject] || 'Someone'; }
  function send(frame) { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(frame)); return true; } catch (e) { /* closed */ } } return false; }
  function token() {
    if (data.token) return data.token;
    var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || '');
    return m ? decodeURIComponent(m[1]) : undefined;
  }
  // The invite link carries the party's key. The server shows the key once (when the party is made); a member who
  // came by the link keeps it here, so they can invite others too.
  function inviteUrl() {
    var KEY = 'ov-party-key:' + slug, k = null;
    try { k = new URLSearchParams(location.search).get('k'); } catch (e) { /* old browser */ }
    try { if (k) localStorage.setItem(KEY, k); else k = localStorage.getItem(KEY); } catch (e) { /* storage blocked */ }
    return data.invite_url || ('https://openvibe.party/p/' + encodeURIComponent(slug) + (k ? '?k=' + encodeURIComponent(k) : ''));
  }

  // ── a guest: the link's holder who has not signed in ─────────────────────────
  // A party is a private room: its socket and its chat need a person. A guest sees the picture and one move, Sign in to
  // join, which comes straight back to this link (its key included). Nothing that would only fail is drawn: no remote,
  // no reactions, no composer, no count of who is watching, no socket (it answered "No such room").
  var guest = !token();
  // An ended party (its host pressed End) is a page to read, not a room to wait in (12-08 recheck: reopening its address
  // still showed the waiting screen and the remote). Its stage says it has ended; no socket, remote, reactions, music,
  // queue or Invite; its chat is drawn once from the history, without a box to write in.
  var ended = !!data.ended_at;
  // Each person's volume is this browser's, not the room's: remember it, and never send it.
  try {
    var savedVolume = localStorage.getItem(MUSIC_VOLUME_KEY);
    if (savedVolume !== null) {
      var savedNumber = Number(savedVolume);
      if (Number.isFinite(savedNumber) && savedNumber >= 0 && savedNumber <= 1) musicVolume = savedNumber;
    }
  } catch (e) { /* storage blocked */ }
  if (musicBox && !isRadio && !ended) {
    musicAudio = el('audio', 'pt-music-audio');
    musicAudio.preload = 'auto';
    musicAudio.setAttribute('playsinline', '');
    musicAudio.volume = musicVolume;
    musicAudio.addEventListener('ended', function () {
      if (music && music.track && !music.paused && iHold()) musicAction('ended', { expected_id: music.track.id });
    });
    musicAudio.addEventListener('loadedmetadata', applyMusic);
    musicAudio.addEventListener('canplay', applyMusic);
  }
  var joinHref = '/auth/login?next=' + encodeURIComponent(location.pathname + location.search);
  function joinLink(cls, text) { var a = el('a', cls, text); a.href = joinHref; return a; }
  if (guest) root.classList.add('is-guest');

  // ── the stage ────────────────────────────────────────────────────────────────
  var src = typeof (clock && clock.media) === 'string' ? clock.media : (typeof data.media === 'string' ? data.media : null);
  if (isRadio && radio && !radio.current) src = null;
  if (ended) src = null;
  var providerInfo = !isRadio && src && window.PartyProviders ? window.PartyProviders.parse(src) : null;
  var video = providerInfo ? null : el(isRadio ? 'audio' : 'video');
  var providerTarget = providerInfo ? el('div', 'pt-provider') : null;
  var provider = null, providerApplying = false, providerFailure = false;
  if (video) {
    if (!isRadio) video.setAttribute('data-ov-player', '');
    video.setAttribute('playsinline', '');
    video.preload = 'auto';
    video.controls = !ended && (!guest || isRadio);
    if (src) video.src = src;
  }
  var frame = el('div', 'pt-frame');
  if (video) frame.appendChild(video); else if (providerTarget) frame.appendChild(providerTarget);
  var veil = el('div', 'pt-veil');          // waiting / reconnecting, over the picture
  veil.setAttribute('role', 'status');
  var drift = el('span', 'pt-drift', 'Catching up…');
  drift.hidden = true;
  var floats = el('div', 'pt-floats');      // reactions rising over the picture
  floats.setAttribute('aria-hidden', 'true');
  frame.appendChild(veil); frame.appendChild(drift); frame.appendChild(floats);
  var desktopFrame = null, desktopTicketFor = null;
  if (isDesktop) {
    if (video) video.hidden = true;
    frame.classList.add('is-desktop');
  }
  if (isDesktop && !ended) {   // a stopped computer has no screen to show
    desktopFrame = el('iframe', 'pt-desktop');
    desktopFrame.title = 'Shared party computer';
    desktopFrame.setAttribute('allow', 'autoplay; fullscreen; clipboard-read; clipboard-write');
    desktopFrame.setAttribute('referrerpolicy', 'no-referrer');
    frame.insertBefore(desktopFrame, veil);
  }
  var refusal = el('p', 'pt-provider-refusal'); refusal.hidden = true;
  if (providerInfo) {
    refusal.appendChild(el('span', '', 'This player could not play the link.'));
    refusal.appendChild(document.createTextNode(' '));
    var external = el('a', '', 'Open on ' + (providerInfo.kind === 'youtube' ? 'YouTube' : 'Twitch'));
    external.href = providerInfo.url; external.target = '_blank'; external.rel = 'noopener';
    refusal.appendChild(external);
  }
  if (isRadio) frame.classList.add('is-radio');
  // A listening party has no picture: the stage is the now-playing card (cover, title, artist, the licence), then
  // the player, then the status line.
  var np = null;
  if (isRadio) { np = el('div', 'pt-np'); frame.insertBefore(np, video); }
  // The shell's own header (the title and who started it) leads; without one, the page writes its own.
  var shellHead = root.querySelector('.oc-party-head');
  var head = shellHead || el('div', 'pt-head');
  if (shellHead) head.classList.add('pt-head');
  else head.appendChild(el('h1', 'pt-title', data.title || 'Watch party'));
  if (data.source_url) {
    var from = el('a', 'pt-from', 'Open on its page ');
    from.insertAdjacentHTML('beforeend', '<svg class="pt-open" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>');
    from.href = data.source_url; from.target = '_blank'; from.rel = 'noopener';
    // Beside "Started by …" when the shell has that line; otherwise in the header.
    var by = shellHead && shellHead.querySelector('p');
    if (by) { by.appendChild(document.createTextNode(' · ')); by.appendChild(from); } else head.appendChild(from);
  }
  var bar = el('div', 'pt-bar');            // the remote pill and the reactions, under the picture
  // Invite sits right after the title, on its line.
  if (invite) { var h1 = head.querySelector('h1'); if (h1 && h1.nextSibling) head.insertBefore(invite, h1.nextSibling); else head.appendChild(invite); }
  stage.appendChild(head);
  stage.appendChild(frame);
  var desktopMode = null;
  if (isDesktop) {
    desktopMode = el('div', 'pt-desktop-mode');
    stage.insertBefore(desktopMode, frame);
    if (!guest && !ended && self && self.subject === owner) {
      var layoutButton = el('button', 'pt-desktop-layout');
      layoutButton.type = 'button';
      layoutButton.addEventListener('click', function () {
        var next = data.desktop && data.desktop.layout === 'listen' ? 'watch' : 'listen';
        var headers = { 'Content-Type': 'application/json' }, t = token();
        if (t) headers.Authorization = 'Bearer ' + t;
        layoutButton.disabled = true;
        fetch('/api/chat/parties/' + encodeURIComponent(slug) + '/desktop/layout', {
          method: 'POST', headers: headers, credentials: 'same-origin', body: JSON.stringify({ layout: next })
        }).then(function (r) { return r.json().then(function (v) { return r.ok ? v : (v && v.code === 'party.ended' ? { ended: true } : null); }, function () { return null; }); }).then(function (v) {
          if (ended) return;
          if (v && (v.ended || v.party && v.party.ended_at)) return becomeEnded(v.party && v.party.ended_at);
          if (v && v.party) { data.desktop = v.party.desktop; paintDesktopLayout(); }
        }).catch(function () { /* keep the current layout */ }).finally(function () { if (!ended) layoutButton.disabled = false; });
      });
      desktopMode.appendChild(layoutButton);
    }
  }
  function paintDesktopLayout() {
    if (!desktopMode) return;
    var listening = !!(data.desktop && data.desktop.layout === 'listen');
    frame.classList.toggle('is-listening', listening);
    if (desktopMode.firstChild) desktopMode.firstChild.textContent = listening ? 'Watch together' : 'Listen together';
    else desktopMode.textContent = listening ? 'Listening together' : 'Watching together';
  }
  paintDesktopLayout();
  if (providerInfo) stage.appendChild(refusal);
  if (!guest && !ended) stage.appendChild(bar);
  // Leave, and End for the host (12-08, the config agent's walk: "Let go" only released the remote, and there was no
  // way to leave or end the party). End asks once more on the button itself, then ends it for everyone.
  if (!guest) {
    var exit = el('div', 'pt-exit');
    var leave = el('a', 'pt-leave', 'Leave');
    leave.href = '/';
    exit.appendChild(leave);
    if (self && self.subject === owner && !data.ended_at) {
      var endBtn = el('button', 'pt-end', 'End party');
      endBtn.type = 'button';
      var armed = 0;
      endBtn.addEventListener('click', function () {
        if (!armed) {
          endBtn.textContent = 'End it for everyone?';
          armed = setTimeout(function () { armed = 0; endBtn.textContent = 'End party'; }, 4000);
          return;
        }
        clearTimeout(armed); armed = 0;
        endBtn.disabled = true;
        var headers = { 'Content-Type': 'application/json' }, t = token();
        if (t) headers.Authorization = 'Bearer ' + t;
        fetch('/api/chat/rooms/' + encodeURIComponent(slug) + '/party/end', { method: 'POST', headers: headers, credentials: 'same-origin', body: '{}' })
          .then(function (r) { if (!r.ok) throw new Error('not ended'); location.href = '/'; })
          .catch(function () { endBtn.disabled = false; endBtn.textContent = 'Could not end it. Try again'; });
      });
      exit.appendChild(endBtn);
    }
    head.appendChild(exit);
  }
  if (musicBox && !ended) stage.appendChild(musicBox);
  else if (musicBox) musicBox.remove();   // under the room's controls, not above its title
  if (isRadio && !ended) {
    var radioBox = el('section', 'pt-radio');
    radioBox.setAttribute('aria-label', 'OpenVibe Radio queue');
    stage.appendChild(radioBox);
  }
  if (remote && !guest) bar.appendChild(remote);
  var react = el('div', 'pt-react');
  react.setAttribute('aria-label', 'React');
  REACTIONS.forEach(function (r) {
    var b = el('button', 'pt-react-btn', r);
    b.type = 'button';
    b.setAttribute('aria-label', 'React ' + r);
    // It rises when the room's echo arrives, for everyone at once, the sender too.
    b.addEventListener('click', function () { send({ type: 'room_message', message: r }); });
    react.appendChild(b);
  });
  bar.appendChild(react);

  function rise(emoji) {
    var f = el('span', 'pt-float', emoji);
    f.style.left = (12 + Math.random() * 70) + '%';
    floats.appendChild(f);
    setTimeout(function () { f.remove(); }, 2600);
  }
  function holder() { return lease && lease.holder ? lease.holder : { kind: 'nobody', subject: null }; }
  function iHold() { var h = holder(); return !!(self && h.kind === 'person' && h.subject === self.subject); }
  function paintVeil() {
    if (ended) {
      veil.textContent = '';
      veil.appendChild(el('span', 'pt-veil-line', isDesktop ? 'This shared computer has stopped.' : 'This party has ended.'));
      veil.hidden = false;
      frame.classList.add('is-waiting');
      return;
    }
    if (isDesktop) {
      frame.classList.toggle('is-guest', guest);
      veil.textContent = '';
      if (guest) { veil.appendChild(el('span', 'pt-veil-line', 'Sign in to join the shared computer.')); veil.appendChild(joinLink('pt-join', 'Sign in to join')); }
      else if (data.ended_at || data.desktop && data.desktop.state === 'stopped') veil.appendChild(el('span', 'pt-veil-line', 'This shared computer has stopped.'));
      else if (!data.desktop || !data.desktop.url) {
        veil.appendChild(el('span', 'pt-veil-line', self && self.subject === owner ? 'Run openvibe-link party host ' + slug + ' on your computer to bring the desktop online.' : 'The host is bringing the shared computer online.'));
      }
      veil.hidden = !guest && !!desktopTicketFor && !data.ended_at && data.desktop && data.desktop.state === 'ready';
      frame.classList.toggle('is-waiting', !veil.hidden);
      if (desktopFrame && !guest && data.desktop && data.desktop.url && desktopTicketFor !== data.desktop.url) {
        desktopTicketFor = data.desktop.url;
        var headers = {}, t = token();
        if (t) headers.Authorization = 'Bearer ' + t;
        fetch('/api/chat/parties/' + encodeURIComponent(slug) + '/desktop/ticket', { headers: headers, credentials: 'same-origin' })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (v) { if (ended) return; if (v && v.url) desktopFrame.src = v.url; else desktopTicketFor = null; })
          .catch(function () { desktopTicketFor = null; });
      }
      return;
    }
    if (isRadio && guest) {
      frame.classList.add('is-guest');
      veil.textContent = '';
      if (!guestListening) {
        veil.appendChild(el('span', 'pt-veil-line', 'Listen at the party’s position, no account needed'));
        var start = el('button', 'pt-join', 'Start listening');
        start.type = 'button';
        start.addEventListener('click', function () { guestListening = true; applyGuestClock(); paintVeil(); });
        veil.appendChild(start);
      }
      veil.hidden = guestListening;
      frame.classList.toggle('is-waiting', !guestListening);
      return;
    }
    if (guest) {
      veil.textContent = '';
      var host = data.host && data.host.name ? data.host.name : null;
      veil.appendChild(el('span', 'pt-veil-line', host ? host + ' invited you to watch together' : 'You are invited to watch together'));
      veil.appendChild(joinLink('pt-join', 'Sign in to join'));
      veil.hidden = false;
      frame.classList.add('is-waiting', 'is-guest');
      return;
    }
    var text = '';
    if (!ws || ws.readyState !== 1) text = joined ? 'Reconnecting…' : 'Joining the party…';
    else if (providerFailure) text = '';
    else if (!src) text = 'This party has nothing to play yet.';
    else if (!everPlayed && clock && clock.paused) text = iHold() ? 'Press play when everyone is here.' : 'Waiting for ' + (holder().kind === 'person' ? nameOf(holder().subject) : 'the host') + ' to press play';
    veil.textContent = text;
    veil.hidden = !text;
    frame.classList.toggle('is-waiting', !!text);
  }

  function providerClock(state, userAction) {
    if (!provider || !state || !providerReady) return;
    providerApplying = true;
    try { window.PartyProviderSync.follow(provider, state, Date.now() + serverOffset, DRIFT_SHOWN_MS / 1000); } catch (e) { /* a provider may reject autoplay */ }
    setTimeout(function () { providerApplying = false; }, 150);
    if (userAction && iHold()) {
      var pos = provider.live ? 0 : Math.max(0, Math.round((Number(provider.time()) || 0) * 1000));
      send({ type: 'sync', media: src, position_ms: pos, rate: Number(state.rate) || 1, paused: !!state.paused });
    }
  }
  var providerReady = false;
  if (providerInfo && providerTarget && window.PartyProviders) {
    provider = window.PartyProviders.create(providerTarget, src, function (event, value) {
      if (ended) return;   // a player event after End (the player is gone) changes nothing
      if (event === 'refused') {
        providerFailure = true; refusal.hidden = false; paintVeil(); return;
      }
      if (event === 'playing' || event === 'paused') {
        if (providerApplying) return;
        everPlayed = everPlayed || event === 'playing';
        var state = { paused: event === 'paused', rate: clock && clock.rate || 1, position_ms: Math.round((Number(provider.time()) || 0) * 1000), at_ms: Date.now() };
        if (!clock || !!clock.paused !== state.paused) providerClock(state, true);
        paintVeil();
      } else if (event === 'seek' && !providerApplying && iHold()) {
        send({ type: 'sync', media: src, position_ms: provider.live ? 0 : Math.round((Number(provider.time()) || 0) * 1000), rate: Number(clock && clock.rate) || 1, paused: !!(clock && clock.paused) });
      } else if (event === 'rate' && !providerApplying && iHold()) {
        send({ type: 'sync', media: src, position_ms: Math.round((Number(provider.time()) || 0) * 1000), rate: Number(value) || 1, paused: !!(clock && clock.paused) });
      }
    });
    if (!provider) { providerFailure = true; refusal.hidden = false; }
    // The player may answer after End (it was still loading): it then neither syncs nor brings back "could not play".
    else provider.ready.then(function () {
      if (ended || !provider) return;
      providerReady = true; if (clock) providerClock(clock, false);
      if (provider.live && iHold()) send({ type: 'sync', media: src, position_ms: 0, rate: 1, paused: !!(clock && clock.paused) });
    }).catch(function () { if (ended) return; providerFailure = true; refusal.hidden = false; paintVeil(); });
  }
  function applyGuestClock() {
    if (!video || !isRadio || !guest || !guestListening || !clock || ended) return;
    var serverNow = Date.now() + serverOffset;
    var target = Math.max(0, Number(clock.position_ms || 0) + (!clock.paused ? Math.max(0, serverNow - Number(clock.at_ms || serverNow)) * Number(clock.rate || 1) : 0)) / 1000;
    if (Math.abs(video.currentTime - target) > 1) { try { video.currentTime = target; } catch (e) { /* metadata loading */ } }
    if (clock.paused) video.pause();
    else video.play().catch(function () { /* browser gesture required */ });
  }
  function licenceLabel(value) {
    return { creator_grant: 'Streamed with the artist’s permission', public_domain: 'Public domain', 'CC0-1.0': 'CC0 1.0',
      'CC-BY-4.0': 'CC BY 4.0', 'CC-BY-SA-4.0': 'CC BY-SA 4.0' }[value] || value;
  }
  function safeHref(u) { return typeof u === 'string' && /^https:\/\//i.test(u) ? u : null; }
  function outLink(text, href) {
    var url = safeHref(href), a = el(url ? 'a' : 'span', null, text);
    if (url) { a.href = url; a.target = '_blank'; a.rel = 'noopener'; }
    return a;
  }
  function mayChangeQueue() { return !guest && self && (self.subject === owner || (radio && radio.allow_everyone)); }
  function paintNowPlaying() {
    if (!np) return;
    np.textContent = '';
    var current = radio && radio.current;
    frame.classList.toggle('is-empty', !current);   // no track: no dead player, no second "nothing to play" line
    var cover = el('div', 'pt-np-cover', current ? (String(current.title || '').trim().charAt(0) || '♪').toUpperCase() : '♪');
    cover.setAttribute('aria-hidden', 'true');
    var seed = String(current ? current.id || current.title : 'radio'), hue = 0;
    for (var i = 0; i < seed.length; i++) hue = (hue * 31 + seed.charCodeAt(i)) % 360;
    cover.style.setProperty('--np-h', String(hue));
    np.appendChild(cover);
    var text = el('div', 'pt-np-text');
    text.appendChild(el('p', 'pt-h', current ? 'Now playing' : 'OpenVibe Radio'));
    text.appendChild(el('strong', 'pt-np-title', current ? current.title : 'Nothing is playing yet'));
    if (current) {
      text.appendChild(el('p', 'pt-np-artist', current.artist + (current.ai_made ? ' · AI-made music' : '')));
      var proof = el('p', 'pt-np-proof');
      proof.appendChild(outLink(licenceLabel(current.licence), current.licence_url));
      if (safeHref(current.source_url)) { proof.appendChild(document.createTextNode(' · ')); proof.appendChild(outLink('Original source', current.source_url)); }
      if (current.changes_note) proof.appendChild(document.createTextNode(' · Changes: ' + current.changes_note));
      text.appendChild(proof);
    } else {
      text.appendChild(el('p', 'pt-np-artist', mayChangeQueue() ? 'Pick a track below to start the music.' : 'The music starts when the host picks a track.'));
    }
    np.appendChild(text);
  }

  // ── listening together in the room ──────────────────────────────────────────
  // The room's remote starts OpenVibe Radio; Chat keeps the timeline and every page follows it. The volume slider is
  // this person's own (this browser's), and this page never sends it anywhere.
  function musicTargetMs() {
    if (!music || !music.track) return 0;
    var base = Math.max(0, Number(music.position_ms) || 0);
    if (!music.paused) base += Math.max(0, Date.now() + serverOffset - (Number(music.at_ms) || Date.now()));
    return base;
  }
  function timeLabel(iso) {
    var d = new Date(iso);
    return isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  function applyMusic() {
    if (!musicAudio || ended) return;
    if (!music || !music.track || !safeHref(music.track.audio_url)) {
      musicAudio.pause();
      musicAudio.removeAttribute('src');
      delete musicAudio.dataset.src;
      musicNeedsTap = false;
      return;
    }
    if (musicAudio.dataset.src !== music.track.audio_url) {
      musicAudio.dataset.src = music.track.audio_url;
      musicAudio.src = music.track.audio_url;
    }
    var target = musicTargetMs() / 1000;
    if (musicAudio.readyState >= 1 && Number.isFinite(musicAudio.duration) && musicAudio.duration > 0 && target > musicAudio.duration - 0.25)
      target = Math.max(0, musicAudio.duration - 0.25);
    if (musicAudio.readyState >= 1 && Math.abs(musicAudio.currentTime - target) > 1.5) {
      try { musicAudio.currentTime = target; } catch (e) { /* metadata is still loading */ }
    }
    if (music.paused) { musicAudio.pause(); musicNeedsTap = false; return; }
    var played = musicAudio.play();
    if (played && played.then) played.then(function () {
      if (musicNeedsTap) { musicNeedsTap = false; paintMusic(); }
    }, function () {
      // The browser wants a gesture before it plays sound: say so, do not pretend the room is audible.
      if (!musicNeedsTap) { musicNeedsTap = true; paintMusic(); }
    });
    else musicNeedsTap = false;
  }
  function musicAction(action, body, tries) {
    var headers = { 'Content-Type': 'application/json' }, t = token();
    if (t) headers.Authorization = 'Bearer ' + t;
    fetch('/api/chat/parties/' + encodeURIComponent(slug) + '/music/' + action, {
      method: 'POST', headers: headers, credentials: 'same-origin', body: JSON.stringify(body || {}),
    }).then(function (r) {
      return r.json().then(function (v) { if (!r.ok) throw refusalOf(v, 'The room’s music did not change'); return v; });
    }).then(function (v) {
      if (ended) return;   // a late answer never draws the music back over an ended party
      music = v.music || null;
      applyMusic(); paintMusic();
    }).catch(function (e) {
      // The end of a station's track while OpenVibe Radio is not answering: the room keeps that track, and nobody else
      // sends its end, so this page sends the same end again until Radio is back (the server ignores a stale one).
      // An ended party is never retried; a retry that finds the party ended ends the page like any refusal.
      if (!ended && action === 'ended' && e && e.code === 'radio.unavailable') retryEnded(body, (tries || 0) + 1);
      if (!tries || (e && e.code === 'party.ended')) refused(e);
    });
  }
  var endedRetry = null;
  function retryEnded(body, tries) {
    clearTimeout(endedRetry);
    if (tries > 20 || ended) return;
    var expected = body && body.expected_id;
    endedRetry = setTimeout(function () {
      endedRetry = null;
      if (!ended && music && music.track && music.track.id === expected && !music.paused && iHold()) musicAction('ended', body, tries);
    }, Math.min(60000, 5000 * Math.pow(2, tries - 1)));
  }
  function paintMusic() {
    if (!musicBox || isRadio || ended) return;
    var control = !guest && !!(self && iHold());
    musicBox.textContent = '';
    if (!music || !music.track) {
      musicBox.hidden = !control;
      if (!control) return;
      musicBox.appendChild(el('h2', 'pt-h', 'Listen together'));
      musicBox.appendChild(el('p', 'pt-music-note', 'Play OpenVibe Radio in the room: its licensed catalogue, in step for everyone, with the volume your own.'));
      if (catalogue.length) {
        var form = el('form', 'pt-music-start');
        var pick = el('select');
        pick.setAttribute('aria-label', 'Choose a Radio track');
        var placeholder = el('option', null, 'Choose a Radio track'); placeholder.value = ''; pick.appendChild(placeholder);
        catalogue.forEach(function (t) { var option = el('option', null, t.title + ' · ' + t.artist); option.value = t.id; pick.appendChild(option); });
        var playTrack = el('button', 'pt-remote-btn', 'Play this track'); playTrack.type = 'submit';
        form.appendChild(pick); form.appendChild(playTrack);
        form.addEventListener('submit', function (event) {
          event.preventDefault();
          if (pick.value) musicAction('play', { track_id: pick.value });
        });
        musicBox.appendChild(form);
        var radioButton = el('button', 'pt-remote-btn is-quiet', 'Start OpenVibe Radio');
        radioButton.type = 'button';
        radioButton.addEventListener('click', function () { musicAction('play', { station: true }); });
        musicBox.appendChild(radioButton);
      } else {
        musicBox.appendChild(el('p', 'pt-music-note', catalogueDown ? 'OpenVibe Radio is not answering right now. Its tracks show here again when it is back.' : 'OpenVibe Radio has no published tracks yet.'));
      }
      return;
    }
    musicBox.hidden = false;
    var nowBox = el('div', 'pt-music-now');
    var copy = el('div', 'pt-music-copy');
    copy.appendChild(el('p', 'pt-h', 'Playing in the room'));
    var title = el('p', 'pt-music-title');
    title.appendChild(el('strong', null, music.track.title));
    title.appendChild(document.createTextNode(' · ' + music.track.artist));
    copy.appendChild(title);
    var by = el('p', 'pt-music-by');
    var starter = music.started_by && self && music.started_by === self.subject ? 'you'
      : (music.started_by_name || (music.started_by ? nameOf(music.started_by) : 'someone'));
    by.appendChild(document.createTextNode((starter === 'you' ? 'Started by you' : 'Started by ' + starter) + (timeLabel(music.started_at) ? ' · since ' + timeLabel(music.started_at) : '')));
    copy.appendChild(by);
    var proof = el('p', 'pt-music-proof');
    proof.appendChild(outLink(licenceLabel(music.track.licence), music.track.licence_url));
    if (safeHref(music.track.source_url)) { proof.appendChild(document.createTextNode(' · ')); proof.appendChild(outLink('Original source', music.track.source_url)); }
    if (music.track.ai_made) proof.appendChild(document.createTextNode(' · AI-made music'));
    copy.appendChild(proof);
    nowBox.appendChild(copy);
    if (musicAudio) nowBox.appendChild(musicAudio);
    musicBox.appendChild(nowBox);
    var controls = el('div', 'pt-music-actions');
    var volume = el('label', 'pt-music-volume');
    volume.appendChild(document.createTextNode('Your volume'));
    var range = el('input');
    range.type = 'range'; range.min = '0'; range.max = '100'; range.step = '1';
    range.value = String(Math.round(musicVolume * 100));
    range.setAttribute('aria-label', 'Your volume');
    range.addEventListener('input', function () {
      musicVolume = Math.max(0, Math.min(1, Number(range.value) / 100));
      if (musicAudio) musicAudio.volume = musicVolume;
      try { localStorage.setItem(MUSIC_VOLUME_KEY, String(musicVolume)); } catch (e) { /* storage blocked */ }
    });
    volume.appendChild(range);
    controls.appendChild(volume);
    if (musicNeedsTap) {
      var tap = el('button', 'pt-remote-btn', 'Tap to listen');
      tap.type = 'button';
      tap.addEventListener('click', function () { musicNeedsTap = false; applyMusic(); paintMusic(); });
      controls.appendChild(tap);
    }
    if (control) {
      var toggle = el('button', 'pt-remote-btn is-quiet', music.paused ? 'Resume for everyone' : 'Pause for everyone');
      toggle.type = 'button';
      toggle.addEventListener('click', function () { musicAction(music.paused ? 'resume' : 'pause'); });
      controls.appendChild(toggle);
      if (music.station) {
        var next = el('button', 'pt-remote-btn is-quiet', 'Next track');
        next.type = 'button';
        next.addEventListener('click', function () { musicAction('next', { expected_id: music.track.id }); });
        controls.appendChild(next);
      }
      var stop = el('button', 'pt-remote-btn is-quiet', 'Stop the music');
      stop.type = 'button';
      stop.addEventListener('click', function () { musicAction('stop'); });
      controls.appendChild(stop);
    }
    musicBox.appendChild(controls);
  }

  function paintRadio() {
    if (!isRadio || !radioBox || ended) return;
    paintNowPlaying();
    radioBox.textContent = '';
    var queue = (radio && radio.queue) || [];
    radioBox.appendChild(el('h2', 'pt-h', queue.length ? 'Up next · ' + queue.length : 'Up next'));
    if (queue.length) {
      var list = el('ol', 'pt-radio-queue');
      queue.forEach(function (t) {
        var item = el('li', null);
        item.appendChild(el('span', 'pt-radio-track', t.title));
        item.appendChild(el('span', 'pt-radio-by', ' · ' + t.artist + (t.ai_made ? ' · AI-made music' : '') + ' · '));
        var lic = outLink(t.licence === 'creator_grant' ? 'Artist’s permission' : licenceLabel(t.licence), t.licence_url); lic.className = 'pt-radio-lic'; item.appendChild(lic);
        list.appendChild(item);
      });
      radioBox.appendChild(list);
    } else {
      radioBox.appendChild(el('p', 'pt-radio-empty', mayChangeQueue() ? 'Nothing queued yet. Pick a track below.' : 'Nothing queued yet.'));
    }
    if (mayChangeQueue()) {
      var add = el('form', 'pt-radio-add');
      var id = el('select'); id.name = 'track_id'; id.required = true; id.setAttribute('aria-label', 'Choose a Radio track');
      var placeholder = el('option', null, catalogue.length ? 'Choose a Radio track' : catalogueDown ? 'OpenVibe Radio is not answering' : 'No Radio tracks yet'); placeholder.value = ''; id.appendChild(placeholder);
      catalogue.forEach(function (t) { var option = el('option', null, t.title + ' · ' + t.artist); option.value = t.id; id.appendChild(option); });
      var submit = el('button', 'pt-remote-btn', 'Add to queue'); submit.type = 'submit'; add.appendChild(id); add.appendChild(submit);
      add.addEventListener('submit', function (event) { event.preventDefault(); radioAction('queue', { track_id: id.value }); id.value = ''; });
      radioBox.appendChild(add);
      var row = el('div', 'pt-radio-actions');
      if (radio && radio.current) {
        var skip = el('button', 'pt-ghost', 'Skip this track'); skip.type = 'button';
        skip.addEventListener('click', function () { radioAction('skip', { expected_id: radio && radio.current && radio.current.id }); });
        row.appendChild(skip);
      }
      if (self && self.subject === owner) {
        var allow = el('label', 'pt-radio-permission');
        var box = el('input'); box.type = 'checkbox'; box.checked = !!(radio && radio.allow_everyone);
        box.addEventListener('change', function () { radioAction('allow', { allow_everyone: box.checked }); });
        allow.appendChild(box); allow.appendChild(document.createTextNode(' Let everyone add and skip tracks'));
        row.appendChild(allow);
      }
      if (row.children.length) radioBox.appendChild(row);
    }
  }
  function radioAction(action, body) {
    var headers = { 'Content-Type': 'application/json' }, t = token();
    if (t) headers.Authorization = 'Bearer ' + t;
    fetch('/api/chat/parties/' + encodeURIComponent(slug) + '/radio/' + action, { method: 'POST', headers: headers, credentials: 'same-origin', body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (v) { if (!r.ok) throw refusalOf(v, 'Queue change failed'); return v; }); })
      .then(function (v) { if (ended) return; radio = v.radio; paintRadio(); })
      .catch(refused);
  }
  // A refused change: "the party has ended" turns the page into the ended one; anything else is a short note.
  function refusalOf(v, fallback) { var e = new Error(v && (v.error || v.code) || fallback); e.code = v && v.code; return e; }
  function refused(e) { if (e && e.code === 'party.ended') becomeEnded(); else if (!ended) flash(e.message); }

  // ── the remote ───────────────────────────────────────────────────────────────
  function pill(text, moves) {
    remote.textContent = '';
    var p = el('div', 'pt-remote');
    var icon = el('span', 'pt-remote-ic');
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="7" y="2.5" width="10" height="19" rx="3"/><circle cx="12" cy="8" r="1.6"/><path d="M10 13h4M10 16.5h4"/></svg>';
    p.appendChild(icon);
    p.appendChild(el('span', 'pt-remote-text', text));
    (moves || []).forEach(function (m) {
      var b = el('button', 'pt-remote-btn' + (m.quiet ? ' is-quiet' : ''), m.label);
      b.type = 'button';
      b.addEventListener('click', m.run);
      p.appendChild(b);
    });
    remote.appendChild(p);
  }
  function passMenu() {
    var here = (lease && lease.watchers || []).filter(function (s) { return !self || s !== self.subject; });
    remote.textContent = '';
    var p = el('div', 'pt-remote is-menu');
    p.appendChild(el('span', 'pt-remote-text', here.length ? 'Pass the remote to' : 'Nobody else is here yet'));
    here.forEach(function (s) {
      var b = el('button', 'pt-remote-btn is-quiet', nameOf(s));
      b.type = 'button';
      b.addEventListener('click', function () { send({ type: 'lease.grant', to: { kind: 'person', subject: s } }); });
      p.appendChild(b);
    });
    var back = el('button', 'pt-remote-btn is-quiet', 'Cancel');
    back.type = 'button';
    back.addEventListener('click', paintRemote);
    p.appendChild(back);
    remote.appendChild(p);
  }
  function paintRemote() {
    if (!remote || guest || ended) return;
    var h = holder(), mine = iHold(), isOwner = !!(self && self.subject === owner);
    var takeBack = { label: 'Take it back', run: function () { send({ type: 'lease.take' }); } };
    if (!self) return pill(h.kind === 'person' ? nameOf(h.subject) + ' has the remote' : 'Sign in to share the remote', []);
    if (mine) {
      var moves = [{ label: 'Pass it', run: passMenu }, { label: 'Let go', quiet: true, run: function () { send({ type: 'lease.release' }); } }];
      if (asked && asked !== self.subject) {
        moves.unshift({ label: 'Pass to ' + nameOf(asked), run: function () { send({ type: 'lease.grant', to: { kind: 'person', subject: asked } }); asked = null; } });
        return pill(nameOf(asked) + ' asks for the remote', moves);
      }
      return pill('You have the remote', moves);
    }
    if (h.kind === 'nobody') return pill('Nobody has the remote', [{ label: 'Take it', run: function () { send({ type: 'lease.request' }); } }]);
    if (h.kind === 'ai') return pill((names[h.subject] || 'Vibe') + ' has the remote', isOwner ? [takeBack] : []);
    var label = nameOf(h.subject) + ' has the remote' + (away[h.subject] ? ' (away a moment)' : '');
    var ask = { label: asked === self.subject ? 'Asked' : 'Ask for it', quiet: asked === self.subject, run: function () { if (send({ type: 'lease.request' })) { asked = self.subject; paintRemote(); } } };
    return pill(label, isOwner ? [ask, takeBack] : [ask]);
  }

  // ── the people ───────────────────────────────────────────────────────────────
  function paintPeople() {
    if (!people) return;
    people.textContent = '';
    if (guest) {
      people.appendChild(el('h2', 'pt-h', isRadio ? 'Listening' : 'Watching'));
      people.appendChild(el('p', 'pt-guest-note', 'Sign in to see who is here.'));
      return;
    }
    var watching = (lease && lease.watchers) || [];
    var all = Object.keys(names);
    watching.forEach(function (s) { if (all.indexOf(s) < 0) all.push(s); });
    // Here first, then the ones whose seat waits, then the members who are not here.
    var rank = function (s) { return watching.indexOf(s) >= 0 ? 0 : away[s] ? 1 : 2; };
    all.sort(function (a, b) { return rank(a) - rank(b) || nameOf(a).localeCompare(nameOf(b)); });
    var verb = isRadio ? ' listening' : ' watching';
    var h = people.appendChild(el('h2', 'pt-h', ended ? 'Members' : watching.length + verb));
    h.id = 'pt-people-h';
    var list = el('ul', 'pt-faces');
    list.setAttribute('aria-labelledby', 'pt-people-h');
    all.forEach(function (s) {
      var here = watching.indexOf(s) >= 0, li = el('li', 'pt-face' + (here ? '' : ' is-away'));
      var dot = el('span', 'pt-avatar', initials(realName(s)));
      dot.style.setProperty('--h', String(hue(s)));
      li.appendChild(dot);
      li.appendChild(el('span', 'pt-face-name', nameOf(s)));
      var hd = holder();
      if (!ended && hd.kind === 'person' && hd.subject === s) { li.classList.add('has-remote'); li.appendChild(el('span', 'pt-face-tag', 'Remote')); }
      else if (!here && away[s]) li.appendChild(el('span', 'pt-face-tag is-quiet', 'Back soon'));
      if (s === owner) li.title = nameOf(s) + ' made this party';
      list.appendChild(li);
    });
    people.appendChild(list);
  }

  // ── the chat ─────────────────────────────────────────────────────────────────
  var thread = el('ol', 'pt-thread');
  thread.setAttribute('aria-live', 'polite');
  var empty = el('li', 'pt-empty', ended ? 'Nobody wrote here.' : 'Say hello. Everyone here sees it.');
  thread.appendChild(empty);
  var form = el('form', 'pt-say');
  var input = el('input', 'pt-say-input');
  input.type = 'text'; input.maxLength = 500; input.placeholder = 'Message the party'; input.setAttribute('aria-label', 'Message the party'); input.autocomplete = 'off';
  var go = el('button', 'pt-say-btn', 'Send');
  go.type = 'submit';
  form.appendChild(input); form.appendChild(go);
  if (chat && guest) {
    chat.appendChild(el('h2', 'pt-h', 'Chat'));
    var note = el('p', 'pt-guest-note', 'The chat is for the people in the party. ');
    var noteJoin = ended ? null : note.appendChild(joinLink(null, 'Sign in to join'));
    chat.appendChild(note);
  } else if (chat) {
    chat.appendChild(el('h2', 'pt-h', 'Chat'));
    chat.appendChild(thread);
    if (!ended) chat.appendChild(form);
  }
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    if (send({ type: 'room_message', message: text })) input.value = '';
  });
  function textNodes(parent, text) {
    var re = /https?:\/\/[^\s<>"']+/g, last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      var url = m[0].replace(/[.,!?)]+$/, ''), a = el('a', null, url);
      a.href = url; a.target = '_blank'; a.rel = 'noopener nofollow ugc';
      parent.appendChild(a); last = m.index + url.length; re.lastIndex = last;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }
  var ONLY_EMOJI = /^(?:\p{Extended_Pictographic}|️|‍){1,8}$/u;
  function render(m, live) {
    if (!m || m.id == null || thread.querySelector('[data-id="' + m.id + '"]')) return;
    if (empty.parentNode) empty.remove();
    var stick = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 120;
    var text = String(m.message || '');
    var li = el('li', 'pt-msg' + (ONLY_EMOJI.test(text) ? ' is-react' : ''));
    li.dataset.id = String(m.id);
    var mwho = el('b', 'pt-msg-who');
    if (m && typeof m.subject === 'string' && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(m.subject)) mwho.setAttribute('data-ov-subject', m.subject);
    else if (m && /^[A-Za-z0-9_.-]{1,40}$/.test(String(m.username || ''))) mwho.setAttribute('data-ov-user', String(m.username));
    mwho.appendChild(document.createTextNode(m.display_name || m.username || 'Someone'));
    li.appendChild(mwho);
    var t = el('span', 'pt-msg-text');
    textNodes(t, text);
    li.appendChild(t);
    thread.appendChild(li);
    latest = Math.max(latest, Number(m.id) || 0);
    if (stick) thread.scrollTop = thread.scrollHeight;
    if (live && ONLY_EMOJI.test(text)) rise(text);
  }
  function catchUp() {
    var headers = {};
    var t = token();
    if (t) headers.Authorization = 'Bearer ' + t;
    fetch('/api/chat/rooms/' + encodeURIComponent(slug) + '/messages' + (latest ? '?after=' + latest : ''), { headers: headers, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { if (d && d.messages) d.messages.forEach(function (m) { render(m, false); }); })
      .catch(function () { /* offline: the socket brings what comes next */ });
  }

  // ── the socket ───────────────────────────────────────────────────────────────
  function connect() {
    if (guest) { paintVeil(); return; }
    if (ended) { paintVeil(); catchUp(); return; }
    reconnectTimer = null;
    if (!window.WebSocket) { paintVeil(); return; }
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
    ws.onopen = function () {
      delay = 1000;
      send({ type: 'join_room', room: slug, token: token() });
      send({ type: 'time', t0: Date.now(), id: 'music' });
      paintVeil();
    };
    ws.onmessage = function (ev) {
      var m;
      try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.room && m.room !== slug) return;
      // The host ended it while this page was open, or this socket came back after End: the page becomes the ended
      // one (no remote, no music, no box) and stops listening.
      if (m.type === 'party_ended' || m.code === 'party.ended') { becomeEnded(m.ended_at); return; }
      if (m.type === 'room_joined') {
        joined = true;
        if (m.subject && !self) self = { subject: m.subject, name: names[m.subject] || 'You' };
        if (!isDesktop && !sync && window.OVSync && video) sync = window.OVSync.attach(video, { room: slug, socket: ws, self: self && self.subject });
        catchUp();
        paintRadio(); paintMusic(); applyMusic();
      } else if (m.type === 'time' && Number.isFinite(Number(m.t_server)) && Number.isFinite(Number(m.t0))) {
        // NTP-style: the smallest round trip gives the best estimate of the server's clock, which is the
        // one the room's music timeline is written against.
        var rtt = Date.now() - Number(m.t0);
        if (rtt >= 0 && rtt < bestClockRtt) {
          bestClockRtt = rtt;
          serverOffset = Number(m.t_server) - (Number(m.t0) + Date.now()) / 2;
          applyMusic();
        }
      } else if (!isDesktop && m.type === 'sync' && m.state) {
        clock = m.state;
        if (!clock.paused || clock.position_ms > 0) everPlayed = true;
        if (video && (!isRadio || radio && radio.current) && typeof clock.media === 'string' && src !== clock.media) { src = clock.media; video.src = src; }
        if (provider) providerClock(clock, false);
        if (isRadio && guest) applyGuestClock();
      } else if (!isDesktop && m.type === 'radio' && m.state) {
        radio = m.state;
        if (!radio.current && video) { video.pause(); video.removeAttribute('src'); src = null; }
        else if (radio.current && video && clock && typeof clock.media === 'string' && src !== clock.media) { src = clock.media; video.src = src; }
        paintRadio();
      } else if (m.type === 'lease' && m.state) {
        var before = lease && lease.watchers ? lease.watchers : [];
        lease = m.state;
        before.forEach(function (s) { if ((lease.watchers || []).indexOf(s) < 0) away[s] = Date.now(); });
        (lease.watchers || []).forEach(function (s) { delete away[s]; });
        if (iHold() || holder().kind !== 'person' || (asked && holder().subject === asked)) asked = null;
        paintMusic();
      } else if (m.type === 'music') {
        music = m.state || null;
        applyMusic(); paintMusic();
      } else if (m.type === 'lease.request' && m.request && m.request.requester) {
        if (iHold()) asked = m.request.requester.subject;
      } else if (m.type === 'room_message' && m.message) {
        render(m.message, true);
      } else if (m.type === 'lease_error' || m.type === 'sync_error' || m.type === 'room_error') {
        flash(m.message || 'That did not work.');
      }
      paintVeil(); paintRemote(); paintPeople();
    };
    ws.onclose = function () {
      if (sync && sync.destroy) { try { sync.destroy(); } catch (e) { /* gone */ } }
      sync = null;
      paintVeil();
      if (ended) return;
      reconnectTimer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 30000);
    };
  }
  var flashEl = el('p', 'pt-flash');
  flashEl.setAttribute('role', 'alert');
  flashEl.hidden = true;
  stage.appendChild(flashEl);
  var flashTimer = null;
  function flash(text) { flashEl.textContent = text; flashEl.hidden = false; clearTimeout(flashTimer); flashTimer = setTimeout(function () { flashEl.hidden = true; }, 4000); }

  // Catching up shows only past a second of drift, and only while the room plays.
  setInterval(function () {
    var d = sync && sync.drift ? Math.abs(Number(sync.drift()) || 0) : 0;
    if (provider && clock && !clock.paused && providerReady && !provider.live) {
      var expected = window.PartyProviderSync.expected(clock, Date.now());
      d = Math.abs((Number(provider.time()) || 0) - expected) * 1000;
      if (d > DRIFT_SHOWN_MS) providerClock(clock, false);
    }
    drift.hidden = !(clock && !clock.paused && d > DRIFT_SHOWN_MS);
    // The room's music is kept on its second too: seek only past 1.5 s, so ordinary playback never stutters.
    if (musicAudio && music && music.track && !music.paused && !musicAudio.paused && musicAudio.readyState >= 1) {
      var want = musicTargetMs() / 1000;
      if (Number.isFinite(musicAudio.duration) && musicAudio.duration > 0) want = Math.min(want, Math.max(0, musicAudio.duration - 0.25));
      if (Math.abs(musicAudio.currentTime - want) > 1.5) { try { musicAudio.currentTime = want; } catch (e) { /* metadata */ } }
    }
    // A seat waits a minute; after it, the person is simply not here.
    var now = Date.now(), changed = false;
    Object.keys(away).forEach(function (s) { if (now - away[s] > 60000) { delete away[s]; changed = true; } });
    if (changed) { paintPeople(); paintRemote(); }
  }, 500);
  if (video) video.addEventListener('play', function () { everPlayed = true; paintVeil(); });
  if (video) video.addEventListener('ended', function () {
    if (isRadio && !guest && self && radio && radio.current && (self.subject === owner || radio.allow_everyone))
      radioAction('skip', { expected_id: radio.current.id });
  });
  if (video) video.addEventListener('loadedmetadata', applyGuestClock);
  if (isDesktop && !guest && !ended) polls.push(setInterval(function () {
    var headers = {}, t = token();
    if (t) headers.Authorization = 'Bearer ' + t;
    fetch('/api/chat/parties/' + encodeURIComponent(slug), { headers: headers, credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (v) {
        if (!v || !v.party || ended) return;
        if (v.party.ended_at) return becomeEnded(v.party.ended_at);
        data.desktop = v.party.desktop;
        if (v.party.music !== undefined) {
          var before = music && music.seq, after = v.party.music || null;
          music = after;
          if ((after && after.seq) !== before) { applyMusic(); paintMusic(); }
        }
        paintDesktopLayout(); paintVeil();
      })
      .catch(function () { /* the page keeps its last known state */ });
  }, 4000));
  // A guest has no socket: the poll is how an open guest page learns the host ended the party.
  if (guest && !ended && !isRadio && musicBox) {
    polls.push(setInterval(function () {
      var key = null;
      try { key = new URLSearchParams(location.search).get('k') || localStorage.getItem('ov-party-key:' + slug); } catch (e) { /* storage blocked */ }
      var sentAt = Date.now();
      fetch('/api/chat/parties/' + encodeURIComponent(slug) + (key ? '?k=' + encodeURIComponent(key) : ''), { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (v) {
          if (!v || !v.party || ended) return;
          if (v.party.ended_at) return becomeEnded(v.party.ended_at);
          var rtt = Date.now() - sentAt;
          if (Number(v.server_time_ms) && rtt < bestClockRtt) { bestClockRtt = rtt; serverOffset = Number(v.server_time_ms) - (sentAt + Date.now()) / 2; }
          var before = music && music.seq, after = v.party.music || null;
          music = after;
          if ((after && after.seq) !== before) { applyMusic(); paintMusic(); }
        }).catch(function () { /* retry next poll */ });
    }, 3000));
  }
  if (isRadio && guest && !ended) {
    polls.push(setInterval(function () {
      var key = null;
      try { key = new URLSearchParams(location.search).get('k') || localStorage.getItem('ov-party-key:' + slug); } catch (e) { /* storage blocked */ }
      var sentAt = Date.now();
      fetch('/api/chat/parties/' + encodeURIComponent(slug) + (key ? '?k=' + encodeURIComponent(key) : ''), { credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (v) {
          if (!v || !v.party || ended) return;
          if (v.party.ended_at) return becomeEnded(v.party.ended_at);
          var rtt = Date.now() - sentAt;
          if (Number(v.server_time_ms) && rtt < bestClockRtt) { bestClockRtt = rtt; serverOffset = Number(v.server_time_ms) - (sentAt + Date.now()) / 2; }
          clock = v.party.clock; radio = v.party.radio;
          if (radio && !radio.current && video) { video.pause(); video.removeAttribute('src'); src = null; }
          else if (radio && radio.current && clock && typeof clock.media === 'string' && src !== clock.media && video) { src = clock.media; video.src = src; }
          paintRadio(); applyGuestClock();
        }).catch(function () { /* retry next poll */ });
    }, 3000));
  }
  // A failed load (503 radio.unavailable, a network error) is Radio not answering: the page says so and asks again later,
  // rather than telling the holder that nothing is published. An ended party loads nothing and asks no more.
  var catalogueRetry = null;
  function loadCatalogue(tries) {
    clearTimeout(catalogueRetry);
    if (ended) return;
    fetch('/api/chat/parties/radio/tracks').then(function (r) {
      if (!r.ok) throw new Error('OpenVibe Radio did not answer');
      return r.json();
    }).then(function (v) {
      if (ended) return;
      if (!v || !Array.isArray(v.tracks)) throw new Error('OpenVibe Radio did not answer');
      catalogue = v.tracks; catalogueDown = false; paintRadio(); paintMusic();
    }).catch(function () {
      if (ended) return;
      catalogueDown = true; paintRadio(); paintMusic();
      if (tries < 20) catalogueRetry = setTimeout(function () { loadCatalogue(tries + 1); }, Math.min(60000, 5000 * Math.pow(2, tries)));
    });
  }
  if (!guest && !ended) loadCatalogue(0);

  // ── invite ───────────────────────────────────────────────────────────────────
  var shareSheet = null;   // Invite's share sheet while it is open
  if (invite && !guest && !ended) {
    var ib = el('button', 'pt-invite', 'Invite');
    ib.type = 'button';
    ib.addEventListener('click', function () {
      var url = inviteUrl();
      // UI note #249: a host in a browser that never saw the key gets a new invite link (the old link stops working;
      // everyone already in stays), never the bare address a new guest cannot open.
      if (!/[?&]k=/.test(url) && self && self.subject === owner) {
        ib.disabled = true;
        var headers = { 'Content-Type': 'application/json' }, t = token();
        if (t) headers.Authorization = 'Bearer ' + t;
        return fetch('/api/chat/rooms/' + encodeURIComponent(slug) + '/party/invite', { method: 'POST', headers: headers, credentials: 'same-origin', body: '{}' })
          .then(function (r) {
            if (r.ok) return r.json();
            return r.json().catch(function () { return null; }).then(function (v) { throw refusalOf(v, 'no invite'); });
          }).then(function (out) {
          if (ended) return;
          ib.disabled = false;
          var fresh = out && out.join_url;
          if (!fresh) { flash('A new invite link could not be made. Try again.'); return; }
          try { var k = new URL(fresh).searchParams.get('k'); if (k) localStorage.setItem('ov-party-key:' + slug, k); } catch (e) { /* storage blocked */ }
          data.invite_url = fresh;
          ib.click();
        }, function (e) {
          if (ended) return;
          if (e && e.code === 'party.ended') return becomeEnded();
          ib.disabled = false; flash('A new invite link could not be made. Try again.');
        });
      }
      openSheet(url);
    });
    invite.appendChild(ib);
  }
  // Shared's share sheet (the link and a QR code); without it, the link is copied. Used by Invite and the Share step.
  // The sheet opens only on a live party; the one it opened is kept, so End can close it (shareSheet).
  function openSheet(url) {
    var open = function () {
      if (ended) return;
      window.OVShare.open({ url: url, title: data.title || 'Watch with me', kind: 'party', id: slug });
      var sheets = document.querySelectorAll('dialog.ov-share');
      shareSheet = sheets.length ? sheets[sheets.length - 1] : null;
    };
    if (window.OVShare) return open();
    var s = document.createElement('script');
    s.src = '/shared/ov-share.js';
    s.onload = function () { if (window.OVShare) open(); };
    s.onerror = function () {
      if (ended) return;
      var note = function (text) { if (!ended) flash(text); };
      if (navigator.clipboard) navigator.clipboard.writeText(url).then(function () { note('Invite link copied'); }, function () { note(url); });
      else flash(url);
    };
    document.head.appendChild(s);
  }

  // ── the Share step, right after the host starts the party ────────────────────
  // 12-05 at 390x844: the host's room opened, but the bare address they copied gave the guest a 404. The shell draws
  // this step only for the host, on a link whose key opens the party; it shows that link (the key included), with
  // Copy and Share. Done hides it for this tab.
  var shareStep = root.querySelector('[data-party-share]');
  var shareLink = shareStep && !guest && !data.ended_at ? inviteUrl() : '';
  var SHARED_KEY = 'ov-party-shared:' + slug, shareDone = false;
  try { shareDone = sessionStorage.getItem(SHARED_KEY) === '1'; } catch (e) { /* storage blocked */ }
  if (shareStep && /[?&]k=/.test(shareLink) && !shareDone) {
    var linkBox = el('input', 'pt-share-link');
    linkBox.type = 'text'; linkBox.readOnly = true; linkBox.value = shareLink;
    linkBox.setAttribute('aria-label', 'Invite link');
    linkBox.addEventListener('focus', function () { linkBox.select(); });
    var shareRow = el('div', 'pt-share-row');
    var copyBtn = el('button', 'pt-share-copy', 'Copy link'); copyBtn.type = 'button';
    var sendBtn = el('button', 'pt-share-send', 'Share'); sendBtn.type = 'button';
    var doneBtn = el('button', 'pt-share-done', 'Done'); doneBtn.type = 'button';
    var copyLine = el('p', 'pt-share-said'); copyLine.setAttribute('role', 'status');
    copyBtn.addEventListener('click', function () {
      var said = function (ok) {
        copyLine.textContent = ok ? 'Link copied. Send it to your friends.' : 'Copy did not work. Press and hold the link to copy it.';
        if (!ok) { linkBox.focus(); linkBox.select(); }
      };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(shareLink).then(function () { said(true); }, function () { said(false); });
      else said(false);
    });
    sendBtn.addEventListener('click', function () { openSheet(shareLink); });
    doneBtn.addEventListener('click', function () {
      shareStep.hidden = true;
      try { sessionStorage.setItem(SHARED_KEY, '1'); } catch (e) { /* storage blocked */ }
    });
    shareRow.appendChild(copyBtn); shareRow.appendChild(sendBtn); shareRow.appendChild(doneBtn);
    shareStep.appendChild(linkBox); shareStep.appendChild(shareRow); shareStep.appendChild(copyLine);
    shareStep.hidden = false;
  }

  // ── the end, while the page is open ──────────────────────────────────────────
  // The host pressed End (the socket's party_ended, a move refused with party.ended, or a poll that reads ended_at):
  // the open page becomes what a reopened one is. The picture and the music stop, the socket closes for good and the
  // polls stop, and every control goes: the remote and reactions, the music, the Radio queue, Invite, End, the layout
  // switch, the chat box and a guest's Sign in to join. Its chat stays to read; Leave stays. An answer that arrives
  // after this draws nothing (each one checks `ended`).
  function becomeEnded(at) {
    if (ended) return;
    ended = true;
    var focused = document.activeElement;
    data.ended_at = at || data.ended_at || new Date().toISOString();
    polls.forEach(function (id) { clearInterval(id); }); polls = [];
    clearTimeout(endedRetry); endedRetry = null; clearTimeout(catalogueRetry); catalogueRetry = null;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    if (sync && sync.destroy) { try { sync.destroy(); } catch (e) { /* gone */ } }
    sync = null;
    if (ws) { var old = ws; ws = null; old.onclose = null; old.onmessage = null; try { old.close(); } catch (e) { /* closed */ } }
    if (video) { try { video.pause(); } catch (e) { /* no media engine */ } video.removeAttribute('src'); video.controls = false; }
    src = null;
    if (provider && provider.destroy) { try { provider.destroy(); } catch (e) { /* gone */ } }
    provider = null;
    if (providerTarget) providerTarget.remove();
    refusal.hidden = true;
    if (desktopFrame) { desktopFrame.removeAttribute('src'); desktopFrame.remove(); desktopFrame = null; }
    if (musicAudio) { try { musicAudio.pause(); } catch (e) { /* no media engine */ } musicAudio.removeAttribute('src'); musicAudio = null; }
    music = null;
    // Invite's sheet closes with the party (as Shared's own forced close does): a link to an ended party is not offered.
    if (shareSheet && shareSheet.isConnected) {
      try { shareSheet.close(); } catch (e) { /* closed */ }
      shareSheet.remove();
      document.documentElement.classList.remove('ov-share-locked');
    }
    shareSheet = null;
    // A Radio party's card says what played no more: it is the empty card a reopened page shows.
    if (np) { np.textContent = ''; frame.classList.remove('is-empty'); }
    // The Share step goes too: its link opens an ended party no more (the reopened page draws no step).
    [bar, musicBox, radioBox, form, ib, endBtn, layoutButton, noteJoin, shareStep].forEach(function (node) { if (node && node.remove) node.remove(); });
    drift.hidden = true;
    if (empty.parentNode) empty.textContent = 'Nobody wrote here.';
    var line = head.querySelector('.oc-party-ended');
    if (!line) {
      line = el('p', 'oc-party-ended', 'This party has ended. Its chat stays here to read. ');
      line.setAttribute('role', 'status');
      var home = el('a', null, 'Start a party'); home.href = '/';
      line.appendChild(home);
      var exitRow = head.querySelector('.pt-exit');
      if (exitRow) head.insertBefore(line, exitRow); else head.appendChild(line);
    }
    paintDesktopLayout(); paintVeil(); paintPeople();
    // The control a keyboard was on is gone (the remote, a reaction, the box, Invite and its sheet, Start listening, the
    // player): focus goes to the line that says why, and Tab goes on from there, not from the top of the page.
    if (focused && focused !== document.body && (!focused.isConnected || refusal.contains(focused))) {
      line.setAttribute('tabindex', '-1');
      try { line.focus(); } catch (e) { /* not focusable here */ }
    }
  }

  paintVeil(); paintRemote(); paintPeople(); paintRadio(); paintMusic(); applyMusic();
  connect();
})();
