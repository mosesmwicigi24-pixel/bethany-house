import Foundation
import CryptoKit

private struct EnrollmentKey: CodingKey {
    let stringValue: String; let intValue: Int? = nil
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { return nil }
}
private func exactKeys(_ decoder: Decoder, _ keys: Set<String>) throws {
    let container = try decoder.container(keyedBy: EnrollmentKey.self)
    guard Set(container.allKeys.map(\.stringValue)) == keys else { throw DeviceProofError.invalid }
}

/// BHEN v2 experiment; backend alignment must be independently verified. All values
/// are synthetic until authenticated adapters and consent handling exist.
public struct EnrollmentChallenge: Decodable {
    public let v: Int
    public let audience, issuerKeyId, id, machineId, fingerprint, manager, managerSession, account, session, nonce: String
    public let issuedAt, expiresAt: Int64
    enum CodingKeys: String, CodingKey, CaseIterable { case v, audience, issuerKeyId, id, machineId, fingerprint, manager, managerSession, account, session, nonce, issuedAt, expiresAt }
    public init(from decoder: Decoder) throws {
        try exactKeys(decoder, Set(CodingKeys.allCases.map(\.rawValue)))
        let c = try decoder.container(keyedBy:CodingKeys.self)
        v = try c.decode(Int.self,forKey:.v); audience = try c.decode(String.self,forKey:.audience)
        issuerKeyId = try c.decode(String.self,forKey:.issuerKeyId); id = try c.decode(String.self,forKey:.id)
        machineId = try c.decode(String.self,forKey:.machineId); fingerprint = try c.decode(String.self,forKey:.fingerprint)
        manager = try c.decode(String.self,forKey:.manager); managerSession = try c.decode(String.self,forKey:.managerSession)
        account = try c.decode(String.self,forKey:.account); session = try c.decode(String.self,forKey:.session)
        nonce = try c.decode(String.self,forKey:.nonce); issuedAt = try c.decode(Int64.self,forKey:.issuedAt); expiresAt = try c.decode(Int64.self,forKey:.expiresAt)
    }
    public func canonicalBytes() throws -> Data {
        let fields = [issuerKeyId,id,machineId,fingerprint,manager,managerSession,account,session]
        guard v == 2, audience == "https://hub.bethanyhouse.co.ke",
              fields.allSatisfy({identifier($0)}), fingerprint.count == 64,
              fingerprint.utf8.allSatisfy({(48...57).contains($0) || (97...102).contains($0)}),
              issuedAt >= 0, expiresAt > issuedAt, expiresAt <= 9_007_199_254_740_991,
              expiresAt - issuedAt <= 300_000 else { throw DeviceProofError.invalid }
        let nonceData = try Base64URL.decode(nonce)
        guard nonceData.count == 32 else { throw DeviceProofError.invalid }
        var out = Data([0x42,0x48,0x45,0x4e,0x02])
        for field in [audience] + fields {
            guard let data = field.data(using:.ascii), data.count <= Int(UInt16.max) else { throw DeviceProofError.invalid }
            var n = UInt16(data.count).bigEndian; withUnsafeBytes(of:&n) { out.append(contentsOf:$0) }; out.append(data)
        }
        out.append(nonceData)
        for time in [issuedAt,expiresAt] { var n = UInt64(time).bigEndian; withUnsafeBytes(of:&n) { out.append(contentsOf:$0) } }
        return out
    }
}
public struct EnrollmentRequest: Decodable {
    public let challenge: EnrollmentChallenge; public let serverSignature: String
    enum CodingKeys: String, CodingKey, CaseIterable { case challenge, serverSignature }
    public init(from decoder: Decoder) throws {
        try exactKeys(decoder, Set(CodingKeys.allCases.map(\.rawValue)))
        let c = try decoder.container(keyedBy:CodingKeys.self)
        challenge = try c.decode(EnrollmentChallenge.self,forKey:.challenge)
        serverSignature = try c.decode(String.self,forKey:.serverSignature)
    }
}
/// Injected expected display/consent context; the caller must establish all
/// fields independently. Merely supplying this struct is NOT authorization.
public struct EnrollmentExpectedContext {
    public let approval, machine, manager, managerSession, account, session: String
    public init(approval:String, machine:String, manager:String, managerSession:String, account:String, session:String) {
        self.approval = approval; self.machine = machine; self.manager = manager; self.managerSession = managerSession; self.account = account; self.session = session
    }
}
/// Transport-independent test helper. Does not authenticate the browser,
/// collect consent, provision a key or provide durable replay prevention.
public enum EnrollmentProof {
    public static func sign(requestData:Data, issuerSPKI:[String:Data], expected:EnrollmentExpectedContext, signer:DeviceSigner, nowMillis:Int64) throws -> Data {
        do {
            try StrictJSON.validate(requestData)
            let req = try JSONDecoder().decode(EnrollmentRequest.self,from:requestData)
            let c = req.challenge, bytes = try c.canonicalBytes()
            let expectedFingerprint = Data(SHA256.hash(data:signer.publicKeySPKI)).map { String(format:"%02x",$0) }.joined()
            guard nowMillis >= 0, nowMillis <= 9_007_199_254_735_991, c.issuedAt <= nowMillis + 5_000, c.expiresAt > nowMillis,
                  c.id == expected.approval, c.machineId == expected.machine, c.manager == expected.manager,
                  c.managerSession == expected.managerSession, c.account == expected.account, c.session == expected.session,
                  c.manager != c.account, c.fingerprint == expectedFingerprint,
                  let issuer = issuerSPKI[c.issuerKeyId],
                  try SignatureInterop.issuerKey(spki:issuer).isValidSignature(Base64URL.decode(req.serverSignature),for:bytes)
            else { throw DeviceProofError.invalid }
            return try signer.sign(bytes)
        } catch { throw DeviceProofError.invalid }
    }
}
