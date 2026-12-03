import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { DeviceHelper, DemoServer, ProofError, canonicalChallenge, encodeNativeMessage, decodeNativeMessage } from './protocol.mjs';

const approvals = { managerApproved: true, userConfirmed: true, stepUpVerified: true };
const setup = () => {
  const server = new DemoServer();
  const helper = new DeviceHelper({ serverPublicKey: server.publicKey, issuerKeyId: server.issuerKeyId });
  const account = 'employee-123', session = server.openSession(account);
  server.enroll({ account, deviceId: helper.deviceId, publicKey: helper.publicKey, ...approvals });
  const issue = (browser = 'Chrome', now = 1_000_000) => server.issue({ account, session, deviceId: helper.deviceId, browser }, now);
  return { server, helper, account, session, issue };
};
const bad = (fn) => assert.throws(fn, (err) => err instanceof ProofError && err.message === 'Device verification failed.');
const rawFrame = (text) => { const body = Buffer.from(text); const header = Buffer.alloc(4); header.writeUInt32LE(body.length); return Buffer.concat([header, body]); };

test('same enrolled helper can prove possession independently for Chrome and Safari sessions', () => {
  const { server, helper, account, session, issue } = setup();
  const chrome = issue('Chrome');
  assert.equal(server.verify({ envelope: chrome, proof: helper.signChallenge(chrome, 1_000_000), account, session }, 1_000_001).browser, 'Chrome');
  const safariSession = server.openSession(account);
  const safari = server.issue({ account, session: safariSession, deviceId: helper.deviceId, browser: 'Safari' }, 1_000_002);
  assert.equal(server.verify({ envelope: safari, proof: helper.signChallenge(safari, 1_000_002), account, session: safariSession }, 1_000_003).verifiedDevice, helper.deviceId);
});

test('a shared computer has separate account links and independent revocation', () => {
  const { server, helper, account, session, issue } = setup();
  const second = 'employee-456', secondSession = server.openSession(second);
  server.enroll({ account: second, deviceId: helper.deviceId, publicKey: helper.publicKey, ...approvals });
  const a = issue(), b = server.issue({ account: second, session: secondSession, deviceId: helper.deviceId, browser: 'Safari' }, 1_000_000);
  const proofA = helper.signChallenge(a, 1_000_000), proofB = helper.signChallenge(b, 1_000_000);
  server.revoke({ account, deviceId: helper.deviceId, managerApproved: true });
  bad(() => server.verify({ envelope: a, proof: proofA, account, session }, 1_000_001));
  assert.equal(server.verify({ envelope: b, proof: proofB, account: second, session: secondSession }, 1_000_001).account, second);
  bad(() => issue());
  server.enroll({ account, deviceId: helper.deviceId, publicKey: helper.publicKey, ...approvals });
  // The previous proof remains invalid even after this user is re-enrolled.
  bad(() => server.verify({ envelope: a, proof: proofA, account, session }, 1_000_001));
  const renewed = issue();
  assert.equal(server.verify({ envelope: renewed, proof: helper.signChallenge(renewed, 1_000_000), account, session }, 1_000_001).account, account);
  server.revokeDevice({ deviceId: helper.deviceId, managerApproved: true });
  bad(() => server.issue({ account: second, session: secondSession, deviceId: helper.deviceId, browser: 'Safari' }, 1_000_001));
  bad(() => server.enroll({ account, deviceId: helper.deviceId, publicKey: helper.publicKey, ...approvals }));
});

test('enrollment requires simulated manager, user and step-up approvals; device IDs cannot replace keys', () => {
  const server = new DemoServer(), helper = new DeviceHelper({ serverPublicKey: server.publicKey, issuerKeyId: server.issuerKeyId });
  const base = { account: 'a', deviceId: helper.deviceId, publicKey: helper.publicKey, ...approvals };
  for (const field of Object.keys(approvals)) bad(() => server.enroll({ ...base, [field]: false }));
  server.enroll(base); bad(() => server.enroll(base));
  const another = new DeviceHelper({ serverPublicKey: server.publicKey, issuerKeyId: server.issuerKeyId });
  bad(() => server.enroll({ ...base, account: 'b', publicKey: another.publicKey }));
});

test('issuer rotation needs explicit trust, retains old challenges until retirement, then rejects them', () => {
  const { server, helper, account, session, issue } = setup(), old = issue();
  const oldId = server.issuerKeyId, next = server.rotateIssuer();
  const fresh = server.issue({ account, session, deviceId: helper.deviceId, browser: 'Safari' }, 1_000_001);
  bad(() => helper.signChallenge(fresh, 1_000_001));
  helper.trustIssuer(next.keyId, next.publicKey);
  assert.equal(server.verify({ envelope: fresh, proof: helper.signChallenge(fresh, 1_000_001), account, session }, 1_000_002).account, account);
  const oldProof = helper.signChallenge(old, 1_000_000);
  server.retireIssuer(oldId);
  bad(() => server.verify({ envelope: old, proof: oldProof, account, session }, 1_000_002));
  helper.forgetIssuer(oldId);
  bad(() => helper.signChallenge(old, 1_000_002));
  bad(() => server.retireIssuer(next.keyId));
});

