'use strict';
/**
 * The answers a person compared, in Vibe's own transcript. A question asked of one to three models (vibe-compare.js)
 * keeps its answers in vibe_model_turns, not as room messages, so when the person goes back to Auto in the same chat
 * Vibe saw their questions without a single answer and could not carry the conversation on ("the second one's list,
 * shorter"). Each finished answer now follows its question, labelled with the slot the person saw it in and its model
 * ("answer 2 of 3, maker/two"): a failed or unfinished answer is left out but keeps its slot, so "the second one" is
 * still the second one. A question edited after it was asked keeps none: those answers were to its earlier wording.
 * Only the chat's own rows are read: the room is the person's own Vibe chat (ai-members.js asks for vibe rooms).
 * Each answer row names its question (`answers`), so transcriptOf keeps a question and its answers whole.
 */
const compare = require('./vibe-compare');

/** history (rooms.history rows, oldest first) → the same rows with each compared answer after its question. */
async function withAnswers(room, history) {
    const asked = history.filter((m) => !m.ai_member_id && !m.is_deleted && !m.edited_at).map((m) => Number(m.id));
    const by = asked.length ? await compare.answers(room, asked) : new Map();
    if (!by.size) return history;
    const out = [];
    for (const m of history) {
        out.push(m);
        if (m.ai_member_id || m.is_deleted || m.edited_at) continue;
        // compare.answers lists every slot in the order the person saw them (position), failed ones included.
        const group = by.get(Number(m.id)) || [];
        group.forEach((a, slot) => {
            if (a.status !== 'finished' || !a.text) return;
            out.push({ id: m.id, answers: Number(m.id), ai_member_id: 'compare', display_name: 'Vibe',
                label: `answer ${slot + 1} of ${group.length}, ${a.model}`, message: a.text });
        });
    }
    return out;
}

module.exports = { withAnswers };
