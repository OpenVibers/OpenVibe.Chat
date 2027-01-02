/* Read aloud on Vibe's chat page (/vibe and /vibe/:slug; plan new 141; the owner, 2026-11-17: "read out it's messages
   using text to speech if configured"). The choice, the voices and the words read are openvibe-shared ov-speak.js's:
   its ov:speak setting, its OpenVibe voices, its speakable() and pieces(). That setting lives in this browser's storage
   for this site (OpenVibe.Chat) only: other OpenVibe sites (OpenVibe.Codes, OpenVibe.Actor, …) keep their own, and the
   box says so. Off until the person turns it on in the chat's options. Then:
     - each answer that finishes after the page opened is read once: never the history the page opened with, never the
       person's own words, never an answer while it is still being written (vibe.js sends 'vb-answer' on #vb only for a
       finished one; for models side by side, one finished answer once the comparison ends);
     - an answer from anyone but Vibe has its name read first;
     - this device's voice is the default and free. Whether the words stay on the device depends on the voice: a voice
       the browser marks as not local (shown "online") sends them to the browser's maker, and the note says which;
     - OpenVibe voices only when the person picks them, signed in, paid from their own free AI and then their Vibes;
     - the speaker in the head shows while it reads, and a tap stops it; turning it off, or leaving the page, stops it.
   The reading itself is done here, not by OpenVibeSpeak.say(): the pinned engine's stop() lets a stopped reading finish
   later and mark the next one ended (the stop speaker hides while it still reads, a third answer then reads over it)
   or empty its queue, and a stopped OpenVibe voice never ends. Here every reading carries the generation it began in:
   Stop, off and leaving start a new one, end the current wait at once, and a reading of an old generation neither
   speaks nor touches the queue, the speaker or the note.
   A sound the browser holds back (no tap on the page yet), a sound that will not play, an answer that is not a sound,
   or no answer in time ends the reading there and says why: no more pieces are asked for (OpenVibe voices are paid by
   the piece), and after a held-back sound nothing is read until the person taps or types on the page. With no voice
   picked, the browser's default voice is the one asked for, so the note's word on where the words go is the truth.
   The same chat open in two tabs of this browser reads each answer in one of them only (navigator.locks and a short
   list in this site's storage), so it is heard, and paid for, once.
   Right before each piece is asked of OpenVibe voices it is checked again that the person still reads with them and
   that the account signed in is still the one the page opened with: choosing this device's voice (here or in another
   tab) stops paying at once, and after a sign-out or a switch to another account nothing more is sent, so nobody else
   pays for this chat. An answer taken back (Try again, or deleted: vibe.js sends 'vb-answer-gone') stops being read,
   or is never read when it still waits its turn. */
