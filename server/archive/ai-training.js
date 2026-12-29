'use strict';
/**
 * "Use my public posts for AI training" on the public chat log (the owner, 12-24): a /logs page with a line of a person
 * who turned the switch off on their OpenVibe.Network account says no to AI training (robots meta and X-Robots-Tag
 * noai, noimageai; its Markdown copy ai-train=no, openvibe-shared/agent-layer). No line is hidden and the page stays
 * public and indexed: this only adds the no-training words.
 *
 * Who counts: the native accounts on the page (their Network subject, a deleted account's too: Network answers it off),
 * and a relayed name proven on /logs/mine by a signed-in owner (relay_name_claims, verified, owner usr_…): it counts as
 * that account. A name proven by a browser key has no account and no switch. The answers come from
 * openvibe-sdk/ai-training (POST /internal/ai-training/check, network.ai_training.read, and network.ai_training.changed
 * through ./events/consumer.js), which keeps the newest revision per person and fails closed.
 *
 * The front page, its Markdown copy and the public room and server channel pages ask the same (linesTrain below).
 *
 * pageTrains(messages, extra) → true only when everybody on the page is known to be on. Any doubt is false: the check
 * failed, the claims lookup failed, or a relayed name is covered by a black bar (whose it is cannot be read).
 */
const config = require('../config');
const { createAiTraining } = require('openvibe-sdk/ai-training');
const { relayNameOf } = require('./mine');
const { BAR } = require('./blackouts');

const SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
let reader = null;

/** The one reader of this process. Without OV_OAUTH_CLIENT_SECRET no token can be minted: everybody reads as off. */
function getReader() {
    if (reader) return reader;
    const { createServiceTokenClient } = require('openvibe-sdk/auth');
    const tokens = config.oauth.clientSecret ? createServiceTokenClient({
        tokenUrl: `${config.networkInternalUrl}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network',
        scope: 'network.ai_training.read',
    }) : null;
    reader = createAiTraining({
        networkUrl: config.networkInternalUrl,
        token: () => (tokens ? tokens.getToken() : null),
    });
    return reader;
}

/** A verified network.ai_training.changed@1 envelope from Events. → 'applied' | 'stale' | 'invalid'. */
function onEvent(event) { return getReader().onEvent(event); }

/** The proven relayed names among these lines, as account subjects; null when the lookup failed or a name is unreadable. */
async function claimedSubjects(messages, database) {
    const names = new Map();
    for (const m of messages) {
        const said = relayNameOf(m);
        if (!said) continue;
        if (String(said.key).includes(BAR)) return null;
        if (said.key) names.set(`${said.platform}\n${said.key}`, said);
    }
    if (!names.size) return [];
    const list = [...names.values()];
    const rows = await database.all(`SELECT subject_id FROM relay_name_claims WHERE verified_at IS NOT NULL
        AND (${list.map(() => '(platform = ? AND name_key = ?)').join(' OR ')})`, list.flatMap((n) => [n.platform, n.key]));
    return (rows || []).map((r) => String(r.subject_id || '')).filter((s) => SUBJECT_RE.test(s));
}

/** May this page be used for AI training? messages: the archive lines it shows; extra: more subjects it is about. */
async function pageTrains(messages, { subjects: extra = [], database = require('../db/database') } = {}) {
    const lines = Array.isArray(messages) ? messages.filter(Boolean) : [];
    const people = new Set(extra.filter((s) => SUBJECT_RE.test(String(s || ''))));
    for (const m of lines) {
        const a = m.author || {};
        if ((a.kind === 'account' || a.kind === 'deleted') && SUBJECT_RE.test(String(a.subjectId || ''))) people.add(a.subjectId);
    }
    let claimed;
    try { claimed = await claimedSubjects(lines, database); } catch (err) {
        console.warn('[Logs] AI training: the claims lookup failed:', err.message);
        return false;
    }
    if (!claimed) return false;
    for (const s of claimed) people.add(s);
    if (!people.size) return true;
    const on = await getReader().filter([...people]);
    return on.length === people.size;
}

/**
 * The same question for the site's other public pages with chat lines (server/web/pages.js page(): the front page's
 * Global lines and its Markdown copy, a room /r/…, a server channel /s/…). Their rows are history-store's and rooms'
 * own: an account's line is its subject (`subject`), a relayed line (`source_platform`) is its name, which counts as
 * its account when proven, as on the log. Anything else (a guest, an AI member, a system line) has no switch.
 */
async function linesTrain(rows, opts) {
    const lines = [];
    for (const r of Array.isArray(rows) ? rows : []) {
        if (!r || typeof r !== 'object') continue;
        const subject = [r.subject, r.subject_id].map((v) => String(v || '')).find((v) => SUBJECT_RE.test(v));
        if (subject) lines.push({ author: { kind: 'account', subjectId: subject } });
        else if (r.source_platform) lines.push({ author: { kind: 'relay', name: String(r.username || ''), platform: r.source_platform } });
    }
    return pageTrains(lines, opts);
}

/** Tests: forget everything this process knew. */
function _reset() { reader = null; }

module.exports = { pageTrains, linesTrain, onEvent, getReader, _reset };
