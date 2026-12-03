import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';

const { outputFiles } = await build({
    entryPoints: ['src/lib/taskReplay.ts'], bundle: true, write: false,
    platform: 'node', format: 'esm', target: 'es2020',
});
const { replayTaskSnapshot } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);

const logout = '/api/v1/admin/auth/logout';
const item = (id, token, url) => ({ id, token, url, method: 'PUT', body: {} });
const queue = [item(1, 'A', '/first'), item(2, 'B', '/other'), item(3, 'A', '/later'), item(4, 'A', logout)];

for (const failure of [503, 429, 423, 408, 'network', 'delete']) {
    const sent = [];
    const removed = [];
    const count = await replayTaskSnapshot(queue, async (row) => {
        sent.push(row.id);
        if (row.id === 1 && failure === 'network') throw new Error('offline');
        return { ok: row.id !== 1 || failure === 'delete', status: row.id === 1 ? failure : 200 };
    }, async (id) => {
        if (id === 1 && failure === 'delete') throw new Error('indexeddb failure');
        removed.push(id);
    }, async () => { throw new Error('unexpected refusal'); });
    assert.deepEqual(sent, [1, 2], `${failure}: block later A updates and A logout, but replay B`);
    assert.deepEqual(removed, [2], `${failure}: keep failed A work`);
    assert.equal(count, 1);
}

// A later successful replay can process the retained work and sign out in
// order. A successful logout is never reported as a task update.
const order = [];
const removed = [];
const count = await replayTaskSnapshot(queue, async (row) => {
    order.push(row.id);
    return { ok: true, status: 200 };
}, async (id) => { removed.push(id); }, async () => { throw new Error('unexpected refusal'); });
assert.deepEqual(order, [1, 2, 3, 4]);
assert.deepEqual(removed, [1, 2, 3, 4]);
assert.equal(count, 3);

// Preserve the existing final-refusal behavior and user notification.
const refused = [];
const finalRemoved = [];
await replayTaskSnapshot([item(5, 'A', '/refused'), item(6, 'A', logout)], async (row) =>
    row.id === 5 ? { ok: false, status: 422 } : { ok: true, status: 200 },
async (id) => { finalRemoved.push(id); }, async (res) => { refused.push(res.status); });
assert.deepEqual(finalRemoved, [5, 6]);
assert.deepEqual(refused, [422]);

console.log('Offline task replay preserves per-session order after transient failures.');
