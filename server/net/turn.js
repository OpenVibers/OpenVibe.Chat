'use strict';
/**
 * ICE servers for calls (openvibe.chat's call rooms; the same logic as OpenVibe.Live server/net/turn.js
 * and its GET /api/auth/ice-servers, so both sites hand out the same kind of list).
 *
 *   GET /api/chat/ice-servers → { iceServers: [{ urls }, { urls, username, credential }…] }
 *
 * The TURN server when TURN_URL is set and can be authenticated, and nothing else: no STUN (12-18, the owner: "it
 * shouldn't show any IPs": calls are relay-only, and a public STUN server such as Google's learns every caller's
 * address). With
 * TURN_AUTH_SECRET (coturn `use-auth-secret` with the same `static-auth-secret`) every list carries a
 * credential that expires (TURN REST API: username `<expiry>:<tag>`, credential base64 HMAC-SHA1 of the
 * username); otherwise the static TURN_USERNAME / TURN_CREDENTIAL pair; a turn: URL with neither is left
 * out (a browser refuses such an entry outright). Nothing here asks another service.
 *
 * TURN_TLS_URL names the same relay over TLS (a turns: URL), next to a plain turn: TURN_URL. Networks that
 * block the plain TURN port often still allow TLS, so that entry keeps a relay-only call possible there; it
 * joins the list with the same credential and never replaces the plain entry.
 */
const crypto = require('crypto');
const net = require('net');
const express = require('express');
const cache = require('openvibe-shared/cache-policy');

const TTL_SECONDS = 3600;

const LABEL = '[A-Za-z0-9_](?:[A-Za-z0-9_-]{0,61}[A-Za-z0-9_])?';   // a DNS label (an underscore resolves in practice)
const TURN_URL = new RegExp(`^(turns?):(?://)?(?:\\[([0-9A-Fa-f:.]+)\\]|(${LABEL}(?:\\.${LABEL})*))(?::(\\d{1,5}))?(?:\\?transport=(udp|tcp))?$`, 'i');

/**
 * The parts of a turn:/turns: URL a browser accepts, or null: a host name, an IPv4 address or a bracketed IPv6
 * address, an optional numeric port 1-65535, and at most one transport=udp|tcp (Chromium refuses the whole
 * RTCPeerConnection on a bad port, a bad address or a second parameter, before any other relay is tried).
 * No credentials, path, fragment or other parameter.
 */
function turnUrlParts(raw) {
    const m = TURN_URL.exec(String(raw || '').trim());
    if (!m) return null;
    if (m[2] !== undefined && !net.isIPv6(m[2])) return null;
    const port = m[4] === undefined ? null : Number(m[4]);
    if (port !== null && (port < 1 || port > 65535)) return null;
    return {
        scheme: m[1].toLowerCase(),
        host: m[2] !== undefined ? `[${m[2].toLowerCase()}]` : m[3].toLowerCase(),
        port,
        transport: m[5] ? m[5].toLowerCase() : null,
    };
}

function formatTurnUrl(p) {
    return `${p.scheme}:${p.host}${p.port === null ? '' : `:${p.port}`}${p.transport ? `?transport=${p.transport}` : ''}`;
}

/** turn:host[:port][?transport=udp|tcp] or turns:…, no credentials in it; '' when unusable. */
function normalizeTurnUrl(raw) {
    const p = turnUrlParts(raw);
    return p ? formatTurnUrl(p) : '';
}

/** turns:host[:port][?transport=…] — the TURN-over-TLS sibling; '' when it is not a usable turns: URL. */
function normalizeTurnsUrl(raw) {
    const p = turnUrlParts(raw);
    return p && p.scheme === 'turns' ? formatTurnUrl(p) : '';
}

function turnConfig(env = process.env) {
    return {
        url: normalizeTurnUrl(env.TURN_URL),
        tlsUrl: normalizeTurnsUrl(env.TURN_TLS_URL),
        secret: String(env.TURN_AUTH_SECRET || '').trim(),
        username: String(env.TURN_USERNAME || '').trim(),
        credential: String(env.TURN_CREDENTIAL || '').trim(),
    };
}

function turnCredentials(tag = 'anon', cfg = turnConfig(), now = Date.now(), ttlSeconds = TTL_SECONDS) {
    if (cfg.secret) {
        const username = `${Math.floor(now / 1000) + ttlSeconds}:${String(tag).replace(/[^A-Za-z0-9_-]/g, '')}`;
        return { username, credential: crypto.createHmac('sha1', cfg.secret).update(username).digest('base64'), ephemeral: true };
    }
    if (cfg.username && cfg.credential) return { username: cfg.username, credential: cfg.credential, ephemeral: false };
    return null;
}

/** The list for a viewer (tag: u<id> or anon). */
function iceServers(tag = 'anon', cfg = turnConfig(), now = Date.now(), ttlSeconds = TTL_SECONDS) {
    const servers = [];
    let ephemeral = false;
    // Every entry is checked here too (a caller may hand in its own cfg): one URL a browser refuses fails the
    // whole RTCPeerConnection, so a bad entry is left out rather than passed along.
    const primary = turnUrlParts(cfg.url);
    if (primary) {
        const c = turnCredentials(tag, cfg, now, ttlSeconds);
        if (c) {
            // The TCP fallback replaces an explicit UDP transport rather than adding a second one.
            const urls = [formatTurnUrl(primary)];
            if (primary.transport !== 'tcp') urls.push(formatTurnUrl({ ...primary, transport: 'tcp' }));
            // The same relay over TLS, when one is configured: a valid turns: URL, never a turn: one, only next to a
            // plain TURN_URL, and never a second copy of an address the list already carries. An unusable
            // TURN_TLS_URL leaves the plain list exactly as it is.
            const tls = normalizeTurnsUrl(cfg.tlsUrl);
            if (tls && primary.scheme === 'turn' && !urls.includes(tls)) urls.push(tls);
            for (const u of urls) servers.push({ urls: u, username: c.username, credential: c.credential });
            ephemeral = c.ephemeral;
        }
    }
    return { iceServers: servers, ephemeral };
}

function createIceRoutes() {
    const { optionalAuth } = require('../auth/auth');
    const router = express.Router();
    router.get('/', optionalAuth, (req, res) => {
        const { iceServers: list, ephemeral } = iceServers(req.user ? `u${req.user.id}` : 'anon');
        res.set('Cache-Control', ephemeral ? 'private, max-age=300' : cache.htmlHeaders({ private: true })).json({ iceServers: list });
    });
    return router;
}

module.exports = { createIceRoutes, iceServers, turnCredentials, normalizeTurnUrl, normalizeTurnsUrl, turnUrlParts, turnConfig, TTL_SECONDS };
