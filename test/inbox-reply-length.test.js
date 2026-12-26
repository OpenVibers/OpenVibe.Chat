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

t('short-linked-sentence-counts: a short sentence with a link in it is prose, not a source', () => {
    // Under four words with the link taken out, "Read https://example.com/a now." was read as a source: it counted
    // nothing and was kept past the cap, so at a cap of one the visitor got both sentences.
    assert.equal(capSentences('Read https://example.com/a now.\nCall us.', 1).text, 'Read https://example.com/a now.');
    assert.equal(capSentences('Read https://example.com/a now. Call us.', 1).text, 'Read https://example.com/a now.');
    assert.equal(capSentences('Call us. Read https://example.com/a now.', 1).text, 'Call us.', 'cut after the cap, never carried along as a source');
    assert.equal(capSentences('Pay at https://example.com/pay.\nCall us.', 1).text, 'Pay at https://example.com/pay.', 'words before the link that are no source label');
    assert.equal(capSentences('Read [the FAQ](https://example.com/faq) first.\nCall us.', 1).text, 'Read [the FAQ](https://example.com/faq) first.');
    assert.equal(capSentences('One.\n[Read this before you pay anything](https://example.com/a)\nTwo.', 1).text, 'One.', 'a link whose own text is a sentence');
    // A source label and its links still count nothing, and still ride past the cut.
    assert.equal(capSentences('One. Two.\n**Sources:** https://example.com/a and [FAQ](https://example.com/b).', 1).text, 'One.\n**Sources:** https://example.com/a and [FAQ](https://example.com/b).');
    assert.equal(capSentences('One. Two.\n(Source: https://example.com/a)', 1).text, 'One.\n(Source: https://example.com/a)');
    assert.equal(capSentences('One. Two.\nLearn more https://example.com/a', 1).text, 'One.\nLearn more https://example.com/a');
    assert.equal(capSentences('One.\nhttps://example.com/a', 1).cut, false, 'a bare link');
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

t('a sentence wrapped over two lines is one sentence, never cut at the line break', () => {
    // At a cap of one the visitor read "You can cancel within 14 days": the policy without its condition.
    assert.equal(capSentences('You can cancel within 14 days\nunless the item was used. Ask us.', 1).text, 'You can cancel within 14 days\nunless the item was used.');
    assert.equal(capSentences('We are open on\nMonday to Friday. Call us.', 1).text, 'We are open on\nMonday to Friday.');
    // A lead-in over plain lines: the visitor read "Our hours:" alone.
    assert.equal(capSentences('Our hours:\nMon 9-5\nTue 9-5', 1).text, 'Our hours:\nMon 9-5\nTue 9-5');
    assert.equal(capSentences('One.\nTwo.\nThree.', 2).text, 'One.\nTwo.', 'a line that ends a sentence still ends it');
    assert.equal(capSentences('Thanks for asking.\nSource: https://example.com/a\nBye.', 1).text, 'Thanks for asking.\nSource: https://example.com/a', 'a source line runs into nothing');
});

t('a word\'s full stop before a number ends no sentence, so the number is never cut off', () => {
    assert.equal(capSentences('Call 555-1234 ext. 5. We answer.', 1).text, 'Call 555-1234 ext. 5.');
    assert.equal(capSentences('See Art. 6 GDPR for this. Thanks.', 1).text, 'See Art. 6 GDPR for this.');
    assert.equal(capSentences('Price is $3.50. Tax is 2.5%. Total 6.', 1).text, 'Price is $3.50.', 'a number\'s own full stop still ends one');
});

t('a title, an abbreviation or an initial at a line\'s end runs on into the next line: the cut never halves a wrapped sentence', () => {
    // The paragraph broke at the line-end full stop before the abbreviation rule could join: the visitor read "Ask Mr.".
    assert.equal(capSentences('Ask Mr.\nSmith today. Two.', 1).text, 'Ask Mr.\nSmith today.');
    assert.equal(capSentences('Ask Dr.\nSmith today. Two.', 1).text, 'Ask Dr.\nSmith today.');
    assert.equal(capSentences('Call 555-1234 ext.\n5 today. Two.', 1).text, 'Call 555-1234 ext.\n5 today.');
    assert.equal(capSentences('We are open 9 a.m.\nMonday to Friday. Two.', 1).text, 'We are open 9 a.m.\nMonday to Friday.');
    assert.equal(capSentences('We ship to the U.S.\nArmy bases too. Two.', 1).text, 'We ship to the U.S.\nArmy bases too.');
    assert.equal(capSentences('Ask J.\nSmith at the desk. Two.', 1).text, 'Ask J.\nSmith at the desk.');
    assert.equal(capSentences('Ask Capt.\nLee at the gate. Two.', 1).text, 'Ask Capt.\nLee at the gate.');
    assert.equal(capSentences('One.\nTwo.\nThree.', 1).text, 'One.', 'a word\'s full stop at a line\'s end still ends one');
    assert.equal(capSentences('Bring socks, etc.\nWe provide the rest.', 1).text, 'Bring socks, etc.', '"etc." at a line\'s end still ends one');
});

t('titles beyond Mr. and Dr. end no sentence', () => {
    for (const title of ['Capt', 'Lt', 'Col', 'Maj', 'Gen', 'Sgt', 'Gov', 'Sen', 'Rev', 'Hon', 'Dept', 'Univ', 'Ft']) {
        const s = `Ask ${title}. Lee about it. Two.`;
        assert.equal(capSentences(s, 1).text, `Ask ${title}. Lee about it.`, title);
    }
});

t('a code block or a table counts as one sentence and is kept whole or not at all', () => {
    // The widget draws Vibe's reply as Markdown: the visitor read "```" alone, or an unclosed fence, or a table's header.
    assert.equal(capSentences('```\ncode line one.\ncode two.\n```\nDone.', 1).text, '```\ncode line one.\ncode two.\n```');
    assert.equal(capSentences('Hi there.\n```\nnpm install acme.\nnpm start.\n```\nThat is all.', 2).text, 'Hi there.\n```\nnpm install acme.\nnpm start.\n```');
    assert.equal(capSentences('Hi there.\n```\nnpm install acme.\nnpm start.\n```\nThat is all.', 1).text, 'Hi there.', 'a block after the cap goes whole');
    const embed = 'Add this to your page:\n```html\n<script src="https://example.com/w.js"></script>\n```';
    assert.equal(capSentences(`${embed}\nThat is all.`, 1).text, embed, 'a block rides with a lone lead-in');
    const table = '| Day | Hours |\n|---|---|\n| Mon | 9-5 |\n| Tue | 9-5 |';
    assert.equal(capSentences(`${table}\nCall us.`, 1).text, table);
    assert.equal(capSentences(`Our hours:\n${table}\n\nCall us.`, 1).text, `Our hours:\n${table}`);
    assert.equal(capSentences(`We ship fast. Our hours:\n${table}`, 1).text, 'We ship fast.', 'a lead-in after the first sentence goes with its table');
});

t('an indented line under a list item stays with its item', () => {
    assert.equal(capSentences('- Mon 9-5, closed\n  at lunch\n- Tue 9-5\nCall us.', 1).text, '- Mon 9-5, closed\n  at lunch\n- Tue 9-5');
});

let failed = 0;
for (const [name, fn] of cases) {
    try { fn(); console.log(`ok - ${name}`); } catch (e) { failed += 1; console.log(`not ok - ${name}\n${e.stack}`); }
}
if (failed) process.exit(1);