test('rejects replay, expired, revoked, or signed-out session', () => {
  const a = setup(), e = a.issue(), proof = a.helper.signChallenge(e, 1_000_000);
  a.server.verify({ envelope: e, proof, account: a.account, session: a.session }, 1_000_001);
  bad(() => a.server.verify({ envelope: e, proof, account: a.account, session: a.session }, 1_000_002));
  const b = setup(), expired = b.issue();
  bad(() => b.helper.signChallenge(expired, 1_060_000));
  bad(() => b.server.verify({ envelope: expired, proof: b.helper.signChallenge(expired, 1_000_000), account: b.account, session: b.session }, 1_060_000));
  const c = setup(), revoked = c.issue(), pending = c.helper.signChallenge(revoked, 1_000_000);
  c.server.revoke({ account: c.account, deviceId: c.helper.deviceId, managerApproved: true });
  bad(() => c.server.verify({ envelope: revoked, proof: pending, account: c.account, session: c.session }, 1_000_001));
  const d = setup(), ended = d.issue(); d.server.closeSession(d.session);
  bad(() => d.server.verify({ envelope: ended, proof: d.helper.signChallenge(ended, 1_000_000), account: d.account, session: d.session }, 1_000_001));
});

test('rejects wrong purpose, issuer, audience, account, session, tampering and foreign helper', () => {
  const a = setup(), e = a.issue();
  bad(() => a.server.issue({ account: a.account, session: a.session, deviceId: a.helper.deviceId, browser: 'Chrome', audience: 'https://evil.example' }, 1_000_000));
  for (const [key, value] of [['purpose', 'wrong-purpose'], ['issuerKeyId', 'unknown-issuer'], ['audience', 'https://evil.example'], ['account', 'other'], ['session', 'other'], ['nonce', 'A'.repeat(43)], ['browser', 'Safari'], ['expiresAt', 1_000_001]]) {
    bad(() => a.helper.signChallenge({ ...e, challenge: { ...e.challenge, [key]: value } }, 1_000_000));
  }
  const proof = a.helper.signChallenge(e, 1_000_000);
  bad(() => a.server.verify({ envelope: { ...e, serverSignature: 'AA' }, proof, account: a.account, session: a.session }, 1_000_001));
  bad(() => a.server.verify({ envelope: e, proof, account: 'other', session: a.session }, 1_000_001));
  const otherSession = a.server.openSession(a.account);
  bad(() => a.server.verify({ envelope: e, proof, account: a.account, session: otherSession }, 1_000_001));
  const other = new DeviceHelper({ serverPublicKey: a.server.publicKey, issuerKeyId: a.server.issuerKeyId });
  bad(() => other.signChallenge(e, 1_000_000));
  bad(() => a.server.verify({ envelope: e, proof: 'bad_signature', account: a.account, session: a.session }, 1_000_001));
  bad(() => a.server.verify({ envelope: e, proof, account: a.account, session: a.session }, Number.NaN));
});

test('deterministic canonical bytes match a separately implemented Python vector', () => {
  const vector = JSON.parse(readFileSync(new URL('./test_vectors.json', import.meta.url), 'utf8'));
  assert.equal(canonicalChallenge(vector.challenge).toString('hex'), vector.canonical_hex);
  assert.match(execFileSync('python3', [new URL('./verify_vectors.py', import.meta.url).pathname], { encoding: 'utf8' }), /PASS/);
  const reordered = Object.fromEntries(Object.entries(vector.challenge).reverse());
  assert.equal(canonicalChallenge(reordered).toString('hex'), vector.canonical_hex);
  bad(() => canonicalChallenge({ ...vector.challenge, account: 'ümlaut' }));
  bad(() => canonicalChallenge({ ...vector.challenge, account: 'user-42\n' }));
  bad(() => canonicalChallenge({ ...vector.challenge, extra: 'field' }));
  bad(() => canonicalChallenge({ ...vector.challenge, issuedAt: -1 }));
});

test('malformed inputs produce only a generic error', () => {
  const { server, helper, issue } = setup(), e = issue();
  bad(() => helper.signChallenge({ ...e, serverSignature: 'A' }, 1_000_000));
  bad(() => helper.signChallenge(null, 1_000_000));
  bad(() => helper.signChallenge(e, Number.NaN));
  bad(() => server.enroll(null)); bad(() => server.revoke(undefined)); bad(() => server.issue(null)); bad(() => server.verify(null));
  bad(() => new DeviceHelper({ serverPublicKey: 'invalid', issuerKeyId: 'issuer' }));
});

test('native framing rejects oversized, invalid UTF-8, malformed and duplicate JSON keys at all depths', () => {
  assert.deepEqual(decodeNativeMessage(encodeNativeMessage({ type: 'ping', inner: [{ a: 1 }, { a: 2 }] })), { type: 'ping', inner: [{ a: 1 }, { a: 2 }] });
  bad(() => decodeNativeMessage(Buffer.from([0, 0, 0, 0])));
  bad(() => decodeNativeMessage(Buffer.from([2, 0, 0, 0, 123])));
  bad(() => decodeNativeMessage(Buffer.from([255, 255, 255, 255])));
  bad(() => decodeNativeMessage(Buffer.from([1, 0, 0, 0, 255])));
  bad(() => decodeNativeMessage(encodeNativeMessage(null)));
  bad(() => decodeNativeMessage(rawFrame('{"key":1,"key":2}')));
  bad(() => decodeNativeMessage(rawFrame('{"outer":{"key":1,"\\u006bey":2}}')));
  bad(() => decodeNativeMessage(rawFrame('{"a":1,}')));
  bad(() => decodeNativeMessage(rawFrame('{"a":' + '['.repeat(34) + '0' + ']'.repeat(34) + '}')));
  bad(() => encodeNativeMessage({ payload: 'x'.repeat(1_048_577) }));
});
