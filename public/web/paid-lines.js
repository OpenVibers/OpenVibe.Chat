/**
 * What a line says was paid, gifted or a membership's months (openre.chat.message `paid`, `gift`, `member_months`,
 * openvibe-contracts PR #665), one reading for every part of Chat: server/chat/openre-lines.js keeps shape() in the line's
 * metadata, server/chat/public-rows.js lets shape() through to rooms and history, and read() draws it on the server's rows
 * (server/web/pages.js) and the browser's (public/web/chat.js, as window.OVPaidLines).
 *
 * shape(x) → { paid?, gift?, member_months? } in the contract's shapes only, or null: money is an amount in the currency's
 * minor unit and its ISO 4217 code, both or none; bits are a count and never money; a gift says how many, never to whom.
 *
 * read(metadata) → null, or:
 *   chip   the amount in the writer's currency ("$5.00", "¥1,000") or bits ("500 bits"), '' when nothing was paid
 *   kind   the platform's word for it (Super Chat, Rant, Bits, …), the chip's title
 *   step   1..3, how much larger the line is drawn: the platform's five tiers in three steps (no tier is step 1)
 *   note   the quiet words: "gifted 10 subs", "member for 14 months", '' when none
 *
 * decorate(li, text, metadata, colour) draws read() on a browser's row the way server/web/pages.js draws it (Global, a
 * stream's room and a channel's room share it).
 *
 * Only what the platform reported: never converted to another currency, never summed, and nothing is granted for it.
 */
(function (root, make) {
  var api = make();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OVPaidLines = api;
})(this, function () {
  'use strict';
  var KIND = { rant: 'Rant', super_chat: 'Super Chat', super_sticker: 'Super Sticker', tip: 'Tip', bits: 'Bits' };
  var whole = function (n, most) { return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= (most || Number.MAX_SAFE_INTEGER); };
  var tierOf = function (o, v) { if (whole(v, 5)) o.tier = v; return o; };
  function shape(x) {
    if (!x || typeof x !== 'object') return null;
    var out = {}, p = x.paid && typeof x.paid === 'object' ? x.paid : null;
    if (p && p.kind !== 'bits' && KIND[p.kind] && whole(p.amount_minor) && typeof p.currency === 'string' && /^[A-Z]{3}$/.test(p.currency)) {
      out.paid = tierOf({ kind: p.kind, amount_minor: p.amount_minor, currency: p.currency }, p.tier);
    } else if (p && p.kind === 'bits' && whole(p.bits) && p.amount_minor == null && p.currency == null) out.paid = tierOf({ kind: 'bits', bits: p.bits }, p.tier);
    if (x.gift && typeof x.gift === 'object' && whole(x.gift.count, 10000)) out.gift = tierOf({ count: x.gift.count }, x.gift.tier);
    if (whole(x.member_months, 1200)) out.member_months = x.member_months;
    return out.paid || out.gift || out.member_months ? out : null;
  }
  var count = function (n, one, many) { return new Intl.NumberFormat('en').format(n) + ' ' + (n === 1 ? one : many); };
  function amount(p) {
    if (p.kind === 'bits') return count(p.bits, 'bit', 'bits');
    try {
      // The currency's minor-unit digits as the contract tells the sender to find them (Intl's, 'en'): the same reading on
      // both ends. Intl differs from ISO 4217 for a few currencies (IDR: 0, not 2); the contract settles which is meant.
      // The amount goes in as a decimal string, so a large one is exact (9007199254740991 cents is …409.91, not the .90 a
      // division by 100 gives); an engine without string decimals reads it as the same number the division gave.
      var money = new Intl.NumberFormat('en', { style: 'currency', currency: p.currency });
      var digits = money.resolvedOptions().maximumFractionDigits, s = String(p.amount_minor);
      if (digits > 0) { s = s.length > digits ? s : new Array(digits - s.length + 2).join('0') + s; s = s.slice(0, -digits) + '.' + s.slice(-digits); }
      return money.format(s);
    } catch (e) { return ''; }
  }
  function read(metadata) {
    var meta = metadata;
    if (typeof meta === 'string') { try { meta = JSON.parse(meta); } catch (e) { meta = null; } }
    meta = shape(meta);
    if (!meta) return null;
    var p = meta.paid, chip = p ? amount(p) : '', notes = [];
    if (meta.gift) notes.push('gifted ' + count(meta.gift.count, 'sub', 'subs'));
    if (meta.member_months) notes.push('member for ' + count(meta.member_months, 'month', 'months'));
    if (!chip && !notes.length) return null;
    var tier = chip ? Number(p.tier) || 1 : 1;
    return { chip: chip, kind: chip ? KIND[p.kind] : '', step: tier >= 4 ? 3 : tier === 3 ? 2 : 1, note: notes.join(' · ') };
  }
  // The browser's drawing of a row, the same as server/web/pages.js globalMessage: public/web/chat.js (Global, a stream's
  // room) and public/web/channel-embed.js (a channel's room, live and backfilled rows) both call it. li is the row, text its
  // .oc-text, colour the platform's (#rrggbb) or ''. A row already drawn (the server's, or an earlier call) is left as it is.
  function decorate(li, text, metadata, colour) {
    if (!li || !text || text.querySelector('.oc-paid-chip, .oc-paid-note')) return null;
    var p = read(metadata);
    if (!p) return null;
    var span = function (cls, words) { var e = text.ownerDocument.createElement('span'); e.className = cls; e.textContent = words; return e; };
    if (p.note) text.insertBefore(span('oc-paid-note', p.note), text.firstChild);
    if (!p.chip) return p;
    li.classList.add('oc-paid', 'oc-paid--' + p.step);
    if (/^#[0-9a-f]{6}$/i.test(colour || '')) li.style.setProperty('--pc', colour);
    var chip = span('oc-paid-chip', p.chip); chip.title = p.kind;
    text.insertBefore(chip, text.firstChild);
    return p;
  }
  return { shape: shape, read: read, decorate: decorate };
});
