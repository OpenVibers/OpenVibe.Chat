// Loaded with `node --import` into every test process (test/run.js): one migrated database for the process (ADR-035),
// an in-memory PGlite by default or, with OV_TEST_STORE=pg (npm run test:pg), PostgreSQL through PgBouncer with roles
// and a schema of its own (openvibe-sdk/testing createTestDb). server/db/database.js takes it on first use, so test
// files open no database themselves. A Chat the test spawns as its own process (a restart) gets the same database:
// DATABASE_URL/DATABASE_DIRECT_URL of the run's schema, or, on PGlite, this process's instance served over the
// PostgreSQL protocol (openChildDatabase below, with a one-connection pool: PGlite is one session).
//
// PGlite migration is expensive per process, so the first process migrates a template data directory in the temp
// cache once; every process then copies that directory (fast) and opens it, and files that never initialize the
// database never open PGlite at all.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { createTestDb } = require('openvibe-sdk/testing');
const { createDb } = require('openvibe-sdk/db');

const migrations = path.join(root, 'migrations');
const quiet = { log() {}, info() {}, warn: (...a) => console.warn(...a), error: (...a) => console.error(...a) };

if ((process.env.OV_TEST_STORE || 'pglite') === 'pg') {
    const t = await createTestDb({ migrations, store: 'pg', service: 'chat', max: 4, log: quiet });
    globalThis.__ovChatTestDb = t.db;
    globalThis.__ovChatTestChildEnv = async () => ({ DATABASE_URL: t.url, DATABASE_DIRECT_URL: t.directUrl });
    // The owner role on a direct connection, for a test that changes the schema (the runtime role is DML only).
    let owner = null;
    globalThis.__ovChatTestOwnerDb = () => (owner ||= createDb({ url: t.directUrl, service: 'chat-test-owner', max: 1, log: quiet }));
    globalThis.__ovChatTestDbClose = async () => { if (owner) await owner.close().catch(() => {}); await t.close(); };
} else {
    const { PGlite } = require('@electric-sql/pglite');
    const { PARSERS } = require('openvibe-sdk/db');
    const parsers = {};
    for (const [oid, fn] of Object.entries(PARSERS)) parsers[oid] = (v) => fn(v);
    let pgliteVersion = 'unknown';
    try { pgliteVersion = require('@electric-sql/pglite/package.json').version; } catch { try { pgliteVersion = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', '@electric-sql', 'pglite', 'package.json'), 'utf8')).version; } catch {} }
    const migrationKey = crypto.createHash('sha1')
        .update(require('openvibe-sdk/package.json').version)
        .update(pgliteVersion)
        .update(fs.readdirSync(migrations).sort().map((f) => `${f}:${fs.readFileSync(path.join(migrations, f))}`).join('\n'))
        .digest('hex').slice(0, 16);
    const cacheRoot = process.env.OV_CHAT_PGLITE_CACHE || path.join(os.tmpdir(), 'openvibe-chat-pglite-template');
    const template = path.join(cacheRoot, migrationKey);
    const lock = `${template}.lock`;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const templateReady = () => fs.existsSync(path.join(template, 'PG_VERSION'));

    async function buildTemplate() {
        const tmp = fs.mkdtempSync(path.join(cacheRoot, `.build-${process.pid}-`));
        let db0 = null;
        try {
            const instance = new PGlite(tmp, { parsers });
            await instance.waitReady;
            db0 = createDb({ pglite: instance, service: 'chat-template', log: quiet });
            await db0.migrate({ dir: migrations, log: quiet });
            await db0.close();
            db0 = null;
            if (!templateReady()) {
                try { fs.renameSync(tmp, template); }
                catch (err) { if (!templateReady()) throw err; }
            }
        } finally {
            if (db0) await db0.close().catch(() => {});
            if (fs.existsSync(tmp)) fs.rmSync(tmp, { recursive: true, force: true });
        }
    }
    async function ensureTemplate() {
        if (templateReady()) return;
        fs.mkdirSync(cacheRoot, { recursive: true });
        const lockText = String(process.pid);
        const removeLockIfOwned = () => { try { if (fs.readFileSync(lock, 'utf8') === lockText) fs.unlinkSync(lock); } catch {} };
        const deadline = Date.now() + 8000; // always leave time for a private uncached migration
        while (Date.now() < deadline) {
            if (templateReady()) return;
            const tmpLock = `${lock}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
            let won = false;
            try { fs.writeFileSync(tmpLock, lockText, { flag: 'wx' }); try { fs.linkSync(tmpLock, lock); won = true; } catch (err) { if (err.code !== 'EEXIST') throw err; } } finally { try { fs.unlinkSync(tmpLock); } catch {} }
            if (won) {
                process.once('exit', removeLockIfOwned);
                try { await buildTemplate(); return; }
                finally { process.removeListener('exit', removeLockIfOwned); removeLockIfOwned(); }
            }
            let raw = null;
            try { raw = fs.readFileSync(lock, 'utf8').trim(); } catch (err) { if (err.code === 'ENOENT') continue; }
            if (raw !== null) {
                const pid = Number(raw);
                let stale = !Number.isInteger(pid) || pid <= 0;
                if (!stale) { try { process.kill(pid, 0); stale = false; } catch (err) { stale = err.code === 'ESRCH'; } }
                if (stale) {
                    // Remove only the exact lock we inspected (never a freshly replaced owner).
                    try { if (fs.readFileSync(lock, 'utf8').trim() === raw) fs.unlinkSync(lock); } catch {}
                    continue;
                }
            }
            await sleep(100);
        }
        const timeout = new Error(`Chat test database template timed out: ${template}`);
        timeout.code = 'OV_TEMPLATE_TIMEOUT';
        throw timeout;
    }

    function sameEntry(a, b) {
        return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
    }
    async function probeTemplateHealth() {
        let probeDir = null;
        let probeDb = null;
        try {
            try {
                probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-chat-pglite-probe-'));
                fs.cpSync(template, probeDir, { recursive: true });
            } catch {
                // Scratch/source I/O failure is not proof that the shared template is corrupt.
                return 'unknown';
            }
            try {
                probeDb = new PGlite(probeDir, { parsers });
                await probeDb.waitReady;
                const result = await probeDb.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
                const n = Number(result && result.rows && result.rows[0] && result.rows[0].n);
                if (Number.isFinite(n) && n > 0) return 'healthy';
                if (Number.isFinite(n) && n === 0) return 'corrupt';
                return 'unknown';
            } catch (err) {
                const text = `${err && err.code || ''} ${err && err.message || ''}`;
                if (/corrupt|invalid checkpoint|invalid page|invalid magic|not a database/i.test(text)) return 'corrupt';
                return 'unknown';
            }
        } finally {
            if (probeDb) await probeDb.close().catch(() => {});
            if (probeDir) { try { fs.rmSync(probeDir, { recursive: true, force: true }); } catch {} }
        }
    }
    async function recoverPublishedTemplate(failedStat) {
        try {
            const lockText = String(process.pid);
            const removeLockIfOwned = () => { try { if (fs.readFileSync(lock, 'utf8') === lockText) fs.unlinkSync(lock); } catch {} };
            const deadline = Date.now() + 6000; // another builder may be replacing the template
            while (Date.now() < deadline) {
                let current = null;
                try { current = fs.statSync(template); } catch {}
                if (!current || !sameEntry(current, failedStat)) {
                    if (templateReady()) return true;
                    await sleep(50);
                    continue;
                }
                const tmpLock = `${lock}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.recover`;
                let won = false;
                try { fs.writeFileSync(tmpLock, lockText, { flag: 'wx' }); try { fs.linkSync(tmpLock, lock); won = true; } catch (err) { if (err.code !== 'EEXIST') throw err; } } finally { try { fs.unlinkSync(tmpLock); } catch {} }
                if (won) {
                    process.once('exit', removeLockIfOwned);
                    try {
                        let now = null;
                        try { now = fs.statSync(template); } catch {}
                        if (!now || !sameEntry(now, failedStat)) return templateReady();
                        // Verify corruption under the build lock before deleting a published template.
                        const verdict = await probeTemplateHealth();
                        if (verdict === 'healthy') return true;
                        if (verdict !== 'corrupt') return false;
                        fs.rmSync(template, { recursive: true, force: true });
                        await buildTemplate();
                        return templateReady();
                    } catch { return false; }
                    finally { process.removeListener('exit', removeLockIfOwned); removeLockIfOwned(); }
                }
                await sleep(50);
            }
            return templateReady();
        } catch { return false; }
    }
    let db = null;
    let instance = null;
    let runDir = null;
    let server = null;
    let opening = null;
    const removeRunDir = () => { if (runDir) { try { fs.rmSync(runDir, { recursive: true, force: true }); } catch {} runDir = null; } };
    async function open() {
        if (db) return db;
        let cacheFailure = null;
        let templateStat = null;
        let cacheStage = 'ensure';
        try {
            await ensureTemplate();
            cacheStage = 'stat';
            try { templateStat = fs.statSync(template); } catch {}
            cacheStage = 'scratch';
            runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-chat-pglite-run-'));
            cacheStage = 'copy';
            fs.cpSync(template, runDir, { recursive: true });
            cacheStage = 'load';
            instance = new PGlite(runDir, { parsers });
            await instance.waitReady;
        } catch (err) {
            cacheFailure = err;
            if (instance) await instance.close().catch(() => {});
            instance = null;
            removeRunDir();
        }
        if (cacheFailure && cacheStage !== 'ensure' && cacheFailure.code !== 'OV_TEMPLATE_TIMEOUT') {
            const errText = `${cacheFailure.code || ''} ${cacheFailure.message || ''}`;
            const resourceError = /ENOSPC|EDQUOT|EROFS|EACCES|EMFILE|ENFILE|no space|quota/i.test(errText);
            let recovered = false;
            try {
                if (!resourceError && templateStat) {
                    if (!templateReady()) {
                        // A reader that already saw the template can catch a builder mid-replacement.
                        const waitUntil = Date.now() + 5000;
                        while (!templateReady() && Date.now() < waitUntil) await sleep(50);
                    }
                    if (templateReady()) recovered = await recoverPublishedTemplate(templateStat);
                } else if (cacheStage === 'copy' && (cacheFailure.code === 'ENOENT' || !fs.existsSync(template))) {
                    await ensureTemplate();
                    recovered = templateReady();
                }
            } catch { recovered = false; }
            if (recovered) {
                try {
                    runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-chat-pglite-run-'));
                    fs.cpSync(template, runDir, { recursive: true });
                    instance = new PGlite(runDir, { parsers });
                    await instance.waitReady;
                    cacheFailure = null;
                } catch (err) {
                    cacheFailure = err;
                    if (instance) await instance.close().catch(() => {});
                    instance = null;
                    removeRunDir();
                }
            }
        }
        let opened = null;
        try {
            if (cacheFailure) {
                // A broken/unreadable cache must never fail the tests: migrate a private copy instead.
                runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'openvibe-chat-pglite-run-'));
                instance = new PGlite(runDir, { parsers });
                await instance.waitReady;
                opened = createDb({ pglite: instance, service: 'chat-test', log: quiet });
                await opened.migrate({ dir: migrations, log: quiet });
            } else {
                opened = createDb({ pglite: instance, service: 'chat-test', log: quiet });
            }
        } catch (err) {
            if (opened) await opened.close().catch(() => {});
            if (instance) await instance.close().catch(() => {});
            instance = null; runDir && removeRunDir();
            throw err;
        }
        db = opened;
        globalThis.__ovChatTestDb = db;
        process.once('exit', removeRunDir);
        return db;
    }
    const ready = () => (opening ||= open().catch((err) => { opening = null; removeRunDir(); throw err; }));
    globalThis.__ovChatTestDbReady = ready;
    globalThis.__ovChatTestOwnerDb = () => db;
    globalThis.__ovChatTestDbClose = async () => {
        if (opening) await opening.catch(() => {});
        if (server) await server.stop().catch(() => {});
        if (instance) await instance.close().catch(() => {});
        server = null; instance = null; db = null; opening = null;
        removeRunDir();
    };
    globalThis.__ovChatTestChildEnv = async () => {
        await ready();
        if (!server) {
            const { PGLiteSocketServer } = require('@electric-sql/pglite-socket');
            // Several connections may be open at once (the child's migrator closing as its pool opens); the pool has one.
            server = new PGLiteSocketServer({ db: instance, port: 0, host: '127.0.0.1', maxConnections: 4 });
            await server.start();
        }
        const url = `postgres://postgres:test@127.0.0.1:${server.server.address().port}/postgres`;
        return { DATABASE_URL: url, DATABASE_DIRECT_URL: url, DATABASE_POOL_MAX: '1' };
    };
}
