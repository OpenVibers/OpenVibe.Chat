/* The Chat composer on the shared one (openvibe-shared 4.217.0, OpenVibeComposer.mount, preset chat): the room,
   conversation and global message boxes keep their form (action, socket submit, no-JS post) and become the shared
   box with its tools and Send. Add stays beside them where the place takes pictures. Without ov-composer.js the
   server's form is untouched. */
(function () {
  'use strict';
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan, { once: true }); else scan();
  function scan() {
    var C = window.OpenVibeComposer;
    if (C && C.mod && !C.__ovGlobalUpload) {
      C.__ovGlobalUpload = true;
      C.mod({
        id: 'chat-global-upload',
        match: function (box) { return box.hasAttribute('data-ovc-media') && box.getAttribute('data-ovc-scope') === 'global'; },
        upload: function (file, progress, signal) {
          var fd = new FormData(); fd.append('file', file, file.name);
          return fetch('/global/attachments', { method: 'POST', body: fd, credentials: 'same-origin', signal: signal })
            .then(function (r) { return r.json().then(function (d) { if (!r.ok) throw new Error(d.error || 'Could not upload the file.'); return d; }); });
        },
      });
    }
    Array.prototype.forEach.call(document.querySelectorAll('form[data-ovc-compose]'), upgrade);
    Array.prototype.forEach.call(document.querySelectorAll('form[data-ovc-compose]'), enterSends);
  }
  // Enter sends in every Chat box (Global, rooms, conversations, a stream's chat: Chat #1259 found the stream's did
  // not), and Shift+Enter makes a new line; a touch keyboard's Enter sends too. The person's send key is the shared
  // composer's (composer.prefs send_key): with mod-enter it keeps Enter for a new line and sends Ctrl/Cmd+Enter itself.
  // It and the page's own lists (the slash list, Chat's command list) take Enter at the box or the form's capture and
  // stop it there, so this one, listening last on the form, never hears it. Letters still being made (an input method,
  // isComposing, 229), a list still open on the box and a key the page already took never send.
  function enterSends(form) {
    if (!form || form.__ocEnterSends) return;
    form.__ocEnterSends = true;
    form.addEventListener('keydown', function (e) {
      var t = e.target;
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (!t || t.tagName !== 'TEXTAREA' || t.form !== form) return;
      if (t.getAttribute('aria-expanded') === 'true') return;
      e.preventDefault();
      // Enter is Send, so it waits while Send is closed: a conversation closes it while its last line is on its way
      // (two quick Enters stored the line twice), the shared box while the box is empty or a file uploads. requestSubmit()
      // alone does not ask the button.
      var send = form.querySelector('[data-ovt-send]') || form.querySelector('.oc-send') || form.querySelector('button[type="submit"]');
      if (send && send.disabled) return;
      if (form.requestSubmit) { form.requestSubmit(); return; }
      // Without requestSubmit (Safari before 16) the page still decides by its submit handlers: form.submit() alone skips
      // them, and a stream's chat, which sends over its socket, has no page to post to.
      if (form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))) form.submit();
    });
  }
  function upgrade(form) {
    if (!form || form.__ovcComposer || !window.OpenVibeComposer || !window.OpenVibeComposer.mount) return;
    var ta = form.querySelector('textarea');
    if (!ta) return;
    var add = form.querySelector('[data-oc-attach]');
    // 4.247.0 (plan §Z.9): a room's box sends the files it takes to Media's composer attachments as they are
    // picked (any video, picture, sound, PDF or text, at Media's limits) and puts their ids on the form. The
    // room's own server checks them with Media and keeps them with the message. A box that says nothing keeps
    // the plain upload.
    var media = form.hasAttribute('data-ovc-media');
    var c = window.OpenVibeComposer.mount(document.createElement('div'), {
      preset: 'chat', name: ta.name || 'message', maxLength: Number(ta.getAttribute('maxlength')) || 4000,
      placeholder: ta.placeholder || 'Write a message', label: ta.getAttribute('aria-label') || form.getAttribute('aria-label') || 'Message',
      tools: ['emoji'], media: !!media, maxFiles: media ? 4 : undefined,
    });
    if (!c) return;
    c.text.id = ta.id || 'oc-input';
    // The mounted form IS the box (not its children in the old one): api.edit() and its submit capture belong to
    // this form, so Enter saves an edit before the room's send handler hears it.
    c.form.id = form.id || 'oc-compose';
    c.form.className = 'oc-compose ovt-composer ovc-v2';
    c.form.dataset.preset = 'chat';
    c.form.dataset.ovcCompose = '';
    c.form.setAttribute('action', form.getAttribute('action') || '');
    if (form.hasAttribute('data-oc-guest')) c.form.setAttribute('data-oc-guest', '1');
    if (media && form.getAttribute('action') === '/send') c.form.setAttribute('data-ovc-scope', 'global');
    c.form.setAttribute('method', form.getAttribute('method') || 'post');
    Array.prototype.forEach.call(form.querySelectorAll('input[type="hidden"]'), function (h) { c.form.appendChild(h.cloneNode(true)); });
    if (add) { var tools = c.form.querySelector('.ovt-c-tools'); if (tools) tools.insertBefore(add, tools.firstChild); }
    c.form.__ovcComposer = c;
    if (form.parentNode) form.parentNode.replaceChild(c.form, form);
  }
  window.OVChatComposer = { scan: scan, upgrade: upgrade, enterSends: enterSends };
})();
