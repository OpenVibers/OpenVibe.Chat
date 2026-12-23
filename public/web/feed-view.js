/* A feed's card (server/feeds/feeds.js): what someone is building, live. Mounted on every <div class="fv"
   data-feed="fed_…"> of the page: a room on openvibe.chat, the embed /embed/feed/:id that any site (OpenVibe.Live's
   channel chat among them) frames. It reads /api/chat/feeds/:id and follows the chat socket (feed_watch). Events are
   grouped into turns: a prompt, the steps taken (tools used, files changed), the answer; the newest turn is open, older
   ones fold to their prompt. The open turn's steps are Shared's OVFeed (openvibe-shared/ov-feed.js, plan 5.1: the same
   feed as Bot's robot activity), newest first: rows stay put, a new step slides in, the same step again merges into
   one row with a count (×3). Everything is set with textContent. In a frame it tells the parent its height. */
(function () {
  'use strict';
  var ICON = { response: '✓' };
  var WHO = { thinking: 'Thinking', 'file.change': 'File', 'file.save': 'File', 'session.status': 'Session' };
  var SHOWN = 6;
  var PROMPT_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="m9 6 6 6-6 6"/></svg>';
  var LIVE_MS = 3 * 60 * 1000;
  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function store(fn) { try { return fn(window.localStorage); } catch (e) { return null; } }
  function ago(iso) {
    var t = Date.parse(iso || ''); if (!t) return '';
    var s = Math.max(0, Math.round((Date.now() - t) / 1000));
    return s < 60 ? 'now' : s < 3600 ? Math.round(s / 60) + 'm' : s < 86400 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd';
  }

  /* A step as an OVFeed entry: who did it (the tool, or the kind of step) and what. */
  function entryOf(e) {
    return { id: e.eventId, at: e.occurredAt, who: e.eventType === 'tool.call' ? (e.tool && e.tool.name) || 'Tool' : WHO[e.eventType] || 'Step',
      what: e.summary || '', arg: (e.tool && e.tool.argumentsPreview) || '', count: 1 };
  }
  /* A turn's steps, newest first; a step that repeats the one before it (same who and what) adds to its count, the
     rule OVFeed.add merges by, and keeps the first one's id so the row stays the same row. */
  function runsOf(steps) {
    var out = [];
    steps.forEach(function (e) {
      var n = entryOf(e), top = out[out.length - 1];
      if (top && top.who === n.who && top.what === n.what) { top.count += 1; top.at = n.at; } else out.push(n);
    });
    return out.reverse();
  }

  function turnsOf(events) {
    var turns = [], cur = null;
    events.forEach(function (e) {
      if (e.eventType === 'prompt' || !cur) { cur = { prompt: e.eventType === 'prompt' ? e : null, steps: [], answer: null, at: e.occurredAt }; turns.push(cur); if (e.eventType === 'prompt') return; }
      if (e.eventType === 'response') { cur.answer = e; cur.at = e.occurredAt; return; }
      cur.steps.push(e); cur.at = e.occurredAt;
    });
    return turns;
  }

  function mount(box) {
    var id = box.getAttribute('data-feed');
    if (!/^fed_[0-9A-HJKMNP-TV-Z]{26}$/.test(id || '') || box.dataset.mounted) return;
    box.dataset.mounted = '1';
    var events = [], seen = {}, feed = null, publisher = null, ws = null, delay = 1000;
    var KEY = 'ov-feed-folded-' + id;
    var folded = store(function (s) { return s.getItem(KEY); }) === '1';

    var head = el('button', 'fv-head'); head.type = 'button';
    var dot = el('span', 'fv-dot'); var title = el('b', 'fv-title', 'Vibe coding'); var who = el('span', 'fv-who'); var when = el('time', 'fv-when');
    var chev = el('span', 'fv-chev', '▾'); chev.setAttribute('aria-hidden', 'true');
    head.appendChild(dot); head.appendChild(title); head.appendChild(who); head.appendChild(when); head.appendChild(chev);
    var body = el('div', 'fv-body'); var list = el('ol', 'fv-turns'); body.appendChild(list);
    var empty = el('p', 'fv-empty', 'Nothing yet. Steps show here as they happen.');
    body.appendChild(empty);
    box.textContent = ''; box.appendChild(head); box.appendChild(body);
    box.classList.add('fv-on');
    // The open turn is built once and kept, so its steps (OVFeed rows) are never redrawn; older turns are redrawn.
    var cur = el('li', 'fv-turn fv-cur');
    var curPrompt = el('p', 'fv-prompt'); var pi = el('span', 'fv-ic'); pi.innerHTML = PROMPT_ICON; var curPromptTxt = el('span', 'fv-txt');
    curPrompt.appendChild(pi); curPrompt.appendChild(curPromptTxt);
    var stepList = el('ol', 'fv-steps');
    var curMore = el('p', 'fv-more');
    var curAnswer = el('p', 'fv-answer'); var curAnswerTxt = el('span', 'fv-txt');
    curAnswer.appendChild(el('span', 'fv-ic', ICON.response)); curAnswer.appendChild(curAnswerTxt);
    var curWorking = el('p', 'fv-working', 'Working…');
    [curPrompt, stepList, curMore, curAnswer, curWorking].forEach(function (n) { cur.appendChild(n); });
    var curKey = null;
    var steps = window.OVFeed.mount(stepList, { max: SHOWN, decorate: function (entry, extra, row) {
      var code = row.querySelector('.fv-arg');
      if (!entry.arg) { if (code) code.remove(); return; }
      if (!code) { code = el('code', 'fv-arg'); row.appendChild(code); }
      code.textContent = entry.arg;
    } });

    function setFolded(v) {
      folded = v; box.classList.toggle('fv-folded', v); head.setAttribute('aria-expanded', v ? 'false' : 'true');
      store(function (s) { s.setItem(KEY, v ? '1' : '0'); }); tellHeight();
    }
    head.addEventListener('click', function () { setFolded(!folded); });

    function tellHeight() {
      if (window.parent === window) return;
      try { window.parent.postMessage({ ov: 'chat', type: 'feed-height', feed: id, height: Math.ceil(box.getBoundingClientRect().height) }, '*'); } catch (e) { /* not framed */ }
    }
    function oldTurn(turn) {
      var li = el('li', 'fv-turn');
      if (turn.prompt) { var p = el('p', 'fv-prompt'); var ic = el('span', 'fv-ic'); ic.innerHTML = PROMPT_ICON; p.appendChild(ic); p.appendChild(el('span', 'fv-txt', turn.prompt.summary)); li.appendChild(p); }
      if (turn.steps.length) li.appendChild(el('p', 'fv-count', turn.steps.length + (turn.steps.length === 1 ? ' step' : ' steps')));
      return li;
    }
    function render(fresh) {
      var live = feed && feed.last_event_at && Date.now() - Date.parse(feed.last_event_at) < LIVE_MS;
      box.classList.toggle('fv-live', !!live);
      dot.title = live ? 'Live' : 'Quiet';
      title.textContent = (feed && feed.title) || 'Vibe coding';
      who.textContent = publisher && publisher.integrationLabel && publisher.integrationLabel !== 'Custom publisher' ? publisher.integrationLabel : '';
      when.textContent = feed ? ago(feed.last_event_at) : '';
      var turns = turnsOf(events);
      empty.hidden = turns.length > 0;
      // Only the older turns are redrawn: the open one stays in the page, so its rows' moves are never cut short.
      Array.prototype.slice.call(list.children).forEach(function (n) { if (n !== cur) list.removeChild(n); });
      var turn = turns[turns.length - 1];
      if (turn && cur.parentNode !== list) list.appendChild(cur);
      turns.slice(0, -1).forEach(function (t) { list.insertBefore(oldTurn(t), cur.parentNode === list ? cur : null); });
      if (turn) {
        curPrompt.hidden = !turn.prompt; curPromptTxt.textContent = turn.prompt ? turn.prompt.summary : '';
        var runs = runsOf(turn.steps), key = turn.prompt ? turn.prompt.eventId : '';
        var hidden = runs.slice(SHOWN).reduce(function (n, r) { return n + r.count; }, 0);
        // A live step that opens a turn's list slides in (set() draws a list's first rows as already there).
        if (fresh && key === curKey && runs.length === 1 && runs[0].count === 1 && steps.size() === 0) steps.add(runs[0]);
        else steps.set(runs.slice(0, SHOWN));
        curKey = key;
        stepList.hidden = !runs.length;
        curMore.hidden = !hidden; curMore.textContent = hidden + (hidden === 1 ? ' earlier step' : ' earlier steps');
        curAnswer.hidden = !turn.answer; curAnswerTxt.textContent = turn.answer ? turn.answer.summary : '';
        curWorking.hidden = !(!turn.answer && live && turn.prompt);
      }
      body.scrollTop = body.scrollHeight;
      tellHeight();
    }
    function add(e) {
      if (!e || !e.eventId || seen[e.eventId]) return;
      seen[e.eventId] = 1; events.push(e);
      if (events.length > 120) { events.splice(0, events.length - 120); }
      if (feed) feed.last_event_at = new Date().toISOString();
      render(true);
    }
    function connect() {
      if (!window.WebSocket) return;
      ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws/chat');
      ws.onopen = function () { delay = 1000; ws.send(JSON.stringify({ type: 'feed_watch', feed: id })); };
      ws.onmessage = function (ev) { var m; try { m = JSON.parse(ev.data); } catch (e) { return; } if (m.type === 'feed_event' && m.feed === id) { if (m.publisher) publisher = m.publisher; add(m.event); } };
      ws.onclose = function () { setTimeout(function () { load(); connect(); }, delay); delay = Math.min(delay * 2, 30000); };
    }
    function load() {
      return fetch('/api/chat/feeds/' + id + '?limit=40', { credentials: 'omit' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (d) {
        if (!d) { box.classList.add('fv-gone'); return; }
        feed = d.feed; publisher = d.publisher;
        (d.events || []).forEach(function (e) { if (!seen[e.eventId]) { seen[e.eventId] = 1; events.push(e); } });
        render();
      }).catch(function () {});
    }
    setFolded(folded);
    load().then(connect);
    setInterval(function () { steps.tick(); if (feed) { when.textContent = ago(feed.last_event_at); box.classList.toggle('fv-live', Date.now() - Date.parse(feed.last_event_at || 0) < LIVE_MS); } }, 30000);
  }
  function all() { Array.prototype.forEach.call(document.querySelectorAll('.fv[data-feed]'), mount); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', all); else all();
  window.OpenVibeFeed = { mount: mount };
})();
