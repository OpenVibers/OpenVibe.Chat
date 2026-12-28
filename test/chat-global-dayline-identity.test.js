'use strict';
const assert = require('node:assert/strict');
const { boot, suite } = require('./helpers');
const t = suite('chat-global-dayline-identity');
let h;
t('group the public Global notices by their exact typed companion recording and stable owner', async () => {
    h = await boot();
    const db = h.db;
    const a = h.addUser('fixture-a'), b = h.addUser('fixture-b');
    const now = new Date(), ts = now.toISOString().slice(0, 19).replace('T', ' ');
    const since = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    await db.run("INSERT INTO ctx_streams (id,user_id,unlisted,is_live,archive_public) VALUES (9001, ?, 0, 0, 1), (9002, ?, 0, 0, 1), (9003, ?, 1, 0, 1), (9004, ?, 0, 0, 0)", [a.id, b.id, a.id, a.id]);
    const moment = async (id, name, owners, removed = false) => {
        const meta = JSON.stringify({ kind: 'vod_link', url: 'https://openvibe.video/v/' + id, vod_id: id, name, title: 'Saved fixture ' + id });
        for (const [stream, owner] of owners) await db.run(`INSERT INTO chat_messages (username,message,message_type,is_global,timestamp,metadata,stream_id,channel_user_id)
            VALUES ('OpenVibe.Live','Saved fixture','system',0,?,?,?,?)`, [ts, meta, stream, owner]);
        const source = Number((await db.run(`INSERT INTO chat_messages (username,message,message_type,is_global,timestamp,metadata)
            VALUES ('OpenVibe.Live','Saved fixture','system',1,?,?)`, [ts, meta])).lastInsertRowid);
        if (removed) await db.run('UPDATE chat_messages SET archive_removed_at=ov_now() WHERE id=?', [source]);
        await db.addChatTimelineEvents('global', 0, [{ ts, label: 'Stored old label', kind: 'save', message_id: source }]);
    };
    await moment(1, 'Old spelling', [[9001,a.id]]);
    await moment(2, 'Same name', [[9001,a.id], [9001,a.id]]); // duplicate delivery
    await moment(3, 'Same name', [[9002,b.id]]);
    await moment(4, 'Same name', []); // no companion
    await moment(5, 'Same name', [[9001,a.id], [9002,b.id]]); // ambiguous
    await moment(6, 'Same name', [[9003,a.id]]); // unlisted
    await moment(7, 'Same name', [[9001,a.id]], true); // removed Global source
    await moment(8, 'Third spelling', [[9004,a.id]]); // Live no longer confirms that broadcast as public
    const timeline = require('../server/chat/global-timeline');
    const events = await timeline.dayEvents({ since, before: since + 86400000 });
    const byId = new Map(events.map(e => [Number(e.href.split('/').pop()), e]));
    assert.equal(byId.size, 7);
    assert.equal(byId.get(1).identity, 'user:' + a.id);
    assert.equal(byId.get(2).identity, 'user:' + a.id);
    assert.equal(byId.get(3).identity, 'user:' + b.id);
    for (const id of [4,5,6,8]) assert.equal(byId.get(id).identity, undefined, 'no grouping evidence for ' + id);
    const html = require('../server/web/insight-block').dayStrip(events, now);
    assert.match(html, /Same name saved 2 broadcasts, last /);
    assert.ok(!html.includes('user:' + a.id) && !html.includes('Saved fixture 7'));
    const legacy = await timeline.browse({ since, limit: 60, legacy: true, paginate: false });
    const browser = await timeline.browse({ since, limit: 60 });
    for (const e of [...legacy.events, ...browser.events]) assert.ok(!Object.hasOwn(e, 'identity'), 'no grouping keys in either public API');
});
t.run(async () => { if (h) await h.close(); });
