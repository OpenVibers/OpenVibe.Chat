'use strict';
/**
 * OpenVibe's own emotes (plan 6.1, 12-09: "Chat has none global. A starter set drawn in OpenVibe's style").
 *
 * One family: a round face in the mark's blue-to-violet, an ink outline that holds on a dark or a light chat, and the
 * expression drawn big enough to read at 28 px. ovVibe is the mark itself (openvibe-shared/mark). They are listed first
 * in every chat's global emotes (/api/emotes/all, /api/emotes/global) and served as SVG from /api/emotes/ov/<code>.svg,
 * an address every site that routes /api/emotes to Chat already answers.
 */
const crypto = require('crypto');

const INK = '#151a3d';
const SKIN_A = '#6f8dff';  // the mark's ring blue, lifted
const SKIN_B = '#8b5cf6';  // the mark's violet
const HAND = '#b7c4ff';
const PINK = '#ff5c93';
const GOLD = '#ffcf3f';
const TEAR = '#8fdcff';

const line = (d, w = 3.4, c = INK) => `<path d="${d}" fill="none" stroke="${c}" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
const glint = (d, w = 2.2) => line(d, w + 2.6) + line(d, w, '#fff');
const blob = (d, fill, w = 2.6) => `<path d="${d}" fill="${fill}" stroke="${INK}" stroke-width="${w}" stroke-linejoin="round"/>`;

/** The face every emote shares: the round head, its gradient and a soft shine. */
function face(body, { id, a = SKIN_A, b = SKIN_B } = {}) {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">`
        + `<defs><linearGradient id="${id}" x1="0.15" y1="0.05" x2="0.85" y2="0.95"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs>`
        + `<circle cx="32" cy="33" r="27" fill="url(#${id})" stroke="${INK}" stroke-width="3.2"/>`
        + `<ellipse cx="21" cy="17.5" rx="8" ry="4.2" fill="#fff" opacity=".32" transform="rotate(-28 21 17.5)"/>`
        + body + '</svg>';
}

// Eyes: open (round, with a shine), happy (arcs up), closed (arcs down).
const eyes = (y = 30, dx = 9, ry = 4.8) => [-1, 1].map((s) => {
    const x = 32 + s * dx;
    return `<ellipse cx="${x}" cy="${y}" rx="3.7" ry="${ry}" fill="${INK}"/><circle cx="${x + 1.2}" cy="${y - 1.7}" r="1.35" fill="#fff"/>`;
}).join('');
const happyEyes = (y = 31) => line(`M18.5 ${y} q4.5 -6 9 0`) + line(`M36.5 ${y} q4.5 -6 9 0`);
const closedEyes = (y = 30) => line(`M18.5 ${y} q4.5 5 9 0`) + line(`M36.5 ${y} q4.5 5 9 0`);
const smile = (y = 40, w = 9) => line(`M${32 - w} ${y} q${w} ${w * 0.85} ${w * 2} 0`);
const blush = () => `<ellipse cx="17" cy="39" rx="4.2" ry="2.4" fill="${PINK}" opacity=".55"/><ellipse cx="47" cy="39" rx="4.2" ry="2.4" fill="${PINK}" opacity=".55"/>`;
// A five-point star, centred on (cx, cy), outer radius r.
const star = (cx, cy, r, fill = GOLD, w = 2) => {
    const pts = [];
    for (let i = 0; i < 10; i++) {
        const rr = i % 2 ? r * 0.45 : r;
        const a = -Math.PI / 2 + (i * Math.PI) / 5;
        pts.push(`${(cx + rr * Math.cos(a)).toFixed(1)},${(cy + rr * Math.sin(a)).toFixed(1)}`);
    }
    return `<polygon points="${pts.join(' ')}" fill="${fill}" stroke="${INK}" stroke-width="${w}" stroke-linejoin="round"/>`;
};
// A heart centred on (cx, cy), about s wide.
const heart = (cx, cy, s, fill = PINK, w = 2) => {
    const k = s / 12;
    const p = (x, y) => `${(cx + x * k).toFixed(1)} ${(cy + y * k).toFixed(1)}`;
    return blob(`M${p(0, 5)} C${p(-7, 0)} ${p(-6, -6.5)} ${p(-3, -6.5)} C${p(-1.2, -6.5)} ${p(0, -5)} ${p(0, -3.6)} C${p(0, -5)} ${p(1.2, -6.5)} ${p(3, -6.5)} C${p(6, -6.5)} ${p(7, 0)} ${p(0, 5)} Z`, fill, w);
};
const sparkle = (cx, cy, r, fill = '#fff') => `<path d="M${cx} ${cy - r} Q${cx + r * 0.22} ${cy - r * 0.22} ${cx + r} ${cy} Q${cx + r * 0.22} ${cy + r * 0.22} ${cx} ${cy + r} Q${cx - r * 0.22} ${cy + r * 0.22} ${cx - r} ${cy} Q${cx - r * 0.22} ${cy - r * 0.22} ${cx} ${cy - r} Z" fill="${fill}" stroke="${INK}" stroke-width="1.4" stroke-linejoin="round"/>`;
const tear = (x, y, s = 1) => blob(`M${x} ${y} q${-4.5 * s} ${7 * s} 0 ${10 * s} q${4.5 * s} ${-3 * s} 0 ${-10 * s} Z`, TEAR, 2);
// The letter G as one stroke, centred on (cx, cy), radius r.
const letterG = (cx, cy, r) => line(`M${(cx + r * 0.72).toFixed(1)} ${(cy - r * 0.7).toFixed(1)} A${r} ${r} 0 1 0 ${(cx + r).toFixed(1)} ${(cy + r * 0.15).toFixed(1)} H${(cx + r * 0.2).toFixed(1)}`, 2.6);

