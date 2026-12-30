/**
 * OpenVibe.Chat — Voice Channel WebSocket Server (/ws/call)
 *
 * Moved from OpenVibe.Live server/streaming/call-server.js (roadmap WS-I task 1) with the same
 * protocol: query parameters, every message type and payload, the limits (8 participants, 3 sockets
 * per address, the kick cooldown, per-channel bans), the permanent 'public' lobby, stream-linked and
 * temporary channels and the inactivity cleanup are Live's. What changed is only where Live-owned
 * data comes from — accounts, streams and cosmetics are read through ../live-context.js, the chat
 * pushes (the voice-channel list, call invites) go through Chat's own chat server — that sign-in is
 * Chat's cached token resolution (so a socket's setup is async; messages that arrive meanwhile wait,
 * in order), and that every call is a row of `calls` (./lifecycle.js).
 *
 * Discord-style voice/video channels accessible from the Chat tab.
 * Uses full-mesh WebRTC peer connections (each participant ↔ every other).
 * Relay-only signaling; media goes through TURN, not this server.
 *
 * A permanent "Public" lobby channel always exists. Users can create
 * temporary channels. Stream-linked channels are auto-created when a
 * streamer enables voice on their stream (Live asks: POST /internal/calls/stream-channel).
 *
 * WebSocket path: /ws/call?channelId=<id> (session cookie or Authorization bearer)
 *
 * Channel modes:
 *   'mic'      — Microphone only
 *   'mic+cam'  — Mic + optional camera
 *   'cam+mic'  — Both mic and camera
 *
 * Call rooms (roadmap WS-I task 4, ../rooms/rooms.js): a room of kind `call` has the channel
 * `room-<slug>`, made when someone first connects to it and kept (permanent) while the room exists.
 * The room decides who is in: a person who may not read the room is refused (a private room looks
 * missing), blocked people are refused, and the room's roles decide who talks: owner, mods and
 * speakers talk; participants, viewers and people without a role (public rooms, anonymous too) join
 * listen-only — force-muted with the camera forced off, and their own unmute is ignored. The room's
 * owner and mods (and chat staff) moderate the call. A role change reaches the call at once
 * (applyRoomAccess: a `room-role` frame, then the force-mute state); a ban in the call also blocks the
 * person in the room. Room channels are not in the voice-channel list (Live's sidebar): openvibe.chat
 * lists rooms. Signalling only: media is peer to peer, so listen-only is enforced by the clients
 * honouring force-mute (as for every force-mute here), and every peer sees who may talk.
 */
'use strict';

const { cleanCandidate, cleanSdp } = require('./relay-signaling');
const WebSocket = require('ws');
const config = require('../config');
const ctx = require('../live-context');
const { extractWsToken, authenticateWs, apiTokenAllowsSocket, apiTokenSocketCheck, isApiTokenUser } = require('../auth/auth');
const permissions = require('../auth/permissions');
const chatServer = require('../chat/chat-server');
const guestLabels = require('../chat/guest-labels');
const lifecycle = require('./lifecycle');
const rooms = require('../rooms/rooms');
const { ids } = require('openvibe-contracts');
// Cosmetics are Live's (monetization/cosmetics); read through live-context, warmed when a socket joins.
const cosmetics = { getCosmeticProfile: (userId) => ctx.getCosmeticProfile(userId) };

const WS_HEARTBEAT_MS = 30000;
const MAX_PARTICIPANTS = 8;
const MAX_SOCKETS_PER_IP = 3;          // one household in one channel; never one host filling it
const MAX_EARLY_MESSAGES = 200;       // pre-admission buffer cap; past it the socket is closed (same as the 200/s rate limit)
const FIRST_TOKEN_WAIT_MS = 1000;    // how long a refused anonymous socket waits for its auth-update
const KICK_COOLDOWN_MS = 60 * 1000;
const PUBLIC_CHANNEL_ID = 'public';
const MODES = ['mic', 'mic+cam', 'cam+mic'];
const ROOM_CHANNEL = /^room-([a-z0-9](?:[a-z0-9-]{1,30}[a-z0-9]))$/;
// A support call (server/inbox/inbox.js startCall): `support-<conversation id>`, open while one of the inbox's people
// keeps it; the inbox's people join as themselves, the visitor with their visitor token (a support-visitor message).
const SUPPORT_CHANNEL = /^support-(cnv_[0-9A-HJKMNP-TV-Z]{26})$/;
const SUPPORT_MAX = 4;
// An hbt_ API token on /ws/call does what its scopes say, as on /ws/chat (auth.js apiTokenSocketCheck): `read` or `chat`
// joins a call and sees who is in it; everything a participant does in it (signalling, mute, camera, speaking, and the
// moderation steps) needs `chat`. The token a socket signed in with (client → token) is kept off the client object.
const CALL_TOKENS = new WeakMap();
const TOKEN_CALL_SENDS = new Set(['offer', 'answer', 'ice-candidate', 'mute', 'camera-off', 'speaking', 'force-mute', 'force-camera-off', 'kick', 'ban', 'unban', 'end-call', 'end-channel']);
const TOKEN_REFUSALS = {
    read: 'This API token cannot join calls. It needs the read or chat scope.',
    send: 'This API token cannot take part in calls. It needs the chat scope.',
    gone: 'This API token no longer works, so nothing was sent.',
};
const TOKEN_REFUSED_CLOSE = 4003;

class CallServer {
    constructor() {
        this.wss = null;
        /** channelId → Map<peerId, clientInfo> */
        this.rooms = new Map();
        /** ws → { channelId, peerId } */
        this.clients = new Map();
        /** channelId → Set<userId> */
        this.callBans = new Map();
        /** channelId → channel metadata { id, name, mode, createdBy, streamId?, permanent, createdAt, maxParticipants } */
        this.channels = new Map();
        this._nextPeerId = 1;
        this._heartbeatInterval = null;
        this._inactivityTimer = null;
        /** `${channelId}:${identity}` → until (ms): a kicked participant waits before rejoining */
        this.kickCooldown = new Map();
        this._notifyTimer = null;

        // Seed the permanent Public channel
        this.channels.set(PUBLIC_CHANNEL_ID, {
            id: PUBLIC_CHANNEL_ID, name: 'Public', mode: 'mic+cam', createdBy: null,
            streamId: null, permanent: true, createdAt: Date.now(), maxParticipants: MAX_PARTICIPANTS,
        });
    }

    async init(server) {
        this.wss = new WebSocket.Server({ noServer: true, maxPayload: 256 * 1024, perMessageDeflate: false });
        if (this._heartbeatInterval) clearInterval(this._heartbeatInterval);
        this._heartbeatInterval = setInterval(() => {
            if (!this.wss) return;
            this.wss.clients.forEach((ws) => {
                if (ws.isAlive === false) { try { ws.terminate(); } catch {} return; }
                ws.isAlive = false;
                try { ws.ping(); } catch {}
            });
        }, WS_HEARTBEAT_MS);
        if (this._heartbeatInterval.unref) this._heartbeatInterval.unref();
        this.wss.on('connection', async (ws, req) => await this._handleConnection(ws, req));

        // Cleanup user-created channels that have been empty for over an hour
        if (this._inactivityTimer) clearInterval(this._inactivityTimer);
        this._inactivityTimer = setInterval(async () => await this._cleanupInactiveChannels(), 5 * 60 * 1000);
        if (this._inactivityTimer.unref) this._inactivityTimer.unref();

        // Rooms are memory: calls the previous process left open are over.
        try { await lifecycle.recover(); } catch (err) { console.warn('[Calls] recover failed:', err.message); }

        console.log(`[CallServer] Voice channels initialized (${config.calls.enabled ? 'serving' : 'off: CHAT_CALLS is not set'})`);
        return this.wss;
    }

