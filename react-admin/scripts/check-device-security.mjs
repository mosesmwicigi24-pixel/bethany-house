import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Buffer } from 'node:buffer';
import { transform } from 'esbuild';

// Test the first-request helper with fake browser APIs. No real location is read.
const source = await readFile(new URL('../src/lib/signInLocationPermission.ts', import.meta.url), 'utf8');
const { code } = await transform(source, { loader: 'ts', format: 'esm', target: 'es2020' });
let run = 0;
async function fresh() {
    const encoded = Buffer.from(`${code}\n// case ${run++}`).toString('base64');
    return import(`data:text/javascript;base64,${encoded}`);
}
function environment({ storageBlocked = false, behavior = 'success' } = {}) {
    const entries = new Map();
    let requests = 0;
    let timeout;
    globalThis.window = { setTimeout: (callback) => { timeout = callback; return 1; }, clearTimeout: () => {} };
    globalThis.localStorage = {
        getItem: (key) => { if (storageBlocked) throw new Error('blocked'); return entries.get(key) ?? null; },
        setItem: (key, value) => { if (storageBlocked) throw new Error('blocked'); entries.set(key, value); },
    };
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { geolocation: {
        getCurrentPosition: (success, failure) => {
            requests++;
            if (behavior === 'success') success({ coords: { latitude: -1.28, longitude: 36.82 } });
            if (behavior === 'denied') failure({ code: 1 });
            if (behavior === 'throws') throw new Error('unavailable');
        },
    } } });
    return { entries, requests: () => requests, timeout: () => timeout?.() };
}

for (const behavior of ['success', 'denied', 'throws']) {
    const env = environment({ behavior });
    const helper = await fresh();
    helper.requestInitialSignInLocationPermission();
    await helper.waitForInitialSignInLocationPermission();
    helper.requestInitialSignInLocationPermission();
    assert.equal(env.requests(), 1, `${behavior}: request at most once`);
    assert.deepEqual([...env.entries.values()], ['1'], `${behavior}: only a request marker is stored`);
}
{
    const env = environment({ storageBlocked: true });
    const helper = await fresh();
    helper.requestInitialSignInLocationPermission();
    await helper.waitForInitialSignInLocationPermission();
    assert.equal(env.requests(), 0, 'blocked storage must not cause recurring prompts');
}
{
    const env = environment({ behavior: 'pending' });
    const helper = await fresh();
    helper.requestInitialSignInLocationPermission();
    const result = helper.waitForInitialSignInLocationPermission();
    env.timeout();
    await result;
    assert.equal(env.requests(), 1, 'an ignored permission request times out');
}
console.log('Device location permission checks passed with synthetic browser APIs.');
