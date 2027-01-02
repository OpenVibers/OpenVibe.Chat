'use strict';
/**
 * A room's AI insight, plain markup behind a button in the room's head (plan 2026-11-10).
 * Server-rendered, so it reads and opens without JavaScript (<details>); the look is the designer's.
 * Kit classes only: the popover, muted text, the icon button. Used by the Global page (server/web/pages.js)
 * and by a server's channel page (server/web/server-pages.js).
 */
const { esc } = require('./layout');
const { prose } = require('openvibe-shared/link-names');
const escProse = (text) => esc(prose(text));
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
        + (ready ? `<p>${escProse(o.text)}</p>` : `<p class="oc-muted">${off ? 'AI insight is off for this room.' : 'Quiet right now: there is nothing new to summarise.'}</p>`)
        + (topics.length ? `<ul class="oc-insight-topics">${topics.map((t) => `<li>${escProse(t.label)} <span class="oc-muted">${Number(t.count) || 0}</span></li>`).join('')}</ul>` : '')
        + (events.length ? `<ol class="oc-insight-timeline">${events.map((e) => `<li><time>${esc(ui.when(e.at).text || '')}</time> <strong>${escProse(e.title)}</strong>${e.text ? ` <span class="oc-muted">${escProse(e.text)}</span>` : ''}</li>`).join('')}</ol>` : '')
        + (meta.length ? `<p class="oc-muted oc-insight-meta">${esc(meta.join(' · '))}</p>` : '')
        + '</div></details>';
}

/**
 * The overview as a line that scrolls under the room's head (12-12, the owner: "add the old scrolling text for the AI chat
 * analysis and timeline"): what the room is about, its topics and the timeline's moments, one after another; a tap opens
 * the whole overview. Nothing when there is no overview. It holds still where motion is off (chat.css).
 */
function insightTicker(insight) {
    const o = (insight && insight.overview) || {};
    if (!(insight && insight.state === 'ready' && o.text)) return '';
    const text = prose(o.text);
    const parts = [text];
    const topics = (o.topics || []).slice(0, 6).map((t) => prose(t.label || '')).filter(Boolean);
    if (topics.length) parts.push(`Topics: ${topics.join(', ')}`);
    for (const e of ((insight && insight.timeline) || []).slice(0, 6)) {
        const w = ui.when(e.at).text || '';
        parts.push(`${w ? `${w}: ` : ''}${prose(e.title || '')}`);
    }
    const line = parts.join('   ·   ');
    const dur = Math.max(18, Math.min(120, Math.round(line.length / 7)));
    return `<button type="button" class="oc-ticker" data-oc-ticker aria-label="AI overview: ${esc(text.slice(0, 200))}" style="--oc-tick-dur:${dur}s">${IC.pulse}<span class="oc-ticker-win"><span class="oc-ticker-run">${esc(line)}</span></span></button>`;
}

function globalTimeline() {
    return `<dialog class="oc-timeline-dialog" id="oc-global-timeline" aria-labelledby="oc-timeline-title">
<section>
  <header class="oc-timeline-head">
    <div class="oc-timeline-swipe" data-timeline-swipe aria-hidden="true"></div>
    <div class="oc-timeline-title"><h2 id="oc-timeline-title">Global overview &amp; timeline</h2>
      <button class="oc-icon-btn" type="button" data-timeline-close aria-label="Close timeline">${IC.close}</button>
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
function dayGroups(events, now = new Date()) {
    const dayStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const rows = (Array.isArray(events) ? events : []).map(e => ({
        id: Number(e?.id) || 0, messageId: Number(e?.message_id) || 0, at: utcDate(e?.ts),
        label: String(e?.label || ''), detail: String(e?.detail || '').slice(0, 90),
        kind: e?.kind, person: e?.person, identity: e?.identity, href: e?.href,
    })).filter(r => Number.isFinite(r.at.getTime()) && r.at >= dayStart && r.at < dayStart + 86400000 && r.label)
        .sort((a, b) => (b.at - a.at) || (b.id - a.id));
    const seen = new Set(), groups = new Map(), moments = [];
    for (const row of rows) {
        // An identical source arriving twice is not another happening. Do not
        // group two people with the same spelling, or two unlike kinds.
        const source = row.messageId ? 'message:' + row.messageId : row.id ? 'event:' + row.id : null;
        if (source && seen.has(source)) continue;
        if (source) seen.add(source);
        const kind = row.kind === 'save' ? ['saved', 'broadcasts'] : row.kind === 'clip' ? ['shared', 'clips'] : null;
        const key = kind && row.identity && row.person ? JSON.stringify([row.identity, row.kind]) : null;
        if (!key) { moments.push(row); continue; }
        let group = groups.get(key);
        if (!group) {
            group = { ...row, count: 0, kindWords: kind, targets: new Set() };
            groups.set(key, group);
            moments.push(group);
        }
        // A second announcement of the same recording/clip is not a second
        // recording/clip. A source link is the fallback identity when needed.
        const target = row.href || source;
        if (target && group.targets.has(target)) continue;
        if (target) group.targets.add(target);
        group.count++;
    }
    return moments.slice(0, 24).sort((a, b) => (a.at - b.at) || (a.id - b.id));
}

function dayStrip(events, now = new Date(), { fullDay = false, insight = null } = {}) {
    const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString().slice(0, 10);
    const mood = insight?.state === 'ready' && insight.overview?.text ? String(insight.overview.text) : '';
    const rows = dayGroups(events, now);
    if (!rows.length && !mood) return '';
    const entry = (label, content, first) => '<span class="oc-global-quiet-entry" data-oc-quiet-entry' + (first ? '' : ' hidden') + '>'
        + '<span class="oc-global-dayline-label">' + label + '</span><span class="oc-global-quiet-text">' + content + '</span></span>';
    const today = row => {
        const time = '<time datetime="' + row.at.toISOString() + '">' + row.at.toISOString().slice(11, 16) + '</time>';
        return row.count > 1 ? esc(row.person + ' ' + row.kindWords[0] + ' ' + row.count + ' ' + row.kindWords[1] + ', last ') + time
            : time + ' <span>' + esc(row.label) + '</span>' + (row.detail ? ' <span class="oc-muted">' + esc(row.detail) + '</span>' : '');
    };
    const entries = (mood ? [entry('Mood', escProse(mood), true)] : []).concat(rows.map((row, i) => entry('Today', today(row), !mood && i === 0)));
    const opening = fullDay ? '<a class="oc-global-quiet-open" href="/logs/global/' + day + '">' :
        '<button type="button" class="oc-global-quiet-open" data-oc-ticker data-timeline-day="' + day + '">';
    const closing = fullDay ? '</a>' : '</button>';
    // Without JavaScript nothing turns the line over and the Timeline button opens nothing: the same moments as a list that
    // opens by itself. With a Full day link that page has them all.
    const all = !fullDay && entries.length > 1 ? '<noscript><details class="oc-global-dayline-all"><summary>Today on Global</summary><ul>'
        + rows.map(row => '<li>' + today(row) + '</li>').join('') + '</ul></details></noscript>' : '';
    return '<nav class="oc-global-dayline" aria-label="Global mood and Today" data-oc-quiet>' + opening
        + '<span class="oc-global-quiet-window">' + entries.join('') + '</span>'
        + '<span class="oc-global-quiet-more">' + (fullDay ? 'Full day' : 'Timeline') + '</span>' + closing + all + '</nav>';
}

module.exports = { insightBlock, insightTicker, dayStrip, dayGroups, globalTimeline };
