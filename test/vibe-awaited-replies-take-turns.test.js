'use strict';
// Run the actual two caller wrappers with neutral deferred functions in place of
// the reply work. No account, stored message, model, speech, or service is used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const read = name => fs.readFileSync(path.join(__dirname, '..', 'server', 'chat', name), 'utf8');

function mount(kind, run) {
    const voice = kind === 'voice';
    const text = read(voice ? 'internal-vibe.js' : 'dm-vibe.js');
    const start = text.indexOf(voice ? 'async function ask(req)' : 'async function answer(conv, message, user, deps = {})');
    const end = text.indexOf(voice ? '    const caller =' : "    const dm = deps.dm || require('./dm');", start);
    assert.ok(start >= 0 && end > start, 'the caller and the beginning of its reply work');
    const serial = text.match(/^const serial(?:Ask|Answer) = require\('\.\/reply-serial'\)\(\);$/m);
    const body = text.slice(start, end) +
        (voice ? 'return run(r.text); }' : 'return run(message.message, typeof waited === "boolean" && waited); }');
    const caller = vm.runInNewContext((serial ? serial[0] + '\n' : '') + body + '\n' + (voice ? 'ask' : 'answer'), {
        require: name => { assert.equal(name, './reply-serial'); return require('../server/chat/reply-serial'); },
        requestOf: value => value, mentions: () => true, run,
    });
    return (key, label) => voice
        ? caller({ body: { subject: 'example', source: { id: key }, text: label } })
        : caller({ id: key }, { message: label }, { id: 1 });
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
};

for (const kind of ['voice', 'direct conversation']) {
    test(kind + ': every waiting line gets its own result after the prior line', async () => {
        const first = deferred(), seen = [];
        const call = mount(kind, (label, waited) => {
            seen.push([label, waited]);
            return label === 'A' ? first.promise : 'reply ' + label;
        });
        const a = call('one', 'A');
        const b = call('one', 'B');
        const c = call('one', 'C');
        const d = call('two', 'D');
        await tick();
        assert.deepEqual(seen.map(x => x[0]), ['A', 'D'], 'B and C wait; another conversation is independent');
        assert.equal(await d, 'reply D');
        first.resolve('reply A');
        assert.deepEqual(await Promise.all([a,b,c]), ['reply A','reply B','reply C']);
        assert.deepEqual(seen.map(x => x[0]), ['A','D','B','C']);
        if (kind !== 'voice') assert.deepEqual(seen.map(x => x[1]), [false,false,true,true], 'only waiting direct lines need fresh reads');
        assert.equal(await call('one', 'E'), 'reply E');
        if (kind !== 'voice') assert.equal(seen.at(-1)[1], false, 'an idle conversation has no old turn');
    });

    test(kind + ': a refused or thrown reply does not strand the next line', async () => {
        const first = deferred(), seen = [];
        const call = mount(kind, label => {
            seen.push(label);
            if (label === 'A') return first.promise;
            if (label === 'B') throw Error('example error');
            return 'reply ' + label;
        });
        const a = call('one', 'A');
        const b = assert.rejects(call('one', 'B'), /example error/);
        const c = call('one', 'C');
        await tick();
        assert.deepEqual(seen, ['A']);
        first.resolve('refused A');
        assert.equal(await a, 'refused A');
        await b;
        assert.equal(await c, 'reply C');
        assert.deepEqual(seen, ['A','B','C']);
    });
}
