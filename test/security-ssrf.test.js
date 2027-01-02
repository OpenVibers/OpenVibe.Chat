'use strict';
/**
 * Chat fetches no URL a user chose (roadmap WS-R task 5, the SSRF class), and the one URL it takes
 * from a third party, the 101soundboards audio file, cannot be steered inward.
 *
 *   - A ratchet: every file in server/ that makes an outbound request itself is on a reviewed list
 *     with the reason its URLs are not a user's choice (configured services, fixed provider hosts).
 *     A new one fails until it uses openvibe-shared/egress or is reviewed here.
 *   - The soundboard's audio URL comes from 101soundboards' API answer: only https on
 *     101soundboards.com is accepted, every DNS answer must be public (the platform's rule, which
 *     also knows ::ffff:127.0.0.1 and the other IPv6 spellings of internal addresses; the old
 *     check did not), and the download connects through safeLookup, so a name that answers
 *     "public" to the check and 127.0.0.1 to the download (rebinding) is refused where the
 *     connection is made. Before this suite, both got through.
 *
 *   node test/security-ssrf.test.js
 */
const assert = require('assert');
const dns = require('dns');
const fs = require('fs');
const https = require('https');
const path = require('path');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');

// DNS for the test's 101soundboards names, installed before anything captures dns.lookup.
const PUBLIC_IP = '93.184.216.34';
let rebind = 0;
const FAKE = {
    'ok.101soundboards.com': () => [PUBLIC_IP],
    'mapped.101soundboards.com': () => ['::ffff:127.0.0.1'],
    'loop.101soundboards.com': () => ['127.0.0.1'],
    'meta.101soundboards.com': () => ['169.254.169.254'],
    'v6.101soundboards.com': () => ['::1'],
    'cgnat.101soundboards.com': () => ['100.64.0.1'],
    'mixed.101soundboards.com': () => [PUBLIC_IP, '10.0.0.1'],
    'rebind.101soundboards.com': () => (++rebind === 1 ? [PUBLIC_IP] : ['127.0.0.1']),
};
const answers = (host) => { const f = FAKE[String(host).toLowerCase()]; return f ? f().map((a) => ({ address: a, family: a.includes(':') ? 6 : 4 })) : null; };
const realLookup = dns.lookup;
dns.lookup = function (host, opts, cb) {
    if (typeof opts === 'function') { cb = opts; opts = {}; }
    const a = answers(host);
    if (!a) return realLookup.call(this, host, opts, cb);
    const o = typeof opts === 'number' ? { family: opts } : (opts || {});
    process.nextTick(() => (o.all ? cb(null, a) : cb(null, a[0].address, a[0].family)));
};
const realPromiseLookup = dns.promises.lookup;
dns.promises.lookup = async function (host, opts) {
    const a = answers(host);
    if (!a) return realPromiseLookup.call(this, host, opts);
    return opts && opts.all ? a : a[0];
};
// Substitute the transport, not the application lookup. Run the lookup the caller supplied,
// record only the addresses it authorizes, and use an in-memory response; never open a socket.
const connects = [];
const realGet = https.get;
https.get = function (url, opts, onResponse) {
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.destroy = () => request;
    const host = new URL(url).hostname;
    queueMicrotask(() => {
        if (!FAKE[host] || typeof opts?.lookup !== 'function') {
            request.emit('error', new Error('unstubbed HTTPS request in soundboard test'));
            return;
        }
        opts.lookup(host, { all: true }, (error, records) => {
            if (error) {
                request.emit('error', error);
                return;
            }
            connects.push(...records.map(({ address }) => address));
            const response = Readable.from([Buffer.from('test audio')]);
            response.statusCode = 200;
            response.headers = { 'content-type': 'audio/mpeg' };
            onResponse(response);
        });
    });
    return request;
};

const { boot, suite } = require('./helpers');
const { noNetwork } = require('./security-crawl');

const t = suite('security: ssrf');
let h, sb;
let audioUrl = null;

