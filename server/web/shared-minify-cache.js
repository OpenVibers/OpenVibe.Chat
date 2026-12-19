'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const minify = require('openvibe-shared/minify');

const sharedRoot = path.dirname(require.resolve('openvibe-shared/package.json'));
const cacheRoot = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'openvibe-shared-minify');
const version = crypto.createHash('sha256')
    .update(fs.readFileSync(path.join(sharedRoot, 'minify.js')))
    .update(require('terser/package.json').version)
    .update(require('clean-css/package.json').version)
    .digest('hex')
    .slice(0, 16);

const originalMinifyFile = minify.minifyFile;
const entryName = (name, data) => crypto.createHash('sha256').update(String(name)).update('\0').update(data).digest('hex');

minify.minifyFile = async function minifyFileCached(name, data) {
    if (!name.endsWith('.js') && !name.endsWith('.css')) return originalMinifyFile(name, data);
    const dir = path.join(cacheRoot, version);
    const file = path.join(dir, `${entryName(name, data)}.min`);
    try {
        const cached = fs.readFileSync(file);
        if (cached.length) return cached;
    } catch { /* cache miss */ }
    const output = await originalMinifyFile(name, data);
    try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
        fs.writeFileSync(temp, output, { mode: 0o600 });
        fs.renameSync(temp, file);
    } catch { /* a cache write failure leaves the minified body served */ }
    return output;
};
