import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';

// Exercise the actual Axios interceptors with synthetic sessions and adapters.
// No network, real sign-in credentials, or browser location is used.
const { outputFiles } = await build({
    stdin: { contents: 'export * from "./src/api/client"; export { profileApi } from "./src/api/profile";', resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false,
    platform: 'browser', format: 'esm', target: 'es2020',
    define: { 'import.meta.env.VITE_API_URL': '"/api"' },
    plugins: [{ name: 'test-security-prompts', setup(plugin) {
        plugin.onResolve({ filter: /^@\/store\/security\.store$/ }, () => ({ path: 'prompts', namespace: 'test' }));
        plugin.onResolve({ filter: /^@\/lib\/native$/ }, () => ({ path: 'native', namespace: 'test' }));
        plugin.onLoad({ filter: /.*/, namespace: 'test' }, (args) => ({ contents: args.path === 'native' ? '' : `
            export const waitForPinUnlock = () => globalThis.__waitForPinUnlock();
            export const waitForStepUp = () => globalThis.__waitForStepUp();
        `, loader: 'js' }));
    } }],
});
const storage = new Map();
globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
    removeItem: (key) => storage.delete(key),
};
let expired = 0;
globalThis.window = { addEventListener() {}, dispatchEvent(event) { if (event.type === 'auth:expired') expired++; } };
globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { maxTouchPoints: 0 } });
globalThis.__waitForStepUp = async () => true;
const { api, put, get, profileApi, sessionBound, tokenStorage } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
const changed = (error) => error?.reason === 'session_changed';
const response = (config, data = {}) => ({ config, data, status: 200, statusText: 'OK', headers: {} });

// A switch between starting an operation and the asynchronous request interceptor.
{
    let dispatched = 0;
    tokenStorage.set('session-A');
    api.defaults.adapter = async (config) => { dispatched++; return response(config); };
    const operation = profileApi.associateDevice(42, 'accept', 'Office Mac', 'session-A');
    tokenStorage.set('session-B');
    await assert.rejects(operation, changed);
    assert.equal(dispatched, 0, 'stale request must never reach the adapter');
}

// Location submission and the legacy device-name prompt use the same binding.
for (const operation of [
    () => profileApi.submitSignInLocation('event-1', { status: 'denied' }, 'session-A'),
    () => profileApi.renameDevice(42, 'Office Mac', 'session-A'),
]) {
    let dispatched = 0;
    tokenStorage.set('session-A');
    api.defaults.adapter = async (config) => { dispatched++; return response(config); };
    const pending = operation();
    tokenStorage.set('session-B');
    await assert.rejects(pending, changed);
    assert.equal(dispatched, 0);
}

// The first request is locked; after switching accounts it must not be replayed.
{
    let release;
    let waitStarted;
    const waiting = new Promise((resolve) => { waitStarted = resolve; });
    globalThis.__waitForPinUnlock = () => { waitStarted(); return new Promise((resolve) => { release = resolve; }); };
    const sent = [];
    tokenStorage.set('session-A');
    api.defaults.adapter = async (config) => {
        sent.push(config.headers.Authorization);
        throw { config, response: { status: 423, data: { reason: 'pin_locked' } } };
    };
    const operation = profileApi.associateDevice(42, 'accept', 'Office Mac', 'session-A');
    await waiting;
    tokenStorage.set('session-B');
    release();
    await assert.rejects(operation, changed);
    assert.deepEqual(sent, ['Bearer session-A'], 'retry must not use the replacement account');
}

// An old 401 must not sign the replacement session out.
{
    let finish;
    let dispatched;
    const started = new Promise((resolve) => { dispatched = resolve; });
    tokenStorage.set('session-A');
    api.defaults.adapter = (config) => new Promise((_, reject) => {
        dispatched(); finish = () => reject({ config, response: { status: 401, data: {} } });
    });
    const operation = get('/location', sessionBound('session-A'));
    await started;
    tokenStorage.set('session-B');
    finish();
    await assert.rejects(operation, changed);
    assert.equal(tokenStorage.get(), 'session-B');
    assert.equal(expired, 0);
}

// A step-up confirmation cannot replay the old action under another account.
{
    let release;
    let waitStarted;
    const waiting = new Promise((resolve) => { waitStarted = resolve; });
    globalThis.__waitForStepUp = () => { waitStarted(); return new Promise((resolve) => { release = resolve; }); };
    const sent = [];
    tokenStorage.set('session-A');
    api.defaults.adapter = async (config) => {
        sent.push(config.headers.Authorization);
        throw { config, response: { status: 403, data: { code: 'step_up_required' } } };
    };
    const operation = put('/association', {}, sessionBound('session-A'));
    await waiting;
    tokenStorage.set('session-B');
    release(true);
    await assert.rejects(operation, changed);
    assert.deepEqual(sent, ['Bearer session-A']);
}

// An explicit empty session is never silently treated as an unbound request.
{
    let dispatched = 0;
    tokenStorage.set('session-B');
    api.defaults.adapter = async (config) => { dispatched++; return response(config); };
    await assert.rejects(put('/association', {}, sessionBound('')), changed);
    assert.equal(dispatched, 0);
}

// An old success must not be delivered to the replacement session either.
{
    let finish;
    let dispatched;
    const started = new Promise((resolve) => { dispatched = resolve; });
    tokenStorage.set('session-A');
    api.defaults.adapter = (config) => new Promise((resolve) => {
        dispatched(); finish = () => resolve(response(config, { sensitive: true }));
    });
    const operation = get('/location', sessionBound('session-A'));
    await started;
    tokenStorage.set('session-B');
    finish();
    await assert.rejects(operation, changed);
}

// A current session still sends and retries with its own bearer.
{
    const sent = [];
    tokenStorage.set('session-A');
    globalThis.__waitForPinUnlock = async () => {};
    api.defaults.adapter = async (config) => {
        sent.push(config.headers.Authorization);
        if (sent.length === 1) throw { config, response: { status: 423, data: { reason: 'pin_locked' } } };
        return response(config, { ok: true });
    };
    assert.deepEqual(await put('/association', {}, sessionBound('session-A')), { ok: true });
    assert.deepEqual(sent, ['Bearer session-A', 'Bearer session-A']);
}
console.log('Session-bound security request checks passed.');
