'use strict';
require('./helpers/readable-surfaces-chrome').run(390).catch(err => { console.error(err); process.exitCode = 1; });
