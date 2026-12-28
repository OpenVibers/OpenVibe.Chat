'use strict';
// Shared navbar.js's barKey is a base-36 hash and a positive base-36 length.
// This checks the printed marker's shape, not whether a later runtime render will reuse it.
function finishedNav(html) {
    return /<nav class="openvibe-navbar(?:\s[^"]*)?"[^>]*\sdata-ov-hydrate="[0-9a-z]+-[1-9a-z][0-9a-z]*"[^>]*>([\s\S]*?)<\/nav>/.exec(html);
}
module.exports = { finishedNav };
