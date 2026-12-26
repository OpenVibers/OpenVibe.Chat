/* The room frame's light or dark and its motion, on <html> before the first paint (server/web/room-embed-pages.js loads
   this in <head>, not deferred, so the server's first page of names is drawn right, then every live and caught-up line).
   embed.css picks its light or dark ground by prefers-color-scheme; openvibe-shared items.css draws a name effect for a
   light page only under html[data-theme-mode=light], so the same question sets that here, and the effects keep their
   contrast on either ground. A visitor whose system asks for less motion gets html[data-ov-motion=off]: the names and
   hats keep their colour and nothing loops (embed.css). Both follow the system when it changes. */
(function () {
  'use strict';
  var html = document.documentElement;
  function query(q) { try { return window.matchMedia ? window.matchMedia(q) : null; } catch (e) { return null; } }
  var dark = query('(prefers-color-scheme: dark)'), calm = query('(prefers-reduced-motion: reduce)');
  function apply() {
    html.setAttribute('data-theme-mode', dark && dark.matches ? 'dark' : 'light');
    if (calm && calm.matches) html.setAttribute('data-ov-motion', 'off'); else html.removeAttribute('data-ov-motion');
  }
  function follow(q) { if (!q) return; if (q.addEventListener) q.addEventListener('change', apply); else if (q.addListener) q.addListener(apply); }
  apply();
  follow(dark);
  follow(calm);
})();
