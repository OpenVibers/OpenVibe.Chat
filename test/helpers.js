'use strict';
/**
 * Test harness: a stub OpenVibe.Network (RS256 keys, /oauth/token), a stub OpenVibe.Live that
 * answers /internal/chat-context/* and /internal/chat-effects/* the way Live's patch does
 * (docs/live-patch.diff) from in-memory data, and Chat itself booted in-process on a temp DB.
 *
 *   const h = await boot({ env });        // before requiring anything from server/
 *   h.live.users / streams / channels / policies / bans / effects …
 *   const ws = await h.ws({ ip, token, stream });   ws.next(pred), ws.send(obj), ws.all
 *   await h.http('GET', '/api/chat/…', { token })
 *   h.userToken(userId), h.serviceToken(caps, { aud })
 *   h.netModules — the stub Network's user modules (records, subjects, calls, down, failGet, beforeWrite)
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const ISS = 'https://openvibe.network';
const now = () => Math.floor(Date.now() / 1000);

function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_'); }

function readBody(req) {
    return new Promise((resolve) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString();
            try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); }
        });
    });
}

function sqliteNow(offsetMs = 0) { return new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').slice(0, 19); }

// A recipient's probe cannot order work originating on another socket. First fence
// input on every dirty sender, then drain tracked effects that those handlers
// started, and only then probe the specific receivers the assertion will read.
async function settleSocketWork(sockets, waitIdle, recipients = [], idleMs = 2000) {
    const senders = [...sockets].filter((socket) => socket.readyState === 1 && socket._dirty);
    await Promise.all(senders.map((socket) => socket._barrier()));
    let timer;
    try {
        await Promise.race([
            Promise.resolve().then(waitIdle),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('timed out waiting for tracked chat effects')), idleMs);
            }),
        ]);
    } finally { clearTimeout(timer); }
    await Promise.all([...new Set(recipients)].map((socket) => socket._barrier()));
}

async function boot({ env = {} } = {}) {
    // Start the test database (template copy + PGlite open) first: its async startup overlaps the
    // synchronous stub/server module setup below instead of waiting for boot's first await.
    if (typeof globalThis.__ovChatTestDbReady === 'function') {
        const opening = globalThis.__ovChatTestDbReady();
        opening.catch(() => { /* initDb() reports the real failure when it awaits this */ });
        await Promise.resolve();
    }
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-chat-test-'));
    const keys = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    fs.writeFileSync(path.join(tmp, 'network.pem'), keys.publicKey);
    fs.mkdirSync(path.join(tmp, 'sounds'));
    const { serviceAuth } = require('openvibe-contracts');
    let jti = 0;
    // An app token (sub app:…) carries its developer project and env (identity.service-token-claims 1.2.0).
    const serviceToken = (cap, { aud = 'openvibe.chat', sub = 'svc:live' } = {}) =>
        serviceAuth.signServiceToken({ iss: ISS, sub, actor_type: sub.startsWith('app:') ? 'app' : 'service', ...(sub.startsWith('app:') ? { project_id: 'prj_01J8Z3Q4R5S6T7V8W9X0Y1Z2A3', env: 'production' } : {}), aud: [aud], cap, iat: now(), exp: now() + 300, jti: `tok_test_${++jti}` }, keys.privateKey);

    // ── Stub Network ──
    const tokenRequests = [];
    // User modules (Network server/identity/modules.js semantics): records per (namespace, subject) with
    // revisions that never go back, If-Match, schema/quota checks, service tokens for openvibe.network.
    // subjects = the usr_ ids Network knows; beforeWrite(req) may change a record to stage a race.
    const { modules: nsLib } = require('openvibe-contracts');
    // failGet: namespaces whose reads answer 503 (one module failing while the others answer).
    const netModules = { records: new Map(), revisions: new Map(), subjects: new Set(), calls: [], down: false, failGet: new Set(), beforeWrite: null };
    netModules.key = (ns, subject) => `${ns}|${subject}`;
    netModules.set = (ns, subject, data, by = 'user:' + subject) => {
        const k = netModules.key(ns, subject);
        const cur = netModules.records.get(k);
        const revision = Math.max(cur ? cur.revision : 0, netModules.revisions.get(k) || 0) + 1;
        netModules.revisions.set(k, revision);
        netModules.records.set(k, { data, revision, version: nsLib.get(ns).version, updated_by: by, updated_at: sqliteNow() });
        return revision;
    };
    const moduleRecord = (ns, subject, r) => ({ subject: { type: 'user', id: subject }, namespace: ns, version: r.version, revision: r.revision, data: r.data, updated_at: r.updated_at, updated_by: r.updated_by });
    function modulesRoute(req, res, raw, ns, subject) {
        const send = (status, body) => { res.statusCode = status; res.end(body === null ? undefined : JSON.stringify(body)); };
        netModules.calls.push({ method: req.method, ns, subject, ifMatch: req.headers['if-match'] });
        if (netModules.down) { req.socket.destroy(); return; }
        if (req.method === 'GET' && netModules.failGet.has(ns)) return send(503, { code: 'unavailable' });
        const auth = String(req.headers.authorization || '');
        const v = auth.startsWith('Bearer ') ? serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: keys.publicKey, issuer: ISS, audience: 'openvibe.network' }) : { ok: false, code: 'token.missing' };
        if (!v.ok) return send(401, { code: v.code });
        if (!(v.claims.cap || []).includes(req.method === 'GET' ? 'network.modules.read' : 'network.modules.write')) return send(403, { code: 'capability.denied' });
        const def = nsLib.get(ns);
        if (!def) return send(404, { code: 'modules.unknown_namespace' });
        const k = netModules.key(ns, subject);
        const known = netModules.subjects.has(subject);
        if (req.method === 'GET') {
            const r = known && netModules.records.get(k);
            return r ? send(200, moduleRecord(ns, subject, r)) : send(404, { code: 'modules.not_found' });
        }
        if (!known) return send(404, { code: 'identity.subject_not_found' });
        if (netModules.beforeWrite) { const f = netModules.beforeWrite; netModules.beforeWrite = null; f(req); }
        const cur = netModules.records.get(k);
        const have = cur ? cur.revision : 0;
        if (req.headers['if-match'] !== undefined && Number(String(req.headers['if-match']).replace(/"/g, '')) !== have) return send(412, { code: 'modules.revision_conflict' });
        if (req.method === 'DELETE') {
            if (!cur) return send(404, { code: 'modules.not_found' });
            netModules.records.delete(k);
            netModules.revisions.set(k, Math.max(have, netModules.revisions.get(k) || 0) + 1);
            return send(204, null);
        }
        let data; try { data = JSON.parse(raw).data; } catch { data = undefined; }
        const val = nsLib.validateData(ns, data);
        if (!val.valid) return send(422, { code: 'modules.invalid_data', errors: val.errors });
        netModules.set(ns, subject, data, `svc:${String(v.claims.sub).replace(/^svc:/, '')}`);
        return send(cur ? 200 : 201, moduleRecord(ns, subject, netModules.records.get(k)));
    }
    // Presence for the Network endpoint Chat reads (network.presence.read). Tests set rows here; the
    // visibility rule itself is Network's and is tested there, so the stub answers the subjects asked for.
    // The public term registry (plan-link-graph-1218): GET /api/v1/terms is open (no token).
    const netTerms = { doc: { version: 'test-1', count: 0, terms: [] }, calls: 0, down: false };
    const netPresence = { rows: new Map(), calls: [], delayMs: 0, inFlight: 0, peak: 0, hold: null, onCall: null };
    // The consent check (network.consent@1, capability network.consent.read): Chat's room insight asks
    // which authors allowed ai.train on kind chat. Tests put subjects in h.consent.allowed; h.consent.down
    // makes the call fail, which must leave everyone out (fail closed).
    // h.consent.truncated answers 200 with a body cut short.
    const netConsent = { allowed: new Set(), calls: [], down: false, truncated: false };
    // "Use my public posts for AI training" (network.ai_training.read): subject -> { use, revision }; a person not in
    // h.aiTraining.people is on at revision 0, as every account starts. h.aiTraining.down makes the check fail.
    const netAiTraining = { people: new Map(), calls: [], down: false };
    // The Network's unread count for a person (the menu's bell, and the Activity dot): null means the Network does
    // not answer it, so Chat falls back to its own count.
    let netUnread = null;
    // The Network's identity and its notifications (Chat's activity reaches the person through them): a subject
    // resolves to a Network user id, and a mark-read is recorded.
    const netIdentity = { ids: new Map(), calls: [], markReads: [] };
    // The person's friends on the Network (plan §AB.51): subject -> the subjects they are mutual
    // friends with, and the names Network gives for a subject (identity resolve).
    const netFriends = { circle: new Map(), names: new Map(), calls: [], down: false };
    // Known in stream chats (Network server/identity/in-chats.js): '<platform>:<id>' -> subject, linked and shown only.
    const netChatters = { people: new Map(), calls: [] };
    // Linked people (Network server/identity/linked-people.js): '<platform>:<id>' -> the person as it answers; down: no answer.
    const netLinked = { people: new Map(), calls: [], down: false, delayMs: 0 };
    netIdentity.userId = (subject) => {
        const key = String(subject || '');
        if (!netIdentity.ids.has(key)) netIdentity.ids.set(key, 4000 + netIdentity.ids.size + 1);
        return netIdentity.ids.get(key);
    };
    const serviceAuth2 = (auth) => {
        if (!String(auth || '').startsWith('Bearer ')) return { ok: false, code: 'token.missing' };
        return serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: keys.publicKey, issuer: ISS, audience: 'openvibe.network' });
    };
    const network = http.createServer(async (req, res) => {
        const raw = await new Promise((r) => { let s = ''; req.on('data', (c) => { s += c; }); req.on('end', () => r(s)); });
        res.setHeader('Content-Type', 'application/json');
        if (req.url.startsWith('/internal/presence')) {
            const url = new URL(req.url, ISS);
            const auth = String(req.headers.authorization || '');
            const v = auth.startsWith('Bearer ') ? serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: keys.publicKey, issuer: ISS, audience: 'openvibe.network' }) : { ok: false, code: 'token.missing' };
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('network.presence.read')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            const forSubject = url.searchParams.get('for');
            const subjects = String(url.searchParams.get('subjects') || '').split(',').filter(Boolean);
            const call = { for: forSubject, subjects };
            netPresence.calls.push(call);
            // delayMs holds each answer back, so a test can see how many reads are open at once (peak); hold (a promise)
            // keeps it back until the test lets it go, and onCall tells the test a read has arrived.
            netPresence.inFlight += 1; netPresence.peak = Math.max(netPresence.peak, netPresence.inFlight);
            const answer = () => { netPresence.inFlight -= 1; res.end(JSON.stringify({ presence: subjects.map((s) => netPresence.rows.get(s)).filter(Boolean) })); };
            if (netPresence.onCall) netPresence.onCall(call);
            if (netPresence.hold) return void netPresence.hold.then(answer);
            if (netPresence.delayMs) return void setTimeout(answer, netPresence.delayMs);
            return answer();
        }
        if (req.url === '/internal/consent/check') {
            const auth = String(req.headers.authorization || '');
            const v = auth.startsWith('Bearer ') ? serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: keys.publicKey, issuer: ISS, audience: 'openvibe.network' }) : { ok: false, code: 'token.missing' };
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('network.consent.read')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            if (netConsent.down) { req.socket.destroy(); return; }
            let body = {}; try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
            netConsent.calls.push(body);
            const allowed = {};
            for (const s of Array.isArray(body.subjects) ? body.subjects : []) allowed[s] = netConsent.allowed.has(s);
            const out = JSON.stringify({ purpose: body.purpose, kind: body.kind, allowed, checked_at: new Date().toISOString() });
            return res.end(netConsent.truncated ? out.slice(0, Math.floor(out.length / 2)) : out);
        }
        if (req.url === '/internal/ai-training/check') {
            const v = serviceAuth2(req.headers.authorization);
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('network.ai_training.read')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            if (netAiTraining.down) { req.socket.destroy(); return; }
            let body = {}; try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
            netAiTraining.calls.push(body);
            const subjects = {};
            for (const s of Array.isArray(body.subjects) ? body.subjects : []) {
                const p = netAiTraining.people.get(s) || { use: true, revision: 0 };
                subjects[s] = { use_for_training: p.use, revision: p.revision };
            }
            return res.end(JSON.stringify({ subjects, checked_at: new Date().toISOString() }));
        }
        if (req.url === '/internal/identity/resolve' || req.url.startsWith('/internal/identity/resolve?')) {
            const url = new URL(req.url, ISS);
            const v = serviceAuth2(req.headers.authorization);
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('identity.subject.resolve')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            const subject = url.searchParams.get('subject_id');
            netIdentity.calls.push(subject);
            if (!subject) { res.statusCode = 400; return res.end(JSON.stringify({ error: 'subject_id required' })); }
            return res.end(JSON.stringify({ subject: { type: 'user', id: subject }, network_user_id: netIdentity.userId(subject), username: 'user' }));
        }
        if (req.url.startsWith('/internal/friends')) {
            const url = new URL(req.url, ISS);
            const v = serviceAuth2(req.headers.authorization);
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('network.friends.read')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            if (netFriends.down) { req.socket.destroy(); return; }
            const subject = url.searchParams.get('subject') || '';
            netFriends.calls.push(subject);
            return res.end(JSON.stringify({ subject, friends: netFriends.circle.get(subject) || [] }));
        }
        if (req.url === '/internal/identity/chatters') {
            const v = serviceAuth2(req.headers.authorization);
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('identity.subject.resolve')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            let body = {}; try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
            netChatters.calls.push(body);
            const people = {};
            for (const id of (Array.isArray(body.ids) ? body.ids : [])) if (netChatters.people.has(`${body.platform}:${id}`)) people[id] = netChatters.people.get(`${body.platform}:${id}`);
            return res.end(JSON.stringify({ people }));
        }
        if (req.url === '/internal/identity/linked-people') {
            const v = serviceAuth2(req.headers.authorization);
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('network.identity.linked.read')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            let body = {}; try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
            netLinked.calls.push(body);
            if (netLinked.down) { res.statusCode = 503; return res.end(JSON.stringify({ error: 'unavailable' })); }
            const accounts = Array.isArray(body.accounts) ? body.accounts : [];
            if (accounts.length > 100) { res.statusCode = 413; return res.end(JSON.stringify({ error: 'too_many' })); }
            const answer = JSON.stringify({ people: accounts.map((a) => (a && a.id && netLinked.people.get(`${body.platform}:${a.id}`)) || null) });
            if (netLinked.delayMs) return void setTimeout(() => res.end(answer), netLinked.delayMs);   // worked out when asked, sent later
            return res.end(answer);
        }
        if (req.url === '/internal/identity/resolve-batch') {
            const v = serviceAuth2(req.headers.authorization);
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('identity.subject.resolve')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            let body = {}; try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
            const results = {};
            for (const s of (Array.isArray(body.subject_ids) ? body.subject_ids : [])) {
                const n = netFriends.names.get(s) || {};
                results[s] = { subject: { type: 'user', id: s }, network_user_id: netIdentity.userId(s), username: n.username || null, display_name: n.display_name || null, avatar_url: n.avatar_url || null };
            }
            return res.end(JSON.stringify({ results }));
        }
        if (req.url === '/internal/notifications/mark-read') {
            const v = serviceAuth2(req.headers.authorization);
            if (!v.ok) { res.statusCode = 401; return res.end(JSON.stringify({ error: v.code })); }
            if (!(v.claims.cap || []).includes('network.notifications.push')) { res.statusCode = 403; return res.end(JSON.stringify({ error: 'capability.denied' })); }
            let body = {}; try { body = JSON.parse(raw || '{}'); } catch { body = {}; }
            netIdentity.markReads.push(body);
            return res.end(JSON.stringify({ ok: true, marked: 1 }));
        }
        const mm = /^\/internal\/modules\/([^/?]+)\/([^/?]+)$/.exec(req.url);
        if (mm) return modulesRoute(req, res, raw, decodeURIComponent(mm[1]), decodeURIComponent(mm[2]));
        if (req.url === '/oauth/token') {
            const f = new URLSearchParams(raw);
            tokenRequests.push({ audience: f.get('audience'), scope: f.get('scope'), client: f.get('client_id') });
            const cap = String(f.get('scope') || '').split(/\s+/).filter(Boolean);
            return res.end(JSON.stringify({ access_token: serviceToken(cap.length ? cap : ['live.chat_context.read', 'live.chat_effects.write'], { aud: f.get('audience'), sub: 'svc:chat' }), expires_in: 300 }));
        }
        if (req.url === '/api/v1/terms' && req.method === 'GET') {
            netTerms.calls++;
            if (netTerms.down) { req.socket.destroy(); return; }
            return res.end(JSON.stringify(netTerms.doc));
        }
        if (req.url === '/api/.well-known/jwks') return res.end(JSON.stringify({ public_key: keys.publicKey }));
        if (req.url === '/api/notifications/unread-count') {
            if (netUnread == null) { res.statusCode = 404; return res.end('{}'); }
            // { raw }: the Network answers 200 with exactly that body (a malformed answer).
            if (netUnread && typeof netUnread === 'object' && 'raw' in netUnread) return res.end(netUnread.raw);
            // The Network's own answer (OpenVibe.Network server/notifications/routes.js: res.json({ ok: true, count })).
            return res.end(JSON.stringify({ ok: true, count: netUnread }));
        }
        res.statusCode = 404; res.end('{}');
    });

    // ── Stub Live ──
    const live = {
        users: new Map(),          // id → projection row
        tokens: new Map(),         // token → { userId, apiScopes? }
        streams: new Map(),        // id → stream row
        liveNow: null,             // GET /internal/live-now/:subject: null = Live without the read (404), else subject → answer
        managed: new Map(),
        channels: new Map(),       // id → { id, user_id, title }
        policies: new Map(),       // channelId → { settings, moderator_ids }
        follows: new Map(),        // userId → [streamerIds]
        subscribers: new Set(),    // `${userId}|${streamerId}`: an active channel subscription
        subscriberDown: false,     // GET /subscriber answers 503 (Live cannot say)
        approved: new Set(),       // `${channelId}|${ip}`
        bans: [],                  // rows
        settings: { tts_enabled: true, tts_per_user_voices: true, gif_tenor_api_key: '' },
        decor: new Map(),          // userId → { cosmetic, tag }
        onDecor: null,             // async (ids) => 'fail' | void: hold or fail a /decor read
        activeHold: null,          // async (rows) => void: GET /streams/active answers its snapshot (taken on arrival) after it
        anon: new Map(),           // ip → { num, first_seen }
        effects: [],               // { name, body }
        down: false,               // Live refuses: every connection is dropped at once
        hang: false,               // Live hangs: connections are accepted and never answered
        nextAnon: 1,
        mediaState: { queue: [], now_playing: null },
        colorResponse: null,
        commandResponses: Object.create(null),
        arenaReplies: null,        // what an ingress-delivered arena-command returns as sender-only replies
        seenTokens: [],
        requests: [],              // every path Chat called, in order
    };
    let banVersion = 1;
    live.addBan = (row) => { live.bans.push({ id: live.bans.length + 1, stream_id: null, user_id: null, ip_address: null, anon_id: null, expires_at: null, ...row }); banVersion++; };
    live.clearBans = () => { live.bans = []; banVersion++; };

    const verify = (req, cap) => {
        const auth = String(req.headers.authorization || '');
        if (!auth.startsWith('Bearer ')) return 'no token';
        const r = serviceAuth.verifyServiceToken(auth.slice(7), { publicKey: keys.publicKey, issuer: ISS, audience: 'openvibe.live' });
        if (!r.ok) return r.code;
        if (!r.claims.cap.includes(cap)) return `missing ${cap}`;
        live.seenTokens.push(r.claims.sub);
        return null;
    };
    const liveServer = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://live');
        const p = url.pathname;
        const body = req.method === 'POST' ? await readBody(req) : {};
        live.requests.push(p);
        const send = (status, data) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)); };
        if (live.down) { req.socket.destroy(); return; }
        if (live.hang) { live.hung = (live.hung || 0) + 1; return; }
        if (p.startsWith('/internal/chat-context/')) {
            const bad = verify(req, 'live.chat_context.read');
            if (bad) return send(401, { error: bad });
            const q = p.slice('/internal/chat-context'.length);
            const pageOf = (map) => { const after = parseInt(url.searchParams.get('after_id') || '0', 10); const lim = parseInt(url.searchParams.get('limit') || '1000', 10); return [...map.values()].filter((r) => r.id > after).sort((a, b) => a.id - b.id).slice(0, lim); };
            let m;
            if (q === '/auth') {
                const t = live.tokens.get(body.token);
                if (!t) return send(200, { user: null, reason: 'invalid' });
                const u = live.users.get(t.userId);
                return send(200, { user: { ...u, auth_source: t.apiScopes ? 'api_token' : 'network', ...(t.apiScopes ? { scopes: t.apiScopes } : {}) }, expires_at: new Date(Date.now() + 3600e3).toISOString() });
            }
            if (q === '/users') {
                const rows = pageOf(live.users).map((row) => ({ ...row }));
                if (live.onUserPage) await live.onUserPage(rows, url);
                return send(200, { rows });
            }
            if (q === '/users/lookup') {
                const out = [];
                for (const id of body.ids || []) if (live.users.has(id)) out.push(live.users.get(id));
                for (const n of body.usernames || []) { const u = [...live.users.values()].find((x) => x.username.toLowerCase() === String(n).toLowerCase()); if (u) out.push(u); }
                return send(200, { users: out });
            }
            if ((m = /^\/users\/(\d+)\/follows$/.exec(q))) return send(200, { streamer_ids: live.follows.get(Number(m[1])) || [] });
            if (q === '/subscriber') {
                if (live.subscriberDown) return send(503, { error: 'subscription lookup failed' });
                const u = Number(url.searchParams.get('user_id')), st = Number(url.searchParams.get('streamer_id'));
                if (!u || !st) return send(400, { error: 'user_id (or subject) and streamer_id required' });
                return send(200, { subscriber: live.subscribers.has(`${u}|${st}`), user_id: u, streamer_id: st });
            }
            if (q === '/users/profile') {
                const n = url.searchParams.get('username');
                const u = [...live.users.values()].find((x) => x.username.toLowerCase() === String(n).toLowerCase());
                if (!u) return send(404, { error: 'User not found' });
                return send(200, { id: u.id, username: u.username, display_name: u.display_name, messageCount: 0, followerCount: 0, followingCount: 0, ...(Number(url.searchParams.get('viewer_id')) === u.id ? { last_seen: 'x' } : {}) });
            }
            const withPublic = (s) => ({ ...s });
            if (q === '/streams') return send(200, { rows: pageOf(live.streams).map(withPublic) });
            if (q === '/streams/active') {
                // The snapshot is taken as the read arrives; a test may hold the answer (live.activeHold(rows), awaited) to
                // see what a read that began before a stream went live leaves behind.
                const rows = [...live.streams.values()].filter((s) => s.is_live).map(withPublic);
                if (live.activeHold) await live.activeHold(rows);
                return send(200, { rows });
            }
            if ((m = /^\/streams\/(\d+)$/.exec(q))) {
                const s = live.streams.get(Number(m[1]));
                if (!s) return send(200, { stream: null });
                return send(200, { stream: { ...s }, owner: live.users.get(s.user_id) || null, managed_stream: s.managed_stream_id ? live.managed.get(s.managed_stream_id) || null : null, channel: s.channel_id ? live.channels.get(s.channel_id) : [...live.channels.values()].find((c) => c.user_id === s.user_id) || null });
            }
            if (q === '/managed-streams') return send(200, { rows: pageOf(live.managed) });
            if (q === '/channels') return send(200, { rows: pageOf(live.channels) });
            if ((m = /^\/channels\/by-user\/(\d+)$/.exec(q))) return send(200, { channel: [...live.channels.values()].find((c) => c.user_id === Number(m[1])) || null });
            if ((m = /^\/channels\/(\d+)\/policy$/.exec(q))) {
                const id = Number(m[1]);
                const pol = live.policies.get(id) || {};
                return send(200, { channel: live.channels.get(id) || null, settings: pol.settings || null, moderator_ids: pol.moderator_ids || [], language: pol.language || 'en' });
            }
            if ((m = /^\/channels\/(\d+)\/approved-ip$/.exec(q))) return send(200, { approved: live.approved.has(`${m[1]}|${url.searchParams.get('ip')}`) });
            if (q === '/bans') {
                const version = String(banVersion);
                if (url.searchParams.get('version') === version) return send(200, { version, unchanged: true });
                return send(200, { version, bans: live.bans });
            }
            if (q === '/decor') {
                // A test may hold a decor read (Live slow) or fail it (Live erring): live.onDecor(ids) → 'fail' | anything.
                if (live.onDecor && (await live.onDecor((body.user_ids || []).map(Number))) === 'fail') return send(503, { error: 'decor unavailable' });
                const decor = {};
                for (const id of body.user_ids || []) decor[id] = live.decor.get(Number(id)) || { cosmetic: {}, tag: null };
                if (live.decorHold) await live.decorHold(decor);
                return send(200, { decor });
            }
            if (q === '/settings') return send(200, { settings: live.settings });
            if ((m = /^\/anon\/(\d+)$/.exec(q))) { const hit = [...live.anon.values()].find((a) => a.num === Number(m[1])); return send(200, { first_seen: hit ? hit.first_seen : null }); }
            if (q === '/anon-first-seen') { const hit = live.anon.get(url.searchParams.get('ip')); return send(200, { first_seen: hit ? hit.first_seen : null }); }
            if ((m = /^\/tts-audio\/(.+)$/.exec(q))) {
                if (m[1] === 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.mp3') { res.setHeader('Content-Type', 'audio/mpeg'); return res.end(Buffer.from('ID3live')); }
                return send(404, { error: 'No such clip' });
            }
            return send(404, { error: `no context ${q}` });
        }
        if (p.startsWith('/internal/live-now/')) {
            if (!live.liveNow) return send(404, { error: 'not found' });
            const bad = verify(req, 'live.live_now.read');
            if (bad) return send(403, { error: bad });
            const a = live.liveNow.get(decodeURIComponent(p.slice('/internal/live-now/'.length)));
            return send(200, { openvibe: false, twitch: null, kick: null, youtube: null, since: null, ...(a || {}) });
        }
        if (p.startsWith('/internal/chat-effects/')) {
            const name = p.slice('/internal/chat-effects/'.length);
            const bad = verify(req, 'live.chat_effects.write');
            if (bad) return send(401, { error: bad });
            live.effects.push({ name, body });
            const override = live.commandResponses[name === 'media-queue' ? name + ':' + body.op : name];
            if (override?.disconnect) { req.socket.destroy(); return; }
            if (override) return send(override.status, override.body);
            switch (name) {
                case 'anon': {
                    if (!live.anon.has(body.ip)) live.anon.set(body.ip, { num: live.nextAnon++, first_seen: sqliteNow(-2 * 86400e3) });
                    const a = live.anon.get(body.ip);
                    return send(200, { anon_number: a.num, first_seen: a.first_seen });
                }
                case 'ban': {
                    const actor = live.users.get(body.actor_user_id);
                    if (!actor) return send(403, { error: 'You do not have permission.' });
                    if (body.action === 'unban') { live.bans = live.bans.filter((b) => !(b.user_id === body.user_id && (b.stream_id === body.stream_id || b.stream_id == null))); banVersion++; return send(200, { ok: true }); }
                    live.addBan({ stream_id: body.stream_id || null, user_id: body.user_id || null, ip_address: body.ip_address || null, anon_id: body.anon_id || null, expires_at: body.expires_at || null });
                    return send(200, { ok: true });
                }
                case 'chat-message': return send(200, { coin: body.award ? { coins: 5, total: 105, streamerId: live.streams.get(body.stream_id)?.user_id || null } : null });
                case 'user-color': {
                    if (live.colorResponse) return send(live.colorResponse.status, live.colorResponse.body);
                    const u = live.users.get(body.user_id);
                    if (u) u.profile_color = body.color;
                    return send(200, { ok: true });
                }
                case 'channel-settings': { const pol = live.policies.get(body.channel_id) || {}; pol.settings = { ...(pol.settings || {}), ...body.fields }; live.policies.set(body.channel_id, pol); return send(200, { ok: true }); }
                case 'paste': return send(200, { paste: { slug: 'abc123' } });
                case 'translate': return send(200, { translation: null });
                case 'ai/mod-command': return send(200, { reply: `AI viewers: ${(body.args || []).join(' ')} ok` });
                case 'arena-command': {
                    const replies = Array.isArray(live.arenaReplies) ? live.arenaReplies : [];
                    return send(200, replies.length ? { handled: true, replies } : { handled: true });
                }
                case 'media-queue':
                    if (body.op === 'add') {
                        if (!body.input) return send(400, { error: 'Give me a link to queue.' });
                        return send(200, { request: { id: 314, username: body.username, title: 'A Video', duration_seconds: 65, cost: 25 } });
                    }
                    if (body.op === 'state') return send(200, { state: live.mediaState });
                    if (body.op === 'skip') return send(200, { ended: live.mediaState.now_playing, next: live.mediaState.queue[0] || null });
                    return send(400, { error: 'unknown op' });
                // Live forwards a robot command to the channel's OpenVibe.Bot robot as the viewer: the stub says who it was asked as.
                case 'hardware': {
                    // A test may say what Live answers ({ status, body } or { status, raw }: a failing or garbled Live).
                    const told = typeof live.hardwareAnswer === 'function' ? await live.hardwareAnswer(body) : null;
                    if (told) { res.statusCode = told.status; res.setHeader('Content-Type', told.raw != null ? 'text/html' : 'application/json'); return res.end(told.raw != null ? told.raw : JSON.stringify(told.body)); }
                    // The robot's line (11-23): Live answers in words, a person signed in or not.
                    if (body.command === 'button:drive') {
                        return send(200, body.from_subject ? { ok: true, result: 'join', message: 'You are #2 in line for the robot.' }
                            : { ok: false, reason: 'login_required', message: 'Sign in to take a turn driving the robot.' });
                    }
                    // The robot camera's words (plan 177): Live's refusal is in words; a done look has none.
                    if (body.command === 'button:lookleft') {
                        return send(200, body.from_subject ? { ok: false, reason: 'bot.not_your_turn', message: 'It is not your turn at the robot yet.' }
                            : { ok: false, reason: 'login_required', message: 'Sign in to drive the robot.' });
                    }
                    if (body.command === 'button:lookup') return send(200, { ok: true, result: 'ack' });
                    // The robot's stage (12-03): a poll's answer word is the stage's, said in words.
                    if (body.command === 'button:algae') return send(200, { ok: true, result: 'stage', message: 'You voted Algae wafer.' });
                    return send(200, { ok: false, reason: 'no_robot', message: `No robot here (asked as ${body.from_subject || 'nobody'}, user ${body.from_user_id || '-'}).` });
                }
                // A TTS clip for the channel's robot speaker (12-02): a test says what Live answers; no robot by default.
                case 'robot-speech': return send(200, live.robotSpeech ? live.robotSpeech(body) : { ok: false, reason: 'no_robot' });
                case 'bench-vote': return send(200, { ok: true, message: 'Your Bench vote is counted.' });
                case 'ensure-channel': {
                    let ch = [...live.channels.values()].find((c) => c.user_id === body.user_id);
                    if (!ch) { ch = { id: 100 + live.channels.size, user_id: body.user_id, title: 'New Channel' }; live.channels.set(ch.id, ch); }
                    return send(200, { channel: ch });
                }
                case 'site-settings': Object.assign(live.settings, body.settings || {}); return send(200, { ok: true, updated: Object.keys(body.settings || {}).length });
                default: return send(200, { ok: true });
            }
        }
        send(404, { error: 'not found' });
    });

    const listen = (s) => new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)));
    // The stub runs in the test's own process: while a long query holds the event loop, its 5 s idle close could cut a
    // kept-alive socket just as Chat sends on it (ECONNRESET, a "Network down" the test never staged). Only the client
    // closes idle sockets here.
    network.keepAliveTimeout = 0;
    const networkPort = await listen(network);
    const livePort = await listen(liveServer);

    Object.assign(process.env, {
        NODE_ENV: 'test',
        PORT: '0',
        HOST: '127.0.0.1',
        BASE_URL: 'https://openvibe.live',
        TRUST_PROXY: '2',
        CHAT_CACHE_DIR: path.join(tmp, 'cache'),
        SOUNDS_PATH: path.join(tmp, 'sounds'),
        OV_NETWORK_URL: ISS,
        OV_NETWORK_INTERNAL_URL: `http://127.0.0.1:${networkPort}`,
        OV_NETWORK_PUBLIC_KEY: path.join(tmp, 'network.pem'),
        OV_OAUTH_CLIENT_ID: 'chat',
        OV_OAUTH_CLIENT_SECRET: 'chat-secret',
        OV_LIVE_INTERNAL_URL: `http://127.0.0.1:${livePort}`,
        EVENTS_URL: '',
        ...env,
    });

    const h = {
        tmp, keys, live, network, liveServer, tokenRequests, serviceToken, ISS, netModules, netPresence, netTerms,
        consent: netConsent,
        aiTraining: netAiTraining,
        /** What the Network answers for a person's unread count (null: it does not answer). */
        setNetUnread(n) { netUnread = n; },   // a count, null (404), or { raw } (200 with that body)
        /** The term registry the stub Network serves at GET /api/v1/terms. */
        setTerms(doc) { netTerms.doc = doc; },
        netIdentity,
        netFriends,
        netChatters,
        netLinked,
        userSeq: 0,
        /** Add a Live user (projection row) with a browser token; returns { id, token, ...row }. */
        addUser(username, { role = 'user', subject = null, created_at = sqliteNow(-30 * 86400e3), apiScopes = null, is_owner = 0, display_name = null } = {}) {
            const id = 1000 + (++h.userSeq);
            const row = { id, username, display_name: display_name || username.charAt(0).toUpperCase() + username.slice(1), avatar_url: null, profile_color: '#8b5cf6', role, is_banned: 0, ban_reason: null, is_owner, created_at, subject_id: subject };
            live.users.set(id, row);
            if (subject) netFriends.names.set(subject, { username, display_name: row.display_name });
            const token = `tok-${username}-${crypto.randomBytes(4).toString('hex')}`;
            live.tokens.set(token, { userId: id, apiScopes });
            return { ...row, token };
        },
        addChannel(userId, { moderators = [], settings = null } = {}) {
            const id = 10 + live.channels.size;
            live.channels.set(id, { id, user_id: userId, title: 'Channel' });
            live.policies.set(id, { settings, moderator_ids: moderators });
            return id;
        },
        /** Write the channel's own moderation settings row (the six chat tables are Chat's; C-04). */
        async setChannelSettings(channelId, settings) {
            const d = h.db.getDb();
            await d.prepare('DELETE FROM channel_moderation_settings WHERE channel_id = ?').run(Number(channelId));
            if (settings) {
                const keys = Object.keys(settings).filter((k) => /^[a-z_]+$/.test(k));
                await d.prepare(`INSERT INTO channel_moderation_settings (channel_id, ${keys.join(', ')}) VALUES (?, ${keys.map(() => '?').join(', ')})`).run(Number(channelId), ...keys.map((k) => settings[k]));
            }
            await h.ctx.invalidateChannel(Number(channelId));
        },
        addStream(userId, channelId, { title = 'Live now', is_live = 1, managed = null, broadcast_id = null } = {}) {
            const id = 500 + live.streams.size;
            if (managed) live.managed.set(managed.id, { user_id: userId, sort_order: 0, created_at: sqliteNow(), ...managed });
            live.streams.set(id, { id, user_id: userId, channel_id: channelId, managed_stream_id: managed ? managed.id : null, title, is_live, started_at: sqliteNow(-3600e3), ended_at: null, created_at: sqliteNow(-3600e3), broadcast_id });
            return id;
        },
    };

    const index = require('../server/index');
    const started = await index.start();
    h.server = started.server;
    h.eventsRelay = started.relay;
    h.eventsConsumer = started.events;
    h.subscriptions = started.subscriptions;
    h.shutdown = started.shutdown;
    h.port = started.server.address().port;
    h.base = `http://127.0.0.1:${h.port}`;
    h.db = require('../server/db/database');
    h.ctx = require('../server/live-context');
    h.chatServer = require('../server/chat/chat-server');
    h.clockOffset = 0;
    h.chatServer._testNow = () => Date.now() + h.clockOffset;
    h.advance = (ms) => { h.clockOffset += Number(ms) || 0; };
    h.sockets = new Set();
    h.settle = (...recipients) => settleSocketWork(h.sockets, () => h.chatServer._testWaitIdle(), recipients);
    h.tick = async (ms = 1100) => { await h.settle(); h.clockOffset += Number(ms) || 0; };
    h.waitFor = async (pred, label = 'condition') => {
        const deadline = Date.now() + 2000;
        while (!pred()) {
            if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
            await new Promise((r) => setImmediate(r));
        }
    };

    h.http = async (method, p, { token, body, headers = {}, raw } = {}) => {
        const res = await fetch(`${h.base}${p}`, {
            method,
            headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
            body: raw !== undefined ? raw : (body !== undefined ? JSON.stringify(body) : undefined),
        });
        const text = await res.text();
        let json = null; try { json = JSON.parse(text); } catch { /* */ }
        return { status: res.status, body: json, text, headers: res.headers };
    };

    const WebSocket = require('ws');
    /** Open /ws/chat with a bearer or session cookie (through nginx: the address arrives in CF-Connecting-IP). */
    h.ws = ({ ip = '203.0.113.10', token = null, bearer = null, cookie = null, stream = null, origin = 'https://openvibe.live', query = '' } = {}) => new Promise((resolve, reject) => {
        const qs = new URLSearchParams();
        if (stream) qs.set('stream', stream);
        const url = `ws://127.0.0.1:${h.port}/ws/chat${qs.toString() ? `?${qs}` : ''}${query}`;
        const ws = new WebSocket(url, { headers: { 'cf-connecting-ip': ip, origin, ...(bearer || token ? { authorization: `Bearer ${bearer || token}` } : {}), ...(cookie ? { cookie } : {}) } });
        const all = [];
        const waiters = [];
        const barriers = new Map();
        let barrierSeq = 0;
        const finishBarrier = (id, err) => {
            const b = barriers.get(id);
            if (!b) return;
            barriers.delete(id);
            clearTimeout(b.timer);
            if (err) b.reject(err); else b.resolve();
        };
        ws.on('message', (d) => {
            let m; try { m = JSON.parse(d.toString()); } catch { return; }
            if (m && m.type === '__test_barrier') {
                finishBarrier(m.id);
                return;
            }
            all.push(m);
            for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(m); }
        });
        ws.all = all;
        ws._dirty = false;
        ws._barrier = () => {
            if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('socket is not open for processing barrier'));
            return new Promise((resolve, reject) => {
                const id = ++barrierSeq;
                const timer = setTimeout(() => finishBarrier(id, new Error('timed out waiting for processing barrier')), 2000);
                barriers.set(id, { resolve, reject, timer });
                ws._dirty = false;
                ws.send(JSON.stringify({ type: '__test_barrier_probe', id }), (err) => { if (err) finishBarrier(id, err); });
            });
        };
        ws.quiet = async (pred) => { await h.settle(ws); return !all.some(pred); };
        ws.next = (pred, ms = 3000) => {
            const hit = all.find((m) => pred(m) && !m.__taken);
            if (hit) { hit.__taken = true; return Promise.resolve(hit); }
            return new Promise((res, rej) => {
                const w = { pred: (m) => { if (pred(m)) { m.__taken = true; return true; } return false; }, resolve: res };
                w.timer = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error(`timed out waiting (got: ${JSON.stringify(all.map((x) => [x.type, x.message]).slice(-12))})`)); }, ms);
                waiters.push(w);
            });
        };
        ws.none = async (pred, ms) => { await new Promise((r) => setTimeout(r, ms === undefined ? 300 : ms)); return !all.some(pred); };
        ws.sendJson = (o) => { ws._dirty = true; ws.send(JSON.stringify(o)); };
        ws.on('open', () => { h.sockets.add(ws); resolve(ws); });
        ws.on('close', () => {
            h.sockets.delete(ws);
            for (const id of barriers.keys()) finishBarrier(id, new Error('socket closed before processing barrier'));
        });
        ws.on('error', (e) => reject(e));
        ws.on('unexpected-response', (req, res) => reject(new Error(`upgrade refused ${res.statusCode}`)));
    });
    /** Whether an upgrade is refused (socket destroyed). */
    h.wsRefused = (opts) => h.ws(opts).then((ws) => new Promise((r) => { const t = setTimeout(() => { ws.close(); r(false); }, 300); ws.on('close', () => { clearTimeout(t); r(true); }); }), () => true);

    /**
     * Restart tests: stop the in-process Chat (the stubs and the data directory stay), then run
     * Chat as its own process — `node server/index.js` on the same database and a fixed port — so
     * a restart is a real SIGTERM and a new process. h.port/h.base follow the child.
     */
    h.detach = async () => {
        try { await h.chatServer.close(); } catch { /* */ }
        try { h.ctx.stop(); h.eventsRelay.stop(); } catch { /* */ }
        await new Promise((r) => h.server.close(() => r()));
        try { await h.db.close(); } catch { /* */ }
        h.children = [];
    };
    /** The environment a process this test spawns needs to reach the same database (a script, a second Chat). */
    h.childDbEnv = async () => (globalThis.__ovChatTestChildEnv ? await globalThis.__ovChatTestChildEnv() : {});
    h.freePort = require('./helpers/free-port').freePort;
    // port 0 (or none): the system picks a free one as the child listens (no window in which another test's server takes
    // it); child.port says which. Ready means this child said it listens on that port: test files run side by side, and a
    // /health answer alone may come from another file's Chat that holds the port (this child then dies of EADDRINUSE).
    h.spawnChat = async ({ port = 0, env = {} } = {}) => {
        const { spawn } = require('child_process');
        // The same database as this process (test/helpers/pg-preload.mjs): the run's schema, or this PGlite over a socket.
        const dbEnv = await h.childDbEnv();
        const child = spawn(process.execPath, [path.join(__dirname, '..', 'server', 'index.js')], {
            cwd: path.join(__dirname, '..'),
            env: { ...process.env, ...dbEnv, PORT: String(port), ...env },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.log = '';
        child.stdout.on('data', (c) => { child.log += c; });
        child.stderr.on('data', (c) => { child.log += c; });
        child.exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
        h.children.push(child);
        const listening = () => {
            const m = /\[Chat\] listening on http:\/\/127\.0\.0\.1:(\d+) /.exec(child.log);
            return m && (!port || Number(m[1]) === port) ? Number(m[1]) : null;
        };
        const until = Date.now() + 20000;
        for (;;) {
            if (child.exitCode != null || child.signalCode != null || Date.now() > until) throw new Error(`Chat did not start:\n${child.log}`);
            const own = listening();
            if (own) {
                try { const r = await fetch(`http://127.0.0.1:${own}/health`); if (r.ok) { child.port = own; break; } } catch { /* not up yet */ }
            }
            await new Promise((r) => setTimeout(r, 100));
        }
        h.port = child.port;
        h.base = `http://127.0.0.1:${child.port}`;
        return child;
    };
    /** SIGTERM a spawned Chat and wait for it to exit. */
    h.stopChat = async (child) => {
        child.kill('SIGTERM');
        const r = await Promise.race([child.exited, new Promise((res) => setTimeout(() => res(null), 8000))]);
        if (!r) { child.kill('SIGKILL'); await child.exited; }
        return r;
    };

    h.close = async () => {
        for (const c of h.children || []) { if (c.exitCode == null && c.signalCode == null) { c.kill('SIGKILL'); await c.exited; } }
        try { await h.chatServer.close(); } catch { /* */ }
        try { h.ctx.stop(); h.eventsRelay.stop(); h.eventsConsumer.stop(); h.subscriptions.stop(); } catch { /* */ }
        await new Promise((r) => h.server.close(() => r()));
        network.close(); liveServer.close(); if (liveServer.closeAllConnections) liveServer.closeAllConnections();
        try { await h.db.close(); } catch { /* */ }
        fs.rmSync(tmp, { recursive: true, force: true });
    };
    h.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    h.sqliteNow = sqliteNow;
    return h;
}

/** Tiny runner: named steps, stop at the first failure, exit code for test/run.js. */
function suite(name) {
    const steps = [];
    const t = (label, fn) => steps.push({ label, fn });
    let started = false;
    // A file that never calls t.run() is run anyway: seven did not (presence, activity, sign-in pages …) and counted as passed without
    // checking anything until 2026-12-06.
    process.once('beforeExit', () => { if (!started && steps.length) t.run(); });
    t.run = async (cleanup) => {
        started = true;
        let failed = 0;
        for (const s of steps) {
            try { await s.fn(); process.stdout.write(`  ✓ ${s.label}\n`); } catch (err) { failed++; process.stdout.write(`  ✗ ${s.label}\n${err && err.stack || err}\n`); break; }
        }
        try { if (cleanup) await cleanup(); } catch { /* */ }
        try { if (globalThis.__ovChatTestDbClose) await globalThis.__ovChatTestDbClose(); } catch { /* */ }
        process.stdout.write(`${name}: ${failed ? 'FAILED' : `${steps.length} checks passed`}\n`);
        process.exit(failed ? 1 : 0);
    };
    return t;
}

module.exports = { boot, suite, sqliteNow, b64url, settleSocketWork };
