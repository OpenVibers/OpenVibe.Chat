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
   speaks nor touches the queue, the speaker or the note. */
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

  function setBusy(b) { busy = b; if (stopB) stopB.hidden = !b; }
  /** Stop: every reading so far ends now and nothing queued is read. */
  function halt() {
    gen += 1;
    queue.length = 0;
    var w = wake; wake = null; if (w) w();
    if (asking) { try { asking.abort(); } catch (e) {} asking = null; }
    try { var s = synth(); if (s) s.cancel(); } catch (e) {}
    if (audio) { try { audio.pause(); } catch (e) {} audio = null; }
    setBusy(false);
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
    return until(function (done) {
      if (mine !== gen) return done();
      var u = new window.SpeechSynthesisUtterance(piece);
      var v = p.voice && s.getVoices().filter(function (x) { return x.name === p.voice; })[0];
      if (v) { u.voice = v; u.lang = v.lang; }
      u.rate = p.rate;
      u.onend = done; u.onerror = done;
      s.speak(u);
      // A voice that never says it ended (some engines): move on after a generous time.
      setTimeout(done, Math.max(4000, piece.length * 120 / p.rate));
    });
  }
  function fetchVoice(piece, p, ctl) {
    var voiceId = p.voice && S.VOICES.some(function (x) { return x.id === p.voice; }) ? p.voice : S.VOICES[0].id;
    var t = token(), headers = { 'Content-Type': 'application/json', Accept: 'audio/mpeg' };
    if (t) headers.Authorization = 'Bearer ' + t;
    return fetch(FRAME + '/speech', { method: 'POST', credentials: 'omit', headers: headers, signal: ctl && ctl.signal,
      body: JSON.stringify({ text: piece, voice: voiceId, speed: p.rate }) })
      .then(function (r) {
        if (r.ok) return r.blob().then(function (b) { return URL.createObjectURL(b); });
        return r.json().catch(function () { return null; }).then(function (j) {
          throw new Error((j && j.error && (j.error.message || j.error)) || (r.status === 402 ? 'Your free AI is used up: OpenVibe voices need your Vibes' : 'The voice did not answer (' + r.status + ')'));
        });
      });
  }
  function play(url, mine) {
    return until(function (done) {
      if (mine !== gen) { URL.revokeObjectURL(url); return done(); }
      var a = audio = new window.Audio(url);
      var end = function () { URL.revokeObjectURL(url); if (audio === a) audio = null; done(); };
      a.onended = end; a.onerror = end;
      var played = a.play(); if (played && played.catch) played.catch(end);
    });
  }
  function sayPaid(parts, p, mine) {
    var ctl = asking = typeof AbortController === 'function' ? new AbortController() : null;
    var i = 0, next = null;
    // A sound that comes after its reading stopped is let go, and a request that fails then is nobody's error.
    function ask(piece) {
      var f = fetchVoice(piece, p, ctl);
      f.then(function (u) { if (mine !== gen) URL.revokeObjectURL(u); }, function () {});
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
    return step();
  }
  function read(item, mine) {
    var p = S.prefs();
    var parts = S.pieces(item.text);
    if (paidOn(p)) return sayPaid(parts, p, mine);
    var i = 0;
    function step() { if (i >= parts.length || mine !== gen) return Promise.resolve(); return sayDevice(parts[i++], p, mine).then(step); }
    return Promise.resolve().then(step);
  }
  function pump() {
    if (busy || !queue.length || gone) return;
    var mine = gen;
    setBusy(true);
    problem = '';
    read(queue.shift(), mine).then(null, function (err) {
      if (mine !== gen) return;                    // a stopped reading's failure is not this one's
      problem = (err && err.message) || 'Reading aloud stopped';
      queue.length = 0;
      paint();
    }).then(function () {
      if (mine !== gen) return;                    // stopped: the generation that followed owns the speaker
      setBusy(false);
      pump();
    });
  }
  function say(text, who) {
    var words = S.speakable(text);
    if (!words || gone) return;
    queue.push({ text: who ? who + ': ' + words : words });
    pump();
  }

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
    choose(rate, String(Number(p.rate) || 1));
    note.textContent = problem || (paid ? 'OpenVibe voices: paid by the character from your free AI, then your Vibes.' : deviceNote(p));
  }

  on.addEventListener('change', function () { problem = ''; if (!on.checked) halt(); S.save({ on: on.checked }); paint(); });
  engine.addEventListener('change', function () {
    problem = '';
    S.save({ engine: engine.value === 'openvibe' && cfg.signedIn ? 'openvibe' : 'device', voice: '' });
    paint();
  });
  voice.addEventListener('change', function () { S.save({ voice: voice.value }); paint(); });
  rate.addEventListener('change', function () { S.save({ rate: Number(rate.value) || 1 }); });
  tryB.addEventListener('click', function () { problem = ''; halt(); say('This is how answers will sound.'); paint(); });
  if (stopB) stopB.addEventListener('click', halt);

  // The choice changed in another tab on this site: follow it, and stop when it was turned off.
  function follow() { if (!S.prefs().on) halt(); paint(); }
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
      say(String(m.message || ''), String(m.model));
      return;
    }
    var id = Number(m.id) || 0;
    if (!m.ai_member_id || id <= readFrom || spoken[id]) return;
    spoken[id] = true;
    var name = String(m.display_name || '').trim();
    say(String(m.message || ''), name && name !== 'Vibe' ? name : '');
  });

  paint();
  box.hidden = false;
  if (menu) menu.hidden = false;
})();
