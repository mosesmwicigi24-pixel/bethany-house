import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { setTimeout } from 'node:timers';
import { build } from 'esbuild';

// Exercise the real client/store with one browser tab and a shared-storage
// change from a second tab. No real accounts, network, or browser data.
const { outputFiles } = await build({
    stdin: {
        contents: 'export * from "./src/api/client"; export { useAuthStore } from "./src/store/auth.store"; export { getEcho, leaveEchoChannels, subscribeToUserChannel } from "./src/lib/echo"; export { fetchSignedFile } from "./src/api/signedFiles"; export { shipmentsApi } from "./src/api/shipments"; export { peopleApi } from "./src/api/people"; export { paymentMethodsApi } from "./src/api/setup";',
        resolveDir: process.cwd(), loader: 'ts',
    },
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2020',
    define: { 'import.meta.env.VITE_API_URL': '"/api"', 'import.meta.env.VITE_REVERB_PORT': '"9000"', 'import.meta.env.VITE_REVERB_APP_KEY': '"test"', 'import.meta.env.VITE_REVERB_HOST': '"localhost"', 'import.meta.env.VITE_REVERB_SCHEME': '"http"' },
    plugins: [{ name: 'cross-tab-mocks', setup(plugin) {
        plugin.onResolve({ filter: /^laravel-echo$/ }, () => ({ path: 'echo', namespace: 'test' }));
        plugin.onResolve({ filter: /^pusher-js$/ }, () => ({ path: 'pusher', namespace: 'test' }));
        plugin.onResolve({ filter: /^@\/store\/security\.store$/ }, () => ({ path: 'prompts', namespace: 'test' }));
        plugin.onResolve({ filter: /^@\/lib\/native$/ }, () => ({ path: 'native', namespace: 'test' }));
        plugin.onResolve({ filter: /^@\/lib\/(returningUser|pushRegistration|offlineQueue)$/ }, (args) => ({ path: args.path, namespace: 'test' }));
        plugin.onResolve({ filter: /^@\/store\/toast\.store$/ }, () => ({ path: 'toast', namespace: 'test' }));
        plugin.onLoad({ filter: /.*/, namespace: 'test' }, (args) => ({ contents: args.path === 'echo' ? `
            class Channel { listen(name, callback) { globalThis.__echoCallbacks[name] = callback; return this; } }
            export default class Echo { constructor(options) { globalThis.__echoCreated.push(options); }
                disconnect() { globalThis.__echoDisconnects++; } private() { return new Channel(); }
                leave(name) { globalThis.__echoLeaves.push(name); } }
        ` : args.path === 'pusher' ? 'export default class Pusher {};' : args.path === 'native' ? '' : args.path === 'prompts' ? `
            export const waitForPinUnlock = async () => {};
            export const waitForStepUp = async () => false;
            export const resetSecurityPrompts = () => globalThis.__promptResets++;
        ` : args.path === 'toast' ? 'export const useToastStore = { getState: () => ({ info() {} }) };' : args.path.endsWith('returningUser') ? 'export const rememberReturningUser = () => {}; export const forgetReturningUser = () => {};' : args.path.endsWith('pushRegistration') ? 'export const registerPush = () => {}; export const unregisterPush = async () => {};' : 'export const queueSignOutBehindUpdates = async () => 0;', loader: 'js' }));
    } }],
});
const shared = new Map(), perTab = new Map();
const fakeStorage = (map) => ({
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
});
globalThis.localStorage = fakeStorage(shared);
globalThis.sessionStorage = fakeStorage(perTab);
let listeners = new Map();
globalThis.window = {
    addEventListener(type, fn) { const list = listeners.get(type) ?? []; list.push(fn); listeners.set(type, list); },
    dispatchEvent(event) { for (const fn of listeners.get(event.type) ?? []) fn(event); },
};
globalThis.CustomEvent = class { constructor(type) { this.type = type; } };
globalThis.__promptResets = 0;
globalThis.__echoCallbacks = {};
globalThis.__echoCreated = [];
globalThis.__echoDisconnects = 0;
globalThis.__echoLeaves = [];
globalThis.caches = { delete: async () => true };
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { maxTouchPoints: 0 } });
const source = Buffer.from(outputFiles[0].contents).toString('base64');
const load = (id) => import(`data:text/javascript;base64,${source}#${id}`);
const { api, get, tokenStorage, useAuthStore, getEcho, leaveEchoChannels, subscribeToUserChannel, fetchSignedFile, shipmentsApi, peopleApi, paymentMethodsApi } = await load('first-tab');
const response = (config, data = {}) => ({ config, data, status: 200, statusText: 'OK', headers: {} });
const changed = (error) => error?.reason === 'session_changed';
api.defaults.adapter = async (config) => response(config, { token: 'session-A', user: { id: 1 } });
await useAuthStore.getState().login({ email: 'a@example.invalid', password: 'fake' });
assert.equal(useAuthStore.getState().user.id, 1);
assert.equal(globalThis.sessionStorage.getItem('bh_admin_tab_token'), 'session-A');
let notifications = 0;
subscribeToUserChannel(1, () => { notifications++; });
const oldConnection = getEcho();
assert.equal(globalThis.__echoCreated[0].auth.headers.Authorization, 'Bearer session-A');
let finishFile;
globalThis.fetch = () => new Promise((resolve) => { finishFile = () => resolve({ ok: true, json: async () => ({ url: '/private-file' }) }); });
const oldFile = fetchSignedFile('/issuer');

