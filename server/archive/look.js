'use strict';
/**
 * How the public chat log pages look (server/archive/pages.js decides what is on them): the styles, one log line, the
 * list with its day and channel headings, and the small script that turns UTC clocks into the reader's own.
 *
 * Every page reads without JavaScript: the server prints UTC (or the ?tz= zone), the script only rewrites the times,
 * puts the day headings where the reader's midnight is, copies a link and opens the removal form.
 */
const { BAR } = require('./blackouts');
const brands = require('openvibe-shared/brands');
const glyphs = require('openvibe-shared/glyphs');
const { esc } = require('../web/layout');

const platforms = require('../chat/platforms');
const platformName = (slug) => platforms.nameOf(slug);
const paidLines = require('../../public/web/paid-lines');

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
.ov-logs-author .nc{color:color-mix(in oklab,var(--nc,currentColor) 50%,currentColor)}
.ov-logs-text{overflow-wrap:anywhere;white-space:pre-wrap}
.ov-logs-paid{background:color-mix(in srgb,var(--pc,var(--accent,currentColor)) 8%,transparent);box-shadow:inset 3px 0 0 var(--pc,var(--accent,currentColor))}
.ov-logs-paid-chip{display:inline-block;max-width:100%;padding:0 .45em;border-radius:.4em;font-weight:800;font-variant-numeric:tabular-nums;color:var(--on-accent,Canvas);background:var(--accent,CanvasText);overflow-wrap:anywhere}
.ov-logs-paid-note{font-size:.85em;color:var(--dim)}
.ov-logs-black{display:inline-block;height:1.05em;line-height:1.05em;border-radius:.2em;background:currentColor;opacity:.8;vertical-align:-.16em;user-select:none;overflow:hidden;white-space:nowrap}
.ov-logs-list.ov-logs-words .ov-logs-line{grid-template-columns:minmax(0,1fr) auto;align-items:center}.ov-logs-words form{margin:0}.ov-logs-words small{display:block;color:var(--dim)}
.ov-logs-remove-link{display:grid;place-items:center;width:1.75rem;height:1.75rem;margin-top:-.1rem;border-radius:.45rem;color:var(--dim);opacity:.5;font-size:.86rem}
.ov-logs-remove-link:hover,.ov-logs-remove-link:focus-visible{opacity:1;background:var(--soft);text-decoration:none}
.ov-logs-day,.ov-logs-in{display:flex;align-items:center;gap:.7rem;font-size:.82rem;color:var(--dim)}
.ov-logs-day{margin:1.1rem 0 .4rem;font-weight:650}
.ov-logs-day::after{content:"";flex:1;height:1px;background:var(--l)}
.ov-logs-list>.ov-logs-day:first-child{margin-top:.2rem}
.ov-logs-in{gap:.4rem;margin:.75rem 0 .15rem;padding-left:.4rem}
.ov-logs-day+.ov-logs-in{margin-top:.2rem}
.ov-logs .ov-logs-back{margin:0 0 .9rem}
.ov-logs-mood,.ov-logs-moments{margin:1.1rem 0}
.ov-logs :is(.ov-logs-mood h2,.ov-logs-moments h2,h2.ov-logs-every){margin:0 0 .4rem;font-size:.82rem;font-weight:650;color:var(--dim)}.ov-logs h2.ov-logs-every{margin-top:1.6rem}
.ov-logs-mood p{margin:0;line-height:1.55;overflow-wrap:anywhere}
.ov-logs-moments ul{list-style:none;margin:0;padding:0}
.ov-logs-moments li{display:grid;grid-template-columns:4.6rem 1fr;gap:.6rem;align-items:baseline;padding:.3rem 0}
.ov-logs-moments time{color:var(--dim);font-size:.82rem;text-align:end;font-variant-numeric:tabular-nums}.ov-logs-moments li>span{min-width:0;overflow-wrap:anywhere}.ov-logs-moments small{color:var(--dim);font-size:.86rem}
.ov-logs-moments a{display:inline-block;padding:.35rem 0;margin:-.35rem 0}
/* The room's line on a phone (12-31: a long name squeezed its badge to "R S" and broke "RobotStreame r"): the badge and the
   site keep their words, the name takes what is left on one line. Its span clips, so the link's tap area stays whole. */
