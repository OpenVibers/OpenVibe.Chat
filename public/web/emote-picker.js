/* The network's emote picker in Global's composer (plan-chat-overhaul 12-16: "the network emote picker in Global's
   composer"). The button sits in the composer's row; the picker lists the network's emotes (OpenVibe's own and the
   custom ones marked global, GET /api/emotes/global) and a tap puts the code in the message. Nothing is inserted
   without a tap, and the picker closes on Escape or a tap outside it. */
(function () {
  'use strict';
  var form = document.getElementById('oc-compose');
  var input = document.getElementById('oc-input');
  if (!form || !input) return;
  var btn = document.getElementById('oc-emote-btn');
  var panel = null;

  function el(tag, cls) { var e = document.createElement(tag); if (cls) e.className = cls; return e; }

  function safeUrl(u) {
    var v = String(u || '');
    return v.charAt(0) === '/' && v.indexOf('//') !== 0 ? v : '';
  }

  function close() {
    if (panel) { panel.remove(); panel = null; }
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function pick(code) {
    // A selection is replaced, not kept: the user highlights a word and picks an emote, and the
    // emote takes the place of the word. A caret (no selection) still inserts at the caret.
    var at = input.selectionStart == null ? input.value.length : input.selectionStart;
    var to = input.selectionEnd == null ? at : input.selectionEnd;
    if (to < at) to = at;
    var before = input.value.slice(0, at), after = input.value.slice(to);
    input.value = before + code + after;
    input.focus();
    try { input.setSelectionRange(before.length + code.length, before.length + code.length); } catch (e) { /* no selection */ }
    close();
  }

  function draw(emotes) {
    if (!panel) return;
    panel.textContent = '';
    if (!emotes || !emotes.length) {
      var none = el('p', 'oc-muted', 'No emotes yet.');
      panel.append(none);
      return;
    }
    var list = el('div', 'oc-emote-list');
    emotes.forEach(function (e) {
      var code = String(e.code || '');
      if (!code) return;
      var b = el('button', 'oc-emote');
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
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && panel) close(); });
  document.addEventListener('click', function (e) { if (panel && !panel.contains(e.target) && e.target !== btn) close(); });
})();