let finishA, failA, calls = 0;
api.defaults.adapter = (config) => new Promise((resolve, reject) => {
    calls++;
    if (config.url === '/private-a') finishA = () => resolve(response(config, { private: 'A' }));
    else failA = () => reject({ config, response: { status: 401, data: {} } });
});
const old = get('/private-a');
const old401 = get('/old-401');
while (!finishA || !failA) await new Promise((resolve) => setTimeout(resolve, 0));
// Tab B signs in. Even before the browser delivers the storage event, an
// unbound action from A cannot acquire B's token or dispatch to the server.
globalThis.localStorage.setItem('bh_admin_token', 'session-B');
assert.equal(tokenStorage.get(), null);
globalThis.__echoCallbacks['.notification.pushed']({});
assert.equal(notifications, 0, 'a queued socket event must not expose A to a replacement session');
finishFile();
await assert.rejects(oldFile, /session changed/i);
assert.throws(() => getEcho(), /session changed/i);
assert.equal(globalThis.__echoDisconnects, 1);
leaveEchoChannels(oldConnection, ['channel.1', 'presence.channel.1']);
assert.deepEqual(globalThis.__echoLeaves, ['channel.1', 'presence.channel.1']);
assert.equal(globalThis.__echoCreated.length, 1, 'cleanup must never create a replacement account socket');
await assert.rejects(get('/must-not-use-b'), changed);
assert.equal(calls, 2);
finishA();
await assert.rejects(old, changed);
failA();
await assert.rejects(old401, changed);
tokenStorage.remove();
assert.equal(globalThis.localStorage.getItem('bh_admin_token'), 'session-B', 'stale 401 or removal cannot delete B');

// Guest tracking, queries and reference data remain usable without picking up
// either person's admin bearer, including currency-specific checkout options.
const publicCalls = [];
api.defaults.adapter = async (config) => {
    publicCalls.push(config);
    return response(config, { data: [], message: 'ok' });
};
await shipmentsApi.publicTrack('public-token');
await shipmentsApi.submitQuery('public-token', { name: 'Visitor', email: 'visitor@example.invalid', message: 'Please help' });
await peopleApi.dialCountries();
await paymentMethodsApi.availableForSale('USD');
assert.equal(publicCalls.length, 4);
assert.ok(publicCalls.every((config) => config.headers.Authorization === undefined));
assert.equal(publicCalls[3].params.currency, 'USD');
let finishPublic;
api.defaults.adapter = (config) => new Promise((resolve) => { finishPublic = () => resolve(response(config, { message: 'sent' })); });
const pendingPublic = shipmentsApi.submitQuery('public-token', { name: 'Visitor', email: 'visitor@example.invalid', message: 'Please help' });
while (!finishPublic) await new Promise((resolve) => setTimeout(resolve, 0));
globalThis.localStorage.setItem('bh_admin_token', 'session-Z');
finishPublic();
assert.equal((await pendingPublic).message, 'sent', 'a public write is independent of admin session changes');
globalThis.localStorage.setItem('bh_admin_token', 'session-B');
api.defaults.adapter = async (config) => { throw { config, response: { status: 401, data: {} } }; };
await assert.rejects(shipmentsApi.publicTrack('bad-token'));
assert.equal(globalThis.localStorage.getItem('bh_admin_token'), 'session-B', 'public 401 must not sign out the administrator');
let cacheInvalidations = 0;
globalThis.window.addEventListener('auth:external-session-changed', () => { cacheInvalidations++; });
globalThis.window.dispatchEvent({ type: 'storage', key: 'bh_admin_token', newValue: 'session-B' });
assert.equal(useAuthStore.getState().token, null);
assert.equal(useAuthStore.getState().user, null);
assert.equal(globalThis.localStorage.getItem('bh_admin_token'), 'session-B');
assert.equal(globalThis.sessionStorage.getItem('bh_admin_tab_token'), '!bethany-session-invalidated!');
assert.notEqual(globalThis.sessionStorage.getItem('bh_admin_tab_token'), 'session-A', 'the old bearer must be removed from per-tab storage');
assert.equal(cacheInvalidations, 1);
assert.ok(globalThis.__promptResets > 0);

