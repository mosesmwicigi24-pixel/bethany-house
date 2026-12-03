import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';

// A minimal asynchronous IndexedDB fake lets a session change occur while
// the actual queue implementation is awaiting a database operation.
let token = 'session-A';
let rows = [];
let nextId = 1;
let pauseNextOpen = false;
let resumeOpen;
let notifyOpen;
const opened = () => new Promise((resolve) => { notifyOpen = resolve; });
const db = {
    close() {},
    transaction() {
        const tx = {};
        const store = {
            getAll() {
                const req = {};
                globalThis.queueMicrotask(() => { req.result = rows.map((row) => ({ ...row })); req.onsuccess?.(); });
                return req;
            },
            add(row) { rows.push({ ...row, id: nextId++ }); globalThis.queueMicrotask(() => tx.oncomplete?.()); },
            delete(id) { rows = rows.filter((row) => row.id !== id); },
        };
        tx.objectStore = () => store;
        return tx;
    },
};
globalThis.indexedDB = { open() {
    const req = {};
    const finish = () => { req.result = db; req.onsuccess?.(); };
    if (pauseNextOpen) { pauseNextOpen = false; resumeOpen = finish; globalThis.queueMicrotask(() => notifyOpen?.()); }
    else globalThis.queueMicrotask(finish);
    return req;
} };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
globalThis.__offlineToken = () => token;
const { outputFiles } = await build({
    entryPoints: ['src/lib/offlineQueue.ts'], bundle: true, write: false,
    platform: 'browser', format: 'esm', target: 'es2020',
    plugins: [{ name: 'token', setup(plugin) {
        plugin.onResolve({ filter: /^@\/api\/client$/ }, () => ({ path: 'client', namespace: 'test' }));
        plugin.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: 'export const tokenStorage = { get: () => globalThis.__offlineToken() };', loader: 'js' }));
    } }],
});
const { enqueueOffline, queueSignOutBehindUpdates, isNetworkFailure, SIGN_OUT_URL } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

assert.equal(isNetworkFailure({ reason: 'session_changed', message: 'changed' }), false);
assert.equal(isNetworkFailure({ message: 'network error' }), true);

// The operation's token is captured before awaiting IndexedDB, and replacing
// A's absolute count must not delete B's pending count with the same key.
rows = [{ id: nextId++, token: 'session-A', dedupeKey: 'progress:42:0', url: '/a', body: { quantity_done: 10 } },
    { id: nextId++, token: 'session-B', dedupeKey: 'progress:42:0', url: '/b', body: { quantity_done: 99 } }];
token = 'session-A';
pauseNextOpen = true;
const opening = opened();
const update = enqueueOffline({ url: '/new-a', method: 'POST', body: { quantity_done: 11 }, dedupeKey: 'progress:42:0' });
await opening;
token = 'session-B';
resumeOpen();
await update;
assert.ok(rows.some((row) => row.url === '/b' && row.token === 'session-B'));
assert.ok(rows.some((row) => row.url === '/new-a' && row.token === 'session-A'));
assert.ok(!rows.some((row) => row.url === '/a'));
assert.equal(rows.find((row) => row.url === '/new-a')?.body.quantity_done, 11,
    'a later same-token count replaces the older count even after UI session scope changes');

// A delayed sign-out is queued with A's captured token after A's own work,
// even if another account becomes current before the second database open.
token = 'session-A';
rows = [{ id: nextId++, token: 'session-A', url: '/pending-a' },
    { id: nextId++, token: 'session-B', url: '/pending-b' }];
const origOpen = globalThis.indexedDB.open;
let opens = 0;
globalThis.indexedDB.open = (...args) => {
    opens++;
    if (opens === 2) pauseNextOpen = true;
    return origOpen(...args);
};
const waitingForSecondOpen = opened();
const signout = queueSignOutBehindUpdates('session-A');
await waitingForSecondOpen;
token = 'session-B';
resumeOpen();
assert.equal(await signout, 1);
assert.equal(rows.find((row) => row.url === SIGN_OUT_URL)?.token, 'session-A');
assert.ok(rows.some((row) => row.url === '/pending-b' && row.token === 'session-B'));
console.log('Offline queue session checks passed.');