(function () {
  'use strict';
  var cfg = (window.__OV_PAGE && window.__OV_PAGE.chat) || null;
  var app = document.getElementById('vb');
  var box = document.querySelector('[data-vb-speak]');
  var S = window.OpenVibeSpeak;
  if (!cfg || cfg.view !== 'vibe' || !app || !box || !S) return;
  var FRAME = 'https://openvibe.network/api/frame';
  var readFrom = Number(cfg.latest) || 0;
  var spoken = {};
  var taken = {};       // answers taken back: never read, even when their claim comes later
  var on = box.querySelector('[data-vb-speak-on]');
  var engine = box.querySelector('[data-vb-speak-engine]');
  var voice = box.querySelector('[data-vb-speak-voice]');
  var rate = box.querySelector('[data-vb-speak-rate]');
  var note = box.querySelector('[data-vb-speak-note]');
  var tryB = box.querySelector('[data-vb-speak-try]');
  var stopB = document.querySelector('[data-vb-speak-stop]');
  var menu = document.querySelector('[data-vb-speak-menu]');
  var problem = '';

  function token() { var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || ''); return m ? decodeURIComponent(m[1]) : ''; }
  /** The account the browser is signed in as now: the Network token's subject (a renewed token is the same one). */
  function who() {
    var t = token(); if (!t) return '';
    var body = t.split('.')[1];
    if (body && typeof window.atob === 'function') {
      try { var j = JSON.parse(window.atob(body.replace(/-/g, '+').replace(/_/g, '/'))); if (j && j.sub) return 'sub:' + j.sub; } catch (e) {}
    }
    return 'token:' + t;
  }
  // The account that opened this page: only it pays for OpenVibe voices here.
  var payer = cfg.signedIn ? who() : '';
  var allowanceUntil = 0;
  var allowanceKey = payer.indexOf('sub:') === 0 ? 'ov:voice-allowance:' + payer : '';
  try { allowanceUntil = Number(allowanceKey && window.localStorage.getItem(allowanceKey)) || 0; } catch (e) {}
  function allowancePaused() {
    try { if (allowanceKey) allowanceUntil = Number(window.localStorage.getItem(allowanceKey)) || allowanceUntil; } catch (e) {}
    return allowanceUntil > Date.now();
  }
  // Until the allowance resets: when the answer says (retry_at, at most a month ahead), else the next UTC midnight.
  function pauseAllowance(retryAt) {
    var now = Date.now(), said = Date.parse(retryAt || '');
    allowanceUntil = said > now && said <= now + 31 * 86400000 ? said : Math.floor(now / 86400000) * 86400000 + 86400000;
    try { if (allowanceKey) window.localStorage.setItem(allowanceKey, String(allowanceUntil)); } catch (e) {}
    paint();
  }
  function synth() { return S.deviceOk() ? window.speechSynthesis : null; }
  // OpenVibe voices are charged to the person: only someone signed in reads with them, whatever was saved.
  function paidOn(p) { return p.engine === 'openvibe' && !!cfg.signedIn; }

  // ── The reader ──
  var queue = [];       // [{ text }]: what waits to be read, in order
  var gen = 0;          // the generation: Stop, off and leaving start a new one
  var busy = false;     // a reading of this generation is under way
  var wake = null;      // ends the current wait at once (a voice, a fetch, a sound)
  var audio = null;
  var asking = null;    // the AbortController of the OpenVibe voice being asked for
  var gone = false;     // the page was left: nothing more is read until it comes back
  var held = false;     // the browser held a sound back: nothing is read until the person taps or types on the page
  var audioUrl = null;  // the sound playing now, let go on Stop (a paused sound never ends)
  var ASK_MS = 20000;   // an OpenVibe voice that has not answered by then is given up
  var current = null;   // { key, paid }: the reading under way
  /** A sound the browser will not play until the person has used the page. */
  function heldBack() { var e = new Error('Your browser held the sound back: tap the page once, and new answers are read aloud.'); e.held = true; return e; }

  function setBusy(b) { busy = b; if (stopB) stopB.hidden = !b; }
  /** Stop: every reading so far ends now and nothing queued is read. */
  function halt() {
    gen += 1;
    queue.length = 0;
    var w = wake; wake = null; if (w) w();
    if (asking) { try { asking.abort(); } catch (e) {} asking = null; }
    try { var s = synth(); if (s) s.cancel(); } catch (e) {}
    if (audio) { try { audio.pause(); } catch (e) {} audio = null; }
    if (audioUrl) { try { URL.revokeObjectURL(audioUrl); } catch (e) {} audioUrl = null; }
    current = null;
    setBusy(false);
  }
  /** Stop the reading under way only: what waits its turn is read next. */
  function cut() {
    var rest = queue.slice();
    halt();
    Array.prototype.push.apply(queue, rest);
    pump();
  }
  /** Why a piece may not be asked of OpenVibe voices now (null when it may), checked right before each one is sent. */
  function unpaid() {
    var p = S.prefs();
    if (allowancePaused()) { var paused = new Error('Using this device now'); paused.code = 'ai.allowance_spent'; paused.retryAt = new Date(allowanceUntil).toISOString(); return paused; }
    if (!paidOn(p)) { var e = new Error('This device reads now'); e.quiet = true; return e; }
    if (!payer || who() !== payer) return new Error('You signed out or switched accounts: reload the page to read with OpenVibe voices.');
    return null;
  }
  /** Wait for fn(done) to call done, or for a Stop: whichever comes first. */
  function until(fn) {
    return new Promise(function (resolve) {
      var ended = false;
      function done() { if (!ended) { ended = true; if (wake === done) wake = null; resolve(); } }
      wake = done;
      fn(done);
    });
  }
  function sayDevice(piece, p, mine) {
    var s = synth();
    if (!s) throw new Error('This browser cannot read aloud: choose OpenVibe voices');
    var failure = null;
    return until(function (done) {
      if (mine !== gen) return done();
      var u = new window.SpeechSynthesisUtterance(piece);
      // The voice the note describes: the one picked, else the browser's default (not whatever it picks for the language).
      var v = deviceVoice(p);
      if (v) { u.voice = v; u.lang = v.lang; }
      u.rate = p.rate;
      u.onend = done;
      // Chrome ends an utterance made before any tap on the page with "not-allowed": the rest would be refused too.
      u.onerror = function (ev) { if (ev && ev.error === 'not-allowed') failure = heldBack(); done(); };
      s.speak(u);
      // A voice that never says it ended (some engines): move on after a generous time.
      setTimeout(done, Math.max(4000, piece.length * 120 / p.rate));
    }).then(function () { if (failure && mine === gen) throw failure; });
  }
  function fetchVoice(piece, p, ctl) {
    var voiceId = p.voice && S.VOICES.some(function (x) { return x.id === p.voice; }) ? p.voice : S.VOICES[0].id;
    var t = token(), headers = { 'Content-Type': 'application/json', Accept: 'audio/mpeg' };
    if (t) headers.Authorization = 'Bearer ' + t;
    return fetch(FRAME + '/speech', { method: 'POST', credentials: 'omit', headers: headers, signal: ctl && ctl.signal,
      body: JSON.stringify({ text: piece, voice: voiceId, speed: p.rate }) })
      .then(function (r) {
        if (r.ok) {
          // Something in between may answer 200 with a page: that is not played, nor are more pieces paid for.
          var type = r.headers && r.headers.get ? String(r.headers.get('content-type') || '') : '';
          if (type && !/^(audio\/|application\/octet-stream)/i.test(type)) throw new Error('The voice did not answer with a sound');
          return r.blob().then(function (b) { return URL.createObjectURL(b); });
        }
        return r.json().catch(function () { return null; }).then(function (j) {
          var err = new Error((j && j.error && (j.error.message || j.error)) || (r.status === 402 ? 'Your free AI is used up: OpenVibe voices need your Vibes' : 'The voice did not answer (' + r.status + ')'));
          err.code = j && (j.code || (j.error && j.error.code));
          err.retryAt = j && (j.retry_at || (j.error && j.error.retry_at));
          throw err;
        });
      });
  }
  function play(url, mine) {
    var failure = null;
    return until(function (done) {
      if (mine !== gen) { URL.revokeObjectURL(url); return done(); }
      var a = audio = new window.Audio(url);
      audioUrl = url;
      var end = function () { URL.revokeObjectURL(url); if (audio === a) { audio = null; audioUrl = null; } done(); };
      var broke = function () { failure = failure || new Error('The voice\'s sound could not be played'); end(); };
      a.onended = end; a.onerror = broke;
      var played = a.play();
      if (played && played.catch) played.catch(function (err) { if (err && err.name === 'NotAllowedError') failure = heldBack(); broke(); });
    }).then(function () { if (failure && mine === gen) throw failure; });
  }
  function sayPaid(parts, p, mine) {
    var ctl = asking = typeof AbortController === 'function' ? new AbortController() : null;
    var i = 0, next = null, over = false;
    // A sound that comes after its reading stopped or failed is let go, and a request that fails then is nobody's error.
    // A request has ASK_MS to answer: a Frame that hangs does not hold every later answer back.
    function ask(piece) {
      var no = unpaid();
      if (no) { var r = Promise.reject(no); r.then(null, function () {}); return r; }
      var timer = null;
      var f = new Promise(function (resolve, reject) {
        timer = setTimeout(function () { reject(new Error('The voice did not answer in time')); if (ctl) { try { ctl.abort(); } catch (e) {} } }, ASK_MS);
        fetchVoice(piece, p, ctl).then(resolve, reject);
      });
      f.then(function (u) { clearTimeout(timer); if (mine !== gen || over) URL.revokeObjectURL(u); }, function () { clearTimeout(timer); });
      return f;
    }
    next = parts.length ? ask(parts[0]) : null;
    function step() {
      if (i >= parts.length || mine !== gen) { if (asking === ctl) asking = null; return Promise.resolve(); }
      // The fetch is waited for as a Stop would: a stopped reading does not stay behind for its answer.
      var got = null, failed = null;
      return until(function (done) { next.then(function (u) { got = u; done(); }, function (err) { failed = err; done(); }); })
        .then(function () {
          if (mine !== gen) { if (got) URL.revokeObjectURL(got); return; }
          if (failed) throw failed;
          i += 1;
          // The next piece is fetched while this one plays: no gap between sentences.
          next = i < parts.length ? ask(parts[i]) : null;
          return play(got, mine).then(step);
        });
    }
    // A failed piece ends the reading: the piece asked for ahead is let go, and no more are asked for (each is paid).
    return step().then(function () { over = true; }, function (err) {
      over = true;
      if (ctl) { try { ctl.abort(); } catch (e) {} }
      if (asking === ctl) asking = null;
      if (err && (err.code === 'ai.allowance_spent' || err.code === 'ai.speech_cap_reached')) {
        pauseAllowance(err.retryAt);
        function local() { if (i >= parts.length || mine !== gen) return Promise.resolve(); return sayDevice(parts[i++], p, mine).then(local); }
        return local();
      }
      throw err;
    });
  }
  function read(item, mine) {
    var p = S.prefs();
    var parts = S.pieces(item.text);
    if (paidOn(p) && !allowancePaused()) return sayPaid(parts, p, mine);
    var i = 0;
    function step() { if (i >= parts.length || mine !== gen) return Promise.resolve(); return sayDevice(parts[i++], p, mine).then(step); }
    return Promise.resolve().then(step);
  }
  function pump() {
    if (busy || !queue.length || gone) return;
    var mine = gen;
    var item = queue.shift();
    current = { key: item.key, paid: paidOn(S.prefs()) };
    setBusy(true);
    problem = '';
    read(item, mine).then(null, function (err) {
      if (mine !== gen) return;                    // a stopped reading's failure is not this one's
      if (err && err.quiet) return;                // the person chose this device's voice: the rest is read with it
      problem = (err && err.message) || 'Reading aloud stopped';
      if (err && err.held) held = true;
      queue.length = 0;
      paint();
    }).then(function () {
      if (mine !== gen) return;                    // stopped: the generation that followed owns the speaker
      current = null;
      setBusy(false);
      pump();
    });
  }
  function say(text, name, key) {
    var words = S.speakable(text);
    if (!words || gone || held) return;
    queue.push({ text: name ? name + ': ' + words : words, key: key || '' });
    pump();
  }
  /** An answer taken back: out of the queue, and its reading stopped when it is the one under way. */
  function drop(key) {
    for (var i = queue.length - 1; i >= 0; i--) if (queue[i].key === key) queue.splice(i, 1);
    if (current && current.key === key) cut();
  }
  /** Paid no longer (this device's voice chosen, here or in another tab): a paid reading under way stops at once. */
  function unpay() { if (current && current.paid && !paidOn(S.prefs())) cut(); }

  // ── The options ──
  function option(value, label) { var o = document.createElement('option'); o.value = value; o.textContent = label; return o; }
  /** Select the option with this value, else the first one. */
  function choose(sel, value) {
    var opts = sel.querySelectorAll('option'), pick = opts[0] || null;
    for (var i = 0; i < opts.length; i++) if (opts[i].value === String(value)) { pick = opts[i]; break; }
    if (pick) pick.selected = true;
  }
  /** The browser voice that reads: the one picked, else the browser's default; null when the browser does not say. */
  function deviceVoice(p) {
    var s = synth(); if (!s) return null;
    var all = []; try { all = s.getVoices() || []; } catch (e) {}
    var picked = p.voice && all.filter(function (v) { return v.name === p.voice; })[0];
    return picked || all.filter(function (v) { return v.default; })[0] || null;
  }
  /** What the note says of this device's voice: on the device only when the browser says the voice is local. */
  function deviceNote(p) {
    if (!S.deviceOk()) return 'This browser cannot read aloud.' + (cfg.signedIn ? ' Pick OpenVibe voices.' : '');
    var v = deviceVoice(p);
    if (v && v.localService === true) return 'Free: this voice is on this device, and the words never leave it.';
    if (v && v.localService === false) return 'Free, but this voice is online: your browser sends the words to its maker to be read. Pick a voice without "online" to keep them on this device.';
    return 'Free: your browser reads. Its default voice may be online; pick a voice without "online" to keep the words on this device.';
  }
  function paint() {
    var p = S.prefs();
    var paid = paidOn(p);
    on.checked = !!p.on;
    choose(engine, paid ? 'openvibe' : 'device');
    engine.querySelector('option[value="openvibe"]').disabled = !cfg.signedIn;
    voice.textContent = '';
    if (!paid) voice.appendChild(option('', 'This device\'s default'));
    (paid ? S.VOICES : S.deviceVoices()).forEach(function (v) { voice.appendChild(option(v.id, v.name + ' · ' + v.line)); });
    choose(voice, p.voice || '');
    // A speed saved off this list (another page of this site may save any from 0.5 to 2) is shown as it is read.
    var r = String(Number(p.rate) || 1);
    if (!rate.querySelector('option[value="' + r + '"]')) {
      var at = [].filter.call(rate.querySelectorAll('option'), function (o) { return Number(o.value) > Number(r); })[0] || null;
      rate.insertBefore(option(r, r + '×'), at);
    }
    choose(rate, r);
    note.textContent = problem || (paid && allowancePaused() ? 'Using this device’s voice until your free AI starts again.' : '') || (paid ? 'OpenVibe voices: paid by the character from your free AI, then your Vibes.' : deviceNote(p));
  }

  on.addEventListener('change', function () { problem = ''; if (!on.checked) halt(); S.save({ on: on.checked }); paint(); });
  engine.addEventListener('change', function () {
    problem = '';
    S.save({ engine: engine.value === 'openvibe' && cfg.signedIn ? 'openvibe' : 'device', voice: '' });
    unpay();
    paint();
  });
  voice.addEventListener('change', function () { S.save({ voice: voice.value }); paint(); });
  rate.addEventListener('change', function () { S.save({ rate: Number(rate.value) || 1 }); });
  tryB.addEventListener('click', function () { problem = ''; halt(); say('This is how answers will sound.', '', 'try'); paint(); });
  if (stopB) stopB.addEventListener('click', halt);
  // The person used the page: the browser lets it sound now.
  function unhold() { if (!held) return; held = false; problem = ''; paint(); }
  window.addEventListener('pointerdown', unhold, true);
  window.addEventListener('keydown', unhold, true);

  // The same chat in two tabs of this browser: whichever claims an answer first reads it, the other stays quiet.
  var CLAIMS = 'ov:speak:read';
  function claim(key, fn) {
    function take() {
      var list = [];
      try { list = JSON.parse(window.localStorage.getItem(CLAIMS) || '[]'); } catch (e) { list = []; }
      if (!Array.isArray(list)) list = [];
      if (list.indexOf(key) >= 0) return false;
      list.push(key);
      try { window.localStorage.setItem(CLAIMS, JSON.stringify(list.slice(-200))); } catch (e) {}
      return true;
    }
    var L = window.navigator && window.navigator.locks;
    if (L && typeof L.request === 'function') {
      try { L.request(CLAIMS, function () { if (take()) fn(); }).then(null, function () {}); return; } catch (e) {}
    }
    if (take()) fn();
  }
  function sayOnce(key, text, name) {
    if (held) return;
    claim(key, function () { if (!gone && !held && S.prefs().on && !taken[key]) say(text, name, key); });
  }

  // The choice changed in another tab on this site: follow it, and stop when it was turned off.
  function follow() { if (!S.prefs().on) halt(); else unpay(); paint(); }
  window.addEventListener('ov-speak-prefs', follow);
  window.addEventListener('storage', function (e) { if (e.key === 'ov:speak') follow(); });
  // Leaving the page stops it: nothing is read for a page that is gone, nor while it sits in the back-forward cache.
  window.addEventListener('pagehide', function () { gone = true; halt(); });
  window.addEventListener('pageshow', function (e) { if (e && e.persisted) gone = false; });
  // A browser lists its own voices a moment after the page loads.
  try { var s0 = synth(); if (s0 && s0.addEventListener) s0.addEventListener('voiceschanged', paint); } catch (e) {}

  app.addEventListener('vb-answer', function (e) {
    var m = (e && e.detail) || {};
    if (gone || !S.prefs().on) return;
    if (m.compare) {
      // Models side by side (vibe.js): one finished answer, once the comparison it belongs to ended after the page opened.
      var q = 'q' + (Number(m.compare) || 0);
      if (spoken[q] || !m.model) return;
      spoken[q] = true;
      sayOnce(q, String(m.message || ''), String(m.model));
      return;
    }
    var id = Number(m.id) || 0;
    if (!m.ai_member_id || id <= readFrom || spoken[id]) return;
    spoken[id] = true;
    var name = String(m.display_name || '').trim();
    sayOnce('m' + id, String(m.message || ''), name && name !== 'Vibe' ? name : '');
  });

  // An answer taken back (Try again, or deleted in this chat): vibe.js says which.
  app.addEventListener('vb-answer-gone', function (e) {
    var id = Number(e && e.detail && e.detail.id) || 0;
    if (!id) return;
    taken['m' + id] = true;
    drop('m' + id);
  });

  paint();
  box.hidden = false;
  if (menu) menu.hidden = false;
})();
