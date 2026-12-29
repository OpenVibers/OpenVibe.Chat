/* Room runs for the stand-alone and embedded Global feed. Never reads or subscribes to another room. */
(function (root) {
  'use strict';
  var mark = root.ovChatAiMark;
  if (!mark) return;
  function node(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }
  function originOf(card) {
    return { kind: 'room', owner: card.dataset.roomOwner || null, subject: card.dataset.roomSubject || null };
  }
  function lines(card) { return card.querySelector('.oc-global-room-lines'); }
  // The server's clock minus this one: the page's Server-Timing "clock" (a header, so the page's bytes and its ETag stay
  // the same) against the moment its response arrived here. 0 when there is none.
  function serverSkew() {
    try {
      var nav = performance.getEntriesByType('navigation')[0];
      var clock = nav && (nav.serverTiming || []).filter(function (t) { return t.name === 'clock'; })[0];
      var arrived = nav && nav.responseStart > 0 ? performance.timeOrigin + nav.responseStart : Date.now();
      return clock && clock.duration > 0 ? clock.duration - arrived : 0;
    } catch (e) { return 0; }
  }
  root.OvGlobalRoomFeed = function (feed) {
    var filter = document.getElementById('oc-global-filters');
    function cardOf(row) { return row && row.closest('.oc-global-room'); }
    // Ask 53: rooms where only AI viewers talk fold into one line. The server counted every room Global shows, not only
    // this page's (data-ai-heard: when a person last wrote in each room, on its clock, or "?" when not known; "*=?": a room
    // it does not list is not known either); from here on a line's stored author says person or AI viewer, never its text.
    var quietMs = Number(feed.dataset.aiQuiet) || 0;
    var skew = serverSkew();
    // listed: the rooms the server counted (a time, "?", or "0" for a page room it knows is quiet). A room it did not list
    // waits out unknownUntil whatever this page hears later: a late replay of an old person's line does not settle it.
    var people = new Map(), listed = new Set(), foldTimer = null, unknownUntil = 0;
    function keysOf(o) { return [o.owner && 'o' + o.owner, o.subject && 's' + o.subject].filter(Boolean); }
    function heard(o, until) {
      keysOf(o).forEach(function (k) { if (!(people.get(k) >= until)) people.set(k, until); });
    }
    function clientAt(ts) {
      var s = String(ts || ''), t = Date.parse(s.indexOf('T') > 0 ? s : s.replace(' ', 'T') + 'Z'), now = Date.now();
      return isFinite(t) ? Math.min(now, t - skew) : now;
    }
    String(feed.dataset.aiHeard || '').split(' ').forEach(function (pair) {
      var i = pair.lastIndexOf('='), at = pair.slice(i + 1), until;
      if (i < 1) return;
      until = at === '?' ? Date.now() + quietMs : Number(at) - skew + quietMs;
      if (pair.slice(0, i) === '*') { if (isFinite(until)) unknownUntil = until; return; }
      listed.add(pair.slice(0, i));
      if (isFinite(until) && !(people.get(pair.slice(0, i)) >= until)) people.set(pair.slice(0, i), until);
    });
    function foldLine() { return feed.querySelector(':scope > .oc-global-ai-fold'); }
    function foldOpen() { var line = foldLine(); return !!line && line.querySelector('details').open; }
    function isFolded(row) { var card = cardOf(row); return !!card && card.hasAttribute('data-ai-folded') && !foldOpen(); }
    function focusIn(card) {
      var to = card && card.querySelector('a.oc-global-room-link, .oc-global-room-toggle:not([hidden])');
      if (!to) {
        to = card || feed;
        if (!to.hasAttribute('tabindex')) to.setAttribute('tabindex', '-1');
      }
      to.focus({ preventScroll: true });
    }
    function fold() {
      if (!quietMs) return;
      var now = Date.now(), next = Infinity, rooms = new Set(), ai = new Set(), last = null;
      var cards = Array.from(feed.querySelectorAll(':scope > .oc-global-room'));
      var roomOf = function (card) { return card.dataset.roomOwner || card.dataset.roomSubject; };
      cards.forEach(function (card) { if (card.querySelector('.oc-msg[data-ai]')) ai.add(roomOf(card)); });
      cards.forEach(function (card) {
        var keys = keysOf(originOf(card));
        // A room the server did not list had no person within the quiet while, unless it said it could not know ("*=?").
        var floor = keys.some(function (k) { return listed.has(k); }) ? 0 : unknownUntil;
        var until = Math.max.apply(null, [floor].concat(keys.map(function (k) { return people.get(k) || 0; })));
        if (until > now) next = Math.min(next, until);
        var folded = until <= now && ai.has(roomOf(card));
        card.toggleAttribute('data-ai-folded', folded);
        if (folded) { rooms.add(roomOf(card)); last = card; }
      });
      var line = foldLine();
      if (!last) {
        if (line) {
          // The last room came out while the line had focus: focus goes to that room (it sits just before the line),
          // not to the page's start.
          var had = line.contains(document.activeElement), out = line.previousElementSibling;
          line.remove();
          if (had) focusIn(out && out.classList.contains('oc-global-room') ? out : null);
        }
      }
      else {
        if (!line) {
          line = node('li', 'oc-global-ai-fold');
          line.appendChild(node('details')).appendChild(node('summary', 'oc-global-ai-fold-toggle'));
        }
        var summary = line.querySelector('summary'), focused = summary === document.activeElement;
        var text = rooms.size + (rooms.size === 1 ? ' room' : ' rooms') + ' with AI viewers';
        if (summary.textContent !== text) summary.textContent = text;
        if (last.nextElementSibling !== line) { last.after(line); if (focused) summary.focus({ preventScroll: true }); }
      }
      clearTimeout(foldTimer);
      if (next < Infinity) foldTimer = setTimeout(fold, next - now + 50);
    }
    function update(card) {
      var list = lines(card);
      var disclosure = card.querySelector(':scope > .oc-global-room-disclosure');
      var restoreFocus = disclosure && disclosure.querySelector('summary') === document.activeElement;
      if (disclosure) {
        card.toggleAttribute('data-expanded', disclosure.open);
        list.append.apply(list, Array.from(lines(disclosure).children));
        disclosure.remove();
      }
      var rows = Array.from(list.querySelectorAll(':scope > .oc-msg'));
      if (!rows.length) { card.remove(); return; }
      var off = document.documentElement.classList.contains('oc-admin-rows-off');   // an admin's view choice (chat-shell.js)
      var items = rows.filter(function (row) { return !row.classList.contains('oc-hidden-line') && !(off && row.classList.contains('oc-held')); });
      var label = card.dataset.roomLabel + '’s room';
      var tag = list.querySelector('.oc-global-room-link');
      var subject = card.dataset.roomSubject;
      if (items.length) {
        if (!tag || (tag.tagName === 'A') !== !!subject) {
          if (tag) tag.remove();
          tag = node(subject ? 'a' : 'span', 'oc-global-room-link');
        }
        if (subject) {
          tag.href = 'https://openvibe.live/u/' + subject;
          tag.target = '_blank';
          tag.rel = 'noopener';
        }
        if (tag.textContent !== 'in ' + label) tag.textContent = 'in ' + label;
        if (tag.parentNode !== items[0]) items[0].appendChild(tag);
      } else if (tag) tag.remove();

      var showToggle = items.length > 2;
      if (!showToggle) delete card.dataset.expanded;
      var expanded = card.hasAttribute('data-expanded');
      var fade = expanded ? null : items[2];
      var hidden = new Set(expanded ? [] : items.slice(3));
      rows.forEach(function (row) {
        row.hidden = hidden.has(row);
        row.classList.toggle('oc-global-room-fade', row === fade);
      });
      // A "N hidden lines" pill below the faded row belongs to the folded part: it waits there until the run opens
      // (shown, it sat loose under the fade and revealed a line that stayed folded away).
      var folded = false;
      Array.prototype.forEach.call(list.children, function (n) {
        if (n === fade) folded = true;
        else if (n.classList.contains('oc-hidden-row')) n.hidden = folded;
      });
      var toggle = card.querySelector('.oc-global-room-toggle');
      if (!toggle && showToggle) {
        toggle = node('button', 'oc-global-room-toggle');
        toggle.type = 'button';
        card.appendChild(toggle);
      }
      if (toggle) {
        toggle.hidden = !showToggle;
        toggle.setAttribute('aria-expanded', String(expanded));
        var text = expanded ? 'Show less' : '+' + (items.length - 2) + ' more from ' + label;
        if (toggle.textContent !== text) toggle.textContent = text;
        if (restoreFocus && showToggle) toggle.focus({ preventScroll: true });
      }
    }
    function setExpanded(card, expanded, animate) {
      var list = lines(card);
      var motion = document.documentElement.dataset.ovMotion;
      var duration = !animate || motion === 'off' ? 0 : motion === 'reduced' ? 120 : 240;
      var previous = list.getBoundingClientRect().height;
      list.__roomAnimation?.cancel();
      card.toggleAttribute('data-expanded', expanded);
      update(card);
      var height = list.getBoundingClientRect().height;
      if (duration && previous !== height) {
        list.__roomAnimation = list.animate([
          { height: previous + 'px', overflow: 'hidden' },
          { height: height + 'px', overflow: 'hidden' },
        ], { duration: duration, easing: 'ease-out' });
      }
    }
    function fill(card, origin, label) {
      card.dataset.roomOwner = origin.owner || '';
      card.dataset.roomSubject = origin.subject || '';
      if (label) card.dataset.roomLabel = label;
    }
    function make(origin) {
      var card = node('li', 'oc-global-room');
      card.appendChild(node('ol', 'oc-global-room-lines'));
      fill(card, origin, origin.label);
      return card;
    }
    function visualAnchor(row) {
      var card = cardOf(row);
      if (isFolded(row)) return foldLine();
      return card && (row.hidden || row.classList.contains('oc-global-room-fade') || row.classList.contains('oc-hidden-line'))
        ? card.querySelector('.oc-global-room-toggle:not([hidden])') || card : row;
    }
    function reveal(row) {
      var card = cardOf(row);
      if (isFolded(row)) foldLine().querySelector('details').open = true;
      if (card && (row.hidden || row.classList.contains('oc-global-room-fade') || card.querySelector('.oc-global-room-toggle:not([hidden])'))) {
        setExpanded(card, true, false);
      }
    }
    function isNoise(row) {
      return !row.hasAttribute('data-id') && !row.classList.contains('oc-global-room');
    }
    function combine(a, b) {
      return { owner: a.owner || b.owner, subject: a.subject || b.subject };
    }
    function render(message, renderRow) {
      if (!message || message.is_deleted) return null;
      var origin = mark.classifyGlobalRoomOrigin(message);
      if (!origin) return null;
      var row = renderRow(message, origin.kind === 'room' && message.message_type !== 'channel-sound');
      if (origin.kind === 'room') {
        if (message.message_type === 'channel-sound') row.dataset.roomAnnouncement = '';
        else row.__roomOrigin = origin;
        // A person's line brings the room out of the fold, and keeps it out for the quiet while.
        if ((message.message_type || 'chat') === 'chat' && !mark.isMessage(message)) heard(origin, clientAt(message.timestamp) + quietMs);
      }
      if (mark.isMessage(message)) {
        row.dataset.ai = '1';
        row.dataset.roomAi = String(message.username || message.anon_id || '').trim().toLowerCase();
      }
      return row;
    }
    function tail(row) {
      var origin = row.__roomOrigin;
      if (!origin) { feed.appendChild(row); return; }
      var last = feed.lastElementChild;
      while (last && isNoise(last)) last = last.previousElementSibling;
      var current = last && last.classList.contains('oc-global-room') ? originOf(last) : null;
      if (mark.canGroupRoomMessages(current, origin)) {
        fill(last, combine(current, origin), origin.label);
      } else {
        last = make(origin);
        feed.appendChild(last);
      }
      lines(last).appendChild(row);
    }
    function older(rows, anchor) {
      if (!rows.length) return;
      // Prepend at a shared boundary without replacing the existing run or its focused controls.
      var before = cardOf(anchor) || anchor || feed.querySelector('#oc-history-state')?.nextSibling || feed.firstChild;
      var current = null, currentOrigin = null;
      rows.forEach(function (row) {
        var origin = row.__roomOrigin;
        if (!origin) { feed.insertBefore(row, before); current = currentOrigin = null; return; }
        if (!mark.canGroupRoomMessages(currentOrigin, origin)) {
          current = make(origin);
          currentOrigin = origin;
          feed.insertBefore(current, before);
        } else {
          currentOrigin = { kind: 'room', ...combine(currentOrigin, origin) };
          fill(current, currentOrigin, origin.label);
        }
        lines(current).appendChild(row);
      });
      if (current && before && before.classList.contains('oc-global-room')) {
        var newest = originOf(before);
        if (mark.canGroupRoomMessages(currentOrigin, newest)) {
          lines(current).querySelector('.oc-global-room-link')?.remove();
          lines(before).prepend.apply(lines(before), Array.from(lines(current).children));
          fill(before, combine(newest, currentOrigin));
          current.remove();
        }
      }
    }
    function refresh() {
      Array.prototype.forEach.call(feed.querySelectorAll(':scope > .oc-global-room'), update);
      fold();
    }
    feed.addEventListener('click', function (e) {
      var row = e.target.closest('.oc-global-room-fade');
      var toggle = e.target.closest('button.oc-global-room-toggle');
      var card = cardOf(row || toggle);
      if (!card) return;
      e.preventDefault();
      setExpanded(card, !card.hasAttribute('data-expanded'), true);
    }, true);
    feed.addEventListener('focusin', function (e) {
      var row = e.target.closest('.oc-global-room-fade');
      if (row) reveal(row);
    });
    var message = new URLSearchParams(location.search).get('message');
    if (message && /^\d{1,15}$/.test(message)) {
      window.addEventListener('load', function () {
        reveal(feed.querySelector('[data-id="' + message + '"]'));
      }, { once: true });
    }
    if (filter) {
      filter.hidden = false;
      filter.addEventListener('click', function (e) {
        var btn = e.target.closest('button[data-room-filter]');
        if (!btn || !filter.contains(btn)) return;
        feed.dataset.roomFilter = btn.dataset.roomFilter;
        filter.querySelectorAll('button[data-room-filter]').forEach(function (x) { x.setAttribute('aria-pressed', String(x === btn)); });
      });
    }
    document.addEventListener('oc-admin-rows', refresh);
    fold();
    return { render: render, tail: tail, older: older, refresh: refresh, cardOf: cardOf, visualAnchor: visualAnchor, reveal: reveal, isFolded: isFolded };
  };
})(window);
