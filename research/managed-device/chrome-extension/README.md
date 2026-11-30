# Chrome transport research (disabled)

This is a **local research fixture, not a released extension**. The committed
service worker always disables the bridge. Do not install, enable, package, or
connect it to production. No native host manifest, host executable, signing
identity, helper installation, enrollment, server API or real browser test is
provided here. Safari requires a separate implementation.

Run tests with `npm test` or `node --test`. Mock tests exercise ordinary
JavaScript objects and a fake Chrome API. On a Mac with Xcode, an additional
schema test compiles the actual Swift `SignRequest` implementation and decodes
the extension's emitted request; it skips when the macOS toolchain is absent.
This is not a real native-host, browser or cryptographic integration test or
security certification. The test-only injected `enabled` flag does not exist
as a message or configuration the website can change.

The manifest limits externally-connectable pages to the exact Hub HTTPS origin.
The worker independently checks Chrome's sender origin and URL, requires a
top-level active tab, rejects incognito senders and extension-origin messages,
uses a fixed native-host name, restricts the request to the signed-challenge
envelope, validates bounded fields and response size, and fails closed on
errors and timeouts. It permits one request at a time with a 250 ms cooldown;
timeout does not cancel an underlying native process, and this in-memory limit
resets with the extension worker; it is not a substitute
for durable backend and native-host rate limits. It does not ask for or transmit passwords, bearer tokens,
device inventory, location, or arbitrary signing requests. Challenges contain
synthetic account/session identifiers in the related test fixture; never log
real challenge contents. All responses on failure are generic.

Origin checking is not protection from XSS or compromised Hub pages, extensions,
the local operating system, and it cannot prevent remote relay. A native helper
must verify the server signature, audience, device key and validity window;
the backend must independently authenticate the user and session, verify the
proof and association, and atomically consume a single-use challenge. Neither
browser origin nor a successful signature alone verifies physical co-location,
hardware provenance or authorization. Unknown or unavailable devices must not
gain privileges or suppress security alerts.

Before any real deployment, independently review the complete protocol and
install flow. Obtain a stable extension ID from signed, managed distribution;
install a native-host manifest whose `allowed_origins` contains **only** that
exact `chrome-extension://<verified-id>/` origin. A Chrome host name alone is
not caller authentication. Verify the registered binary's signing identity,
extension-update policy, profile management, native message framing and size
limits, trusted sender context, helper failure/restart behavior and concurrency
on actual supported machines. Review how navigation, tab lifecycle, session
switches, 2FA, revocation and server-issued challenge expiry interact, and
provide an authenticated fallback. Do not allow a website or extension message
to configure the host allowlist, issuer keys, expected account or session, or
the feature's enabled state. Additional design and unresolved questions are in
the parent research README and `backend/docs/managed-device-integration.md`.
