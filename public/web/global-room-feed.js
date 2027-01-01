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
  function lines(card) { return card.querySelector(':scope > .oc-global-room-lines'); }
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
    var people = new Map(), listed = new Set(), foldTimer = null, unknownUntil = 0, regroup = false;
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
    // 12-31 (the owner: "show latest message from that room … better use of space"): a run of three or more lines is one
    // row, the newest whole (three lines of text at most) with a stack's edge under it, and one slim line: the faces of
    // who wrote before it and how many. Pressed, the earlier lines unfold above the newest, which stays where it is.
    function motion() {
      var m = document.documentElement.dataset.ovMotion;
      return m === 'off' ? 0 : m === 'reduced' ? 0.35 : 1;
    }
    function scroller() {
      return /auto|scroll/.test(getComputedStyle(feed).overflowY) ? feed : document.scrollingElement || document.documentElement;
    }
    function onScreen(n) {
      var r = n.getBoundingClientRect(), box = scroller() === feed ? feed.getBoundingClientRect() : { top: 0, bottom: innerHeight };
      return r.height > 0 && r.bottom > box.top && r.top < box.bottom;
    }
    function topOf(card) { return card.querySelector('.oc-global-room-lines > [data-room-top]'); }
    // Who wrote before the newest, newest first, at most three, each with the face its first line shows (chat-shell.js).
    function faces(card) {
      var box = card.querySelector('.oc-global-room-faces');
      if (!box) return;
      var seen = new Set(), picked = [];
      (card.__earlier || []).slice().reverse().forEach(function (row) {
        var name = row.querySelector(':scope > .oc-name');
        var key = Number(row.dataset.user) ? 'u' + row.dataset.user : row.dataset.relayId || row.dataset.roomAi || (name ? name.textContent.trim().toLowerCase() : '');
        if (picked.length > 2 || seen.has(key)) return;
        seen.add(key);
        var head = row;
        while (head && !head.hasAttribute('data-initial')) head = head.previousElementSibling;
        picked.push(head);
      });
      while (box.children.length > picked.length) box.lastElementChild.remove();
      while (box.children.length < picked.length) box.appendChild(node('i', 'oc-global-room-face'));
      picked.forEach(function (head, i) {
        var face = box.children[i];
        face.dataset.initial = head ? head.dataset.initial : '';
        ['--av-img', '--nc'].forEach(function (p) {
          var v = head ? head.style.getPropertyValue(p) : '';
          if (v) face.style.setProperty(p, v); else face.style.removeProperty(p);
        });
      });
    }
    // A new line while folded: the one on top goes back into the stack, the new one comes up from below, the count
    // ticks. Lines that arrive together make one move (from what was on screen to the newest).
    // Ends a move at once: the line that was leaving goes back to its place in the fold.
    function settle(card) {
      (card.__moving || []).forEach(function (a) { a.finish(); });
      card.__moving = null;
      var left = card.querySelectorAll('[data-room-leaving]');
      Array.prototype.forEach.call(left, function (row) { row.removeAttribute('data-room-leaving'); });
      if (left.length) update(card);
    }
    function move(card) {
      card.__move = 0;
      var from = card.__from, to = topOf(card), k = motion();
      card.__from = null;
      settle(card);
      if (!k || !from || !to || from === to || !card.contains(from) || card.hasAttribute('data-expanded') || !onScreen(card)) return;
      var ease = 'cubic-bezier(.2, .8, .2, 1)';
      from.setAttribute('data-room-leaving', '');
      from.hidden = false;
      var out = from.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'translateY(' + 8 * k + 'px) scale(.94)' }],
        { duration: 200, easing: 'ease-in' });
      var n = card.querySelector('.oc-global-room-n');
      card.__moving = [out, to.animate([{ opacity: 0, transform: 'translateY(' + 16 * k + 'px)' }, { opacity: 1, transform: 'none' }],
        { duration: 240, easing: ease })];
      if (n) card.__moving.push(n.animate([{ opacity: 0, transform: 'translateY(' + 6 * k + 'px)' }, { opacity: 1, transform: 'none' }],
        { duration: 200, easing: ease }));
      out.onfinish = out.oncancel = function () {
        from.removeAttribute('data-room-leaving');
        if (card.isConnected) update(card);
      };
    }
    function update(card) {
      var list = lines(card);
      var disclosure = card.querySelector(':scope > .oc-global-room-disclosure');
      var restoreFocus = disclosure && disclosure.querySelector('summary') === document.activeElement;
      if (disclosure) {
        card.toggleAttribute('data-expanded', disclosure.open);
        list.prepend.apply(list, Array.from(lines(disclosure).children));
        disclosure.remove();
      }
      var rows = Array.from(list.querySelectorAll(':scope > .oc-msg'));
      if (!rows.length) { card.remove(); return; }
      var off = document.documentElement.classList.contains('oc-admin-rows-off');   // an admin's view choice (chat-shell.js)
      var items = rows.filter(function (row) { return !row.classList.contains('oc-hidden-line') && !(off && row.classList.contains('oc-held')); });
      var label = card.dataset.roomLabel + '’s room';
      var folds = items.length > 2, top = items[items.length - 1];
      if (!folds) delete card.dataset.expanded;
      var expanded = card.hasAttribute('data-expanded');
      var tag = list.querySelector('.oc-global-room-link');
      var subject = card.dataset.roomSubject;
      // The room is named on the line that is always shown: the newest of a fold, else the first.
      var named = folds ? top : items[0];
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
        if (tag.parentNode !== named) named.appendChild(tag);
      } else if (tag) tag.remove();

      card.toggleAttribute('data-room-fold', folds);
      card.dataset.roomDepth = folds && items.length > 3 ? '2' : '1';
      var was = card.__top;
      rows.forEach(function (row) {
        row.toggleAttribute('data-room-top', folds && row === top);
        row.hidden = folds && !expanded && row !== top && !row.hasAttribute('data-room-leaving');
      });
      card.__top = folds ? top : null;
      card.__earlier = folds ? items.slice(0, -1) : [];
      // A "N hidden lines" pill before the newest belongs to the folded part; one after it is about lines newer than it.
      var before = folds && !expanded;
      Array.prototype.forEach.call(list.children, function (n) {
        if (n === top) before = false;
        else if (n.classList.contains('oc-hidden-row')) n.hidden = before;
      });
      if (folds && was && was !== top && !expanded && was.isConnected) {
        card.__from = card.__from || was;
        if (!card.__move) card.__move = requestAnimationFrame(function () { move(card); });
      }
      // The newest line shows its name and face even when the same person wrote just before it (chat-shell.js groups).
      if (folds && top.classList.contains('is-cont')) regroup = true;
      var toggle = card.querySelector(':scope > .oc-global-room-toggle');
      if (!toggle && folds) {
        toggle = node('button', 'oc-global-room-toggle');
        toggle.type = 'button';
        toggle.appendChild(node('span', 'oc-global-room-faces')).setAttribute('aria-hidden', 'true');
        var say = toggle.appendChild(node('span', 'oc-global-room-say'));
        say.appendChild(node('span', 'oc-global-room-n'));
        say.appendChild(node('span', 'oc-global-room-what'));
        card.appendChild(toggle);
      }
      if (toggle) {
        var earlier = items.length - 1, n = toggle.querySelector('.oc-global-room-n'), what = toggle.querySelector('.oc-global-room-what');
        toggle.hidden = !folds;
        toggle.setAttribute('aria-expanded', String(expanded));
        if (n.textContent !== (expanded ? '' : String(earlier))) n.textContent = expanded ? '' : String(earlier);
        var text = expanded ? 'Fold' : ' earlier in ' + label;
        if (what.textContent !== text) what.textContent = text;
        if (expanded) toggle.setAttribute('aria-label', 'Fold ' + earlier + ' earlier in ' + label);
        else toggle.removeAttribute('aria-label');
        // A red line of the staff's view must not vanish in a fold: the slim line carries its colour.
        toggle.toggleAttribute('data-has-held', folds && !expanded && card.__earlier.some(function (row) { return row.classList.contains('oc-held'); }));
        if (restoreFocus && folds) toggle.focus({ preventScroll: true });
        faces(card);
      }
    }
    // Opens or folds a run: the newest line keeps its place on the screen (the scroll makes up what grows above it), the
    // earlier lines come in above it one after the other, nearest first, 30 ms apart and 260 ms in all at most.
    function setExpanded(card, expanded, animate) {
      settle(card);
      var top = topOf(card), k = animate ? motion() : 0;
      (card.__unfold || []).forEach(function (a) { a.cancel(); });
      card.__unfold = null;
      var wasClosing = card.__closing;
      card.__closing = false;
      // The newest line at the moment of the change (a line may have come while the fold was closing).
      var keep = function (change) {
        var t = topOf(card), at = t && t.getBoundingClientRect().top;
        change();
        if (t && t.isConnected && t.getClientRects().length) scroller().scrollTop += t.getBoundingClientRect().top - at;
      };
      var shown = function () {
        return Array.from(lines(card).children).filter(function (n) {
          return n !== top && n.getClientRects().length && top && (n.compareDocumentPosition(top) & Node.DOCUMENT_POSITION_FOLLOWING);
        }).reverse();
      };
      var play = function (rows, keyframes, done) {
        rows = rows.filter(onScreen).slice(0, 40);
        var duration = 170, step = rows.length > 1 ? Math.min(30, (260 - duration) / (rows.length - 1)) : 0;
        card.__unfold = rows.map(function (row, i) {
          return row.animate(keyframes, { duration: duration, delay: i * step, easing: 'cubic-bezier(.2, .8, .2, 1)', fill: 'both' });
        });
        var mine = card.__unfold;
        Promise.all(mine.map(function (a) { return a.finished; })).then(function () {
          if (card.__unfold !== mine) return;
          card.__unfold = null;
          if (done) done();
          mine.forEach(function (a) { a.cancel(); });
        }, function () {});
      };
      var hidden = [{ opacity: 0, transform: 'translateY(' + 10 * k + 'px) scale(.98)' }, { opacity: 1, transform: 'none' }];
      if (expanded) {
        keep(function () { card.toggleAttribute('data-expanded', true); update(card); });
        if (k && !wasClosing) play(shown(), hidden);
      } else {
        var close = function () { card.__closing = false; keep(function () { card.toggleAttribute('data-expanded', false); update(card); }); };
        if (k && card.hasAttribute('data-expanded')) { card.__closing = true; play(shown().reverse(), hidden.slice().reverse(), close); }
        else close();
      }
      regrouped();
    }
    // Asks chat-shell.js to group the lines again when a newest line still stands as a follow-up.
    function regrouped() {
      if (!regroup) return;
      regroup = false;
      feed.dispatchEvent(new Event('oc-regroup'));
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
      return card && (row.hidden || row.classList.contains('oc-hidden-line'))
        ? card.querySelector('.oc-global-room-toggle:not([hidden])') || card : row;
    }
    function reveal(row) {
      var card = cardOf(row);
      if (isFolded(row)) foldLine().querySelector('details').open = true;
      // Every caller is a jump to this line. The newest of a fold is on screen but cut after three lines: it opens too.
      if (card && card.hasAttribute('data-room-fold') && (row.hidden || card.__closing || !card.hasAttribute('data-expanded'))) {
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
      regrouped();
      fold();
    }
    feed.addEventListener('click', function (e) {
      var card = cardOf(e.target.closest('button.oc-global-room-toggle'));
      if (!card) return;
      e.preventDefault();
      setExpanded(card, !!card.__closing || !card.hasAttribute('data-expanded'), true);
    }, true);
    // chat-shell.js has drawn the faces of the lines: the slim lines take them up.
    feed.addEventListener('oc-grouped', function () {
      Array.prototype.forEach.call(feed.querySelectorAll(':scope > .oc-global-room[data-room-fold]'), faces);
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