    async _cleanupInactiveChannels() {
        const ONE_HOUR = 60 * 60 * 1000;
        const now = Date.now();
        for (const [k, until] of this.kickCooldown) if (until <= now) this.kickCooldown.delete(k);
        for (const [channelId, ch] of this.channels) {
            if (ch.permanent || ch.streamId) continue;
            const room = this.rooms.get(channelId);
            const isEmpty = !room || room.size === 0;
            if (isEmpty && ch.lastEmptiedAt && (now - ch.lastEmptiedAt) >= ONE_HOUR) {
                console.log(`[CallServer] Auto-deleting inactive channel "${ch.name}" (${channelId}) — empty for ${Math.round((now - ch.lastEmptiedAt) / 60000)}m`);
                this.channels.delete(channelId);
                this.callBans.delete(channelId);
                await lifecycle.channelClosed(channelId, 'inactive');
            }
        }
    }

    handleUpgrade(req, socket, head) {
        if (!req.url.startsWith('/ws/call')) return false;
        this.wss.handleUpgrade(req, socket, head, (ws) => { this.wss.emit('connection', ws, req); });
        return true;
    }

    /* ── Channel management ──────────────────────────────────── */

    /** Channels a viewer may see: a private call only for its creator, its invitees and staff. */
    async listChannels(viewer = null) {
        const result = [];
        for (const [id, ch] of this.channels) {
            if (ch.roomSlug || ch.support) continue;   // call rooms are listed as rooms (openvibe.chat), support calls in their inbox
            if (ch.private && !await this._canSeePrivate(ch, viewer)) continue;
            // A stream's call is listed with the stream: an unlisted one, one that cannot be read now, or one whose stream
            // Chat's copy does not have yet (the call can start before the row arrives) stays off the list; its viewers reach
            // it from the stream's page (getChannel).
            if (ch.streamId) {
                let listed = false;
                try { listed = await ctx.isStreamListed(ch.streamId, { unknown: false }); } catch (err) { console.warn(`[CallServer] listed check of stream ${ch.streamId}: ${err.message}`); }
                if (!listed) continue;
            }
            const room = this.rooms.get(id);
            const participants = [];
            if (room) { for (const [pid, info] of room) participants.push(this._buildParticipantInfo(pid, info)); }
            result.push({ ...this._publicChannel(ch), participantCount: room ? room.size : 0, participants });
        }
        return result;
    }
    _publicChannel(ch) { const { invited, ...rest } = ch; return rest; }
    async _canSeePrivate(ch, viewer) {
        if (ch.roomSlug) { const room = await this._roomOf(ch.id); return !!room && (await rooms.access(room, viewer)).read; }
        return this._mayEnterPrivate(ch, viewer);
    }
    /** A private call outside call rooms, without awaiting: its creator, the people it invites now, staff. */
    _mayEnterPrivate(ch, viewer) {
        if (!ch.private) return true;
        if (!viewer) return false;
        if (permissions.can(viewer, 'staff.moderation.calls')) return true;
        return ch.createdBy === viewer.id || !!(ch.invited && ch.invited.has(viewer.id));
    }
    /**
     * The caller rings someone on their own call again: the people asked before keep their invite
     * while it still stands (`asked`: user ids whose ring is open or whose answered call goes on) or
     * while they are in the call. A decline, a missed ring or a call that ended no longer lets them
     * see or join it. → the ids dropped.
     */
    keepAskedInvites(channelId, asked) {
        const ch = this.channels.get(channelId);
        if (!ch || !ch.invited) return [];
        const keep = new Set(asked);
        for (const [, info] of this.rooms.get(channelId) || []) if (info.user) keep.add(info.user.id);
        const dropped = [...ch.invited].filter((id) => !keep.has(id));
        for (const id of dropped) ch.invited.delete(id);
        return dropped;
    }
    /**
     * The invitee said no: their invite ends now, not at the caller's next ring, unless they are
     * still asked (`asked`: a newer ring is open, or an answered call goes on) or are in the call.
     * → whether it ended.
     */
    endInvite(channelId, userId, asked = []) {
        const ch = this.channels.get(channelId);
        if (!ch || !ch.invited || !ch.invited.has(userId) || new Set(asked).has(userId)) return false;
        for (const [, info] of this.rooms.get(channelId) || []) if (info.user && info.user.id === userId) return false;
        ch.invited.delete(userId);
        return true;
    }
    /** A caller invited this user to their call (POST /voice-channels/call-user). */
    invite(channelId, userId) {
        const ch = this.channels.get(channelId);
        if (!ch) return false;
        if (!ch.invited) ch.invited = new Set();
        ch.invited.add(userId);
        return true;
    }
    hasInvite(channelId, userId) {
        const ch = this.channels.get(channelId);
        return !!(ch && ch.invited && ch.invited.has(userId));
    }
    /** Debounced "the list changed" for every chat socket (the sidebar used to poll every 4 s). */
    _notifyChannelsChanged() {
        if (this._notifyTimer) return;
        this._notifyTimer = setTimeout(async () => {
            this._notifyTimer = null;
            try { await chatServer.broadcastAll({ type: 'voice-channels', channels: await this.listChannels(null) }); } catch { /* */ }
        }, 400);
        if (this._notifyTimer.unref) this._notifyTimer.unref();
    }

    /** Open a support call for a conversation (one of the inbox's people asked): → the channel id. */
    startSupportCall({ inboxId, inboxName, convId, userId }) {
        const id = `support-${convId}`;
        if (!SUPPORT_CHANNEL.test(id)) throw new Error('not a conversation id');
        if (!this.channels.has(id)) {
            this.channels.set(id, {
                id, name: `${inboxName}: support call`, mode: 'mic', createdBy: userId, streamId: null, permanent: false,
                support: { inboxId, convId }, createdAt: Date.now(), maxParticipants: SUPPORT_MAX,
            });
        }
        return id;
    }

    /** End a conversation's support call: everyone in it is told, the channel goes. → whether there was one. */
    async endSupportCall(convId) {
        const id = `support-${convId}`;
        if (!this.channels.has(id)) return false;
        await this.endCall(id, 'closed');
        this.channels.delete(id);
        this.callBans.delete(id);
        await lifecycle.channelClosed(id, 'closed').catch(() => {});
        return true;
    }

    /** Whether a conversation has a support call open. */
    supportCallOpen(convId) { return this.channels.has(`support-${convId}`); }

