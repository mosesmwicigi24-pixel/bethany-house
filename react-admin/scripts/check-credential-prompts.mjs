import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';
// Actual prompt store, Axios API and passkey continuation; synthetic sessions only.
const { outputFiles } = await build({
    stdin: { contents: 'export * from "./src/store/security.store"; export * from "./src/components/security/credentialSession"; export { authApi } from "./src/api/auth"; export { api, tokenStorage } from "./src/api/client"; export { steppedUpFromFetch } from "./src/api/downloads";', resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2020',
    define: { 'import.meta.env.VITE_API_URL': '"/api"' },
    plugins: [{ name: 'native-stub', setup(p) {
        p.onResolve({ filter: /^@\/lib\/native$/ }, () => ({ path: 'native', namespace: 'test' }));
        p.onLoad({ filter: /.*/, namespace: 'test' }, () => ({ contents: '', loader: 'js' }));
    } }],
});
const storage = new Map();
globalThis.localStorage = { getItem: k => storage.get(k) ?? null, setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) };
globalThis.window = { addEventListener() {}, dispatchEvent() {} };
globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { maxTouchPoints: 0 } });
const s = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
const { tokenStorage, api, authApi } = s;
const result = config => ({ config, data: {}, status: 200, statusText: 'OK', headers: {} });

tokenStorage.set('session-A');
const stepA = s.waitForStepUp('password', 'password', 'session-A');
const oldStep = s.currentStepUpPrompt();
tokenStorage.set('session-B');
const stepB = s.waitForStepUp('totp', 'password', 'session-B');
const newStep = s.currentStepUpPrompt();
assert.equal(await stepA, false);
let done = false;
stepB.then(() => { done = true; });
s.stepUpFinished(true, oldStep);
s.stepUpFinished(false, oldStep);
await Promise.resolve();
assert.equal(done, false);
s.stepUpFinished(true, newStep);
assert.equal(await stepB, true);

tokenStorage.set('session-A');
const same1 = s.waitForStepUp('password', 'password', 'session-A');
const sameOwner = s.currentStepUpPrompt();
const same2 = s.waitForStepUp('password', 'password', 'session-A');
assert.equal(s.currentStepUpPrompt().id, sameOwner.id);
s.stepUpFinished(true, sameOwner);
assert.deepEqual(await Promise.all([same1, same2]), [true, true]);

tokenStorage.set('session-A');
const pinA = s.waitForPinUnlock('session-A').catch(e => e);
const oldPin = s.currentPinPrompt();
tokenStorage.set('session-B');
const pinB = s.waitForPinUnlock('session-B');
const newPin = s.currentPinPrompt();
assert.equal((await pinA).reason, 'session_changed');
let pinDone = false;
pinB.then(() => { pinDone = true; });
s.pinUnlocked(oldPin);
await Promise.resolve();
assert.equal(pinDone, false);
s.pinUnlocked(newPin);
await pinB;

tokenStorage.set('session-A');
const oldWait = s.waitForStepUp('passkey', 'password', 'session-A');
const owner = s.currentStepUpPrompt();
let finishOs, osStarted;
const started = new Promise(resolve => { osStarted = resolve; });
let submitted = 0;
const passkey = s.runSessionPasskey(owner, {
    options: async () => ({ options: {} }),
    assert: async () => { osStarted(); return new Promise(resolve => { finishOs = resolve; }); },
    submit: async () => { submitted++; },
});
await started;
tokenStorage.set('session-B');
const nextWait = s.waitForStepUp('password', 'password', 'session-B');
assert.equal(await oldWait, false);
finishOs({ signature: 'synthetic' });
assert.equal(await passkey, false);
assert.equal(submitted, 0);
s.stepUpFinished(false, s.currentStepUpPrompt());
assert.equal(await nextWait, false);

// The passkey ceremony succeeds normally when its owner remains current.
tokenStorage.set('session-A');
const happyWait = s.waitForStepUp('passkey', 'password', 'session-A');
const happyOwner = s.currentStepUpPrompt();
const observed = [];
assert.equal(await s.runSessionPasskey(happyOwner, {
    options: async token => { observed.push(token); return { options: {} }; },
    assert: async () => ({ signature: 'synthetic' }),
    submit: async (_credential, token) => { observed.push(token); },
}), true);
s.stepUpFinished(true, happyOwner);
assert.equal(await happyWait, true);
assert.deepEqual(observed, ['session-A', 'session-A']);

for (const request of [
    () => authApi.stepUp({ password: 'synthetic' }, 'session-A'),
    () => authApi.stepUp({ code: '000000' }, 'session-A'),
    () => authApi.passkeyStepUpOptions('session-A'),
    () => authApi.passkeyStepUp({ signature: 'synthetic' }, 'session-A'),
    () => authApi.unlockWithPin('0000', 'session-A'),
]) {
    let sent = 0;
    tokenStorage.set('session-A');
    api.defaults.adapter = async config => { sent++; return result(config); };
    const pending = request();
    tokenStorage.set('session-B');
    await assert.rejects(pending, e => e?.reason === 'session_changed');
    assert.equal(sent, 0);
}
tokenStorage.set('session-A');
let authorization;
api.defaults.adapter = async config => { authorization = config.headers.Authorization; return result(config); };
await authApi.unlockWithPin('0000', 'session-A');
assert.equal(authorization, 'Bearer session-A');

tokenStorage.set('session-A');
let resolveBody;
const slow403 = { status: 403, clone: () => ({ json: () => new Promise(resolve => { resolveBody = resolve; }) }) };
const backup = s.steppedUpFromFetch(slow403, 'session-A');
tokenStorage.set('session-B');
resolveBody({ code: 'step_up_required', method: 'password' });
assert.equal(await backup, false);
assert.equal(s.currentStepUpPrompt(), null);
console.log('Credential prompt ownership and session-bound dispatch checks passed.');
