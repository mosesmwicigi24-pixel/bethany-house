import Foundation
import CryptoKit

/// The production signer implementation must enforce its own key policy. This
/// interface does not assert hardware provenance or authorize enrollment.
public protocol DeviceSigner {
    var deviceID: String { get }
    var publicKeySPKI: Data { get }
    /// ECDSA P-256/SHA-256 signature in ASN.1 DER format.
    func sign(_ message: Data) throws -> Data
}

/// Software key held in process memory only. Never use for a real deployment.
public struct InMemoryDeviceSigner: DeviceSigner {
    private let key: P256.Signing.PrivateKey
    public let deviceID: String
    public init(deviceID: String) { self.deviceID = deviceID; key = P256.Signing.PrivateKey() }
    public var publicKeySPKI: Data {
        // ASN.1 SubjectPublicKeyInfo: id-ecPublicKey / prime256v1, then x963 point.
        Data([0x30,0x59,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,0x02,0x01,0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x03,0x42,0x00]) + key.publicKey.x963Representation
    }
    public func sign(_ message: Data) throws -> Data { try key.signature(for: message).derRepresentation }
}

public enum SignatureInterop {
    private static let issuerSPKIPrefix = Data([0x30,0x2a,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x03,0x21,0x00])
    private static let deviceSPKIPrefix = Data([0x30,0x59,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,0x02,0x01,0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x03,0x42,0x00])
    public static func issuerKey(spki: Data) throws -> Curve25519.Signing.PublicKey {
        guard spki.count == 44, spki.prefix(issuerSPKIPrefix.count) == issuerSPKIPrefix else { throw DeviceProofError.invalid }
        do { return try Curve25519.Signing.PublicKey(rawRepresentation: spki.suffix(32)) } catch { throw DeviceProofError.invalid }
    }
    public static func verifyDeviceSignature(spki: Data, signatureDER: Data, message: Data) -> Bool {
        guard spki.count == 91, spki.prefix(deviceSPKIPrefix.count) == deviceSPKIPrefix else { return false }
        do {
            let key = try P256.Signing.PublicKey(x963Representation: spki.suffix(65))
            let signature = try P256.Signing.ECDSASignature(derRepresentation: signatureDER)
            return key.isValidSignature(signature, for: message)
        } catch { return false }
    }
}

/// Test-only claimed context; a real adapter must authenticate caller identity
/// and bind context to a server-authenticated session. This type cannot do so.
public struct ExpectedContext {
    public enum Browser: String { case chrome = "Chrome", safari = "Safari" }
    public let account, session, association: String
    public let browser: Browser
    public init(account: String, session: String, association: String, browser: Browser) {
        self.account = account; self.session = session; self.association = association; self.browser = browser
    }
}

/// In-memory verifier + test signer. Replay cache disappears at restart; server
/// must enforce durable atomic replay prevention independently.
public final class DeviceChallengeService {
    private let signer: DeviceSigner
    private let lock = NSLock()
    private var issuers: [String: Curve25519.Signing.PublicKey] = [:]
    private var usedIDs: [String: Int64] = [:]
    private var usedNonces: [String: Int64] = [:]
    private var lastNow: Int64 = 0
    private let maxPending = 1_000

    public init(signer: DeviceSigner, issuerKeyID: String, issuerSPKI: Data) throws {
        self.signer = signer
        try trustIssuer(keyID: issuerKeyID, spki: issuerSPKI)
    }
    /// Explicit test provisioning only; production needs authenticated signed
    /// issuer-key updates, protected key storage, rollback and audit.
    public func trustIssuer(keyID: String, spki: Data) throws {
        guard identifier(keyID, max: 64) else { throw DeviceProofError.invalid }
        let key = try SignatureInterop.issuerKey(spki: spki)
        lock.lock(); defer { lock.unlock() }
        guard issuers[keyID] == nil else { throw DeviceProofError.invalid }
        issuers[keyID] = key
    }
    public func retireIssuer(keyID: String) {
        lock.lock(); defer { lock.unlock() }; issuers.removeValue(forKey: keyID)
    }

    /// Validates every signed field, the issuer, time window, context and
    /// in-process replay state before asking the signer for a DER signature.
    public func proof(forJSON data: Data, context: ExpectedContext, nowMillis: Int64) throws -> Data {
        guard nowMillis >= 0, nowMillis <= 9_007_199_254_735_991 else { throw DeviceProofError.invalid }
        do {
            try StrictJSON.validate(data)
            let req = try JSONDecoder().decode(SignRequest.self, from: data)
            let c = req.challenge, bytes = try c.canonicalBytes()
            let serverSignature = try Base64URL.decode(req.serverSignature)
            guard serverSignature.count == 64, c.device == signer.deviceID, c.account == context.account,
                  c.session == context.session, c.association == context.association, c.browser == context.browser.rawValue,
                  c.issuedAt <= nowMillis + 5_000, c.expiresAt > nowMillis else { throw DeviceProofError.invalid }
            lock.lock(); defer { lock.unlock() }
            guard let issuer = issuers[c.issuerKeyId], issuer.isValidSignature(serverSignature, for: bytes),
                  nowMillis >= lastNow else { throw DeviceProofError.invalid }
            lastNow = nowMillis
            usedIDs = usedIDs.filter { $0.value > nowMillis }
            usedNonces = usedNonces.filter { $0.value > nowMillis }
            guard usedIDs[c.id] == nil, usedNonces[c.nonce] == nil,
                  usedIDs.count < maxPending, usedNonces.count < maxPending else { throw DeviceProofError.invalid }
            let proof = try signer.sign(bytes)
            usedIDs[c.id] = c.expiresAt; usedNonces[c.nonce] = c.expiresAt
            return proof
        } catch { throw DeviceProofError.invalid }
    }

    /// Host responses are deliberately generic; never log raw requests, IDs,
    /// session values, credentials or cryptographic failure details.
    public func response(forJSON data: Data, context: ExpectedContext, nowMillis: Int64) -> Data {
        do {
            let proof = try proof(forJSON: data, context: context, nowMillis: nowMillis)
            return try JSONEncoder().encode(Response(ok: true, proof: Base64URL.encode(proof), error: nil))
        } catch {
            return Data(#"{"ok":false,"error":"Device verification failed."}"#.utf8)
        }
    }
    private struct Response: Encodable { let ok: Bool; let proof: String?; let error: String? }
}
