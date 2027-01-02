'use strict';

const { esc } = require('./layout');
const { ICONS: IC } = require('./icons');
const { initials } = require('./ui');
const { insightBlock } = require('./insight-block');

function globalTitle() {
    return 'Global<span class="oc-global-title-tail"> chat</span>';
}

// "Show chat in my language" (server/chat/reader-translate.js): a switch of the reader's own, kept in their browser, so an
// anon has it too. public/web/chat.js shows it when the browser speaks one of the languages, and it is off until pressed.
const TRANSLATE_GLYPH = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 6h9M8.5 4v2M11 6c-.8 3.6-3 6.3-6.5 8M6 9.5c1.2 2 3 3.6 5.5 4.5M12.5 20l4-9.5 4 9.5M13.9 17h5.2"/></svg>';
function langButton() {
    const tr = require('../chat/reader-translate');
    if (!tr.enabled()) return '';
    return '<button type="button" class="oc-icon-btn oc-lang-btn" id="oc-lang" aria-pressed="false" aria-label="Show chat in my language" title="Show chat in my language" data-langs="' + esc(tr.LANGS.join(' ')) + '" hidden>' + TRANSLATE_GLYPH + '</button>';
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
        + langButton()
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

module.exports = { globalTitle, globalToolbar, globalNavigation, langButton };
