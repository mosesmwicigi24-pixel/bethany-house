import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { build } from 'esbuild';

// Exercise the actual Axios interceptors with synthetic sessions and adapters.
// No network, real sign-in credentials, or browser location is used.
const { outputFiles } = await build({
    stdin: { contents: 'export * from "./src/api/client"; export { profileApi } from "./src/api/profile"; export { userSecurityApi } from "./src/api/userSecurity"; export { pushApi } from "./src/api/push"; export { useAuthStore } from "./src/store/auth.store"; export { QueryClient } from "@tanstack/react-query";', resolveDir: process.cwd(), loader: 'ts' },
    bundle: true, write: false,
    platform: 'browser', format: 'esm', target: 'es2020',
    define: { 'import.meta.env.VITE_API_URL': '"/api"' },
    plugins: [{ name: 'test-security-prompts', setup(plugin) {
        plugin.onResolve({ filter: /^@\/store\/security\.store$/ }, () => ({ path: 'prompts', namespace: 'test' }));
        plugin.onResolve({ filter: /^@\/lib\/native$/ }, () => ({ path: 'native', namespace: 'test' }));
        plugin.onResolve({ filter: /^@\/lib\/(returningUser|pushRegistration|offlineQueue)$/ }, (args) => ({ path: args.path, namespace: 'test' }));
        plugin.onResolve({ filter: /^@\/store\/toast\.store$/ }, () => ({ path: 'toast', namespace: 'test' }));
        plugin.onLoad({ filter: /.*/, namespace: 'test' }, (args) => ({ contents: args.path === 'native' ? '' : args.path === 'prompts' ? `
            export const waitForPinUnlock = () => globalThis.__waitForPinUnlock();
            export const waitForStepUp = () => globalThis.__waitForStepUp();
            export const resetSecurityPrompts = () => globalThis.__resetSecurityPrompts?.();
        ` : args.path === 'toast' ? 'export const useToastStore = { getState: () => ({ info() {} }) };' : args.path.endsWith('returningUser') ? 'export const rememberReturningUser = () => {}; export const forgetReturningUser = () => {};' : args.path.endsWith('pushRegistration') ? 'export const registerPush = () => {}; export const unregisterPush = (...args) => globalThis.__unregisterPush(...args);' : 'export const queueSignOutBehindUpdates = (...args) => globalThis.__queueSignOut(...args);', loader: 'js' }));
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
globalThis.__unregisterPush = async () => {};
globalThis.__queueSignOut = async () => 0;
globalThis.caches = { delete: async () => true };
const { api, put, get, profileApi, userSecurityApi, pushApi, useAuthStore, QueryClient, sessionBound, tokenStorage } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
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
    () => profileApi.removeDevice(42, 'session-A'),
    () => userSecurityApi.renameDevice(9, 42, 'Shared Mac', 'session-A'),
    () => userSecurityApi.removeDevice(9, 42, 'session-A'),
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

// Legacy unbound requests must also keep their first dispatched session on
// PIN retries, including a switch immediately after resolving the prompt.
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
    const operation = put('/legacy-unbound-action', { action: 'test' });
    await waiting;
    release();
    tokenStorage.set('session-B');
    await assert.rejects(operation, changed);
    assert.deepEqual(sent, ['Bearer session-A']);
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

// The same protection applies to older unbound requests elsewhere in the app.
{
    let finish;
    let dispatched;
    const started = new Promise((resolve) => { dispatched = resolve; });
    tokenStorage.set('session-A');
    api.defaults.adapter = (config) => new Promise((_, reject) => {
        dispatched(); finish = () => reject({ config, response: { status: 401, data: {} } });
    });
    const operation = get('/old-unbound-request');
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

// A's delayed offline task failure after B signs in is a session change, not
// an unscoped network failure that might be queued under B's token.
{
    let finish;
    let dispatched;
    const started = new Promise((resolve) => { dispatched = resolve; });
    tokenStorage.set('session-A');
    api.defaults.adapter = (config) => new Promise((_, reject) => {
        dispatched(); finish = () => reject({ config, message: 'offline' });
    });
    const operation = put('/v1/tailor/tasks/42/status', { action: 'start' }, sessionBound('session-A'));
    await started;
    tokenStorage.set('session-B');
    finish();
    await assert.rejects(operation, changed);
    assert.equal(tokenStorage.get(), 'session-B');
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

// Different sign-ins use different opaque query scopes. A pending request
// from A cannot populate B's scope, including when B's own fetch fails.
{
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const accountA = { id: 1, first_name: 'A' };
    const accountB = { id: 2, first_name: 'B' };
    api.defaults.adapter = async (config) => response(config, { token: 'session-A', user: accountA });
    await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    const scopeA = useAuthStore.getState().sessionScope;
    queryClient.setQueryData(['profile-devices', scopeA], { data: [{ name: 'A private device' }] });
    let finishA;
    let startedA;
    const dispatched = new Promise((resolve) => { startedA = resolve; });
    api.defaults.adapter = (config) => new Promise((resolve) => {
        startedA(); finishA = () => resolve(response(config, { data: [{ name: 'A late device' }] }));
    });
    const pendingA = queryClient.fetchQuery({ queryKey: ['profile-sessions', scopeA], queryFn: () => profileApi.sessions('session-A') });
    await dispatched;
    api.defaults.adapter = async (config) => response(config, { token: 'session-B', user: accountB });
    await useAuthStore.getState().login({ email: 'b@example.invalid', password: 'fake' });
    const scopeB = useAuthStore.getState().sessionScope;
    assert.notEqual(scopeA, scopeB);
    assert.equal(queryClient.getQueryData(['profile-devices', scopeB]), undefined);
    finishA();
    await assert.rejects(pendingA, changed);
    api.defaults.adapter = async (config) => { throw { config, response: { status: 500, data: {} } }; };
    await assert.rejects(queryClient.fetchQuery({ queryKey: ['profile-devices', scopeB], queryFn: () => profileApi.devices('session-B') }));
    assert.equal(queryClient.getQueryData(['profile-devices', scopeB]), undefined, 'failed B fetch must not show A data');
    assert.equal(queryClient.getQueryData(['profile-sessions', scopeB]), undefined, 'late A data must not reach B');
    useAuthStore.getState().clearAuth();
    assert.notEqual(useAuthStore.getState().sessionScope, scopeB);
    queryClient.clear();
}

// Startup /me responses from an old login cannot replace or clear a newer one.
for (const status of [200, 403]) {
    const accountA = { id: 1, first_name: 'A' };
    const accountB = { id: 2, first_name: 'B' };
    api.defaults.adapter = async (config) => response(config, { token: 'session-A', user: accountA });
    await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    let finish;
    let dispatched;
    const started = new Promise((resolve) => { dispatched = resolve; });
    api.defaults.adapter = (config) => new Promise((resolve, reject) => {
        dispatched(); finish = () => status === 200
            ? resolve(response(config, { user: accountA }))
            : reject({ config, response: { status: 403, data: {} } });
    });
    const oldFetch = useAuthStore.getState().fetchMe();
    await started;
    api.defaults.adapter = async (config) => response(config, { token: 'session-B', user: accountB });
    await useAuthStore.getState().login({ email: 'b@example.invalid', password: 'fake' });
    finish();
    await oldFetch;
    assert.equal(useAuthStore.getState().token, 'session-B');
    assert.equal(useAuthStore.getState().user.id, 2);
    assert.equal(tokenStorage.get(), 'session-B');
    useAuthStore.getState().clearAuth();
}

// A delayed logout is allowed to finish before a replacement login sends; it
// must neither revoke that new token nor clear its state or queue its work.
{
    const accountA = { id: 1, first_name: 'A' };
    const accountB = { id: 2, first_name: 'B' };
    api.defaults.adapter = async (config) => response(config, { token: 'session-A', user: accountA });
    await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    let release;
    let unregisterStarted;
    const started = new Promise((resolve) => { unregisterStarted = resolve; });
    globalThis.__unregisterPush = (token) => {
        assert.equal(token, 'session-A');
        unregisterStarted();
        return new Promise((resolve) => { release = resolve; });
    };
    const signoutCalls = [];
    const queueCalls = [];
    globalThis.__queueSignOut = async (token) => { queueCalls.push(token); return 0; };
    const logout = useAuthStore.getState().logout();
    await started;
    api.defaults.adapter = async (config) => {
        if (config.url.endsWith('/auth/logout')) signoutCalls.push(config.headers.Authorization);
        return response(config, { token: 'session-B', user: accountB });
    };
    const loginB = useAuthStore.getState().login({ email: 'b@example.invalid', password: 'fake' });
    release();
    await Promise.all([logout, loginB]);
    assert.deepEqual(signoutCalls, ['Bearer session-A']);
    assert.deepEqual(queueCalls, ['session-A']);
    assert.equal(useAuthStore.getState().token, 'session-B');
    assert.equal(useAuthStore.getState().user.id, 2);
    useAuthStore.getState().clearAuth();
    globalThis.__unregisterPush = async () => {};
    globalThis.__queueSignOut = async () => 0;
}

// A locked push-unsubscribe must not open a PIN dialog or deadlock logout.
{
    api.defaults.adapter = async (config) => response(config, { token: 'session-A', user: { id: 1 } });
    await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    let pinWaits = 0;
    globalThis.__waitForPinUnlock = () => { pinWaits++; return new Promise(() => {}); };
    globalThis.__unregisterPush = async (token) => { try { await pushApi.unsubscribe('https://push.invalid/a', token); } catch { /* expected locked refusal */ } };
    globalThis.__queueSignOut = async () => 0;
    const sent = [];
    api.defaults.adapter = async (config) => {
        sent.push([config.url, config.headers.Authorization]);
        if (config.url.endsWith('/push/unsubscribe')) throw { config, response: { status: 423, data: { reason: 'pin_locked' } } };
        if (config.url.endsWith('/auth/logout')) return response(config, {});
        return response(config, { token: 'session-B', user: { id: 2 } });
    };
    const logout = useAuthStore.getState().logout();
    const login = useAuthStore.getState().login({ email: 'b@example.invalid', password: 'fake' });
    await Promise.race([Promise.all([logout, login]), new Promise((_, reject) => globalThis.setTimeout(() => reject(new Error('locked logout hung')), 1000))]);
    assert.equal(pinWaits, 0);
    assert.ok(sent.some(([url, bearer]) => url.endsWith('/auth/logout') && bearer === 'Bearer session-A'));
    assert.equal(useAuthStore.getState().token, 'session-B');
    useAuthStore.getState().clearAuth();
    globalThis.__unregisterPush = async () => {};
}

// A slower login response cannot replace a later completed login.
{
    let finishA;
    let sentA;
    const started = new Promise((resolve) => { sentA = resolve; });
    api.defaults.adapter = (config) => new Promise((resolve) => {
        sentA(); finishA = () => resolve(response(config, { token: 'session-A', user: { id: 1 } }));
    });
    const loginA = useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    await started;
    api.defaults.adapter = async (config) => response(config, { token: 'session-B', user: { id: 2 } });
    await useAuthStore.getState().login({ email: 'b@example.invalid', password: 'fake' });
    finishA();
    await assert.rejects(loginA, changed);
    assert.equal(useAuthStore.getState().token, 'session-B');
    assert.equal(useAuthStore.getState().user.id, 2);
    useAuthStore.getState().clearAuth();
}

// A replacement login clears A's old prompt owners before exposing B.
{
    api.defaults.adapter = async (config) => response(config, { token: 'session-A', user: { id: 1 } });
    await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    const resetAt = [];
    globalThis.__resetSecurityPrompts = () => resetAt.push(tokenStorage.get());
    api.defaults.adapter = async (config) => response(config, { token: 'session-B', user: { id: 2 } });
    await useAuthStore.getState().login({ email: 'b@example.invalid', password: 'fake' });
    assert.deepEqual(resetAt, ['session-A']);
    assert.equal(tokenStorage.get(), 'session-B');
    globalThis.__resetSecurityPrompts = undefined;
    useAuthStore.getState().clearAuth();
}

// A stale tab can clear its own state without deleting another tab's token.
{
    api.defaults.adapter = async (config) => response(config, { token: 'session-A', user: { id: 1 } });
    await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    globalThis.localStorage.setItem('bh_admin_token', 'session-B');
    await useAuthStore.getState().logout();
    assert.equal(useAuthStore.getState().token, null);
    assert.equal(useAuthStore.getState().user, null);
    assert.equal(tokenStorage.get(), null, 'a stale tab must not adopt the replacement session');
    assert.equal(globalThis.localStorage.getItem('bh_admin_token'), 'session-B', 'replacement token must remain intact');
    tokenStorage.set('session-B'); // Explicit sign-in in this tab can adopt a session.
    tokenStorage.remove();
}

// A stale 2FA response, and a staged setup session shown on a recovery-code
// screen, must not replace a newer completed sign-in.
{
    api.defaults.adapter = async (config) => response(config, { requires_2fa: true, user_id: 1, challenge: 'challenge-A' });
    await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    let finish;
    let dispatched;
    const started = new Promise((resolve) => { dispatched = resolve; });
    api.defaults.adapter = (config) => new Promise((resolve) => {
        dispatched(); finish = () => resolve(response(config, { token: 'session-A', user: { id: 1 } }));
    });
    const verifyA = useAuthStore.getState().verify2fa(1, '123456');
    await started;
    api.defaults.adapter = async (config) => response(config, { token: 'session-B', user: { id: 2 } });
    await useAuthStore.getState().login({ email: 'b@example.invalid', password: 'fake' });
    finish();
    await assert.rejects(verifyA, changed);
    assert.equal(useAuthStore.getState().user.id, 2);
    useAuthStore.getState().clearAuth();

    api.defaults.adapter = async (config) => response(config, { requires_2fa_setup: true, user_id: 1, setup_token: 'setup-A' });
    await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
    api.defaults.adapter = async (config) => response(config, { token: 'session-A', user: { id: 1 }, recovery_codes: ['fake'] });
    const stagedA = await useAuthStore.getState().confirm2faSetup(1, '123456');
    api.defaults.adapter = async (config) => response(config, { token: 'session-B', user: { id: 2 } });
    await useAuthStore.getState().login({ email: 'b@example.invalid', password: 'fake' });
    assert.equal(useAuthStore.getState().completeLogin(stagedA), false);
    assert.equal(useAuthStore.getState().user.id, 2);
    useAuthStore.getState().clearAuth();
}
console.log('Session-bound security request checks passed.');
