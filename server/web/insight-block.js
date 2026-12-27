'use strict';
/**
 * A room's AI insight, plain markup behind a button in the room's head (plan 2026-11-10).
 * Server-rendered, so it reads and opens without JavaScript (<details>); the look is the designer's.
 * Kit classes only: the popover, muted text, the icon button. Used by the Global page (server/web/pages.js)
 * and by a server's channel page (server/web/server-pages.js).
 */
const { esc } = require('./layout');
const ui = require('./ui');
const { ICONS: IC } = require('./icons');

const globalOverviewId = 'oc-global-overview';

function insightBlock(insight, { spark = false } = {}) {
    const o = (insight && insight.overview) || {};
    const topics = (o.topics || []).slice(0, 8);
    const events = ((insight && insight.timeline) || []).slice(0, 6);
    const ready = insight && insight.state === 'ready' && !!o.text;
    const off = insight && insight.state === 'off';
    const when = o.updated_at ? ui.when(o.updated_at) : null;
    const meta = [o.people ? `${o.people} ${o.people === 1 ? 'person' : 'people'}` : '', o.messages ? `${o.messages} messages` : '', when && when.text ? `updated ${when.text}` : ''].filter(Boolean);
    return `<details class="oc-more oc-insight${spark ? ' oc-insight--spark' : ''}"><summary class="oc-icon-btn" aria-label="AI overview of this room" title="AI overview">${spark ? IC.spark : IC.pulse}</summary><div class="oc-pop oc-insight-pop"${spark ? ` id="${globalOverviewId}"` : ''} tabindex="-1">`
        + (ready ? `<p>${esc(o.text)}</p>` : `<p class="oc-muted">${off ? 'AI insight is off for this room.' : 'Quiet right now: there is nothing new to summarise.'}</p>`)
        + (topics.length ? `<ul class="oc-insight-topics">${topics.map((t) => `<li>${esc(t.label)} <span class="oc-muted">${Number(t.count) || 0}</span></li>`).join('')}</ul>` : '')
        + (events.length ? `<ol class="oc-insight-timeline">${events.map((e) => `<li><time>${esc(ui.when(e.at).text || '')}</time> <strong>${esc(e.title)}</strong>${e.text ? ` <span class="oc-muted">${esc(e.text)}</span>` : ''}</li>`).join('')}</ol>` : '')
        + (meta.length ? `<p class="oc-muted oc-insight-meta">${esc(meta.join(' · '))}</p>` : '')
        + '</div></details>';
}

/**
 * The overview as a line that scrolls under the room's head (12-12, the owner: "add the old scrolling text for the AI chat
 * analysis and timeline"): what the room is about, its topics and the timeline's moments, one after another; a tap opens
 * the whole overview. Nothing when there is no overview. It holds still where motion is off (chat.css).
 */
function insightTicker(insight, { includeQuietTimeline = false, hiddenUntilReady = false } = {}) {
    const o = (insight && insight.overview) || {};
    const ready = insight && insight.state === 'ready' && o.text;
    const timeline = (insight && insight.timeline) || [];
    if (!ready && !(includeQuietTimeline && insight?.state === 'quiet' && timeline.length)) return '';
    const label = ready ? String(o.text) : 'Recent moments in Global';
    const parts = [label];
    const topics = (o.topics || []).slice(0, 6).map((t) => String(t.label || '')).filter(Boolean);
    if (topics.length) parts.push(`Topics: ${topics.join(', ')}`);
    for (const e of timeline.slice(0, 6)) {
        const w = ui.when(e.at).text || '';
        parts.push(`${w ? `${w}: ` : ''}${String(e.title || '')}`);
    }
    const line = parts.join('   ·   ');
    const dur = Math.max(18, Math.min(120, Math.round(line.length / 7)));
    // Global's banner: hidden until chat.js binds it, then it opens the overview & timeline dialog (global-timeline.js)
    // or, where that cannot open, the inline overview it names here.
    const disclosure = hiddenUntilReady ? ` hidden aria-controls="${globalOverviewId}" aria-expanded="false"` : '';
    return `<button type="button" class="oc-ticker${hiddenUntilReady ? ' oc-ticker--global' : ''}" data-oc-ticker${disclosure} aria-label="AI overview: ${esc(label.slice(0, 200))}" style="--oc-tick-dur:${dur}s">${IC.pulse}<span class="oc-ticker-win"><span class="oc-ticker-run">${esc(line)}</span></span></button>`;
}

