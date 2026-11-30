// LOCAL RESEARCH PROTOTYPE ONLY. No transport, persistence or production authentication.
import { createPublicKey, generateKeyPairSync, randomBytes, randomUUID, sign, verify } from 'node:crypto';

export const AUDIENCE = 'https://hub.bethanyhouse.co.ke';
export const PURPOSE = 'bethany.managed-device-proof.v1';
const MAX_LIFETIME_MS = 60_000;
const MAX_CLOCK_SKEW_MS = 5_000;
const FIELDS = ['v', 'purpose', 'issuerKeyId', 'id', 'nonce', 'audience', 'account', 'session', 'device', 'association', 'browser', 'issuedAt', 'expiresAt'];
const TAG = Buffer.from('BHDP', 'ascii');

export class ProofError extends Error {
  constructor() { super('Device verification failed.'); this.name = 'ProofError'; }
}
const reject = () => { throw new ProofError(); };
const asciiId = (value, max = 128) => typeof value === 'string' && value.length > 0 && value.length <= max && !/[^A-Za-z0-9._:-]/.test(value);
const b64 = (value) => typeof value === 'string' && /^[A-Za-z0-9_-]+$/.test(value) && value.length <= 2048 && Buffer.from(value, 'base64url').toString('base64url') === value;
const verified = (algorithm, bytes, key, signature) => {
  try { return verify(algorithm, bytes, key, Buffer.from(signature, 'base64url')); } catch { return false; }
};
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const pubkey = (key, type) => {
  let parsed;
  try { parsed = createPublicKey(key); } catch { reject(); }
  if (parsed.asymmetricKeyType !== type) reject();
  return parsed;
};

/**
 * Stable signed bytes, not JSON: BHDP + uint8 version, then each text field
 * below as uint16 big-endian length + ASCII bytes, then 32 raw nonce bytes,
 * then issuedAt/expiresAt as unsigned uint64 big-endian milliseconds.
 * Every field is mandatory, no extras; non-ASCII identifiers are rejected.
 */
export function canonicalChallenge(c) {
  if (!object(c) || Object.keys(c).length !== FIELDS.length || FIELDS.some((k) => !Object.hasOwn(c, k))) reject();
  if (c.v !== 1 || c.purpose !== PURPOSE || !asciiId(c.issuerKeyId, 64) || !asciiId(c.id, 64) ||
      typeof c.nonce !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(c.nonce) || c.audience !== AUDIENCE ||
      !asciiId(c.account) || !asciiId(c.session) || !asciiId(c.device) || !asciiId(c.association) || !['Chrome', 'Safari'].includes(c.browser) ||
      !Number.isSafeInteger(c.issuedAt) || !Number.isSafeInteger(c.expiresAt) || c.issuedAt < 0 ||
      c.expiresAt <= c.issuedAt || c.expiresAt - c.issuedAt > MAX_LIFETIME_MS) reject();
  const nonce = Buffer.from(c.nonce, 'base64url');
  if (nonce.length !== 32 || nonce.toString('base64url') !== c.nonce) reject();
  const textFields = ['purpose', 'issuerKeyId', 'id', 'audience', 'account', 'session', 'device', 'association', 'browser'];
  const frames = textFields.map((field) => {
    const bytes = Buffer.from(c[field], 'ascii');
    const length = Buffer.alloc(2); length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  });
  const times = Buffer.alloc(16);
  times.writeBigUInt64BE(BigInt(c.issuedAt), 0);
  times.writeBigUInt64BE(BigInt(c.expiresAt), 8);
  return Buffer.concat([TAG, Buffer.from([c.v]), ...frames, nonce, times]);
}

