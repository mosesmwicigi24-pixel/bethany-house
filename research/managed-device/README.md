# Managed-device identity: local protocol research

**Prototype only. Do not install, deploy, or use for authentication.** This local program creates software keys in memory, uses fake accounts and fake approval flags, and has no real browser extension, secure storage, server, database or production integration. It does not identify a physical computer, collect MAC addresses, bypass 2FA, use location, or contact the network. It demonstrates a proposed building block, not a finished managed-device product.

Run with Node 20+:

```sh
node --test protocol.test.mjs
```

## What the local simulation tests

An enrolled in-memory helper signs the server's Ed25519-signed challenge using a P-256 device key. The server's recorded challenge binds an explicit protocol purpose, issuer key ID, random 256-bit nonce, fixed Hub audience, account, session, enrolled device and account-association epoch, browser label, issue time and 60-second expiry. An association receives a new epoch when re-enrolled, so revoking and re-enrolling it cannot revive an old challenge. The helper checks the provisioned issuer signature and local clock; the demo server checks its own saved challenge, the current session and account, enrolled public key, expiry and revocation, and consumes a successful challenge exactly once. Issuer rotation and retirement are modeled as explicit **test operations**, not a secure production update mechanism. The same simulated helper proves possession in separate Chrome and Safari sessions. Browser labels are illustrative client data and are not proof of a browser or of physical location.

The tests exercise independent sessions and user associations on a shared computer, revocation of one user without revoking the other, machine-wide revocation, issuer key rotation, authorization flags, replay, expiry, ended sessions, wrong purpose/issuer/audience/account/session, challenge tampering, malformed signatures and native-message framing. Duplicate JSON keys, including escaped duplicates and nested duplicates, are rejected. They verify an in-process synchronous simulation; they are not browser, keychain, OS, network or database tests. Generic errors hide cryptographic exception details.

## Interoperable challenge encoding and independent vector

The signed challenge is a deliberately specified binary encoding, not a language-specific JSON serialization:

1. ASCII bytes `BHDP`, followed by an unsigned one-byte version (`01`).
2. The following nine fields, in this order, each as a **two-byte unsigned big-endian length** followed by the exact ASCII bytes: `purpose`, `issuerKeyId`, `id`, `audience`, `account`, `session`, `device`, `association`, `browser`. The purpose is exactly `bethany.managed-device-proof.v1`; audience is exactly `https://hub.bethanyhouse.co.ke`. Identifiers are nonempty restricted ASCII (maximum 128 bytes; issuer and challenge IDs maximum 64); browser is `Chrome` or `Safari`.
3. The 32 raw nonce bytes (the wire JSON represents them as canonical unpadded base64url).
4. `issuedAt` followed by `expiresAt`, each an unsigned **eight-byte big-endian** integer of Unix milliseconds, restricted to safe nonnegative integer values. Expiry is strictly after issue and no more than 60 seconds later.

All named fields are required, extra fields are rejected, and the purpose and issuer ID are part of the signed bytes. The complete synthetic input and expected hex bytes are in `test_vectors.json`. `verify_vectors.py` independently reconstructs those bytes with Python `struct`; the Node test checks its own encoding against the same vector and runs the Python reference. These are encoding vectors only, not cryptographic interoperability or hardware-attestation vectors.

## Production architecture to validate

