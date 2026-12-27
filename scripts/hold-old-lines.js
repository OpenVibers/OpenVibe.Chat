'use strict';
/**
 * Automod (server/chat/held-lines.js) for the lines said before it was there: holds back what it would hold today, in Global
 * and in every streamer's room that has automod on. Nothing is deleted: a held line keeps its words, its writer still sees
 * it, and who moderates the room can let it through.
 *
 *   node scripts/hold-old-lines.js            counts only
 *   node scripts/hold-old-lines.js --apply    holds them, a thousand rows at a time, newest first
 *
 * Left as they are: a line relayed from another platform (its own record is the relay log), and what a streamer, their
 * moderators or our staff said in a room of theirs.
 */
const db = require('../server/db/database');
const ctx = require('../server/live-context');
const standard = require('../server/chat/global-standard');
const { WRITTEN, automodOn, moderates } = require('../server/chat/held-lines');

const APPLY = process.argv.includes('--apply'), STEP = 1000;
const memo = new Map();
const once = async (key, fn) => { if (!memo.has(key)) memo.set(key, await fn()); return memo.get(key); };

(async () => {
    await db.initDb();
    require('../server/events/service-outbox').configure({ config: require('../server/config') });   // written with each change; the running chat sends it
    let before = Number((await db.get('SELECT MAX(id) AS id FROM chat_messages')).id) + 1, read = 0, held = 0;
    const rooms = new Map();
    while (before > 0) {
        const rows = await db.all(`SELECT id, message, message_type, username, user_id, stream_id, channel_user_id, is_global FROM chat_messages
            WHERE id < ? AND is_deleted = 0 AND held IS NULL AND source_platform IS NULL ORDER BY id DESC LIMIT ${STEP}`, [before]);
        if (!rows.length) break;
        before = Number(rows[rows.length - 1].id); read += rows.length;
        for (const r of rows) {
            if (!WRITTEN.has(r.message_type || 'chat')) continue;
            const why = standard.heldFor(r);
            if (!why) continue;
            const room = r.channel_user_id || (r.stream_id ? await once(`s${r.stream_id}`, async () => (await ctx.getStreamById(r.stream_id).catch(() => null))?.user_id || null) : null);
            if (r.stream_id && !room) continue;   // whose room it was is not known here
            if (room) {
                if (!await once(`on${room}`, () => automodOn(room))) continue;
                if (r.user_id && await once(`m${room}:${r.user_id}`, async () => moderates(await ctx.getUserById(r.user_id).catch(() => null), room))) continue;
            }
            held++; rooms.set(room || 'global', (rooms.get(room || 'global') || 0) + 1);
            if (APPLY) await db.holdLines([Number(r.id)], why);
        }
    }
    console.log(JSON.stringify({ applied: APPLY, read, held, rooms: rooms.size, global: rooms.get('global') || 0 }));
    process.exit(0);
})().catch((err) => { console.error(err.message); process.exit(1); });
