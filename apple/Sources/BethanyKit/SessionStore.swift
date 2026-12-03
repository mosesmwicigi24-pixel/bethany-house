import Foundation
import Observation

/// Opaque identity of the account and token that initiated asynchronous work.
public struct SessionContext: Sendable {
    let accountID: Int?
    let token: String
    let generation: UUID
}

/// The signed-in session, shared by every screen (react-admin's
/// auth.store.ts and security.store.ts in one place).
///
/// Owns the bearer token (Keychain), the person and their effective
/// permissions, the session policy and its idle clock, token renewal, and the
/// PIN-lock and step-up dialogs the API client waits on. Everything the apps
/// show is derived from `me`; nothing here computes business data.
@MainActor
@Observable
public final class SessionStore: SessionAuth {
    public enum State: Equatable {
        case starting
        case signedOut
        case signingIn
        case twoFactor(userId: Int, challenge: String)
        case twoFactorSetup(userId: Int, setupToken: String)
        case signedIn
    }

    public private(set) var state: State = .starting
    public private(set) var me: Me?
    public private(set) var permissions: PermissionSet = .none
    public private(set) var tokenExpiresAt: Date?
    public private(set) var sessionStartedAt: Date?
    /// Set when the API is unreachable at start (startup problem screen).
    public private(set) var startupError: APIError?
    /// A PIN-locked session (423): the overlay is up until unlock.
    public private(set) var pinLocked = false
    /// A step-up challenge is on screen.
    public private(set) var stepUp: StepUpChallenge?
    /// A download was held for approval (403 download_approval_required).
    public var heldDownload: JSONValue?
    /// Presented when the person has been idle past the policy (client-side
    /// mirror of SessionPolicy, so the app can show the lock before the next 401).
    public private(set) var idleLockedOut = false

    public let client: APIClient
    public let auth: AuthService
    public let keychain: Keychain
    public let device: DeviceIdentity
    public var pushRegistrar: PushRegistration?

    private var token: String?
    private var sessionGeneration = UUID()
    private var pinWaiters: [CheckedContinuation<Bool, Never>] = []
    private var stepUpWaiters: [CheckedContinuation<Bool, Never>] = []
    private var lastActivity = Date()
    private var renewalTask: Task<Void, Never>?
    private var idleTask: Task<Void, Never>?

    private static let tokenAccount = "bh_admin_token"
    private static let meCache = "bh_me_cache"

    public init(baseURL: URL, keychain: Keychain = Keychain(), flavor: AppFlavor = .hub, configuration: URLSessionConfiguration = .default) {
        self.flavor = flavor
        self.keychain = keychain
        self.device = DeviceIdentity.current(keychain: keychain)
        self.client = APIClient(baseURL: baseURL, device: device, configuration: configuration)
        self.auth = AuthService(client: client)
        self.token = keychain.string(for: Self.tokenAccount)
        Task { await client.attach(auth: self) }
    }

    // MARK: Start

    /// Restores the session: a cached `me` renders at once (offline too), then
    /// `/me` confirms it. Only 401/403 from `/me` clear the session; an
    /// unreachable API keeps the cached session and shows the startup problem.
    public func start() async {
        guard let startingToken = token else { state = .signedOut; return }
        if let cached = keychain.data(for: Self.meCache), let me = try? HubJSON.decoder.decode(Me.self, from: cached) {
            apply(me: me)
            state = .signedIn
        }
        let context = SessionContext(accountID: me?.id, token: startingToken, generation: sessionGeneration)
        do {
            let request = APIClient.Request(.get, "/v1/admin/auth/me")
            guard let response = try await sendIfCurrent(context, request: request) else { return }
            guard let json = response.json, let user = json["user"] else { throw APIError(status: 0, message: "Unexpected /me response") }
            let fresh = try AuthService.me(from: json, user: user)
            guard isCurrent(context), context.accountID == nil || fresh.id == context.accountID else { return }
            apply(me: fresh)
            state = .signedIn
            startupError = nil
            scheduleRenewal()
            startIdleClock()
            await pushRegistrar?.register(after: self)
        } catch let e as APIError where e.status == 401 || e.status == 403 {
            if isCurrent(context) { clearSession() }
        } catch let e as APIError {
            guard isCurrent(context) else { return }
            startupError = e
            if me == nil { state = .signedOut }
        } catch {
            guard isCurrent(context) else { return }
            startupError = APIError.transport(error.localizedDescription)
            if me == nil { state = .signedOut }
        }
    }

