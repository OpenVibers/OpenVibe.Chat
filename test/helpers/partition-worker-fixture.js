'use strict';
const mode = process.env.M3_WORKER_MODE || 'normal';
if (mode === 'normal') {
    process.send({ answered: 3, statuses: { 200: 3 }, totalPaths: 4, paths: ['/a', '/b', '/c', '/d'] }, () => process.disconnect());
} else if (mode === 'error') {
    process.exit(2);
} else if (mode === 'cancel') {
    process.send({ answered: 1 });
    setInterval(() => {}, 1000);
} else {
    setInterval(() => {}, 1000);
}