    /**
     * Someone the inbox's owner removed (server/inbox/inbox.js removeMember) leaves the inbox's open support calls at
     * once: told as a kick, and the others see them leave. → how many sockets left.
     */
    supportMemberRemoved(inboxId, userId) {
        let n = 0;
        for (const [channelId, ch] of this.channels) {
            if (!ch.support || ch.support.inboxId !== inboxId) continue;
            for (const [pid, info] of this.rooms.get(channelId) || []) {
                if (info.supportRole !== 'agent' || !info.user || Number(info.user.id) !== Number(userId)) continue;
                n++;
                try { if (info.ws.readyState === WebSocket.OPEN) info.ws.send(JSON.stringify({ type: 'kicked' })); } catch { /* gone */ }
                this._handleDisconnect(info.ws, channelId, pid).catch(() => {});
                try { info.ws.close(); } catch { /* gone */ }
            }
        }
        return n;
    }

    /** The call room behind a `room-<slug>` channel id, or null. */
    async _roomOf(channelId) {
        const m = ROOM_CHANNEL.exec(String(channelId || ''));
        if (!m) return null;
        const room = await rooms.bySlug(m[1]);
        return room && room.kind === 'call' ? room : null;
    }

    /** The channel of a call room, made on first use and named after the room. → channel | null */
    async ensureRoomChannel(channelId) {
        const room = await this._roomOf(channelId);
        if (!room) return null;
        let ch = this.channels.get(channelId);
        if (!ch) {
            ch = {
                id: channelId, name: room.name, mode: 'mic+cam', createdBy: room.owner_id, streamId: null, permanent: true,
                roomSlug: room.slug, createdAt: Date.now(), maxParticipants: MAX_PARTICIPANTS,
            };
            this.channels.set(channelId, ch);
        } else { ch.name = room.name; ch.createdBy = room.owner_id; }
        return ch;
    }

    async getChannel(channelId, viewer = null) {
        const ch = this.channels.get(channelId);
        if (!ch || !await this._canSeePrivate(ch, viewer)) return null;
        const room = this.rooms.get(channelId);
        const participants = [];
        if (room) { for (const [pid, info] of room) participants.push(this._buildParticipantInfo(pid, info)); }
        return { ...this._publicChannel(ch), participantCount: room ? room.size : 0, participants };
    }

    createChannel({ name, mode, createdBy, maxParticipants, isPrivate = false }) {
        // One user-created channel per user
        for (const [, ch] of this.channels) {
            if (!ch.permanent && !ch.streamId && ch.createdBy === createdBy) {
                throw Object.assign(new Error('You already have a voice channel. Delete it first.'), { code: 'CHANNEL_LIMIT' });
            }
        }
        const id = `user-${createdBy}-${Date.now().toString(36)}`;
        const ch = {
            id, name: String(name || 'Voice Channel').slice(0, 40),
            mode: MODES.includes(mode) ? mode : 'mic+cam',
            createdBy, streamId: null, permanent: false, createdAt: Date.now(),
            maxParticipants: Math.min(Math.max(Number(maxParticipants) || MAX_PARTICIPANTS, 2), MAX_PARTICIPANTS),
            lastEmptiedAt: Date.now(), // starts empty; inactivity timer tracks from creation
            private: !!isPrivate,
        };
        this.channels.set(id, ch);
        this._notifyChannelsChanged();
        return this._publicChannel(ch);
    }

    /** Live's go-live / call-mode hook. `stream` is the stream row when the caller has it (its title). */
    async createStreamChannel(streamId, mode, streamerId, stream = null) {
        const id = `stream-${streamId}`;
        const existing = this.channels.get(id);
        if (existing) { const old = existing.mode; existing.mode = mode; if (old !== mode) await this.endCall(id); return existing; }
        if (!stream) stream = await ctx.getStreamById(streamId);
        const ch = {
            id, name: stream ? (stream.title || `Stream ${streamId}`) : `Stream ${streamId}`,
            mode: MODES.includes(mode) ? mode : 'mic',
            createdBy: streamerId, streamId, permanent: false, createdAt: Date.now(), maxParticipants: MAX_PARTICIPANTS,
        };
        this.channels.set(id, ch);
        return ch;
    }

    async removeStreamChannel(streamId) {
        const id = `stream-${streamId}`;
        const had = this.channels.has(id);
        await this.endCall(id, 'stream_ended');
        this.channels.delete(id);
        this.callBans.delete(id);
        await lifecycle.channelClosed(id, 'stream_ended');
        return had;
    }

    /** `user` is the requester (Live passed an id and looked the account up; Chat's routes have it). */
    async deleteChannel(channelId, user) {
        const ch = this.channels.get(channelId);
        if (!ch || ch.permanent || !user) return false;
        if (ch.createdBy !== user.id) {
            if (!permissions.can(user, 'staff.moderation.calls')) return false;
        }
        await this.endCall(channelId, 'closed');
        this.channels.delete(channelId);
        this.callBans.delete(channelId);
        await lifecycle.channelClosed(channelId, 'closed');
        this._notifyChannelsChanged();
        return true;
    }

    /* ── WebRTC signaling ──────────────────────────────────────── */

    _generatePeerId() { return `call-peer-${this._nextPeerId++}-${Date.now().toString(36)}`; }

    _buildParticipantInfo(peerId, info) {
        let cosmeticProfile = {};
        // From live-context's decor cache (warmed at join, refreshed in the background).
        if (info.user?.id) { try { cosmeticProfile = cosmetics.getCosmeticProfile(info.user.id) || {}; } catch {} }
        return {
            peerId, username: info.user ? info.user.username : null,
            // With guest labels on (guest-labels.js), a guest is the label for this call today, never its anon id.
            anonId: guestLabels.enabled() ? null : (info.anonId || null),
            displayName: info.supportName || (info.user ? (info.user.display_name || info.user.username) : guestLabels.callNameOf(info.anonId, info.channelId)),
            userId: info.user ? info.user.id : null,
            // The person's Network subject (plan 06 ID-02), so lists of who is in link and picture them by it, not by a
            // handle a rename can hand to someone else. None for a guest, an account without one, or someone in the
            // call under a support name (their own account stays out of sight).
            subject: !info.supportName && info.user && ids.isSubjectId('user', info.user.subject_id) ? info.user.subject_id : null,
            avatarUrl: info.user ? info.user.avatar_url : null,
            profileColor: info.user ? info.user.profile_color : null,
            isChannelCreator: info.isChannelCreator || false,
            isStreamer: info.isStreamer || false,
            muted: info.muted, cameraOff: info.cameraOff,
            forceMuted: info.forceMuted || false, forceCameraOff: info.forceCameraOff || false,
            speaking: info.speaking || false,
            nameFX: cosmeticProfile.nameFX || null, particleFX: cosmeticProfile.particleFX || null, hatFX: cosmeticProfile.hatFX || null, badgeFX: cosmeticProfile.badgeFX || null,
            ...(info.inRoom ? { roomRole: info.roomRole || null, canTalk: !info.listenOnly } : {}),
            ...(info.supportRole ? { supportRole: info.supportRole } : {}),
        };
    }

