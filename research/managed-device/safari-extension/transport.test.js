import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installBridge, HUB_ORIGIN, HOST, REQUEST_TYPE } from './transport.js';

const validMessage = () => ({ type: REQUEST_TYPE, envelope: { serverSignature: 'A'.repeat(86), challenge: {
  v: 1, purpose: 'bethany.managed-device-proof.v1', issuerKeyId: 'issuer', id: 'challenge', nonce: 'A'.repeat(43),
  audience: HUB_ORIGIN, account: 'account', session: 'session', device: 'device', association: 'link',
  browser: 'Safari', issuedAt: 1000, expiresAt: 61000,
} } });
const validSender = () => ({ origin: HUB_ORIGIN, url: `${HUB_ORIGIN}/admin/dashboard`, frameId: 0, tab: { id: 8, incognito: false, active: true }, documentLifecycle: 'active' });
const makeApi = (handler = (_host, _payload, cb) => cb({ ok: true, proof: 'signature' })) => {
  const calls = [];
  const api = { runtime: { onMessageExternal: { addListener(fn) { api.listener = fn; } },
    sendNativeMessage(host, payload, cb) { calls.push({ host, payload }); return handler(host, payload, cb, api); } } };
  return { api, calls };
};
const run = (listener, message = validMessage(), sender = validSender()) => new Promise(resolve => listener(message, sender, resolve));

test('shipped fixture is disabled, restricts the Hub origin, and native stub cannot sign', () => {
  const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
  const entry = readFileSync(new URL('./service-worker.js', import.meta.url), 'utf8');
  const native = readFileSync(new URL('./SafariWebExtensionHandler.swift', import.meta.url), 'utf8');
  assert.deepEqual(manifest.externally_connectable.matches, [`${HUB_ORIGIN}/*`]);
  assert.match(entry, /installBridge\(browser, \{ enabled: false \}\)/);
  assert.match(native, /"ok": false/);
  assert.doesNotMatch(native, /SecKey|sign_challenge|SecItem/);
});

test('committed default is inert and cannot be enabled by a page message', async () => {
  const { api, calls } = makeApi();
  const listener = installBridge(api);
  assert.equal(api.listener, listener);
  assert.equal((await run(listener)).ok, false);
  assert.equal((await run(listener, { type: 'ENABLE', enabled: true })).ok, false);
  assert.equal(calls.length, 0);
});

test('enabled test bridge sends only signed challenge envelope to fixed host', async () => {
  const { api, calls } = makeApi();
  const listener = installBridge(api, { enabled: true });
  const msg = validMessage();
  assert.deepEqual(await run(listener, msg), { ok: true, proof: 'signature' });
  assert.deepEqual(calls, [{ host: HOST, payload: { type: 'sign_challenge', ...msg.envelope } }]);
});

test('rejects foreign, spoofed, embedded, incognito, stale, and extension senders', async () => {
  const { api, calls } = makeApi();
  const listener = installBridge(api, { enabled: true });
  const cases = [
    { ...validSender(), origin: 'https://hub.bethanyhouse.co.ke.evil.example' },
    { ...validSender(), url: 'https://evil.example/' },
    { ...validSender(), url: 'http://hub.bethanyhouse.co.ke/' },
    { ...validSender(), url: 'https://user@hub.bethanyhouse.co.ke/' },
    { ...validSender(), origin: undefined },
    { ...validSender(), frameId: 1 },
    { ...validSender(), frameId: undefined },
    { ...validSender(), tab: { id: 8, incognito: true, active: true } },
    { ...validSender(), tab: { id: 8, incognito: false, active: false } },
    { ...validSender(), tab: { id: 8, incognito: false } },
    { ...validSender(), tab: { id: 8 } },
    { ...validSender(), tab: undefined },
    { ...validSender(), documentLifecycle: 'prerender' },
    { ...validSender(), documentLifecycle: undefined },
    { ...validSender(), id: 'otherextension' },
  ];
  for (const sender of cases) assert.equal((await run(listener, validMessage(), sender)).ok, false);
  assert.equal(calls.length, 0);
});

test('rejects unknown operations, fields, malformed schema, and excess sizes', async () => {
  const { api, calls } = makeApi();
  const listener = installBridge(api, { enabled: true });
  const cases = [];
  const badType = validMessage(); badType.type = 'sign_anything'; cases.push(badType);
  const extra = validMessage(); extra.envelope.token = 'credential'; cases.push(extra);
  const oversized = validMessage(); oversized.envelope.challenge.account = 'a'.repeat(9000); cases.push(oversized);
  const otherBrowser = validMessage(); otherBrowser.envelope.challenge.browser = 'Chrome'; cases.push(otherBrowser);
  const wrongHost = validMessage(); wrongHost.envelope.challenge.audience = 'https://evil.example'; cases.push(wrongHost);
  const shortSignature = validMessage(); shortSignature.envelope.serverSignature = 'x'; cases.push(shortSignature);
  const badLifetime = validMessage(); badLifetime.envelope.challenge.expiresAt = 61001; cases.push(badLifetime);
  const nested = validMessage(); nested.envelope.challenge.device = { nested: 'device' }; cases.push(nested);
  for (const message of cases) assert.equal((await run(listener, message)).ok, false);
  assert.equal(calls.length, 0);
});

test('host errors and invalid responses fail closed without exposing details', async () => {
  const responses = [undefined, { ok: true, proof: 'p', extra: 'private' }, { ok: true, proof: 'x'.repeat(10000) }, { ok: false, error: 'secret' }];
  for (const response of responses) {
    const { api } = makeApi((_host, _payload, cb) => cb(response));
    const result = await run(installBridge(api, { enabled: true }));
    assert.deepEqual(result, { ok: false, error: 'Device verification unavailable.' });
  }
  const { api } = makeApi((_host, _payload, cb, chrome) => { chrome.runtime.lastError = { message: 'private host error' }; cb({ ok: true, proof: 'x' }); });
  assert.equal((await run(installBridge(api, { enabled: true }))).ok, false);
});

test('timeout resolves once and ignores an eventual late native response', async () => {
  let respond, time = 1000;
  const { api } = makeApi((_host, _payload, cb) => { respond = cb; });
  const listener = installBridge(api, { enabled: true, timeoutMs: 5, now: () => time });
  let count = 0;
  const result = await new Promise(resolve => listener(validMessage(), validSender(), value => { count++; resolve(value); }));
  time = 2000;
  assert.equal((await run(listener)).ok, false, 'a timeout does not cancel the native host');
  respond({ ok: true, proof: 'late' });
  assert.equal(count, 1);
  assert.equal(result.ok, false);
  const retry = run(listener);
  respond({ ok: true, proof: 'new' });
  assert.equal((await retry).ok, true);
});

test('limits concurrent and rapid host calls, and refuses clock rollback', async () => {
  let time = 1000, respond;
  const { api, calls } = makeApi((_host, _payload, cb) => { respond = cb; });
  const listener = installBridge(api, { enabled: true, now: () => time });
  const first = run(listener);
  assert.equal((await run(listener)).ok, false);
  assert.equal(calls.length, 1);
  respond({ ok: true, proof: 'valid' });
  assert.equal((await first).ok, true);
  time = 1100;
  assert.equal((await run(listener)).ok, false);
  time = 999;
  assert.equal((await run(listener)).ok, false);
  time = 1250;
  const next = run(listener);
  assert.equal(calls.length, 2);
  respond({ ok: true, proof: 'valid' });
  assert.equal((await next).ok, true);
});
