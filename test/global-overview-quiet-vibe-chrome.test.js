'use strict';
// The Global overview when the room is quiet but has a timeline moment, in the vibe theme
// (paper is global-overview-quiet-paper-chrome.test.js): the banner and the sparkle open one dialog, for members and guests,
// direct and framed, at every width. The plan is FILES in test/helpers/global-overview-chrome.js.
// Run with node --import ./test/helpers/pg-preload.mjs test/global-overview-quiet-vibe-chrome.test.js.
require('./helpers/global-overview-chrome').runGlobalOverviewFile(__filename);
