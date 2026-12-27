'use strict';
// The visible-name guard: Shared's whole-tree audit, with this repo's exceptions matched one occurrence each.
// Shared's own exception matching keys on file + expression, so one listed @handle would also excuse a second,
// bare use of the same expression in the same file. Here every exception names one occurrence (its `context`
// must appear on the finding's line) and is used at most once, so an extra occurrence is a failure.
const fs = require('node:fs');
const path = require('node:path');
const { auditTree } = require('openvibe-shared/name-display-audit');

function nameFailures(root, exceptions) {
    const failures = [];
    const valid = [];
    exceptions.forEach((e) => {
        const ok = e && typeof e.file === 'string' && typeof e.expression === 'string'
            && typeof e.reason === 'string' && e.reason.trim()
            && typeof e.context === 'string' && e.context.includes(e.expression);
        if (ok) valid.push(e);
        else failures.push({ file: e && e.file, line: 1, expression: e && e.expression, reason: 'Name-audit exception needs a reason and a context that contains its expression.' });
    });
    const lines = new Map();
    const lineOf = (file, n) => {
        if (!lines.has(file)) lines.set(file, fs.readFileSync(path.join(root, file), 'utf8').split('\n'));
        return lines.get(file)[n - 1] || '';
    };
    const used = new Set();
    const findings = auditTree(root).slice().sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));
    for (const f of findings) {
        const text = lineOf(f.file, f.line);
        const i = valid.findIndex((e, j) => !used.has(j) && e.file === f.file && e.expression === f.expression && text.includes(e.context));
        if (i < 0) { failures.push(f); continue; }
        used.add(i);
    }
    valid.forEach((e, i) => {
        if (!used.has(i)) failures.push({ file: e.file, line: 1, expression: e.expression, reason: 'Unused name-audit exception (its occurrence is gone); remove it.' });
    });
    return failures;
}

module.exports = { nameFailures };
