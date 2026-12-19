/* Room cards for the stand-alone and embedded Global feed. Never reads or subscribes to another room. */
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
  function rowPreview(row) {
    if (row.hasAttribute('data-ai') || row.classList.contains('oc-hidden-line') || row.classList.contains('oc-channel-sound') || row.querySelector('.channel-sound-pill')) return '';
    var t = row.querySelector('.oc-text');
    if (!t) return '';
    if (!t.querySelector('.oc-spoiler')) return t.textContent;
    var copy = t.cloneNode(true);
    Array.prototype.forEach.call(copy.querySelectorAll('.oc-spoiler'), function (s) {
      s.replaceWith(document.createTextNode(' [spoiler] '));
    });
    return copy.textContent;
  }
  root.OvGlobalRoomFeed = function (feed) {
    var filter = document.getElementById('oc-global-filters');
    var read = null, me = null;
    function update(card) {
      var rows = lines(card).querySelectorAll(':scope > .oc-msg');
      if (!rows.length) { card.remove(); return; }
      var items = Array.prototype.filter.call(rows, function (row) { return !row.classList.contains('oc-hidden-line'); });
      card.classList.toggle('oc-global-room-muted', !items.length && !card.querySelector('.oc-hidden-row'));
      var viewers = new Set(items.map(function (row) { return row.dataset.roomAi; }).filter(Boolean));
      var unread = items.filter(function (row) {
        return (read === null || Number(row.dataset.id) > read) && (!me || String(row.dataset.user) !== String(me));
      }).length;
      card.querySelector('.oc-global-room-count').textContent = (unread ? unread + ' new' : items.length +
        ' ' + (items.length === 1 ? 'message' : 'messages')) + ' · ' + viewers.size +
        ' AI viewer' + (viewers.size === 1 ? '' : 's');
      var p = mark.collapsedRoomPreview(items.map(function (row) { return { message: rowPreview(row) }; }));
      var preview = card.querySelector('.oc-global-room-preview');
      preview.textContent = p;
      preview.hidden = !p;
    }
    function fill(card, origin, label) {
      card.dataset.roomOwner = origin.owner || '';
      card.dataset.roomSubject = origin.subject || '';
      if (label) card.querySelector('.oc-global-room-title').textContent = label + '’s room';
      if (origin.subject && !card.querySelector('.oc-global-room-link')) {
        var link = node('a', 'oc-global-room-link', 'Go to room');
        link.href = 'https://openvibe.live/u/' + origin.subject;
        link.target = '_blank';
        link.rel = 'noopener';
        card.appendChild(link);
      }
    }
    function make(origin) {
      var card = node('li', 'oc-global-room');
      var detail = node('details');
      var sum = node('summary');
      sum.append(node('b', 'oc-global-room-title'), node('span', 'oc-global-room-count'), node('span', 'oc-global-room-preview'));
      detail.append(sum, node('ol', 'oc-global-room-lines'));
      card.appendChild(detail);
      fill(card, origin, origin.label);
      return card;
    }
    function cardOf(row) { return row && row.closest('.oc-global-room'); }
    function visualAnchor(row) {
      var card = cardOf(row);
      return card && !card.querySelector('details').open ? card.querySelector('summary') : row;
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
      var row = renderRow(message);
      if (origin.kind === 'room') {
      if (message.message_type === 'channel-sound') row.dataset.roomAnnouncement = '';
      else row.__roomOrigin = origin;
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
      // Insert before a top-level card as a batch. At its boundary the preceding run can prepend to the
      // existing card without replacing it (so open state, summary focus and row actions all survive).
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
          lines(before).prepend.apply(lines(before), Array.from(lines(current).children));
          fill(before, combine(newest, currentOrigin));
          current.remove();
        }
      }
    }
    function refresh() {
      Array.prototype.forEach.call(feed.querySelectorAll(':scope > .oc-global-room'), update);
    }
    function setRead(id, viewer) {
      read = Math.max(read || 0, id || 0);
      me = viewer;
      refresh();
    }
    if (filter) {
      filter.hidden = false;
      filter.addEventListener('click', function (e) {
        var btn = e.target.closest('button[data-room-filter]');
        if (!btn || !filter.contains(btn)) return;
        feed.dataset.roomFilter = btn.dataset.roomFilter;
        filter.querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', String(x === btn)); });
      });
    }
    return { render: render, tail: tail, older: older, refresh: refresh, cardOf: cardOf, visualAnchor: visualAnchor, setRead: setRead };
  };
})(window);
