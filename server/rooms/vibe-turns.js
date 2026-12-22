'use strict';
/**
 * The answers a person compared, in Vibe's own transcript. A question asked of one to three models (vibe-compare.js)
 * keeps its answers in vibe_model_turns, not as room messages, so when the person goes back to Auto in the same chat
 * Vibe saw their questions without a single answer and could not carry the conversation on ("the second one's list,
 * shorter"). Each finished answer now follows its question, named by its model; a failed or unfinished one is left
 * out. Only the chat's own rows are read: the room is the person's own Vibe chat (ai-members.js asks for vibe rooms).
 */
const compare = require('./vibe-compare');

/** history (rooms.history rows, oldest first) → the same rows with each compared answer after its question. */
async function withAnswers(room, history) {
    const asked = history.filter((m) => !m.ai_member_id && !m.is_deleted).map((m) => Number(m.id));
    const by = asked.length ? await compare.answers(room, asked) : new Map();
    if (!by.size) return history;
    const out = [];
    for (const m of history) {
        out.push(m);
        const group = m.ai_member_id || m.is_deleted ? null : by.get(Number(m.id));
        for (const a of group || []) {
            if (a.status !== 'finished' || !a.text) continue;
            out.push({ id: m.id, ai_member_id: 'compare', display_name: 'Vibe', message: `(answering as ${a.model}) ${a.text}` });
        }
    }
    return out;
}

module.exports = { withAnswers };
