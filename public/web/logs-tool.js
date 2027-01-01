/* openvibe.chat — Logs, the rail's place (server/web/logs-tool.js draws it; this makes it a tool).
 *
 * The page reads without this file: the form searches and "Older lines" is a link. With it:
 *   - a search draws its lines in place (the same page's ?part=1 answer), the address keeps the words;
 *   - older lines come as the end comes near, under the ones there, without end;
 *   - times and day headings are the reader's own, as on /logs;
 *   - "/" puts the cursor in the field, ↓ goes into the lines, ↑ ↓ move between them, Enter opens one, Esc goes back.
 * Each search cancels the one before it, so an old answer never lands over a new one. */
(function () {
  'use strict';
  var root = document.querySelector('[data-oc-logs]');
  if (!root || !window.fetch || !window.IntersectionObserver) return;
  var form = root.querySelector('form'), field = root.querySelector('[data-oc-logs-q]'), say = root.querySelector('[data-oc-logs-say]');
  var box = root.querySelector('[data-oc-logs-lines]'), foot = root.querySelector('[data-oc-logs-foot]');
  var scroller = root.closest('.oc-page') || null;
  var q = field.value.replace(/\s+/g, ' ').trim(), next = cursorIn(foot), turn = 0, ctl = null, busy = false;

  function cursorIn(el) {
    var a = el.querySelector('[data-oc-logs-more]');
    return a ? new URL(a.href, location.href).searchParams.get('cursor') : null;
  }

  // The reader's clock and day words (one formatter each: this runs over every line after each page).
  var clock = null, full = null, dayFmt = null;
  try {
    clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
    full = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'long' });
    dayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  } catch (e) { /* the server's UTC words stay */ }
  function redraw() {
    var list = box.querySelector('.ov-logs-list');
    if (!list) return;
    [].forEach.call(list.querySelectorAll('.ov-logs-line:not([tabindex])'), function (li) { li.tabIndex = -1; });
    if (!dayFmt) return;
    var day = '';
    [].forEach.call(list.querySelectorAll('.ov-logs-day'), function (e) { e.remove(); });
    [].forEach.call(list.querySelectorAll('.ov-logs-line'), function (li) {
      var t = li.querySelector('time'), d = t && new Date(t.getAttribute('datetime'));
      if (!d || isNaN(d)) return;
      if (!t.hasAttribute('data-local')) { t.textContent = clock.format(d); t.title = full.format(d); t.setAttribute('data-local', ''); }
      var w = dayFmt.format(d);
      if (w === day) return;
      day = w;
      var h = document.createElement('li'), p = li.previousElementSibling;
      h.className = 'ov-logs-day';
      h.textContent = w;
      list.insertBefore(h, p && p.classList.contains('ov-logs-in') ? p : li);
    });
  }

  // A page of lines: in place of the ones there (a new search), or under them (older ones). Where the next page goes on
  // in the same room as the last line, its room heading is not said twice.
  function put(html, fresh) {
    var tpl = document.createElement('template');
    tpl.innerHTML = html;
    var inc = tpl.content.querySelector('.ov-logs-list'), list = box.querySelector('.ov-logs-list');
    if (inc) [].forEach.call(inc.querySelectorAll('.ov-logs-line'), function (li) { li.classList.add('is-new'); });
    if (fresh || !list) {
      box.textContent = '';
      if (inc) box.appendChild(inc);
    } else if (inc) {
      var rooms = list.querySelectorAll('.ov-logs-in'), last = rooms.length ? rooms[rooms.length - 1].textContent : null;
      for (var el = inc.firstElementChild; el && !el.classList.contains('ov-logs-line'); el = el.nextElementSibling) {
        if (el.classList.contains('ov-logs-in') && el.textContent === last) { el.remove(); break; }
      }
      while (inc.firstChild) list.appendChild(inc.firstChild);
    }
    redraw();
  }

  var fails = 0, later = null;
  function ask(words, cursor, fresh) {
    var mine = ++turn;
    if (ctl) ctl.abort();
    ctl = window.AbortController ? new AbortController() : null;
    busy = true;
    root.setAttribute('aria-busy', 'true');
    var u = '/logs/look?part=1' + (words ? '&q=' + encodeURIComponent(words) : '') + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '');
    return fetch(u, { credentials: 'same-origin', headers: { accept: 'application/json' }, signal: ctl ? ctl.signal : undefined })
      .then(function (r) { return r.ok ? r.json() : Promise.reject(new Error(String(r.status))); })
      .then(function (j) {
        if (mine !== turn) return false;
        put(String(j.html || ''), fresh);
        next = j.next || null;
        foot.innerHTML = String(j.foot || '');
        if (fresh) say.textContent = String(j.say || '');
        return true;
      }, function () {
        if (mine !== turn) return false;
        say.textContent = 'The log could not be read just now. Try again.';
        return false;
      })
      .then(function (ok) {
        if (mine !== turn) return false;
        busy = false;
        root.removeAttribute('aria-busy');
        // Not read: asked again by itself after 4, 8, 16 … seconds, at most a minute apart (the foot in view asked at once, without end).
        clearTimeout(later);
        fails = ok ? 0 : fails + 1;
        if (ok) watch(); else { io.unobserve(foot); later = setTimeout(watch, Math.min(60000, 2000 * Math.pow(2, fails))); }
        return ok;
      });
  }

  function search() {
    var words = field.value.replace(/\s+/g, ' ').trim(), t0 = performance.now();
    q = words;
    try { history.replaceState(history.state, '', words ? '/logs/look?q=' + encodeURIComponent(words) : '/logs/look'); } catch (e) { /* a frame that may not: the page stays */ }
    return ask(words, null, true).then(function (ok) {
      if (!ok) return;
      if (scroller) scroller.scrollTop = 0;
      root.setAttribute('data-oc-logs-ms', String(Math.round(performance.now() - t0)));
    });
  }
  form.addEventListener('submit', function (e) { e.preventDefault(); search(); });
  // The field emptied (its ✕, or every word taken out): the newest lines again.
  field.addEventListener('input', function () { if (!field.value.trim() && q) search(); });

  // Older lines as the end comes near: the foot is watched a screen ahead of the scroller's end.
  var io = new IntersectionObserver(function (seen) {
    if (busy || !next || !seen.some(function (s) { return s.isIntersecting; })) return;
    ask(q, next, false);
  }, { root: scroller, rootMargin: '0px 0px 900px 0px' });
  function watch() { io.unobserve(foot); io.observe(foot); }   // asked again after each page: a short page leaves the foot in view

  // The keyboard: "/" to the field, ↓ into the lines, ↑ ↓ between them, Enter opens the line, Esc back to the field.
  // "/" is taken before it reaches the site bar's own "/" (its search over every site): on this page the log's field is the search.
  function typingIn(t) { return !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)); }
  window.addEventListener('keydown', function (e) {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || typingIn(e.target) || !field.getClientRects().length) return;
    e.preventDefault();
    e.stopPropagation();
    field.focus();
    field.select();
  }, true);
  document.addEventListener('keydown', function (e) {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    var t = e.target;
    if (t === field && e.key === 'ArrowDown') {
      var first = box.querySelector('.ov-logs-line');
      if (first) { e.preventDefault(); first.focus(); }
      return;
    }
    var line = t && t.closest && t.closest('.ov-logs-line');
    if (!line || !box.contains(line)) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      var all = [].slice.call(box.querySelectorAll('.ov-logs-line')), i = all.indexOf(line) + (e.key === 'ArrowDown' ? 1 : -1);
      if (i < 0) field.focus();
      else if (all[i]) all[i].focus();
    } else if (e.key === 'Enter' && t === line) {
      var open = line.querySelector('a.ov-logs-at');
      if (open) { e.preventDefault(); open.click(); }
    } else if (e.key === 'Escape') { e.preventDefault(); field.focus(); }
  });

  redraw();
  watch();
})();
