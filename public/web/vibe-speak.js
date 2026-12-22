/* Read aloud on Vibe's chat page (/vibe/:slug; plan new 141; the owner, 2026-11-17: "read out it's messages using text to
   speech if configured"). The same engine and the same choice as the network's sessions (Codes, Actor, rooms):
   openvibe-shared ov-speak.js, its choice kept on this device under ov:speak, so turning it on in one place turns it on
   in the other. Off until the person turns it on in the chat's options. Then:
     - each answer that finishes after the page opened is read once: never the history the page opened with, never the
       person's own words, never an answer while it is still being written (vibe.js sends 'vb-answer' on #vb only for a
       finished one);
     - an answer from anyone but Vibe has its name read first;
     - this device's voice is the default (free, the words stay on the device); OpenVibe voices only when the person
       picks them, signed in, paid from their own free AI and then their Vibes, as the note says;
     - the speaker in the head shows while it reads, and a tap stops it; turning it off stops it too. */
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
  var problem = '';

  function token() { var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || ''); return m ? decodeURIComponent(m[1]) : ''; }
  S.configure({ base: FRAME, headers: function () { var t = token(); return t ? { Authorization: 'Bearer ' + t } : {}; } });

  function option(value, label) { var o = document.createElement('option'); o.value = value; o.textContent = label; return o; }
  /** Select the option with this value, else the first one. */
  function choose(sel, value) {
    var opts = sel.querySelectorAll('option'), pick = opts[0] || null;
    for (var i = 0; i < opts.length; i++) if (opts[i].value === String(value)) { pick = opts[i]; break; }
    if (pick) pick.selected = true;
  }
  function paint() {
    var p = S.prefs();
    var paid = p.engine === 'openvibe';
    on.checked = !!p.on;
    choose(engine, paid ? 'openvibe' : 'device');
    // OpenVibe voices are charged to the person: a guest cannot pick them.
    engine.querySelector('option[value="openvibe"]').disabled = !cfg.signedIn;
    voice.textContent = '';
    if (!paid) voice.appendChild(option('', 'This device\'s default'));
    (paid ? S.VOICES : S.deviceVoices()).forEach(function (v) { voice.appendChild(option(v.id, v.name + ' · ' + v.line)); });
    choose(voice, p.voice || '');
    choose(rate, String(Number(p.rate) || 1));
    note.textContent = problem || (paid
      ? 'OpenVibe voices: paid by the character from your free AI, then your Vibes.'
      : (S.deviceOk() ? 'Free: your browser reads, and the words never leave this device.' : 'This browser cannot read aloud. Pick OpenVibe voices.'));
  }

  on.addEventListener('change', function () { problem = ''; S.save({ on: on.checked }); paint(); });
  engine.addEventListener('change', function () {
    problem = '';
    S.save({ engine: engine.value === 'openvibe' && cfg.signedIn ? 'openvibe' : 'device', voice: '' });
    paint();
  });
  voice.addEventListener('change', function () { S.save({ voice: voice.value }); });
  rate.addEventListener('change', function () { S.save({ rate: Number(rate.value) || 1 }); });
  tryB.addEventListener('click', function () { problem = ''; S.stop(); S.say('This is how answers will sound.'); paint(); });
  if (stopB) stopB.addEventListener('click', function () { S.stop(); });

  S.on(function (st) {
    if (stopB) stopB.hidden = !st.speaking;
    if (st.error) { problem = st.error; paint(); }
  });
  // The choice changed in another tab or a session on this site: follow it, and stop when it was turned off.
  window.addEventListener('ov-speak-prefs', paint);
  window.addEventListener('storage', function (e) {
    if (e.key !== 'ov:speak') return;
    if (!S.prefs().on) S.stop();
    paint();
  });
  // A browser lists its own voices a moment after the page loads.
  try { if (S.deviceOk() && window.speechSynthesis.addEventListener) window.speechSynthesis.addEventListener('voiceschanged', paint); } catch (e) {}

  app.addEventListener('vb-answer', function (e) {
    var m = (e && e.detail) || {};
    var id = Number(m.id) || 0;
    if (!m.ai_member_id || id <= readFrom || spoken[id] || !S.prefs().on) return;
    spoken[id] = true;
    var name = String(m.display_name || '').trim();
    S.say(String(m.message || ''), { who: name && name !== 'Vibe' ? name : '' });
  });

  paint();
  box.hidden = false;
})();
