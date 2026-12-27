'use strict';
(function () {
  var prompt = document.getElementById('oc-dm-call-confirm');
  if (!prompt) return;
  var form = prompt.querySelector('form'), call = form && form.querySelector('button');
  if (!call) return;
  var submitted = false;
  form.addEventListener('submit', function (event) {
    if (submitted) { event.preventDefault(); return; }
    submitted = true;
    call.disabled = true;
  });
  // Cross-origin parent pages may suppress the HTML autofocus attribute. Focus in
  // the Chat document, and do not restore this offer from the browser's back cache.
  call.focus();
  window.addEventListener('pagehide', function () { prompt.remove(); }, { once: true });
})();
