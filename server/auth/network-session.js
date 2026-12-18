/**
 * OpenVibe.Chat — Network session tokens verified here (WS-I task 3).
 *
 * A browser's Network JWT (RS256, issuer the Network) is verified with openvibe-sdk/auth verifyUserToken
 * against Network's keys (net/service-auth.js keys(): the PEM file, else the Network's JWKS, with a
 * rotation honoured on an unknown kid) and resolved to the chat
 * user through the ctx_users projection by its subject (usr_…). Live is asked (live-context
 * authenticate, which also creates first-time accounts) only when that cannot answer:
 *   - hbt_ API tokens (Live owns them and their scopes);
 *   - no key loaded yet, anything that is not a JWT, or a signature that does not match any key
 *     Network publishes;
 *   - a token without a subject, or a subject with no single projected user (first visit, merges).
 * So a signed-in person keeps chatting while Live restarts or is down.
 *
 * The user carries the token's staff_caps (permissions.can reads them first) and its role when
 * that is higher than the projection's; a lower one is ignored, as Live does (downgrades arrive
 * from the Network over Live, then the bridge).
 */
'use strict';

const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { verifyUserToken } = require('openvibe-sdk/auth');
const config = require('../config');
const db = require('../db/database');
const serviceAuth = require('../net/service-auth');
const ctx = require('../live-context');
const revocations = require('./revocations');

const ROLE_RANK = { user: 0, streamer: 1, global_mod: 2, admin: 3 };
const DOCK_CLIENT_ID = 'companion';
const DOCK_SCOPE = 'chat.read';
const dockIssuer = () => `${String(config.networkUrl || '').replace(/\/+$/, '')}/dock`;
const scopesOf = (claims) => String((claims && claims.scope) || '').split(/\s+/).filter(Boolean);
const stats = { local: 0, dock: 0, live: 0, rejected: 0 };
const _reasons = new Map(); // sha256(token) → 'invalid' for tokens refused here (bounded)
const tokenKey = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

// openvibe-sdk/auth's refusal codes, in the words authenticate() decides on.
const REASONS = {
    'token.malformed': 'malformed', 'token.bad_signature': 'signature', 'token.no_key': 'no_key',
    'token.expired': 'expired', 'token.not_yet_valid': 'not_yet_valid', 'token.wrong_issuer': 'issuer',
    'token.not_user': 'not_a_session_token',
};

/**
 * { ok: true, claims } | { ok: false, reason }. Session tokens only: openvibe-sdk/auth verifyUserToken refuses service
 * principals and typed tokens (a realtime ticket, a FedCM assertion). keyOptions: Network's keys by default; a test
 * passes { publicKey }.
 */
async function verify(token, keyOptions = serviceAuth.keys().verifyOptions, { issuer = config.networkUrl } = {}) {
    try {
        return { ok: true, claims: await verifyUserToken(String(token || ''), { ...keyOptions, issuer }) };
    } catch (err) {
        return { ok: false, reason: REASONS[err && err.code] || 'invalid' };
    }
}

/** The projected user for a verified token, or null when the projection cannot say which one. */
async function userFor(claims) {
    const subject = ids.isSubjectId('user', claims.subject_id) ? claims.subject_id : null;
    if (!subject) return null;
    const rows = await db.all('SELECT * FROM ctx_users WHERE subject_id = ? LIMIT 2', [subject]);
    if (rows.length !== 1) return null;
    const row = rows[0];
    const user = {
        id: row.id, username: row.username, display_name: row.display_name, avatar_url: row.avatar_url || null,
        profile_color: row.profile_color || null, role: row.role || 'user', is_banned: row.is_banned ? 1 : 0, ban_reason: row.ban_reason || null,
        is_owner: row.is_owner ? 1 : 0, created_at: row.created_at, subject_id: subject, auth_source: 'network',
        identity_revision: row.identity_revision,
    };
    if (claims.role && ROLE_RANK[claims.role] !== undefined && ROLE_RANK[claims.role] > (ROLE_RANK[user.role] ?? 0)) user.role = claims.role;
    if (Array.isArray(claims.staff_caps)) user.staff_caps = claims.staff_caps.filter((c) => typeof c === 'string');
    return user;
}

function refuse(token) {
    stats.rejected++;
    _reasons.set(tokenKey(token), 'invalid');
    if (_reasons.size > 10000) _reasons.delete(_reasons.keys().next().value);
    return null;
}

/**
 * Resolve a browser/bot token to a chat user (a fresh object) or null. `allowDock` opens the private
 * Dock issuer (the browser extension) and requires `chat.read`; the caller decides whether the request
 * path is a read (auth/auth.js). A Dock token never falls through to Live.
 */
async function authenticate(token, { allowDock = false } = {}) {
    if (!token) return null;
    const viaLive = async () => {
        stats.live++;
        const u = await ctx.authenticate(token);
        // Live resolved a Network token (first visit, another key): the same cutoff applies.
        const iat = u && u.auth_source !== 'api_token' ? tokenIat(token) : null;
        if (iat != null && iat * 1000 < await revocations.cutoffFor(u.subject_id)) return refuse(token);
        return u;
    };
    if (String(token).startsWith('hbt_')) return await viaLive();
    const r = await verify(token);
    // The extension's Dock token: private issuer, companion client, chat.read scope, and only on paths
    // the request guard marks as reads. It is never sent to Live and never becomes a normal session.
    if (!r.ok && r.reason === 'issuer' && allowDock && dockIssuerOf(token) === dockIssuer()) {
        const d = await verify(token, undefined, { issuer: dockIssuer() });
        if (!d.ok || d.claims.client_id !== DOCK_CLIENT_ID || !scopesOf(d.claims).includes(DOCK_SCOPE)) return refuse(token);
        if (await revocations.isRevoked(d.claims)) return refuse(token);
        const dockUser = await userFor(d.claims);
        if (!dockUser) return refuse(token);
        dockUser.auth_source = 'dock';
        stats.dock++;
        return dockUser;
    }
    // A token that names the Dock issuer but does not verify here is never sent to Live: its issuer is
    // not the Network session issuer Live knows.
    if (r.reason === 'signature' && dockIssuerOf(token) === dockIssuer()) return refuse(token);
    // Only a token signed by a key Network publishes is decided here; anything else (no key yet, not a JWT, another
    // signer) is Live's to judge.
    if (!r.ok) return ['signature', 'malformed', 'no_key'].includes(r.reason) ? await viaLive() : refuse(token);
    // Signed out everywhere, password changed, banned…: Network's cutoff for this person (WS-B task 4).
    if (await revocations.isRevoked(r.claims)) return refuse(token);
    const user = await userFor(r.claims);
    if (!user) return await viaLive();
    stats.local++;
    return user;
}

/** The unverified issuer of a JWT, only to choose which issuer to verify against; null otherwise. */
function dockIssuerOf(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    try { return b64json(parts[1]).iss || null; } catch { return null; }
}

/** A JWT's iat (seconds), read without verifying (the token was verified when it was accepted); null otherwise. */
function tokenIat(token) {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return null;
    try { const c = b64json(parts[1]); return typeof c.iat === 'number' ? c.iat : null; } catch { return null; }
}

/** Why the last resolution of this token failed: 'invalid' (bad/expired) or 'unresolved' (no account). */
function failureReason(token) {
    return (token && _reasons.get(tokenKey(token))) || ctx.authFailureReason(token);
}

module.exports = { authenticate, failureReason, verify, userFor, tokenIat, stats: () => ({ ...stats }) };
