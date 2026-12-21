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
    const disclosure = hiddenUntilReady ? ` hidden aria-controls="${globalOverviewId}" aria-expanded="false"` : '';
    return `<button type="button" class="oc-ticker" data-oc-ticker${disclosure} aria-label="AI overview: ${esc(label.slice(0, 200))}" style="--oc-tick-dur:${dur}s">${IC.pulse}<span class="oc-ticker-win"><span class="oc-ticker-run">${esc(line)}</span></span></button>`;
}

module.exports = { insightBlock, insightTicker };
