'use strict';
/** The help widget's sentence cap (server/inbox/reply-length.js): what counts as a sentence, and where the cut falls. */
const assert = require('node:assert/strict');
const { capSentences } = require('../server/inbox/reply-length');

const cases = [];
const t = (name, fn) => cases.push([name, fn]);

t('no cap (0) and a reply within the cap come back as they were', () => {
    const s = 'One. Two. Three. Four. Five.';
    assert.deepEqual(capSentences(s, 0), { text: s, cut: false, sentences: 0 });
    assert.equal(capSentences('One. Two.', 4).text, 'One. Two.');
    assert.equal(capSentences('One. Two.', 4).cut, false);
});

t('a long reply is cut between whole sentences', () => {
    const r = capSentences('One is here. Two is here! Three? Four is here. Five is here.', 2);
    assert.equal(r.text, 'One is here. Two is here!');
    assert.equal(r.cut, true);
    assert.equal(capSentences('One. Two.', 1).text, 'One.');
});

t('titles, decimals and links inside a sentence end nothing', () => {
    const s = 'Dr. Ann and St. Clair help. It costs $3.50, see https://example.com/a.b now. Done.';
    assert.equal(capSentences(s, 3).cut, false);
    assert.equal(capSentences(s, 2).text, 'Dr. Ann and St. Clair help. It costs $3.50, see https://example.com/a.b now.');
});

t('scripts without spaces end sentences at 。！？', () => {
    assert.equal(capSentences('我们三天内发货。请看常见问题。谢谢！再见。', 2).text, '我们三天内发货。请看常见问题。');
});

t('a list counts as one sentence and keeps at most six items', () => {
    const list = 'Our hours:\n- Mon 9-5\n- Tue 9-5\n- Wed 9-5\n\nCall us any time.';
    assert.equal(capSentences(list, 3).cut, false, 'lead-in, list, closing line: three');
    assert.equal(capSentences(list, 2).text, 'Our hours:\n- Mon 9-5\n- Tue 9-5\n- Wed 9-5');
    const numbered = `Steps:\n${[1, 2, 3, 4, 5, 6, 7, 8].map((n) => `${n}. Step ${n}. Then wait.`).join('\n')}`;
    const r = capSentences(numbered, 4);
    assert.equal(r.text.split('\n').length, 7, 'the lead-in and six items');
    assert.ok(r.text.endsWith('6. Step 6. Then wait.'));
});

t('a lead-in left with nothing after it goes with the cut', () => {
    assert.equal(capSentences('We ship fast. Our hours:\n- Mon\n- Tue', 2).text, 'We ship fast.');
});

t('source links never count, and survive the cut', () => {
    const s = 'One. Two. Three.\nSource: https://example.com/faq\nMore: [FAQ](https://example.com/more)\nSee https://example.com/x';
    assert.equal(capSentences(s, 3).cut, false);
    assert.equal(capSentences(s, 1).text, 'One.\nSource: https://example.com/faq\nMore: [FAQ](https://example.com/more)', 'at most two sources after a cut');
    assert.equal(capSentences('Read https://example.com/a because it explains everything. Two.', 1).text, 'Read https://example.com/a because it explains everything.', 'a real sentence with a link counts');
});

let failed = 0;
for (const [name, fn] of cases) {
    try { fn(); console.log(`ok - ${name}`); } catch (e) { failed += 1; console.log(`not ok - ${name}\n${e.stack}`); }
}
if (failed) process.exit(1);
