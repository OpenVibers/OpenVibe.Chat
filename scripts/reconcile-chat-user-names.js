#!/usr/bin/env node
'use strict';

const config = require('../server/config');
const db = require('../server/db/database');
const { createDb } = require('openvibe-sdk/db');

async function main(args) {
    if (args.length > 1 || (args.length && args[0] !== '--apply')) throw new Error('Usage: node scripts/reconcile-chat-user-names.js [--apply]');
    if (!config.db.url) throw new Error('The Chat runtime DATABASE_URL is required');
    // Don't initialize the service or run migrations in this operator tool.
    db.setDb(createDb({ url: config.db.url, service: 'chat-name-repair', max: 1 }));
    try {
        const apply = args[0] === '--apply';
        const counts = await require('../server/live-context').reconcileUserNames({ apply });
        console.log(JSON.stringify({ apply, ...counts }));
    } finally { await db.close(); }
}

if (require.main === module) main(process.argv.slice(2)).catch(err => {
    console.error('Chat name repair stopped:', err.status ? 'Live lookup failed (' + err.status + ')' : err.message);
    process.exitCode = 1;
});
