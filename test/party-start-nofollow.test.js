'use strict';
// openvibe.party's start links (/new?media=…) are actions, not pages: a guest is sent to sign in, so crawlers counted
// each one as a redirect (plan-crawl-1206 e: 221 in Search Console). They are marked rel="nofollow".
//   node test/party-start-nofollow.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'party-pages.js'), 'utf8');
assert.match(src, /<li class="pty-card"><a href="\$\{esc\(startHref\(x\)\)\}" rel="nofollow">/, 'the home\'s start links say nofollow');
console.log('party-start-nofollow: the start-a-party links tell crawlers not to follow them');
