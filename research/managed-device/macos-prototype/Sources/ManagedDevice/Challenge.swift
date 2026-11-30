import Foundation
import CryptoKit

/// Prototype failures deliberately disclose no cryptographic or session details.
public enum DeviceProofError: Error { case invalid }

private let expectedAudience = "https://hub.bethanyhouse.co.ke"
private let expectedPurpose = "bethany.managed-device-proof.v1"
private let maxSafeInteger: Int64 = 9_007_199_254_740_991

private struct AnyKey: CodingKey {
    var stringValue: String
    var intValue: Int? { nil }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}

private func requireExactKeys(_ decoder: Decoder, _ expected: Set<String>) throws {
    let dynamic = try decoder.container(keyedBy: AnyKey.self)
    guard Set(dynamic.allKeys.map(\.stringValue)) == expected else { throw DeviceProofError.invalid }
}

func identifier(_ value: String, max: Int = 128) -> Bool {
    let bytes = Array(value.utf8)
    return !bytes.isEmpty && bytes.count <= max && bytes.allSatisfy {
        (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 46 || $0 == 58 || $0 == 95
    }
}

public enum Base64URL {
    public static func encode(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    public static func decode(_ value: String, maxLength: Int = 2_048) throws -> Data {
        guard !value.isEmpty, value.utf8.count <= maxLength, value.utf8.allSatisfy({
            (48...57).contains($0) || (65...90).contains($0) || (97...122).contains($0) || $0 == 45 || $0 == 95
        }) else { throw DeviceProofError.invalid }
        let b64 = value.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        guard let data = Data(base64Encoded: b64 + String(repeating: "=", count: (4 - b64.count % 4) % 4)), encode(data) == value else { throw DeviceProofError.invalid }
        return data
    }
}

/// All identities here are synthetic; server authentication is not implemented.
public struct Challenge: Decodable, Equatable {
    public let v: Int
    public let purpose, issuerKeyId, id, nonce, audience, account, session, device, association, browser: String
    public let issuedAt, expiresAt: Int64

    enum CodingKeys: String, CodingKey, CaseIterable {
        case v, purpose, issuerKeyId, id, nonce, audience, account, session, device, association, browser, issuedAt, expiresAt
    }
    public init(from decoder: Decoder) throws {
        try requireExactKeys(decoder, Set(CodingKeys.allCases.map(\.rawValue)))
        let c = try decoder.container(keyedBy: CodingKeys.self)
        v = try c.decode(Int.self, forKey: .v)
        purpose = try c.decode(String.self, forKey: .purpose)
        issuerKeyId = try c.decode(String.self, forKey: .issuerKeyId)
        id = try c.decode(String.self, forKey: .id)
        nonce = try c.decode(String.self, forKey: .nonce)
        audience = try c.decode(String.self, forKey: .audience)
        account = try c.decode(String.self, forKey: .account)
        session = try c.decode(String.self, forKey: .session)
        device = try c.decode(String.self, forKey: .device)
        association = try c.decode(String.self, forKey: .association)
        browser = try c.decode(String.self, forKey: .browser)
        issuedAt = try c.decode(Int64.self, forKey: .issuedAt)
        expiresAt = try c.decode(Int64.self, forKey: .expiresAt)
    }

    /// BHDP || v1 || nine length-prefixed ASCII fields || 32 nonce bytes || two uint64 BE times.
    public func canonicalBytes() throws -> Data {
        guard v == 1, purpose == expectedPurpose, audience == expectedAudience,
              identifier(issuerKeyId, max: 64), identifier(id, max: 64), identifier(account), identifier(session),
              identifier(device), identifier(association), ["Chrome", "Safari"].contains(browser),
              issuedAt >= 0, issuedAt <= maxSafeInteger, expiresAt <= maxSafeInteger,
              expiresAt > issuedAt, expiresAt - issuedAt <= 60_000 else { throw DeviceProofError.invalid }
        let nonceBytes = try Base64URL.decode(nonce)
        guard nonce.utf8.count == 43, nonceBytes.count == 32 else { throw DeviceProofError.invalid }
        var bytes = Data([0x42, 0x48, 0x44, 0x50, 0x01])
        for text in [purpose, issuerKeyId, id, audience, account, session, device, association, browser] {
            guard let field = text.data(using: .ascii), !field.isEmpty, field.count <= Int(UInt16.max) else { throw DeviceProofError.invalid }
            var n = UInt16(field.count).bigEndian
            withUnsafeBytes(of: &n) { bytes.append(contentsOf: $0) }
            bytes.append(field)
        }
        bytes.append(nonceBytes)
        for time in [issuedAt, expiresAt] {
            var n = UInt64(time).bigEndian
            withUnsafeBytes(of: &n) { bytes.append(contentsOf: $0) }
        }
        return bytes
    }
}

public struct SignRequest: Decodable {
    public let type: String
    public let challenge: Challenge
    public let serverSignature: String
    enum CodingKeys: String, CodingKey, CaseIterable { case type, challenge, serverSignature }
    public init(from decoder: Decoder) throws {
        try requireExactKeys(decoder, Set(CodingKeys.allCases.map(\.rawValue)))
        let c = try decoder.container(keyedBy: CodingKeys.self)
        type = try c.decode(String.self, forKey: .type)
        challenge = try c.decode(Challenge.self, forKey: .challenge)
        serverSignature = try c.decode(String.self, forKey: .serverSignature)
        guard type == "sign_challenge" else { throw DeviceProofError.invalid }
    }
}
