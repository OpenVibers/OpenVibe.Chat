'use strict';
/**
 * Who's here names people by their stable subject, never by a parsed handle (plan 06 ID-02, 12-22).
 * The roster (getUserList) carries each person's subject, but public/web/chat.js linked every row to /@<username> and
 * drew any https picture, including a Network picture addressed by the name (/avatar/<name>). After a rename that old
 * name can belong to someone else: the row then opened, and the face showed, a different person.
 *
 * The page's own hereList() runs on a linkedom page with Global's real header. Checked on the first list and on an
 * update (the same person after a rename), for: an ordinary renamed member, a picture addressed by the old name, a
 * Media picture, a decorated display name, a display name that looks like an @mention, an unknown subject (legacy),
 * and guests and hidden people (not persons).
 *   node test/here-by-subject.test.js
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { parseHTML } = require('linkedom');
const { globalToolbar } = require('../server/web/global-toolbar');

const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.js'), 'utf8');
function part(from, to) {
    const a = js.indexOf(from), b = js.indexOf(to, a + from.length);
    assert.ok(a > 0 && b > a, `chat.js still has ${from.trim()}`);
    return js.slice(a, b);
}
const code = [
    part("  var LIVE = 'https://openvibe.live';", '\n'),
    part('  function el(tag, cls, text)', '  function presenceLine('),
    part('  function channelHref(href)', '  function setPresenceLine('),
    part('  var BADGES = ', '  function removeEmpty('),
    part('  var OV_SUBJECT = ', '  // ── Global chat ──'),
    part('  function hereGlyph(name)', '  // ── Emotes on Global'),
].join('\n');

const RENAMED = 'usr_01KKCNDTNGJF6J0A5T9F902Z8A', OTHER = 'usr_01KKCNDTNGJF6J0A5T9F902Z8B';
const DECOR = 'usr_01KKCNDTNGJF6J0A5T9F902Z8C', MENTION = 'usr_01KKCNDTNGJF6J0A5T9F902Z8D';
const MEDIA = 'https://openvibe.media/o/med_01KKCNDTNGJF6J0A5T9F902Z8E';
const VIEWER = { username: 'viewer', display_name: 'Viewer', subject_id: 'usr_01KKCNDTNGJF6J0A5T9F902Z8F' };

const { window, document } = parseHTML(`<!doctype html><html><body><div class="oc-global-toolbar">${globalToolbar({ me: VIEWER })}</div></body></html>`);
window.matchMedia = () => ({ matches: false, addEventListener() {}, addListener() {} });
const hereList = new Function('window', 'document', `${code}\nreturn hereList;`)(window, document);
const here = hereList();
document.getElementById('oc-here').dispatchEvent(new window.Event('click', { bubbles: true }));
const pop = document.getElementById('oc-here-pop');
assert.ok(pop, 'the list opens');

const list = (renamedName, avatar) => ({
    logged: [
        // An ordinary member who renamed: no picture of their own yet.
        { username: renamedName, display_name: renamedName, avatar_url: null, role: 'user', subject: RENAMED },
        // A picture addressed by a name (Network /avatar/<name>): the name may be someone else's after a rename.
        { username: 'other', display_name: 'Other', avatar_url: avatar, role: 'user', subject: OTHER },
        // A decorated display name, with a Media picture of their own.
        { username: 'maticus', display_name: '★ Maticus ★', avatar_url: MEDIA, role: 'admin', subject: DECOR },
        // A display name that looks like a mention of someone else.
        { username: 'quoter', display_name: '@oldname', avatar_url: null, role: 'user', subject: MENTION },
        // Legacy: no subject known.
        { username: 'oldname', display_name: 'Oldname', avatar_url: 'https://openvibe.network/avatar/oldname', role: 'user', subject: null },
    ],
    anonCount: 2, hiddenCount: 1,
});
const rows = () => [...pop.querySelectorAll('.oc-here-row')];
const rowOf = (text) => rows().find((r) => r.querySelector('.oc-here-name').textContent === text);
const pic = (r) => { const i = r.querySelector('.oc-here-face img'); return i ? i.getAttribute('src') : null; };

function check(when, renamedName) {
    assert.strictEqual(rows().length, 5, `${when}: five named people`);
    assert.ok(!pop.innerHTML.includes('/@'), `${when}: no row links or pictures anyone by a /@name`);
    for (const a of pop.querySelectorAll('[href]')) assert.ok(!/\/avatar\/(?!u\/)|\/@/.test(a.getAttribute('href')), `${when}: ${a.getAttribute('href')}`);

    const renamed = rowOf(renamedName), who = renamed.querySelector('.oc-here-who');
    assert.strictEqual(who.tagName, 'A');
    assert.strictEqual(who.getAttribute('href'), `https://openvibe.live/u/${RENAMED}`, `${when}: a renamed member is linked by subject`);
    assert.strictEqual(who.getAttribute('data-subject'), RENAMED);
    assert.strictEqual(pic(renamed), `https://openvibe.network/avatar/u/${RENAMED}?s=80`, `${when}: and pictured by subject`);

    const other = rowOf('Other');
    assert.strictEqual(pic(other), `https://openvibe.network/avatar/u/${OTHER}?s=80`, `${when}: a picture addressed by a name gives way to the subject's`);

    const decor = rowOf('★ Maticus ★');
    assert.strictEqual(decor.querySelector('.oc-here-who').getAttribute('href'), `https://openvibe.live/u/${DECOR}`, `${when}: a decorated name links by subject`);
    assert.strictEqual(pic(decor), MEDIA, `${when}: a person's own Media picture is kept`);
    assert.strictEqual(decor.querySelectorAll('[data-ov-subject]').length, 1, `${when}: the name wears its items once`);
    assert.strictEqual(decor.querySelector('[data-ov-subject]').getAttribute('data-ov-subject'), DECOR);

    const quoter = rowOf('@oldname');
    assert.strictEqual(quoter.querySelector('.oc-here-who').getAttribute('href'), `https://openvibe.live/u/${MENTION}`, `${when}: a name that looks like a mention is still its own person`);
    assert.strictEqual(pic(quoter), `https://openvibe.network/avatar/u/${MENTION}?s=80`);

    const legacy = rowOf('Oldname'), legacyWho = legacy.querySelector('.oc-here-who');
    assert.strictEqual(legacyWho.tagName, 'SPAN', `${when}: an unknown subject is not a link`);
    assert.strictEqual(legacyWho.getAttribute('href'), null);
    assert.strictEqual(pic(legacy), null, `${when}: and gets no picture by its name`);
    assert.strictEqual(legacy.querySelector('.oc-here-face').textContent, 'O', `${when}: only the letter`);
    assert.strictEqual(legacy.querySelectorAll('[data-subject],[data-ov-subject],[data-handle]').length, 0, `${when}: and no attribution`);

    for (const r of rows()) {
        const marks = [...r.querySelectorAll('[data-subject]')].map((n) => n.getAttribute('data-subject'));
        assert.ok(marks.length <= 1, `${when}: one subject per row`);
        assert.strictEqual(r.querySelectorAll('[data-handle]').length, 0, `${when}: no handle attribution`);
    }
    assert.match(pop.querySelector('.oc-here-more').textContent, /2 guests · 1 keeping their name to themselves/, `${when}: guests and hidden people are counted, never named`);

    const faces = [...document.querySelectorAll('.oc-here-faces img')].map((i) => i.getAttribute('src'));
    assert.ok(faces.length > 0 && faces.every((s) => !/\/avatar\/(?!u\/)/.test(s)), `${when}: the pile pictures no one by name (${faces})`);
    assert.strictEqual(document.querySelector('.oc-here-faces .oc-here-more-n').textContent, '+4', `${when}: guests and hidden people count in the pile's +N`);
}

here.update(list('newname', 'https://openvibe.network/avatar/other'));
check('first list', 'newname');
here.update(list('renamedagain', 'https://openvibe.network/avatar/Other.png'));
check('after a rename', 'renamedagain');
// canonical-row-and-image-fallback: a face with a picture keeps the person's letter under it while the picture is
// pending, and when the picture fails (removed, 404, offline) the letter stays; never an empty circle. In the pile and
// in the list alike.
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web', 'chat.css'), 'utf8');
assert.match(css, /\.oc-here-face img \{ position: absolute; inset: 0;/, 'the picture lies over the letter');
assert.match(css, /\.oc-here-face\[data-pic="pending"\] img \{ opacity: 0; \}/, 'a pending picture leaves the letter showing');
assert.match(css, /\.oc-here-face\[data-pic="ready"\] \.oc-here-initial \{ visibility: hidden; \}/, 'a loaded picture covers the letter');
const letterOf = (f) => { const l = f.querySelector('.oc-here-initial'); return l ? l.textContent : null; };
const pictured = (scope) => [...scope.querySelectorAll('.oc-here-face')].filter((f) => f.querySelector('img'));
for (const [where, scope] of [['list', pop], ['pile', document.querySelector('.oc-here-faces')]]) {
    const faces = pictured(scope);
    assert.ok(faces.length > 0, `${where}: has pictured faces`);
    for (const f of faces) {
        assert.strictEqual(f.dataset.pic, 'pending', `${where}: a picture starts pending`);
        assert.match(letterOf(f) || '', /^\S$/, `${where}: the letter is there while the picture is pending`);
        assert.strictEqual(f.querySelector('.oc-here-initial').getAttribute('aria-hidden'), 'true', `${where}: the letter is not read out`);
    }
    const [broken, fine] = faces;
    const letter = letterOf(broken);
    broken.querySelector('img').dispatchEvent(new window.Event('error'));
    assert.strictEqual(broken.querySelector('img'), null, `${where}: a picture that fails is removed`);
    assert.strictEqual(letterOf(broken), letter, `${where}: and the letter stays`);
    assert.strictEqual(broken.dataset.pic, 'none');
    assert.strictEqual(broken.textContent, letter, `${where}: the face is the letter, not empty`);
    if (fine) {
        fine.querySelector('img').dispatchEvent(new window.Event('load'));
        assert.strictEqual(fine.dataset.pic, 'ready', `${where}: a loaded picture is shown`);
        assert.ok(fine.querySelector('img'), `${where}: and kept`);
    }
}

// subject-bound-picture-and-local-letter (review of f7a8d6f, ID1): a face's picture is bound to the row's subject, and a
// row whose identity is unconfirmed (no subject) keeps its local letter and gets no picture at all, not even one of its
// own. Each case is one person; the list and the pile draw the same face().
const SUBJ = 'usr_01KKCNDTNGJF6J0A5T9F902Z8G', SOMEONE = 'usr_01KKCNDTNGJF6J0A5T9F902Z8H';
const byId = `https://openvibe.network/avatar/u/${SUBJ}?s=80`;
const cases = [
    // [what, avatar_url, subject, picture expected (null: the letter only)]
    ['unconfirmed, with a Media picture of its own', MEDIA, null, null],
    ['unconfirmed, with a picture by id', `https://openvibe.network/avatar/u/${SOMEONE}?s=80`, null, null],
    ['unconfirmed, with a subject that is not one', MEDIA, 'usr_not-a-subject', null],
    ['unconfirmed, with no picture', null, null, null],
    ["someone else's picture by id", `https://openvibe.network/avatar/u/${SOMEONE}?s=80`, SUBJ, byId],
    ['a name reached through ..', `https://openvibe.network/avatar/u/../oldname`, SUBJ, byId],
    ['a name with an explicit port', 'https://openvibe.network:443/avatar/oldname', SUBJ, byId],
    ['a name after a doubled slash', 'https://openvibe.network//avatar/oldname', SUBJ, byId],
    ['a name with an encoded path', 'https://openvibe.network/%61vatar/oldname', SUBJ, byId],
    ['a name on another Network host', 'https://www.openvibe.network/avatar/oldname', SUBJ, byId],
    ['a name by query', 'https://openvibe.network/avatar?name=oldname', SUBJ, byId],
    ['a /@name picture', 'https://openvibe.live/@oldname/avatar.png', SUBJ, byId],
    ['a picture with credentials', 'https://oldname@openvibe.media/o/med_01KKCNDTNGJF6J0A5T9F902Z8E', SUBJ, byId],
    ['a picture over http', 'http://openvibe.media/o/med_01KKCNDTNGJF6J0A5T9F902Z8E', SUBJ, byId],
    ['not an address', 'javascript:alert(1)', SUBJ, byId],
    ['its own picture by its own id', byId, SUBJ, byId],
    ['its own Media picture', MEDIA, SUBJ, MEDIA],
];
for (const [what, avatar, subject, expected] of cases) {
    here.update({ logged: [{ username: 'oldname', display_name: 'Zed', avatar_url: avatar, role: 'user', subject }], anonCount: 0, hiddenCount: 0 });
    const pile = document.querySelector('.oc-here-faces .oc-here-face');
    for (const [where, f] of [['list', rowOf('Zed').querySelector('.oc-here-face')], ['pile', pile]]) {
        const img = f.querySelector('img');
        assert.strictEqual(img ? img.getAttribute('src') : null, expected, `${where}, ${what}: ${expected || 'the letter only'}`);
        assert.strictEqual(f.querySelector('.oc-here-initial').textContent, 'Z', `${where}, ${what}: the local letter is kept`);
        if (!expected) {
            assert.strictEqual(f.textContent, 'Z', `${where}, ${what}: the face is the letter alone`);
            assert.strictEqual(f.dataset.pic, undefined, `${where}, ${what}: no picture is pending`);
        }
    }
    const who = rowOf('Zed').querySelector('.oc-here-who');
    if (expected) assert.strictEqual(who.getAttribute('href'), `https://openvibe.live/u/${SUBJ}`, `${what}: linked by subject`);
    else assert.strictEqual(who.tagName, 'SPAN', `${what}: an unconfirmed identity is not a link`);
}

console.log("here-by-subject: who's here links and pictures people by subject, never by a /@name");
