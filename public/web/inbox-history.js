/* One explicit earlier-page control for the widget and the visitor's support page. */
(function (root) {
  'use strict';
  root.OvInboxHistory = function (thread, fetchPage, render, scroller) {
    var button = thread.querySelector('[data-inbox-earlier]');
    if (!button) return { reset: function () {} };
    var row = button.parentElement, generation = 0, more = false, loading = false;
    function show(message) {
      row.hidden = !more; button.disabled = loading; button.textContent = message || 'Earlier messages';
    }
    function reset(value) { generation++; more = !!value; loading = false; show(); }
    button.addEventListener('click', async function () {
      if (!more || loading) return;
      var first = thread.querySelector('[data-id]');
      var before = first && Number(first.dataset.id);
      if (!(before > 0)) return;
      var gen = generation, focused = document.activeElement === button;
      loading = true; show('Loading earlier messages…');
      var error = false;
      try {
        var page = await fetchPage(before);
        if (gen !== generation) return;
        if (!page || !Array.isArray(page.messages)) { error = true; return; }
        var anchor = thread.querySelector('[data-id]');
        if (!anchor) return;
        var top = anchor.getBoundingClientRect().top, inserted = 0;
        page.messages.forEach(function (m) {
          if (m && Number(m.id) > 0 && Number(m.id) < before && render(m, anchor)) inserted++;
        });
        more = !!page.more;
        if (more && !inserted) error = true;
        var delta = anchor.getBoundingClientRect().top - top;
        if (scroller) scroller.scrollTop += delta; else if (delta) window.scrollBy(0, delta);
        if (!more && focused && (document.activeElement === button || document.activeElement === document.body)) { anchor.tabIndex = -1; anchor.focus({ preventScroll: true }); }
      } catch (_) { error = true; }
      finally { if (gen === generation) { loading = false; show(error ? 'Try earlier messages again' : null); if (more && focused && document.activeElement === document.body) button.focus({ preventScroll: true }); } }
    });
    return { reset: reset };
  };
})(window);
