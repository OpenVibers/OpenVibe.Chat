'use strict';

// Commands already handled elsewhere in chat — cannot be overridden by a sound.
module.exports = new Set([
    'sb', 'gotti', 'sr', 'yt', 'youtube', 'req', 'request', 'queue', 'np',
    'nowplaying', 'watching', 'skip', 'mediahelp', 'say',
    'forward', 'backward', 'left', 'right', 'liftup', 'liftdown', 'headup', 'headdown',
]);
