'use strict';
/**
 * One GIF link plays as the GIF (12-11; the owner, after a viewer pasted a Tenor page into his stream's chat and it
 * showed as an address: "add tenor gif support to all chats"): a Tenor page, a Giphy page, and a GIF file on Tenor,
 * Giphy or KLIPY become the [gif:] tag every chat draws; anything else stays as it was; a slow Tenor page is no wait.
 */
const assert = require('assert');
const gif = require('../server/chat/gif-links');

// The real tags of https://tenor.com/view/smoking-crackhead-estonia-gif-12331522645974128514 (12-11).
const TENOR_HTML = '<html><head><meta class="dynamic" name="twitter:image" content="https://media1.tenor.com/m/qyJeguT5F4IAAAAC/smoking-crackhead.gif">'
    + '<meta class="dynamic" property="og:image" content="https://media1.tenor.com/m/qyJeguT5F4IAAAAC/smoking-crackhead.gif"></head></html>';

(async () => {
    let asked = [];
    gif._setFetch(async (url) => { asked.push(url); return { status: 200, body: TENOR_HTML }; });

    assert.strictEqual(await gif.asGifTag('https://tenor.com/view/smoking-crackhead-estonia-gif-12331522645974128514'),
        '[gif:https://media1.tenor.com/m/qyJeguT5F4IAAAAC/smoking-crackhead.gif]', 'a Tenor page plays as its GIF');
    assert.deepStrictEqual(asked, ['https://tenor.com/view/smoking-crackhead-estonia-gif-12331522645974128514']);
    await gif.asGifTag('https://tenor.com/view/smoking-crackhead-estonia-gif-12331522645974128514');
    assert.strictEqual(asked.length, 1, 'a page is read once, then kept');
    assert.strictEqual(await gif.asGifTag('https://tenor.com/de/view/cat-dance-gif-25476548'), '[gif:https://media1.tenor.com/m/qyJeguT5F4IAAAAC/smoking-crackhead.gif]', 'a Tenor page in another language');

    assert.strictEqual(await gif.asGifTag('https://giphy.com/gifs/cat-funny-JIX9t2j0ZTN9S'), '[gif:https://media.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif]', 'a Giphy page, no request');
    assert.strictEqual(await gif.asGifTag('https://giphy.com/embed/JIX9t2j0ZTN9S'), '[gif:https://media.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif]');
    assert.strictEqual(await gif.asGifTag('https://static.klipy.com/ii/e293a233a303a98e471f78d04e13a1b0/91/5e/mVKAjZ1y.gif'),
        '[gif:https://static.klipy.com/ii/e293a233a303a98e471f78d04e13a1b0/91/5e/mVKAjZ1y.gif]', 'the composer sends a picked KLIPY GIF as its address');
    assert.strictEqual(await gif.asGifTag('  https://media.tenor.com/_Alaxeqy5x8AAAA1/jfc-omg-no.webp  '), '[gif:https://media.tenor.com/_Alaxeqy5x8AAAA1/jfc-omg-no.webp]');
    assert.strictEqual(asked.length, 2, 'only Tenor pages are read');

    // Stays as it was.
    const same = async (t) => assert.strictEqual(await gif.asGifTag(t), t, t);
    await same('look https://tenor.com/view/cat-dance-gif-25476548');                 // words and a link
    await same('https://example.com/funny.gif');                                       // not a GIF host
    await same('https://media.tenor.com/abc/clip.mp4');                                // a video, not a picture
    await same('http://media.giphy.com/media/JIX9t2j0ZTN9S/giphy.gif');               // not https
    await same('https://user:pw@giphy.com/gifs/x-JIX9t2j0ZTN9S');                      // credentials
    await same('https://klipy.com/gifs/good-morning-minions-4--k0rv9tmTN');            // a KLIPY page: its picture is drawn by script
    await same('hello');

    // A Tenor page with no GIF, or one that does not answer in time, stays a link (and costs no wait the next time).
    gif._reset();
    gif._setFetch(async () => ({ status: 200, body: '<meta property="og:image" content="https://evil.example/x.gif">' }));
    await same('https://tenor.com/view/other-gif-1234567');
    gif._reset();
    gif._setFetch(() => new Promise(() => {}));
    const t0 = Date.now();
    await same('https://tenor.com/view/slow-gif-7654321');
    assert.ok(Date.now() - t0 < 4000, 'a slow page is no long wait');
    gif._reset();

    // The channel's GIF rule accepts what the resolver gives (KLIPY's host was missing).
    const src = require('fs').readFileSync(require('path').join(__dirname, '../server/chat/chat-server.js'), 'utf8');
    const { refusal } = require('../server/chat/room-text-rules');
    assert.strictEqual(refusal({}, '[gif:https://static.klipy.com/a.gif]', { staff: false }), null, 'a picked GIF passes the channel rule');
    assert.ok(refusal({}, '[gif:https://example.org/a.gif]', { staff: false }), 'a picture from elsewhere does not');
    assert.ok(gif.GIF_HOSTS.includes('static.klipy.com'));
    assert.ok(/require\('\.\/gif-links'\)\.asGifTag\(text\)/.test(src), 'the send path resolves GIF links');
    console.log('gif links: Tenor and Giphy pages and GIF files play as GIFs; everything else stays');
    process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
