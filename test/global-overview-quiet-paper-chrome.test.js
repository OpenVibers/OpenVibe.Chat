'use strict';
// The Global overview when the room is quiet but has a timeline moment, in the paper theme
// (vibe is global-overview-quiet-vibe-chrome.test.js): the banner and the sparkle open one dialog, for members and guests,
// direct and framed, at every width. The plan is FILES in test/helpers/global-overview-chrome.js.
// Run with node --import ./test/helpers/pg-preload.mjs test/global-overview-quiet-paper-chrome.test.js.
require('./helpers/global-overview-chrome').runGlobalOverviewFile(__filename);
