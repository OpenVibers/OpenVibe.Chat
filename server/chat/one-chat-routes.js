'use strict';
/**
 * One chat everywhere, the settings (./one-chat-out.js). Mounted at /api/chat/one-chat; signed-in people only, and an API
 * token (hbt_) may read but never change them: they are the person's own. Live's Go live panel asks for them.
 *
 *   GET /api/chat/one-chat            { available, on, anons, keep_mine }   available: the server has it switched on
 *   PUT /api/chat/one-chat            { on?, anons? } the streamer's own streams: what is said on OpenVibe shows on
 *                                     Twitch, Kick and YouTube too; anons: their lines go out as well (default yes)
 *   PUT /api/chat/one-chat/keep-mine  { keep } "Keep mine on OpenVibe": this person's lines never go out
 *
 * Refused: 401 without a sign-in, 403 with an API token, 400 for any other body, 503 to switch it on while the server
 * has it off (switching off, and "Keep mine on OpenVibe", always work).
 */
const express = require('express');
const cache = require('openvibe-shared/cache-policy');
const { requireAuth } = require('../auth/auth');
const { limits } = require('../net/actor-limits');
const out = require('./one-chat-out');

const router = express.Router();
const saveLimit = limits('chat.one_chat.update', { minute: 30, hour: 300 });
const bad = (res, error) => res.status(400).json({ error, code: 'one_chat.invalid' });
const own = (req, res, next) => (req.authSource === 'api_token'
    ? res.status(403).json({ error: 'API tokens cannot change chat settings', code: 'one_chat.token_denied' }) : next());
/** Only these fields, each true or false, at least one. */
const booleans = (body, keys) => !!body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length > 0
    && Object.keys(body).every((k) => keys.includes(k) && typeof body[k] === 'boolean');

async function answer(req, res) {
    const [s, keep] = await Promise.all([out.settingsOf(req.user.id), out.keepsMine(req.user.id)]);
    res.set('Cache-Control', cache.htmlHeaders({ private: true })).json({ available: out.available(), on: s.on, anons: s.anons, keep_mine: keep });
}
const safely = (fn) => (req, res) => fn(req, res).catch((err) => {
    console.error('[OneChat] settings:', err && err.message);
    res.status(500).json({ error: 'Could not save that. Try again.' });
});

router.get('/', requireAuth, safely(answer));

router.put('/', express.json({ limit: '1kb' }), requireAuth, own, saveLimit, safely(async (req, res) => {
    if (!booleans(req.body, ['on', 'anons'])) return bad(res, 'Send on and/or anons, each true or false.');
    if (req.body.on === true && !out.available()) {
        return res.status(503).json({ error: 'One chat everywhere is not on for OpenVibe yet.', code: 'one_chat.off' });
    }
    await out.saveSettings(req.user.id, req.body);
    return answer(req, res);
}));

router.put('/keep-mine', express.json({ limit: '1kb' }), requireAuth, own, saveLimit, safely(async (req, res) => {
    if (!booleans(req.body, ['keep'])) return bad(res, 'Send keep, true or false.');
    await out.setKeepMine(req.user.id, req.body.keep);
    return answer(req, res);
}));

module.exports = router;