.ov-logs-in>:not(a,span:not([class])),.ov-logs-in>small{flex:none;font-size:inherit;white-space:nowrap}
.ov-logs-in>a,.ov-logs-in>span:not([class]){min-width:0}
.ov-logs-in>a{display:flex}.ov-logs-by small{font-size:inherit}
.ov-logs-in>a>span,.ov-logs-in>span:not([class]){overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ov-logs-target{background:color-mix(in srgb,var(--accent,currentColor) 15%,transparent);box-shadow:inset 3px 0 var(--accent,currentColor)}
.ov-logs-quote{margin:0 0 1.4rem;padding:1.15rem 1.15rem 1rem;border:1px solid var(--l);border-radius:1rem;background:var(--soft)}
.ov-logs-quote blockquote{margin:0;padding:0;border:0;font-size:clamp(1.3rem,5.4vw,1.85rem);line-height:1.28;font-weight:650;letter-spacing:-.01em;overflow-wrap:anywhere;white-space:pre-wrap}
.ov-logs-quote blockquote.long{font-size:clamp(1.05rem,4.2vw,1.3rem);font-weight:550;line-height:1.42}
.ov-logs-by{display:flex;flex-wrap:wrap;align-items:center;gap:.4rem;margin:0 0 .6rem}
.ov-logs-by b{font-size:1.05rem}
.ov-logs-by span{color:var(--dim);font-size:.9rem}
.ov-logs-acts,.ov-logs-nav{display:flex;flex-wrap:wrap;gap:.5rem;margin:1rem 0 0}
.ov-logs-oops{max-width:34rem;margin:clamp(1.5rem,8vh,5rem) auto 2rem;text-align:center}
.ov-logs-oops .ov-logs-acts{justify-content:center}
.ov-logs-oops-lines{display:grid;gap:.6rem;width:min(16rem,70%);margin:0 auto 1.4rem}
.ov-logs-oops-lines i{display:block;height:2.1rem;border-radius:1.05rem;background:color-mix(in srgb,var(--text-primary,#eef) 9%,transparent)}
.ov-logs-oops-lines i:nth-child(1){width:72%}
.ov-logs-oops-lines i:nth-child(2){background:none;border:2px dashed color-mix(in srgb,var(--accent,#6ea8fe) 70%,transparent);height:calc(2.1rem - 4px)}
.ov-logs-oops-lines i:nth-child(3){width:58%}
html:not([data-ov-motion=off]) .ov-logs-oops-lines i:nth-child(2){animation:ov-logs-oops 2.6s ease-in-out infinite alternate}
@keyframes ov-logs-oops{from{opacity:.35;transform:translateX(0)}to{opacity:1;transform:translateX(calc(.5rem*var(--ov-move,1)))}}
.ov-logs .ov-logs-chip{display:inline-flex;align-items:center;gap:.45rem;min-height:2.75rem;padding:0 .95rem;border:1px solid var(--l);border-radius:999px;background:transparent;color:inherit;font:inherit;font-size:.92rem;cursor:pointer}
.ov-logs .ov-logs-chip:hover,.ov-logs .ov-logs-chip:focus-visible{background:var(--soft);text-decoration:none}
.ov-logs-nav{margin:1.4rem 0 0}
.ov-logs-daypick{display:flex;align-items:center;gap:.5rem;margin:.6rem 0 .9rem}
.ov-logs-daypick button.ov-logs-chip{flex:0 1 auto;min-width:0;font-weight:600}.ov-logs-daypick button span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ov-logs-daypick button:disabled{cursor:default}
.ov-logs .ov-logs-step{justify-content:center;flex:none;width:2.75rem;padding:0}
.ov-logs .ov-logs-step[aria-disabled]{opacity:.4;cursor:default}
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
.ov-logs-check{grid-column:1/-1;display:flex;align-items:center;gap:.55rem;min-height:2.75rem;font-size:.95rem;cursor:pointer}.ov-logs-check input{width:1.25rem;height:1.25rem;margin:0}
.ov-logs mark{background:color-mix(in srgb,#f5c542 42%,transparent);color:inherit;padding:0 .1em;border-radius:.2em}
.ov-logs .ov-term{color:inherit;text-decoration:underline dotted;text-underline-offset:2px}
.ov-logs-removal{margin-top:1.6rem;border-top:1px solid var(--l)}
.ov-logs-removal summary{display:flex;align-items:center;gap:.5rem;min-height:2.75rem;cursor:pointer;color:var(--dim);list-style:none}
.ov-logs-removal summary::-webkit-details-marker{display:none}
.ov-logs-note{margin:0 0 1rem;padding:.7rem .85rem;border:1px solid var(--l);border-radius:.7rem;background:var(--soft)}
.ov-logs-empty{padding:1.4rem 0;color:var(--dim)}
.ov-logs-from{margin:0 0 1.4rem}
.ov-logs-from dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,15rem),1fr));gap:.6rem 1.25rem;margin:0 0 .9rem}
.ov-logs-from dt{color:var(--dim);font-size:.86rem}.ov-logs-from dd{margin:0;overflow-wrap:anywhere}
.ov-logs-from p{margin:0 0 .5rem;line-height:1.5}
.ov-logs-vh{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
@media (max-width:480px){:not(.ov-logs-words)>.ov-logs-line{display:block;position:relative;padding:.22rem .25rem;line-height:1.45}
.ov-logs-line>.ov-logs-at{float:right;padding:.12rem 0 0 .6rem;font-size:.75rem}
.ov-logs-line>.ov-logs-remove-link{display:none;position:absolute;z-index:1;right:0;top:50%;width:2.75rem;height:2.75rem;margin:0;transform:translateY(-50%);border:1px solid var(--l);background:var(--bg-card,Canvas);opacity:1}
.ov-logs-line:focus-within>.ov-logs-remove-link,.ov-logs-line.ov-logs-open>.ov-logs-remove-link{display:grid}}`;

// The start page (/logs): on a phone the box, the chips and the newest lines first, the rooms under them; on a computer the
// rooms on the left and the lines on the right, the whole width.
const START_CSS = `.ov-logs.ov-logs-wide{max-width:none;padding:.5rem 0 3rem}
.ov-logs-start{display:grid;grid-template-columns:minmax(0,1fr);grid-template-areas:"top" "now" "places";column-gap:2.25rem}
.ov-logs-top{grid-area:top;min-width:0}.ov-logs-now{grid-area:now;min-width:0}.ov-logs-places{grid-area:places;min-width:0}
.ov-logs-start h1{font-size:1.45rem;margin:0}
.ov-logs-start .ov-logs-sub{margin:0 0 .35rem;font-size:.9rem}
.ov-logs a.ov-logs-quiet{color:var(--dim);text-decoration:underline;text-underline-offset:.18em;white-space:nowrap}
.ov-logs a.ov-logs-quiet,.ov-logs-start .ov-logs-in a{position:relative}
.ov-logs a.ov-logs-quiet::after,.ov-logs-start .ov-logs-in a::after{content:"";position:absolute;left:0;right:0;top:50%;height:2.75rem;transform:translateY(-50%)}
.ov-logs-one{display:flex;gap:.5rem;align-items:center;margin:0 0 .6rem}
.ov-logs-one>input,.ov-logs-one .ovsb{flex:1;min-width:0}
.ov-logs-one>input{min-height:2.75rem;box-sizing:border-box;padding:0 1rem;border:1px solid var(--l);border-radius:999px;background:var(--soft);color:inherit;font:inherit;font-size:1rem}
.ov-logs-one .ov-logs-chip{flex:none}
.ov-logs-where{display:flex;gap:.4rem;overflow-x:auto;scrollbar-width:none;margin:0 0 .5rem}
.ov-logs-where .ov-logs-chip{flex:none}
.ov-logs-where [aria-current]{border-color:var(--accent,currentColor);background:color-mix(in srgb,var(--accent,currentColor) 16%,transparent);font-weight:650}
.ov-logs-start .ov-logs-in{margin:.6rem 0 .1rem}.ov-logs-start .ov-logs-list>.ov-logs-day:first-child{margin-top:0;line-height:1.2}
.ov-logs-places h2{margin:1.6rem 0 .3rem}
.ov-logs-places .ov-logs-rooms a,.ov-logs-places .ov-logs-rooms p{display:flex;align-items:center;justify-content:flex-start;gap:.55rem;min-height:2.75rem;margin:0;padding:.3rem .4rem;border-bottom:1px solid var(--l);color:inherit}
.ov-logs-places .ov-logs-rooms b{flex:1;min-width:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.ov-logs-places .ov-logs-rooms b+span{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap}
.ov-logs-places .ov-logs-rooms small{color:var(--dim);font-size:.84rem;white-space:nowrap}
@media (min-width:64rem){.ov-logs-start{grid-template-columns:19rem minmax(0,1fr);grid-template-areas:"places top" "places now";align-items:start}
.ov-logs-places{position:sticky;top:4.5rem;max-height:calc(100vh - 5.5rem);overflow:auto}.ov-logs-places h2{margin-top:.5rem}}`;

// The start page's next lines come as the end comes near: the "Older lines" link's page is read in the reader's own zone and
// its lines are added under the ones there. Without script (or the API it needs) the link is an ordinary link.
const MORE_SCRIPT = `<script>(function(){var s=document.querySelector('.ov-logs-now');if(!s||!window.IntersectionObserver||!window.fetch||!window.DOMParser)return;
var busy=false,z='';try{z=Intl.DateTimeFormat().resolvedOptions().timeZone||''}catch(e){}
var io=new IntersectionObserver(function(es){var a=s.querySelector('[data-more]');if(busy||!a||!es.some(function(e){return e.isIntersecting}))return;busy=true;
var u=new URL(a.href,location.href);if(z&&!u.searchParams.has('tz'))u.searchParams.set('tz',z);
fetch(u.href,{credentials:'same-origin'}).then(function(r){return r.ok?r.text():Promise.reject(r.status)}).then(function(t){
var n=new DOMParser().parseFromString(t,'text/html').querySelector('.ov-logs-now'),l=s.querySelector('.ov-logs-list'),m=n&&n.querySelector('.ov-logs-list');if(!m||!l)return;
var days=l.querySelectorAll('.ov-logs-day'),last=days.length?days[days.length-1].textContent:'',f=m.firstElementChild;if(f&&f.classList.contains('ov-logs-day')&&f.textContent===last)f.remove();
while(m.firstChild)l.appendChild(m.firstChild);var b=n.querySelector('[data-more]');if(b)a.parentNode.replaceChild(document.importNode(b,true),a);else a.remove();busy=false;watch()}).catch(function(){busy=false})},{rootMargin:'900px 0px'});
function watch(){io.disconnect();var a=s.querySelector('[data-more]');if(a)io.observe(a)}watch()})()</script>`;

// The day picker's list, from GET /logs/days/<place>?around= (pages.js): Today, the latest day and the first day on top, then
// the asked day's months day by day (the days without public lines greyed out), then every other month from today's back to
// the first day's, one row each that opens the picker on that month. It runs in the browser (DAY_SCRIPT carries its source)
// and in the tests, so it is plain ES5 and reads nothing but its answer (and the month rows' glyph).
function daySections(j, glyph) {
    var fmt = {};
    function f(d, o) {
        var k = JSON.stringify(o);
        if (!fmt[k]) fmt[k] = new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: 'UTC' }, o));
        return fmt[k].format(new Date(d + 'T12:00:00Z'));
    }
    var LONG = { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }, DATE = { month: 'long', day: 'numeric', year: 'numeric' };
    var has = {}, listed = {}, s = [], m = null, d, id;
    j.days.forEach(function (x) { has[x] = 1; });
    if (j.first) has[j.first] = 1;
    if (j.last) has[j.last] = 1;
    function row(x, name, line) {
        return { id: x, name: name, line: line || (has[x] ? '' : 'No public lines'), svg: String(Number(x.slice(8))), keywords: [f(x, DATE), x], disabled: !has[x] };
    }
    var top = [row(j.today, 'Today', has[j.today] ? f(j.today, { weekday: 'long', month: 'long', day: 'numeric' }) : 'No lines yet today')];
    if (j.last && j.last !== j.today) top.push(row(j.last, 'Latest day', f(j.last, LONG)));
    if (j.first) top.push(row(j.first, 'First day', f(j.first, LONG)));
    s.push({ title: '', rows: top });
    if (!j.first) return s;
    var hi = j.to < j.today ? j.to : j.today, lo = j.from > j.first ? j.from : j.first;
    for (d = new Date(hi + 'T12:00:00Z'), id = hi; id >= lo; d.setUTCDate(d.getUTCDate() - 1), id = d.toISOString().slice(0, 10)) {
        if (!m || !listed[id.slice(0, 7)]) { listed[id.slice(0, 7)] = 1; m = { title: f(id, { month: 'long', year: 'numeric' }), rows: [] }; s.push(m); }
        m.rows.push(row(id, f(id, { weekday: 'long' })));
    }
    var other = [], ym, c = new Date(j.today.slice(0, 7) + '-01T12:00:00Z');
    for (ym = j.today.slice(0, 7); ym >= j.first.slice(0, 7); c.setUTCMonth(c.getUTCMonth() - 1), ym = c.toISOString().slice(0, 7)) {
        if (listed[ym]) continue;
        var words = [];
        for (d = new Date(c.getTime()); d.toISOString().slice(0, 7) === ym; d.setUTCDate(d.getUTCDate() + 1)) words.push(f(d.toISOString().slice(0, 10), DATE), d.toISOString().slice(0, 10));
        other.push({ id: 'month:' + ym, name: f(ym + '-01', { month: 'long', year: 'numeric' }), line: 'Pick a day in it', svg: glyph || f(ym + '-01', { month: 'narrow' }), keywords: words });
    }
    if (other.length) s.push({ title: 'Other months', rows: other });
    return s;
}

// The day control's button (pages.js dayPick) opens openvibe-shared's picker on the days around the page's day; a month row
// opens it again on that month. Picking a day opens its address.
const DAY_SCRIPT = `<script>(function(){var b=document.querySelector('[data-ov-days]');if(!b)return;var sections=${daySections},MONTH=${JSON.stringify(glyphs.svg('calendar', { size: 16 }))};
function show(around){OpenVibePicker.open({anchor:b,title:'Pick a day',searchLabel:'Find a day',value:b.getAttribute('data-day'),
load:function(){return fetch(b.getAttribute('data-ov-days')+'?around='+encodeURIComponent(around),{credentials:'same-origin'}).then(function(r){return r.ok?r.json():Promise.reject(r.status)}).then(function(j){return sections(j,MONTH)})},
loadError:'The days could not be loaded just now',onPick:function(r){var id=String(r.id);if(id.indexOf('month:')===0){setTimeout(function(){show(id.slice(6)+'-01')},0);return}
location.assign(b.getAttribute('data-base')+'/'+id+b.getAttribute('data-q'))}})}
function on(){if(!window.OpenVibePicker||!window.fetch)return;b.disabled=false;b.setAttribute('aria-haspopup','dialog');b.setAttribute('aria-expanded','false');
b.addEventListener('click',function(){b.setAttribute('aria-expanded','true');show(b.getAttribute('data-day'))})}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',on);else on()})()</script>`;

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
/** To the second, for "Where this line came from": 'December 20, 2026 at 10:20:05' in UTC or the ?tz= zone. */
const exactWords = (ts, tz = null) => fmt(isoOf(ts), tz, { month: 'long', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const tzQuery = (tz) => (tz ? `?tz=${encodeURIComponent(tz)}` : '');
const icon = (name) => glyphs.svg(name, { size: 16 });

/** Where a line came from: the platform's logo, or the first letters of its name. */
function platformMark(slug) {
    const p = platforms.get(slug);
    if (!p) return '';
    const b = brands.get(p.id), hex = b ? b.hex : p.colour;
    return `<span class="ov-logs-plat"${hex ? ` style="--pc:${hex}"` : ''} title="${esc(p.name)}">${b ? brands.svg(p.id, { size: 12, title: p.name }) : esc(p.mark)}</span>`;
}

// A person's page. /logs/u/<name>.md is the Markdown form of /logs/u/<name> (server/web/agent-pages.js), so a name that
// itself ends in ".md" (a YouTube handle may) keeps a slash after it: without it its own page answered another person's lines.
function personPath(name) {
    const seg = encodeURIComponent(String(name || ''));
    return `/logs/u/${seg}${seg.endsWith('.md') ? '/' : ''}`;
}
function authorHref(a, tz = null) {
    if (String(a.name || '').includes(BAR)) return null;   // the address would be the covered name
    if (a.kind === 'relay') return `${personPath(a.name)}?platform=${encodeURIComponent(a.platform || '')}${tz ? `&tz=${encodeURIComponent(tz)}` : ''}`;
    // An account links by its stable subject only: old messages of a renamed account still land on the same page. Rows without
    // a subject have no durable identity (a name link could open the wrong person's history), so the name stays plain.
    if (a.kind === 'account' && a.subjectId) return `${personPath(a.subjectId)}${tzQuery(tz)}`;
    return null;
}
// Keep the archive's JSON author projection and real names intact; only the anonymous placeholder is copy.
function authorLabel(a) {
    return (a && (a.kind === 'anon' && a.name === 'guest' ? 'anon' : a.name)) || 'anon';
}
// A line's name as the site's chat rows show it (public/web/chat.js): an account's display name in its own colour (--nc, half
// the theme's text colour), with the account name in the link's title; other names as they are.
function authorHtml(m, tz = null) {
    const a = m.author || {}, href = authorHref(a, tz), shown = m.shown, name = bars(esc(shown ? shown.name : authorLabel(a)));
    const handle = shown && shown.name !== a.name && !String(a.name || '').includes(BAR) ? ` title="@${esc(a.name)}"` : '';
    const look = shown ? ` class="nc"${shown.color ? ` style="--nc:${esc(shown.color)}"` : ''}` : '';
    return `${a.kind === 'relay' ? `${platformMark(a.platform)} ` : ''}${href ? `<a href="${esc(href)}"${look}${handle}>${name}</a>` : shown ? `<span${look}>${name}</span>` : name}`;
}

/** Covered words (server/archive/blackouts.js) as a bar, with a name for a screen reader. Takes escaped text. */
const bars = (safe) => safe.split(BAR).join(`<span class="ov-logs-black" role="img" aria-label="covered" title="Covered: private">${BAR}</span>`);

/** Escape text, then mark each word of the query where it stands (the search matches words, not the phrase: 12-31, the
 * Logs tool lights every word it found). The text is split before it is escaped, so a word never matches inside an
 * escape ("amp" lit "&amp;" in two). */
function markedText(text, q) {
    const raw = String(text || '');
    const words = [...new Set(String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
    if (!words.length) return esc(raw);
    const find = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
    let out = '', i = 0;
    for (const hit of raw.matchAll(find)) {
        out += `${esc(raw.slice(i, hit.index))}<mark>${esc(hit[0])}</mark>`;
        i = hit.index + hit[0].length;
    }
    return out + esc(raw.slice(i));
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
    // A stream's chat by its streamer (archive.js shape: m.channel); a covered name has no address.
    const ch = m.scope === 'channel' && m.channel;
    if (ch) {
        return { key: `channel|${ch.username.toLowerCase()}`, name: `${ch.shown || ch.name}'s stream chat`, platform: null,
            href: ch.name === ch.username ? `/logs/@${encodeURIComponent(ch.username)}/${isoOf(m.timestamp).slice(0, 10)}${tzQuery(tz)}` : null };
    }
    return { key: `${m.source}|${m.roomId || ''}`, name: m.source === 'room' ? 'A public room' : 'A stream chat', href: null, platform: null };
}
const placeHtml = (p) => `${p.platform ? platformMark(p.platform) : icon(p.key === 'global' ? 'globe' : 'hash')} ${p.href ? `<a href="${esc(p.href)}"><span>${esc(p.name)}</span></a>` : `<span>${esc(p.name)}</span>`}${p.platform ? ` <small>on ${esc(platformName(p.platform))}</small>` : ''}`;

// What a person typed keeps Chat's Markdown-style syntax as typed and is escaped into one ordinary span, so the term
// linker's HTML exclusions (code, links, headings, quotes) cannot see it. These parts are not the writer's prose: ```
// fences, `code`, a [label](address) (label and address both), and a whole heading line (# to ######, then a space) or
// quote line (>), the Markdown the shared linker skips as <h1>-<h6> and <blockquote>.
const NOT_PROSE = /```[\s\S]*?(?:```|(?![\s\S]))|`[^`\n]+`|!?\[[^\]\n]*\]\([^)\n]*\)|^[ \t]{0,3}(?:#{1,6}(?=[ \t]|$)|>)[^\n]*/gm;
/** A message's text as [{ text, prose }] pieces, in order; joined they are the text again. */
function proseParts(text) {
    const src = String(text || ''), out = [];
    let at = 0;
    for (const hit of src.matchAll(NOT_PROSE)) {
        if (!hit[0]) continue;
        if (hit.index > at) out.push({ text: src.slice(at, hit.index), prose: true });
        out.push({ text: hit[0], prose: false });
        at = hit.index + hit[0].length;
    }
    if (at < src.length || !out.length) out.push({ text: src.slice(at), prose: true });
    return out;
}
/**
 * Registry term links for the lines a page shows. `link(html)` is the page's bound linker (openvibe-shared/ov-terms-linker).
 * Only the prose pieces of each message go to it, each as its own paragraph of one document, so the page-wide rules (a
 * term's first mention only, one link per 60 words) still hold while names, places, times, code and link labels never
 * reach it. Returns { texts: Map(row -> html), mentions }; a row without an entry draws as before.
 */
function linkedTexts(rows, link) {
    const texts = new Map(), parts = rows.map((m) => proseParts(m.text));
    const pieces = [];
    for (const ps of parts) for (const p of ps) if (p.prose) pieces.push(bars(esc(p.text)));
    if (!pieces.length) return { texts, mentions: [] };
    const doc = pieces.map((p) => `<p>${p}</p>`).join('');
    const out = link(doc);
    if (!out || typeof out.html !== 'string' || out.html === doc || !out.html.startsWith('<p>') || !out.html.endsWith('</p>')) return { texts, mentions: [] };
    // Escaped text holds no "<p>"; the linker only adds anchors inside text, so the paragraphs come back one for one.
    const linked = out.html.slice(3, -4).split('</p><p>');
    if (linked.length !== pieces.length) return { texts, mentions: [] };
    let k = 0;
    rows.forEach((m, i) => texts.set(m, parts[i].map((p) => (p.prose ? linked[k++] : bars(esc(p.text)))).join('')));
    return { texts, mentions: out.mentions || [] };
}

// A paid line as the room draws it (public/web/paid-lines.js read; server/web/pages.js): the amount as one solid chip before
// the words, a calm ground with an edge in the platform's colour; a gift or a membership's months as a quiet note.
function paidOf(m) {
    const p = m.paid ? paidLines.read(m.paid) : null;
    if (!p) return { cls: '', attr: '', html: '' };
    const colour = p.chip && m.author && m.author.platform ? (platforms.get(m.author.platform) || {}).colour : '';
    return {
        cls: p.chip ? ' ov-logs-paid' : '',
        attr: p.chip && /^#[0-9a-f]{6}$/i.test(colour || '') ? ` style="--pc:${colour}"` : '',
        html: (p.chip ? `<span class="ov-logs-paid-chip" title="${esc(p.kind)}">${esc(p.chip)}</span> ` : '') + (p.note ? `<span class="ov-logs-paid-note">${esc(p.note)}</span> ` : ''),
    };
}

function line(m, { q = '', target = false, tz = null, text = null } = {}) {
    const href = `/logs/m/${esc(m.ref)}${tzQuery(tz)}`;
    const at = `<a class="ov-logs-at" href="${href}" title="Open this line"><time datetime="${esc(isoOf(m.timestamp))}">${esc(clockOf(m.timestamp, tz))}</time></a>`;
    const paid = paidOf(m);
    return `<li class="ov-logs-line${paid.cls}${target ? ' ov-logs-target" id="target"' : `" id="${esc(m.ref)}"`}${paid.attr}>${at}`
        + `<div class="ov-logs-body"><span class="ov-logs-author">${authorHtml(m, tz)}</span> ${paid.html}<span class="ov-logs-text">${text == null ? bars(markedText(m.text, q)) : text}</span></div>`
        + `<a class="ov-logs-remove-link" href="${href}#request-removal" title="Request removal">${icon('flag')}<span class="ov-logs-vh">Request removal</span></a></li>`;
}

/**
 * The lines, with a heading where the day changes and where the channel does. `place`: the key of the place the page is
 * already about, so its own name is not repeated; `target`: the ref to mark; `texts`: linkedTexts(...).texts.
 */
function messageList(rows, { q = '', tz = null, place = null, target = null, texts = null } = {}) {
    let day = null, at = place, out = '';
    for (const m of rows) {
        const d = dayWords(m.timestamp, tz), p = placeOf(m, tz);
        if (d !== day) { out += `<li class="ov-logs-day">${esc(d)}</li>`; day = d; }
        if (p.key !== at) { out += `<li class="ov-logs-in">${placeHtml(p)}</li>`; at = p.key; }
        out += line(m, { q, tz, target: target === m.ref, text: texts && texts.has(m) ? texts.get(m) : null });
    }
    return `<ul class="ov-logs-list">${out}</ul>`;
}

/** What a ?platform= names: 'openvibe' (no relayed line), a platform's id (a newer Live's too), or '' (everywhere). */
const whereOf = (v) => (platforms.fold(v) === 'openvibe' ? 'openvibe' : platforms.canon(v, { unknown: true }));
/** Where a line was said, as the chips offer it: everywhere, OpenVibe itself, and each platform the log has a line of
 *  (`seen`, server/chat/platforms.js seen()); the one chosen stays offered. */
const whereChoices = (seen = [], chosen = '') => {
    const pick = whereOf(chosen), ids = [...new Set([...seen, ...(pick && pick !== 'openvibe' ? [pick] : [])])];
    return [['', 'Everywhere'], ['openvibe', 'OpenVibe'], ...ids.map((p) => [p, platformName(p)])];
};
/** The platforms as chips to press (radio inputs, so the form works without JavaScript). */
function platformPick(chosen = null, seen = []) {
    const one = (value, label) => `<label><input type="radio" name="platform" value="${esc(value)}"${whereOf(chosen || '') === value ? ' checked' : ''}>${esc(label)}</label>`;
    return `<fieldset class="ov-logs-pick wide"><legend>Where</legend>${whereChoices(seen, chosen || '').map(([v, label]) => one(v, label)).join('')}</fieldset>`;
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
[].forEach.call(r.querySelectorAll('time[data-clock]'),function(t){t.textContent=f({hour:'numeric',minute:'2-digit'},new Date(t.getAttribute('datetime')))});
[].forEach.call(r.querySelectorAll('time[data-when]'),function(t){t.textContent=f({month:'long',day:'numeric',year:'numeric',hour:'numeric',minute:'2-digit'},new Date(t.getAttribute('datetime')))});
var n=r.querySelector('[data-zone]');if(n){var p=new Intl.DateTimeFormat('en-US',{timeZone:z,timeZoneName:'longGeneric'}).formatToParts(new Date()).filter(function(x){return x.type==='timeZoneName'})[0];if(p)n.textContent='Times are '+p.value+'.'}
}catch(e){}
var d=document.getElementById('request-removal');function o(){if(d&&location.hash==='#request-removal'){d.open=true;d.scrollIntoView({block:'center'})}}o();addEventListener('hashchange',o);
r.addEventListener('click',function(e){var t=e.target,li=t.closest&&t.closest('.ov-logs-line');if(!li||t.closest('a,button,input,label'))return;var o=r.querySelector('.ov-logs-open');if(o&&o!==li)o.classList.remove('ov-logs-open');li.classList.toggle('ov-logs-open')});
var c=r.querySelector('[data-copy]');if(c&&navigator.clipboard){c.hidden=false;c.addEventListener('click',function(){var s=c.querySelector('span');navigator.clipboard.writeText(c.getAttribute('data-copy')).then(function(){s.textContent='Copied'},function(){s.textContent='Could not copy'});setTimeout(function(){s.textContent='Copy link'},1800)})}
})()</script>`;

module.exports = {
    CSS, SCRIPT, platformName, isoOf, clockOf, dayTitle, dayChip, whenWords, exactWords, tzQuery, icon,
    platformMark, personPath, authorHref, authorLabel, placeOf, placeHtml, messageList, platformPick, zoneNote, bars, linkedTexts, whereOf, whereChoices, START_CSS, MORE_SCRIPT, DAY_SCRIPT, daySections,
};
