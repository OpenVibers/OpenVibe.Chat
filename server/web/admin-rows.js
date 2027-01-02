'use strict';
/**
 * One more view choice for an admin (the owner, 2026-12-28: "add a feature in settings for admin rank whether these display
 * in their chat or not"; 2027-01-01, of its button in Global's bar: "move this setting into the actual settings rather than
 * being a huge button here"): the red rows an admin's page draws (the browser's markHeld) on their own screen, or not. The
 * switch is a row in Chat settings (/settings, the gear). A streamer's room has none of these rows for an admin (its held
 * lines are its streamer's, chat/held-lines.js). On by default, kept in this browser, and changed at once
 * (public/web/chat-shell.js); what anybody else gets does not change either way.
 *
 * Only an admin's pages carry it: for anybody else both are '', so their markup has neither the switch, its words nor its
 * script. Global's script reads the choice before the rows below it are parsed, so a row that is off never shows, not even
 * for a moment while the page loads.
 */
const permissions = require('../auth/permissions');

const KEY = 'oc-admin-rows';
const ANCHOR = 'oc-set-admin';
const BOOT = `try{if(localStorage.getItem('${KEY}')==='off')document.documentElement.classList.add('oc-admin-rows-off')}catch(e){}`;
const READ = `try{if(localStorage.getItem('${KEY}')==='off')document.querySelector('[data-oc-admin-rows]').checked=false}catch(e){}`;

const isAdmin = (user) => !!(user && user.id) && (permissions.isAdmin(user) || permissions.isOwner(user));

/** Global's page: the choice as it is kept, before the first row. '' for anybody but an admin. */
const bootHtml = (user) => (isAdmin(user) ? `<script>${BOOT}</script>` : '');

/** Chat settings: the section with the switch, outside the saved form (it works at once). '' for anybody but an admin. */
function settingsHtml(user) {
    if (!isAdmin(user)) return '';
    return `<section class="oc-set" aria-labelledby="${ANCHOR}"><h2 id="${ANCHOR}">Admin</h2>
<label class="oc-set-row"><span class="oc-set-text">Lines hidden from viewers<small>In Global chat, in red with Show and Delete. Viewers never see them either way. Works right away, only in this browser.</small></span><input type="checkbox" class="oc-switch" data-oc-admin-rows autocomplete="off" checked></label>
<script>${READ}</script></section>`;
}

module.exports = { KEY, ANCHOR, isAdmin, bootHtml, settingsHtml };
