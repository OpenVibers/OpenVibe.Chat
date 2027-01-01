/* Same-server text navigation while a strip call is visible. The call and its controls stay in the
   outer document. Each room's existing renderer and client run in their own same-origin text pane. */
(function () {
  'use strict';
  var cfg = window.__OV_PAGE && window.__OV_PAGE.chat;
  var strip = document.getElementById('oc-call-strip');
  var app = document.querySelector('[data-oc-app]');
  var main = app && app.querySelector('.oc-col-main');
  if (!cfg || !cfg.serverText || !strip || !main) return;
  var current = cfg.serverText.path, currentFrame = null, pending = null, serial = 0, outerRetired = false;
  var originalPath = location.pathname;
  var serverPrefix = '/s/' + cfg.serverText.slug + '/';
  var status = document.createElement('p'); status.className = 'oc-muted oc-text-pane-status'; status.setAttribute('role','status'); status.hidden = true;
  function say(text) { if(text && !status.isConnected)main.appendChild(status); status.textContent = text || ''; status.hidden = !text; }
  function linkFor(path) {
    return Array.prototype.find.call(app.querySelectorAll('a[data-oc-text-channel]'), function (a) {
      var url = new URL(a.href, location.href);
      return url.origin === location.origin && url.pathname === path && !url.search && !url.hash && path.indexOf(serverPrefix) === 0;
    });
  }
  function controller() { try { return currentFrame ? currentFrame.contentWindow.OVChatTextRoom : window.OVChatTextRoom; } catch (_) { return null; } }
  function canLeave() { if (outerRetired && !currentFrame) return true; var c = controller(); return !!(c && typeof c.canLeave === 'function' && c.canLeave()); }
  function restoreAddress() { if (location.pathname !== current) history.pushState(null,'',current); }
  function cancelPending() { if (pending) { clearTimeout(pending.timer); pending.frame.remove(); pending = null; } }
  function dismissOldHeaderExtras() {
    var head = main.querySelector('.oc-chan-head');
    if (!head) return;
    Array.prototype.slice.call(head.children).forEach(function (el) {
      if (!el.matches('.oc-tolist,.oc-chan-title,.oc-chan-topic,.oc-chan-tools')) el.remove();
    });
  }
  function paint(marker, path) {
    var name = marker.getAttribute('data-oc-room-name') || '';
    var topic = marker.getAttribute('data-oc-room-topic') || '';
    var title = main.querySelector('.oc-chan-title-text');
    if (title) { title.textContent = name; title.title = name; }
    var head = main.querySelector('.oc-chan-head'), note = head && head.querySelector('.oc-chan-topic');
    if (topic && !note && head) { note = document.createElement('span'); note.className = 'oc-muted oc-chan-topic'; head.insertBefore(note,head.querySelector('.oc-chan-tools')); }
    if (note) { if (topic) note.textContent = topic; else note.remove(); }
    main.setAttribute('aria-label','#' + name);
    document.title = marker.getAttribute('data-oc-room-title') || document.title;
    Array.prototype.forEach.call(app.querySelectorAll('a[data-oc-text-channel]'), function (a) {
      var active = a === linkFor(path); a.classList.toggle('is-active',active);
      if (active) { a.setAttribute('aria-current','page'); a.classList.remove('is-unread'); var dot=a.querySelector('.oc-chan-dot'); if(dot)dot.remove(); }
      else a.removeAttribute('aria-current');
    });
    app.dispatchEvent(new Event('ov:chat:show-conversation'));
    app.setAttribute('data-oc-panel','main');
    var heading=main.querySelector('.oc-chan-title');
    if(heading){heading.setAttribute('tabindex','-1');heading.focus({preventScroll:true});}
  }
  function validMarker(frame, path) {
    try {
      if (frame.contentWindow.location.origin !== location.origin) return null;
      var marker = frame.contentDocument.querySelector('[data-oc-text-pane]');
      if (!marker || marker.getAttribute('data-oc-text-pane') !== path || marker.getAttribute('data-oc-viewer') !== String(cfg.me == null ? '' : cfg.me)) return null;
      return marker;
    } catch (_) { return null; }
  }
  function choose(path,push) {
    if (!linkFor(path) || (path === current && (!outerRetired || currentFrame))) { cancelPending(); say(''); return; }
    if(pending && pending.path===path)return;
    if (!canLeave()) { cancelPending(); app.dispatchEvent(new Event('ov:chat:show-conversation')); app.setAttribute('data-oc-panel','main'); say('Finish or clear the message in this channel before switching.'); if(!push)restoreAddress(); return; }
    cancelPending();
    var mine=++serial, frame=document.createElement('iframe');
    frame.className='oc-text-pane-frame'; frame.hidden=true; frame.title='Text channel';
    status.hidden=true; if(!status.isConnected)main.appendChild(status);
    app.dispatchEvent(new Event('ov:chat:show-conversation')); app.setAttribute('data-oc-panel','main');
    say('Opening channel…');
    var target=new URL(path,location.origin); target.searchParams.set('text-pane','1');
    function failed() { if (mine!==serial || !pending || pending.frame!==frame)return; cancelPending(); say('Could not open that channel. Try again.'); if(!push)restoreAddress(); }
    pending={path:path,frame:frame,timer:setTimeout(failed,15000)};
    frame.addEventListener('load',function loaded(){
      if(currentFrame===frame){
        // A later ordinary form response may reload the pane. If its same-origin marker no longer matches,
        // do not leave a different page in this text area or imply its old messages are still readable.
        if(!validMarker(frame,current)){frame.remove();currentFrame=null;say('This channel is unavailable. Choose a channel again.');}
        return;
      }
      if (mine!==serial || !pending || pending.frame!==frame)return;
      var marker=validMarker(frame,path);
      if(!marker) { failed(); return; }
      if(!canLeave()) { failed();say('Finish or clear the message in this channel before switching.');return; }
      var old=controller();
      if ((!outerRetired || currentFrame) && (!old || typeof old.retire!=='function'||!old.retire())) { failed();return; }
      outerRetired=true;
      // Preserve the actual call strip and its buttons, not copies. The former room client is now retired.
      if(!currentFrame){
        dismissOldHeaderExtras();
        Array.prototype.slice.call(main.children).forEach(function(el){if(el!==strip&&el!==frame&&el!==status&&!el.matches('.oc-chan-head,.oc-voice-bar'))el.remove();});
      } else currentFrame.remove();
      clearTimeout(pending.timer); pending=null; currentFrame=frame; current=path;
      frame.hidden=false; frame.title='Messages in '+(marker.getAttribute('data-oc-room-name')||'channel');
      paint(marker,path); say('');
      var members=app.querySelector('.oc-col-members'),fresh=frame.contentDocument.querySelector('template[data-oc-pane-members]');
      if (members && fresh) members.replaceChildren(document.importNode(fresh.content,true));
      if(push && location.pathname!==path) history.pushState(null,'',path);
    });
    frame.src=target.href; main.appendChild(frame);
  }
  document.addEventListener('click',function(e){
    var a=e.target.closest&&e.target.closest('a[data-oc-text-channel]');
    if(!a||e.defaultPrevented||e.button!==0||e.metaKey||e.ctrlKey||e.altKey||e.shiftKey||a.target&&a.target!=='_self')return;
    var path=new URL(a.href,location.href).pathname;
    if(!linkFor(path)||(!outerRetired&&strip.hidden)||(!outerRetired&&!controller()))return;
    e.preventDefault(); choose(path,true);
  });
  window.addEventListener('popstate',function(){
    if(!outerRetired)return;
    var path=location.pathname; if(path===originalPath&&originalPath==='/s/'+cfg.serverText.slug)path=cfg.serverText.path;
    if(linkFor(path)){choose(path,false);return;}
    location.reload();
  });
})();
