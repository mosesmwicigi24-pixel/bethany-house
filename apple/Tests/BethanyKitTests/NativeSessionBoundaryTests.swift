import XCTest
@testable import BethanyKit

private final class BoundaryProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var held: BoundaryProtocol?
    nonisolated(unsafe) private static var heldPath: String?
    nonisolated(unsafe) private static var started: XCTestExpectation?
    nonisolated(unsafe) static var meMode = "ok"
    nonisolated(unsafe) static var requestHeaders: [String] = []
    nonisolated(unsafe) private static var loginCount = 0

    static func reset() { lock.lock(); defer { lock.unlock() }; held = nil; heldPath = nil; started = nil; meMode = "ok"; requestHeaders = []; loginCount = 0 }
    static func hold(_ path: String, started expectation: XCTestExpectation) { lock.lock(); defer { lock.unlock() }; heldPath = path; started = expectation }
    static func release(status: Int, body: String) {
        lock.lock(); let request = held; held = nil; lock.unlock()
        request?.finish(status: status, body: body)
    }
    static func headers() -> [String] { lock.lock(); defer { lock.unlock() }; return requestHeaders }
    static func setMe(_ mode: String) { lock.lock(); defer { lock.unlock() }; meMode = mode }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let path = request.url?.path ?? ""
        Self.lock.lock()
        if path.hasSuffix("/auth/login") { Self.loginCount += 1 }
        let b = Self.loginCount > 1
        if path == Self.heldPath {
            Self.held = self; Self.heldPath = nil
            Self.requestHeaders.append(request.value(forHTTPHeaderField: "Authorization") ?? "")
            let started = Self.started; Self.started = nil
            Self.lock.unlock(); started?.fulfill(); return
        }
        let mode = Self.meMode
        if path.hasSuffix("/auth/me"), mode == "pin" { Self.meMode = "ok" }
        if path.contains("sign-in-location") || path.hasSuffix("/kiosk/punch") { Self.requestHeaders.append(request.value(forHTTPHeaderField: "Authorization") ?? "") }
        Self.lock.unlock()
        if path.hasSuffix("/auth/login") {
            finish(status: 200, body: Self.user(id: b ? 2 : 1, token: b ? "token-b" : "token-a", role: "super_admin"))
        } else if path.hasSuffix("/auth/me") {
            if mode == "expired" { finish(status: 401, body: #"{"message":"expired"}"#) }
            else if mode == "pin" { finish(status: 423, body: #"{"reason":"pin_locked","message":"locked"}"#) }
            else if mode == "step" { Self.setMe("ok"); finish(status: 403, body: #"{"code":"step_up_required","method":"password"}"#) }
            else { finish(status: 200, body: Self.me(role: mode == "demoted" ? "staff" : "super_admin")) }
        } else { finish(status: 200, body: #"{"message":"ok"}"#) }
    }
    override func stopLoading() {}
    private func finish(status: Int, body: String) {
        guard let url = request.url, let response = HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"]) else { return }
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    static func user(id: Int, token: String, role: String) -> String { #"{"token":"\#(token)","user":{"id":\#(id),"first_name":"Test","email":"test@example.invalid","roles":[{"name":"\#(role)"}]}}"# }
    static func me(role: String) -> String { #"{"user":{"id":1,"first_name":"Test","email":"test@example.invalid","roles":[{"name":"\#(role)"}]}}"# }
}

private actor BoundaryGate {
    private var continuation: CheckedContinuation<Void, Never>?
    private var opened = false
    func wait() async { if opened { return }; await withCheckedContinuation { continuation = $0 } }
    func open() { opened = true; continuation?.resume(); continuation = nil }
}

@MainActor
final class NativeSessionBoundaryTests: XCTestCase {
    func testLocationPermissionIsNotRepromptedAfterAllowOnceOrInterruptedRequest() {
        XCTAssertTrue(SignInLocationPermissionPolicy.shouldRequest(authorizationUndetermined: true, requestedPreviously: false))
        XCTAssertFalse(SignInLocationPermissionPolicy.shouldRequest(authorizationUndetermined: true, requestedPreviously: true))
        XCTAssertFalse(SignInLocationPermissionPolicy.shouldRequest(authorizationUndetermined: false, requestedPreviously: true))
    }
    private func makeStore() async -> SessionStore {
        BoundaryProtocol.reset()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [BoundaryProtocol.self]
        let store = SessionStore(baseURL: URL(string: "https://example.invalid/api")!, keychain: Keychain(service: "ke.co.bethanyhouse.test.\(UUID().uuidString)"), configuration: config)
        await store.client.attach(auth: store)
        return store
    }
    private func login(_ store: SessionStore, _ email: String) async throws { try await store.signIn(email: email, password: "test", remember: false) }
    private func waitForPin(_ store: SessionStore) async throws {
        for _ in 0..<100 { if store.pinLocked { return }; try await Task.sleep(for: .milliseconds(10)) }
        XCTFail("PIN challenge did not appear")
    }

    func testDelayedLocationAfterAccountSwitchIsDiscarded() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let context = try XCTUnwrap(store.captureSession(expectedAccountID: 1))
        let gate = BoundaryGate(); let ready = expectation(description: "location fix started")
        let task = Task { ready.fulfill(); await gate.wait(); return try await store.sendIfCurrent(context, request: .init(.put, "/v1/admin/profile/sign-in-location/test", body: .json(.object(["latitude": .number(1)])))) }
        await fulfillment(of: [ready], timeout: 2)
        await store.signOut(); try await login(store, "b@example.invalid"); await gate.open()
        let result = try await task.value
        XCTAssertNil(result)
        XCTAssertEqual(store.me?.id, 2)
        XCTAssertTrue(BoundaryProtocol.headers().isEmpty, "no old location should be transmitted under the new session")
        await store.signOut()
    }

    func testAlreadySentLocationIsPinnedAndLateResponseDiscarded() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let context = try XCTUnwrap(store.captureSession(expectedAccountID: 1))
        let ready = expectation(description: "request sent")
        BoundaryProtocol.hold("/api/v1/admin/profile/sign-in-location/test", started: ready)
        let task = Task { try await store.sendIfCurrent(context, request: .init(.put, "/v1/admin/profile/sign-in-location/test")) }
        await fulfillment(of: [ready], timeout: 2)
        await store.signOut(); try await login(store, "b@example.invalid")
        BoundaryProtocol.release(status: 200, body: #"{"message":"ok"}"#)
        let result = try await task.value
        XCTAssertNil(result)
        XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer token-a"])
        XCTAssertEqual(store.me?.id, 2)
        await store.signOut()
    }

    func testBoundRequestCannotOverrideCapturedAuthorization() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let context = try XCTUnwrap(store.captureSession(expectedAccountID: 1))
        let request = APIClient.Request(.put, "/v1/admin/profile/sign-in-location/test", headers: ["authorization": "Bearer token-b"])
        let result = try await store.sendIfCurrent(context, request: request)
        XCTAssertNotNil(result)
        XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer token-a"])
        await store.signOut()
    }

    func testCurrentUnauthorizedExpiresSessionButLateUnauthorizedDoesNotExpireNextAccount() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let ready = expectation(description: "refresh sent")
        BoundaryProtocol.hold("/api/v1/admin/auth/me", started: ready)
        let task = Task { await store.refreshMe() }
        await fulfillment(of: [ready], timeout: 2)
        await store.signOut(); try await login(store, "b@example.invalid")
        BoundaryProtocol.release(status: 401, body: #"{"message":"expired"}"#)
        await task.value
        XCTAssertEqual(store.me?.id, 2)
        BoundaryProtocol.setMe("expired"); await store.refreshMe()
        XCTAssertNil(store.me)
        XCTAssertEqual(store.state, .signedOut)
    }

    func testGenericRequestPinsAccountAndRejectsLateUnauthorizedAndSuccess() async throws {
        for status in [401, 200] {
            let store = await makeStore(); try await login(store, "a@example.invalid")
            let ready = expectation(description: "generic request sent")
            BoundaryProtocol.hold("/api/v1/admin/protected", started: ready)
            let task = Task { try await store.client.get("/v1/admin/protected") }
            await fulfillment(of: [ready], timeout: 2)
            await store.signOut(); try await login(store, "b@example.invalid")
            BoundaryProtocol.release(status: status, body: #"{"message":"response"}"#)
            do { _ = try await task.value; XCTFail("A response must not be accepted by B") } catch {}
            XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer token-a"])
            XCTAssertEqual(store.me?.id, 2)
            await store.signOut()
        }
    }

    func testGenericCurrentUnauthorizedExpiresSessionAndPinRetries() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        BoundaryProtocol.setMe("pin")
        let pinTask = Task { try await store.client.get("/v1/admin/auth/me") }
        try await waitForPin(store)
        try await store.unlock(pin: "1234")
        _ = try await pinTask.value
        XCTAssertEqual(store.me?.id, 1)
        BoundaryProtocol.setMe("expired")
        do { _ = try await store.client.get("/v1/admin/auth/me"); XCTFail("Expected 401") } catch {}
        XCTAssertEqual(store.state, .signedOut)
        XCTAssertNil(store.me)
    }

    func testCredentialDispatchCannotUseNextAccountsToken() async throws {
        for path in ["/v1/admin/auth/pin/unlock", "/v1/admin/auth/step-up"] {
            let store = await makeStore(); try await login(store, "a@example.invalid")
            let context = try XCTUnwrap(store.captureSession())
            await store.signOut(); try await login(store, "b@example.invalid")
            let request = APIClient.Request(.post, path, body: .json(.object(["password": .string("test-secret")])))
            do { try await store.sendCredentialRequest(request, context: context); XCTFail("stale credentials must not dispatch") } catch {}
            XCTAssertTrue(BoundaryProtocol.headers().isEmpty)
            XCTAssertEqual(store.me?.id, 2)
            await store.signOut()
        }
    }

    func testDispatchedCredentialsStayBoundToOriginalAccount() async throws {
        for path in ["/v1/admin/auth/pin/unlock", "/v1/admin/auth/step-up", "/v1/admin/auth/step-up/passkey"] {
            let store = await makeStore(); try await login(store, "a@example.invalid")
            let context = try XCTUnwrap(store.captureSession())
            let ready = expectation(description: "credential request sent")
            BoundaryProtocol.hold("/api\(path)", started: ready)
            let task = Task { try await store.sendCredentialRequest(.init(.post, path), context: context) }
            await fulfillment(of: [ready], timeout: 2)
            await store.signOut(); try await login(store, "b@example.invalid")
            BoundaryProtocol.release(status: 200, body: #"{"message":"ok"}"#)
            do { _ = try await task.value; XCTFail("late credential response must be discarded") } catch {}
            XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer token-a"])
            XCTAssertEqual(store.me?.id, 2)
            await store.signOut()
        }
    }

    func testCurrentCredentialUnauthorizedExpiresOnlyCurrentSession() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let ready = expectation(description: "unlock sent")
        BoundaryProtocol.hold("/api/v1/admin/auth/pin/unlock", started: ready)
        let task = Task { try await store.unlock(pin: "1234") }
        await fulfillment(of: [ready], timeout: 2)
        BoundaryProtocol.release(status: 401, body: #"{"message":"expired"}"#)
        do { try await task.value; XCTFail("Expected 401") } catch {}
        XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer token-a"])
        XCTAssertNil(store.me)
        XCTAssertEqual(store.state, .signedOut)
    }

    func testKioskLeavePinsOriginalTokenAndCannotClearNewKiosk() async throws {
        BoundaryProtocol.reset()
        let keychain = Keychain(service: "ke.co.bethanyhouse.test.\(UUID().uuidString)")
        let kioskStore = KioskStore(keychain: keychain)
        defer { kioskStore.clear() }
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [BoundaryProtocol.self]
        let kiosk = KioskAPI(baseURL: URL(string: "https://example.invalid/api")!, store: kioskStore, configuration: config)
        kioskStore.enter("kiosk-a")
        let oldContext = await kiosk.requestContext()
        let old = try XCTUnwrap(oldContext)
        kioskStore.enter("kiosk-b")
        await kiosk.leave(context: old)
        XCTAssertEqual(kioskStore.token, "kiosk-b")
        XCTAssertTrue(BoundaryProtocol.headers().isEmpty)
        let currentContext = await kiosk.requestContext()
        let current = try XCTUnwrap(currentContext)
        let ready = expectation(description: "kiosk leave dispatched")
        BoundaryProtocol.hold("/api/v1/admin/kiosk/token", started: ready)
        let task = Task { await kiosk.leave(context: current) }
        await fulfillment(of: [ready], timeout: 2)
        kioskStore.enter("kiosk-c")
        BoundaryProtocol.release(status: 200, body: #"{"message":"ok"}"#)
        await task.value
        XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer kiosk-b"])
        XCTAssertEqual(kioskStore.token, "kiosk-c")
    }

    func testKioskPunchAfterCameraDelayRejectsReplacedSession() async throws {
        BoundaryProtocol.reset()
        let keychain = Keychain(service: "ke.co.bethanyhouse.test.\(UUID().uuidString)")
        let kioskStore = KioskStore(keychain: keychain)
        defer { kioskStore.clear() }
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [BoundaryProtocol.self]
        let kiosk = KioskAPI(baseURL: URL(string: "https://example.invalid/api")!, store: kioskStore, configuration: config)
        kioskStore.enter("kiosk-a")
        let context = try XCTUnwrap(kiosk.captureContext())
        let camera = BoundaryGate(); let ready = expectation(description: "camera capture pending")
        let task = Task { ready.fulfill(); await camera.wait(); return try await kiosk.punch(userId: 7, pin: "1234", clockIn: true, photoDataURL: "photo-a", context: context) }
        await fulfillment(of: [ready], timeout: 2)
        kioskStore.enter("kiosk-b")
        await camera.open()
        do { _ = try await task.value; XCTFail("Stale PIN/photo must not dispatch") } catch {}
        XCTAssertTrue(BoundaryProtocol.headers().isEmpty)
        XCTAssertEqual(kioskStore.token, "kiosk-b")
    }

    func testKioskPunchInFlightIsPinnedAndCannotExpireNewKiosk() async throws {
        BoundaryProtocol.reset()
        let keychain = Keychain(service: "ke.co.bethanyhouse.test.\(UUID().uuidString)")
        let kioskStore = KioskStore(keychain: keychain)
        defer { kioskStore.clear() }
        let config = URLSessionConfiguration.ephemeral; config.protocolClasses = [BoundaryProtocol.self]
        let kiosk = KioskAPI(baseURL: URL(string: "https://example.invalid/api")!, store: kioskStore, configuration: config)
        kioskStore.enter("kiosk-a")
        let context = try XCTUnwrap(kiosk.captureContext())
        let ready = expectation(description: "kiosk punch dispatched")
        BoundaryProtocol.hold("/api/v1/admin/kiosk/punch", started: ready)
        let task = Task { try await kiosk.punch(userId: 7, pin: "1234", clockIn: true, photoDataURL: nil, context: context) }
        await fulfillment(of: [ready], timeout: 2)
        kioskStore.enter("kiosk-b")
        BoundaryProtocol.release(status: 401, body: #"{"message":"expired"}"#)
        do { _ = try await task.value; XCTFail("stale response must fail") } catch {}
        XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer kiosk-a"])
        XCTAssertEqual(kioskStore.token, "kiosk-b")
    }

    func testCurrentPinAndStepUpStillSuspendAndRetry() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        BoundaryProtocol.setMe("pin")
        let pinTask = Task { await store.refreshMe() }
        try await waitForPin(store); XCTAssertTrue(store.pinLocked)
        try await store.unlock(pin: "1234"); await pinTask.value
        XCTAssertFalse(store.pinLocked); XCTAssertEqual(store.me?.id, 1)
        BoundaryProtocol.setMe("step")
        let stepTask = Task { await store.refreshMe() }
        for _ in 0..<100 { if store.stepUp != nil { break }; try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertNotNil(store.stepUp); store.stepUpSucceeded(); await stepTask.value
        XCTAssertEqual(store.me?.id, 1)
        await store.signOut()
    }

    func testLateRenewalCannotReplaceNextAccountsToken() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let ready = expectation(description: "renewal sent")
        BoundaryProtocol.hold("/api/v1/admin/auth/renew", started: ready)
        let task = Task { await store.renewNow() }
        await fulfillment(of: [ready], timeout: 2)
        await store.signOut(); try await login(store, "b@example.invalid")
        BoundaryProtocol.release(status: 200, body: #"{"token":"stale-a","expires_at":"2030-01-01T00:00:00Z"}"#)
        await task.value
        let token = await store.bearerToken()
        XCTAssertEqual(token, "token-b"); XCTAssertEqual(store.me?.id, 2)
        await store.signOut()
    }

    func testLateStartupResponseAndUnauthorizedCannotChangeNextAccount() async throws {
        for status in [200, 401] {
            let store = await makeStore(); try await login(store, "a@example.invalid")
            let ready = expectation(description: "startup refresh sent \(status)")
            BoundaryProtocol.hold("/api/v1/admin/auth/me", started: ready)
            let task = Task { await store.start() }
            await fulfillment(of: [ready], timeout: 2)
            await store.signOut(); try await login(store, "b@example.invalid")
            BoundaryProtocol.release(status: status, body: status == 200 ? BoundaryProtocol.me(role: "super_admin") : #"{"message":"expired"}"#)
            await task.value
            XCTAssertEqual(store.me?.id, 2)
            XCTAssertEqual(store.state, .signedIn)
            await store.signOut()
        }
    }

    func testStartupStillPromptsForPinAndRetries() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        BoundaryProtocol.setMe("pin")
        let task = Task { await store.start() }
        try await waitForPin(store); XCTAssertTrue(store.pinLocked)
        try await store.unlock(pin: "1234"); await task.value
        XCTAssertEqual(store.me?.id, 1); XCTAssertEqual(store.state, .signedIn)
        await store.signOut()
    }

    func testLateAssociationResponseCannotAffectNextAccount() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let context = try XCTUnwrap(store.captureSession(expectedAccountID: 1))
        let ready = expectation(description: "association sent")
        BoundaryProtocol.hold("/api/v1/admin/profile/devices/5/association", started: ready)
        let task = Task { try await store.sendIfCurrent(context, request: .init(.put, "/v1/admin/profile/devices/5/association")) }
        await fulfillment(of: [ready], timeout: 2)
        await store.signOut(); try await login(store, "b@example.invalid")
        BoundaryProtocol.release(status: 200, body: #"{"message":"ok"}"#)
        let result = try await task.value
        XCTAssertNil(result); XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer token-a"])
        XCTAssertEqual(store.me?.id, 2)
        await store.signOut()
    }

    func testLateSignOutDoesNotClearNextAccount() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let ready = expectation(description: "logout sent")
        BoundaryProtocol.hold("/api/v1/admin/auth/logout", started: ready)
        let task = Task { await store.signOut() }
        await fulfillment(of: [ready], timeout: 2)
        try await login(store, "b@example.invalid")
        BoundaryProtocol.release(status: 200, body: #"{"message":"ok"}"#)
        await task.value
        XCTAssertEqual(store.me?.id, 2); XCTAssertEqual(store.state, .signedIn)
        XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer token-a"])
        await store.signOut()
    }

    func testLatePushUnsubscribeCannotClearNextAccountRegistration() async throws {
        let store = await makeStore()
        let keychain = Keychain(service: "ke.co.bethanyhouse.push-test.\(UUID().uuidString)")
        defer { keychain.remove("bh_apns_token") }
        let push = PushRegistration(client: store.client, device: store.device, keychain: keychain)
        push.didReceive(deviceToken: Data([0xaa])); store.pushRegistrar = push
        try await login(store, "a@example.invalid")
        let ready = expectation(description: "push unsubscribe sent")
        BoundaryProtocol.hold("/api/v1/admin/push/unsubscribe-device", started: ready)
        let task = Task { await store.signOut() }
        await fulfillment(of: [ready], timeout: 2)
        try await login(store, "b@example.invalid")
        BoundaryProtocol.release(status: 200, body: #"{"message":"ok"}"#)
        await task.value
        XCTAssertEqual(store.me?.id, 2); XCTAssertEqual(push.registeredToken, "aa")
        XCTAssertEqual(BoundaryProtocol.headers(), ["Bearer token-a"])
        await store.signOut()
    }

    func testLateLoginCannotReplaceNextAccount() async throws {
        let store = await makeStore()
        let ready = expectation(description: "first login sent")
        BoundaryProtocol.hold("/api/v1/admin/auth/login", started: ready)
        let task = Task { try await self.login(store, "a@example.invalid") }
        await fulfillment(of: [ready], timeout: 2)
        try await login(store, "b@example.invalid")
        BoundaryProtocol.release(status: 200, body: BoundaryProtocol.user(id: 1, token: "token-a", role: "super_admin"))
        try await task.value
        XCTAssertEqual(store.me?.id, 2); XCTAssertEqual(store.state, .signedIn)
        let token = await store.bearerToken(); XCTAssertEqual(token, "token-b")
        await store.signOut()
    }

    func testLateLoginUnauthorizedCannotExpireNextAccount() async throws {
        let store = await makeStore()
        let ready = expectation(description: "first login sent")
        BoundaryProtocol.hold("/api/v1/admin/auth/login", started: ready)
        let task = Task { try await self.login(store, "a@example.invalid") }
        await fulfillment(of: [ready], timeout: 2)
        try await login(store, "b@example.invalid")
        BoundaryProtocol.release(status: 401, body: #"{"message":"invalid credentials"}"#)
        try await task.value
        XCTAssertEqual(store.me?.id, 2); XCTAssertEqual(store.state, .signedIn)
        XCTAssertEqual(BoundaryProtocol.headers(), [""], "login must not inherit an existing account token")
        await store.signOut()
    }

    func testDemotionHidesAndDiscardsInFlightAdminLocation() async throws {
        let store = await makeStore(); try await login(store, "a@example.invalid")
        let context = try XCTUnwrap(store.captureSession())
        let ready = expectation(description: "admin location sent")
        BoundaryProtocol.hold("/api/v1/admin/security/sign-in-locations/test", started: ready)
        let task = Task { try await store.sendIfCurrent(context, request: .init(.get, "/v1/admin/security/sign-in-locations/test"), requireSuperAdmin: true) }
        await fulfillment(of: [ready], timeout: 2)
        BoundaryProtocol.setMe("demoted"); await store.refreshMe()
        XCTAssertFalse(store.isCurrent(context, requireSuperAdmin: true))
        BoundaryProtocol.release(status: 200, body: #"{"data":{"latitude":1,"longitude":2}}"#)
        let result = try await task.value
        XCTAssertNil(result)
        await store.signOut()
    }
}
