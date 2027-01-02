/* openvibe.chat calls: the call stage. One call in the page, peer to peer (a full mesh, as Live's call client),
   signalled over /ws/call?channelId=<channel> with the protocol of server/calls/call-server.js: the newcomer offers to
   everyone already in, the others answer. The room's roles decide who talks (the server force-mutes listeners; this
   client never sends a microphone or a camera it may not use). Names are set with textContent. The room's chat works
   without this file.

   The stage (2026-12-02, the owner: the call should open "like the openvibe.chat discord clone … the base modular
   system for everything like this", with "a settings button that brings you to mic settings"): a tile per person
   (their picture, their name, a ring while they talk, muted or listening), their camera in the tile when it is on,
   and one control bar: microphone, camera, devices, full screen, leave. Devices: the microphone with a level meter,
   the speaker (where the browser can pick one) and the camera, remembered in this browser.

   The camera needs no renegotiation: in a call whose mode has a camera, every connection carries a video transceiver
   from the start (the offerer adds one, the answerer turns the offered one to sendrecv), and turning the camera on or
   off, or switching it, is replaceTrack. A re-offer (another client adding a track later) is answered as usual.

   A 1:1 call's page (/call/<channel>) joins only when the person presses "Turn on microphone": opening or refreshing
   the page asks for nothing. While its caller waits (cfg.call.ring) it says ringing and listens on a /ws/chat socket
   for the callee's vc-call-response: accepted (they are on their way), declined, busy or no-answer (then the call is
   left). */