// Reopening the stale tab cannot silently adopt B's shared token.
listeners = new Map();
const reloaded = await load('same-tab-reloaded');
assert.equal(reloaded.useAuthStore.getState().isAuthenticated, false);
assert.equal(reloaded.tokenStorage.get(), null);
let authHeader;
reloaded.api.defaults.adapter = async (config) => {
    authHeader = config.headers.Authorization;
    return response(config, { token: 'session-C', user: { id: 3 } });
};
await reloaded.useAuthStore.getState().login({ email: 'c@example.invalid', password: 'fake' });
assert.equal(authHeader, undefined, 'explicit recovery sign-in must not send B\'s bearer');
assert.equal(reloaded.useAuthStore.getState().user.id, 3);
assert.equal(reloaded.tokenStorage.get(), 'session-C');
assert.equal(globalThis.localStorage.getItem('bh_admin_token'), 'session-C');
let cNotifications = 0;
reloaded.subscribeToUserChannel(3, () => { cNotifications++; });
const beforeDisconnects = globalThis.__echoDisconnects;
globalThis.localStorage.setItem('bh_admin_token', 'session-B');
globalThis.__echoCallbacks['.notification.pushed']({});
assert.equal(cNotifications, 0, 'queued C socket events are suppressed before storage notification');
globalThis.window.dispatchEvent({ type: 'storage', key: 'bh_admin_token', newValue: 'session-B' });
assert.equal(globalThis.__echoDisconnects, beforeDisconnects + 1, 'account transition disconnects the old websocket');
assert.equal(reloaded.useAuthStore.getState().user, null);

// A tab suspended during a replacement may miss the storage event. Its next
// load must discard A's stale bearer and cannot silently adopt B.
globalThis.sessionStorage.setItem('bh_admin_tab_token', 'session-A');
globalThis.localStorage.setItem('bh_admin_token', 'session-B');
listeners = new Map();
const missed = await load('missed-storage-event');
assert.equal(missed.tokenStorage.get(), null);
assert.equal(missed.useAuthStore.getState().isAuthenticated, false);
assert.equal(globalThis.sessionStorage.getItem('bh_admin_tab_token'), '!bethany-session-invalidated!');
assert.equal(globalThis.localStorage.getItem('bh_admin_token'), 'session-B');

// If the browser blocks per-tab storage, a restored shared bearer cannot be
// attributed safely. The person must explicitly sign in on this page again.
globalThis.sessionStorage = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('blocked'); }, removeItem() { throw new Error('blocked'); } };
listeners = new Map();
const blocked = await load('storage-blocked');
assert.equal(blocked.tokenStorage.get(), null);
assert.equal(blocked.useAuthStore.getState().isAuthenticated, false);
blocked.api.defaults.adapter = async (config) => {
    assert.equal(config.headers.Authorization, undefined);
    return response(config, { token: 'session-D', user: { id: 4 } });
};
await blocked.useAuthStore.getState().login({ email: 'd@example.invalid', password: 'fake' });
assert.equal(blocked.tokenStorage.get(), 'session-D');

// An anonymous sign-in started in this tab cannot overwrite an account that
// another tab installs while its response is in flight, even before the event.
let finishLogin;
blocked.api.defaults.adapter = (config) => new Promise((resolve) => {
    assert.equal(config.headers.Authorization, undefined);
    finishLogin = () => resolve(response(config, { token: 'session-F', user: { id: 6 } }));
});
const pendingLogin = blocked.useAuthStore.getState().login({ email: 'f@example.invalid', password: 'fake' });
while (!finishLogin) await new Promise((resolve) => setTimeout(resolve, 0));
globalThis.localStorage.setItem('bh_admin_token', 'session-E');
finishLogin();
await assert.rejects(pendingLogin, changed);
assert.equal(globalThis.localStorage.getItem('bh_admin_token'), 'session-E');
console.log('Cross-tab session isolation checks passed.');
