'use strict';
/**
 * The AI day timeline strip in Global's header (plan-chat-overhaul §3):
 * dayStrip() renders today's global timeline events server-side; pages.js
 * feeds it one scoped read (since UTC midnight) into BOTH Global render
 * paths (app shell + public page). Pure renderer checks here; the wiring is
 * asserted against the shipped pages.js source.
 */
process.env.TZ = 'America/Los_Angeles'; // a non-UTC server: stored DB text has no zone and must still read as UTC
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { dayStrip, dayGroups } = require('../server/web/insight-block');

const NOW = new Date('2026-12-19T15:04:00Z');
const ev = (ts, label, detail) => ({ ts, label, detail: detail || '', kind: 'moment' });

assert.equal(dayStrip([], NOW), '', 'no events: no strip');
assert.equal(dayStrip(null, NOW), '', 'null events: no strip');
assert.equal(dayStrip([ev('2026-12-18T23:59:00Z', 'Yesterday')], NOW), '', 'yesterday never renders');
assert.equal(dayStrip([ev('not-a-date', 'Broken')], NOW), '', 'unparseable ts never renders');
assert.equal(dayStrip([ev('2026-12-19T01:00:00Z', '')], NOW), '', 'label-less events never render');

const html = dayStrip([
    ev('2026-12-19T14:02:00Z', 'Deploy went out', 'v2 shipped'),
    ev('2026-12-19T09:15:00Z', 'Morning rush'),
    ev('2026-12-19T00:00:00Z', 'Midnight boundary'),
    ev(new Date('2026-12-19T11:00:00Z'), 'Date objects too'),
], NOW);
assert.match(html, /class="oc-global-dayline"/);
assert.ok(!html.includes('/logs/') && !html.includes('Full day'), 'no Full day link unless the caller says the viewer can open /logs');
const linked = dayStrip([ev('2026-12-19T09:15:00Z', 'Morning rush')], NOW, { fullDay: true });
assert.match(linked, /href="\/logs\/global\/2026-12-19"[\s\S]*Full day<\/span><\/a><\/nav>$/, 'Full day lands on the archive day page for the UTC day');
assert.ok(!dayStrip([ev('2026-12-19T09:15:00Z', 'Morning rush')], NOW, { fullDay: false }).includes('Full day'), 'fullDay false: no link');
assert.equal(dayStrip([], NOW, { fullDay: true }), '', 'a quiet day renders nothing, link or not');
const two = [ev('2026-12-19T09:15:00Z', 'Morning rush'), ev('2026-12-19T11:30:00Z', 'Second <moment>')];
const plain = (dayStrip(two, NOW).match(/<noscript>(.*?)<\/noscript>/) || [])[1] || '';
assert.ok(/^<details[^>]*><summary>/.test(plain) && plain.includes('Morning rush') && plain.includes('Second &lt;moment&gt;'), 'without JavaScript every moment can be opened and read');
assert.ok(!dayStrip(two, NOW, { fullDay: true }).includes('<noscript>'), 'with a Full day link that page has them all');
assert.ok(html.indexOf('09:15') < html.indexOf('14:02'), 'chronological order (input was newest-first)');
assert.match(html, /<time datetime="2026-12-19T09:15:00\.000Z">09:15<\/time>/);
assert.match(html, /Midnight boundary/, 'the UTC-midnight instant itself belongs to today');
assert.match(html, /v2 shipped/, 'detail rides along muted');
assert.match(html, /Date objects too/, 'Date-typed ts from the driver renders');

// The database returns 'YYYY-MM-DD HH:MM:SS' in UTC (no Z); even on a US Pacific server 18:30 must stay 18:30 and
// remain on today's strip instead of shifting to the next day and being dropped by the UTC day filter.
const stored = dayStrip([ev('2026-12-19 18:30:00', 'Stored row')], NOW);
assert.match(stored, /<time datetime="2026-12-19T18:30:00\.000Z">18:30<\/time>/);
assert.match(stored, /Stored row/, 'stored DB-format rows stay on the strip');

const evil = dayStrip([ev('2026-12-19T10:00:00Z', '<script>alert(1)</script>', '<img src=x>')], NOW);
assert.ok(!evil.includes('<script>'), 'labels are escaped');
assert.ok(!evil.includes('<img'), 'details are escaped');
assert.match(evil, /&lt;script&gt;/);

const manyTimes = Array.from({ length: 30 }, (_, i) => {
    const mins = i * 30;
    return `2026-12-19T${String(Math.floor(mins / 60)).padStart(2, '0')}:${String(mins % 60).padStart(2, '0')}:00Z`;
});
const many = dayStrip(manyTimes.map((ts, i) => ev(ts, `e${i}`)), NOW);
assert.equal((many.match(/data-oc-quiet-entry/g) || []).length, 24, 'the strip caps at 24 moments');
assert.ok(many.includes('>e29<') && many.includes('>e6<'), 'the cap keeps the latest 24 moments');
assert.ok(!many.includes('>e0<') && !many.includes('>e5<'), 'the oldest moments are dropped on a busy day');
assert.ok(many.indexOf('>e6<') < many.indexOf('>e29<'), 'the newest 24 still render in chronological order');

