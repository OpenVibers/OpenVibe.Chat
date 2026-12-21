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
    var fb = boot.querySelector('.oc-embed-fallback'); if (fb) fb.hidden = false;
  }
  function signIn(token, origin, source) {
    return fetch('/embed/session', {
      method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: typeof token === 'string' && token ? token : null, origin: origin }),
    }).then(function (r) {
      if (!r.ok) throw new Error('refused');
      return fetch('/embed/whoami', { credentials: 'same-origin', cache: 'no-store' });
    }).then(function (r) { return r.json(); }).then(function (who) {
      try { source.postMessage({ type: 'ov-chat-ready', signed_in: !!(who && who.signed_in) }, origin); } catch (e) { /* the host left */ }
      if (!boot) return;
      var dest = boot.getAttribute('data-path') || '/';
      // A public channel room stays readable signed-out: when the session did not hold (a browser that
      // keeps no cookies at all), still land there read-only instead of the fallback. Elsewhere the
      // fallback stands — those pages need the sign-in this frame cannot keep.
      var target = new URL(dest, location.origin);
      var publicRoom = /^\/channel\/[A-Za-z0-9._-]{1,80}\/?$/.test(target.pathname);
      if (token && !(who && who.signed_in) && !publicRoom) { fallback(); return; }
      // Other destinations still use the partitioned embed cookie, including Global's exact / URL.
      // Public channel pages may name the allowed parent without a cookie. Add the query before
      // the hash so a deep link keeps its fragment.
      if (publicRoom) { target.searchParams.set('oc_from', origin); dest = target.pathname + target.search + target.hash; }
      location.replace(dest);
    }).catch(function () {
      // No answer from the session check must still answer the host: ov-chat-ready signed_in:false is
      // what lets it give up into its fallback instead of spinning on "Opening chat" forever (the
      // frame's own fallback link is invisible until the host marks the frame ready).
      try { source.postMessage({ type: 'ov-chat-ready', signed_in: false }, origin); } catch (e) { /* the host left */ }
      fallback();
    });
  }
  // The person's token, as the host last sent it: the composer sends a picked file to Media with it. An embedded page
  // has no navbar (the host has one), so the composer's OpenVibeNavbar.viewerToken() is this; without it the Add sheet
  // offered no Images or Files (the owner's phone, 12-12: "can't attach images or files").
  var latest = '';
  // The host that understands ov-chat-navigate says so on hello. An older host gets the normal link.
  var hostNavigates = false;
  var sidebarToggle = null;
  var hostSidebar = { active: false, open: false };
  var hostSidebarWatch = [];
  function tellHostSidebar() {
    for (var i = 0; i < hostSidebarWatch.length; i++) {
      try { hostSidebarWatch[i]({ active: hostSidebar.active, open: hostSidebar.open }); } catch (err) { /* Chat's page */ }
    }
  }
  window.OVChatEmbedFrame = {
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
  if (boot) setTimeout(function () { if (!document.hidden && boot.isConnected) fallback(); }, 8000);
})();