/** Ephemeral software key: NOT Secure Enclave, NOT installed or persisted. */
export class DeviceHelper {
  #privateKey;
  #issuers = new Map();
  #deviceId;
  constructor(options) {
    if (!object(options)) reject();
    const { serverPublicKey, issuerKeyId, deviceId = randomUUID() } = options;
    if (!asciiId(deviceId) || !asciiId(issuerKeyId, 64)) reject();
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.#privateKey = pair.privateKey;
    this.publicKey = pair.publicKey.export({ type: 'spki', format: 'pem' });
    this.#deviceId = deviceId;
    this.trustIssuer(issuerKeyId, serverPublicKey);
  }
  get deviceId() { return this.#deviceId; }
  // Test-only explicit trust provisioning: a real helper needs authenticated,
  // signed issuer-key updates and a secure rotation/recovery policy.
  trustIssuer(keyId, publicKey) {
    if (!asciiId(keyId, 64) || this.#issuers.has(keyId)) reject();
    this.#issuers.set(keyId, pubkey(publicKey, 'ed25519'));
  }
  forgetIssuer(keyId) { this.#issuers.delete(keyId); }
  signChallenge(envelope, now = Date.now()) {
    if (!object(envelope) || !b64(envelope.serverSignature) || !Number.isSafeInteger(now)) reject();
    const bytes = canonicalChallenge(envelope.challenge);
    const c = envelope.challenge, issuer = this.#issuers.get(c.issuerKeyId);
    if (!issuer || c.device !== this.#deviceId || c.issuedAt > now + MAX_CLOCK_SKEW_MS || c.expiresAt <= now ||
        !verified(null, bytes, issuer, envelope.serverSignature)) reject();
    return sign('sha256', bytes, this.#privateKey).toString('base64url');
  }
}

/** All identities and approvals below are test fixtures, not real auth. */
export class DemoServer {
  #issuers = new Map();
  #currentIssuer;
  #devices = new Map();
  #sessions = new Map();
  #challenges = new Map();
  constructor() { this.rotateIssuer(); }
  get issuerKeyId() { return this.#currentIssuer; }
  get publicKey() { return this.#issuers.get(this.#currentIssuer).publicKey.export({ type: 'spki', format: 'pem' }); }
  // In-memory test operation only; production rotation requires authorization,
  // deployment, authenticated client updates, rollback and audit.
  rotateIssuer() {
    const id = randomUUID();
    this.#issuers.set(id, generateKeyPairSync('ed25519'));
    this.#currentIssuer = id;
    return { keyId: id, publicKey: this.publicKey };
  }
  retireIssuer(keyId) {
    if (!this.#issuers.has(keyId) || keyId === this.#currentIssuer) reject();
    this.#issuers.delete(keyId);
  }
  openSession(account) {
    if (!asciiId(account)) reject();
    const session = randomUUID();
    this.#sessions.set(session, { account, active: true });
    return session;
  }
  closeSession(session) {
    const existing = this.#sessions.get(session);
    if (existing) existing.active = false;
  }
  // Fixture flags are NOT authorization. Production must verify manager
  // authority, account consent and fresh step-up before each association.
  enroll(input) {
    if (!object(input)) reject();
    const { account, deviceId, publicKey, managerApproved, userConfirmed, stepUpVerified } = input;
    if (!asciiId(account) || !asciiId(deviceId) || typeof publicKey !== 'string' || publicKey.length > 4096 ||
        managerApproved !== true || userConfirmed !== true || stepUpVerified !== true) reject();
    const key = pubkey(publicKey, 'ec');
    if (key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') reject();
    const stored = this.#devices.get(deviceId);
    if (stored && (stored.revoked || !stored.key.export({ type: 'spki', format: 'der' }).equals(key.export({ type: 'spki', format: 'der' })))) reject();
    const device = stored ?? { key, revoked: false, accounts: new Map() };
    if (device.accounts.get(account)?.active) reject();
    // New epoch invalidates any outstanding proof from a revoked association.
    device.accounts.set(account, { active: true, epoch: randomUUID() });
    this.#devices.set(deviceId, device);
  }
  revoke(input) {
    if (!object(input)) reject();
    const { account, deviceId, managerApproved } = input;
    const device = this.#devices.get(deviceId);
    if (!device || device.revoked || !device.accounts.get(account)?.active || managerApproved !== true) reject();
    device.accounts.get(account).active = false; // Other accounts remain linked.
  }
  revokeDevice(input) {
    if (!object(input) || input.managerApproved !== true) reject();
    const device = this.#devices.get(input.deviceId);
    if (!device || device.revoked) reject();
    device.revoked = true; // Lost/compromised machine: all account links stop working.
  }
  issue(input, now = Date.now()) {
    if (!object(input)) reject();
    const { account, session, deviceId, browser, audience = AUDIENCE } = input;
    const active = this.#sessions.get(session), device = this.#devices.get(deviceId);
    if (!Number.isSafeInteger(now) || !active?.active || active.account !== account || !device || device.revoked || !device.accounts.get(account)?.active || audience !== AUDIENCE) reject();
    const challenge = { v: 1, purpose: PURPOSE, issuerKeyId: this.#currentIssuer,
      id: randomUUID(), nonce: randomBytes(32).toString('base64url'), audience,
      account, session, device: deviceId, association: device.accounts.get(account).epoch, browser, issuedAt: now, expiresAt: now + MAX_LIFETIME_MS };
    const bytes = canonicalChallenge(challenge);
    this.#challenges.set(challenge.id, { bytes, consumed: false });
    return { challenge, serverSignature: sign(null, bytes, this.#issuers.get(this.#currentIssuer).privateKey).toString('base64url') };
  }
  verify(input, now = Date.now()) {
    if (!object(input)) reject();
    const { envelope, proof, account, session } = input;
    if (!object(envelope) || !b64(proof) || !b64(envelope.serverSignature) || !Number.isSafeInteger(now)) reject();
    const c = envelope.challenge, bytes = canonicalChallenge(c);
    const stored = this.#challenges.get(c.id), active = this.#sessions.get(session), device = this.#devices.get(c.device), issuer = this.#issuers.get(c.issuerKeyId);
    if (!stored || stored.consumed || !stored.bytes.equals(bytes) || !issuer || !verified(null, bytes, issuer.publicKey, envelope.serverSignature) ||
        !active?.active || active.account !== account || c.account !== account || c.session !== session || !device || device.revoked ||
        !device.accounts.get(account)?.active || device.accounts.get(account).epoch !== c.association ||
        c.issuedAt > now + MAX_CLOCK_SKEW_MS || c.expiresAt <= now) reject();
    if (!verified('sha256', bytes, device.key, proof)) reject();
    // Synchronous in-process demo only. Production MUST atomically consume the
    // challenge in the same DB transaction as its server-side outcome.
    stored.consumed = true;
    return { verifiedDevice: c.device, account, browser: c.browser };
  }
}

// Validate native-messaging JSON before parsing: JSON.parse alone silently
// accepts duplicate keys, creating cross-parser ambiguity. This deliberately
// small parser validates structure and rejects duplicates at every depth.
function checkUniqueKeys(text) {
  let i = 0;
  const ws = () => { while (/[\t\n\r ]/.test(text[i] ?? '')) i++; };
  const stringToken = () => {
    if (text[i] !== '"') reject();
    const start = i++;
    while (i < text.length) {
      if (text[i] === '"') { i++; try { return JSON.parse(text.slice(start, i)); } catch { reject(); } }
      if (text[i] === '\\') { i++; if (i >= text.length) reject(); }
      i++;
    }
    reject();
  };
  const value = (depth) => {
    if (depth > 32) reject();
    ws();
    if (text[i] === '"') { stringToken(); return; }
    if (text[i] === '{') {
      i++; ws(); const seen = new Set();
      if (text[i] === '}') { i++; return; }
      while (true) {
        ws(); const key = stringToken(); if (seen.has(key)) reject(); seen.add(key);
        ws(); if (text[i++] !== ':') reject(); value(depth + 1); ws();
        const next = text[i++]; if (next === '}') return; if (next !== ',') reject();
      }
    }
    if (text[i] === '[') {
      i++; ws(); if (text[i] === ']') { i++; return; }
      while (true) { value(depth + 1); ws(); const next = text[i++]; if (next === ']') return; if (next !== ',') reject(); }
    }
    const start = i;
    while (i < text.length && !/[\t\n\r ,\]}]/.test(text[i])) i++;
    if (start === i) reject();
    try { JSON.parse(text.slice(start, i)); } catch { reject(); }
  };
  value(0); ws(); if (i !== text.length) reject();
}

/** Chrome native messaging uses 4-byte little-endian framing. No host installed. */
export function decodeNativeMessage(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < 4) reject();
  const size = frame.readUInt32LE(0);
  if (size === 0 || size > 1_048_576 || frame.length !== size + 4) reject();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(4));
    checkUniqueKeys(text);
    const value = JSON.parse(text);
    if (!object(value)) reject();
    return value;
  } catch { reject(); }
}
export function encodeNativeMessage(message) {
  let data;
  try { data = Buffer.from(JSON.stringify(message), 'utf8'); } catch { reject(); }
  if (data.length === 0 || data.length > 1_048_576) reject();
  const header = Buffer.alloc(4); header.writeUInt32LE(data.length);
  return Buffer.concat([header, data]);
}
