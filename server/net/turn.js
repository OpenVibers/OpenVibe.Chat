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
const express = require('express');
const cache = require('openvibe-shared/cache-policy');

const TTL_SECONDS = 3600;

/** turn:host[:port][?query] or turns:…, no credentials in it; '' when unusable. */
function normalizeTurnUrl(raw) {
    const v = String(raw || '').trim();
    if (!v) return '';
    const m = /^(turns?):(?:\/\/)?([^/?#@\s]+)([?][^#\s]*)?$/i.exec(v);
    if (!m) return '';
    const scheme = m[1].toLowerCase();
    const hostport = m[2];
    const query = m[3] || '';
    // Validate host:port (port, if present, must be numeric 1-65535).
    const hp = hostport.split('@').pop(); // strip any userinfo (shouldn't be there)
    const portMatch = hp.match(/:(\d+)$/);
    if (portMatch) {
        const port = Number(portMatch[1]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
    } else if (/:/.test(hp) && !/^\[/.test(hp)) {
        // a colon that isn't an IPv6 bracket or port → invalid
        const afterColon = hp.slice(hp.lastIndexOf(':') + 1);
        if (!/^\d+$/.test(afterColon)) return '';
    }
    // Validate query parameters: only transport=tcp|udp allowed.
    if (query) {
        const params = new URLSearchParams(query.slice(1));
        for (const [k, val] of params) {
            if (k.toLowerCase() !== 'transport') return '';
            if (!/^(tcp|udp)$/i.test(val)) return '';
        }
    }
    return `${scheme}:${hostport}${query}`;
}

/** turns:host[:port][?query] — the TURN-over-TLS sibling; '' when it is not a usable turns: URL. */
function normalizeTurnsUrl(raw) {
    const v = String(raw || '').trim();
    const m = /^(turns):(?:\/\/)?([^/?#@\s]+)([?][^#\s]*)?$/i.exec(v);
    if (!m) return '';
    const hostport = m[2];
    const query = m[3] || '';
    const portMatch = hostport.match(/:(\d+)$/);
    if (portMatch) {
        const port = Number(portMatch[1]);
        if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
    } else if (/:/.test(hostport) && !/^\[/.test(hostport)) {
        const afterColon = hostport.slice(hostport.lastIndexOf(':') + 1);
        if (!/^\d+$/.test(afterColon)) return '';
    }
    if (query) {
        const params = new URLSearchParams(query.slice(1));
        for (const [k, val] of params) {
            if (k.toLowerCase() !== 'transport') return '';
            if (!/^(tcp|udp)$/i.test(val)) return '';
        }
    }
    return `turns:${hostport}${query}`;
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
    if (cfg.url) {
        const c = turnCredentials(tag, cfg, now, ttlSeconds);
        if (c) {
            // The fallback replaces an explicit UDP transport rather than adding a second
            // transport parameter (Chromium rejects invalid TURN URIs before it can connect).
            const split = cfg.url.indexOf('?');
            const base = split < 0 ? cfg.url : cfg.url.slice(0, split);
            const query = new URLSearchParams(split < 0 ? '' : cfg.url.slice(split + 1));
            const configuredTcp = query.getAll('transport').length === 1 && query.get('transport').toLowerCase() === 'tcp';
            query.set('transport', 'tcp');
            const tcp = `${base}?${query}`;
            for (const urls of configuredTcp ? [cfg.url] : [cfg.url, tcp]) servers.push({ urls, username: c.username, credential: c.credential });
            // The same relay over TLS, when one is configured: a turns: URL, never a turn: one, and never a
            // second copy of an address the list already carries.
            const tls = normalizeTurnsUrl(cfg.tlsUrl);
            if (tls && !/^turns:/i.test(cfg.url) && !servers.some((s) => s.urls === tls)) {
                servers.push({ urls: tls, username: c.username, credential: c.credential });
            }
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

module.exports = { createIceRoutes, iceServers, turnCredentials, normalizeTurnUrl, normalizeTurnsUrl, turnConfig, TTL_SECONDS };
