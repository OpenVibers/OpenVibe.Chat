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

t('a dotted abbreviation or an initial ends no sentence, so the cut never halves one', () => {
    // Intl.Segmenter breaks after "a.m." or "U.S." when a capital follows: the visitor read "We are open 9 a.m." alone.
    assert.equal(capSentences('We are open 9 a.m. Monday to Friday. Two. Three.', 1).text, 'We are open 9 a.m. Monday to Friday.');
    assert.equal(capSentences('We ship to the U.S. Army bases too. Two.', 1).text, 'We ship to the U.S. Army bases too.');
    assert.equal(capSentences('Pick a city (e.g. Paris or Lyon) first. Two.', 1).text, 'Pick a city (e.g. Paris or Lyon) first.');
    assert.equal(capSentences('Ask J. Smith at the desk. Two.', 1).text, 'Ask J. Smith at the desk.');
    assert.equal(capSentences('Bring socks, etc. We provide the rest.', 1).text, 'Bring socks, etc.', '"etc." still ends one');
});

t('with a cap of one, a lead-in and its list are the reply, never the lead-in alone', () => {
    assert.equal(capSentences('Our hours:\n- Mon 9-5\n- Tue 9-5\n\nCall us any time.', 1).text, 'Our hours:\n- Mon 9-5\n- Tue 9-5');
    assert.equal(capSentences('Our hours:\nSource: https://example.com/hours\n- Mon\n- Tue', 1).text, 'Our hours:\nSource: https://example.com/hours\n- Mon\n- Tue');
    assert.equal(capSentences('We ship fast. Our hours:\n- Mon\n- Tue', 1).text, 'We ship fast.', 'a lead-in after the first sentence still goes with the cut');
});

let failed = 0;
for (const [name, fn] of cases) {
    try { fn(); console.log(`ok - ${name}`); } catch (e) { failed += 1; console.log(`not ok - ${name}\n${e.stack}`); }
}
if (failed) process.exit(1);