    // MARK: Sign-in

    public func signIn(email: String, password: String, remember: Bool) async throws {
        sessionGeneration = UUID()
        let generation = sessionGeneration
        state = .signingIn
        do {
            let outcome = try await auth.login(email: email, password: password, remember: remember)
            guard sessionGeneration == generation, state == .signingIn else { return }
            try await handle(outcome)
        } catch {
            guard sessionGeneration == generation else { return }
            state = .signedOut
            throw error
        }
    }

    public func verifyTwoFactor(code: String?, recoveryCode: String?) async throws {
        guard case .twoFactor(let uid, let challenge) = state else { return }
        let generation = sessionGeneration
        let result = try await auth.verifyTwoFactor(userId: uid, challenge: challenge, code: code, recoveryCode: recoveryCode)
        guard sessionGeneration == generation, state == .twoFactor(userId: uid, challenge: challenge) else { return }
        try await handle(result)
    }

    public func beginTwoFactorSetup() async throws -> AuthService.TwoFactorSetup {
        guard case .twoFactorSetup(let uid, let st) = state else { throw APIError(status: 0, message: "No setup in progress") }
        let generation = sessionGeneration
        let result = try await auth.beginTwoFactorSetup(userId: uid, setupToken: st)
        guard sessionGeneration == generation, state == .twoFactorSetup(userId: uid, setupToken: st) else { throw APIError(status: 0, message: "Sign-in changed") }
        return result
    }

    public func confirmTwoFactorSetup(code: String) async throws -> [String] {
        guard case .twoFactorSetup(let uid, let st) = state else { throw APIError(status: 0, message: "No setup in progress") }
        let generation = sessionGeneration
        let result = try await auth.confirmTwoFactorSetup(userId: uid, setupToken: st, code: code)
        guard sessionGeneration == generation, state == .twoFactorSetup(userId: uid, setupToken: st) else { throw APIError(status: 0, message: "Sign-in changed") }
        try await handle(result.outcome)
        return result.recoveryCodes
    }

    private func handle(_ outcome: AuthService.LoginOutcome) async throws {
        switch outcome {
        case .twoFactorRequired(let uid, let ch):
            state = .twoFactor(userId: uid, challenge: ch)
        case .twoFactorSetupRequired(let uid, let st):
            state = .twoFactorSetup(userId: uid, setupToken: st)
        case .session(let token, let me):
            self.token = token
            try? keychain.set(token, for: Self.tokenAccount)
            apply(me: me)
            // The login response does not carry expires_at; renew() reports it.
            tokenExpiresAt = nil
            sessionStartedAt = Date()
            state = .signedIn
            startupError = nil
            scheduleRenewal()
            startIdleClock()
            await pushRegistrar?.register(after: self)
        }
    }

    public func cancelSignIn() {
        sessionGeneration = UUID()
        state = .signedOut
    }

    // MARK: Session

    public func signOut() async {
        guard let token else { clearSession(); return }
        sessionGeneration = UUID()
        let context = SessionContext(accountID: me?.id, token: token, generation: sessionGeneration)
        await pushRegistrar?.unregister(after: self)
        guard isCurrent(context) else { return }
        let request = APIClient.Request(.post, "/v1/admin/auth/logout", body: .json(.object([:])))
        _ = try? await sendIfCurrent(context, request: request)
        if isCurrent(context) { clearSession() }
    }

