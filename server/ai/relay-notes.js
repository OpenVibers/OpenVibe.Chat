'use strict';
/**
 * A proven relay name's AI notes: the relay insight (GET /api/chat/ai/relay/:platform/:username) that the chat AI writes
 * about a relayed chatter. The owner who proved the name on /logs/mine (server/archive/claims.js) picks who reads it:
 * 'public' (the default, also for every name nobody proved and every claim made before the choice existed), 'private'
 * (still made, read only by the owner) or 'off' (deleted, none made). Only a proven claim chooses: a code still waiting
 * chooses nothing. A lookup that fails throws, so a caller never takes it for public.
 */
const db = require('../db/database');
const { platformOf, nameKeyOf } = require('../archive/claims');

const CHOICES = ['public', 'private', 'off'];

async function claimOf(platform, name) {
    const pf = platformOf(platform), key = nameKeyOf(name);
    if (!pf || !key) return null;
    return await db.get('SELECT id, subject_id, notes FROM relay_name_claims WHERE platform = ? AND name_key = ? AND verified_at IS NOT NULL', [pf, key]) || null;
}

async function visibility(platform, name) {
    const claim = await claimOf(platform, name);
    return claim ? claim.notes : 'public';
}

// The one gate for every read of the notes. The viewer is a Network subject (a signed-in person), or null for a stranger.
async function shownTo(platform, name, viewerSubject = null) {
    const claim = await claimOf(platform, name);
    if (!claim || claim.notes === 'public') return true;
    return claim.notes === 'private' && !!viewerSubject && String(viewerSubject) === claim.subject_id;
}

// The stored notes of this name: its rolling summary and its timeline, on whichever relay_users row spells the place.
async function forget(platform, name) {
    const pf = platformOf(platform), key = nameKeyOf(name);
    const rows = await db.all('SELECT id, platform FROM relay_users WHERE username = ?', [key]);
    for (const row of rows.filter((r) => platformOf(r.platform) === pf)) {
        await db.run("DELETE FROM chat_ai_summaries WHERE scope = 'relay' AND subject_id = ?", [row.id]);
        await db.run("DELETE FROM chat_timeline_events WHERE scope = 'relay' AND subject_id = ?", [row.id]);
    }
}

/** The owner's choice: true when saved, false when this owner does not hold the proven name (checked in the write). */
async function setVisibility(owner, platform, name, choice) {
    if (!CHOICES.includes(choice)) throw new Error('notes must be public, private or off');
    const pf = platformOf(platform), key = nameKeyOf(name);
    if (!owner || !pf || !key) return false;
    return await db.transaction(async () => {
        const saved = await db.get(`UPDATE relay_name_claims SET notes = ? WHERE platform = ? AND name_key = ? AND subject_id = ? AND verified_at IS NOT NULL
            RETURNING id`, [choice, pf, key, String(owner)]);
        if (!saved) return false;
        if (choice === 'off') await forget(pf, key);
        return true;
    });
}

module.exports = { CHOICES, visibility, shownTo, setVisibility, forget };
