'use strict';
// One Add in a room's or channel's box (12-12, Codex's phone walk, UI note 576: two plus buttons side by side, 'Add a
// picture' and the shared box's 'Add: camera, photos, files and more'): where the box takes files itself (Media), its +
// is the Add and the room's own is hidden; the older Pics form stays in the page for a reader without script.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
assert.match(read('public/web/chat.css'), /\.oc-compose\.ovc-v2\[data-ovc-media\] \[data-oc-attach\] \{ display: none; \}/);
assert.match(read('server/web/server-pages.js'), /add: pictureComposer \? pictureComposer\(room, back\) : '', media: true \}\);/, 'a server channel\'s box takes files too, as a room\'s does');
assert.match(read('server/web/pages.js'), /add: room\.kind === 'system' \? '' : pictureComposer\(room, `\/r\/\$\{room\.slug\}`\), media: true \}\);/, 'a room\'s box takes files');
console.log('one add: the box\'s own + where it takes files; the Pics form for a page without script');
