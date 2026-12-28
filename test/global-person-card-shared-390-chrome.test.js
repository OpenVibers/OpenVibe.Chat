'use strict';
// A person's card from Chat's feed inside a short iframe, at 390 px (1280 px is global-person-card-shared-1280-chrome.test.js):
// both themes, every role and scope. The cases are in test/helpers/global-person-card-shared-chrome.js.
// Run with node --import ./test/helpers/pg-preload.mjs test/global-person-card-shared-390-chrome.test.js.
require('./helpers/global-person-card-shared-chrome').runPersonCardFile(__filename);
