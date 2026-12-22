'use strict';
// Plan item 365: explain that with Valkey enabled, restarting Chat keeps the current per-actor
// rate-limit usage in place; the README and the limiter header must say so and distinguish the
// in-process counters used when VALKEY_URL is unset.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const readme = read('README.md');
const limits = read('server/net/actor-limits.js');

const perActor = readme.slice(readme.indexOf('### Per-actor limits'), readme.indexOf('### Layout'));
assert.ok(perActor.length > 100, 'README has a Per-actor limits section');
assert.match(perActor, /VALKEY_URL/, 'Per-actor limits names the Valkey switch');
assert.match(perActor, /restart/i, 'Per-actor limits explains what a Chat restart does to counters');
assert.match(perActor, /(?:keep|keeps|retain|retains|survive|survives|in place)/i, 'explains current usage is kept with Valkey');
assert.match(perActor, /(?:without|unset|in-process|this process)[\s\S]{0,140}(?:restart|forget|reset)|(?:restart|forgets?|resets?)[\s\S]{0,140}(?:without|unset|in-process|this process)/i, 'distinguishes in-process behaviour without Valkey');

const header = limits.slice(0, limits.indexOf("'use strict'"));
assert.match(header, /VALKEY_URL|Valkey/i, 'limiter documentation names Valkey counters');
assert.match(header, /restart/i, 'limiter documentation explains a restart');
assert.ok(!/Counters live in this process: a restart[\s\S]{0,20}forgets them/.test(header), 'limiter documentation no longer claims a restart always forgets counters');

console.log('rate-limit-docs: README and limiter docs state Valkey keeps rate-limit usage across a Chat restart');