function globalTimeline() {
    return `<dialog class="oc-timeline-dialog" id="oc-global-timeline" aria-labelledby="oc-timeline-title">
<section>
  <header class="oc-timeline-head">
    <div class="oc-timeline-swipe" data-timeline-swipe aria-hidden="true"></div>
    <div class="oc-timeline-title"><h2 id="oc-timeline-title">Global overview &amp; timeline</h2>
      <button class="oc-icon-btn" type="button" data-timeline-close aria-label="Close timeline">×</button>
    </div>
    <form class="oc-timeline-form" role="search" aria-label="Global timeline">
      <input type="search" name="q" aria-label="Search timeline" placeholder="Search timeline" maxlength="80">
      <details><summary>Filters and sort</summary>
        <div class="oc-timeline-fields">
          <label>Person <input type="text" name="person" maxlength="80" placeholder="Name"></label>
          <label>Kind <select name="kind"><option value="">All kinds</option><option value="clip">Clips</option>
            <option value="save">Saved broadcasts</option><option value="room">Rooms</option><option value="ai">AI</option></select></label>
          <label>Sort <select name="sort"><option value="newest">Newest</option><option value="oldest">Oldest</option><option value="popular">Most talked about</option></select></label>
          <label>Period <select name="period"><option value="">All time</option><option value="today">Today</option>
            <option value="yesterday">Yesterday</option><option value="week">Past week</option><option value="month">Past month</option></select></label>
        </div>
      </details>
    </form>
  </header>
  <div class="oc-timeline-scroll">
    <p data-timeline-overview hidden></p>
    <ul class="oc-timeline-topics" aria-label="Topics" data-timeline-topics hidden></ul>
    <p class="oc-muted" role="status"></p>
    <ol class="oc-timeline-list" aria-label="Moments"></ol>
    <button class="oc-button oc-button--quiet oc-timeline-more" type="button" data-timeline-more hidden>Load more moments</button>
  </div>
</section>
</dialog>`;
}

/** The AI day timeline (plan-chat-overhaul §3): today's global timeline events
 *  (chat_timeline_events rows) as one chronological strip under Global's head —
 *  the "what happened today" row Live's /chat used to carry. Server-rendered
 *  from the stored events (no extra AI call); empty when the day is quiet.
 *  Rows outside the UTC day or with an unparseable ts never render. */
/** Parse a stored timestamp as UTC even when the server's local timezone is not UTC (DB text has no zone). */
function utcDate(ts) {
    if (ts instanceof Date) return new Date(ts.getTime());
    if (typeof ts === 'number') return new Date(ts);
    if (typeof ts !== 'string') return new Date(NaN);
    const s = ts.trim();
    if (!s) return new Date(NaN);
    if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) return new Date(s.replace(' ', 'T'));
    return new Date(`${s.includes('T') ? s : s.replace(' ', 'T')}Z`);
}

/** fullDay: the viewer can open /logs (server/archive/access.js canOpenArchive). Off by default, so a caller that does not
 *  ask never offers a Full day link that answers 404 (archive off, or staff-only and this viewer is not let in). */
function dayStrip(events, now = new Date(), { fullDay = false } = {}) {
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const day = new Date(dayStart).toISOString().slice(0, 10);
    // The DB read returns newest first (ORDER BY ts DESC, id DESC), limited to the latest 60 rows.
    // Take the newest 24 rows first, then put only those in chronological order for the strip; sorting
    // ascending before the slice would keep the oldest 24 and drop the newest moments of a busy day.
    const rows = (Array.isArray(events) ? events : [])
        .map((e) => {
            const at = utcDate(e && e.ts);
            const id = e && e.id != null && Number.isFinite(Number(e.id)) ? Number(e.id) : 0;
            return { id, at, label: String((e && e.label) || ''), detail: String((e && e.detail) || '').slice(0, 90) };
        })
        .filter((r) => Number.isFinite(r.at.getTime()) && r.at.getTime() >= dayStart && r.at.getTime() < dayStart + 86400000 && r.label)
        .sort((a, b) => (b.at - a.at) || (b.id - a.id))
        .slice(0, 24)
        .sort((a, b) => (a.at - b.at) || (a.id - b.id));
    if (!rows.length) return '';
    const items = rows.map((r) => {
        const hhmm = r.at.toISOString().slice(11, 16);
        return '<li><time datetime="' + r.at.toISOString() + '">' + hhmm + '</time> <span>' + esc(r.label) + '</span>'
            + (r.detail ? ' <span class="oc-muted">' + esc(r.detail) + '</span>' : '') + '</li>';
    }).join('');
    return '<nav class="oc-global-dayline" aria-label="Today in Global chat: AI timeline">'
        + '<span class="oc-global-dayline-label">Today</span><ol>' + items + '</ol>'
        + (fullDay ? '<a href="/logs/global/' + day + '">Full day</a>' : '') + '</nav>';
}

module.exports = { insightBlock, insightTicker, dayStrip, globalTimeline };