(function () {
  'use strict';
  var cfg = (window.__OV_PAGE && window.__OV_PAGE.chat) || null;
  if (!cfg || !window.RTCPeerConnection || !window.WebSocket) return;
  var $ = function (id) { return document.getElementById(id); };
  // Two mounts, one call: a call's own page (cfg.call, its panel already in the page) and the strip a text
  // channel page carries (cfg.voiceChannels + #oc-call-strip), where the sidebar's Join buttons pick the room.
  var stripHost = $('oc-call-strip');
  var stripMode = !!(stripHost && Array.isArray(cfg.voiceChannels) && cfg.voiceChannels.length);
  if (!stripMode && (!cfg.call || !cfg.call.join)) return;
  if (stripMode && !$('oc-call-join')) buildStrip();
  var joinBtn = $('oc-call-join'), muteBtn = $('oc-call-mute'), leaveBtn = $('oc-call-leave');
  var statusEl = $('oc-call-status'), peopleEl = $('oc-call-people'), countEl = $('oc-call-count'), howEl = $('oc-call-how');
  var section = $('oc-call');
  if (!joinBtn) return;

  function buildStrip() {
    var box = el('section', 'oc-call oc-call-strip');
    box.id = 'oc-call';
    box.setAttribute('aria-labelledby', 'oc-call-h');
    var h = el('h2', null, '');
    h.id = 'oc-call-h';
    h.appendChild(document.createTextNode('Voice: '));
    var nameEl = el('span', 'oc-call-name', '');
    nameEl.id = 'oc-call-name';
    h.appendChild(nameEl);
    h.appendChild(document.createTextNode(' '));
    var count = el('span', 'oc-muted oc-call-count');
    count.id = 'oc-call-count';
    h.appendChild(count);
    box.appendChild(h);
    var how = el('p', 'oc-muted oc-call-how', '');
    how.id = 'oc-call-how';
    box.appendChild(how);
    var people = el('ul', 'oc-call-people');
    people.id = 'oc-call-people';
    people.appendChild(el('li', 'oc-muted', 'Nobody is in the call yet.'));
    box.appendChild(people);
    var controls = el('p', 'oc-call-controls');
    var join = el('button', null, 'Join the call'); join.type = 'button'; join.id = 'oc-call-join'; join.hidden = true;
    var mute = el('button', null, 'Mute'); mute.type = 'button'; mute.id = 'oc-call-mute'; mute.hidden = true; mute.setAttribute('aria-pressed', 'false');
    var leave = el('button', null, 'Leave the call'); leave.type = 'button'; leave.id = 'oc-call-leave'; leave.hidden = true;
    controls.appendChild(join); controls.appendChild(document.createTextNode(' '));
    controls.appendChild(mute); controls.appendChild(document.createTextNode(' '));
    controls.appendChild(leave);
    box.appendChild(controls);
    var status = el('p', 'oc-muted oc-call-status');
    status.id = 'oc-call-status'; status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
    box.appendChild(status);
    stripHost.appendChild(box);
  }

  var canTalk = cfg.call ? !!cfg.call.talk : false;
  var activeChannel = cfg.call ? cfg.call.channel : null;
  var ws = null, myPeerId = null, localStream = null, muted = false, forceMuted = !canTalk, joined = false, connecting = false;
  var callMode = '';             // the channel's mode from the welcome: 'mic', 'mic+cam' or 'cam+mic'
  var camTrack = null, camStream = null, forceCamOff = !canTalk, cameraRequest = null, micRequest = null;
  var attempt = 0;   // each join; a teardown makes an attempt still starting stale
/* 12-18 (the owner: "Don't use peer to peer systems anywhere… it shouldn't show any IPs"): every call's media goes
     through OpenVibe's TURN relay only (iceTransportPolicy 'relay'), so no one in a call ever learns another person's
     address, and Google's STUN is gone. Without the relay a call does not connect at all rather than go direct. */
  var iceServers = [];
  function turnOnly(list) { return (Array.isArray(list) ? list : []).filter(function (s) { var u = [].concat(s && s.urls || []); return u.length && u.every(function (x) { return /^turns?:/.test(String(x)); }); }); }
  var ringing = cfg.call && cfg.call.ring && cfg.call.ring.id ? cfg.call.ring : null;   // the callee the caller waits for
  var ringSock = null;
  var peers = new Map();      // peerId → { pc, audio, videoTx, videoStream, pending: [candidates] }
  var people = new Map();     // peerId → participant info from the server
  var tiles = new Map();      // peerId → { li, media, face, name, state, video }
  var stageDrawn = false;     // the people list is tiles (the server's plain list is replaced on the first welcome)
  var meter = null;           // the microphone's level: { ctx, an, data, level, speaking, loudAt, timer }
  var prefs = loadPrefs();    // { mic, speaker, cam }: device ids picked in this browser

  function status(text) { if (statusEl) statusEl.textContent = text || ''; }
  // Why this person only listens (no microphone in this browser, or it was refused). While the caller still rings alone
  // the page keeps saying "Ringing …"; the note shows once someone answers, in place of "You are in the call."
  var micNote = '';
  function ringingAlone() { return !!ringing && people.size <= 1; }
  function micStatus(text) { micNote = text; if (!ringingAlone()) status(text); }
  function send(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }
  // The session token (the ov_token cookie is JS-readable), presented in the socket's first message.
  function sessionToken() {
    var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || '');
    if (m) return decodeURIComponent(m[1]);
    // In another site's frame the session cookie is HttpOnly: the token the host sent (embed-app.js) instead (12-13).
    try { var N = window.OpenVibeNavbar; var t = N && typeof N.viewerToken === 'function' ? N.viewerToken() : ''; return t || null; } catch (e) { return null; }
  }
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function setClass(n, c, on) {
    if (!n) return;
    var list = String(n.className || '').split(/\s+/).filter(function (x) { return x && x !== c; });
    if (on) list.push(c);
    n.className = list.join(' ');
  }
  function tracksOf(s, kind) {
    if (!s) return [];
    if (kind === 'audio' && s.getAudioTracks) return s.getAudioTracks();
    if (kind === 'video' && s.getVideoTracks) return s.getVideoTracks();
    return [];
  }
  function loadPrefs() {
    try { var p = JSON.parse(window.localStorage.getItem('oc-call-devices') || '{}'); return p && typeof p === 'object' ? p : {}; } catch (e) { return {}; }
  }
  function savePrefs() { try { window.localStorage.setItem('oc-call-devices', JSON.stringify(prefs)); } catch (e) { /* private window */ } }
  function media() { return navigator.mediaDevices && navigator.mediaDevices.getUserMedia ? navigator.mediaDevices : null; }
  function micConstraints(id, exact) {
    var c = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (id) c.deviceId = exact ? { exact: id } : { ideal: id };
    return c;
  }
  function camConstraints(id) {
    var c = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 24, max: 30 } };
    if (id) c.deviceId = { exact: id };
    return c;
  }
  function modeHasCamera() { return /cam/.test(callMode || ''); }
  function camAllowed() { return canTalk && !forceCamOff && modeHasCamera() && !!media(); }

  // ---- The stage: the control bar under the tiles, the devices sheet, full screen ----------------------------------
  var bar = null, camBtn = null, devBtn = null, fullBtn = null, sheet = null, levelEl = null;
  function barButton(id, cls, label) {
    var b = el('button', 'oc-cb ' + cls, label);
    b.type = 'button'; b.id = id; b.title = label; b.setAttribute('aria-label', label);
    return b;
  }
  function buildStage() {
    if (!section) return;
    setClass(section, 'oc-stage', true);
    bar = el('div', 'oc-call-bar');
    bar.setAttribute('role', 'toolbar'); bar.setAttribute('aria-label', 'Call controls');
    bar.hidden = true;
    camBtn = barButton('oc-call-cam', 'oc-cb-cam', 'Turn camera on'); camBtn.hidden = true;
    camBtn.setAttribute('aria-pressed', 'false');
    devBtn = barButton('oc-call-devices-btn', 'oc-cb-devices', 'Microphone, speaker and camera');
    devBtn.setAttribute('aria-expanded', 'false'); devBtn.setAttribute('aria-controls', 'oc-call-devices');
    fullBtn = barButton('oc-call-full', 'oc-cb-full', 'Full screen');
    fullBtn.setAttribute('aria-pressed', 'false');
    setClass(muteBtn, 'oc-cb', true); setClass(muteBtn, 'oc-cb-mic', true);
    setClass(leaveBtn, 'oc-cb-leave', true);
    [muteBtn, camBtn, devBtn, fullBtn, leaveBtn].forEach(function (b) { if (b) bar.appendChild(b); });
    var controls = joinBtn.parentNode;
    if (controls && controls.parentNode === section && section.insertBefore) section.insertBefore(bar, controls.nextSibling);
    else section.appendChild(bar);
    camBtn.addEventListener('click', function () { setCamera(!camTrack); });
    devBtn.addEventListener('click', toggleDevices);
    fullBtn.addEventListener('click', toggleFull);
    document.addEventListener('fullscreenchange', function () { paintFull(document.fullscreenElement === section); });
    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      if (sheet && !sheet.hidden) { closeDevices(); return; }
      if (/\bis-full\b/.test(section.className || '') && !document.fullscreenElement) paintFull(false);
    });
  }

  function paintFull(on) {
    setClass(section, 'is-full', on);
    if (!fullBtn) return;
    fullBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    var label = on ? 'Leave full screen' : 'Full screen';
    fullBtn.textContent = label; fullBtn.title = label; fullBtn.setAttribute('aria-label', label);
  }
  // The element's real full screen where the browser has it; otherwise (an iPhone) the stage fills the window.
  function toggleFull() {
    if (document.fullscreenElement) { if (document.exitFullscreen) document.exitFullscreen(); return; }
    if (/\bis-full\b/.test(section.className || '')) { paintFull(false); return; }
    if (section.requestFullscreen) {
      var r = section.requestFullscreen();
      if (r && r.catch) r.catch(function () { paintFull(true); });
    } else paintFull(true);
  }

  // ---- Tiles ----------------------------------------------------------------------------------------------------------
  function nameOf(p, id) { return (p.displayName || p.username || p.anonId || 'Anon') + (id === myPeerId ? ' (you)' : ''); }
  function initials(name) {
    var parts = String(name || '?').replace(/\(you\)$/, '').trim().split(/\s+/);
    return ((parts[0] || '?').charAt(0) + (parts.length > 1 ? parts[parts.length - 1].charAt(0) : '')).toUpperCase();
  }
  function tileFor(id) {
    var t = tiles.get(id);
    if (t) return t;
    var li = el('li', 'oc-tile');
    var box = el('div', 'oc-tile-media');
    var face = el('span', 'oc-tile-face');
    face.setAttribute('aria-hidden', 'true');
    box.appendChild(face);
    var label = el('span', 'oc-tile-label');
    var state = el('span', 'oc-tile-state');
    var name = el('span', 'oc-tile-name');
    label.appendChild(state); label.appendChild(name);
    li.appendChild(box); li.appendChild(label);
    t = { li: li, media: box, face: face, name: name, state: state, video: null, picture: null };
    tiles.set(id, t);
    peopleEl.appendChild(li);
    return t;
  }
  function paintFace(t, p) {
    var url = typeof p.avatarUrl === 'string' && /^https:\/\//.test(p.avatarUrl) ? p.avatarUrl : '';
    if (t.picture !== url) {
      t.picture = url;
      t.face.textContent = '';
      if (url) { var img = el('img'); img.alt = ''; img.src = url; img.loading = 'lazy'; img.decoding = 'async'; t.face.appendChild(img); }
    }
    if (!url) t.face.textContent = initials(p.displayName || p.username || p.anonId);
    var colour = typeof p.profileColor === 'string' && /^#[0-9a-f]{3,8}$/i.test(p.profileColor) ? p.profileColor : '';
    if (t.face.style && t.face.style.setProperty) {
      if (colour) t.face.style.setProperty('--oc-face', colour); else t.face.style.removeProperty('--oc-face');
    }
  }
  function showVideo(t, stream, mirror) {
    if (stream) {
      if (!t.video) {
        t.video = el('video', 'oc-tile-video');
        t.video.autoplay = true; t.video.muted = true; t.video.playsInline = true;
        t.video.setAttribute('playsinline', ''); t.video.setAttribute('aria-hidden', 'true');
        t.media.appendChild(t.video);
      }
      if (t.video.srcObject !== stream) t.video.srcObject = stream;
      setClass(t.video, 'is-mirror', !!mirror);
      setClass(t.li, 'has-video', true);
    } else if (t.video) {
      t.video.srcObject = null; t.video.remove(); t.video = null;
      setClass(t.li, 'has-video', false);
    }
  }
  function paintTile(id) {
    var p = people.get(id);
    if (!p || !peopleEl || !stageDrawn) return;
    var t = tileFor(id), me = id === myPeerId;
    t.name.textContent = nameOf(p, id);
    paintFace(t, p);
    var listening = me ? !canTalk : (p.canTalk === false || !!p.forceMuted);
    var isMuted = me ? (muted || forceMuted || !localStream) : !!p.muted;
    var state = listening ? 'listening' : isMuted ? 'muted' : '';
    t.state.textContent = state ? '(' + state + ')' : '';
    t.state.className = 'oc-tile-state' + (state ? ' is-' + state : '');
    var speaking = !listening && !isMuted && (me ? !!(meter && meter.speaking) : !!p.speaking);
    setClass(t.li, 'is-speaking', speaking);
    setClass(t.li, 'is-me', me);
    if (me) showVideo(t, camTrack ? camStream : null, true);
    else { var peer = peers.get(id); showVideo(t, !p.cameraOff && peer && peer.videoStream ? peer.videoStream : null, false); }
  }
  function render() {
    var seen = seenFocus();
    paintPeople();
    keepInView(seen);
  }
  function paintPeople() {
    if (!peopleEl) return;
    if (!people.size) {
      tiles.clear(); stageDrawn = false;
      setClass(peopleEl, 'oc-tiles', false);
      peopleEl.textContent = '';
      peopleEl.appendChild(el('li', 'oc-muted', 'Nobody is in the call yet.'));
      peopleEl.setAttribute('data-count', '0');
      if (countEl) countEl.textContent = '';
      return;
    }
    if (!stageDrawn) { peopleEl.textContent = ''; tiles.clear(); stageDrawn = true; setClass(peopleEl, 'oc-tiles', true); }
    tiles.forEach(function (t, id) { if (!people.has(id)) { t.li.remove(); tiles.delete(id); } });
    people.forEach(function (p, id) { paintTile(id); });
    peopleEl.setAttribute('data-count', String(Math.min(people.size, 9)));
    if (countEl) countEl.textContent = '· ' + people.size + ' in';
  }
  function setButtons() {
    joinBtn.hidden = joined;
    joinBtn.disabled = connecting;
    leaveBtn.hidden = !joined;
    leaveBtn.textContent = ringing ? 'Cancel' : 'Leave the call';
    leaveBtn.title = leaveBtn.textContent;
    muteBtn.hidden = !joined || !localStream;
    muteBtn.disabled = forceMuted;
    muteBtn.textContent = muted || forceMuted ? 'Unmute' : 'Mute';
    muteBtn.title = muted || forceMuted ? 'Unmute your microphone' : 'Mute your microphone';
    muteBtn.setAttribute('aria-pressed', muted || forceMuted ? 'true' : 'false');
    if (bar) bar.hidden = !joined;
    setClass(section, 'is-joined', joined);
    if (camBtn) {
      camBtn.hidden = !joined || !canTalk || !modeHasCamera() || !media();
      camBtn.disabled = forceCamOff || !!cameraRequest;
      var camLabel = camTrack ? 'Turn camera off' : 'Turn camera on';
      camBtn.textContent = camLabel; camBtn.title = camLabel; camBtn.setAttribute('aria-label', camLabel);
      camBtn.setAttribute('aria-pressed', camTrack ? 'true' : 'false');
    }
    if (!joined && sheet && !sheet.hidden) closeDevices();
    if (stripMode && stripHost) stripHost.hidden = !joined && !connecting && !stripError;
    paintVoiceButtons();
    guardPage();
  }
  function applyMute() {
    tracksOf(localStream, 'audio').forEach(function (t) { t.enabled = !(muted || forceMuted); });
    setButtons();
    if (myPeerId) paintTile(myPeerId);
  }

  // ---- The microphone's level: the meter in the devices sheet and the ring on your own tile -------------------------
  function stopMeter() {
    if (!meter) return;
    clearInterval(meter.timer);
    try { meter.ctx.close(); } catch (e) { /* */ }
    meter = null;
  }
  function startMeter() {
    stopMeter();
    var AC = window.AudioContext || window.webkitAudioContext;
    var track = tracksOf(localStream, 'audio')[0];
    if (!AC || !track || !window.MediaStream) return;
    try {
      var ctx = new AC();
      var src = ctx.createMediaStreamSource(new MediaStream([track]));
      var an = ctx.createAnalyser(); an.fftSize = 512;
      src.connect(an);
      if (ctx.resume) ctx.resume().catch(function () {});
      meter = { ctx: ctx, an: an, data: new Uint8Array(an.fftSize), level: 0, speaking: false, loudAt: 0, timer: 0 };
      meter.timer = setInterval(sampleMeter, 100);
    } catch (e) { meter = null; }
  }
  function sampleMeter() {
    if (!meter) return;
    meter.an.getByteTimeDomainData(meter.data);
    var sum = 0;
    for (var i = 0; i < meter.data.length; i++) { var v = (meter.data[i] - 128) / 128; sum += v * v; }
    var rms = Math.sqrt(sum / meter.data.length);
    meter.level = Math.min(1, rms * 5);
    if (levelEl && levelEl.style) levelEl.style.transform = 'scaleX(' + meter.level.toFixed(3) + ')';
    var now = Date.now();
    if (rms > 0.025 && !(muted || forceMuted)) meter.loudAt = now;
    var speaking = now - meter.loudAt < 350;
    if (speaking !== meter.speaking) {
      meter.speaking = speaking;
      send({ type: 'speaking', speaking: speaking });
      if (myPeerId) paintTile(myPeerId);
    }
  }

  // ---- Devices --------------------------------------------------------------------------------------------------------
  function canPickSpeaker() { return !!(window.HTMLMediaElement && window.HTMLMediaElement.prototype && 'setSinkId' in window.HTMLMediaElement.prototype); }
  function routeAudio(a) { if (a && prefs.speaker && a.setSinkId) a.setSinkId(prefs.speaker).catch(function () {}); }
  function closeDevices() {
    if (!sheet) return;
    var a = document.activeElement, held = !a || a === document.body || sheet.contains(a);
    sheet.hidden = true;
    levelEl = null;
    if (devBtn) { devBtn.setAttribute('aria-expanded', 'false'); if (held && devBtn.focus) devBtn.focus(); }
  }
  function toggleDevices() {
    if (!sheet) {
      sheet = el('div', 'oc-call-sheet');
      sheet.id = 'oc-call-devices';
      sheet.setAttribute('role', 'dialog'); sheet.setAttribute('aria-label', 'Microphone, speaker and camera');
      sheet.hidden = true;
      if (bar && bar.parentNode === section && section.insertBefore) section.insertBefore(sheet, bar.nextSibling);
      else section.appendChild(sheet);
    }
    if (!sheet.hidden) { closeDevices(); return; }
    sheet.hidden = false;
    devBtn.setAttribute('aria-expanded', 'true');
    fillDevices();
  }
  function currentId(track) {
    var s = track && track.getSettings ? track.getSettings() : null;
    return s && s.deviceId ? s.deviceId : '';
  }
  function deviceGroup(title, list, kind, chosen, pick, extra) {
    var box = el('section', 'oc-dev-group');
    var h = el('h3', 'oc-dev-title', title);
    box.appendChild(h);
    var rows = el('div', 'oc-dev-list');
    rows.setAttribute('role', 'radiogroup'); rows.setAttribute('aria-label', title);
    var found = list.filter(function (d) { return d.kind === kind; });
    if (!found.length) rows.appendChild(el('p', 'oc-muted', 'None found.'));
    found.forEach(function (d, i) {
      var on = chosen ? d.deviceId === chosen : (d.deviceId === 'default' || i === 0);
      var b = el('button', 'oc-dev' + (on ? ' is-on' : ''), d.label || (title + ' ' + (i + 1)));
      b.type = 'button';
      b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.addEventListener('click', function () {
        var mine = attempt;
        Promise.resolve(pick(d.deviceId)).then(function () { if (mine === attempt) fillDevices(); });
      });
      rows.appendChild(b);
    });
    box.appendChild(rows);
    if (extra) box.appendChild(extra);
    return box;
  }
  function fillDevices() {
    if (!sheet || sheet.hidden) return;
    var md = navigator.mediaDevices;
    if (!md || !md.enumerateDevices) { sheet.textContent = ''; sheet.appendChild(el('p', 'oc-muted', 'This browser does not list its microphones and cameras.')); return; }
    var mine = attempt;
    md.enumerateDevices().then(function (list) {
      if (mine !== attempt || sheet.hidden) return;
      sheet.textContent = '';
      var head = el('div', 'oc-sheet-head');
      head.appendChild(el('strong', null, 'Devices'));
      var x = el('button', 'oc-sheet-close', 'Done');
      x.type = 'button';
      x.addEventListener('click', closeDevices);
      head.appendChild(x);
      sheet.appendChild(head);
      var meterBox = null;
      if (localStream) {
        meterBox = el('div', 'oc-level');
        meterBox.setAttribute('aria-hidden', 'true');
        levelEl = el('span');
        meterBox.appendChild(levelEl);
        var note = el('p', 'oc-muted oc-level-note', muted || forceMuted ? 'You are muted: the bar still moves so you can test it.' : 'Talk: the bar moves when the microphone hears you.');
        var wrap = el('div'); wrap.appendChild(meterBox); wrap.appendChild(note);
        meterBox = wrap;
      } else {
        meterBox = el('p', 'oc-muted', canTalk ? 'Join the call to test your microphone.' : 'You are listening: your microphone stays off.');
      }
      sheet.appendChild(deviceGroup('Microphone', list, 'audioinput', prefs.mic || currentId(tracksOf(localStream, 'audio')[0]), switchMic, meterBox));
      if (canPickSpeaker()) sheet.appendChild(deviceGroup('Speaker', list, 'audiooutput', prefs.speaker || 'default', switchSpeaker));
      if (canTalk && modeHasCamera()) sheet.appendChild(deviceGroup('Camera', list, 'videoinput', prefs.cam || currentId(camTrack), switchCam));
    }, function () {
      if (mine === attempt && !sheet.hidden) { sheet.textContent = ''; sheet.appendChild(el('p', 'oc-muted', 'The devices could not be listed.')); }
    });
  }
  function switchMic(id) {
    prefs.mic = id; savePrefs();
    var md = media();
    if (!localStream || !md) return null;
    var mine = attempt, previous = localStream;
    return md.getUserMedia({ audio: micConstraints(id, true), video: false }).then(function (s) {
      var track = tracksOf(s, 'audio')[0];
      if (!track || previous !== localStream || mine !== attempt) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
      var old = tracksOf(localStream, 'audio')[0];
      track.enabled = !(muted || forceMuted);
      eachAudioSender(track);
      if (old) { localStream.removeTrack(old); old.stop(); }
      localStream.addTrack(track);
      applyMute();
      startMeter();
    }, function () { if (mine === attempt && previous === localStream) status('That microphone could not be opened. Pick another one.'); });
  }
  function switchSpeaker(id) {
    prefs.speaker = id; savePrefs();
    peers.forEach(function (p) { routeAudio(p.audio); });
  }
  function switchCam(id) {
    prefs.cam = id; savePrefs();
    if (camTrack) return setCamera(true);
    return null;
  }

  // Speaker promotion and demotion change tracks, not the socket, peer ID or TURN lease.
  function eachAudioSender(track) {
    peers.forEach(function (p) {
      if (p.audioTx && p.audioTx.sender) p.audioTx.sender.replaceTrack(track).catch(function () {});
      else if (p.pc.getSenders) p.pc.getSenders().forEach(function (snd) {
        if (snd.track && snd.track.kind === 'audio') snd.replaceTrack(track).catch(function () {});
      });
    });
  }
  function stopMic() {
    micRequest = null;
    micNote = '';
    stopMeter();
    eachAudioSender(null);
    if (localStream) { localStream.getTracks().forEach(function (t) { t.stop(); }); localStream = null; }
  }
  function startMic() {
    var md = media();
    if (!joined || !canTalk || localStream || micRequest) return;
    // A 1:1 call seats a speaker unmuted: until a microphone is open (the browser's prompt unanswered, refused, or no
    // microphone in this browser) the others must see this person muted, not someone talking who makes no sound.
    send({ type: 'mute', muted: true });
    if (!md) { micStatus('This browser cannot open a microphone: you will listen.'); return; }
    var request = micRequest = {};
    md.getUserMedia({ audio: micConstraints(prefs.mic, false), video: false }).then(function (s) {
      var track = tracksOf(s, 'audio')[0];
      if (micRequest !== request || !joined || !canTalk || !track) {
        s.getTracks().forEach(function (t) { t.stop(); });
        if (micRequest === request) micRequest = null;
        return;
      }
      micRequest = null;
      micNote = '';
      localStream = s;
      applyMute();
      eachAudioSender(track);
      startMeter();
      send({ type: 'mute', muted: !!(muted || forceMuted) });
    }, function () {
      if (micRequest !== request) return;
      micRequest = null;
      micStatus('No microphone: you will listen until you allow it and join again.');
    });
  }

  // ---- The camera -------------------------------------------------------------------------------------------------------
  function eachVideoSender(track) {
    peers.forEach(function (p) { if (p.videoTx && p.videoTx.sender) p.videoTx.sender.replaceTrack(track).catch(function () {}); });
  }
  function stopCamera(tell) {
    cameraRequest = null;
    var had = !!camTrack;
    if (camTrack) { camTrack.onended = null; camTrack.stop(); }
    camTrack = null; camStream = null;
    eachVideoSender(null);
    if (had && tell) send({ type: 'camera-off', cameraOff: true });
  }
  function setCamera(on) {
    if (!on) { stopCamera(true); setButtons(); if (myPeerId) paintTile(myPeerId); return null; }
    var md = media();
    if (!joined || !camAllowed() || !md || cameraRequest) return null;
    var request = cameraRequest = {};
    setButtons();
    return md.getUserMedia({ video: camConstraints(prefs.cam), audio: false }).then(function (s) {
      if (cameraRequest !== request) { s.getTracks().forEach(function (t) { t.stop(); }); return; }
      cameraRequest = null;
      var track = tracksOf(s, 'video')[0];
      if (!track || !joined || !camAllowed()) { s.getTracks().forEach(function (t) { t.stop(); }); setButtons(); return; }
      var was = !!camTrack;
      if (camTrack) { camTrack.onended = null; camTrack.stop(); }
      camTrack = track; camStream = s;
      track.onended = function () { if (camTrack === track) setCamera(false); };
      eachVideoSender(track);
      if (!was) send({ type: 'camera-off', cameraOff: false });
      setButtons();
      if (myPeerId) paintTile(myPeerId);
    }, function () {
      if (cameraRequest !== request) return;
      cameraRequest = null;
      setButtons();
      status('The camera could not be opened. Check that the browser may use it.');
    });
  }

  // ---- Connections ------------------------------------------------------------------------------------------------------
  function closePeer(id) {
    var p = peers.get(id);
    if (!p) return;
    try { p.pc.close(); } catch (e) { /* */ }
    if (p.audio) { p.audio.srcObject = null; p.audio.remove(); }
    peers.delete(id);
  }
  // Accept the reserved media slots even as a listener, but attach no track until the
  // server's current role permits it. A later promotion can then use replaceTrack.
  function adoptMedia(p) {
    var list = p.pc.getTransceivers ? p.pc.getTransceivers() : [];
    list.forEach(function (t) {
      if (t.stopped || !t.receiver || !t.receiver.track) return;
      var kind = t.receiver.track.kind;
      var slot = kind === 'audio' ? 'audioTx' : kind === 'video' && modeHasCamera() ? 'videoTx' : null;
      if (!slot || p[slot]) return;
      p[slot] = t;
      try { t.direction = 'sendrecv'; } catch (e) { /* stopped while answering */ }
      var track = kind === 'audio' ? tracksOf(localStream, 'audio')[0] : camTrack;
      if (track && t.sender) t.sender.replaceTrack(track).catch(function () {});
    });
  }
  function createPeer(id, initiator) {
    closePeer(id);
    var pc = new RTCPeerConnection({ iceServers: iceServers, iceTransportPolicy: 'relay' });
    var p = { pc: pc, audio: null, audioTx: null, videoTx: null, videoStream: null, pending: [] };
    peers.set(id, p);
    if (initiator && pc.addTransceiver) {
      p.audioTx = pc.addTransceiver('audio', { direction: 'sendrecv' });
      var audio = tracksOf(localStream, 'audio')[0];
      if (audio) p.audioTx.sender.replaceTrack(audio).catch(function () {});
      if (modeHasCamera()) {
        p.videoTx = pc.addTransceiver('video', { direction: 'sendrecv' });
        if (camTrack) p.videoTx.sender.replaceTrack(camTrack).catch(function () {});
      }
    } else if (!pc.addTransceiver && localStream) {
      tracksOf(localStream, 'audio').forEach(function (t) { pc.addTrack(t, localStream); });
    }
    pc.onicecandidate = function (e) { if (peers.get(id) === p && e.candidate) send({ type: 'ice-candidate', targetPeerId: id, candidate: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate }); };
    pc.ontrack = function (e) {
      if (peers.get(id) !== p) return;
      if (e.track && e.track.kind === 'video') {
        p.videoStream = (e.streams && e.streams[0]) || new MediaStream([e.track]);
        paintTile(id);
        return;
      }
      if (!p.audio) { p.audio = document.createElement('audio'); p.audio.autoplay = true; p.audio.hidden = true; document.body.appendChild(p.audio); routeAudio(p.audio); }
      p.audio.srcObject = (e.streams && e.streams[0]) || new MediaStream([e.track]);
    };
    pc.onconnectionstatechange = function () { if (peers.get(id) === p && pc.connectionState === 'failed') status('The connection to someone in the call failed. Leave and join again to retry.'); };
    if (initiator) {
      pc.createOffer().then(function (o) { return pc.setLocalDescription(o); })
        .then(function () { if (peers.get(id) === p) send({ type: 'offer', targetPeerId: id, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } }); })
        .catch(function () { if (peers.get(id) === p) status('Could not start the call with someone.'); });
    }
    return p;
  }
  function flush(p) { var c; while ((c = p.pending.shift())) p.pc.addIceCandidate(c).catch(function () {}); }

  function onMessage(m) {
    switch (m.type) {
      case 'welcome':
        myPeerId = m.peerId; joined = true; connecting = false;
        if (typeof m.callMode === 'string') callMode = m.callMode;
        people.clear();
        (m.participants || []).forEach(function (p) { people.set(p.peerId, p); });
        if (typeof m.canTalk === 'boolean') applyRoomRole(m.canTalk);
        (m.participants || []).forEach(function (p) { if (p.peerId !== myPeerId) createPeer(p.peerId, true); });
        status(ringing && people.size <= 1 ? 'Ringing ' + ringing.name + '…' : canTalk ? 'You are in the call.' : 'You are listening.');
        render(); applyMute(); startMic();
        handFocus(leaveBtn);
        break;
      case 'self-updated': {
        var self = m.participant;
        if (self && self.peerId === myPeerId) {
          people.set(myPeerId, self);
          if (typeof self.canTalk === 'boolean') applyRoomRole(self.canTalk);
          paintTile(myPeerId);
        }
        break;
      }
      case 'peer-joined':
        people.set(m.peerId, m); createPeer(m.peerId, false); render();
        if (ringing) { stopRinging(); status(micNote || 'You are in the call.'); }
        break;
      case 'peer-left':
        people.delete(m.peerId); closePeer(m.peerId); render();
        break;
      case 'peer-updated':
        people.set(m.peerId, Object.assign(people.get(m.peerId) || {}, m)); render();
        break;
      case 'peer-muted': case 'peer-force-muted': case 'peer-camera': case 'peer-speaking': {
        var who = people.get(m.peerId);
        if (!who) break;
        if (m.type === 'peer-muted') who.muted = !!m.muted;
        else if (m.type === 'peer-force-muted') who.forceMuted = !!m.forceMuted;
        else if (m.type === 'peer-camera') who.cameraOff = !!m.cameraOff;
        else who.speaking = !!m.speaking;
        paintTile(m.peerId);
        break;
      }
      case 'offer': {
        var p = peers.get(m.fromPeerId) || createPeer(m.fromPeerId, false);
        p.pc.setRemoteDescription(m.sdp)
          .then(function () { adoptMedia(p); flush(p); return p.pc.createAnswer(); })
          .then(function (a) { return p.pc.setLocalDescription(a); })
          .then(function () { if (peers.get(m.fromPeerId) === p) send({ type: 'answer', targetPeerId: m.fromPeerId, sdp: { type: p.pc.localDescription.type, sdp: p.pc.localDescription.sdp } }); })
          .catch(function () { if (peers.get(m.fromPeerId) === p) status('Could not connect to someone in the call.'); });
        break;
      }
      case 'answer': {
        var q = peers.get(m.fromPeerId);
        if (q) q.pc.setRemoteDescription(m.sdp).then(function () { flush(q); }).catch(function () {});
        break;
      }
      case 'ice-candidate': {
        var r = peers.get(m.fromPeerId);
        if (!r || !m.candidate) break;
        if (r.pc.remoteDescription) r.pc.addIceCandidate(m.candidate).catch(function () {});
        else r.pending.push(m.candidate);
        break;
      }
      case 'force-muted':
        forceMuted = !!m.forceMuted; applyMute();
        break;
      case 'force-camera-off':
        forceCamOff = !!m.forceCameraOff;
        if (forceCamOff) stopCamera(false);
        setButtons(); if (myPeerId) paintTile(myPeerId);
        break;
      case 'room-role':
        if (typeof m.canTalk === 'boolean') applyRoomRole(m.canTalk);
        break;
      case 'kicked': teardown('You were removed from the call.'); break;
      case 'banned': teardown('You were banned from this call.'); break;
      case 'call-ended': teardown('The call ended.'); break;
      case 'replaced': teardown('You joined this call from another tab.'); break;
      case 'error': teardown(m.message || 'The call is not available.'); break;
      default: break;
    }
  }

  // The callee's answer reaches the caller's chat sockets (call-user/respond → vc-call-response).
  function listenForAnswer() {
    if (!ringing || ringSock) return;
    var sock = ringSock = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
    sock.onopen = function () { sock.send(JSON.stringify({ type: 'join', token: sessionToken() || undefined })); };
    sock.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.type !== 'vc-call-response' || !ringing || String(m.channelId) !== String(activeChannel)) return;
      if (Number(m.fromUserId) !== Number(ringing.id)) return;
      var who = ringing.name, st = String(m.status || '').toLowerCase();
      if (st === 'accepted') { status(joined ? who + ' answered. Connecting…' : who + ' answered. Press "Turn on microphone" to join.'); return; }
      stopRinging();
      teardown(st === 'busy' ? who + ' is in another call.' : st === 'no-answer' ? 'No answer from ' + who + '.' : who + ' declined the call.');
    };
  }
  function stopRinging() {
    ringing = null;
    if (ringSock) { try { ringSock.close(); } catch (e) { /* */ } ringSock = null; }
    setButtons();
  }

  // Join and Leave hide themselves once pressed (and Join is disabled while it connects, which can drop the focus):
  // the keyboard lands on the control that takes their place, never on the page (CHAT-UX-02).
  // A control counts as gone when it, or a box around it (the call bar, the devices sheet, full screen), is hidden or
  // disabled: the browser drops the focus from it to the page a moment later. Focus held anywhere else (the composer) stays.
  var keyHandoff = false;
  function inCall(n) { return !!(n && section && section.contains && section.contains(n)); }
  function shown(n) { return !!(n && n.isConnected !== false && n.getClientRects && n.getClientRects().length); }
  function focusLost() {
    var a = document.activeElement;
    return !a || a === document.body || a === document.documentElement || (inCall(a) && (a.disabled || !shown(a)));
  }
  // The control that takes the focus is scrolled into view when the tiles (or a sticky composer) cover it.
  // On screen, inside the window, and the topmost thing at its centre.
  function clear(n) {
    var r = n.getBoundingClientRect(), w = window.innerWidth || 0, hgt = window.innerHeight || 0;
    var x = r.left + r.width / 2, y = r.top + r.height / 2;
    var hit = r.top >= 0 && r.left >= 0 && r.bottom <= hgt && r.right <= w && document.elementFromPoint ? document.elementFromPoint(x, y) : null;
    return !!hit && (hit === n || n.contains(hit));
  }
  function reveal(n) {
    if (clear(n)) return;
    if (n.scrollIntoView) n.scrollIntoView({ block: 'center', inline: 'nearest' });
  }
  // The tiles grow and shrink as people come and go, which moves the control the keyboard is on (Leave sits under the
  // tiles). A control the person could see a moment ago stays in view; one they scrolled away from, or focus held in the
  // composer or anywhere outside the call, is left alone.
  function seenFocus() {
    var a = document.activeElement;
    return a && a !== section && inCall(a) && !a.disabled && shown(a) && clear(a) ? a : null;
  }
  function keepInView(a) {
    if (a && document.activeElement === a && shown(a) && !clear(a)) reveal(a);
  }
  function handFocus(to) {
    var go = keyHandoff && focusLost() && to && !to.hidden && !to.disabled && to.focus && shown(to);
    keyHandoff = false;
    if (!go) return;
    to.focus({ preventScroll: true });
    reveal(to);
  }
  function teardown(text) {
    var hadStripFocus = !!(stripMode && stripHost && document.activeElement && stripHost.contains(document.activeElement));
    if (!stripMode && inCall(document.activeElement)) keyHandoff = true;
    var ended = ++attempt;
    if (leaveAsk && !leaveAsk.leaving) leaveAsk.dlg.close();   // the call ended by itself: nothing left to keep
    stopRinging();
    connecting = false;
    stopCamera(false);
    stopMic();
    peers.forEach(function (p, id) { closePeer(id); });
    people.clear();
    if (ws) { try { ws.close(); } catch (e) { /* */ } ws = null; }
    joined = false; myPeerId = null;
    render(); setButtons();
    var exiting = null;
    if (document.fullscreenElement === section && section && document.exitFullscreen) {
      try { exiting = document.exitFullscreen(); } catch (e) { /* no longer fullscreen */ }
    } else if (section && /\bis-full\b/.test(section.className || '')) paintFull(false);
    if (text != null) status(text);
    if (stripMode) {
      if (text != null && /^You left/.test(text)) stripError = false;
      else if (text != null) stripError = true;
      if (stripHost) stripHost.hidden = !joined && !connecting && !stripError;
      // A leave pressed in the strip must not drop keyboard focus to the body.
      if (text != null && hadStripFocus) {
        const sel = '[data-oc-voice-join="' + (window.CSS && CSS.escape ? CSS.escape(String(activeChannel)) : String(activeChannel)) + '"]';
        const restore = function () {
          if (ended !== attempt) return;
          const back = [...document.querySelectorAll(sel)].find((el) => el.getClientRects().length);
          if (back) back.focus({ preventScroll: true });
        };
        if (exiting && exiting.then) exiting.then(restore, restore); else restore();
      }
      if (text != null) keyHandoff = false;
    } else if (text != null && keyHandoff) {
      var back = function () { if (ended === attempt) handFocus(joinBtn); };
      if (exiting && exiting.then) exiting.then(back, back); else back();
    } else keyHandoff = false;
  }
  function applyRoomRole(talk) {
    if (canTalk === talk) return;
    canTalk = talk; forceMuted = !talk; forceCamOff = !talk;
    if (howEl) howEl.textContent = talk ? 'You can talk in this call.' : 'You are listening. The owner or a moderator can make you a speaker.';
    if (!talk) { stopCamera(false); stopMic(); }
    status(talk ? 'You are in the call.' : 'You are listening.');
    applyMute();
    if (talk) startMic();
  }

  function join() {
    var mine = ++attempt;
    // A new call starts from the room's role, as the server seats every new socket: a mute or camera-off a moderator
    // forced in an earlier call (before a kick, a refusal or a Leave) ends with that call (CHAT-UX-02).
    forceMuted = !canTalk; forceCamOff = !canTalk;
    connecting = true; setButtons();
    status('Joining…');
    fetch('/api/chat/ice-servers', { credentials: 'same-origin' })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (d) { return turnOnly(d && d.iceServers); }, function () { return []; })
      .then(function (relays) {
        if (mine !== attempt) return;
        iceServers = relays;
        if (!iceServers.length) { teardown('The call relay is not reachable right now, so the call did not start: OpenVibe calls never connect people directly.'); return; }
        var sock = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/call?channelId=' + encodeURIComponent(activeChannel));
        function current() { return sock === ws && mine === attempt; }
        sock.onopen = function () { if (current()) { var t = sessionToken(); if (t) send({ type: 'auth-update', token: t }); } };
        sock.onmessage = function (ev) {
          if (!current()) return;
          var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
          onMessage(m);
        };
        sock.onclose = function () { if (current()) teardown(joined ? 'The call was disconnected. Join again to reconnect.' : 'Could not reach the call.'); };
      });
  }

  // ---- The strip: the sidebar's Join buttons pick the room; the strip shows that one call -----------------------
  var stripError = false, stripTalk = false, stripName = '';
  function paintVoiceButtons() {
    if (!stripMode) return;
    document.querySelectorAll('[data-oc-voice-join]').forEach(function (b) {
      var mine = (joined || connecting) && String(b.getAttribute('data-oc-voice-join')) === String(activeChannel);
      var room = (cfg.voiceChannels || []).find(function (v) { return String(v.channel) === String(b.getAttribute('data-oc-voice-join')); });
      var label = (mine ? 'Leave ' : 'Join ') + (room ? room.name : '');
      b.textContent = mine ? 'Leave' : 'Join';
      b.setAttribute('aria-label', label);
      b.setAttribute('aria-pressed', mine ? 'true' : 'false');
    });
  }
  function joinStrip(channel, talk, name) {
    // A join pressed in the phone sidebar must not leave that panel covering the strip's controls.
    var appEl = document.querySelector('.oc-app');
    var fromSidebar = appEl && appEl.getAttribute('data-oc-panel') === 'side';
    if (fromSidebar) appEl.dispatchEvent(new CustomEvent('ov:chat:show-conversation'));
    if (joined || connecting) teardown(null);
    stripError = false;
    stripTalk = !!talk; stripName = name || '';
    activeChannel = channel;
    canTalk = !!talk; forceMuted = !canTalk; forceCamOff = !canTalk;
    var nameEl = $('oc-call-name');
    if (nameEl) nameEl.textContent = name || '';
    if (howEl) howEl.textContent = canTalk ? 'You can talk in this call.' : 'You are listening. The owner or a moderator can make you a speaker.';
    join();
    if (fromSidebar && section && section.getClientRects().length) {
      section.setAttribute('tabindex', '-1');
      section.focus({ preventScroll: true });
    }
  }
  if (stripMode) {
    document.querySelectorAll('[data-oc-voice-join]').forEach(function (b) {
      b.addEventListener('click', function (e) {
        // Join and Leave are one toggle: the second click of a double click would undo the first (a Join left at
        // once, a Leave joined again with the microphone on), so a double click acts once.
        if (e && e.detail > 1) return;
        var channel = b.getAttribute('data-oc-voice-join');
        if ((joined || connecting) && String(channel) === String(activeChannel)) { teardown('You left the call.'); return; }
        var room = (cfg.voiceChannels || []).find(function (v) { return String(v.channel) === String(channel); });
        joinStrip(channel, b.getAttribute('data-oc-voice-talk') === '1', room ? room.name : '');
      });
    });
  }

  // ---- A page change ends the call (12-31, the owner: a call joined from the strip ended without a word when the
  // person opened another text channel). The call lives in this page, so while it is joined or joining a link that
  // opens in this tab asks first, in the page (a browser prompt can be blocked in an embedding site's frame): Stay
  // keeps the call; Leave and open ends it, then follows the link. A reload, Back or a typed address get the browser's
  // own question (beforeunload, only while in a call). Both mounts: the strip and a call's own page. ----
  var leaveAsk = null;   // { dlg, leaving } while the question is open
  function inCallNow() { return joined || connecting; }
  function onBeforeUnload(e) { if (!inCallNow()) return; e.preventDefault(); e.returnValue = ''; }
  var guarding = false;
  function guardPage() {
    var want = inCallNow();
    if (want === guarding) return;
    guarding = want;
    if (want) window.addEventListener('beforeunload', onBeforeUnload); else window.removeEventListener('beforeunload', onBeforeUnload);
  }
  function leavesPage(a, e) {
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
    if (a.hasAttribute('download')) return false;
    var t = (a.getAttribute('target') || '').toLowerCase();
    if (t && t !== '_self' && t !== '_top' && t !== '_parent') return false;   // another tab or window
    var u; try { u = new URL(a.getAttribute('href'), location.href); } catch (x) { return false; }
    if (!/^https?:$/.test(u.protocol)) return false;   // mailto:, tel:, javascript:
    return !(u.origin === location.origin && u.pathname === location.pathname && u.search === location.search && u.hash);
  }
  function askLeave(a) {
    var dlg = el('dialog', 'oc-edits-sheet oc-call-leave-ask');
    if (typeof dlg.showModal !== 'function') return false;   // the browser's own question (beforeunload) still comes
    var ask = leaveAsk = { dlg: dlg, leaving: false };
    var room = stripMode ? stripName : '';
    var line = el('p', null, room ? 'Opening this page ends your call in ' + room + '.' : 'Opening this page ends your call.');
    line.id = 'oc-call-leave-line';
    dlg.setAttribute('aria-labelledby', line.id);
    var row = el('p', 'oc-call-leave-row');
    var stay = el('button', null, 'Stay in the call'), go = el('button', null, 'Leave and open');
    stay.type = go.type = 'button'; stay.autofocus = true;
    row.appendChild(stay); row.appendChild(go);
    dlg.appendChild(line); dlg.appendChild(row);
    var back = document.activeElement;
    // Once, from the close event or from a click that comes before it (the event runs a task after close()).
    ask.done = function () {
      if (ask.finished) return;
      ask.finished = true;
      dlg.remove();
      if (leaveAsk === ask) leaveAsk = null;
      if (!ask.leaving && back && back.isConnected && back.focus) back.focus({ preventScroll: true });
    };
    dlg.addEventListener('close', ask.done, { once: true });
    stay.addEventListener('click', function () { dlg.close(); });
    go.addEventListener('click', function () {
      if (ask.leaving || !dlg.open) return;   // a double click leaves once
      ask.leaving = true;
      if (inCallNow()) teardown('You left the call.');
      dlg.close();
      // The link again, now outside a call: its own target and the page's other handlers as for any click.
      if (a.isConnected) a.click(); else location.assign(a.href);
    });
    document.body.appendChild(dlg);
    dlg.showModal();
    return true;
  }
  window.addEventListener('click', function (e) {
    if (!inCallNow()) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!leavesPage(a, e)) return;
    // A question already closed whose close event has not run yet is over: this click asks again, not nothing.
    if (leaveAsk && !leaveAsk.dlg.open) leaveAsk.done();
    if (leaveAsk || askLeave(a)) e.preventDefault();
  });

  buildStage();
  joinBtn.hidden = false;
  joinBtn.addEventListener('click', function () {
    keyHandoff = document.activeElement === joinBtn;
    if (stripMode) joinStrip(activeChannel, stripTalk, stripName); else join();
  });
  leaveBtn.addEventListener('click', function () { teardown(ringing ? 'Call canceled.' : 'You left the call.'); });
  muteBtn.addEventListener('click', function () {
    if (forceMuted) return;
    muted = !muted; applyMute();
    send({ type: 'mute', muted: muted });
    if (muted && meter && meter.speaking) { meter.speaking = false; meter.loudAt = 0; send({ type: 'speaking', speaking: false }); }
  });
  window.addEventListener('pagehide', function () { stopRinging(); if (joined || connecting) teardown(null); });
  if (ringing) listenForAnswer();
  // The microphone opens only from the "Turn on microphone" press above — no auto-join on load.
})();
