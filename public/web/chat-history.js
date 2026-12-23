/* One top-paging controller shared by Global, rooms/channels and DMs. */
(function (root) {
  'use strict';
  root.OvChatHistory = {
    attach: function (feed, state, fetchPage, render, hasMore, roomFeed, refresh, before) {
      if (!feed) return;
      var loading = false, more = hasMore !== false;
      var maxPages = 8;
      if (state) { state.hidden = more; state.textContent = more ? '' : 'The start of the chat'; }
      function visualAnchor(row) {
        return roomFeed ? roomFeed.visualAnchor(row) : (row.closest && row.closest('.oc-global-room')) || row;
      }
      function firstId() {
        var row = feed.querySelector('[data-id]');
        return row ? String(row.dataset.id) : '';
      }
      // The first row after the last load: `before` covers every row from it up only while it stays first.
      var shown = firstId();
      function oldestId(messages) {
        return messages.reduce(function (low, message) {
          var id = Number(message && message.id);
          return id > 0 && (!low || id < low) ? id : low;
        }, 0);
      }
      async function load() {
        if (loading || !more) return;
        var first = feed.querySelector('[data-id]');
        // The feed drops its oldest rows past 300 lines (or a row is deleted): page from what is on screen again.
        if (before && first && String(first.dataset.id) !== shown) before = null;
        var cursor = Number(before || (first && first.dataset.id));
        if (!cursor) return;
        loading = true;
        if (state) { state.hidden = false; state.textContent = 'Loading earlier messages'; }
        var top = first && visualAnchor(first).getBoundingClientRect().top;
        var scanned = 0, rendered = false;
        try {
          while (more && scanned < maxPages) {
            var page = await fetchPage(cursor);
            if (!page || !Array.isArray(page.messages)) break;
            scanned++;
            var anchor = first && feed.querySelector('[data-id="' + first.dataset.id + '"]');
            var insertBefore = (!roomFeed && anchor && visualAnchor(anchor)) || (state && state.nextSibling) || feed.firstChild;
            // APIs return each page newest first; insert oldest first to retain the feed's chronological display.
            var rows = [], seen = new Set();
            page.messages.slice().reverse().forEach(function (message) {
              if (!message || seen.has(message.id) || feed.querySelector('[data-id="' + Number(message.id) + '"]')) return;
              var row = render(message);
              if (!row) return;
              seen.add(message.id);
              rows.push(row);
              if (!roomFeed) feed.insertBefore(row, insertBefore);
            });
            if (roomFeed) roomFeed.older(rows, anchor);
            rendered = rows.length > 0;
            if (refresh && rendered) refresh();
            if (anchor) feed.scrollTop += visualAnchor(anchor).getBoundingClientRect().top - top;
            more = !!page.more;
            // Global gives the oldest scanned id even when the server or renderer drops the entire page;
            // a server without `next_before` (rooms, DMs, an older Chat) still advances past the oldest line it sent.
            var next = Number(page.next_before) || oldestId(page.messages);
            if (!(next > 0 && next < cursor)) break;
            before = cursor = next;
            if (rendered) break;
          }
        } catch (_) { /* A later scroll retries from the last successfully scanned page. */ }
        finally {
          shown = firstId();
          if (state) {
            state.textContent = more ? '' : 'The start of the chat';
            state.hidden = more;
            if (more && before && !rendered && scanned === maxPages) {
              var button = state.ownerDocument.createElement('button');
              button.type = 'button';
              button.className = 'oc-find-more';
              button.textContent = 'Load earlier messages';
              button.addEventListener('click', load);
              state.appendChild(button);
              state.hidden = false;
            }
          }
          loading = false;
        }
      }
      feed.addEventListener('scroll', function () { if (feed.scrollTop < 600) load(); });
      feed.scrollTop = feed.scrollHeight;
      if (before && !feed.querySelector('[data-id]')) load();
      return { load: load };
    }
  };
})(window);
