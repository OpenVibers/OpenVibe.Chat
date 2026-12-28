'use strict';
const { fork } = require('child_process');

const DEFAULT_TIMEOUT_MS = 180000;

function runPartitionWorker({ script, part, of, env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS, forkImpl = fork }) {
    const child = forkImpl(script, [], { env: { ...env, OV_M3_PART: String(part), OV_M3_OF: String(of) } });
    let summary;
    let exit = null;
    let closed = false;
    let disconnected = false;
    let settled = false;
    let timer;
    const done = new Promise((resolve, reject) => {
        const finish = (ok, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (ok) resolve(value); else reject(value);
        };
        const check = () => {
            if (settled || !exit) return;
            if (exit.signal || exit.code !== 0) {
                finish(false, new Error(`crawl worker ${part} exited ${exit.signal ? `on ${exit.signal}` : exit.code}`));
                return;
            }
            if (!closed || !disconnected) return;
            if (!summary) finish(false, new Error(`crawl worker ${part} exited 0 without a summary`));
            else finish(true, summary);
        };
        timer = setTimeout(() => {
            try { child.kill('SIGKILL'); } catch { /* */ }
            finish(false, new Error(`crawl worker ${part} timed out`));
        }, timeoutMs);
        child.on('message', (m) => { summary = m; check(); });
        child.on('exit', (code, signal) => { exit = { code, signal }; check(); });
        child.on('close', () => { closed = true; check(); });
        child.on('disconnect', () => { disconnected = true; check(); });
        child.on('error', (e) => finish(false, e));
    });
    return { child, done };
}

module.exports = { runPartitionWorker, DEFAULT_TIMEOUT_MS };
