'use strict';
// The Global overview with a ready AI overview: the banner and the sparkle share one disclosure, for members and guests,
// direct and framed, at every width (test/helpers/global-overview-chrome.js).
// Run with node --import ./test/helpers/pg-preload.mjs test/global-overview-ready-chrome.test.js.
require('./helpers/global-overview-chrome').runGlobalOverviewCells('global-overview-ready-chrome', [
    { state: 'ready', js: [true] },
]);
