'use strict';

// Awaited replies keep their own result instead of coalescing queued lines.
// The tail always settles, so a refusal or a thrown error cannot strand the next line.
module.exports = function replySerial() {
    const tails = new Map();
    return function serial(key, run) {
        const previous = tails.get(key);
        const result = (previous || Promise.resolve()).then(() => run(!!previous));
        const tail = result.then(() => {}, () => {});
        tails.set(key, tail);
        return result.finally(() => { if (tails.get(key) === tail) tails.delete(key); });
    };
};
