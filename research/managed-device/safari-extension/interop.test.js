import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { installBridge, HUB_ORIGIN, REQUEST_TYPE } from './transport.js';

test('emitted native request decodes using the actual Swift SignRequest schema', { timeout: 60000 }, t => {
  const check = spawnSync('/usr/bin/xcrun', ['--find', 'swiftc'], { encoding: 'utf8' });
  if (check.error?.code === 'ENOENT' || check.status !== 0) return t.skip('macOS Swift toolchain unavailable');
  const sdk = spawnSync('/usr/bin/xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' });
  assert.equal(sdk.status, 0, sdk.stderr);
  const dir = mkdtempSync(join(tmpdir(), 'bethany-bridge-interop-'));
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const executable = join(dir, 'schema-harness');
    const target = process.arch === 'arm64' ? 'arm64-apple-macosx14.0' : 'x86_64-apple-macosx14.0';
    const compile = spawnSync(check.stdout.trim(), ['-target', target, '-sdk', sdk.stdout.trim(), '-module-cache-path', join(dir, 'cache'),
      resolve(here, '../macos-prototype/Sources/ManagedDevice/Challenge.swift'),
      resolve(here, 'schema-harness.swift'), '-o', executable], { encoding: 'utf8', timeout: 50000 });
    assert.equal(compile.status, 0, compile.stderr);
    let emitted;
    const api = { runtime: { onMessageExternal: { addListener() {} },
      sendNativeMessage(_host, payload, callback) { emitted = payload; callback({ ok: true, proof: 'test' }); } } };
    const bridge = installBridge(api, { enabled: true });
    const message = { type: REQUEST_TYPE, envelope: { serverSignature: 'A'.repeat(86), challenge: {
      v: 1, purpose: 'bethany.managed-device-proof.v1', issuerKeyId: 'issuer', id: 'id',
      nonce: 'A'.repeat(43), audience: HUB_ORIGIN, account: 'account', session: 'session',
      device: 'device', association: 'link', browser: 'Safari', issuedAt: 1000, expiresAt: 61000,
    } } };
    bridge(message, { origin: HUB_ORIGIN, url: HUB_ORIGIN, frameId: 0,
      tab: { id: 1, incognito: false, active: true }, documentLifecycle: 'active' }, () => {});
    assert.ok(emitted);
    const decoded = spawnSync(executable, [], { input: JSON.stringify(emitted), encoding: 'utf8', timeout: 5000 });
    assert.equal(decoded.status, 0, decoded.stderr);
    assert.equal(decoded.stdout.trim(), 'sign_challenge');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
