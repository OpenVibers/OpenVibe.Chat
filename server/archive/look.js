'use strict';
/**
 * How the public chat log pages look (server/archive/pages.js decides what is on them): the styles, one log line, the
 * list with its day and channel headings, and the small script that turns UTC clocks into the reader's own.
 *
 * Every page reads without JavaScript: the server prints UTC (or the ?tz= zone), the script only rewrites the times,
 * puts the day headings where the reader's midnight is, copies a link and opens the removal form.
 */
const brands = require('openvibe-shared/brands');
const glyphs = require('openvibe-shared/glyphs');
const { esc } = require('../web/layout');
const { linkProse } = require('./terms-linker');

const PLATFORM_NAMES = { youtube: 'YouTube', kick: 'Kick', twitch: 'Twitch', rs: 'RobotStreamer' };
const platformName = (slug) => PLATFORM_NAMES[String(slug || '').toLowerCase()] || String(slug || '');

const CSS = `.ov-logs{--l:color-mix(in srgb,currentColor 13%,transparent);--soft:color-mix(in srgb,currentColor 6%,transparent);--dim:color-mix(in srgb,currentColor 66%,transparent);max-width:46rem;margin:0 auto;padding:1.25rem 1rem 3rem}
.ov-logs a{text-decoration:none}
.ov-logs a:hover,.ov-logs a:focus-visible{text-decoration:underline;text-underline-offset:.18em}
.ov-logs svg{width:1em;height:1em;flex:none;vertical-align:-.13em}
.ov-logs h1{font-size:clamp(1.5rem,5vw,1.95rem);line-height:1.15;letter-spacing:-.015em;margin:0 0 .35rem;text-wrap:balance;overflow-wrap:anywhere}
.ov-logs h2{font-size:1.02rem;margin:1.9rem 0 .7rem;display:flex;align-items:center;gap:.5rem}
.ov-logs-eyebrow{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem;margin:0 0 .45rem;font-size:.86rem;color:var(--dim)}
.ov-logs-sub{color:var(--dim);margin:0 0 1.1rem;font-size:.95rem;line-height:1.5}
.ov-logs-plat{--pc:currentColor;display:inline-flex;align-items:center;justify-content:center;min-width:1.45em;height:1.45em;padding:0 .3em;border-radius:.4em;background:color-mix(in srgb,var(--pc) 17%,transparent);color:color-mix(in srgb,var(--pc) 78%,var(--text-primary,currentColor));font-size:.72em;font-weight:700;letter-spacing:.02em;vertical-align:.08em}
.ov-logs-list{list-style:none;margin:0;padding:0}
.ov-logs-line{display:grid;grid-template-columns:4.4rem minmax(0,1fr) 1.75rem;column-gap:.6rem;align-items:start;padding:.42rem .4rem;border-radius:.55rem;line-height:1.5}
.ov-logs-at{color:var(--dim);font-size:.82rem;font-variant-numeric:tabular-nums;white-space:nowrap;padding-top:.16rem;text-align:right}
.ov-logs-author{font-weight:650;margin-right:.25rem}
.ov-logs-author a{color:inherit}
.ov-logs-text{overflow-wrap:anywhere;white-space:pre-wrap}
.ov-logs-remove-link{display:grid;place-items:center;width:1.75rem;height:1.75rem;margin-top:-.1rem;border-radius:.45rem;color:var(--dim);opacity:.5;font-size:.86rem}
.ov-logs-remove-link:hover,.ov-logs-remove-link:focus-visible{opacity:1;background:var(--soft);text-decoration:none}
.ov-logs-day,.ov-logs-in{display:flex;align-items:center;gap:.7rem;font-size:.82rem;color:var(--dim)}
.ov-logs-day{margin:1.1rem 0 .4rem;font-weight:650}
.ov-logs-day::after{content:"";flex:1;height:1px;background:var(--l)}
.ov-logs-list>.ov-logs-day:first-child{margin-top:.2rem}
.ov-logs-in{gap:.4rem;margin:.75rem 0 .15rem;padding-left:.4rem}
.ov-logs-day+.ov-logs-in{margin-top:.2rem}
.ov-logs-target{background:color-mix(in srgb,var(--accent,currentColor) 15%,transparent);box-shadow:inset 3px 0 var(--accent,currentColor)}
.ov-logs-quote{margin:0 0 1.4rem;padding:1.15rem 1.15rem 1rem;border:1px solid var(--l);border-radius:1rem;background:var(--soft)}
.ov-logs-quote blockquote{margin:0;padding:0;border:0;font-size:clamp(1.3rem,5.4vw,1.85rem);line-height:1.28;font-weight:650;letter-spacing:-.01em;overflow-wrap:anywhere;white-space:pre-wrap}
.ov-logs-quote blockquote.long{font-size:clamp(1.05rem,4.2vw,1.3rem);font-weight:550;line-height:1.42}
.ov-logs-by{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem;margin:0 0 .6rem}
.ov-logs-by b{font-size:1.05rem}
.ov-logs-by span{color:var(--dim);font-size:.9rem}
.ov-logs-acts,.ov-logs-nav{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0 0}
.ov-logs .ov-logs-chip{display:inline-flex;align-items:center;gap:.45rem;min-height:2.75rem;padding:0 .95rem;border:1px solid var(--l);border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:.92rem;cursor:pointer}
.ov-logs .ov-logs-chip:hover,.ov-logs .ov-logs-chip:focus-visible{background:var(--soft);text-decoration:none}
.ov-logs-nav{margin:1.4rem 0 0}
.ov-logs-days{display:flex;flex-wrap:wrap;gap:.45rem;margin:0;padding:0;list-style:none}
.ov-logs-rooms{list-style:none;margin:0;padding:0}
.ov-logs-rooms a{display:flex;align-items:center;justify-content:space-between;gap:1rem;min-height:2.75rem;padding:.3rem .4rem;border-bottom:1px solid var(--l);color:inherit}
.ov-logs-rooms span{color:var(--dim);font-size:.86rem;white-space:nowrap}
.ov-logs-form{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:.75rem;margin:0 0 .4rem}
.ov-logs-form>.wide{grid-column:1/-1}
.ov-logs-form label.f{display:flex;flex-direction:column;gap:.3rem;font-size:.84rem;color:var(--dim)}
.ov-logs-form input[type=search],.ov-logs-form input[type=text]{width:100%;min-height:2.75rem;box-sizing:border-box;font-size:1rem}
.ov-logs-pick{border:0;margin:0;padding:0;min-width:0;display:flex;flex-wrap:wrap;gap:.4rem}
.ov-logs-pick legend{padding:0;margin:0 0 .35rem;font-size:.84rem;color:var(--dim)}
.ov-logs-pick label{position:relative;display:inline-flex;align-items:center;min-height:2.75rem;padding:0 .9rem;border:1px solid var(--l);border-radius:999px;font-size:.9rem;cursor:pointer}
.ov-logs-pick input{position:absolute;inset:0;opacity:0;margin:0;cursor:pointer}
.ov-logs-pick label:has(:checked){border-color:var(--accent,currentColor);background:color-mix(in srgb,var(--accent,currentColor) 16%,transparent);font-weight:650}
.ov-logs-pick label:has(:focus-visible){outline:2px solid var(--accent,currentColor);outline-offset:2px}
.ov-logs-form button{min-height:2.75rem;justify-self:start}
.ov-logs mark{background:color-mix(in srgb,#f5c542 42%,transparent);color:inherit;padding:0 .1em;border-radius:.2em}
.ov-logs .ov-term{color:inherit;text-decoration:underline;text-decoration-style:dotted;text-underline-offset:2px}
.ov-logs-removal{margin-top:1.6rem;border-top:1px solid var(--l)}
.ov-logs-removal summary{display:flex;align-items:center;gap:.5rem;min-height:2.75rem;cursor:pointer;color:var(--dim);list-style:none}
.ov-logs-removal summary::-webkit-details-marker{display:none}
.ov-logs-note{margin:0 0 1rem;padding:.7rem .85rem;border:1px solid var(--l);border-radius:.7rem;background:var(--soft)}
.ov-logs-empty{padding:1.4rem 0;color:var(--dim)}
.ov-logs-vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media (max-width:480px){.ov-logs-line{grid-template-columns:minmax(0,1fr) 1.75rem;padding:.4rem .25rem}.ov-logs-body{grid-column:1;grid-row:1}.ov-logs-at{float:right;padding:.16rem 0 0 .6rem}.ov-logs-remove-link{grid-column:2;grid-row:1}}`;