t('boot (the 101soundboards API answers from the test)', async () => {
    h = await boot();
    noNetwork();
    const loopbackFetch = globalThis.fetch;
    globalThis.fetch = (url, opts) => {
        const u = String((url && url.url) || url);
        if (u.startsWith('https://www.101soundboards.com/')) {
            return Promise.resolve(new Response(JSON.stringify({ data: { sound_name: 'Horn', sound_file_url: audioUrl } }), { status: 200, headers: { 'content-type': 'application/json' } }));
        }
        return loopbackFetch(url, opts);
    };
    h.live.settings.soundboard_101_api_key = 'sentinel-not-a-secret-soundboard';
    await h.ctx.ensureSettings(true);
    sb = require('../server/chat/soundboard-service');
});

let soundId = 1000;
const fetchSound = async (url) => { audioUrl = url; return sb.getSoundboardAudio(String(++soundId)); };

t('the audio URL must be https on 101soundboards.com', async () => {
    for (const u of ['http://ok.101soundboards.com/a.mp3', 'https://127.0.0.1/a.mp3', 'https://2130706433/a.mp3', 'https://[::1]/a.mp3',
        'https://101soundboards.com.evil.example/a.mp3', 'https://evil.example/101soundboards.com/a.mp3', 'https://ok.101soundboards.com@127.0.0.1/a.mp3',
        'https://evil.example/a.mp3?x=.101soundboards.com']) {
        await assert.rejects(fetchSound(u), /./, u);
    }
});

t('a 101soundboards name that resolves inward (in any spelling, or with one internal answer) is refused, and never connected to', async () => {
    const before = connects.length;
    for (const host of ['mapped', 'loop', 'meta', 'v6', 'cgnat', 'mixed']) {
        await assert.rejects(fetchSound(`https://${host}.101soundboards.com/a.mp3`), /restricted|resolved/, host);
    }
    const inward = connects.slice(before).filter((c) => !c.startsWith(PUBLIC_IP));
    assert.deepStrictEqual(inward, []);
});

t('DNS rebinding: public at the check, loopback at the download — refused where the connection is made', async () => {
    rebind = 0;
    const before = connects.length;
    const r = await fetchSound('https://rebind.101soundboards.com/a.mp3').catch((e) => ({ error: e.message }));
    assert.ok(rebind >= 2, `the download resolved again (${rebind} lookups)`);
    assert.ok(!r || r.error || !r.audio, 'no audio came back');
    const tried = connects.slice(before);
    assert.ok(!tried.some((c) => /^(127\.|::1|::ffff:127)/.test(c)), `connected to ${tried.join(', ')}`);
});

