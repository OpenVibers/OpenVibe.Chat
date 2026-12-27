'use strict';
require('./helpers/readable-surfaces-chrome').run(1280).catch(err => { console.error(err); process.exitCode = 1; });