1. A company administrator approves installation of a signed, notarized managed macOS app and its browser integrations; the user is told what device and sign-in information is recorded. Device enrollment uses a **freshly authenticated, authorized manager and account step-up**, not the fixture booleans in this prototype. If approval is absent, do not enroll. Provisioning should support managed shared computers without assuming a device belongs to only one account.
2. Where the exact target Mac and its entitlements support it, generate a **non-exportable P-256 signing key in Secure Enclave** using the Security framework; register only the public key with the server through authenticated enrollment. Verify code-signing identity, key access policy, actual Secure Enclave availability and recovery behavior on the intended devices. Hardware-backed status must remain **unverified** until attestation/provisioning has actually been checked; Secure Enclave and its use do not automatically prove corporate ownership, an uncompromised computer or physical co-location.
3. The server issues an unpredictable, short-lived, single-use challenge bound to its audience, authenticated account, session, enrolled key and intended purpose. It signs the challenge with an independently managed issuer key that the helper trusts. The helper verifies that signature, audience, expiry and key ID before signing. Server verifies the enrolled device public key, current account/session association, authorization, expiry and revocation. It consumes the challenge **atomically in durable storage**; distributed retries must not yield two successes. Apply request rate limits, replay prevention, maximum message sizes and key rotation; never put a bearer token, raw challenge or location into logs.
4. A signed Chrome extension must explicitly install a registered native messaging host with an allowlist for the extension's ID. Safari requires its own signed containing app and native app extension, with appropriate app-group/key-sharing and explicit enablement. The browser-to-extension bridge must accept requests only from the actual Hub origin, not arbitrary pages. Verify extension IDs, signed updates, origin, message schema, caller attribution and downgrade resistance on each supported browser/profile. Do not assume an extension in Chrome is available in Safari.
5. If extension, helper, hardware key, permission, network, fresh proof or attestation is unavailable, classify the session as **unverified browser/device**, alert according to policy and offer a clearly labeled, supervised fallback. Never fall back to a MAC address, IP address, copied browser ID, device label or synchronized passkey as proof of the same physical machine. An unverified device must not bypass password, 2FA or access controls. Device proof may inform alerts but is not a substitute for authorization.
6. Enrollment, revocation, re-enrollment after hardware replacement, help-desk recovery, lost machines, account removal, compromised extensions and server signing-key rotation need explicit procedures, audit events and tests. A cryptographic key identifies the provisioned key: malware, a signing-oracle abuse, remote relays, stolen logged-in sessions and admin mistakes remain threats. Do not promise that cross-browser recognition is silent on every platform or under every browser policy.

## Critical unimplemented controls

- **Real account authentication and manager authorization:** this demo uses fake strings/booleans. A caller must never be allowed to assert their own role, user, device or step-up state.
- **Durability/atomicity:** in-memory maps have no restart recovery, cluster-wide replay protection, rate limiting or operational monitoring. A production implementation needs database-backed constraints, transactional conditional consume and integration tests under concurrency.
- **Key storage and attestation:** keys here are ordinary process-memory software keys. No Secure Enclave, TPM, attestation, signed app, notarization or installation has been implemented or verified.
- **Channel binding:** the helper's pinned issuer key and audience checks are only a sketch. Validate real origin, extension identity, executable identity, native transport and all active account/session bindings. Chrome manifests' extension-origin allowlists and Safari sandboxing are not interchangeable. Do not expose a signing endpoint to arbitrary websites or local processes.
- **User presence and approval:** no UI or UX exists for enrollment, replacement, revocation, shared devices or security recovery. No location permissions or activity reports are implemented.
- **Browser compatibility:** Safari, Chrome, profiles, private browsing, extension management, OS updates and enterprise policies require real device tests. A localhost-based alternative can trigger browser local-network permission and needs its own origin and DNS-rebinding defenses; no localhost service is implemented here.
- **Data integrity and operational testing:** no production schema, deployment, scheduler, monitoring, incident handling or rollback integration exists. Run an independent security review before any user rollout.

## Primary references

- [Chrome native messaging and host origin allowlists](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging)
- [Safari web-extension messaging and app groups](https://developer.apple.com/documentation/safariservices/messaging-between-the-app-and-javascript-in-a-safari-web-extension)
- [Apple: protecting signing keys with Secure Enclave](https://developer.apple.com/documentation/security/protecting-keys-with-the-secure-enclave)
- [Chrome local-network access and loopback permission](https://developer.chrome.com/docs/modern-web-guidance/guides/security/local-network-access)
- [Apple: private Wi-Fi addresses can vary](https://support.apple.com/en-us/102509)
- [W3C WebAuthn: single- and multi-device credentials](https://www.w3.org/TR/webauthn/)