/** The set: code → { title, svg }. Codes are ov + a word, like every streaming network's own set. */
function drawSet(mark) {
    const set = [
        ['ovVibe', 'OpenVibe', mark ? mark.svg({ form: 'heavy', id: 'ovevibe', title: 'ovVibe' }) : face(eyes() + smile(), { id: 'ovevibe' })],
        ['ovHi', 'Hi', face(eyes() + smile(40, 8)
            + blob('M47 50 c-2 -6 1 -10 4 -9 l0 -9 c0 -2.6 3.4 -2.6 3.4 0 l0.3 7 l0.6 -9.5 c0.2 -2.6 3.6 -2.4 3.4 0.2 l-0.4 9.6 l1.8 -7.6 c0.6 -2.5 3.8 -1.6 3.2 0.9 l-2.4 10 c-1.4 6 -3.6 9.4 -7.6 9.4 c-2.6 0 -5 -0.6 -6.3 -1 Z', HAND, 2.2)
            + glint('M55 23 q3.5 -3 6.5 0', 2) + glint('M53 17 q5.5 -5 10 0', 2), { id: 'ovehi' })],
        ['ovLUL', 'Laughing', face(happyEyes(29)
            + blob('M18.5 38 h27 q0 15 -13.5 15 q-13.5 0 -13.5 -15 Z', INK, 2.4)
            + `<path d="M25 49.5 q7 -6 14 0 q-7 4.5 -14 0 Z" fill="${PINK}"/>`
            + tear(9.5, 27) + tear(54.5, 27), { id: 'ovelul' })],
        ['ovPog', 'Wow', face(
            line('M17 18.5 q6 -5 12 -1', 3) + line('M35 17.5 q6 -4 12 1', 3)
            + `<circle cx="23" cy="29" r="7" fill="#fff" stroke="${INK}" stroke-width="2.6"/><circle cx="41" cy="29" r="7" fill="#fff" stroke="${INK}" stroke-width="2.6"/>`
            + `<circle cx="23.6" cy="29.6" r="3.4" fill="${INK}"/><circle cx="41.6" cy="29.6" r="3.4" fill="${INK}"/>`
            + `<ellipse cx="32" cy="46" rx="5.6" ry="7" fill="${INK}"/>`, { id: 'ovepog' })],
        ['ovLove', 'Love', face(heart(22.5, 30, 13) + heart(41.5, 30, 13) + blush() + smile(41, 8), { id: 'ovelove' })],
        ['ovSad', 'Sad', face(
            line('M17 24 l10 -4', 3) + line('M47 24 l-10 -4', 3) + eyes(31, 9, 4.2)
            + line('M24 49 q8 -7 16 0') + tear(20.5, 36, 0.9), { id: 'ovesad', a: '#7f97e6', b: '#7a62d6' })],
        ['ovGG', 'Good game', face(happyEyes(26) + smile(33, 6)
            + `<rect x="13" y="40" width="38" height="17" rx="8.5" fill="${GOLD}" stroke="${INK}" stroke-width="2.6"/>`
            + letterG(24.5, 48.5, 4.6) + letterG(39.5, 48.5, 4.6), { id: 'ovegg' })],
        ['ovHype', 'Hype', face(star(22.5, 29, 8) + star(41.5, 29, 8)
            + blob('M20 39 h24 q0 13 -12 13 q-12 0 -12 -13 Z', INK, 2.4)
            + `<path d="M25 48.5 q7 -5 14 0 q-7 4 -14 0 Z" fill="${PINK}"/>`
            + sparkle(8.5, 13, 5.5, GOLD) + sparkle(56, 10, 4.5) + sparkle(58.5, 50, 4), { id: 'ovehype' })],
        ['ovThink', 'Thinking', face(
            line('M16 20 q6 -6 12 -2', 3) + line('M37 23 h10', 3)
            + `<ellipse cx="23" cy="29" rx="3.7" ry="4.8" fill="${INK}"/><circle cx="24.2" cy="27.3" r="1.35" fill="#fff"/>`
            + line('M38 30 h8', 3.4) + line('M25 43 q5 -2 11 1', 3.2)
            + blob('M33 62 c-1 -5 1 -9 5 -10 l1 -2 c1.2 -2.8 4.6 -6.6 6.2 -5.2 c1.4 1.2 -0.6 3.6 -1.8 5.6 l6.6 0.4 c3.4 0.2 3.6 4 0.4 4.4 c2.6 0.6 2.4 3.8 -0.4 4 c1.8 1 1 3.6 -1.4 3.6 Z', HAND, 2.2), { id: 'ovethink' })],
        ['ovFire', 'Fire', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">`
            + `<defs><linearGradient id="ovefire" x1="0.5" y1="0" x2="0.5" y2="1"><stop offset="0" stop-color="#ffb23f"/><stop offset="1" stop-color="#ff4d3a"/></linearGradient></defs>`
            + blob('M32 3 C38 13 47 17 51 27 C55 37 53 50 44 56 C40 59 36 61 32 61 C28 61 23 59 19 56 C11 50 9 38 14 29 C16 25 19 22 20 16 C24 20 26 23 27 27 C28 18 29 10 32 3 Z', 'url(#ovefire)', 3)
            + blob('M32 30 C35 36 41 39 41 47 C41 53 37 56 32 56 C27 56 23 53 23 47 C23 42 27 39 28 34 C30 37 31 38 32 40 Z', GOLD, 0)
            + line('M20 36 l8 3', 3) + line('M44 36 l-8 3', 3)
            + `<ellipse cx="25.5" cy="43" rx="3.2" ry="4" fill="${INK}"/><ellipse cx="38.5" cy="43" rx="3.2" ry="4" fill="${INK}"/>`
            + line('M27 51 q5 4 10 0', 3) + '</svg>'],
        ['ovClap', 'Clap', face(happyEyes(26) + blob('M24 33 h16 q0 9 -8 9 q-8 0 -8 -9 Z', INK, 2.2)
            + `<rect x="16.5" y="41" width="13" height="22" rx="6.5" fill="${HAND}" stroke="${INK}" stroke-width="2.4" transform="rotate(27 23 52)"/>`
            + `<rect x="34.5" y="41" width="13" height="22" rx="6.5" fill="${HAND}" stroke="${INK}" stroke-width="2.4" transform="rotate(-27 41 52)"/>`
            + glint('M15 41 l-5 -4') + glint('M13 48 h-7') + glint('M49 41 l5 -4') + glint('M51 48 h7'), { id: 'oveclap' })],
        ['ovCozy', 'Cozy', face(closedEyes(30) + blush() + smile(39, 5)
            + blob('M38 44 h17 v11 q0 6 -6 6 h-5 q-6 0 -6 -6 Z', '#f6f2ff', 2.4) + line('M55 47.5 q5.5 0 5.5 4.5 q0 4.5 -5.5 4.5', 2.4)
            + line('M43 40 q-2 -3 0 -6 q2 -3 0 -6', 2.2, '#fff') + line('M49 40 q-2 -3 0 -6 q2 -3 0 -6', 2.2, '#fff'), { id: 'ovecozy' })],
        ['ovDead', 'Dead', face(line('M18 24 l9 9 M27 24 l-9 9', 3.4) + line('M37 24 l9 9 M46 24 l-9 9', 3.4)
            + line('M22 44 h20', 3.4) + blob('M33 44 h7 v5 q0 4 -3.5 4 q-3.5 0 -3.5 -4 Z', PINK, 2.2), { id: 'ovedead', a: '#8a9bd6', b: '#7f6bc4' })],
        ['ovO7', 'Salute', face(line('M16 21 q5 -4 11 -1', 3) + eyes(31) + line('M24 43 q8 4 16 0', 3.2)
            + `<rect x="33" y="8.5" width="27" height="10" rx="5" fill="${HAND}" stroke="${INK}" stroke-width="2.4" transform="rotate(-24 46.5 13.5)"/>`
            + line('M41 16.6 l13 -5.8', 1.6), { id: 'oveo7' })],
    ];
    return set;
}

let cached = null;
/** The set, built once: [{ code, title, svg, rev }] in the order a picker shows them. */
function list() {
    if (cached) return cached;
    let mark = null;
    try { mark = require('openvibe-shared/mark'); } catch { mark = null; }
    cached = drawSet(mark).map(([code, title, svg]) => ({ code, title, svg, rev: crypto.createHash('sha256').update(svg).digest('hex').slice(0, 10) }));
    return cached;
}

/** The emotes as the emote APIs list them: first in a chat's global set. */
function emotes() {
    return list().map((e) => ({
        id: `ov-${e.code.slice(2).toLowerCase()}`,
        code: e.code,
        url: `/api/emotes/ov/${e.code}.svg?v=${e.rev}`,
        animated: false,
        width: 28,
        height: 28,
        size: 100,
        source: 'openvibe',
        owner: 'OpenVibe',
        title: e.title,
    }));
}

/** One emote's SVG by its code (without .svg), or null. */
function svgFor(code) {
    const e = list().find((x) => x.code === code);
    return e ? e.svg : null;
}

module.exports = { emotes, svgFor, list };