    async _handleConnection(ws, req) {
        const url = new URL(req.url, 'http://localhost');
        const channelId = url.searchParams.get('channelId') || url.searchParams.get('streamId');
        // A bot's bearer; a browser's socket is anonymous until its auth-update (admission counts it).
        const token = extractWsToken(req);
        // CF-Connecting-IP / X-Forwarded-For only when nginx's peer is Cloudflare (net/client-ip.js), as on /ws/chat.
        const ip = chatServer.getClientIp(req);

        ws.isAlive = true;
        ws.on('pong', () => { ws.isAlive = true; });
        try { ws._socket?.setNoDelay(true); } catch {}

        if (!channelId) { ws.send(JSON.stringify({ type: 'error', message: 'Missing channelId' })); ws.close(); return; }

        // Legacy: bare number → stream-<N>
        const resolvedId = /^\d+$/.test(channelId) ? `stream-${channelId}` : channelId;

        // A browser sends auth-update at open, even while a cold room is still loading.
        // Buffer first frames before any lookup so that admission never loses that identity.
        const early = [];
        let closedEarly = false;
        const onEarlyMessage = (data) => { if (early.length >= MAX_EARLY_MESSAGES) { try { ws.close(1008, 'Too many messages'); } catch {} return; } early.push(data); };
        const onEarlyClose = () => { closedEarly = true; };
        ws.on('message', onEarlyMessage);
        ws.on('close', onEarlyClose);
        ws.on('error', onEarlyClose);
        (async () => {
            if (!this.channels.get(resolvedId)) await this.ensureRoomChannel(resolvedId);
            if (closedEarly || ws.readyState !== WebSocket.OPEN) return;
            const first = this.channels.get(resolvedId);
            if (!first) { ws.send(JSON.stringify({ type: 'error', message: 'Voice channel not found' })); ws.close(); return; }
            let stream = null;
            if (first && first.streamId) stream = await ctx.getStreamById(first.streamId) || await ctx.ensureStream(first.streamId).catch(() => null);
            const user = await authenticateWs(token).catch(() => null);
            if (!user) await chatServer._resolveUnifiedAnonNum(chatServer.normalizeIp(ip)).catch(() => {});
            await ctx.warm({ user, streamId: first && first.streamId ? first.streamId : null, ip }).catch(() => {});
            ws.off('close', onEarlyClose);
            ws.off('error', onEarlyClose);
            if (closedEarly || ws.readyState !== WebSocket.OPEN) return;
            // Messages keep buffering until _admit attaches the socket's handler: none falls in between.
            await this._admit(ws, { resolvedId, ip, user, token, stream, early, stopBuffering: () => ws.off('message', onEarlyMessage) });
        })().catch((err) => {
            console.warn('[Call] connection setup failed:', err.message);
            try { ws.close(1011, 'setup failed'); } catch {}
        });
    }

    /** The rest of Live's _handleConnection, once the socket's identity is known. */
    async _admit(ws, { resolvedId, ip, user, token = null, stream, early, stopBuffering }) {
        // The channel may have gone while the socket signed in.
        const channel = this.channels.get(resolvedId);
        if (!channel) { ws.send(JSON.stringify({ type: 'error', message: 'Voice channel not found' })); ws.close(); return; }

        // If stream-linked, verify stream is live
        if (channel.streamId) {
            if (!stream || Number(stream.id) !== Number(channel.streamId)) stream = await ctx.getStreamById(channel.streamId);
            if (!stream || !stream.is_live) { ws.send(JSON.stringify({ type: 'error', message: 'Stream not live' })); ws.close(); return; }
        }

        // Admission counts the token the client presents in its first message (auth-update) too: a
        // browser's upgrade is anonymous, and a private call or a members-only room must still let it
        // in. A socket refused while anonymous waits briefly for that message.
        // The token the socket's account came from: the upgrade's bearer, or the one its first auth-update presented.
        let userToken = user ? token : null;
        const presentedUser = async (current) => {
            const p = await this._presentedUser(early, current, { withToken: true });
            if (p.token) userToken = p.token;
            return p.user;
        };
        user = await presentedUser(user);
        let admission = await this._admission(channel, resolvedId, user, early);
        if (admission.error) {
            // Admission may have awaited Live while an auth-update arrived in the buffer. A newly
            // presented identity (anonymous upgrade only: auth-update cannot switch an already
            // signed-in socket to another account) gets a second admission attempt.
            const presented = await presentedUser(user);
            if (presented && presented.id !== (user && user.id)) {
                user = presented;
                admission = await this._admission(channel, resolvedId, user, early);
            }
        }
        if (admission.error && !user) {
            await this._firstAuthMessage(ws, FIRST_TOKEN_WAIT_MS);
            if (ws.readyState !== WebSocket.OPEN) return;
            user = await presentedUser(user);
            if (user || channel.support) admission = await this._admission(channel, resolvedId, user, early);
        }
        if (admission.error) { ws.send(JSON.stringify({ type: 'error', message: admission.error })); ws.close(); return; }
        // Joining is reading the call: an API token without `read` or `chat` is refused before it takes a seat.
        if (isApiTokenUser(user) && !apiTokenAllowsSocket(user.scopes, 'read')) {
            ws.send(JSON.stringify({ type: 'error', code: 'token.scope', message: TOKEN_REFUSALS.read, for: 'connect' }));
            ws.close(TOKEN_REFUSED_CLOSE, 'API token scope'); return;
        }
        const roomAccess = admission.roomAccess;
        const listenOnly = !!(roomAccess && !roomAccess.talk);
        const support = admission.support || null;

        const peerId = this._generatePeerId();
        const anonId = user ? null : chatServer.getAnonIdForConnection(ip, resolvedId);
        const identity = user ? `u:${user.id}` : (anonId ? `a:${anonId}` : `ip:${ip}`);
        const cooled = this.kickCooldown.get(`${resolvedId}:${identity}`);
        if (cooled && cooled > Date.now()) { ws.send(JSON.stringify({ type: 'error', message: 'You were removed from this channel; try again in a minute' })); ws.close(); return; }
        const isChannelCreator = user && channel.createdBy === user.id;
        const isStreamer = channel.streamId ? (user && (await ctx.getStreamById(channel.streamId))?.user_id === user.id) : false;
        const canModerate = await this._canModerate(user, resolvedId);

        const bans = this.callBans.get(resolvedId);
        if (bans) {
            const banned = user
                ? bans.has(user.id) || bans.has(`u:${user.id}`)
                : bans.has(`a:${anonId}`) || bans.has(`ip:${ip}`);
            if (banned) {
                ws.send(JSON.stringify({ type: 'error', message: 'You are banned from this voice channel' })); ws.close(); return;
            }
        }

        if (!this.rooms.has(resolvedId)) this.rooms.set(resolvedId, new Map());
        const room = this.rooms.get(resolvedId);
        // The same account again (a second tab, or a reconnect before the old socket timed out)
        // replaces its older socket instead of standing next to it as a ghost for a minute.
        if (user) {
            for (const [pid, info] of room) {
                if (info.user && info.user.id === user.id) {
                    try { info.ws.send(JSON.stringify({ type: 'replaced' })); } catch { /* */ }
                    await this._handleDisconnect(info.ws, resolvedId, pid);
                    try { info.ws.close(); } catch { /* */ }
                }
            }
        }
        // Replacing the only socket emptied the room and dropped it from this.rooms: put it back, or
        // this socket would sit in a room nobody else can reach.
        if (!this.rooms.has(resolvedId)) this.rooms.set(resolvedId, room);
        let fromIp = 0;
        for (const [, info] of room) if (info.ip === ip) fromIp++;
        if (fromIp >= MAX_SOCKETS_PER_IP && !permissions.can(user, 'staff.limits.exempt')) { ws.send(JSON.stringify({ type: 'error', message: 'Too many connections from your network' })); ws.close(); return; }
        const maxP = channel.maxParticipants || MAX_PARTICIPANTS;
        if (room.size >= maxP) { ws.send(JSON.stringify({ type: 'error', message: `Channel full (max ${maxP})` })); ws.close(); return; }
        // Asked again with nothing awaited before the seat is taken: the invite may have ended while
        // the checks above waited (the caller rang someone else and this person was no longer asked).
        if (channel.private && !channel.roomSlug && !channel.support && !this._mayEnterPrivate(channel, user)) {
            ws.send(JSON.stringify({ type: 'error', message: 'This is a private call' })); ws.close(); return;
        }

        const clientInfo = {
            ws, user, anonId, ip, peerId, identity, channelId: resolvedId, muted: listenOnly, cameraOff: true, forceMuted: listenOnly, forceCameraOff: listenOnly, speaking: false,
            isChannelCreator, isStreamer, listenOnly, inRoom: !!channel.roomSlug, roomRole: roomAccess ? roomAccess.role : null, _msgCount: 0, _msgResetTime: Date.now(),
            ...(support ? { supportRole: support.role, supportName: support.name } : {}),
        };
        if (isApiTokenUser(user) && userToken) CALL_TOKENS.set(clientInfo, userToken);
        this.clients.set(ws, { channelId: resolvedId, peerId });
        room.set(peerId, clientInfo);
        // One of the inbox's people removed while this join was being checked (supportMemberRemoved drops only those
        // already in the call): asked again now they are in it, and a lookup that fails counts as not one of them.
        if (support && support.role === 'agent') {
            const still = await require('../inbox/inbox').access({ id: channel.support.inboxId }, user).then((a) => a.role, () => null);
            if (!still || !this.clients.has(ws)) {
                await this._handleDisconnect(ws, resolvedId, peerId);
                if (ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify({ type: 'error', message: 'Voice channel not found' })); ws.close(); }
                return;
            }
        }

