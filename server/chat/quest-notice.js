'use strict';
const SUBJECT = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
const { validate } = require('openvibe-contracts');

function payload(event) {
    const p = event.payload || {};
    if (event.source !== 'quest' || event.event_type !== 'quest.completed' || event.visibility !== 'public' ||
        !SUBJECT.test(p.person || '') || !Number.isFinite(Date.parse(p.completed_at)) ||
        p.group_id !== `${p.person}~${Math.floor(Date.parse(p.completed_at) / 3600000)}` ||
        p.completion_id !== p.achievement?.id || !validate('feed.achievement', p.achievement).valid) return null;
    return p;
}

// Called inside the SDK inbox transaction; the unique group key serializes concurrent completions.
async function apply({ db, chatServer, event }) {
    const p = payload(event);
    if (!p) return 'ignored:quest';
    const who = await db.get('SELECT id, username, display_name FROM ctx_users WHERE subject_id = ?', [p.person]);
    const actor = { name: who?.display_name || who?.username || 'A member', handle: who?.username || null };
    await db.run(`INSERT INTO chat_messages (message, message_type, is_global, username, subject_id, achievement_group)
        VALUES ('', 'system', 1, 'OpenVibe.Quest', ?, ?) ON CONFLICT (achievement_group) WHERE achievement_group IS NOT NULL DO NOTHING`, [p.person, p.group_id]);
    const row = await db.get('SELECT * FROM chat_messages WHERE achievement_group = ? FOR UPDATE', [p.group_id]);
    if (row.is_deleted) return 'ignored:deleted';
    const old = row.metadata ? JSON.parse(row.metadata) : null;
    const achievements = old?.card?.achievements || [];
    if (achievements.some((a) => a.id === p.completion_id)) return 'duplicate:quest';
    if (achievements.length >= 100) return 'ignored:limit';
    achievements.push(p.achievement);
    const card = { id: `f:quest:achievement:${p.group_id}`, kind: 'quest', site: 'quest', site_name: 'Quest', subject: p.person,
        actor, at: old?.card?.at || p.completed_at, title: `Finished ${achievements.length} quest${achievements.length === 1 ? '' : 's'}`,
        text: '', url: `https://openvibe.quest/achievements/${encodeURIComponent(p.group_id)}`, media: null, counts: {}, achievements };
    const metadata = { kind: 'quest', card };
    const message = `${actor.name} ${card.title.toLowerCase()}`;
    await db.run('UPDATE chat_messages SET message = ?, metadata = ? WHERE id = ?', [message, JSON.stringify(metadata), row.id]);
    const frame = { type: old ? 'quest-card' : 'chat', id: Number(row.id), is_global: true, message_type: 'system',
        username: 'OpenVibe.Quest', subject: p.person, message, metadata, timestamp: row.timestamp };
    return { outcome: old ? 'folded' : 'announced', after: () => chatServer?.broadcastGlobal(frame) };
}
module.exports = { apply, payload };
