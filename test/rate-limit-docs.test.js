'use strict';
// Plan item 365: explain persisted and fallback per-actor rate-limit accounting. With Valkey reachable,
// usage is shared under the prefix and the current fixed window survives a restart; if Valkey is
// unavailable, requests use process-only fallback counters (not persisted, not merged) and return to
// stored counts on recovery; without VALKEY_URL counters are process-local and a restart forgets them.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const readme = read('README.md');
const limits = read('server/net/actor-limits.js');

const perActor = readme.slice(readme.indexOf('### Per-actor limits'), readme.indexOf('### Layout'));
assert.ok(perActor.length > 100, 'README has a Per-actor limits section');
assert.match(perActor, /VALKEY_URL/, 'Per-actor limits names VALKEY_URL');
assert.match(perActor, /VALKEY_PREFIX/, 'Per-actor limits names VALKEY_PREFIX');
assert.match(perActor, /shared across Chat processes/i, 'explains usage is shared across Chat processes');
assert.match(perActor, /fixed-window[\s-]+start/i, 'names the current fixed-window accounting');
assert.match(perActor, /(?:current window|current same-window usage)[\s\S]{0,80}(?:survives|persist|in place)[\s\S]{0,40}restart|restart[\s\S]{0,80}(?:survives|persists|keeps|in place)/i, 'explains persisted current-window usage across restart');
assert.match(perActor, /(?:fails?|errors?|unavailable|outage)[\s\S]{0,180}(?:process|in-memory|local)[\s\S]{0,180}(?:fallback|counter)/i, 'explains process-only fallback when Valkey is unavailable');
assert.match(perActor, /(?:fallback|counter)[\s\S]{0,180}(?:not shared|per process|not persisted|not merged|forget|clears?)/i, 'states fallback limits are not shared or persisted');
assert.match(perActor, /(?:returns?|recover)[\s\S]{0,160}(?:Valkey|stored)/i, 'explains recovery back to stored Valkey counters');
assert.match(perActor, /without[\s\S]{0,80}Valkey[\s\S]{0,140}(?:restart|forget|clears)/i, 'distinguishes in-process behaviour without Valkey');

const header = limits.slice(0, limits.indexOf("'use strict'"));
assert.match(header, /VALKEY_URL|Valkey/i, 'limiter documentation names Valkey counters');
assert.match(header, /shared across Chat processes/i, 'limiter documentation says counters are shared');
assert.match(header, /restart/i, 'limiter documentation explains a restart');
assert.match(header, /(?:fixed-window start|current window)[\s\S]{0,100}(?:survives|persist)/i, 'limiter documentation names current-window persistence');
assert.match(header, /(?:fails?|unavailable|outage)[\s\S]{0,180}(?:process|in-memory|local)[\s\S]{0,180}(?:fallback|counter)/i, 'limiter documentation explains fallback counters');
assert.match(header, /(?:returns?|recover)[\s\S]{0,140}(?:Valkey|stored)/i, 'limiter documentation explains recovery');

console.log('rate-limit-docs: README and limiter docs state persisted same-prefix/window Valkey accounting and process-only fallback/recovery');
