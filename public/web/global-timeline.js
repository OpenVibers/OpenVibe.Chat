/* The Global overview & timeline, mounted by Chat on its own page and in its embeds. */
(function () {
  'use strict';
  function flashRow(row) {
      const pending = flashRow.pending || (flashRow.pending = new WeakMap());
      const previous = pending.get(row);
      if (previous) previous();
      else row.classList.remove('oc-flash');
      if (document.documentElement.getAttribute('data-ov-motion') === 'off') return;
      let timer;
      function clear(event) {
          if (event && (event.target !== row || event.animationName !== 'ocFlash')) return;
          // A jump can restart the animation before the old cancellation event arrives.
          if (event && row.getAnimations().some(a => a.animationName === 'ocFlash' && (a.pending || a.playState === 'running'))) return;
          clearTimeout(timer);
          row.classList.remove('oc-flash');
          row.removeEventListener('animationend', clear);
          row.removeEventListener('animationcancel', clear);
          pending.delete(row);
      }
      void row.offsetWidth;
      pending.set(row, clear);
      row.addEventListener('animationend', clear);
      row.addEventListener('animationcancel', clear);
      row.classList.add('oc-flash');
      // Folded rows can stop painting without delivering an animation event. Never keep their flash class.
      timer = setTimeout(clear, 1800);
  }
  var message = new URLSearchParams(location.search).get('message');
  if (message && /^\d{1,15}$/.test(message)) {
    window.addEventListener('load', function () {
      var row = document.querySelector('#oc-feed [data-id="' + message + '"]');
      if (!row) return;
      var group = row.closest('.oc-global-room > details');
      if (group) group.open = true;
      flashRow(row);
      row.scrollIntoView({ block: 'center' });
    }, { once: true });
  }
  // Switch whole text entries, never pan across a line. Calm uses discrete,
  // slower turns. Off and the OS reduce preference hold the current entry.
  document.querySelectorAll('[data-oc-quiet]').forEach(function (quiet) {
    var entries = Array.from(quiet.querySelectorAll('[data-oc-quiet-entry]'));
    if (entries.length < 2) return;
    var reduce = matchMedia('(prefers-reduced-motion: reduce)');
    var index = 0, nextToday = 1, turn, pointer = false;
    var hasMood = entries[0].querySelector('.oc-global-dayline-label').textContent === 'Mood';
    function schedule() {
      clearTimeout(turn);
      var motion = document.documentElement.dataset.ovMotion;
      if (motion === 'off' || reduce.matches || document.hidden || pointer || quiet.contains(document.activeElement)) return;
      turn = setTimeout(function () {
        entries[index].hidden = true;
        if (hasMood) {
          if (index === 0) { index = nextToday; nextToday = (nextToday % (entries.length - 1)) + 1; }
          else index = 0;
        } else index = (index + 1) % entries.length;
        entries[index].hidden = false;
        schedule();
      }, motion === 'reduced' ? 15000 : 8000);
    }
    quiet.addEventListener('pointerenter', function () { pointer = true; schedule(); });
    quiet.addEventListener('pointerleave', function () { pointer = false; schedule(); });
    quiet.addEventListener('focusin', schedule);
    quiet.addEventListener('focusout', function () { setTimeout(schedule, 0); });
    document.addEventListener('visibilitychange', schedule);
    reduce.addEventListener('change', schedule);
    new MutationObserver(schedule).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ov-motion'] });
    schedule();
  });
  var dialog = document.getElementById('oc-global-timeline');
  if (!dialog || typeof dialog.showModal !== 'function') return;
  var form = dialog.querySelector('form');
  var list = dialog.querySelector('ol');
  var status = dialog.querySelector('[role=status]');
  var more = dialog.querySelector('[data-timeline-more]');
  var overview = dialog.querySelector('[data-timeline-overview]');
  var topics = dialog.querySelector('[data-timeline-topics]');
  var topic = '';
  var offset = 0;
  var cursor;
  var opener, before, pending, timer, gesture;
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
  function showOverview(value) {
    overview.textContent = value && typeof value.text === 'string' ? value.text : '';
    overview.hidden = !overview.textContent;
    var labels = Array.isArray(value && value.topics) ? value.topics.slice(0, 8)
      .map(function (item) { return item && item.label; })
      .filter(function (label) { return typeof label === 'string' && label; }) : [];
    var existing = Array.from(topics.querySelectorAll('[data-topic]')).map(function (chip) { return chip.dataset.topic; });
    if (existing.length !== labels.length || existing.some(function (label, i) { return label !== labels[i]; })) {
      var focused = topics.contains(document.activeElement) && document.activeElement.dataset.topic;
      topics.replaceChildren();
      var focusTarget;
      labels.forEach(function (label) {
        var chip = text('button', label, topics.appendChild(document.createElement('li')));
        chip.type = 'button';
        chip.dataset.topic = label;
        if (label === focused) focusTarget = chip;
      });
      if (focused && dialog.open) (focusTarget || form.querySelector('[name=q]')).focus();
    }
    topics.hidden = !labels.length;
    setPressedTopic();
    return labels;
  }
  function setPressedTopic() {
    topics.querySelectorAll('[data-topic]').forEach(function (chip) {
      chip.setAttribute('aria-pressed', String(chip.dataset.topic === topic));
    });
  }
  function query(withOverview) {
    var params = new URLSearchParams(new FormData(form));
    params.set('view', 'browser');
    if (withOverview) params.set('overview', '1');
    if (topic) params.set('topic', topic);
    if (cursor) params.set('cursor', cursor);
    else params.set('offset', offset);
    var period = params.get('period');
    var day = opener && opener.dataset.timelineDay;
    if (period === 'today' && /^\d{4}-\d{2}-\d{2}$/.test(day || '')) {
      var utc = Date.parse(day + 'T00:00:00Z');
      params.set('since', utc); params.set('before', utc + 86400000);
    } else if (period) {
      var start = new Date();
      start.setHours(0, 0, 0, 0);
      if (period === 'yesterday') params.set('before', start.getTime());
      start.setDate(start.getDate() - Number({ today: 0, yesterday: 1, week: 6, month: 29 }[period]));
      params.set('since', start.getTime());
    }
    params.delete('period');
    return params;
  }
  async function load(reset, allowRestart = true) {
    if (pending) pending.abort();
    if (reset) { offset = 0; cursor = null; seen.clear(); list.replaceChildren(); }
    var request = pending = new AbortController();
    var first = reset || !seen.size;
    more.hidden = true;
    status.textContent = 'Loading timeline…';
    try {
      var result, events;
      // The server may need several bounded scans for popular or sparsely
      // filtered history. Don't pretend an unfinished search found no matches.
      for (var scan = 0; scan < 4; scan++) {
        var response = await fetch('/api/chat/ai/timeline?' + query(first), { signal: request.signal, cache: 'no-store' });
        if (request.signal.aborted || !dialog.open) return;
        if (response.status === 409 && cursor) {
          if (allowRestart) { refresh(false); return; }
          cursor = null;
          offset = 0;
          throw new Error('Timeline changed');
        }
        if (response.status === 422) {
          var issue = await response.json();
          if (request.signal.aborted || !dialog.open) return;
          if (first) showOverview(null);
          status.textContent = issue.error || 'Choose a shorter period or narrower filters.';
          return;
        }
        if (!response.ok) throw new Error('Timeline unavailable');
        result = await response.json();
        if (request.signal.aborted || !dialog.open) return;
        if (!Array.isArray(result.events)) throw new Error('Invalid timeline');
        events = result.events.slice(0, 60);
        if (events.length || !result.scanning || !result.hasMore || typeof result.nextCursor !== 'string') break;
        cursor = result.nextCursor;
      }
      if (first) {
        var labels = showOverview(result.overview);
        if (topic && !labels.includes(topic)) {
          topic = '';
          refresh();
          return;
        }
      }
      events.forEach(function (event) {
        if (seen.has(event.id)) return;
        seen.add(event.id);
        addEvent(event);
      });
      var nextOffset = Number.isSafeInteger(result.nextOffset) ? result.nextOffset : offset + events.length;
      cursor = typeof result.nextCursor === 'string' ? result.nextCursor : null;
      more.hidden = !result.hasMore || (!cursor && nextOffset <= offset);
      more.textContent = result.scanning && !events.length ? 'Keep looking' : 'Load more moments';
      offset = nextOffset;
      status.textContent = seen.size ? '' : !more.hidden && result.scanning ? 'Still looking through history.' : 'No moments match.';
    } catch (error) {
      if (request.signal.aborted || !dialog.open) return;
      if (first) showOverview(null);
      status.textContent = 'Could not load the timeline.';
      more.hidden = false;
      more.textContent = 'Try again';
    }
  }
  function refresh(allowRestart = true) {
    clearTimeout(timer);
    more.textContent = 'Load more moments';
    load(true, allowRestart);
  }
  function open(event) {
    event.preventDefault();
    event.stopPropagation();
    if (dialog.open) return;
    opener = event.currentTarget;
    before = document.activeElement;
    if (opener.dataset.timelineDay) { form.reset(); form.elements.period.value = 'today'; }
    topic = '';
    showOverview(null);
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
  topics.addEventListener('click', function (event) {
    var button = event.target.closest('[data-topic]');
    if (!button || !topics.contains(button)) return;
    topic = topic === button.dataset.topic ? '' : button.dataset.topic;
    setPressedTopic();
    refresh();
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
    // The close event runs a task after the dialog shut, when the browser has already put focus back where it was
    // before the dialog opened (not on the opener after a pointer press that did not focus it). Hand focus to the
    // opener from there or from nowhere, but never take it from where the person has moved it since.
    var active = document.activeElement;
    var restored = !active || active === document.body || active === before || dialog.contains(active) || !active.getClientRects().length;
    before = null;
    if (restored && opener && opener.getClientRects().length) opener.focus();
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
