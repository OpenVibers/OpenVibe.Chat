/* openvibe.chat — the app shell on the page (the plan, 2026-11-09, stage V2): the phone's panels and the swipe
 * between them, the members toggle, and the shared user popout on every name.
 *
 * The page reads and works without this file: the shell is server-rendered, and the panels are links to the same
 * places. This adds the gestures and the popout. */
(function () {
  'use strict';

  // A face whose picture does not load (12-22, plan 06 ID-02: Network's /avatar/u/<subject> or a Media picture that is
  // gone or unreachable) shows the person's letters, which server/web/ui.js put on the picture (data-oc-av-letters),
  // never a broken image. One capture listener (a picture's error does not bubble; the CSP allows no inline onerror),
  // and the pictures that failed before this file ran.
  function avatarLetters(img) {
    if (!img || img.tagName !== 'IMG' || !img.hasAttribute('data-oc-av-letters') || !img.parentNode) return;
    img.parentNode.replaceChild(document.createTextNode(img.getAttribute('data-oc-av-letters') || '?'), img);
  }
  document.addEventListener('error', function (e) { avatarLetters(e && e.target); }, true);
  Array.prototype.forEach.call(document.querySelectorAll('img[data-oc-av-letters]'), function (img) {
    if (img.complete && img.naturalWidth === 0 && img.getAttribute('src')) avatarLetters(img);
  });

  // ── One more view choice for an admin (server/web/admin-rows.js puts the switch on an admin's page, nobody else's): on
  // by default, kept in this browser, at once. Off, the rows it is about leave this screen (chat.css) and the runs around
  // them are grouped again as if they were not there (groupMessages), so a person's next line still has their name. ──
  var ADMIN_ROWS_KEY = 'oc-admin-rows', regroups = [];
  function adminRowsOff() { return document.documentElement.classList.contains('oc-admin-rows-off') && !!document.querySelector('[data-oc-admin-rows]'); }
  document.addEventListener('click', function (e) {
    var sw = e.target && e.target.closest && e.target.closest('[data-oc-admin-rows]');
    if (!sw) return;
    var off = sw.getAttribute('aria-pressed') !== 'false';
    sw.setAttribute('aria-pressed', String(!off));
    document.documentElement.classList.toggle('oc-admin-rows-off', off);
    try { if (off) window.localStorage.setItem(ADMIN_ROWS_KEY, 'off'); else window.localStorage.removeItem(ADMIN_ROWS_KEY); } catch (err) { /* private window: this page only */ }
    document.dispatchEvent(new Event('oc-admin-rows'));
  });
  document.addEventListener('oc-admin-rows', function () { regroups.forEach(function (fn) { fn(); }); });

  var app = document.querySelector('[data-oc-app]');
  if (!app) {
    groupMessages(document.querySelector('[data-oc-global-feed]'));
    return;
  }

  // Settings: Save stays at the end of the form until something is changed, then it holds the bottom of the screen so
  // it is in reach (UI note #167, 12-09: at 320 px the always-sticky Save covered the badges switch and the next row).
  // Back to unchanged after a submit, and on a page restored from the back-forward cache. Here, before the people and
  // messages part below returns on a page with neither (the settings page is one).
  var settingsForm = document.querySelector('form.oc-settings');
  if (settingsForm) {
    var mark = function () { settingsForm.classList.add('is-changed'); };
    settingsForm.addEventListener('input', mark);
    settingsForm.addEventListener('change', mark);
    settingsForm.addEventListener('submit', function () { settingsForm.classList.remove('is-changed'); });
    window.addEventListener('pageshow', function (e) { if (e.persisted) settingsForm.classList.remove('is-changed'); });
  }

  // ── The Start sheet opens from any link to it (the rail's +, the side column, the Start card), so it needs no bar
  // of its own while closed (chat-shell.css hides that bar once this runs; without this file the bar stays) ──
  document.documentElement.classList.add('oc-js');
  function openSheet() {
    var sheet = document.getElementById('oc-new-server');
    if (!sheet) return false;
    sheet.open = true;
    var page = sheet.closest('.oc-page');
    if (page) page.scrollTo({ top: Math.max(0, sheet.offsetTop - page.offsetTop - 12) });
    var first = sheet.querySelector('input:not([type=hidden]):not([type=radio]), input[type=radio]:checked, select, textarea');
    if (first) first.focus({ preventScroll: true });
    return true;
  }
  // "Find or start a conversation" (the side column, and the only way on a phone): the people picker on Messages, open, with the cursor in it.
  // The link pointed at a form that became this picker, and did nothing (2026-12-07).
  function openPicker() {
    var picker = document.getElementById('oc-new');
    if (!picker) return false;
    panel('main');   // a phone shows the list first; the picker is in the page beside it
    picker.open = true;
    var search = picker.querySelector('input[type=search]');
    if (search) search.focus({ preventScroll: true });
    return true;
  }
  // A forum channel's New post (12-12): the card opens with the cursor in its title.
  function openForumPost() {
    var card = document.getElementById('oc-forum-new');
    if (!card) return false;
    card.open = true;
    card.scrollIntoView({ block: 'nearest' });
    var title = card.querySelector('input[name=title]');
    if (title) title.focus({ preventScroll: true });
    return true;
  }
  var OPEN = { '#oc-new-server': openSheet, '#oc-new': openPicker, '#oc-forum-new': openForumPost };
  function openHash() { var f = OPEN[location.hash]; return f ? f() : false; }
  window.addEventListener('hashchange', openHash);
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href*="#oc-new"]');
    var hash = a ? a.getAttribute('href').replace(/^[^#]*/, '') : '';
    if (!OPEN[hash] || !document.getElementById(hash.slice(1))) return;
    e.preventDefault();
    if (location.hash !== hash) history.replaceState(null, '', hash);
    OPEN[hash]();
  });
  document.addEventListener('pointerdown', function (e) {
    var picker = document.getElementById('oc-new');
    if (picker && picker.open && !picker.contains(e.target)) picker.open = false;
  });
  document.addEventListener('keydown', function (e) {
    var picker = document.getElementById('oc-new');
    if (e.key !== 'Escape' || !picker || !picker.open) return;
    picker.open = false;
    picker.querySelector('summary').focus();
  });

  // ── The panels: the side column on the left, the people on the right, the conversation between them ──
  // Global's own navigation (#oc-global-nav in the side column) starts closed on a computer and a phone. The server
  // renders its fallback sidebar opener (#oc-global-nav-toggle), so it works without JavaScript (the link loads /?panel=side)
  // and in older embeds or hosts with no navbar. Progressive enhancement hides that in-frame opener only after a
  // working host/navbar button is confirmed: the shared navbar's leading page slot (OpenVibeNavbar.lead) on direct
  // openvibe.chat, or the embedding host's { type: 'ov-chat-sidebar-host', active: true } after it has mounted its own
  // navbar trigger. Chat tells the host whether the Global sidebar is available and open (ov-chat-sidebar) and its
  // slot asks the frame to toggle it (ov-chat-sidebar-toggle); only the embedding parent can answer.
  // With the Shared menu available, use the real Menu button beside Global instead, with no Chat drawer/lead.
  var globalSide = app.querySelector(':scope > .oc-side > #oc-global-nav');
  var hasGlobalNav = !!globalSide;
  var globalNavToggle = document.querySelector('.oc-global-nav-toggle');
  var globalMenuToggle = document.querySelector('.oc-global-menu-toggle');
  var globalSideCol = hasGlobalNav && globalSide.parentNode;
  var globalMain = hasGlobalNav && app.querySelector(':scope > .oc-col-main');
  var sharedMenu = false, menuPending = false, hostMenuAsked = false, directMenuFailed = false;
  var globalRail = hasGlobalNav && app.querySelector('.oc-rail-global.is-active');
  var sidebarLead = null;
  var directLeadConfirmed = false;
  var hostSidebarActive = false;
  var sidebarBridge = window.OVChatEmbedFrame && typeof window.OVChatEmbedFrame.sidebar === 'function' ? window.OVChatEmbedFrame : null;
  function sidebarOpen() { return app.getAttribute('data-oc-panel') === 'side'; }
  function syncSidebarToggle() {
    if (!globalNavToggle) return;
    if (hasGlobalNav && (sharedMenu || hostSidebarActive || directLeadConfirmed)) globalNavToggle.setAttribute('hidden', '');
    else globalNavToggle.removeAttribute('hidden');
  }
  function updateSidebarLead() {
    if (!hasGlobalNav || sharedMenu) return;
    var open = sidebarOpen();
    if (globalNavToggle) globalNavToggle.setAttribute('aria-expanded', String(open));
    if (sidebarBridge) sidebarBridge.sidebar({ available: true, open: open });
    if (sidebarLead) sidebarLead.set({ expanded: open });
  }
  function toggleGlobalSidebar() {
    if (sharedMenu) return;
    panel(sidebarOpen() ? 'main' : 'side');
  }
  function directLeadUsable() {
    if (sharedMenu || sidebarBridge || !hasGlobalNav || !sidebarLead) return false;
    var lead = document.getElementById('ovnav-lead');
    if (!lead || lead.ownerDocument !== document || !lead.getClientRects().length) return false;
    var nav = window.OpenVibeNavbar;
    if (nav && typeof nav.getElement === 'function') {
      var bar = nav.getElement();
      if (!bar || !bar.contains(lead)) return false;
    }
    var style = window.getComputedStyle ? window.getComputedStyle(lead) : null;
    return !style || (style.display !== 'none' && style.visibility !== 'hidden');
  }
  function confirmDirectLead(n) {
    if (sharedMenu || sidebarBridge || !hasGlobalNav || !sidebarLead) return;
    if (directLeadUsable()) {
      directLeadConfirmed = true;
      syncSidebarToggle();
      if (sidebarLead) sidebarLead.set({ expanded: sidebarOpen() });
      return;
    }
    if ((n || 0) < 40) setTimeout(function () { confirmDirectLead((n || 0) + 1); }, 125);
  }
  function takeSidebarLead(n) {
    if (sharedMenu || directMenuFailed || !hasGlobalNav || sidebarBridge) return;
    var nav = window.OpenVibeNavbar;
    if (!nav || typeof nav.lead !== 'function' || !nav.getElement || !nav.getElement()) {
      if ((n || 0) < 40) setTimeout(function () { takeSidebarLead((n || 0) + 1); }, 125);
      return;
    }
    if (directMenuAvailable()) { setSharedMenu(true); return; }
    try {
      sidebarLead = nav.lead({
        icon: 'sidebar', label: 'Chat navigation', controls: 'oc-global-nav',
        expanded: sidebarOpen(), onClick: toggleGlobalSidebar,
      });
    } catch (err) { sidebarLead = null; }
    confirmDirectLead(0);
  }
  function applyHostSidebar(state) {
    if (sharedMenu) return;
    hostSidebarActive = !!(state && state.active);
    syncSidebarToggle();
  }
  function directMenuAvailable() {
    var nav = window.OpenVibeNavbar;
    return !!(!sidebarBridge && !directMenuFailed && nav && typeof nav.hasMenu === 'function' &&
      typeof nav.toggleMenu === 'function' && nav.hasMenu());
  }
  function setSharedMenu(on, openFallback) {
    if (!hasGlobalNav || !globalMenuToggle || sharedMenu === on) return;
    var active = document.activeElement;
    if (on) {
      var moveFocus = active === globalNavToggle || (globalSideCol && globalSideCol.contains(active)) ||
        (sidebarOpen() && active === globalRail) || (sidebarLead && active === document.getElementById('ovnav-lead'));
      if (sidebarOpen()) panel('main');
      sharedMenu = true;
      hostSidebarActive = false;
      directLeadConfirmed = false;
      if (sidebarLead) { sidebarLead.remove(); sidebarLead = null; }
      if (sidebarBridge) sidebarBridge.sidebar({ available: false, open: false });
      // The shared menu is the only panel in this mode. Keep the same feed
      // (and retain the fallback node in memory in case the menu can't load).
      globalSideCol.remove();
      globalMenuToggle.hidden = false;
      syncSidebarToggle();
      if (moveFocus) globalMenuToggle.focus({ preventScroll: true });
    } else {
      sharedMenu = false;
      app.insertBefore(globalSideCol, globalMain);
      globalMenuToggle.hidden = true;
      syncSidebarToggle();
      updateSidebarLead();
      if (openFallback) panel('side');
      else if (active === globalMenuToggle && globalNavToggle.getClientRects().length) globalNavToggle.focus({ preventScroll: true });
    }
  }
  function watchDirectMenu(n) {
    if (sharedMenu || directMenuFailed || sidebarBridge || !hasGlobalNav) return;
    if (directMenuAvailable()) { setSharedMenu(true); return; }
    // Navbar init comes at DOMContentLoaded; its menu may be drawn later.
    if ((n || 0) < 40) setTimeout(function () { watchDirectMenu((n || 0) + 1); }, 125);
  }
  if (globalMenuToggle) globalMenuToggle.addEventListener('click', function () {
    if (!sharedMenu || menuPending) return;
    if (sidebarBridge) {
      hostMenuAsked = true;
      if (!sidebarBridge.menu()) { hostMenuAsked = false; setSharedMenu(false, true); }
      return;
    }
    menuPending = true;
    var answer;
    try { answer = directMenuAvailable() ? window.OpenVibeNavbar.toggleMenu() : false; } catch (err) { answer = false; }
    // A menu script that never answers must not leave the only navigation button stuck.
    var settled = false;
    var timer = setTimeout(function () { settle(false); }, 2000);
    function settle(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      menuPending = false;
      if (!ok) { directMenuFailed = true; setSharedMenu(false, true); }
    }
    Promise.resolve(answer).then(function (ok) { return ok === true; }, function () { return false; }).then(function (ok) {
      // Shared answers true only after it has drawn its menu. Past the timeout the fallback is already open, so that
      // late menu is closed again: one press, one menu.
      if (settled) { if (ok) closeLateSharedMenu(); return; }
      settle(ok);
    });
  });
  function closeLateSharedMenu() {
    var search = window.OpenVibeSearch;
    if (!search || typeof search.close !== 'function') return;
    try { search.close(); } catch (err) { /* Shared's own close */ }
  }
  function focusGlobalSidebar() {
    if (!hasGlobalNav) return;
    var target = globalRail && globalRail.getClientRects().length ? globalRail : null;
    if (!target) target = globalSide.querySelector('a[href], button, [tabindex]') || globalSide;
    if (target === globalSide && !globalSide.hasAttribute('tabindex')) globalSide.setAttribute('tabindex', '-1');
    if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
  }
  function focusSidebarOpener() {
    // A host with its own navbar trigger restores focus there when ov-chat-sidebar open:false arrives; otherwise the
    // local confirmed navbar slot or the in-frame fallback opener takes focus back.
    if (hostSidebarActive) return;
    var lead = document.getElementById('ovnav-lead');
    if (lead && lead.getClientRects().length && lead.closest('.openvibe-navbar')) { lead.focus({ preventScroll: true }); return; }
    if (globalNavToggle && globalNavToggle.getClientRects().length) globalNavToggle.focus({ preventScroll: true });
  }
  var channelNav = app.querySelector('.oc-channel-nav');
  var channelReturn = channelNav && app.querySelector('.oc-channel-return');
  function panel(name) {
    if (sharedMenu && hasGlobalNav && name === 'side') return;
    var was = app.getAttribute('data-oc-panel');
    app.setAttribute('data-oc-panel', name);
    if (hasGlobalNav) {
      updateSidebarLead();
      if (name === 'side' && was !== name) focusGlobalSidebar();
      if (name === 'main' && was === 'side') focusSidebarOpener();
    }
    if (channelNav && channelReturn) {
      channelNav.setAttribute('aria-expanded', String(name === 'side'));
      if (name === 'side' && was !== name) channelReturn.focus({ preventScroll: true });
      if (name === 'main' && was === 'side') channelNav.focus({ preventScroll: true });
    }
    app.classList.toggle('is-members', name === 'members');
    document.querySelectorAll('[data-oc-panel-toggle]').forEach(function (b) {
      b.setAttribute('aria-pressed', b.getAttribute('data-oc-panel-toggle') === name ? 'true' : 'false');
    });
  }
  app.addEventListener('ov:chat:show-conversation', function () { panel('main'); });
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-oc-panel]');
    if (!b || b === app) return;
    var to = b.getAttribute('data-oc-panel');
    if (!to || (b.tagName === 'A' && (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey))) return;
    e.preventDefault();
    panel(app.getAttribute('data-oc-panel') === to ? 'main' : to);
  });
  document.querySelectorAll('[data-oc-panel-toggle]').forEach(function (b) {
    b.addEventListener('click', function () { panel(b.getAttribute('data-oc-panel-toggle')); });
  });
  if (sidebarBridge) {
    if (typeof sidebarBridge.onSidebarToggle === 'function') sidebarBridge.onSidebarToggle(toggleGlobalSidebar);
    if (typeof sidebarBridge.onSidebarHost === 'function') sidebarBridge.onSidebarHost(applyHostSidebar);
    if (typeof sidebarBridge.onMenuHost === 'function') sidebarBridge.onMenuHost(function (on) {
      var failed = !on && hostMenuAsked;
      if (!on) hostMenuAsked = false;
      setSharedMenu(on, failed);
    });
    if (hasGlobalNav) updateSidebarLead();
    else sidebarBridge.sidebar({ available: false, open: false });
  } else if (hasGlobalNav) {
    // The direct navbar is initialized at DOMContentLoaded, which a later deferred script can delay.
    // Keep the fallback available meanwhile; start the bounded retries just once, when the navbar can mount.
    var directStarted = false;
    var startDirectNavigation = function () {
      if (directStarted) return;
      directStarted = true;
      watchDirectMenu(0);
      takeSidebarLead(0);
    };
    if (document.readyState === 'complete') startDirectNavigation();
    else {
      document.addEventListener('DOMContentLoaded', startDirectNavigation, { once: true });
      // Also cover an interactive document whose DOMContentLoaded has already fired.
      window.addEventListener('load', startDirectNavigation, { once: true });
    }
  }
  syncSidebarToggle();

  if (hasGlobalNav || channelNav) document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && sidebarOpen() && !e.defaultPrevented &&
        e.target.closest && e.target.closest('.oc-side, .oc-rail, #ovnav-lead, .oc-global-nav-toggle, .oc-channel-nav')) {
      e.preventDefault();
      panel('main');
    }
  });

  // ── The phone: swipe right from the conversation for the side column, left for the people ──
  if (window.matchMedia && window.matchMedia('(max-width: 760px)').matches && window.PointerEvent) {
    var startX = 0, startY = 0, tracking = false;
    app.addEventListener('pointerdown', function (e) {
      if (e.pointerType !== 'touch') return;
      startX = e.clientX; startY = e.clientY; tracking = true;
    }, { passive: true });
    app.addEventListener('pointerup', function (e) {
      if (!tracking) return;
      tracking = false;
      var dx = e.clientX - startX, dy = e.clientY - startY;
      if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx)) return;
      var here = app.getAttribute('data-oc-panel');
      if (dx > 0 && here === 'main' && (!channelNav || channelNav.getClientRects().length)) panel('side');
      else if (dx > 0 && here === 'members') panel('main');
      else if (dx < 0 && here === 'main' && !hasGlobalNav && !channelNav) panel('members');
      else if (dx < 0 && here === 'side') panel('main');
    }, { passive: true });
  }

  // ── Copy a link (the invite at the end of the Start sheet) ──
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('[data-oc-copy]');
    if (!b) return;
    e.preventDefault();
    var text = b.getAttribute('data-oc-copy') || '';
    var done = function () { var old = b.textContent; b.textContent = 'Copied'; setTimeout(function () { b.textContent = old; }, 1400); };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, function () { });
    else {
      var input = document.createElement('textarea');
      input.value = text; document.body.appendChild(input); input.select();
      try { document.execCommand('copy'); done(); } catch (err) { /* nothing to copy with */ }
      input.remove();
    }
  });

  // ── The rail: on a computer one label follows the tile under the pointer (the rail scrolls, so a label inside it
  // would be cut off); on a phone the strip fades at the edge that has more, and starts with the open place in view ──
  var isPhone = function () { return !!(window.matchMedia && window.matchMedia('(max-width: 760px)').matches); };
  var railEl = app.querySelector('.oc-rail');
  if (railEl) {
    var tip = null;
    var showTip = function (el) {
      var label = el.querySelector('.oc-rail-label');
      if (!label || isPhone()) return;
      if (!tip) { tip = document.createElement('span'); tip.className = 'oc-rail-tip'; tip.setAttribute('aria-hidden', 'true'); document.body.appendChild(tip); }
      var box = el.getBoundingClientRect();
      tip.textContent = label.textContent;
      tip.style.left = Math.round(box.right + 4) + 'px';
      tip.style.top = Math.round(box.top + box.height / 2) + 'px';
      tip.classList.add('is-on');
    };
    var hideTip = function () { if (tip) tip.classList.remove('is-on'); };
    var placeOf = function (e) { return e.target && e.target.closest ? e.target.closest('.oc-rail-icon') : null; };
    railEl.addEventListener('pointerover', function (e) { var el = placeOf(e); if (el && e.pointerType !== 'touch') showTip(el); });
    railEl.addEventListener('pointerout', function (e) { var el = placeOf(e); if (el && !el.contains(e.relatedTarget)) hideTip(); });
    railEl.addEventListener('focusin', function (e) { var el = placeOf(e); if (el && el.matches(':focus-visible')) showTip(el); });
    railEl.addEventListener('focusout', hideTip);
    railEl.addEventListener('scroll', hideTip, { passive: true });
  }

  // ── A phone's two levels: the list (the rail and the list beside it), then the conversation ──
  // A first-contact Call draft is a conversation even before it has a composer; so is one covered while you are live.
  var talk = app.querySelector(':scope > .oc-col-main > :is(.oc-dock, .oc-compose, .oc-dm-call-confirm), #oc-covered');
  var sideCol = app.querySelector(':scope > .oc-side');
  var phone = function () { return window.matchMedia && window.matchMedia('(max-width: 760px)').matches; };
  // The place that is open, pressed again from the list: back into its conversation, with no reload.
  document.addEventListener('click', function (e) {
    var here = e.target.closest && e.target.closest('.oc-rail-icon.is-active');
    if (!here || (!hasGlobalNav && (!phone() || !talk)) || app.getAttribute('data-oc-panel') !== 'side' || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    panel('main');
  });
  // A page with a list beside it and no conversation of its own (your conversations) opens on the list.
  if (phone() && sideCol && !talk && app.querySelector('.oc-rail-home.is-active') && !/[?&]panel=main\b/.test(location.search)) panel('side');
  openHash();   // after the line above: a link to the picker from another page wins over the list
  // A page head with no way back of its own gets the way to the list.
  var pageHead = app.querySelector(':scope > .oc-col-main > .oc-page-head, :scope > .oc-col-main > .oc-page > .oc-page-head');
  if (pageHead && sideCol && !pageHead.querySelector('.oc-back, .oc-tolist')) {
    var lb = document.createElement('button');
    lb.type = 'button'; lb.className = 'oc-icon-btn oc-tolist'; lb.setAttribute('data-oc-panel', 'side'); lb.setAttribute('aria-label', 'All chats'); lb.title = 'All chats';
    lb.innerHTML = '<svg class="oc-i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M14.5 5.500 8 12l6.500 6.500" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    pageHead.insertBefore(lb, pageHead.firstChild);
  }

  // ── Messages grouped by who said them: a run from one person within five minutes shows their mark, name and the
  // time once; a line says where the day changes. New and older messages are grouped as they arrive. ──
  function groupMessages(feed) {
    if (!feed || (!feed.hasAttribute('data-oc-global-feed') && !feed.querySelector(':scope > .oc-msg > .oc-name'))) return;
    var dayOf = function (d) { return d.getFullYear() + '-' + d.getMonth() + '-' + d.getDate(); };
    var dayName = function (d) {
      var now = new Date(), y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
      if (dayOf(d) === dayOf(now)) return 'Today';
      if (dayOf(d) === dayOf(y)) return 'Yesterday';
      return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
    };
    var grouping = false;
    // Group by identities, never by the visible name, title, decorations or platform badge.
    var subjectId = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
    var stableId = /^[1-9][0-9]*$/;
    var senderKey = function (li, name) {
      if (!name || li.matches('.oc-msg-ai, .oc-msg-agent, .oc-ai, [data-ai]')) return null;
      var marked = name.querySelector('[data-ov-subject]');
      var subject = name.getAttribute('data-subject') || name.getAttribute('data-ov-subject') || (marked && marked.getAttribute('data-ov-subject'));
      if (subjectId.test(subject)) return 'subject:' + subject;
      if (stableId.test(li.dataset.user)) return 'user:' + li.dataset.user;
      return li.dataset.authorRelay ? 'relay:' + li.dataset.authorRelay : null;
    };
    var whereKey = function (li, w) {
      if (stableId.test(li.dataset.stream)) return 'stream:' + li.dataset.stream;
      if (stableId.test(li.dataset.channelOwner)) return 'channel:' + li.dataset.channelOwner;
      var route = w && /^https:\/\/openvibe\.live\/u\/(usr_[0-9A-HJKMNP-TV-Z]{26})$/.exec(w.getAttribute('href') || '');
      // A chip without a stable source is its own location, not proof that its title names the same stream.
      return route ? 'channel-subject:' + route[1] : w || '';
    };
    var group = function () {
      if (grouping) return;
      grouping = true;
      // The day and where lines this adds make the feed taller: a reader at its newest line stays there (chat.js has
      // already put the page at the bottom, and an arriving line is only news to a reader who scrolled up).
      var atEnd = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 2;
      feed.classList.add('is-grouped');
      Array.prototype.forEach.call(feed.querySelectorAll(':scope > .oc-day, :scope > .oc-where-div'), function (n) { n.remove(); });
      var prev = null, prevWhere = null, off = adminRowsOff();
      Array.prototype.forEach.call(feed.querySelectorAll(':scope > .oc-msg, :scope > .oc-global-room > .oc-global-room-lines > .oc-msg'), function (li) {
        if (off && li.classList.contains('oc-held')) return;   // not on this screen: the lines around it stand together
        var room = li.closest('.oc-global-room');
        var name = li.querySelector(':scope > .oc-name'), where = li.querySelector(':scope > .oc-where'), time = li.querySelector(':scope > .oc-time');
        var isEv = li.classList.contains('oc-ev-row');
        // A played-sound notice carries its own chip; it neither needs nor moves a conversation divider.
        var isNotice = isEv || li.hasAttribute('data-room-announcement');
        var wk = isNotice ? prevWhere : room ? room : whereKey(li, where);
        var who = isNotice ? null : senderKey(li, name);
        var at = time && time.dateTime ? new Date(time.dateTime) : null;
        var sameDay = !!(prev && at && prev.at && dayOf(prev.at) === dayOf(at));
        if (at && !sameDay && (!room || prev?.room !== room)) { var d = document.createElement('li'); d.className = 'oc-day'; d.textContent = dayName(at); /* a list item: a role on an li breaks the list (axe list, the browser check 11-15) */ feed.insertBefore(d, room || li); }
        if (at && !sameDay) prevWhere = null;   // after a day line, where the talk is gets said again
        // 12-18 (the owner: the channel names "waste hella space and not intuitive"): where the talk moves to another
        // stream (or back to Global), one line says so, instead of a chip beside every name. Announcements do not move it.
        if (!room && !isNotice && name && wk !== (prevWhere || '') && (wk || prevWhere)) {
          var dv = document.createElement('li');
          dv.className = 'oc-where-div' + (where && where.classList.contains('is-live') ? ' is-live' : '');
          if (where) dv.appendChild(where.cloneNode(true));
          else { var g = document.createElement('span'); g.className = 'oc-where oc-where--global'; g.textContent = wk ? 'Stream chat' : 'Global chat'; dv.appendChild(g); }
          feed.insertBefore(dv, li);
        }
        if (!room && !isNotice && name) prevWhere = wk;
        // The platform a relayed line came from (Kick, Twitch, YouTube…) sits at the end of the name line (the owner, 12-18).
        var plat = name && name.querySelector('.oc-plat');
        if (plat) { plat.classList.add('is-end'); li.insertBefore(plat, name.nextSibling); }
        // An announcement's time joins its card's kicker ("Live now · 09:12"): no header line of its own.
        if (isEv && time) {
          var kick = li.querySelector('.oc-ev-kick');
          if (kick && !kick.querySelector('.oc-ev-at')) { var ka = document.createElement('span'); ka.className = 'oc-ev-at'; ka.textContent = time.textContent; kick.appendChild(ka); }
        }
        var gap = prev && at && prev.at ? at - prev.at : NaN;
        // The newest line of a folded room run stands alone on screen: it always shows who wrote it (global-room-feed.js).
        var cont = !!(who && sameDay && prev.room === room && prev.who === who && prev.where === wk && gap >= 0 && gap < 5 * 60000)
          && !li.hasAttribute('data-room-top');
        li.classList.toggle('is-cont', cont); li.classList.toggle('is-first', !cont);
        if (!cont && name) {
          // The first letter or digit of the name (a decoration in front of it drew "?"), and the person's picture over it
          // (Network's /avatar/<username> answers for everyone; 11-14, the owner: "the user avatars … don't work").
          var letter = (name.textContent.match(/[\p{L}\p{N}]/u) || ['?'])[0].toUpperCase();
          li.setAttribute('data-initial', letter);
          // 12-18 (the owner: avatars not showing): names link to /u/<subject> now, so the handle comes from data-handle;
          // the line's own picture (data-av, from the message) first, else Network's /avatar/<username>.
          // 12-21 (plan 06 ID-02): no data-handle means no handle. A /@name link is never read for one: after a rename
          // that name can belong to someone else, so the line shows its letter instead of another person's picture.
          var handle = name.getAttribute('data-handle');
          var own = li.getAttribute('data-av'), subj = name.getAttribute('data-subject');
          if (!li.style.getPropertyValue('--av-img')) {
            // The line's own picture, else Network's by the person's immutable id (/avatar/u/<subject> survives a rename),
            // else by the username they had when the line was drawn.
            if (own && /^https:\/\/[^\s"')]+$/.test(own)) li.style.setProperty('--av-img', 'url("' + own + '")');
            else if (subj && /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subj)) li.style.setProperty('--av-img', 'url("https://openvibe.network/avatar/u/' + subj + '?s=80")');
            else if (handle && /^[A-Za-z0-9_.-]{2,40}$/.test(handle)) li.style.setProperty('--av-img', 'url("https://openvibe.network/avatar/' + encodeURIComponent(handle) + '?s=80")');
          }
          var nc = name.style.getPropertyValue('--nc'); if (nc) li.style.setProperty('--nc', nc);
        }
        if (time && at) time.title = at.toLocaleString();
        prev = { who: who, where: wk, at: at, room: room };
      });
      if (atEnd) feed.scrollTop = feed.scrollHeight;
      grouping = false;
      feed.dispatchEvent(new Event('oc-grouped'));
    };
    group();
    regroups.push(group);
    feed.addEventListener('oc-regroup', group);
    if (window.MutationObserver) new MutationObserver(function (list) {
      if (grouping) return;
      var touched = list.some(function (m) { return Array.prototype.some.call(m.addedNodes, function (n) { return n.nodeType === 1 && n.matches('.oc-msg, .oc-global-room'); }) || Array.prototype.some.call(m.removedNodes, function (n) { return n.nodeType === 1 && n.matches('.oc-msg, .oc-global-room'); }); });
      if (touched) group();
    }).observe(feed, { childList: true, subtree: true });
  }

  groupMessages(app.querySelector('.oc-feed'));

  // ── A server's sheet: what it is, your rank in it, what you may do with it. It opens when a server is held (a
  // phone) or right-clicked (a computer), from the open server's chip on a phone, and from the three dots on a
  // server's card. The page carries one template (shell.js SERVER_SHEET); the facts are on the element. ──
  var RANK = { owner: 'You own this server', admin: 'You are an admin here', mod: 'You are a moderator here', member: 'You are a member' };
  var sheetAt = 0;
  function lettersOf(name) {
    return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(function (w) { return w.charAt(0); }).join('').toUpperCase() || '?';
  }
  function serverSheet(el) {
    var tpl = document.getElementById('oc-srv-sheet');
    if (!tpl || !tpl.content || !window.HTMLDialogElement || !el.getAttribute('data-oc-server')) return false;
    var open = document.querySelector('dialog.oc-ssheet');
    if (open) open.remove();
    var dlg = tpl.content.firstElementChild.cloneNode(true);
    var part = function (k) { return dlg.querySelector('[data-s="' + k + '"]'); };
    var slug = el.getAttribute('data-oc-server'), name = el.getAttribute('data-oc-name') || slug;
    var role = el.getAttribute('data-oc-role') || '', members = Number(el.getAttribute('data-oc-members')) || 0;
    var official = el.hasAttribute('data-oc-official'), closed = el.hasAttribute('data-oc-private');
    var base = '/s/' + encodeURIComponent(slug);
    var staff = role === 'owner' || role === 'admin';
    var mark = part('mark');
    mark.style.setProperty('--oc-hue', el.getAttribute('data-oc-hue') || '215');
    mark.textContent = lettersOf(name);
    part('name').textContent = name;
    part('official').hidden = !official;
    part('private').hidden = !closed;
    part('sub').textContent = (RANK[role] || 'You are not in this server') + ' · ' + members + (members === 1 ? ' member' : ' members');
    // The sheet carries only what the person may do somewhere (shell.js serverSheet): a part may not be there.
    var show = function (k, on, to) {
      var n = part(k);
      if (!n) return null;
      n.hidden = !on;
      if (on && to) n.setAttribute(n.tagName === 'FORM' ? 'action' : 'href', to);
      return n;
    };
    show('open', !(el.classList.contains('oc-rail-icon') && el.classList.contains('is-active')), base);
    show('invite', staff || (role === 'mod' && !closed), base + '/settings#oc-invites');
    var settings = show('settings', staff || role === 'mod', base + '/settings');
    if (settings && role === 'mod') { settings.querySelector('b').textContent = 'Members and invites'; settings.querySelector('small').textContent = 'Who is in it, and who is banned'; }
    show('leave', !!role && role !== 'owner', base + '/leave');
    var del = show('delete', role === 'owner' && !official);
    if (del) {
      del.querySelector('form').setAttribute('action', base + '/delete');
      part('delete-line').textContent = 'Delete ' + name + ' and all its channels? Their messages go with it, and it cannot be brought back.';
      part('keep').addEventListener('click', function () { del.open = false; });
    }
    part('close').addEventListener('click', function () { dlg.close(); });
    // A tap on the dimmed page closes it; the tap that is still ending the hold that opened it does not.
    dlg.addEventListener('click', function (e) { if (e.target === dlg && Date.now() - sheetAt > 500) dlg.close(); });
    dlg.addEventListener('close', function () { dlg.remove(); });
    document.body.appendChild(dlg);
    dlg.setAttribute('tabindex', '-1');
    dlg.showModal();
    dlg.focus();   // the sheet itself, not its Close button: nothing in it is picked on the person's behalf
    sheetAt = Date.now();
    return true;
  }
  var serverOf = function (e) { return e.target && e.target.closest ? e.target.closest('[data-oc-server]') : null; };
  document.addEventListener('contextmenu', function (e) {
    var el = serverOf(e);
    if (!el) return;
    if (Date.now() - sheetAt < 600 || serverSheet(el)) e.preventDefault();
  });
  // Where a hold raises no context menu (iOS), the hold itself opens the sheet.
  var holdTimer = 0, holdX = 0, holdY = 0, held = false;
  var dropHold = function () { if (holdTimer) { clearTimeout(holdTimer); holdTimer = 0; } };
  document.addEventListener('pointerdown', function (e) {
    held = false;
    var el = e.pointerType === 'touch' ? serverOf(e) : null;
    if (!el) return;
    holdX = e.clientX; holdY = e.clientY;
    dropHold();
    holdTimer = setTimeout(function () { holdTimer = 0; if (Date.now() - sheetAt > 600 && serverSheet(el)) held = true; }, 480);
  }, { passive: true });
  document.addEventListener('pointermove', function (e) { if (holdTimer && (Math.abs(e.clientX - holdX) > 10 || Math.abs(e.clientY - holdY) > 10)) dropHold(); }, { passive: true });
  document.addEventListener('pointerup', dropHold, { passive: true });
  document.addEventListener('pointercancel', dropHold, { passive: true });
  document.addEventListener('click', function (e) {
    if (held) { held = false; e.preventDefault(); e.stopPropagation(); return; }
    var el = e.target && e.target.closest ? e.target.closest('.oc-card-more[data-oc-server], .oc-rail-server.is-active[data-oc-server]') : null;
    if (!el || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (el.classList.contains('oc-rail-server') && !isPhone()) return;   // a computer: the open server's tile is a link like the rest
    if (serverSheet(el)) e.preventDefault();
  }, true);

  // ── The composer: Send is lit while there is something to send; Add opens what the place takes (its pictures) ──
  var composeForm = document.getElementById('oc-compose'), composeInput = document.getElementById('oc-input');
  if (composeForm && composeInput) {
    var syncSend = function () { composeForm.classList.toggle('is-empty', !composeInput.value.trim()); };
    composeInput.addEventListener('input', syncSend);
    syncSend();
    var addButton = composeForm.querySelector('[data-oc-attach]'), addPanel = document.getElementById('oc-add-panel');
    if (addButton && addPanel) {
      addButton.addEventListener('click', function () { addPanel.open = !addPanel.open; });
      addPanel.addEventListener('toggle', function () {
        addButton.setAttribute('aria-expanded', addPanel.open ? 'true' : 'false');
        addButton.setAttribute('aria-label', addPanel.open ? 'Close' : 'Add a picture');
        addButton.title = addPanel.open ? 'Close' : 'Add a picture';
        if (addPanel.open) { var first = addPanel.querySelector('button, input:not([type=hidden])'); if (first) first.focus({ preventScroll: true }); }
      });
    }
  }

  // ── The shared user popout (openvibe-shared/user-card.js): every name and avatar opens it ──
  function token() {
    var m = /(?:^|;\s*)ov_token=([^;]+)/.exec(document.cookie || '');
    return m ? decodeURIComponent(m[1]) : null;
  }
  var people = Array.prototype.slice.call(document.querySelectorAll('[data-oc-user]'));
  // A message's author opens the card too: the message carries data-user, live messages included (one listener).
  // 11-14 (the owner: "the user context menu cross-site shared system doesn't work"): Global chat's messages arrive over
  // the socket after this runs, so the listener never waits for them; the card asks Network by username (Chat's own ids
  // are not Network's) and a public card needs no sign-in.
  var hasMessages = !!document.querySelector('.oc-feed, .oc-msg');
  if (!people.length && !hasMessages) return;
  var tok = token();
  if (window.OpenVibeUserCard && window.OpenVibeUserCard.init) window.OpenVibeUserCard.init({ apiBase: 'https://openvibe.network', token: tok || null });
  document.addEventListener('click', function (e) {
    var name = e.target && e.target.closest && e.target.closest('.oc-msg .oc-name');
    if (!name || e.defaultPrevented || !window.OpenVibeUserCard || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;   // a modifier opens the profile page
    // 12-18: names link to /u/<subject> now, so the handle is the name's data-handle (the /@name match never found one
    // and a tap went to the profile page instead of the card). 12-21 (plan 06 ID-02): only data-handle: a name without
    // it follows its own link, never a card inferred from an unmarked link.
    var handle = name.getAttribute('data-handle');
    if (!handle) return;
    var subject = name.getAttribute('data-subject') || (String(name.getAttribute('href') || '').match(/\/u\/(usr_[0-9A-HJKMNP-TV-Z]{26})(?:$|[/?#])/) || [])[1];
    var person = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(subject) ? subject : handle;
    e.preventDefault();
    var box = name.getBoundingClientRect();
    window.OpenVibeUserCard.show(person, box.left + 8, box.bottom + 8);
  });
  if (!tok) return;   // signed out: the members' cards by id need a session

  // 12-22 (plan 06 ID-02): a member's card opens by the subject in data-oc-user, the same person their /u/<subject>
  // link goes to, and says so ({ subject }), so the card never binds to whoever holds a name or a number now.
  var cardSubject = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
  function cardOpts(key) { return cardSubject.test(key || '') ? { subject: key } : undefined; }
  function openCard(el) {
    var key = el.getAttribute('data-oc-user');
    if (window.OpenVibeUserCard && window.OpenVibeUserCard.show) {
      var box = el.getBoundingClientRect();
      window.OpenVibeUserCard.show(key, box.left + 8, box.bottom + 8, cardOpts(key));
      return;
    }
    if (window.OpenVibeUserMenu && window.OpenVibeUserMenu.show) {
      var box2 = el.getBoundingClientRect();
      window.OpenVibeUserMenu.show(key, box2.left + 8, box2.bottom + 8, cardOpts(key));
    }
  }
  function wire() {
    if (!window.OpenVibeUserCard) return;
    window.OpenVibeUserCard.init({ apiBase: 'https://openvibe.network', token: tok });
    var phone = window.matchMedia && window.matchMedia('(max-width: 760px)').matches;
    people.forEach(function (el) {
      var id = el.getAttribute('data-oc-user');
      if (!id) return;
      if (phone) {
        el.addEventListener('click', function (e) { e.preventDefault(); openCard(el); });
      } else {
        window.OpenVibeUserCard.attach(el, id);
        el.addEventListener('click', function (e) {
          if (e.ctrlKey || e.metaKey) { e.preventDefault(); openCard(el); }
        });
      }
    });
    // The legacy menu needs these callbacks. The universal card gets Message and Add friend from Network.
    if (window.OpenVibeUserMenu && window.OpenVibeUserMenu.register && !(window.OVUser && typeof window.OVUser.show === 'function')) {
      window.OpenVibeUserMenu.register({
        id: 'chat-message', label: 'Message', icon: '💬',
        onSelect: function (user) { window.location.href = '/messages/new?to=' + encodeURIComponent(user.username || ''); },
      });
      window.OpenVibeUserMenu.register({
        id: 'chat-friend', label: 'Add friend', icon: '＋',
        onSelect: function (user) {
          fetch('/api/dm/contacts', {
            method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: user.username }),
          }).then(function (r) { if (r.ok) window.location.reload(); });
        },
      });
    }
  }
  if (window.OpenVibeUserCard) wire();
  else {
    var s = document.createElement('script');
    s.src = '/shared/user-card.js';
    s.async = true;
    s.onload = wire;
    s.onerror = function () { /* the card is optional */ };
    document.head.appendChild(s);
  }
  // The enhanced Global overview has two openers and owns its own dismissal/focus handling in chat.js.
  // Other header panels continue to close on a tap outside or Escape.
  var shellOverlays = 'details.oc-more:not(.oc-insight--ticker-bound)[open]';
  document.addEventListener('click', function (e) {
    var open = document.querySelectorAll(shellOverlays);
    for (var i = 0; i < open.length; i++) {
      var d = open[i], pop = d.querySelector('.oc-pop'), sum = d.querySelector('summary');
      if ((pop && pop.contains(e.target)) || (sum && sum.contains(e.target))) continue;
      d.open = false;
    }
  });
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var d = document.querySelector(shellOverlays);
    if (d) { d.open = false; var s = d.querySelector('summary'); if (s) s.focus(); }
  });
})();
