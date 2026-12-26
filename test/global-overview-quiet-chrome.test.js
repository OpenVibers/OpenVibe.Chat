'use strict';
// The Global overview when the room is quiet but has a timeline moment: the banner and the sparkle share one disclosure,
// for members and guests, direct and framed, at every width (test/helpers/global-overview-chrome.js).
// Run with node --import ./test/helpers/pg-preload.mjs test/global-overview-quiet-chrome.test.js.
require('./helpers/global-overview-chrome').runGlobalOverviewCells('global-overview-quiet-chrome', [
    { state: 'quiet', js: [true] },
]);
