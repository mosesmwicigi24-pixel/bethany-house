import Foundation
import CryptoKit

/// All records and caller identities MUST come from authenticated local OS and
/// enrollment adapters. This research module does not implement either.
public struct HostEnrollment {
    public let device, account, session, association: String
    public let browser: ExpectedContext.Browser
    public let expectedSPKISHA256: Data
    public init(device: String, account: String, session: String, association: String, browser: ExpectedContext.Browser, expectedSPKISHA256: Data) {
        self.device = device; self.account = account; self.session = session; self.association = association
        self.browser = browser; self.expectedSPKISHA256 = expectedSPKISHA256
    }
}

/// Implementations MUST authenticate and authorize each lookup, verify that the
/// link is active, and securely source the expected public-key fingerprint.
public protocol AuthenticatedEnrollmentStore {
    func lookup(_ challenge: Challenge, browser: ExpectedContext.Browser) throws -> HostEnrollment
}
/// Production implementations would open a Keychain key using the authenticated
/// enrollment's expected fingerprint; this package ships no such wiring.
public protocol HostSignerProvider {
    func open(_ enrollment: HostEnrollment) throws -> DeviceSigner
}

/// Testable framed host engine. Browser identity, enrollment, issuer provisioning
/// and server replay protection are separate mandatory production responsibilities.
public final class ResearchHostEngine {
    private let issuers: [String: Data]
    private let enrollments: AuthenticatedEnrollmentStore
    private let signers: HostSignerProvider
    private var decoder = NativeFrameDecoder()
    private struct CachedService { let service: DeviceChallengeService; var validThrough: Int64 }
    private var services: [String: CachedService] = [:]
    private var lastVerifiedNow: Int64 = 0
    public init(issuerSPKI: [String: Data], enrollmentStore: AuthenticatedEnrollmentStore, signerProvider: HostSignerProvider) throws {
        guard !issuerSPKI.isEmpty, issuerSPKI.count <= 10 else { throw DeviceProofError.invalid }
        for (id, key) in issuerSPKI { guard identifier(id, max: 64) else { throw DeviceProofError.invalid }; _ = try SignatureInterop.issuerKey(spki:key) }
        issuers = issuerSPKI; enrollments = enrollmentStore; signers = signerProvider
    }
    /// Calls must be serialized by the host. `browser` is not authentication;
    /// the real adapter must establish caller identity independently of data.
    public func receive(_ bytes: Data, browser: ExpectedContext.Browser, nowMillis: Int64) throws -> [Data] {
        try decoder.consume(bytes).map { try NativeFrameDecoder.encode(respond($0, browser:browser, nowMillis:nowMillis)) }
    }
    public func finish() throws { try decoder.finish() }
    private func respond(_ data: Data, browser: ExpectedContext.Browser, nowMillis: Int64) -> Data {
        do {
            try StrictJSON.validate(data)
            let req = try JSONDecoder().decode(SignRequest.self, from:data)
            let c = req.challenge, canonical = try c.canonicalBytes()
            guard nowMillis >= 0, nowMillis <= 9_007_199_254_735_991,
                  c.issuedAt <= nowMillis + 5_000, c.expiresAt > nowMillis,
                  c.browser == browser.rawValue, let issuer = issuers[c.issuerKeyId],
                  try SignatureInterop.issuerKey(spki:issuer).isValidSignature(Base64URL.decode(req.serverSignature), for:canonical)
            else { throw DeviceProofError.invalid }
            // Only signed challenges can advance the clock used for eviction.
            // Reject clock rollback, so an expired replay cannot revive after
            // its local cache was removed. The caller must supply a trusted clock.
            guard nowMillis >= lastVerifiedNow else { throw DeviceProofError.invalid }
            lastVerifiedNow = nowMillis
            services = services.filter { $0.value.validThrough > nowMillis }
            let record = try enrollments.lookup(c, browser:browser)
            guard record.device == c.device, record.account == c.account, record.session == c.session,
                  record.association == c.association, record.browser == browser, record.expectedSPKISHA256.count == 32 else { throw DeviceProofError.invalid }
            // Recheck the authorization record on EVERY request, including a
            // cached signer: revocation is the store's responsibility.
            let cacheKey = [c.device,c.account,c.session,c.association,c.browser,Base64URL.encode(record.expectedSPKISHA256)].joined(separator:"|")
            let service: DeviceChallengeService
            if var cached = services[cacheKey] {
                service = cached.service
                cached.validThrough = max(cached.validThrough, c.expiresAt)
                services[cacheKey] = cached
            }
            else {
                guard services.count < 100 else { throw DeviceProofError.invalid }
                let signer = try signers.open(record)
                guard signer.deviceID == c.device, Data(SHA256.hash(data:signer.publicKeySPKI)) == record.expectedSPKISHA256 else { throw DeviceProofError.invalid }
                service = try DeviceChallengeService(signer:signer, issuerKeyID:c.issuerKeyId, issuerSPKI:issuer)
                for (keyID, key) in issuers where keyID != c.issuerKeyId { try service.trustIssuer(keyID:keyID, spki:key) }
                services[cacheKey] = CachedService(service:service, validThrough:c.expiresAt)
            }
            let context = ExpectedContext(account:c.account, session:c.session, association:c.association, browser:browser)
            return service.response(forJSON:data, context:context, nowMillis:nowMillis)
        } catch { return Data(#"{"ok":false,"error":"Device verification failed."}"#.utf8) }
    }
}
