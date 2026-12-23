'use strict';
// The Global overview with nothing to drive a banner: no overview stored yet (scripts on), and a ready overview with
// page JavaScript off. The native summary must stay the interactive opener at every width (test/helpers/global-overview-chrome.js).
// Run with node --import ./test/helpers/pg-preload.mjs test/global-overview-fallback-chrome.test.js.
require('./helpers/global-overview-chrome').runGlobalOverviewCells('global-overview-fallback-chrome', [
    { state: 'empty', js: [true] },
    { state: 'ready', js: [false] },
]);