// DB order regression: getChatTimelineEvents returns newest first (ORDER BY ts DESC, id DESC) and
// pages.js limits it to the latest 60. The strip must keep the newest 24 of those rows (not the oldest
// 24) and still render them oldest -> newest.
const dbOrdered = Array.from({ length: 60 }, (_, k) => {
    const i = 59 - k; // newest first, like the DB query
    const mins = i * 15;
    const hh = String(Math.floor(mins / 60)).padStart(2, '0');
    const mm = String(mins % 60).padStart(2, '0');
    return { id: 1000 + i, ts: `2026-12-19T${hh}:${mm}:00Z`, label: `m${i}`, detail: '' };
});
const busy = dayStrip(dbOrdered, NOW);
assert.equal((busy.match(/data-oc-quiet-entry/g) || []).length, 24, 'a busy day still caps at 24 rows from the latest 60');
assert.ok(busy.includes('>14:45<') && busy.includes('>09:00<') && busy.includes('>m59<') && busy.includes('>m36<'), 'the newest 24 moments are kept');
assert.ok(!busy.includes('>00:00<') && !busy.includes('>05:45<') && !busy.includes('m0<') && !busy.includes('m23<'), 'the oldest 24 of the latest 60 are not shown');
assert.ok(busy.indexOf('>09:00<') < busy.indexOf('>14:45<'), 'the kept newest 24 render chronologically');

const long = dayStrip([ev('2026-12-19T10:00:00Z', 'L', 'x'.repeat(200))], NOW);
assert.ok(long.includes('x'.repeat(90)) && !long.includes('x'.repeat(91)), 'detail truncates at 90 chars');

// Same visible spelling does not imply the same person; same stable person may
// change spelling. Duplicate rows/recording links don't add another broadcast.
const saved = (id, minute, identity, person, href = 'https://openvibe.video/v/' + id, kind = 'save') =>
    ({ id, message_id: id, ts: '2026-12-19T12:' + minute + ':00Z', identity, person, href, kind, label: 'Recording ' + id, detail: 'saved a broadcast' });
const grouped = dayGroups([
    saved(1, '01', 'user:1', 'maticus'), saved(2, '10', 'user:1', 'Maticus'), saved(3, '20', 'user:1', 'Maticus'),
    saved(4, '30', 'user:1', 'Maticus'), saved(5, '53', 'user:1', 'Maticus'),
    saved(6, '54', 'user:2', 'Maticus'), saved(7, '12', null, 'Maticus'), saved(8, '15', null, 'Maticus'),
    saved(9, '55', 'user:1', 'Maticus', 'https://openvibe.video/c/9', 'clip'),
    saved(2, '10', 'user:1', 'Maticus'), saved(10, '40', 'user:1', 'Maticus', 'https://openvibe.video/v/4'),
    { ...saved(11, '56', 'user:1', 'Maticus'), ts: '2026-12-18T12:56:00Z' },
], NOW);
assert.equal(grouped.length, 5, 'same actor/kind folds only known identities, and yesterday stays out');
assert.deepEqual(grouped.map(r => r.id), [7, 8, 5, 6, 9], 'groups land at their latest moment, in chronological order');
assert.equal(grouped[2].count, 5);
assert.equal(grouped[2].href, 'https://openvibe.video/v/5', 'latest verified link is retained');
const summary = dayStrip([saved(5, '53','user:1','Maticus'), saved(1, '01','user:1','maticus'),saved(2,'10','user:1','Maticus')], NOW);
assert.match(summary, /Maticus saved 3 broadcasts, last /);
assert.ok(!summary.includes('user:1'), 'identity keys never appear in the page');
const mood = { state: 'ready', overview: { text: 'A quiet afternoon' } };
assert.match(dayStrip([], NOW, { insight: mood }), /Mood[\s\S]*A quiet afternoon/);
assert.equal(dayStrip([], NOW, { insight: { state: 'off' } }), '');
const fallback = dayStrip([saved(1, '01', 'user:1', 'Maticus')], NOW, { insight: mood });
assert.match(fallback, /data-timeline-day="2026-12-19"/);
assert.equal((fallback.match(/data-oc-quiet-entry hidden/g) || []).length, 1);

// Wiring: only the internal scoped read gets grouping keys; both Global paths
// have one quiet line, their title owns the filters, and archive access controls the link.
const pages = fs.readFileSync(path.join(__dirname, '../server/web/pages.js'), 'utf8');
assert.match(pages, /dayEvents\(\{ since: dayStartMs, before: dayStartMs \+ 86400000, limit: 60 \}\)/);
assert.match(pages, /dayNow, \{ fullDay, insight \}\)/);
assert.equal((pages.match(/\$\{dayLineHtml\}/g) || []).length, 2);
assert.match(pages, /globalToolbar\(\{ me, insight, navOpen: globalNavOpen, filters \}\)\}\$\{dayLineHtml\}/);
assert.match(pages, /\$\{insightHtml\}\$\{filters\}<\/div>\$\{dayLineHtml\}/);
console.log('chat-global-dayline: all checks passed');