/** Stored timestamps arrive as 'YYYY-MM-DD HH:MM:SS' or ISO; one ISO form for <time datetime>. */
function isoOf(ts) {
    const s = String(ts || '');
    if (!s) return '';
    const t = s.includes('T') ? s : s.replace(' ', 'T');
    return /Z$|[+-]\d{2}:?\d{2}$/.test(t) ? t : `${t}Z`;
}
function fmt(iso, tz, options, locale = 'en-US') {
    try { return new Intl.DateTimeFormat(locale, { timeZone: tz || 'UTC', ...options }).format(new Date(iso)); } catch { return ''; }
}
const clockOf = (ts, tz = null) => fmt(isoOf(ts), tz, { hour: '2-digit', minute: '2-digit', hour12: false }, 'en-GB') || '··:··';
const LONG_DAY = { weekday: 'long', month: 'long', day: 'numeric' };
const dayWords = (ts, tz = null) => fmt(isoOf(ts), tz, LONG_DAY);
/** A page's day (YYYY-MM-DD) in words, and short for a chip. */
const dayTitle = (day) => fmt(`${day}T12:00:00Z`, null, { ...LONG_DAY, year: 'numeric' });
const dayChip = (day) => fmt(`${day}T12:00:00Z`, null, { month: 'short', day: 'numeric' });
const whenWords = (ts, tz = null) => fmt(isoOf(ts), tz, { month: 'long', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const tzQuery = (tz) => (tz ? `?tz=${encodeURIComponent(tz)}` : '');
const icon = (name) => glyphs.svg(name, { size: 16 });

/** Where a line came from: the platform's logo, or RS for RobotStreamer. */
function platformMark(slug) {
    const s = String(slug || '').toLowerCase();
    if (!s) return '';
    const b = brands.get(s), name = platformName(s);
    return `<span class="ov-logs-plat"${b ? ` style="--pc:${b.hex}"` : ''} title="${esc(name)}">${b ? brands.svg(s, { size: 12, title: name }) : esc(s === 'rs' ? 'RS' : name.slice(0, 2))}</span>`;
}

function authorHref(a, tz = null) {
    if (a.kind === 'relay') return `/logs/u/${encodeURIComponent(a.name || '')}?platform=${encodeURIComponent(a.platform || '')}${tz ? `&tz=${encodeURIComponent(tz)}` : ''}`;
    // An account links by its stable subject only: old messages of a renamed account still land on the same page. Rows without
    // a subject have no durable identity (a name link could open the wrong person's history), so the name stays plain.
    if (a.kind === 'account' && a.subjectId) return `/logs/u/${encodeURIComponent(a.subjectId)}${tzQuery(tz)}`;
    return null;
}
function authorHtml(m, tz = null) {
    const a = m.author || {}, href = authorHref(a, tz), name = esc(a.name || 'guest');
    return `${a.kind === 'relay' ? `${platformMark(a.platform)} ` : ''}${href ? `<a href="${esc(href)}">${name}</a>` : name}`;
}

/** Query highlight spans on the raw text (so a phrase can span a link boundary). */
function highlightSpans(text, q) {
    const src = String(text == null ? '' : text);
    const needle = q ? String(q).trim() : '';
    if (!needle) return [];
    const lower = src.toLowerCase(), want = needle.toLowerCase();
    const spans = [];
    let i = 0;
    for (;;) {
        const at = lower.indexOf(want, i);
        if (at < 0) break;
        spans.push([at, at + needle.length]);
        i = at + needle.length;
    }
    return spans;
}
/** Escape a source range and wrap the intersections with highlight spans in <mark>. */
function markedRange(src, start, end, spans) {
    let out = '', pos = start;
    for (const [a, b] of spans || []) {
        const s = Math.max(a, start), e = Math.min(b, end);
        if (e <= s || e <= pos) continue;
        const from = Math.max(s, pos);
        if (from > pos) out += esc(src.slice(pos, from));
        out += `<mark>${esc(src.slice(from, e))}</mark>`;
        pos = e;
    }
    if (pos < end) out += esc(src.slice(pos, end));
    return out;
}
/** Escape text, then mark the query's matches (plain-text fallback, no term links). */
function markedText(text, q) {
    const src = String(text == null ? '' : text);
    const spans = highlightSpans(src, q);
    if (!spans.length) return esc(src);
    return markedRange(src, 0, src.length, spans);
}
function linkedTextHtml(text, { q = '', matcher = null, self = null, mentions = null } = {}) {
    const src = String(text == null ? '' : text);
    let parts;
    if (!matcher || !matcher.size) parts = [{ start: 0, end: src.length, text: src }];
    else {
        try { parts = linkProse(src, { matcher, self }); }
        catch { parts = [{ start: 0, end: src.length, text: src }]; }
    }
    const spans = highlightSpans(src, q);
    let html = '';
    for (const part of parts) {
        const inner = markedRange(src, part.start, part.end, spans);
        if (part.term && part.term.url) {
            html += `<a class="ov-term" href="${esc(part.term.url)}" data-ov-term="${esc(part.term.id)}" data-ov-tip="${esc(part.term.label)}"${part.term.summary ? ` data-ov-tip-sub="${esc(part.term.summary)}"` : ''}>${inner}</a>`;
            if (mentions && !mentions.has(part.term.id)) mentions.set(part.term.id, part.term);
        } else html += inner;
    }
    return html;
}

/** Where a line was said: { key, name, href, platform }. A channel on an outside platform links to its day. */
function placeOf(m, tz = null) {
    const rc = m.relayChannel;
    if (rc && rc.platform) {
        const name = rc.name || (rc.id ? `channel ${rc.id}` : platformName(rc.platform));
        const day = isoOf(m.timestamp).slice(0, 10);
        return { key: `${rc.platform}|${rc.id || ''}|${rc.name || ''}`, name, platform: rc.platform,
            href: rc.id ? `/logs/relay/${encodeURIComponent(rc.platform)}/${encodeURIComponent(rc.id)}/${encodeURIComponent(day)}${tzQuery(tz)}` : null };
    }
    if (m.scope === 'global') return { key: 'global', name: 'Global chat', href: `/logs/global/${isoOf(m.timestamp).slice(0, 10)}${tzQuery(tz)}`, platform: null };
    return { key: `${m.source}|${m.roomId || ''}`, name: m.source === 'room' ? 'A public room' : 'A stream chat', href: null, platform: null };
}
const placeHtml = (p) => `${p.platform ? platformMark(p.platform) : icon(p.key === 'global' ? 'globe' : 'hash')} ${p.href ? `<a href="${esc(p.href)}">${esc(p.name)}</a>` : esc(p.name)}${p.platform ? ` on ${esc(platformName(p.platform))}` : ''}`;

function line(m, { q = '', target = false, tz = null, matcher = null, self = null, mentions = null, mentionsOnlyTarget = false } = {}) {
    const href = `/logs/m/${esc(m.ref)}${tzQuery(tz)}`;
    const at = `<a class="ov-logs-at" href="${href}" title="Open this line"><time datetime="${esc(isoOf(m.timestamp))}">${esc(clockOf(m.timestamp, tz))}</time></a>`;
    return `<li class="ov-logs-line${target ? ' ov-logs-target" id="target"' : `" id="${esc(m.ref)}"`}>${at}`
        + `<div class="ov-logs-body"><span class="ov-logs-author">${authorHtml(m, tz)}</span> <span class="ov-logs-text">${linkedTextHtml(m.text, { q, matcher, self, mentions: mentionsOnlyTarget && !target ? null : mentions })}</span></div>`
        + `<a class="ov-logs-remove-link" href="${href}#request-removal" title="Request removal">${icon('flag')}<span class="ov-logs-vh">Request removal</span></a></li>`;
}

/**
 * The lines, with a heading where the day changes and where the channel does. `place`: the key of the place the page is
 * already about, so its own name is not repeated; `target`: the ref to mark.
 */
function messageList(rows, { q = '', tz = null, place = null, target = null, matcher = null, self = null, mentions = null, mentionsOnlyTarget = false } = {}) {
    let day = null, at = place, out = '';
    for (const m of rows) {
        const d = dayWords(m.timestamp, tz), p = placeOf(m, tz);
        if (d !== day) { out += `<li class="ov-logs-day">${esc(d)}</li>`; day = d; }
        if (p.key !== at) { out += `<li class="ov-logs-in">${placeHtml(p)}</li>`; at = p.key; }
        out += line(m, { q, tz, target: target === m.ref, matcher, self, mentions, mentionsOnlyTarget });
    }
    return `<ul class="ov-logs-list">${out}</ul>`;
}

/** The platforms as chips to press (radio inputs, so the form works without JavaScript). */
function platformPick(chosen = null) {
    const one = (value, label) => `<label><input type="radio" name="platform" value="${value}"${(chosen || '') === value ? ' checked' : ''}>${esc(label)}</label>`;
    return `<fieldset class="ov-logs-pick wide"><legend>Where</legend>${one('', 'Everywhere')}${['rs', 'twitch', 'kick', 'youtube'].map((p) => one(p, PLATFORM_NAMES[p])).join('')}</fieldset>`;
}

const zoneNote = (tz) => `<span data-zone>Times are ${esc(tz || 'UTC')}.</span>`;

const SCRIPT = `<script>(function(){var r=document.querySelector('.ov-logs');if(!r||!window.Intl)return;
var z=r.getAttribute('data-tz')||undefined;
function f(o,d){return new Intl.DateTimeFormat(undefined,Object.assign({timeZone:z},o)).format(d)}
try{
[].forEach.call(r.querySelectorAll('.ov-logs-list'),function(l){var day='';
[].forEach.call(l.querySelectorAll('.ov-logs-day'),function(e){e.remove()});
[].forEach.call(l.querySelectorAll('.ov-logs-line'),function(li){var t=li.querySelector('time'),d=new Date(t.getAttribute('datetime'));if(isNaN(d))return;
t.textContent=f({hour:'numeric',minute:'2-digit'},d);t.title=f({dateStyle:'full',timeStyle:'long'},d);
var w=f({weekday:'long',month:'long',day:'numeric'},d);if(w!==day){day=w;var h=document.createElement('li');h.className='ov-logs-day';h.textContent=w;var p=li.previousElementSibling;l.insertBefore(h,p&&p.classList.contains('ov-logs-in')?p:li)}})});
[].forEach.call(r.querySelectorAll('time[data-when]'),function(t){t.textContent=f({month:'long',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'},new Date(t.getAttribute('datetime')))});
var n=r.querySelector('[data-zone]');if(n){var p=new Intl.DateTimeFormat('en-US',{timeZone:z,timeZoneName:'longGeneric'}).formatToParts(new Date()).filter(function(x){return x.type==='timeZoneName'})[0];if(p)n.textContent='Times are '+p.value+'.'}
}catch(e){}
var d=document.getElementById('request-removal');function o(){if(d&&location.hash==='#request-removal'){d.open=true;d.scrollIntoView({block:'center'})}}o();addEventListener('hashchange',o);
var c=r.querySelector('[data-copy]');if(c&&navigator.clipboard){c.hidden=false;c.addEventListener('click',function(){var s=c.querySelector('span');navigator.clipboard.writeText(c.getAttribute('data-copy')).then(function(){s.textContent='Copied'},function(){s.textContent='Could not copy'});setTimeout(function(){s.textContent='Copy link'},1800)})}
})()</script>`;

module.exports = {
    CSS, SCRIPT, PLATFORM_NAMES, platformName, isoOf, clockOf, dayTitle, dayChip, whenWords, tzQuery, icon,
    platformMark, authorHref, placeOf, placeHtml, messageList, platformPick, zoneNote,
};
