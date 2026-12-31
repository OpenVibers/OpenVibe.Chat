/* OpenVibe.Chat in another OpenVibe site's frame (server/web/app-embed-pages.js). On the bootstrap page it asks the host
   for the person's Network token, signs the frame in (POST /embed/session), checks the cookie stuck (GET /embed/whoami)
   and opens the asked path; a browser that keeps no partitioned cookie gets a link to open Chat on its own. On every
   embedded page it takes a fresh token whenever the host sends one, so the sign-in never runs out. Messages are accepted
   only from the sites the server lists (data-embed-origins), and answered only to the one that sent them.
   12-16 (the owner on Live's /chat: "feels less like an iframe and lazily thrown in … more built into the site and page",
   "make everything blend in better"): the host may send its look, { type: 'ov-chat-theme', vars, scheme, blend }; the
   page takes the theme's colours, the host's light or dark, and with blend lets the host's own background show through.
   It is kept for the frame's next pages, so none of them flashes Chat's own look first.
   12-20: the chat's sidebar button is the shared navbar's page-level leading button. Chat announces the Global page's
   sidebar to the host ({ type: 'ov-chat-sidebar', available, open }); the host answers with
   { type: 'ov-chat-sidebar-host', active, open } only after its own navbar button is mounted and visible, and its slot
   asks the frame to toggle the same sidebar (ov-chat-sidebar-toggle). Only the embedding parent's messages count. */
