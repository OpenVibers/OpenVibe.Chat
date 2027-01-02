'use strict';
/**
 * The line icons the room and task pages draw (24×24, stroked in the text's colour: chat.css .oc-i). Decorative
 * always: the control around one carries its name (aria-label or visible text).
 */
const glyphs = require('openvibe-shared/glyphs');
const svg = (d) => `<svg class="oc-i" viewBox="0 0 24 24" aria-hidden="true" focusable="false">${d}</svg>`;

const ICONS = {
    back: svg(glyphs.path('back')),
    pulse: svg('<path d="M3 12h4l2.5-6 5 12 2.5-6h4"/>'),   // a room's AI overview (12-12: not a second spark beside Vibe's)
    up: svg(glyphs.path('up')),
    down: svg(glyphs.path('down')),
    send: svg(glyphs.path('send')),
    image: svg(glyphs.path('image')),
    trash: svg(glyphs.path('trash')),
    gear: svg(glyphs.path('gear')),
    members: svg(glyphs.path('members')),
    leave: svg(glyphs.path('leave')),
    lock: svg(glyphs.path('lock')),
    spark: svg(glyphs.path('spark')),
    check: svg(glyphs.path('check')),
    clock: svg(glyphs.path('clock')),
    alert: svg(glyphs.path('alert')),
    // Your chats, as Vibe's "Your sessions" (the network's sidebar glyph, openvibe-shared ov-glyphs): 12-12, the owner
    // on the menu's Chat: "make chat match better to this" (Vibe's header).
    sidebar: svg(glyphs.path('sidebar')),
    // A speaker: the sound settings (12-12; the you-bar's link wore the warning triangle).
    sound: svg(glyphs.path('volume')),
    stop: svg(glyphs.path('stop')),
    working: svg(glyphs.path('busy')),
    copy: svg(glyphs.path('copy')),
    open: svg(glyphs.path('open')),
    steps: svg(glyphs.path('steps')),
    computer: svg(glyphs.path('computer')),
    search: svg(glyphs.path('search')),
    globe: svg(glyphs.path('globe')),
    code: svg(glyphs.path('code')),
    chat: svg(glyphs.path('chat')),
    task: svg(glyphs.path('task')),
    retry: svg(glyphs.path('retry')),
    pencil: svg(glyphs.path('pencil')),
    plus: svg(glyphs.path('plus')),
    close: svg(glyphs.path('close')),
    enter: svg(glyphs.path('enter')),
    phone: svg(glyphs.path('phone')),
    ban: svg(glyphs.path('ban')),
    key: svg(glyphs.path('key')),
    help: svg(glyphs.path('help')),
    more: svg(glyphs.path('more')),
    view: svg('<path d="M4 5h7a3 3 0 0 1 3 3v3H7a3 3 0 0 1-3-3zM20 19h-7a3 3 0 0 1-3-3v-3h7a3 3 0 0 1 3 3z"/>'),
    menu: svg(glyphs.path('menu')),
    voice: svg(glyphs.path('volume')),
    download: svg(glyphs.path('download')),
    chevron: svg(glyphs.path('chevron')),
    hand: svg(glyphs.path('hand')),
    eye: svg(glyphs.path('eye')),
    eyeOff: svg(glyphs.path('eye-off')),   // the registry's name (glyphs.path('eyeOff') is '')
    // The Logs place on the rail (12-31): the log as a scroll, a glyph no other place there wears.
    logs: svg(glyphs.path('scroll')),
};

module.exports = { ICONS };
