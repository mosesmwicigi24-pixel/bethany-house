# Push subscription ownership: account-switch race

Status: **design and investigation only**. The current endpoints are not fixed by this document. Do not treat the draft device-association changes as protection against this race.

## Verified behavior and risk

`PushController::subscribe`, `subscribeExpo`, and `subscribeDevice` each unconditionally upsert a globally unique endpoint or push token to the authenticated user. A request from account A that has already been authenticated may arrive after account B registered the same installation and reassign its endpoint to A. A subsequent notification for A can then appear on the installation being used by B. A delayed unsubscribe from an earlier session of the **same** user can also remove the newer registration. These operations apply to browser Web Push, Expo, APNs, and FCM. The device ID currently supplied by a client is copyable and is not hardware identity.

`WebPushService::send` forwards notification title, body and data to the registered endpoint. Session renewal creates a new token while retaining the old session's start time, so neither token ID nor request arrival time reliably establishes the order of account switches. A local session check after a network response cannot undo a server write already accepted.

## Proposed protocol

This protocol is a design to implement and review, not a claim that possession of an installation key proves physical location or device health.

1. **Minimize push content first.** Make payloads sent through all four channels generic and free of account-specific details, identifiers, action tokens and sensitive deep-link data. Retrieve the actual notification only after authentication and server-side authorization. This mitigates disclosure from ownership races and already queued messages; a provider cannot reliably recall a delivered or queued push. Confirm functional effects on chat actions and other existing consumers before rollout.
2. **Enroll an installation credential.** Each supported installation generates and retains a private key using platform-protected storage when available. Register its public key through an authenticated, replay-protected challenge; bind it to a server installation record. Treat browser storage loss, app reinstall, key rotation and multiple browser profiles as new or recovered installations. On shared computers, an installation has separate authorized account links. A managed-machine helper, if later delivered, is a separate optional identity; do not equate it with this per-installation credential.
3. **Create a current sign-in generation.** After authentication and any required 2FA, have the active installation prove possession and request an association for the completed session. In a database transaction, serialize on the installation row, increment a server-issued monotonic generation, and bind it to the authenticated session lineage. A replacement token from session renewal retains that lineage and generation. Reject expired, revoked or otherwise invalid sessions, and require a fresh single-use server challenge bound to installation, account, session and purpose. Client clocks and client-provided sequence numbers are not authoritative.
4. **Bind and update subscriptions atomically.** Store the installation and generation alongside each subscription. In the same transaction, lock the installation and the endpoint ownership row (including the concurrent-first-insert case), verify the session lineage and current generation, and upsert only if they still match. Prevent a different installation from stealing an endpoint without an explicit, authenticated transfer protocol. A delayed request from A with an earlier generation must fail without changing the row after B's generation is current. Likewise, unsubscribe must match the installation, lineage and generation, so old cleanup cannot delete a newer registration. Enforce uniqueness in the database and use a transaction or equivalent conditional write; in-memory locks are insufficient across workers.
5. **Keep delivery authorization current.** Filter sends using active ownership and current account/session rules, and recheck immediately before enqueue/send. Even with that recheck, delivery can race with an account switch or remain queued at a provider, which is why step 1 remains necessary. Revoke or deactivate associations on logout, administrative revocation, expired leases and credential rotation according to explicit retention and account-switch rules. Audit ownership changes without logging private keys, raw push tokens or sensitive location data.
6. **Handle unavailable proof safely.** Authentication and normal app use continue when push registration cannot be verified, but the installation must not receive account-specific push content. Use a generic push or no push under a deliberate compatibility policy; surface registration failures and allow a later safe retry. Device proof must never replace password, MFA, authorization or an administrator's independently authenticated approval.

The protocol must address out-of-order *login* responses too: the client should discard stale responses and synchronize its final active session with the server, while server state transitions use a single serialized authority. Concurrent sign-ins on one installation and sign-ins on different installations need distinct, explicitly tested semantics.

## Rollout and tests required

- Define and review the API, data migration, session-lineage lifecycle and server locking for PostgreSQL before implementation. Include cleanup, key recovery, abuse and rate limits, audit access controls and a rollback that preserves existing users' ability to sign in.
- Inventory deployed Web, Expo, Apple and Android versions and their registration, logout, renewal, notification-tap and action flows. Generic payloads must be compatible before detailed payloads are removed. Deploy versioned server support and upgraded clients behind a feature flag; verify adoption before enforcing proof. Existing clients must not silently regain unsafe detailed payloads through a legacy endpoint.
- Add PostgreSQL concurrency tests with controlled barriers: old A subscribe after B sign-in/subscribe, A request authenticated before a switch but committed after it, simultaneous first registrations, stale same-account unsubscribe, token renewal, revoked/expired session, transaction retry and duplicate submissions. Assert both the response and the persisted owner/generation.
- Add platform tests for rapid switches, offline/reconnect, process termination, stale login completion, reinstall, cleared browser storage, key rotation, shared devices and multiple browser profiles. Exercise actual APNs, FCM, Expo and Web Push test environments, including messages queued before logout; verify no account-specific text is exposed after switching.
- Monitor generic-push delivery, failed proofs, association conflicts and retries using non-sensitive metrics. Enable enforcement gradually and verify supported client versions before expanding it. Keep rollback of the feature flag and API support separate from any forward-only migration; do not erase subscription or audit data as a rollback shortcut.

## Unknowns requiring verification

- Production versions, installation credential availability and notification payload/action dependencies for each surface.
- Whether `X-Device-Id` is stable in every deployed client, and whether it is shared or copied. It is not adequate proof even if stable.
- Current provider queue behavior, push entitlement configuration and every notification's content classification.
- Which existing session and device records can safely carry a new immutable lineage, and how currently active sessions are upgraded without lockout.
- Atomic transfer semantics for an endpoint that legitimately changes installation, especially after restore or reinstall.
- Availability and usability of non-exportable keys on each supported platform; browser profiles, Safari and Chrome cannot be assumed to share an installation key.

No production or migration action has been performed for this proposal.