    private func clearSession() {
        sessionGeneration = UUID()
        renewalTask?.cancel()
        idleTask?.cancel()
        token = nil
        keychain.remove(Self.tokenAccount)
        keychain.remove(Self.meCache)
        me = nil
        permissions = .none
        tokenExpiresAt = nil
        pinLocked = false
        stepUp = nil
        idleLockedOut = false
        state = .signedOut
        for w in pinWaiters { w.resume(returning: false) }
        pinWaiters.removeAll()
        for w in stepUpWaiters { w.resume(returning: false) }
        stepUpWaiters.removeAll()
    }

    public func captureSession(expectedAccountID: Int? = nil) -> SessionContext? {
        guard state == .signedIn, let me, let token, expectedAccountID == nil || expectedAccountID == me.id else { return nil }
        return SessionContext(accountID: me.id, token: token, generation: sessionGeneration)
    }

    public func isCurrent(_ context: SessionContext, requireSuperAdmin: Bool = false) -> Bool {
        token == context.token && sessionGeneration == context.generation && me?.id == context.accountID && (!requireSuperAdmin || me?.isSuperAdmin == true)
    }

    /// Return nothing when the session changed; never reuse the next person's bearer token.
    public func sendIfCurrent(_ context: SessionContext, request: APIClient.Request, requireSuperAdmin: Bool = false) async throws -> APIClient.Response? {
        var pinRetries = 3
        var stepUpRetries = 2
        while isCurrent(context, requireSuperAdmin: requireSuperAdmin) {
            do {
                let response = try await client.sendBound(request, token: context.token)
                guard isCurrent(context, requireSuperAdmin: requireSuperAdmin) else { return nil }
                return response
            } catch let error as APIError {
                guard isCurrent(context, requireSuperAdmin: requireSuperAdmin) else { return nil }
                if error.status == 401 {
                    clearSession()
                    throw error
                }
                if error.status == 423, error.raw?["reason"]?.string == "pin_locked", pinRetries > 0 {
                    pinRetries -= 1
                    guard await pinUnlock(for: context), isCurrent(context, requireSuperAdmin: requireSuperAdmin) else { return nil }
                    continue
                }
                if error.status == 403, error.raw?["code"]?.string == "step_up_required", stepUpRetries > 0 {
                    stepUpRetries -= 1
                    guard await stepUp(for: context, challenge: StepUpChallenge(json: error.raw)),
                          isCurrent(context, requireSuperAdmin: requireSuperAdmin) else { return nil }
                    continue
                }
                if error.status == 403, error.raw?["code"]?.string == "download_approval_required" { heldDownload = error.raw }
                throw error
            }
        }
        return nil
    }

    private func pinUnlock(for context: SessionContext) async -> Bool {
        guard isCurrent(context) else { return false }
        let unlocked = await withCheckedContinuation { continuation in
            guard isCurrent(context) else { continuation.resume(returning: false); return }
            pinLocked = true
            pinWaiters.append(continuation)
        }
        return unlocked && isCurrent(context)
    }

    private func stepUp(for context: SessionContext, challenge: StepUpChallenge) async -> Bool {
        guard isCurrent(context) else { return false }
        let confirmed = await withCheckedContinuation { continuation in
            guard isCurrent(context) else { continuation.resume(returning: false); return }
            stepUp = challenge
            stepUpWaiters.append(continuation)
        }
        return confirmed && isCurrent(context)
    }

    public func refreshMe(background: Bool = true) async {
        guard let context = captureSession() else { return }
        let request = APIClient.Request(.get, "/v1/admin/auth/me", background: background)
        do {
            guard let response = try await sendIfCurrent(context, request: request),
                  let json = response.json, let user = json["user"],
                  let fresh = try? AuthService.me(from: json, user: user),
                  isCurrent(context), fresh.id == context.accountID else { return }
            apply(me: fresh)
        } catch let error as APIError where error.status == 401 {
            if isCurrent(context) { clearSession() }
        } catch {
            // A failed background refresh does not change the active identity.
        }
    }

