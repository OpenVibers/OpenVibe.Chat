/**
 * Every platform Live relays chat from, in one list (the owner, 01-01: "fully support chat relay for all other platforms, and
 * logs and all that too"). The live rows and their marks, Global, the public log (its rooms, filter and search), people's
 * pages, the AI's notes, text to speech, hidden relayed people and /logs/mine read it; the server through
 * server/chat/platforms.js, the browser as window.OVRelayPlatforms. A platform added here works in all of them.
 *
 *   id       the word Chat stores (relay_log.platform, hidden_relay_users.platform, a claim's platform)
 *   aliases  other spellings Live or a name's "[Label] " may use (folded: trimmed, lower case)
 *   name     as people read it
 *   mark     the letters shown when openvibe-shared/brands has no logo for it
 *   colour   its colour when brands has none (brands' own wins)
 *   fold     how its people's names fold into one key: 'lower' (trimmed, lower case) is the only rule the SQL reads today
 *   code     what a code typed there proves: { name, channel } (the relay sees it come from exactly that login)
 *   ask      offered on /logs/mine although no code works there: a person reads the request instead
 *
 * An id Live sends that is not here yet (a newer Live) is kept as it is and shown with its own letters, never dropped.
 */
(function (root, make) {
  var list = make();
  if (typeof module === 'object' && module.exports) module.exports = list;
  else root.OVRelayPlatforms = list;
})(this, function () {
  'use strict';
  var NONE = { name: false, channel: false }, BOTH = { name: true, channel: true };
  var p = function (id, name, mark, colour, more) {
    var o = { id: id, aliases: [], name: name, mark: mark, colour: colour, fold: 'lower', code: NONE, ask: false };
    for (var k in more || {}) o[k] = more[k];
    return o;
  };
  var LIST = [
    p('kick', 'Kick', 'K', '#53fc19', { code: BOTH }),
    p('twitch', 'Twitch', 'T', '#9146ff', { code: BOTH }),
    // Two people on YouTube can have the same name, so a code cannot tell them apart.
    p('youtube', 'YouTube', 'YT', '#ff0000', { aliases: ['yt'], ask: true }),
    p('facebook', 'Facebook', 'FB', '#0866ff', { aliases: ['fb'] }),
    p('tiktok', 'TikTok', 'TT', '#ff0050'),
    p('x', 'X', 'X', '#71767b', { aliases: ['twitter'] }),
    p('trovo', 'Trovo', 'TR', '#19d66b'),
    p('rumble', 'Rumble', 'RU', '#85c742'),
    p('dlive', 'DLive', 'DL', '#ffd300'),
    p('odysee', 'Odysee', 'OD', '#e50054'),
    p('soop', 'SOOP', 'SO', '#2a6cff', { aliases: ['afreecatv', 'afreeca', 'sooplive'] }),
    p('chzzk', 'CHZZK', 'CZ', '#00c88c'),
    p('picarto', 'Picarto', 'PI', '#1da456'),
    p('twitcasting', 'TwitCasting', 'TC', '#3c99dc', { aliases: ['twitcas'] }),
    // OpenRestream reads its chat (openvibe-sdk/platforms has no colour for it: a blue, as goodgame.ru wears).
    p('goodgame', 'GoodGame', 'GG', '#3b7fd9', { aliases: ['goodgame.ru'] }),
    p('vk', 'VK', 'VK', '#0077ff', { aliases: ['vkvideo', 'vklive'] }),
    p('bilibili', 'Bilibili', 'BI', '#00a1d6', { aliases: ['bili'] }),
    p('nimo', 'Nimo TV', 'NI', '#f5a623', { aliases: ['nimotv', 'nimo tv'] }),
    p('owncast', 'Owncast', 'OC', '#7871ff'),
    p('peertube', 'PeerTube', 'PT', '#f1680d'),
    p('vimeo', 'Vimeo', 'VI', '#1ab7ea'),
    p('steam', 'Steam', 'ST', '#66c0f4'),
    p('mixcloud', 'Mixcloud', 'MC', '#5000ff'),
    p('joystick', 'Joystick.TV', 'JT', '#e4007c', { aliases: ['joysticktv', 'joystick.tv'] }),
    p('nostr', 'Nostr', 'NO', '#8e30eb', { aliases: ['zapstream', 'zap.stream'] }),
    p('telegram', 'Telegram', 'TG', '#26a5e4', { aliases: ['tg'] }),
    p('discord', 'Discord', 'DC', '#5865f2'),
  ];
  // Words that are never a platform, though a line may carry them where a platform goes (the AI's and the news' lines, the
  // log's own channels, the speech and /logs/mine choices for OpenVibe itself, and Live's own sources: 'cam' is a signed-in
  // person's line from the cam button, 'tips' a tip read aloud (OpenVibe.Live server/cam/routes.js, server/tips/).
  var NEVER = ['ai', 'news', 'openvibe', 'native', 'guest', 'cam', 'tips', 'unknown'];
  // The shape of an id a newer Live may send: lower-case letters and digits, as the log's addresses take it.
  var NEW_ID = /^[a-z][a-z0-9]{1,23}$/;

  var memo = null;
  function index() {
    if (memo && memo.n === LIST.length) return memo;
    var by = {}, spell = {};
    LIST.forEach(function (e) { by[e.id] = e; [e.id].concat(e.aliases).forEach(function (a) { spell[a] = e.id; }); });
    memo = { n: LIST.length, by: by, spell: spell };
    return memo;
  }
  var fold = function (v) { return String(v == null ? '' : v).trim().toLowerCase(); };
  /** The id a spelling names; with `{ unknown: true }` a well-formed id that is not listed yet is kept as it is. */
  function canon(v, opt) {
    var f = fold(v), id = Object.prototype.hasOwnProperty.call(index().spell, f) ? index().spell[f] : '';
    if (id || !(opt && opt.unknown)) return id;
    return NEW_ID.test(f) && NEVER.indexOf(f) < 0 ? f : '';
  }
  // In a page, the names of the platforms not listed here that OpenRestream's catalogue knows (server/web/layout.js hands them
  // over as the data block #ov-relay-names; the server reads the catalogue itself, server/chat/platforms.js). Read once.
  var handed = null;
  function handedOver(id) {
    if (!handed) {
      handed = {};
      try {
        var block = typeof document !== 'undefined' && document.getElementById && document.getElementById('ov-relay-names');
        var got = block ? JSON.parse(block.textContent) : null;
        if (got && typeof got === 'object') handed = got;
      } catch (e) { /* the plain entry stays */ }
    }
    var h = Object.prototype.hasOwnProperty.call(handed, id) ? handed[id] : null;
    return h && typeof h.name === 'string' && h.name ? h : null;
  }
  /** A platform's entry; an id not listed yet gets a plain one (the catalogue's name when the page has it, else its id; its first two letters for a mark). */
  function get(v) {
    var id = canon(v, { unknown: true });
    if (!id) return null;
    if (index().by[id]) return index().by[id];
    var h = handedOver(id);
    return { id: id, aliases: [], name: h ? h.name.slice(0, 60) : id, mark: id.slice(0, 2).toUpperCase(), colour: h && /^#[0-9a-f]{6}$/i.test(h.colour || '') ? h.colour : '',
      fold: 'lower', code: NONE, ask: false, unlisted: true };
  }
  /** Every spelling of a platform, its id first ('youtube', 'yt'). */
  function spellings(v) { var e = get(v); return e ? [e.id].concat(e.aliases) : []; }
  /** A relayed person's name as one key on their platform. */
  function nameKey(v, name) { return fold(name); }
  /** The platform of a name Live labelled "[Label] name" (listed spellings only: "[VIP] Bob" is Bob's own name). */
  function tagOf(name) {
    var m = /^\[([A-Za-z]+)\]\s*/.exec(String(name || ''));
    var id = m ? canon(m[1]) : '';
    return id ? { slug: id, rest: String(name).slice(m[0].length) } : null;
  }
  return { LIST: LIST, NEVER: NEVER, NEW_ID: NEW_ID, fold: fold, canon: canon, get: get, spellings: spellings, nameKey: nameKey, tagOf: tagOf };
});
