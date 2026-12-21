/* The Global overview & timeline, mounted by Chat on its own page and in its embeds. */
(function () {
  'use strict';
  var message = new URLSearchParams(location.search).get('message');
  if (message && /^\d{1,15}$/.test(message)) {
    window.addEventListener('load', function () {
      var row = document.querySelector('#oc-feed [data-id="' + message + '"]');
      if (!row) return;
      var group = row.closest('.oc-global-room > details');
      if (group) group.open = true;
      row.classList.add('oc-flash');
      row.scrollIntoView({ block: 'center' });
    }, { once: true });
  }
  var dialog = document.getElementById('oc-global-timeline');
  if (!dialog || typeof dialog.showModal !== 'function') return;
  var form = dialog.querySelector('form');
  var list = dialog.querySelector('ol');
  var status = dialog.querySelector('[role=status]');
  var more = dialog.querySelector('[data-timeline-more]');
  var topic = '';
  var offset = 0;
  var cursor;
  var opener, pending, timer, gesture;
  var seen = new Set();

  function text(tag, value, parent) {
    var node = document.createElement(tag);
    node.textContent = value;
    parent.append(node);
    return node;
  }
  function addEvent(event) {
    var row = list.appendChild(document.createElement('li'));
    var meta = row.appendChild(document.createElement('div'));
    meta.className = 'oc-timeline-meta';
    var date = new Date(String(event.ts).replace(' ', 'T') + 'Z');
    if (!isNaN(date)) {
      var time = text('time', date.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }), meta);
      time.dateTime = date.toISOString();
    }
    if (event.person) text('span', event.person, meta);
    if (event.messages > 0) text('span', event.messages + (event.messages === 1 ? ' message' : ' messages'), meta);
    var href = event.href;
    if (typeof href === 'string' && (/^\/\?message=\d+$/.test(href) || /^https:\/\/openvibe\.(?:live|video)\//.test(href))) {
      var link = row.appendChild(document.createElement('a'));
      link.setAttribute('href', href);
      if (href.startsWith('https:')) { link.target = '_blank'; link.rel = 'noopener'; }
      text('strong', event.label, link);
    } else text('strong', event.label, row);
    if (event.detail) text('p', event.detail, row);
  }
  function query() {
    var params = new URLSearchParams(new FormData(form));
    params.set('view', 'browser');
    if (topic) params.set('topic', topic);
    if (cursor) params.set('cursor', cursor);
    else params.set('offset', offset);
    var period = params.get('period');
    if (period) {
      var start = new Date();
      start.setHours(0, 0, 0, 0);
      if (period === 'yesterday') params.set('before', start.getTime());
      start.setDate(start.getDate() - Number({ today: 0, yesterday: 1, week: 6, month: 29 }[period]));
      params.set('since', start.getTime());
    }
    params.delete('period');
    return params;
  }
  async function load(reset) {
    if (pending) pending.abort();
    if (reset) { offset = 0; cursor = null; seen.clear(); list.replaceChildren(); }
    var request = pending = new AbortController();
    more.hidden = true;
    status.textContent = 'Loading timeline…';
    try {
      var response = await fetch('/api/chat/ai/timeline?' + query(), { signal: request.signal });
      if (response.status === 409 && cursor && !request.signal.aborted) {
        refresh();
        return;
      }
      if (!response.ok) throw new Error('Timeline unavailable');
      var result = await response.json();
      if (request.signal.aborted) return;
      var events = Array.isArray(result.events) ? result.events.slice(0, 60) : [];
      events.forEach(function (event) {
        if (seen.has(event.id)) return;
        seen.add(event.id);
        addEvent(event);
      });
      var nextOffset = Number.isSafeInteger(result.nextOffset) ? result.nextOffset : offset + events.length;
      cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null;
      more.hidden = !result.hasMore || (!cursor && nextOffset <= offset);
      offset = nextOffset;
      status.textContent = seen.size ? '' : 'No moments match.';
    } catch (error) {
      if (request.signal.aborted) return;
      status.textContent = 'Could not load the timeline.';
      more.hidden = false;
      more.textContent = 'Try again';
    }
  }
  function refresh() {
    clearTimeout(timer);
    more.textContent = 'Load more moments';
    load(true);
  }
  function open(event) {
    event.preventDefault();
    event.stopPropagation();
    if (dialog.open) return;
    opener = event.currentTarget;
    dialog.showModal();
    refresh();
  }
  document.querySelectorAll('[data-oc-ticker], details.oc-insight > summary').forEach(function (button) {
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-controls', dialog.id);
    button.addEventListener('click', open, true);
  });
  form.addEventListener('submit', function (event) { event.preventDefault(); refresh(); });
  form.addEventListener('input', function (event) {
    if (!event.target.matches('input')) return;
    clearTimeout(timer);
    timer = setTimeout(refresh, 250);
  });
  form.addEventListener('change', function (event) { if (event.target.matches('select')) refresh(); });
  dialog.querySelectorAll('[data-topic]').forEach(function (button) {
    button.addEventListener('click', function () {
      topic = topic === button.dataset.topic ? '' : button.dataset.topic;
      dialog.querySelectorAll('[data-topic]').forEach(function (chip) {
        chip.setAttribute('aria-pressed', String(chip.dataset.topic === topic));
      });
      refresh();
    });
  });
  more.addEventListener('click', function () { more.textContent = 'Load more moments'; load(false); });
  dialog.querySelector('[data-timeline-close]').addEventListener('click', function () { dialog.close(); });
  var backdropDown = false;
  dialog.addEventListener('pointerdown', function (event) { backdropDown = event.target === dialog; });
  dialog.addEventListener('click', function (event) {
    // The backdrop targets the dialog. Its padded interior is a separate element.
    if (backdropDown && event.target === dialog) dialog.close();
    backdropDown = false;
  });
  dialog.addEventListener('close', function () {
    if (dialog.open) return;
    clearTimeout(timer);
    if (pending) pending.abort();
    if (opener && opener.getClientRects().length) opener.focus();
  });
  var handle = dialog.querySelector('[data-timeline-swipe]');
  handle.addEventListener('pointerdown', function (event) {
    if (event.pointerType !== 'touch') return;
    gesture = { id: event.pointerId, y: event.clientY, x: event.clientX };
    if (event.isTrusted) handle.setPointerCapture(event.pointerId);
  });
  handle.addEventListener('pointercancel', function () { gesture = null; });
  handle.addEventListener('pointerup', function (event) {
    if (gesture && gesture.id === event.pointerId && event.clientY - gesture.y >= 70 &&
        Math.abs(event.clientX - gesture.x) < event.clientY - gesture.y) dialog.close();
    gesture = null;
  });
})();