t('ratchet: every file that makes an outbound request itself is reviewed', () => {
    const REVIEWED = {
        'server/ai/client.js': 'AI internal API (configured), fixed paths: runs and the Exchange catalogue',
        'server/persona/index.js': 'a Vibe persona\'s picture address from the image provider (not a person\'s): https only, every hop through openvibe-shared/egress (assertPublicUrl and safeLookup), two redirects at most, 20 s, 2 MB',
        'server/rooms/vibe-import.js': 'Exchange internal API (configured), a fixed path: the signed-in person\'s chat export',
        'server/rooms/vibe-compare.js': 'Bench (configured), fixed paths: the compare round and its vote',
        'server/rooms/community-forum.js': 'Community API (configured internal URL), fixed space/thread endpoints; slugs and ids are validated and request paths are not user URLs',
        'server/net/service-auth.js': 'Network JWKS (configured)',
        'server/chat/activity-notify.js': 'Network internal API (configured), a fixed path: the person\'s own unread count (/api/notifications/unread-count) with their own Bearer',
        'server/chat/linked-people.js': 'Network internal API (configured), a fixed path: which OpenVibe person a linked Twitch, Kick or YouTube account belongs to',
        'server/chat/account-data.js': 'Network internal API (configured), fixed paths: export parts and deletion confirmations',
        'server/chat/agent-room-view.js': 'Live internal API (configured), fixed chat-access path with an encoded stream id and optional link key; configured timeout (4 s default), fail-closed',
        'server/prefs/network-modules.js': 'Network user modules (configured)',
        'server/presence.js': 'Network internal presence (configured internal URL), fixed /internal/presence path, the subject list in the query, a service token, 1.5 s, held 30 s',
        'server/net/consent.js': 'Network internal consent check (configured internal URL), fixed /internal/consent/check path, up to 500 subject ids in the body (never a URL), a service token, 5 s, fail-closed',
        'server/chat/routes.js': 'GIF providers (fixed hosts)',
        'server/chat/emotes-routes.js': 'FFZ / BTTV / 7TV emote providers (fixed hosts, hardcoded URLs)',
        'server/chat/soundboard-service.js': '101soundboards (host allowlist; audio via safeLookup)',
        'server/chat/tts-engine.js': 'Google / AWS TTS (fixed hosts)',
        'server/inbox/webhooks.js': "an inbox owner's webhook addresses: https only, assertPublicUrl when saved and safeLookup on every delivery, no redirects followed",
        'server/inbox/actions.js': "an inbox owner's action addresses: https only, assertPublicUrl when saved and safeLookup on every call, no redirects followed, 8 s",
        'server/rooms/watch-pages.js': 'OpenVibe.Video (fixed: https://openvibe.video, or a test\'s CHAT_PARTY_VIDEO_URL), fixed /api/v1/video/watchable paths; a pasted link is only a query parameter, never fetched; redirects refused, 2.5 s, cached a minute',
        'server/rooms/radio.js': 'OpenVibe.Download Radio catalogue (fixed https origin, or a test\'s CHAT_RADIO_URL); track ids match rad_ ULIDs, redirects refused, 2.5 s',
        'server/chat/link-cards.js': 'OpenVibe.Video and OpenVibe.Actor (fixed https origins, or a test\'s CHAT_LINK_VIDEO_URL / CHAT_LINK_ACTOR_URL), fixed paths (a watchable lookup, /voices/<id>.json, /skills/<slug>.json); a pasted link is a query parameter or a path segment only, never fetched; redirects refused, 2.5 s, cached a minute',
        'server/chat/link-previews.js': 'an address a person wrote: https only, assertPublicUrl on every hop and safeLookup on the connection, at most two redirects each judged, 4 s and 512 KiB caps, no cookies; YouTube/Vimeo oEmbed on fixed origins; OpenVibe\'s own sites resolve through fixed public APIs and are never page-fetched',
        'server/web/room-embed-pages.js': 'not the server: the sign-in window\'s own script posts to /embed/bind on this same site',
        'server/archive/pages.js': 'not the server: the /logs/mine page\'s own script asks this same site whether the code has arrived (same-origin, a path the page itself wrote)',
        'server/archive/look.js': 'not the server: the /logs pages\' own scripts read this same site (same-origin): the next lines from the "Older lines" link the page wrote, and a place\'s days from the /logs/days/<place> path the day button carries',
    };
    const root = path.join(__dirname, '..');
    const found = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const f = path.join(dir, e.name);
            if (e.isDirectory()) walk(f);
            else if (e.name.endsWith('.js')) {
                const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
                if (/(^|[^.\w])fetch\(|\bhttps?\.(get|request)\(|new WebSocket\(|require\(['"](axios|got|node-fetch|undici)['"]\)/m.test(src)) found.push(path.relative(root, f));
            }
        }
    };
    walk(path.join(root, 'server'));
    assert.deepStrictEqual(found.filter((f) => !REVIEWED[f]).sort(), [], 'a new outbound request site: a user-chosen URL goes through openvibe-shared/egress; then add the file here with the reason');
});

t.run(async () => {
    https.get = realGet;
    dns.lookup = realLookup;
    dns.promises.lookup = realPromiseLookup;
    if (h) await h.close();
});
