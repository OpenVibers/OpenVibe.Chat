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

function insightBlock(insight, { spark = false } = {}) {
    const o = (insight && insight.overview) || {};
    const topics = (o.topics || []).slice(0, 8);
    const events = ((insight && insight.timeline) || []).slice(0, 6);
    const ready = insight && insight.state === 'ready' && !!o.text;
    const off = insight && insight.state === 'off';
    const when = o.updated_at ? ui.when(o.updated_at) : null;
    const meta = [o.people ? `${o.people} ${o.people === 1 ? 'person' : 'people'}` : '', o.messages ? `${o.messages} messages` : '', when && when.text ? `updated ${when.text}` : ''].filter(Boolean);
    return `<details class="oc-more oc-insight"><summary class="oc-icon-btn" aria-label="AI overview of this room" title="AI overview">${spark ? IC.spark : IC.pulse}</summary><div class="oc-pop oc-insight-pop">`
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
function insightTicker(insight) {
    const o = (insight && insight.overview) || {};
    if (!(insight && insight.state === 'ready' && o.text)) return '';
    const parts = [String(o.text)];
    const topics = (o.topics || []).slice(0, 6).map((t) => String(t.label || '')).filter(Boolean);
    if (topics.length) parts.push(`Topics: ${topics.join(', ')}`);
    for (const e of ((insight && insight.timeline) || []).slice(0, 6)) {
        const w = ui.when(e.at).text || '';
        parts.push(`${w ? `${w}: ` : ''}${String(e.title || '')}`);
    }
    const line = parts.join('   ·   ');
    const dur = Math.max(18, Math.min(120, Math.round(line.length / 7)));
    return `<button type="button" class="oc-ticker" data-oc-ticker aria-label="AI overview: ${esc(o.text).slice(0, 200)}" style="--oc-tick-dur:${dur}s">${IC.pulse}<span class="oc-ticker-win"><span class="oc-ticker-run">${esc(line)}</span></span></button>`;
}

function globalTimeline(insight) {
    const overview = insight?.overview || {};
    const topics = (overview.topics || []).slice(0, 8);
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
    ${overview.text ? `<p>${esc(overview.text)}</p>` : ''}
    ${topics.length ? `<ul class="oc-timeline-topics" aria-label="Topics">${topics.map((topic) =>
        `<li><button type="button" aria-pressed="false" data-topic="${esc(topic.label)}">${esc(topic.label)}</button></li>`).join('')}</ul>` : ''}
    <p class="oc-muted" role="status"></p>
    <ol class="oc-timeline-list" aria-label="Moments"></ol>
    <button class="oc-button oc-button--quiet oc-timeline-more" type="button" data-timeline-more hidden>Load more moments</button>
  </div>
</section>
</dialog>`;
}

module.exports = { insightBlock, insightTicker, globalTimeline };
