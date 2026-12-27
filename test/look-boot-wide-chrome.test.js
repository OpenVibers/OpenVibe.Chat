'use strict';
// The colours are right at the first paint, at 1280 px on Global chat: the same Chrome visits as look-boot-chrome.test.js
// (which says what each checks), in a file of its own so each file runs inside the runner's 60 s.
require('./helpers/look-boot-chrome').run('look-boot-wide-chrome', [[1280, '/']]);
