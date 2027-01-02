'use strict';
/**
 * One more view choice for an admin (the owner, 2026-12-28: "add a feature in settings for admin rank whether these display
 * in their chat or not"), on Global beside its filters: the red rows an admin's page draws (the browser's markHeld) on their
 * own screen, or not. A streamer's room has none for an admin (its held lines are its streamer's, chat/held-lines.js), so its
 * head has no switch. On by default, kept in this browser, and changed at once
 * (public/web/chat-shell.js); what anybody else gets does not change either way.
 *
 * Only an admin's page carries it: for anybody else this is '', so their markup has neither the switch, its words nor its
 * script. The script after the switch reads the choice before the rows below it are parsed, so a row that is off never
 * shows, not even for a moment while the page loads.
 */
const permissions = require('../auth/permissions');

const KEY = 'oc-admin-rows';
const EYE = '<svg class="oc-i" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/><path class="oc-admin-rows-slash" d="M4 4l16 16"/></svg>';
const BOOT = `try{if(localStorage.getItem('${KEY}')==='off'){document.documentElement.classList.add('oc-admin-rows-off');document.currentScript.previousElementSibling.setAttribute('aria-pressed','false')}}catch(e){}`;

const isAdmin = (user) => !!(user && user.id) && (permissions.isAdmin(user) || permissions.isOwner(user));

/** The switch and its script for an admin, else ''. */
function switchHtml(user) {
    if (!isAdmin(user)) return '';
    return '<button type="button" class="oc-admin-rows" data-oc-admin-rows aria-pressed="true"'
        + ' title="Lines viewers do not see, in red with Show and Delete. Off keeps them off your screen; viewers never see them either way.">'
        + '<span class="oc-global-filter-label">' + EYE + '<span class="oc-admin-rows-words">Hidden from viewers</span></span></button>'
        + '<script>' + BOOT + '</script>';
}

module.exports = { KEY, switchHtml };
