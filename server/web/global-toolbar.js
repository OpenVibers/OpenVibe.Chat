'use strict';

const { esc } = require('./layout');
const { ICONS: IC } = require('./icons');
const { initials } = require('./ui');
const { insightBlock } = require('./insight-block');

function globalTitle() {
    return 'Global<span class="oc-global-title-tail"> chat</span>';
}

function globalToolbar({ me, insight, navOpen = false, filters = "" }) {
    const self = me
        ? '<span class="oc-global-self" data-oc-self-subject="' + esc(me.subject_id || '') + '">' + initials(me.display_name || me.username, null, { avatarUrl: me.avatar_url }) + '</span>'
        : '';
    // A server-rendered sidebar opener: works without JavaScript (it loads /?panel=side), and in another site's
    // frame or on direct openvibe.chat the shell keeps it until a working host/navbar button confirms it is mounted.
    return '<header class="oc-chan-head oc-global-toolbar">'
        + '<a href="/?panel=side" class="oc-icon-btn oc-global-nav-toggle" data-oc-panel="side" aria-controls="oc-global-nav" aria-expanded="' + (navOpen ? 'true' : 'false') + '" aria-label="Show chat navigation" title="Chat navigation">' + IC.sidebar + '</a>'
        + '<button type="button" class="oc-icon-btn oc-global-menu-toggle" aria-label="Menu" title="Menu" hidden>' + IC.menu + '</button>'
        + '<div class="oc-global-identity"><h1 id="oc-h" class="oc-chan-title">' + globalTitle() + '</h1><span id="oc-live" class="oc-live oc-global-live" hidden><span class="oc-sr">Online</span></span></div>'
        + '<div class="oc-chan-tools">'
        + '<button type="button" class="oc-icon-btn oc-find-btn" id="oc-find" aria-haspopup="dialog" aria-expanded="false" aria-label="Search Global" title="Search Global" hidden>' + IC.search + '</button>'
        + '<button type="button" class="oc-icon-btn oc-here-btn" id="oc-here" aria-label="Who is here" title="Who is here" aria-haspopup="dialog" aria-expanded="false" aria-controls="oc-here-pop"' + (self ? '' : ' hidden') + '>'
        + self + '<span class="oc-here-faces" aria-hidden="true"></span><span class="oc-global-people" aria-hidden="true">' + IC.members + '</span><span class="oc-here-n"></span></button>'
        + (insight ? insightBlock(insight, { spark: true }) : '')
        + (me ? '<a class="oc-icon-btn" href="/settings" aria-label="Chat settings" title="Chat settings">' + IC.gear + '</a>' : '')
        + '</div>' + filters + '</header>';
}

function globalNavigation() {
    return '<div id="oc-global-nav"><div class="oc-global-nav-head"><h2>Global chat</h2>'
        + '<a href="/" class="oc-icon-btn" data-oc-panel="main" aria-label="Hide chat navigation" title="Back to Global chat">' + IC.back + '</a></div>'
        + '<p class="oc-muted">Everyone on OpenVibe.</p><a href="/" class="oc-button" data-oc-panel="main">Back to Global chat</a></div>';
}

module.exports = { globalTitle, globalToolbar, globalNavigation };