(function () {
  'use strict';
  var html = document.documentElement;
  var allowed = String(html.getAttribute('data-embed-origins') || '').split(' ').filter(Boolean);
  var boot = document.getElementById('oc-embed-boot');
  if (!allowed.length || window.parent === window) {
    if (boot) location.replace(boot.getAttribute('data-path') || '/');
    return;
  }
  // The host's look. Only custom properties, and only plain values (no url(), no way out of the declaration).
  var THEME_KEY = 'oc-embed-theme';
  var look = null;   // the host's look as applied (clean values only)
  function applyTheme(t) {
    if (!t || typeof t !== 'object' || !html.style) return;
    var vars = t.vars && typeof t.vars === 'object' ? t.vars : {};
    var clean = {};
    Object.keys(vars).slice(0, 64).forEach(function (k) {
      var v = vars[k];
      if (!/^--[a-z][a-z0-9-]{0,48}$/.test(k) || typeof v !== 'string' || !v || v.length > 200) return;
      if (/[;{}<>\\]|url\s*\(|expression|@import|image-set|var\s*\(/i.test(v)) return;
      clean[k] = v;
      html.style.setProperty(k, v, 'important');
    });
    var scheme = t.scheme === 'dark' || t.scheme === 'light' ? t.scheme : null;
    if (scheme) html.style.colorScheme = scheme;
    // How much of the app the host shows (12-16): all of it, one server (no rail) or one channel as the whole page.
    var shellKind = t.shell === 'server' || t.shell === 'channel' ? t.shell : 'app';
    if (html.classList) { html.classList.remove('oc-shell-app', 'oc-shell-server', 'oc-shell-channel'); html.classList.add('oc-shell-' + shellKind); }
    if (t.blend) {
      if (html.classList) html.classList.add('oc-embed-blend');
      // The network's theme loader paints the canvas on <html> itself (theme-loader.js): in a host's page it stays clear.
      html.style.setProperty('background', 'transparent', 'important');
    }
    look = { vars: clean, scheme: scheme, blend: !!t.blend, shell: shellKind };
  }
  // The theme loader also runs here, a moment later: it sets this site's theme's colours and canvas on <html>. Whatever
  // it changes, the host's look is put back (only when something drifted, so this never loops).
  function drifted() {
    if (!look || !html.style || !html.style.getPropertyValue) return false;
    var ks = Object.keys(look.vars);
    for (var i = 0; i < ks.length; i++) {
      if (html.style.getPropertyValue(ks[i]).trim() !== look.vars[ks[i]] || html.style.getPropertyPriority(ks[i]) !== 'important') return true;
    }
    if (look.scheme && html.style.colorScheme !== look.scheme) return true;
    return !!look.blend && html.style.getPropertyValue('background').trim() !== 'transparent';
  }
  if (typeof MutationObserver === 'function') {
    new MutationObserver(function () { if (drifted()) applyTheme(look); }).observe(html, { attributes: true, attributeFilter: ['style'] });
  }
  try { applyTheme(JSON.parse(window.sessionStorage.getItem(THEME_KEY) || 'null')); } catch (e) { /* none kept, or no storage */ }
  function fallback() {
    if (!boot) return;
    var wait = boot.querySelector('.oc-embed-wait'); if (wait) wait.hidden = true;
    var bad = boot.querySelector('.oc-embed-trouble'); if (bad) bad.hidden = true;
    var fb = boot.querySelector('.oc-embed-fallback'); if (fb) fb.hidden = false;
  }
  // 12-23 (the owner on openvibe.live/chat at 390 px with POST /embed/session blocked: "Opening chat" still spinning after
  // 14 s, nothing to press). A sign-in that fails is tried again by itself after 1, 3 and 8 s, then when the network
  // comes back or the page is shown again. One request is out at a time: a newer token (another account) or Try again
  // stops the one out (or waits for it where it cannot be stopped), so a late answer never signs the frame in as someone
  // else and never opens the page twice. After
  // 6 s without Chat the page says so with a Try again button, and tells the host ('ov-chat-trouble'), which may ask for
  // another try ('ov-chat-retry').
  var RETRY_MS = [1000, 3000, 8000];
  var TROUBLE_MS = 6000;
  var ATTEMPT_MS = 15000;   // a request that hangs this long counts as failed
  var job = null;           // the newest sign-in: { token, origin, source, tries, done }
  var flight = null;        // the request now out
  var retryTimer = 0, troubleTimer = 0;
  function trouble() {
    troubleTimer = 0;
    if (!boot || !job || job.done) return;
    var wait = boot.querySelector('.oc-embed-wait'); if (wait) wait.hidden = true;
    var bad = boot.querySelector('.oc-embed-trouble'); if (bad) bad.hidden = false;
    try { job.source.postMessage({ type: 'ov-chat-trouble' }, job.origin); } catch (e) { /* the host left */ }
  }
  function attempt() {
    var j = job;
    if (!j || j.done) return;
    clearTimeout(retryTimer); retryTimer = 0;
    // A browser that cannot stop a request: the newest one goes when that one is back, so its cookie is the last set.
    if (flight && !flight.ctl) return;
    if (flight) { clearTimeout(flight.timer); try { flight.ctl.abort(); } catch (e) { /* gone */ } }
    var f = { ctl: typeof AbortController === 'function' ? new AbortController() : null, timer: 0 };
    flight = f;
    var signal = f.ctl ? f.ctl.signal : undefined;
    if (f.ctl) f.timer = setTimeout(function () { try { f.ctl.abort(); } catch (e) { /* gone */ } }, ATTEMPT_MS);
    // This request's answer counts only while it is the newest; one that is not hands over to the newest.
    var mine = function () {
      if (flight !== f) return false;
      if (job === j && !j.done) return true;
      clearTimeout(f.timer); flight = null; attempt();
      return false;
    };
    fetch('/embed/session', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, signal: signal,
      body: JSON.stringify({ token: typeof j.token === 'string' && j.token ? j.token : null, origin: j.origin }),
    }).then(function (r) {
      if (!r.ok) throw new Error('refused');
      if (flight !== f || job !== j) throw new Error('stale');
      return fetch('/embed/whoami', { credentials: 'same-origin', cache: 'no-store', signal: signal });
    }).then(function (r) {
      if (!r.ok) throw new Error('no answer');
      return r.json();
    }).then(function (who) {
      if (!mine()) return;
      clearTimeout(f.timer); flight = null; j.done = true;
      clearTimeout(troubleTimer); troubleTimer = 0;
      try { j.source.postMessage({ type: 'ov-chat-ready', signed_in: !!(who && who.signed_in) }, j.origin); } catch (e) { /* the host left */ }
      if (!boot) return;
      var dest = boot.getAttribute('data-path') || '/';
      // A public channel room stays readable signed-out: when the session did not hold (a browser that
      // keeps no cookies at all), still land there read-only instead of the fallback. Elsewhere the
      // fallback stands — those pages need the sign-in this frame cannot keep.
      // The path is this site's own (the server lets only "/<path>" through), split by hand: no URL object, so nothing
      // here can throw and leave the frame on "Opening chat" after the sign-in already counted as done.
      var hashAt = dest.indexOf('#');
      var hash = hashAt < 0 ? '' : dest.slice(hashAt);
      var head = hashAt < 0 ? dest : dest.slice(0, hashAt);
      var queryAt = head.indexOf('?');
      var pathname = queryAt < 0 ? head : head.slice(0, queryAt);
      var publicRoom = /^\/channel\/[A-Za-z0-9._-]{1,80}\/?$/.test(pathname);
      if (j.token && !(who && who.signed_in) && !publicRoom) { fallback(); return; }
      // Other destinations still use the partitioned embed cookie, including Global's exact / URL.
      // Public channel pages may name the allowed parent without a cookie (one oc_from, this host's). Add the query
      // before the hash so a deep link keeps its fragment.
      if (publicRoom) {
        var query = (queryAt < 0 ? '' : head.slice(queryAt + 1)).split('&').filter(function (kv) { return kv && kv.split('=')[0] !== 'oc_from'; });
        query.push('oc_from=' + encodeURIComponent(j.origin));
        dest = pathname + '?' + query.join('&') + hash;
      }
      location.replace(dest);
    }, function () {
      // No answer: tried again after 1, 3 and 8 s; at 6 s the page and the host are told ('ov-chat-trouble'), so the
      // host gives up into its fallback instead of spinning on "Opening chat".
      if (!mine()) return;
      clearTimeout(f.timer); flight = null;
      if (j.tries < RETRY_MS.length) retryTimer = setTimeout(attempt, RETRY_MS[j.tries++]);
    });
  }
  function signIn(token, origin, source) {
    job = { token: token, origin: origin, source: source, tries: 0, done: false };
    if (boot && !troubleTimer) troubleTimer = setTimeout(trouble, TROUBLE_MS);
    attempt();
  }
  /** Try again now: by the button or the host (from the start of the 1, 3, 8 s), or when the network or the page is back. */
  function again(now) {
    if (!job || job.done) return;
    if (now) { job.tries = 0; attempt(); return; }
    if (!flight) attempt();
  }
  window.addEventListener('online', function () { again(false); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) again(false); });
  var retryButton = boot && boot.querySelector('.oc-embed-retry');
  if (retryButton) retryButton.addEventListener('click', function () { again(true); });
  // The person's token, as the host last sent it: the composer sends a picked file to Media with it. An embedded page
  // has no navbar (the host has one), so the composer's OpenVibeNavbar.viewerToken() is this; without it the Add sheet
  // offered no Images or Files (the owner's phone, 12-12: "can't attach images or files").
  var latest = '';
  // The host that understands ov-chat-navigate says so on hello. An older host gets the normal link.
  var hostNavigates = false;
  // New hosts offer their own Shared menu. Keep the earlier sidebar protocol
  // for hosts with no such menu; an old offer cannot hide the local fallback.
  var hostMenu = false, menuWatch = [];
  var sidebarToggle = null;
  var hostSidebar = { active: false, open: false };
  var hostSidebarWatch = [];
  function tellHostSidebar() {
    for (var i = 0; i < hostSidebarWatch.length; i++) {
      try { hostSidebarWatch[i]({ active: hostSidebar.active, open: hostSidebar.open }); } catch (err) { /* Chat's page */ }
    }
  }
  window.OVChatEmbedFrame = {
    /** Ask the host for its normal site menu, only while it offers one. */
    menu: function () {
      if (!hostMenu) return false;
      allowed.forEach(function (o) { try { window.parent.postMessage({ type: 'ov-chat-menu' }, o); } catch (err) { /* host left */ } });
      return true;
    },
    onMenuHost: function (fn) {
      if (typeof fn !== 'function') return;
      menuWatch.push(fn);
      fn(hostMenu);
    },
    /** Tell the host's navbar whether this page has the Global sidebar and whether it is open (or hide the slot). */
    sidebar: function (state) {
      var available = !!(state && state.available);
      var msg = { type: 'ov-chat-sidebar', available: available, open: available ? !!(state && state.open) : false };
      allowed.forEach(function (o) { try { window.parent.postMessage(msg, o); } catch (err) { /* the host left */ } });
    },
    /** Chat's shell registers how the host's navbar button toggles the same sidebar. */
    onSidebarToggle: function (fn) { sidebarToggle = typeof fn === 'function' ? fn : null; },
    /** Chat's shell hears whether the host's own navbar button is really mounted (active) and the drawer is open. */
    onSidebarHost: function (fn) {
      if (typeof fn !== 'function') return;
      hostSidebarWatch.push(fn);
      try { fn({ active: hostSidebar.active, open: hostSidebar.open }); } catch (err) { /* Chat's page */ }
    },
    hostSidebar: function () { return { active: hostSidebar.active, open: hostSidebar.open }; },
  };
  if (!window.OpenVibeNavbar) window.OpenVibeNavbar = { viewerToken: function () { return latest; } };
  window.addEventListener('message', function (e) {
    if (allowed.indexOf(e.origin) < 0 || !e.data) return;
    // Only the embedding parent can say it navigates; another window on a listed site cannot turn interception on.
    if (e.data.type === 'ov-chat-capabilities') { if (e.source === window.parent) hostNavigates = e.data.navigate === true; return; }
    if (e.data.type === 'ov-chat-retry') { if (e.source === window.parent) again(true); return; }
    if (e.data.type === 'ov-chat-menu-host') {
      if (e.source !== window.parent) return;
      hostMenu = e.data.menu === true;
      menuWatch.forEach(function (fn) { try { fn(hostMenu); } catch (err) { /* Chat's page */ } });
      return;
    }
    if (e.data.type === 'ov-chat-sidebar-host') {
      if (e.source !== window.parent) return;
      hostSidebar = { active: e.data.active === true, open: e.data.open === true };
      tellHostSidebar();
      return;
    }
    if (e.data.type === 'ov-chat-sidebar-toggle') {
      if (e.source === window.parent && sidebarToggle) { try { sidebarToggle(); } catch (err) { /* Chat's page */ } }
      return;
    }
    if (e.data.type === 'ov-chat-theme') {
      var look = { vars: e.data.vars, scheme: e.data.scheme, blend: !!e.data.blend, shell: e.data.shell };
      applyTheme(look);
      try { window.sessionStorage.setItem(THEME_KEY, JSON.stringify(look)); } catch (err) { /* no storage: the host sends it again */ }
      return;
    }
    if (e.data.type !== 'ov-chat-token') return;
    var t = e.data.token;
    if (t != null && (typeof t !== 'string' || t.length > 8192)) return;
    latest = typeof t === 'string' ? t : '';
    signIn(t, e.origin, e.source);
  });
  // Signing in happens on the host, never inside the frame (12-11): a sign-in link asks the host, which signs the person
  // in on its own site and hands the frame the new token.
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    // Explicit targets, downloads and modified clicks keep the browser's own behaviour.
    if (a.hasAttribute('download') || (a.target && a.target !== '_self')) return;
    var href = a.getAttribute('href') || '';
    // A link to Live (a live chip, a channel) belongs at the host's top level, never as a second site inside the frame.
    try {
      var target = new URL(a.href || href, location.href);
      if (target.origin === 'https://openvibe.live' && hostNavigates && /^\/@[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_-]+)?\/?$/.test(target.pathname)) {
        e.preventDefault();
        allowed.forEach(function (o) { try { window.parent.postMessage({ type: 'ov-chat-navigate', href: target.href }, o); } catch (err) { /* not this one */ } });
        return;
      }
    } catch (err) { /* a malformed href stays in the frame */ }
    if (!/^\/auth\/login(?:[?#]|$)/.test(href)) return;
    e.preventDefault();
    allowed.forEach(function (o) { try { window.parent.postMessage({ type: 'ov-chat-signin' }, o); } catch (err) { /* not this one */ } });
  }, true);
  // Say hello to the host: only the site that is really the parent receives it.
  allowed.forEach(function (o) { try { window.parent.postMessage({ type: 'ov-chat-hello', path: location.pathname }, o); } catch (e) { /* not this one */ } });
  // No host answered at all: Chat on its own. A sign-in that started has its own words (trouble, above).
  if (boot) setTimeout(function () { if (!job && !document.hidden && boot.isConnected) fallback(); }, 8000);
})();
