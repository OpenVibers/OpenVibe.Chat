'use strict';

const { isIP } = require('node:net');

const MAX_SDP = 16_384;
const MAX_CANDIDATE = 2048;
const TOKEN = /^[a-zA-Z0-9+/_-]{1,256}$/;
const SAFE_MID = /^[a-zA-Z0-9_.-]{1,128}$/;
const COUNTS = new Set(['generation', 'network-id', 'network-cost']);
const decimal = (v, min, max) => /^\d{1,10}$/.test(v) && Number(v) >= min && Number(v) <= max;
const zero = (family) => family === 'IP6' ? '::' : '0.0.0.0';

/** Only an ICE relay candidate may cross the signaling boundary. ICE-related addresses are metadata,
 * not the transport endpoint; replace them with the unspecified address and port. */
function relayCandidate(line) {
    if (typeof line !== 'string' || line.length > MAX_CANDIDATE || /[^ -~]/.test(line)) return null;
    const fields = line.trim().split(/ +/);
    const [foundation, component, protocol, priority, address, port, typ, type] = fields;
    const family = isIP(address || '');
    if (!/^candidate:[a-zA-Z0-9+/]{1,32}$/i.test(foundation) || !decimal(component, 1, 2)
        || !/^(udp|tcp)$/i.test(protocol) || !decimal(priority, 1, 4294967295)
        || !family || !decimal(port, 1, 65535) || String(typ).toLowerCase() !== 'typ'
        || String(type).toLowerCase() !== 'relay' || (fields.length - 8) % 2) return null;
    const clean = ['candidate:' + foundation.slice(10), component, protocol, priority, address, port, 'typ', 'relay'];
    const seen = new Set();
    for (let i = 8; i < fields.length; i += 2) {
        const key = fields[i].toLowerCase(), value = fields[i + 1];
        if (seen.has(key)) continue;
        seen.add(key);
        if (key === 'raddr') clean.push(key, zero(family === 6 ? 'IP6' : 'IP4'));
        else if (key === 'rport') clean.push(key, '0');
        else if (key === 'tcptype' && /^(active|passive|so)$/i.test(value)) clean.push(key, value.toLowerCase());
        else if (key === 'ufrag' && TOKEN.test(value)) clean.push(key, value);
        else if (COUNTS.has(key) && decimal(value, 0, 4294967295)) clean.push(key, value);
    }
    if (protocol.toLowerCase() === 'tcp' && !clean.includes('tcptype')) return null;
    return { line: clean.join(' '), address };
}

function cleanCandidate(value) {
    if (!value || typeof value !== 'object' || typeof value.candidate !== 'string') return null;
    // An empty candidate marks the end of gathering. It has no address and may still be useful.
    const candidate = value.candidate === '' ? { line: '' } : relayCandidate(value.candidate);
    if (!candidate) return null;
    const out = { candidate: candidate.line };
    if (value.sdpMid === null || (typeof value.sdpMid === 'string' && SAFE_MID.test(value.sdpMid))) out.sdpMid = value.sdpMid;
    if (value.sdpMLineIndex === null || (Number.isInteger(value.sdpMLineIndex) && value.sdpMLineIndex >= 0 && value.sdpMLineIndex <= 65535)) out.sdpMLineIndex = value.sdpMLineIndex;
    if (value.usernameFragment === null || (typeof value.usernameFragment === 'string' && TOKEN.test(value.usernameFragment))) out.usernameFragment = value.usernameFragment;
    if (out.sdpMid == null && out.sdpMLineIndex == null) return null;
    return out;
}

function sections(lines) {
    const parts = [[]];
    for (const line of lines) {
        if (line.startsWith('m=')) parts.push([]);
        parts[parts.length - 1].push(line);
    }
    return parts;
}

/** Offers and answers can contain the same candidates before trickle, plus origin/connection/RTCP
 * addresses. Only preserve default media endpoints when they match a relay candidate in that
 * SDP section. Candidate-free initial offers keep the ordinary unspecified address for trickle. */
function cleanSdp(value, expected) {
    if (!value || value.type !== expected || typeof value.sdp !== 'string' || !value.sdp.length
        || value.sdp.length > MAX_SDP || /[\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value.sdp)) return null;
    const lines = value.sdp.split(/\r?\n/);
    if (lines.some(line => line.includes('\r'))) return null;
    const clean = [];
    for (const part of sections(lines)) {
        const relays = new Map();
        for (let i = 0; i < part.length; i++) {
            if (/^a=candidate:/i.test(part[i])) {
                const c = relayCandidate(part[i].slice(2));
                if (c) relays.set(i, c);
            }
        }
        const relayAddresses = new Set([...relays.values()].map(c => c.address.toLowerCase()));
        for (let i = 0; i < part.length; i++) {
            const line = part[i];
            if (/^a=candidate:/i.test(line)) {
                if (relays.has(i)) clean.push('a=' + relays.get(i).line);
            } else if (/^a=(?:remote-candidates|rtcp-unicast):/i.test(line)) {
                // Old nominated remote-address lists and unicast feedback endpoints are not needed by WebRTC.
                continue;
            } else if (/^o=/i.test(line)) {
                const m = /^o=\S+ (\d+ \d+ IN (IP4|IP6)) \S+$/i.exec(line);
                if (!m) return null;
                clean.push('o=- ' + m[1] + ' ' + zero(m[2].toUpperCase()));
            } else if (/^c=/i.test(line)) {
                const m = /^(c=IN (IP4|IP6)) (\S+)$/i.exec(line);
                if (!m) return null;
                clean.push(m[1] + ' ' + (relayAddresses.has(m[3].toLowerCase()) ? m[3] : zero(m[2].toUpperCase())));
            } else if (/^a=rtcp:/i.test(line)) {
                const m = /^(a=rtcp:\d{1,5})(?: (IN (IP4|IP6)) (\S+))?$/i.exec(line);
                if (!m) return null;
                clean.push(m[2] ? m[1] + ' ' + m[2] + ' ' + (relayAddresses.has(m[4].toLowerCase()) ? m[4] : zero(m[3].toUpperCase())) : m[1]);
            } else {
                clean.push(line);
            }
        }
    }
    if (clean.at(-1) !== '') clean.push('');
    return { type: expected, sdp: clean.join('\r\n') };
}

module.exports = { cleanCandidate, cleanSdp };