        // Mark channel as active (reset inactivity timer)
        if (channel && !channel.permanent && !channel.streamId) {
            channel.lastEmptiedAt = null;
        }
        // The lifecycle: the channel's session is active; an invitee joining answers the ring.
        try {
            if (room.size === 1) await lifecycle.sessionStarted({ channelId: resolvedId, streamId: channel.streamId || null, createdBy: channel.createdBy || null });
            if (user) await lifecycle.answeredByJoin(resolvedId, user.id);
        } catch (err) { console.warn('[Calls] lifecycle:', err.message); }

        const participants = [];
        for (const [pid, info] of room) participants.push(this._buildParticipantInfo(pid, info));

        ws.send(JSON.stringify({
            type: 'welcome',
            relay_only: true, // Live waits for server-side filtering before it starts WebRTC.
            peerId,
            channelId: resolvedId,
            channelName: channel.name,
            callMode: channel.mode,
            participants,
            isStreamer: isStreamer || isChannelCreator,
            canModerate,
            ...(channel.roomSlug ? { room: channel.roomSlug, roomRole: clientInfo.roomRole, canTalk: !listenOnly } : {}),
        }));
        if (listenOnly) {
            ws.send(JSON.stringify({ type: 'force-muted', forceMuted: true }));
            ws.send(JSON.stringify({ type: 'force-camera-off', forceCameraOff: true }));
        }

        const joinMsg = JSON.stringify({ type: 'peer-joined', ...this._buildParticipantInfo(peerId, clientInfo) });
        for (const [pid, info] of room) { if (pid !== peerId && info.ws.readyState === WebSocket.OPEN) info.ws.send(joinMsg); }
        this._broadcastParticipantCount(resolvedId);
        this._notifyChannelsChanged();

