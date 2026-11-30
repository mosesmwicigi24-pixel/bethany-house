// Research only. The browser bridge is not an authenticator; the native helper
// and server must independently verify issuer, session, signature and replay.
export const HUB_ORIGIN = 'https://hub.bethanyhouse.co.ke';
export const HOST = 'ke.co.bethanyhouse.managed_device';
export const REQUEST_TYPE = 'BETHANY_DEVICE_PROOF_V1';
const FAIL = Object.freeze({ ok: false, error: 'Device verification unavailable.' });
const FIELDS = ['v', 'purpose', 'issuerKeyId', 'id', 'nonce', 'audience', 'account', 'session', 'device', 'association', 'browser', 'issuedAt', 'expiresAt'];
const MAX_REQUEST_BYTES = 8192;
const MAX_RESPONSE_BYTES = 1024;
const TIMEOUT_MS = 10000;
const MIN_ATTEMPT_INTERVAL_MS = 250;
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const exact = (v, keys) => obj(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const identifier = (v, max = 128) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9._:-]+$/.test(v);
const base64url = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);
const byteLength = v => new TextEncoder().encode(JSON.stringify(v)).length;

function approvedSender(sender) {
  if (!sender || sender.id !== undefined || sender.origin !== HUB_ORIGIN ||
      sender.frameId !== 0 || !Number.isInteger(sender.tab?.id) || sender.tab.id < 0 ||
      sender.tab.incognito !== false || sender.tab.active !== true || sender.documentLifecycle !== 'active') return false;
  try {
    const url = new URL(sender.url);
    return url.origin === HUB_ORIGIN && !url.username && !url.password;
  } catch { return false; }
}

function validRequest(message) {
  if (!exact(message, ['type', 'envelope']) || message.type !== REQUEST_TYPE ||
      !exact(message.envelope, ['challenge', 'serverSignature'])) return false;
  const { challenge: c, serverSignature } = message.envelope;
  if (!exact(c, FIELDS) || c.v !== 1 || c.purpose !== 'bethany.managed-device-proof.v1' ||
      c.audience !== HUB_ORIGIN || c.browser !== 'Chrome' ||
      !identifier(c.issuerKeyId, 64) || !identifier(c.id, 64) ||
      !['account', 'session', 'device', 'association'].every(k => identifier(c[k])) ||
      !base64url(c.nonce, 43) || c.nonce.length !== 43 ||
      !base64url(serverSignature, 86) || serverSignature.length !== 86 ||
      !Number.isSafeInteger(c.issuedAt) || !Number.isSafeInteger(c.expiresAt) || c.issuedAt < 0 ||
      c.expiresAt <= c.issuedAt || c.expiresAt - c.issuedAt > 60000) return false;
  try { return byteLength(message) <= MAX_REQUEST_BYTES; } catch { return false; }
}

function validResponse(response) {
  try {
    return exact(response, ['ok', 'proof']) && response.ok === true &&
      base64url(response.proof, 128) && byteLength(response) <= MAX_RESPONSE_BYTES;
  } catch { return false; }
}

/** Only externally-connectable Hub top-frame requests reach the native host. */
export function installBridge(api, { enabled = false, timeoutMs = TIMEOUT_MS, now = () => Date.now() } = {}) {
  let inFlight = false;
  let lastAttempt = null;
  const listener = (message, sender, sendResponse) => {
    if (!enabled || !approvedSender(sender) || !validRequest(message)) {
      sendResponse(FAIL);
      return false;
    }
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0 || inFlight ||
        (lastAttempt !== null && (time < lastAttempt || time - lastAttempt < MIN_ATTEMPT_INTERVAL_MS))) {
      sendResponse(FAIL);
      return false;
    }
    inFlight = true;
    lastAttempt = time;
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sendResponse(value);
    };
    const timer = setTimeout(() => finish(FAIL), timeoutMs);
    try {
      // Chrome supplies host identity via its allowlisted native-host manifest;
      // callers cannot select the host or submit arbitrary native messages.
      const nativeRequest = { type: 'sign_challenge', ...message.envelope };
      api.runtime.sendNativeMessage(HOST, nativeRequest, response => {
        // A timeout only answers the page; Chrome does not cancel the host.
        // Keep blocking new calls until its callback actually arrives.
        inFlight = false;
        if (api.runtime.lastError || !validResponse(response)) return finish(FAIL);
        return finish({ ok: true, proof: response.proof });
      });
    } catch { inFlight = false; finish(FAIL); }
    return true;
  };
  api.runtime.onMessageExternal.addListener(listener);
  return listener;
}
