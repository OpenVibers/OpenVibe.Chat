'use strict';
/**
 * A loopback port for a test server that must know its own address before it starts (ALLOWED_ORIGINS, CHAT_WEB_URL).
 *
 * A port the system chose (listen(0)) is the system's to give out again the moment it is closed: beside other tests,
 * another server or an outgoing connection had it by the time ours asked (decor-updates-chrome, 12-31: EADDRINUSE).
 * These ports lie below the range the system hands out by itself (32768 up on Linux, 49152 up on macOS), so only this
 * function gives them, at random, and only one nothing listens on.
 */
const net = require('net');

const LOW = 20000, HIGH = 32000;

const isFree = (port) => new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
});

async function freePort() {
    for (let tries = 0; tries < 50; tries++) {
        const port = LOW + Math.floor(Math.random() * (HIGH - LOW));
        if (await isFree(port)) return port;
    }
    throw new Error(`no free port between ${LOW} and ${HIGH} in 50 tries`);
}

module.exports = { freePort, LOW, HIGH };
