'use strict';
// The Global overview with a ready AI overview, in the paper theme
// (vibe is global-overview-ready-vibe-chrome.test.js): the banner and the sparkle open one dialog, for members and guests,
// direct and framed, at every width. The plan is FILES in test/helpers/global-overview-chrome.js.
// Run with node --import ./test/helpers/pg-preload.mjs test/global-overview-ready-paper-chrome.test.js.
require('./helpers/global-overview-chrome').runGlobalOverviewFile(__filename);