    private func apply(me: Me) {
        self.me = me
        permissions = PermissionSet(me: me)
        if let data = try? HubJSON.encoder.encode(me) { try? keychain.set(data, for: Self.meCache) }
    }

    /// Which app this is; decides home and what may be shown (`AppFlavor`).
    public let flavor: AppFlavor
    public var home: Route { flavor.home(for: permissions) }
    /// Signed in to an app this person may use (Tailors Hub needs production access).
    public var mayUseApp: Bool { flavor.mayUse(permissions) }

    public func can(_ permission: String) -> Bool { permissions.can(permission) }
    public func allows(_ gate: NavGate) -> Bool { gate.allows(permissions) }

    // MARK: Activity, idle, renewal

    /// Called by the apps on every user interaction (tap, key, scroll).
    public func touch() {
        lastActivity = Date()
    }

    /// Mirrors SessionPolicy on the client so a clerk sees the PIN lock, and
    /// an admin the sign-out, at the same moment the server would apply them,
    /// instead of on the next failed request.
    private func startIdleClock() {
        idleTask?.cancel()
        guard let policy = me?.sessionPolicy else { return }
        idleTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                guard let self else { return }
                let idle = Date().timeIntervalSince(self.lastActivity) / 60
                if idle > Double(policy.idleMinutes) {
                    if policy.onIdle == .pinLock {
                        self.pinLocked = true
                    } else {
                        self.idleLockedOut = true
                    }
                }
            }
        }
    }

    /// Renew before expiry: at 75% of the remaining life, and on foreground
    /// when less than a day remains. The server caps the new expiry at the
    /// role's absolute limit, so this never extends a session the policy would end.
    private func scheduleRenewal() {
        renewalTask?.cancel()
        renewalTask = Task { [weak self] in
            // First renewal soon after sign-in learns the real expiry.
            try? await Task.sleep(for: .seconds(5))
            while !Task.isCancelled {
                guard let self else { return }
                await self.renewNow()
                let wait = Self.renewalDelay(expiresAt: self.tokenExpiresAt, now: Date())
                try? await Task.sleep(for: .seconds(wait))
            }
        }
    }

    /// Seconds until the next renewal attempt. Exposed for tests.
    nonisolated public static func renewalDelay(expiresAt: Date?, now: Date) -> TimeInterval {
        guard let expiresAt else { return 6 * 3600 }
        let remaining = expiresAt.timeIntervalSince(now)
        if remaining <= 0 { return 60 }
        return max(60, min(remaining * 0.75, 12 * 3600))
    }

    public func renewNow() async {
        guard state == .signedIn, !pinLocked, let context = captureSession() else { return }
        do {
            let request = APIClient.Request(.post, "/v1/admin/auth/renew", body: .json(.object([:])))
            guard let response = try await sendIfCurrent(context, request: request),
                  isCurrent(context) else { return }
            let r = try AuthService.renewal(from: response.json)
            guard isCurrent(context) else { return }
            token = r.token
            try? keychain.set(r.token, for: Self.tokenAccount)
            tokenExpiresAt = r.expiresAt
            sessionStartedAt = r.sessionStartedAt ?? sessionStartedAt
        } catch let e as APIError where e.status == 409 {
            // Not renewable (kiosk token, no expiry): keep using it until it ends.
            if isCurrent(context) { renewalTask?.cancel() }
        } catch {
            // Offline or transient: the loop tries again.
        }
    }

    /// Foreground hook: confirm the session and renew when it is close.
    public func didBecomeActive() async {
        touch()
        idleLockedOut = false
        guard state == .signedIn else { return }
        await refreshMe(background: true)
        if let exp = tokenExpiresAt, exp.timeIntervalSinceNow < 86_400 { await renewNow() }
    }

    // MARK: PIN lock & step-up (SessionAuth)

    private func captureRequestContext() -> SessionContext? {
        guard let token, state == .signedIn || state == .starting else { return nil }
        return SessionContext(accountID: me?.id, token: token, generation: sessionGeneration)
    }
    nonisolated public func requestContext() async -> SessionContext? { await captureRequestContext() }
    nonisolated public func isRequestContextCurrent(_ context: SessionContext) async -> Bool { await isCurrent(context) }
    nonisolated public func expireIfCurrent(_ context: SessionContext) async {
        await MainActor.run { if self.isCurrent(context) { self.clearSession() } }
    }
    nonisolated public func awaitPinUnlock(for context: SessionContext) async -> Bool { await pinUnlock(for: context) }
    nonisolated public func awaitStepUp(_ challenge: StepUpChallenge, for context: SessionContext) async -> Bool { await stepUp(for: context, challenge: challenge) }
    nonisolated public func downloadHeld(_ payload: JSONValue?, for context: SessionContext) async {
        await MainActor.run { if self.isCurrent(context) { self.heldDownload = payload } }
    }

    nonisolated public func bearerToken() async -> String? { await token }

    nonisolated public func sessionExpired() async { await clearSession() }

    nonisolated public func awaitPinUnlock() async -> Bool {
        await withCheckedContinuation { c in
            Task { @MainActor in
                self.pinLocked = true
                self.pinWaiters.append(c)
            }
        }
    }

    nonisolated public func awaitStepUp(_ challenge: StepUpChallenge) async -> Bool {
        await withCheckedContinuation { c in
            Task { @MainActor in
                self.stepUp = challenge
                self.stepUpWaiters.append(c)
            }
        }
    }

    nonisolated public func downloadHeld(_ payload: JSONValue?) async {
        await MainActor.run { self.heldDownload = payload }
    }

    /// Terminal PIN entered on the lock overlay.
    public func unlock(pin: String) async throws {
        guard let context = captureRequestContext() else { throw APIError(status: 0, message: "Session changed") }
        try await sendCredentialRequest(.init(.post, "/v1/admin/auth/pin/unlock", body: .json(.object(["pin": .string(pin)]))), context: context)
        guard isCurrent(context) else { throw APIError(status: 0, message: "Session changed") }
        pinLocked = false
        touch()
        for w in pinWaiters { w.resume(returning: true) }
        pinWaiters.removeAll()
    }

    /// The person chose to sign out from the lock overlay instead.
    public func abandonLock() async {
        await signOut()
    }

    /// Step-up completed (password/TOTP here; passkey via PasskeyStepUp then `stepUpSucceeded`).
    public func stepUp(password: String?, code: String?) async throws {
        guard let context = captureRequestContext() else { throw APIError(status: 0, message: "Session changed") }
        var body: [String: JSONValue] = [:]
        if let password { body["password"] = .string(password) }
        if let code { body["code"] = .string(code) }
        try await sendCredentialRequest(.init(.post, "/v1/admin/auth/step-up", body: .json(.object(body))), context: context)
        guard isCurrent(context) else { throw APIError(status: 0, message: "Session changed") }
        stepUpSucceeded()
    }

    /// Credential challenges must never be replayed with a later account's bearer,
    /// and must not recursively present another PIN/step-up challenge.
    @discardableResult
    func sendCredentialRequest(_ request: APIClient.Request, context: SessionContext) async throws -> APIClient.Response {
        guard isCurrent(context) else { throw APIError(status: 0, message: "Session changed") }
        do {
            let response = try await client.sendBound(request, token: context.token)
            guard isCurrent(context) else { throw APIError(status: 0, message: "Session changed") }
            return response
        } catch let error as APIError {
            guard isCurrent(context) else { throw APIError(status: 0, message: "Session changed") }
            if error.status == 401 { clearSession() }
            throw error
        }
    }

    public func stepUpSucceeded() {
        stepUp = nil
        for w in stepUpWaiters { w.resume(returning: true) }
        stepUpWaiters.removeAll()
    }

    public func cancelStepUp() {
        stepUp = nil
        for w in stepUpWaiters { w.resume(returning: false) }
        stepUpWaiters.removeAll()
    }
}
