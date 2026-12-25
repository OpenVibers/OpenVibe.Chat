/* A chat.embed@1 agent-run card follows its owner-authorized AG-UI stream through Network. */
(function (root) {
  'use strict';
  function token() {
    var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || '');
    return m ? decodeURIComponent(m[1]) : null;
  }
  var loading = null;
  function shared() {
    if (root.OpenVibeAgentSession) return Promise.resolve(true);
    if (loading) return loading;
    loading = new Promise(function (resolve) {
      var script = document.createElement('script'); script.src = '/shared/agent-session.js'; script.async = true;
      script.onload = function () { resolve(!!root.OpenVibeAgentSession); };
      script.onerror = function () { resolve(false); };
      document.head.appendChild(script);
    });
    return loading;
  }
  // Removing a message, replacing a reply or hiding its preview can detach a whole
  // subtree. A quiet stream (or a finished one) may never wake up to notice.
  var cards = new Map();
  var removals = new MutationObserver(function (changes) {
    if (!changes.some(function (change) { return change.removedNodes.length; })) return;
    cards.forEach(function (stop, host) { if (!host.isConnected) stop(); });
  });
  function mountAll(from) {
    Array.prototype.forEach.call((from || document).querySelectorAll('.oc-agent-run:not([data-mounted])'), function (host) {
      host.dataset.mounted = '1';
      var bearer = token(), runUrl = host.dataset.ovRunUrl, eventsUrl = host.dataset.ovEventsUrl;
      if (!bearer || !/^https:\/\/openvibe\.network\/api\/frame\/(?:codes-runs|agent-runs\/actor)\/tsk_[0-9A-HJKMNP-TV-Z]{26}(?:~[1-9][0-9]*)?$/.test(runUrl || '') || eventsUrl !== runUrl + '/events') return;
      shared().then(function (ready) {
        if (!ready || !host.isConnected) return;
        return fetch(runUrl, { credentials: 'omit', headers: { Authorization: 'Bearer ' + bearer, Accept: 'application/json' } }).then(function (r) { return r.ok ? r.json() : null; }).then(function (run) {
          if (!run || !host.isConnected) return;
          var link = host.querySelector('a'), href = link && link.href;
          var view = root.OpenVibeAgentSession.mount(host, { mode: 'card', href: href, title: run.title || host.dataset.ovRunTitle, status: run.status || 'running' });
          var last = 0, retry, controller = new AbortController();
          function stop() {
            if (controller.signal.aborted) return;
            cards.delete(host);
            if (!cards.size) removals.disconnect();
            clearTimeout(retry);
            controller.abort();
            view.destroy();
            delete host.dataset.mounted;
            if (link) host.appendChild(link);
          }
          if (!cards.size) removals.observe(document, { childList: true, subtree: true });
          cards.set(host, stop);
          function reconnect() {
            if (!controller.signal.aborted && host.isConnected && /running|queued|placed/.test(run.status || '')) retry = setTimeout(follow, 1500);
          }
          function follow() {
            if (controller.signal.aborted) return;
            if (!host.isConnected) { stop(); return; }
            return fetch(eventsUrl, { credentials: 'omit', signal: controller.signal, headers: { Authorization: 'Bearer ' + bearer, Accept: 'text/event-stream', 'Last-Event-ID': String(last) } }).then(function (r) {
              if (controller.signal.aborted || !r.ok || !r.body) return;
              var reader = r.body.getReader(), decoder = new TextDecoder(), buffer = '', done = false;
              function read() { return reader.read().then(function (part) {
                if (part.done || controller.signal.aborted) return;
                if (!host.isConnected) { stop(); return; }
                buffer = (buffer + decoder.decode(part.value, { stream: true })).replace(/\r\n/g, '\n');
                var cut;
                while ((cut = buffer.indexOf('\n\n')) !== -1) {
                  var frame = buffer.slice(0, cut); buffer = buffer.slice(cut + 2);
                  var id = /^id: *(\d+)$/m.exec(frame);
                  var data = frame.split('\n').filter(function (line) { return line.indexOf('data:') === 0; }).map(function (line) { return line.slice(5).trimStart(); }).join('\n');
                  if (id) last = Number(id[1]);
                  if (data) try { var event = JSON.parse(data); view.push(event); if (event.type === 'RUN_FINISHED' || event.type === 'RUN_ERROR') done = true; } catch (err) { /* one malformed event is skipped */ }
                }
                return read();
              }); }
              return read().then(function () { if (!done) reconnect(); });
            }).catch(reconnect);
          }
          follow();
        });
      }).catch(function () { /* the link remains available */ });
    });
  }
  root.OpenVibeAgentRunCards = { mountAll: mountAll };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { mountAll(document); });
  else mountAll(document);
})(window);
