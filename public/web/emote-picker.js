/* The network's emote picker in Global's composer (plan-chat-overhaul 12-16: "the network emote picker in Global's
   composer"). The button sits in the composer's row; the picker lists the network's emotes (OpenVibe's own and the
   custom ones marked global, GET /api/emotes/global) and a tap puts the code in the message. Nothing is inserted
   without a tap, and the picker closes on Escape or a tap outside it. */
(function () {
  'use strict';
  var form = document.getElementById('oc-compose');
  var input = document.getElementById('oc-input');
  if (!form || !input) return;
  // The shared composer (composer.js) has one Emoji button whose panel holds the same emotes, and 7TV, BTTV and FFZ under
  // their names: a second one below it only made the box twice as high (2026-12-26). This is for the plain box.
  if (form.__ovcComposer || form.querySelector('.ovt-c-tools')) return;
  var btn = document.getElementById('oc-emote-btn');
  var panel = null;

  // The picker's own look, in its own rules (the shared stylesheet is busy enough): the trigger and every choice are a
  // finger wide (44px), and a choice is a tile, not the message's inline emote.
  var CSS = [
    '.oc-compose-emote{display:inline-grid;place-items:center;width:44px;height:44px;flex:none;padding:0;border:0;border-radius:50%;background:transparent;color:var(--oc-muted);font-size:20px;line-height:1;cursor:pointer;}',
    '.oc-compose-emote:hover{background:var(--oc-panel-2);color:var(--oc-text);}',
    '.oc-emote-panel{position:absolute;z-index:60;left:10px;right:10px;bottom:calc(100% + 8px);max-height:min(56vh,320px);overflow:auto;padding:10px;border:1px solid var(--oc-line);border-radius:16px;background:var(--oc-bg);box-shadow:0 14px 34px rgba(0,0,0,.2);}',
    '.oc-emote-list{display:flex;flex-wrap:wrap;gap:4px;}',
    '.oc-emote-choice{display:grid;place-items:center;gap:2px;min-width:44px;min-height:44px;padding:4px 6px;border:0;border-radius:12px;background:transparent;color:var(--oc-text);cursor:pointer;}',
    '.oc-emote-choice:hover{background:var(--oc-panel-2);}',
    '.oc-emote-choice img{width:28px;height:28px;object-fit:contain;}',
    '.oc-emote-code{max-width:64px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:1.2;color:var(--oc-muted);}',
    '.oc-emote-panel .oc-muted{margin:4px 2px;}'
  ].join('');

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = String(text); return e; }

  // An emote's picture is either on Media (an https address of its own) or one of the network's own (/api/emotes/...).
  // The custom emotes live on Media, so an address that is not ours is drawn too, the way the messages draw them
  // (public/web/chat.js draws the same two kinds).
  function safeUrl(u) {
    var v = String(u || '');
    if (/^https:\/\//i.test(v)) return v;
    return /^\/api\/emotes\//.test(v) ? v : '';
  }

  function dress() {
    if (document.getElementById('oc-emote-picker-style')) return;
    var head = document.head;
    if (!head) return;
    var s = document.createElement('style');
    s.id = 'oc-emote-picker-style';
    s.textContent = CSS;
    head.append(s);
  }
  dress();
  // The panel sits over the composer, so the composer is what it is placed against.
  if (typeof window !== 'undefined' && window.getComputedStyle && window.getComputedStyle(form).position === 'static') form.style.position = 'relative';

  function close() {
    if (panel) { panel.remove(); panel = null; }
    full = null;
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  // How many characters the box takes: its own limit (Global's composer allows 500).
  function limit() {
    var a = input.getAttribute ? input.getAttribute('maxlength') : null;
    var n = a == null || a === '' ? NaN : parseInt(a, 10);
    if (!(n > 0)) {
      var p = Number(input.maxLength);
      n = p > 0 && p < 100000 ? p : 0;
    }
    return n;
  }

  // The code goes in whole and the draft never grows past the box's limit. Nothing the person wrote and did not
  // select is given up for it: a code that does not fit beside the draft is refused (null), and the picker says so.
  function fit(before, code, after) {
    var max = limit();
    if (!max) return { value: before + code + after, caret: before.length + code.length };
    if (before.length + code.length + after.length > max) return null;
    return { value: before + code + after, caret: before.length + code.length };
  }

  // A refused pick is said in the open picker (a polite status line), and the draft is left exactly as it was.
  var full = null;
  function refuse(code, left) {
    if (!panel) return;
    if (!full) {
      full = el('p', 'oc-muted oc-emote-full');
      full.setAttribute('role', 'status');
      full.setAttribute('aria-live', 'polite');
      panel.append(full);
    }
    full.textContent = 'No room for ' + code + ': it takes ' + code.length + ' characters and the message has '
      + Math.max(0, left) + ' left.';
  }

  // The composer listens for the box's input event (its Send light follows it), so a pick has to tell it.
  function tell() {
    var ev;
    try { ev = new Event('input', { bubbles: true }); } catch (e) { ev = null; }
    if (!ev || !input.dispatchEvent) return;
    try { input.dispatchEvent(ev); } catch (e) { /* nothing listens here */ }
  }

  function pick(code) {
    // A selection is replaced, not kept: the user highlights a word and picks an emote, and the
    // emote takes the place of the word. A caret (no selection) still inserts at the caret.
    var at = input.selectionStart == null ? input.value.length : input.selectionStart;
    var to = input.selectionEnd == null ? at : input.selectionEnd;
    if (to < at) to = at;
    var put = fit(input.value.slice(0, at), code, input.value.slice(to));
    if (!put) { refuse(code, limit() - (input.value.length - (to - at))); return; }   // the draft stays as it was
    input.value = put.value;
    tell();
    input.focus();
    try { input.setSelectionRange(put.caret, put.caret); } catch (e) { /* no selection */ }
    close();
  }

  // The network's global set has no size limit, so the panel draws a bounded number of tiles and says how many
  // are left out: an open picker may not build an unbounded page.
  var MAX_TILES = 200;

  function draw(emotes) {
    if (!panel) return;
    panel.textContent = '';
    full = null;
    if (!emotes || !emotes.length) {
      var none = el('p', 'oc-muted', 'No emotes yet.');
      panel.append(none);
      return;
    }
    var list = el('div', 'oc-emote-list');
    // The tiles that have a code: an entry without one is not an emote and may not take a tile's place.
    var usable = emotes.filter(function (e) { return String(e.code || ''); });
    usable.slice(0, MAX_TILES).forEach(function (e) {
      var code = String(e.code || '');
      var b = el('button', 'oc-emote-choice');
      b.type = 'button';
      b.setAttribute('aria-label', code);
      b.title = e.title ? String(e.title) : code;
      var url = safeUrl(e.url);
      if (url) { var img = el('img'); img.src = url; img.alt = code; img.loading = 'lazy'; img.width = Number(e.width) || 28; img.height = Number(e.height) || 28; b.append(img); }
      var label = el('span', 'oc-emote-code', code);
      b.append(label);
      b.addEventListener('click', function () { pick(code); });
      list.append(b);
    });
    panel.append(list);
    if (usable.length > MAX_TILES) {
      var more = el('p', 'oc-muted', 'and ' + (usable.length - MAX_TILES) + ' more');
      panel.append(more);
    }
  }

  function open() {
    if (panel) { close(); return; }
    panel = el('div', 'oc-emote-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Emotes');
    form.append(panel);
    if (btn) btn.setAttribute('aria-expanded', 'true');
    fetch('/api/emotes/global', { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) { draw(j && j.emotes); })
      .catch(function () { draw([]); });
  }

  if (!btn) {
    btn = el('button', 'oc-compose-emote');
    btn.type = 'button';
    btn.id = 'oc-emote-btn';
    btn.setAttribute('aria-label', 'Emotes');
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.setAttribute('aria-expanded', 'false');
    btn.textContent = '☺';
    var row = form.querySelector('.oc-compose-row');
    if (row) row.insertBefore(btn, input);
    else form.append(btn);
  }
  btn.addEventListener('click', open);
  // Escape closes the picker. The focus goes back to the button that opened it, but only when it was inside the
  // picker (a caret in the box stays in the box).
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape' || !panel) return;
    var inside = panel.contains(document.activeElement);
    close();
    if (inside && btn) btn.focus();
  });
  document.addEventListener('click', function (e) { if (panel && !panel.contains(e.target) && e.target !== btn) close(); });
})();
