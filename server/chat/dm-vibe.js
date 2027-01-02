'use strict';
/**
 * Vibe in a direct conversation (2026-11-29; the owner: "it said I could use @vibe from anywhere to like add AI to the
 * chat … but it don't work like that"). The composer's hint says "@vibe can answer here too", and in a DM nothing
 * answered: @vibe was a room's AI member only. Now a participant's message that mentions @vibe asks Vibe:
 *
 *   - with the conversation's last messages as context (only when a participant asks; everyone there sees the answer);
 *   - kept in the asker's own Vibe chat, "Vibe in your chat with <names>" (one per conversation, marked like the voice
 *     chats: rooms.assistant_source = 'dm:<id>'), so they can carry on there;
 *   - counted against the asker's daily allowance, like any of their questions;
 *   - answered in the conversation as Vibe's message (dm_messages.ai_name, migration 0086), delivered to everyone there,
 *     so the answers the asker compared in private in that Vibe chat are never part of its prompt (afterPost's shared).
 *
 * Vibe resting or the allowance spent: the conversation gets one short line saying so.
 */
const config = require('../config');
const serialAnswer = require('./reply-serial')();

const MENTION = /(^|[^\w@])@vibe\b/i;
const CONTEXT = 20;
const QUESTION = 12000;   // the most of a post Vibe reads (ai-members.js afterPost: a Vibe turn's text)
const mentions = (text) => MENTION.test(String(text || ''));

/** Vibe's Markdown as the conversation's plain text: links as "words (address)", no emphasis marks or heading hashes. */
function plain(md) {
    return String(md || '')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1 ($2)')
        .replace(/(\*\*|__)(.+?)\1/g, '$2')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/^\s*[*+]\s+/gm, '- ')
        .replace(/\n{3,}/g, '\n\n')
        .trim()
        .slice(0, 4000);
}

/** The newest of `lines` (oldest first) that fit in `room` characters joined by newlines; older lines give way whole. */
function newest(lines, room) {
    const kept = [];
    let used = -1;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (used + lines[i].length + 1 > room) break;
        kept.unshift(lines[i]);
        used += lines[i].length + 1;
    }
    return kept;
}

async function deliver(convId, row, deps) {
    const dm = deps.dm || require('./dm');
    try {
        const chatServer = deps.chatServer || require('./chat-server');
        for (const p of await dm.getParticipants(convId)) await chatServer.sendDm(p.id, { type: 'dm', conversation_id: convId, message: { ...row, sender_subject_id: undefined } });
    } catch { /* the page's refresh picks it up */ }
    return row;
}

/** After a participant's message: Vibe answers when it is asked. Returns the answer's row, or null. */
async function answer(conv, message, user, deps = {}) {
    if (!conv || !message || message.ai_name || !user || !mentions(message.message)) return null;
    // All asks in a conversation take their own turn before reading its context.
    return serialAnswer(String(conv.id), waited => answerLine(conv, message, user, deps, waited));
}

async function answerLine(conv, message, user, deps, waited) {
    const dm = deps.dm || require('./dm');
    const vibe = deps.vibe || require('../rooms/vibe');
    // A waiting line must still be present and its author still in this conversation.
    // Use the conversation's existing read before building a new context.
    if (waited) {
        if (!await dm.isParticipant(conv.id, user.id)) return null;
        const id = Number(message.id);
        if (!Number.isSafeInteger(id) || id <= 0) return null;
        const [current] = await dm.getMessages(conv.id, 1, id + 1);
        if (!current || Number(current.id) !== id || current.ai_name || !mentions(current.message)) return null;
        message = current;
    }
    const say = async (text) => deliver(conv.id, await dm.sendAiMessage(conv.id, user.id, text, { name: 'Vibe' }), deps);
    if (!vibe.enabled()) return say('Vibe is resting right now. Ask again in a little while.');
    if (await vibe.repliesToday(user) >= config.ai.vibeRepliesPerDay) return say(`You have used today's ${config.ai.vibeRepliesPerDay} free answers. They come back at midnight UTC.`);
    const people = (await dm.getParticipants(conv.id)).filter((p) => Number(p.id) !== Number(user.id));
    const names = people.map((p) => p.display_name || p.username).filter(Boolean).slice(0, 3);
    const label = names.length ? names.join(', ') : 'yourself';
    // The newest messages come back newest first: oldest first here, as people read them.
    const history = (await dm.getMessages(conv.id, CONTEXT + 1)).filter((m) => Number(m.id) !== Number(message.id))
        .sort((a, b) => Number(a.id) - Number(b.id)).slice(-CONTEXT);
    const all = history.map((m) => `${String(m.ai_name || m.display_name || m.username || 'someone').slice(0, 40)}: ${String(m.message || '').replace(/\s+/g, ' ').slice(0, 500)}`);
    const asker = String(user.display_name || user.username || 'someone').slice(0, 80);
    const asked = String(message.message).slice(0, 2000);
    const ask = `${asker} asks you there: ${asked}`;
    const head = `My direct conversation with ${label} so far:\n`;
    // The question is kept whole; the conversation's older lines give way first, so the post fits in QUESTION.
    const lines = newest(all, QUESTION - ask.length - head.length - 2);
    const question = `${lines.length ? `${head}${lines.join('\n')}\n\n` : ''}${ask}`;
    const rooms = deps.rooms || require('../rooms/rooms');
    const aiMembers = deps.aiMembers || require('../rooms/ai-members');
    const room = await require('./internal-vibe').chatFor(user, { kind: 'dm', id: String(conv.id), name: label });
    const posted = await rooms.post(room, user, question, { ai: false });
    // Everyone in the conversation reads the answer: the answers the asker compared in that chat stay theirs (shared).
    // The asker's own words and the conversation's lines go along apart, so the plain reply (chat.member.reply, whose
    // message is at most 2,000 characters) gets the question whole and only the shared lines, never the private chat.
    const reply = await aiMembers.afterPost(room, posted, user, { shared: { question: asked, lines } });
    const text = plain(reply && reply.message);
    return say(text || 'I could not answer just now. Try again in a minute.');
}

module.exports = { answer, mentions, plain, newest };