        // One message at a time per socket, in arrival order (auth-update resolves a token first).
        let queue = Promise.resolve();
        const onMessage = (data) => {
            // Rate limit: 200/s. A newcomer to a full room sends seven offers and their candidates in
            // a burst; the old 50/s silently dropped some of them and the join stalled.
            const now = Date.now();
            if (now - clientInfo._msgResetTime > 1000) { clientInfo._msgCount = 0; clientInfo._msgResetTime = now; }
            if (++clientInfo._msgCount > 200) return;
            let msg;
            try { msg = JSON.parse(data); } catch (err) { console.warn('[Call] Message error for peer', peerId, ':', err.message); return; }
            queue = queue.then(async () => { await this._handleMessage(ws, msg, resolvedId, peerId); })
                .catch((err) => { console.warn('[Call] Message error for peer', peerId, ':', err.message); });
        };
        stopBuffering();
        ws.on('message', onMessage);
        ws.on('close', async () => await this._handleDisconnect(ws, resolvedId, peerId));
        ws.on('error', async () => await this._handleDisconnect(ws, resolvedId, peerId));
        for (const data of early) onMessage(data);
    }

    /** Whether `user` may enter `channel`: { error } or { roomAccess } (null outside call rooms). */
    async _admission(channel, channelId, user, early = []) {
        if (channel.private && !await this._canSeePrivate(channel, user)) return { error: 'This is a private call' };
        if (channel.support) return await this._supportAdmission(channel, user, early);
        // A call room: the room's roles decide who is in and who talks.
        if (!channel.roomSlug) return { roomAccess: null };
        const room = await this._roomOf(channelId);
        const roomAccess = room ? await rooms.access(room, user) : null;
        if (!roomAccess || !roomAccess.read) return { error: 'Voice channel not found' };
        if (!roomAccess.join) return { error: 'You cannot join this call' };
        return { roomAccess };
    }

    /**
     * The account of the token in the socket's first message when that is an auth-update carrying
     * one, else `user`. As auth-update: an invalid token changes nothing, and it never replaces the
     * upgrade's account with another.
     */
    async _presentedUser(early, user, { withToken = false } = {}) {
        const kept = withToken ? { user, token: null } : user;
        let first = null;
        for (const data of early) {
            let msg;
            try { msg = JSON.parse(data); } catch { continue; }
            if (msg?.type === 'auth-update') { first = msg; break; }
        }
        if (!first || typeof first.token !== 'string' || !first.token.trim()) return kept;
        const next = await authenticateWs(first.token).catch(() => null);
        if (!next || (user && user.id !== next.id)) return kept;
        await ctx.ensureDecor([next.id]).catch(() => {});
        return withToken ? { user: next, token: first.token } : next;
    }

    /**
     * Whether this participant's API token is refused `action` now (auth.js apiTokenSocketCheck): answered with one
     * error frame naming the message, and nothing is relayed or changed. A token that may not even read any more is
     * closed out of the call. People with a session, and anonymous sockets, are never refused here.
     */
    async _tokenRefuses(ws, c, action, msg) {
        if (!c || !isApiTokenUser(c.user)) return false;
        const check = await apiTokenSocketCheck(c.user, CALL_TOKENS.get(c), action);
        if (check.ok) return false;
        const message = check.code === 'token.scope' ? TOKEN_REFUSALS[action] : TOKEN_REFUSALS.gone;
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', code: check.code, message, for: msg && msg.type }));
        if (check.close) {
            c.tokenRefused = true;
            try { ws.close(TOKEN_REFUSED_CLOSE, 'API token scope'); } catch { /* already gone */ }
        }
        return true;
    }

    /**
     * A support call's door: one of the inbox's people (signed in) joins as themselves; the visitor shows their visitor
     * token in a support-visitor message and joins under the name they gave (else "Visitor"). Anyone else: not found.
     */
    async _supportAdmission(channel, user, early) {
        const inboxes = require('../inbox/inbox');
        const inbox = await inboxes.get(channel.support.inboxId);
        if (!inbox) return { error: 'Voice channel not found' };
        if (user) {
            const a = await inboxes.access(inbox, user).catch(() => null);
            if (a && a.role) return { roomAccess: null, support: { role: 'agent', name: null } };
        }
        let token = null;
        for (const data of early) {
            let msg;
            try { msg = JSON.parse(data); } catch { continue; }
            if (msg?.type === 'support-visitor' && typeof msg.token === 'string') { token = msg.token; break; }
        }
        const conv = token ? await inboxes.conversation(inbox, channel.support.convId).catch(() => null) : null;
        if (conv && conv.visitor_token_hash && conv.visitor_token_hash === inboxes.hashToken(token)) {
            return { roomAccess: null, support: { role: 'visitor', name: conv.visitor_name || 'Visitor' } };
        }
        return { error: 'Voice channel not found' };
    }

    /** Resolves on the next auth-update or support-visitor message (buffered by then), close, or timeout. */
    _firstAuthMessage(ws, ms) {
        return new Promise((resolve) => {
            const done = () => { clearTimeout(timer); ws.off('message', onMessage); ws.off('close', done); resolve(); };
            const onMessage = (data) => {
                try { const t = JSON.parse(data)?.type; if (t === 'auth-update' || t === 'support-visitor') done(); } catch { /* wait */ }
            };
            const timer = setTimeout(done, ms);
            ws.on('message', onMessage);
            ws.on('close', done);
        });
    }

    async _canModerate(user, channelId) {
        if (!user) return false;
        if (permissions.can(user, 'staff.moderation.calls')) return true;
        const ch = this.channels.get(channelId);
        if (ch?.roomSlug) { const room = await this._roomOf(channelId); return !!room && (await rooms.access(room, user)).moderate; }
        if (ch?.createdBy === user.id) return true;
        if (ch?.streamId) return await permissions.canModerateCall(user, ch.streamId);
        return false;
    }

    async _handleMessage(ws, msg, channelId, peerId) {
        const room = this.rooms.get(channelId);
        if (!room) return;
        const self = room.get(peerId);
        if (self && self.tokenRefused) return;
        // An API token takes part in the call only with the chat scope, asked again before every such message.
        if (TOKEN_CALL_SENDS.has(msg.type) && await this._tokenRefuses(ws, self, 'send', msg)) return;

        switch (msg.type) {
            case 'offer': case 'answer': case 'ice-candidate': {
                // Enforce relay-only even when a previously loaded browser still offers direct ICE.
                // Reject malformed descriptions; drop non-relay trickle silently so legacy mixed ICE can still relay.
                const fields = msg.type === 'ice-candidate' ? { candidate: cleanCandidate(msg.candidate) }
                    : { sdp: cleanSdp(msg.sdp, msg.type) };
                if (!fields.candidate && !fields.sdp) break;
                // Kicked or banned while its token was asked again (or before this message's turn): nothing more of it is relayed.
                if (!self || room.get(peerId) !== self) break;
                const tp = room.get(msg.targetPeerId);
                if (tp && tp.ws.readyState === WebSocket.OPEN) tp.ws.send(JSON.stringify({ type: msg.type, fromPeerId: peerId, ...fields }));
                break;
            }
            case 'mute': {
                const c = room.get(peerId); if (!c) break;
                if (c.listenOnly && !msg.muted) break;   // a listener in a call room stays muted
                c.muted = !!msg.muted;
                const m = JSON.stringify({ type: 'peer-muted', peerId, muted: c.muted });
                for (const [pid, info] of room) { if (pid !== peerId && info.ws.readyState === WebSocket.OPEN) info.ws.send(m); }
                this._notifyChannelsChanged();
                break;
            }
            case 'camera-off': {
                const c = room.get(peerId); if (!c) break;
                if (c.listenOnly && !msg.cameraOff) break;
                c.cameraOff = !!msg.cameraOff;
                const m = JSON.stringify({ type: 'peer-camera', peerId, cameraOff: c.cameraOff });
                for (const [pid, info] of room) { if (pid !== peerId && info.ws.readyState === WebSocket.OPEN) info.ws.send(m); }
                break;
            }
            case 'speaking': {
                const c = room.get(peerId); if (!c) break;
                const s = !!msg.speaking; if (c.speaking === s) break; c.speaking = s;
                const m = JSON.stringify({ type: 'peer-speaking', peerId, speaking: s });
                for (const [pid, info] of room) { if (pid !== peerId && info.ws.readyState === WebSocket.OPEN) info.ws.send(m); }
                break;
            }
            case 'auth-update': {
                const c = room.get(peerId); if (!c) break;
                let user = c.user || null;
                let acceptedToken = false;
                if (typeof msg.token === 'string' && msg.token.trim()) {
                    const nextUser = await authenticateWs(msg.token).catch(() => null);
                    if (!nextUser) {
                        console.warn('[Call] auth-update rejected for peer', peerId, '(invalid or expired token)');
                    } else if (user && user.id !== nextUser.id) {
                        console.warn(`[Call] auth-update identity mismatch for peer ${peerId}: keeping existing user ${user.username}, ignoring ${nextUser.username}`);
                    } else if (isApiTokenUser(nextUser) && !apiTokenAllowsSocket(nextUser.scopes, 'read')) {
                        // Signing in with a token that may not join a call ends this socket's seat, as at connect.
                        c.tokenRefused = true;
                        if (c.ws.readyState === WebSocket.OPEN) {
                            c.ws.send(JSON.stringify({ type: 'error', code: 'token.scope', message: TOKEN_REFUSALS.read, for: 'auth-update' }));
                            c.ws.close(TOKEN_REFUSED_CLOSE, 'API token scope');
                        }
                        break;
                    } else {
                        user = nextUser;
                        acceptedToken = true;
                        if (isApiTokenUser(nextUser)) CALL_TOKENS.set(c, msg.token); else CALL_TOKENS.delete(c);
                    }
                    if (user) await ctx.ensureDecor([user.id]).catch(() => {});
                    // The socket may have left while the token was resolved.
                    if (this.rooms.get(channelId) !== room || room.get(peerId) !== c) break;
                }
                if (user && this.callBans.has(channelId) && this.callBans.get(channelId).has(user.id)) {
                    if (c.ws.readyState === WebSocket.OPEN) { c.ws.send(JSON.stringify({ type: 'error', message: 'Banned' })); c.ws.close(); } break;
                }
                const ch = this.channels.get(channelId);
                if (ch?.roomSlug) {
                    const callRoom = await this._roomOf(channelId);
                    const a = callRoom ? await rooms.access(callRoom, user) : null;
                    if (!a || !a.read || !a.join) { if (c.ws.readyState === WebSocket.OPEN) { c.ws.send(JSON.stringify({ type: 'error', message: 'You cannot join this call' })); c.ws.close(); } break; }
                }
                const signedIn = (c.user ? c.user.id : null) !== (user ? user.id : null);
                c.user = user; c.anonId = user ? null : chatServer.getAnonIdForConnection(c.ip, channelId);
                c.isChannelCreator = !!(user && ch?.createdBy === user.id);
                c.isStreamer = ch?.streamId ? !!(user && (await ctx.getStreamById(ch.streamId))?.user_id === user.id) : false;
                if (user) { try { await lifecycle.answeredByJoin(channelId, user.id); } catch { /* */ } }
                if (ch?.roomSlug) { await this._applyRoomAccessTo(channelId, peerId, c); if (room.get(peerId) !== c) break; }
                const pInfo = this._buildParticipantInfo(peerId, c);
                if (c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify({
                    type: 'self-updated',
                    isStreamer: c.isStreamer || c.isChannelCreator,
                    canModerate: await this._canModerate(user, channelId),
                    participant: pInfo,
                }));
                const u = JSON.stringify({ type: 'peer-updated', ...pInfo });
                for (const [pid, info] of room) { if (pid !== peerId && info.ws.readyState === WebSocket.OPEN) info.ws.send(u); }
                // The voice-channel list (Live's sidebar) names people from these records too: without this push it
                // kept showing a socket that signed in after its welcome as its anon number (Maticus, 2026-10-20).
                if (signedIn) this._notifyChannelsChanged();
                return acceptedToken;
            }
            case 'force-mute': {
                const sender = room.get(peerId); if (!sender || !await this._canModerate(sender.user, channelId)) break;
                const target = room.get(msg.targetPeerId); if (!target || target.isChannelCreator || target.isStreamer) break;
                if (target.listenOnly && !msg.forceMuted) break;   // make them a speaker in the room instead
                target.forceMuted = !!msg.forceMuted;
                if (target.ws.readyState === WebSocket.OPEN) target.ws.send(JSON.stringify({ type: 'force-muted', forceMuted: target.forceMuted }));
                const m = JSON.stringify({ type: 'peer-force-muted', peerId: msg.targetPeerId, forceMuted: target.forceMuted });
                for (const [pid, info] of room) { if (info.ws.readyState === WebSocket.OPEN) info.ws.send(m); }
                break;
            }
            case 'force-camera-off': {
                const sender = room.get(peerId); if (!sender || !await this._canModerate(sender.user, channelId)) break;
                const target = room.get(msg.targetPeerId); if (!target || target.isChannelCreator || target.isStreamer) break;
                if (target.listenOnly && !msg.forceCameraOff) break;
                target.forceCameraOff = !!msg.forceCameraOff;
                if (target.ws.readyState === WebSocket.OPEN) target.ws.send(JSON.stringify({ type: 'force-camera-off', forceCameraOff: target.forceCameraOff }));
                const m = JSON.stringify({ type: 'peer-force-camera-off', peerId: msg.targetPeerId, forceCameraOff: target.forceCameraOff });
                for (const [pid, info] of room) { if (info.ws.readyState === WebSocket.OPEN) info.ws.send(m); }
                break;
            }
            case 'kick': {
                const sender = room.get(peerId); if (!sender || !await this._canModerate(sender.user, channelId)) break;
                const target = room.get(msg.targetPeerId); if (!target || target.isChannelCreator || target.isStreamer) break;
                if (target.identity) this.kickCooldown.set(`${channelId}:${target.identity}`, Date.now() + KICK_COOLDOWN_MS);
                if (target.ws.readyState === WebSocket.OPEN) { target.ws.send(JSON.stringify({ type: 'kicked' })); target.ws.close(); }
                room.delete(msg.targetPeerId); this.clients.delete(target.ws);
                const m = JSON.stringify({ type: 'peer-left', peerId: msg.targetPeerId, reason: 'kicked' });
                for (const [pid, info] of room) { if (info.ws.readyState === WebSocket.OPEN) info.ws.send(m); }
                this._broadcastParticipantCount(channelId);
                break;
            }
            case 'ban': {
                const sender = room.get(peerId); if (!sender || !await this._canModerate(sender.user, channelId)) break;
                const target = room.get(msg.targetPeerId); if (!target || target.isChannelCreator || target.isStreamer) break;
                if (!this.callBans.has(channelId)) this.callBans.set(channelId, new Set());
                const banSet = this.callBans.get(channelId);
                if (target.user?.id) {
                    banSet.add(target.user.id);      // backward compatibility with existing entries
                    banSet.add(`u:${target.user.id}`);
                    // In a call room the ban is the room's block, so it outlives this process.
                    const callRoom = await this._roomOf(channelId);
                    if (callRoom && sender.user) {
                        try { await rooms.setRole(callRoom, sender.user, target.user.id, 'blocked'); await chatServer.refreshRoomAccess(callRoom); } catch (err) { console.warn('[Call] room block:', err.message); }
                    }
                } else {
                    if (target.anonId) banSet.add(`a:${target.anonId}`);
                    if (target.ip) banSet.add(`ip:${target.ip}`);
                }
                if (target.ws.readyState === WebSocket.OPEN) { target.ws.send(JSON.stringify({ type: 'banned' })); target.ws.close(); }
                room.delete(msg.targetPeerId); this.clients.delete(target.ws);
                const m = JSON.stringify({ type: 'peer-left', peerId: msg.targetPeerId, reason: 'banned' });
                for (const [pid, info] of room) { if (info.ws.readyState === WebSocket.OPEN) info.ws.send(m); }
                this._broadcastParticipantCount(channelId);
                break;
            }
            case 'unban': {
                const sender = room.get(peerId); if (!sender || !await this._canModerate(sender.user, channelId)) break;
                const uid = parseInt(msg.userId);
                if (uid && this.callBans.has(channelId)) {
                    this.callBans.get(channelId).delete(uid);
                    this.callBans.get(channelId).delete(`u:${uid}`);
                }
                break;
            }
            case 'end-call': case 'end-channel': {
                const c = room.get(peerId); if (!c) break;
                const ch = this.channels.get(channelId);
                const canEnd = (ch?.createdBy && c.user?.id === ch.createdBy) || c.isStreamer || permissions.can(c.user, 'staff.moderation.calls');
                if (canEnd) {
                    // The channel leaves memory before the database is written, as when the write was synchronous.
                    const closing = ch && !ch.permanent;
                    if (closing) this.channels.delete(channelId);
                    await this.endCall(channelId, 'ended');
                    if (closing) await lifecycle.channelClosed(channelId, 'ended');
                }
                break;
            }
        }
    }

    async _handleDisconnect(ws, channelId, peerId) {
        if (!this.clients.has(ws)) return; // already handled (error+close fire back-to-back)
        this.clients.delete(ws);
        const room = this.rooms.get(channelId);
        if (!room) return;
        const leaving = room.get(peerId);
        const leftInfo = leaving ? this._buildParticipantInfo(peerId, leaving) : { peerId };
        room.delete(peerId);
        const m = JSON.stringify({ type: 'peer-left', ...leftInfo, reason: 'disconnect' });
        for (const [pid, info] of room) { if (info.ws.readyState === WebSocket.OPEN) info.ws.send(m); }
        this._broadcastParticipantCount(channelId);
        this._notifyChannelsChanged();
        if (room.size === 0) {
            this.rooms.delete(channelId);
            const ch = this.channels.get(channelId);
            // For user-created channels: don't delete immediately; track when they
            // became empty so the inactivity timer can clean up after 1 hour.
            if (ch && !ch.permanent && !ch.streamId) {
                ch.lastEmptiedAt = Date.now();
            }
            try { await lifecycle.channelEmptied(channelId, 'empty'); } catch (err) { console.warn('[Calls] lifecycle:', err.message); }
        }
    }

    _broadcastParticipantCount(channelId) {
        const room = this.rooms.get(channelId);
        const count = room ? room.size : 0;
        const m = JSON.stringify({ type: 'participant-count', count, channelId });
        if (room) { for (const [pid, info] of room) { if (info.ws.readyState === WebSocket.OPEN) info.ws.send(m); } }
    }

    /* ── Public helpers ────────────────────────────────────────── */

    getParticipantCount(channelId) { const r = this.rooms.get(channelId); return r ? r.size : 0; }

    getParticipants(channelId) {
        const r = this.rooms.get(channelId); if (!r) return [];
        const l = []; for (const [pid, info] of r) l.push(this._buildParticipantInfo(pid, info)); return l;
    }

    getCallBans(channelId) { const b = this.callBans.get(channelId); return b ? [...b] : []; }

    /**
     * A call room's roles or visibility changed (../rooms/routes.js, the site): everyone in its call gets
     * what they may do now. A new speaker may talk, a demoted one is muted, someone who may no longer
     * read the room (blocked, removed from a private room) is dropped. → peers changed
     */
    async applyRoomAccess(room) {
        if (!room || room.kind !== 'call') return 0;
        const channelId = `room-${room.slug}`;
        const ch = this.channels.get(channelId);
        if (ch) { ch.name = room.name; ch.createdBy = room.owner_id; }
        const r = this.rooms.get(channelId);
        if (!r) return 0;
        let changed = 0;
        for (const [pid, info] of [...r]) if (await this._applyRoomAccessTo(channelId, pid, info, room)) changed++;
        return changed;
    }

    /** One peer of a call room against the room's current roles. → whether anything changed */
    async _applyRoomAccessTo(channelId, peerId, info, room = null) {
        const callRoom = room || await this._roomOf(channelId);
        const a = callRoom ? await rooms.access(callRoom, info.user || null) : null;
        const send = (o) => { if (info.ws.readyState === WebSocket.OPEN) info.ws.send(JSON.stringify(o)); };
        if (!a || !a.read || !a.join) {
            send({ type: 'error', message: 'You can no longer join this call' });
            await this._handleDisconnect(info.ws, channelId, peerId);
            try { info.ws.close(); } catch { /* */ }
            return true;
        }
        const listenOnly = !a.talk;
        if (info.listenOnly === listenOnly && info.roomRole === a.role) return false;
        info.roomRole = a.role;
        info.listenOnly = listenOnly;
        info.isChannelCreator = !!(info.user && callRoom.owner_id === info.user.id);
        info.forceMuted = listenOnly;
        info.forceCameraOff = listenOnly;
        if (listenOnly) { info.muted = true; info.cameraOff = true; info.speaking = false; }
        send({ type: 'room-role', room: callRoom.slug, role: a.role, canTalk: a.talk, canModerate: await this._canModerate(info.user, channelId) });
        send({ type: 'force-muted', forceMuted: info.forceMuted });
        send({ type: 'force-camera-off', forceCameraOff: info.forceCameraOff });
        const r = this.rooms.get(channelId);
        if (r) {
            const m1 = JSON.stringify({ type: 'peer-force-muted', peerId, forceMuted: info.forceMuted });
            const m2 = JSON.stringify({ type: 'peer-force-camera-off', peerId, forceCameraOff: info.forceCameraOff });
            const m3 = JSON.stringify({ type: 'peer-updated', ...this._buildParticipantInfo(peerId, info) });
            for (const [pid, other] of r) {
                if (other.ws.readyState !== WebSocket.OPEN) continue;
                other.ws.send(m1); other.ws.send(m2);
                if (pid !== peerId) other.ws.send(m3);
            }
        }
        this._notifyChannelsChanged();
        return true;
    }

    async endCall(channelId, reason = 'ended') {
        const r = this.rooms.get(channelId); if (!r) return;
        const entries = [...r.values()];
        this.rooms.delete(channelId);
        for (const info of entries) this.clients.delete(info.ws);
        // The session row ends before anyone hears call-ended (the order it had when the write was synchronous).
        try { await lifecycle.channelEmptied(channelId, reason); } catch (err) { console.warn('[Calls] lifecycle:', err.message); }
        const m = JSON.stringify({ type: 'call-ended' });
        for (const info of entries) {
            if (info.ws.readyState === WebSocket.OPEN) { info.ws.send(m); info.ws.close(); }
        }
    }

    /** Legacy compat: end call by stream ID */
    async endStreamCall(streamId) { await this.endCall(`stream-${streamId}`); }

    async close() {
        for (const [cid] of this.rooms) await this.endCall(cid, 'restart');
        if (this._heartbeatInterval) { clearInterval(this._heartbeatInterval); this._heartbeatInterval = null; }
        if (this._inactivityTimer) { clearInterval(this._inactivityTimer); this._inactivityTimer = null; }
        if (this._notifyTimer) { clearTimeout(this._notifyTimer); this._notifyTimer = null; }
        lifecycle.stop();
        if (this.wss) this.wss.close();
    }
}

module.exports = new CallServer();
module.exports.CallServer = CallServer;
module.exports.MAX_PARTICIPANTS = MAX_PARTICIPANTS;
module.exports.MAX_SOCKETS_PER_IP = MAX_SOCKETS_PER_IP;
module.exports.KICK_COOLDOWN_MS = KICK_COOLDOWN_MS;
module.exports.PUBLIC_CHANNEL_ID = PUBLIC_CHANNEL_ID;
