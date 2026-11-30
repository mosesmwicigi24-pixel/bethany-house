import XCTest
import Foundation
import CryptoKit
import Security
@testable import ManagedDevice

final class ManagedDeviceTests: XCTestCase {
    struct Vector: Decodable { let challenge: Challenge; let issuerPublicKeySpki, serverSignature, devicePublicKeySpki, proof: String }
    func fixture() throws -> (Vector, [String: Any]) {
        let url = Bundle.module.url(forResource:"crypto-vector", withExtension:"json", subdirectory:"Resources") ?? Bundle.module.url(forResource:"crypto-vector", withExtension:"json")!
        let data = try Data(contentsOf:url)
        return (try JSONDecoder().decode(Vector.self, from:data), try JSONSerialization.jsonObject(with:data) as! [String:Any])
    }
    func request(_ raw:[String:Any], mutation:((inout [String:Any])->Void)? = nil) throws -> Data {
        var c = raw["challenge"] as! [String:Any]; mutation?(&c)
        return try JSONSerialization.data(withJSONObject:["type":"sign_challenge","challenge":c,"serverSignature":raw["serverSignature"]!])
    }
    func context(_ c:Challenge, account:String? = nil, session:String? = nil, association:String? = nil, browser:ExpectedContext.Browser = .safari) -> ExpectedContext {
        ExpectedContext(account:account ?? c.account, session:session ?? c.session, association:association ?? c.association, browser:browser)
    }
    func service(_ v:Vector, device:String? = nil) throws -> (DeviceChallengeService,InMemoryDeviceSigner) {
        let signer = InMemoryDeviceSigner(deviceID:device ?? v.challenge.device)
        return (try DeviceChallengeService(signer:signer, issuerKeyID:v.challenge.issuerKeyId, issuerSPKI:Base64URL.decode(v.issuerPublicKeySpki)),signer)
    }
    func testNodeAndSwiftCryptography() throws {
        let (v,_) = try fixture(); let bytes = try v.challenge.canonicalBytes()
        XCTAssertTrue(try SignatureInterop.issuerKey(spki:Base64URL.decode(v.issuerPublicKeySpki)).isValidSignature(Base64URL.decode(v.serverSignature),for:bytes))
        XCTAssertTrue(try SignatureInterop.verifyDeviceSignature(spki:Base64URL.decode(v.devicePublicKeySpki),signatureDER:Base64URL.decode(v.proof),message:bytes))
        let signer = InMemoryDeviceSigner(deviceID:"synthetic"); let sig = try signer.sign(bytes)
        let script = "const c=require('node:crypto');const [p,m,s]=process.argv.slice(1);const k=c.createPublicKey({key:Buffer.from(p,'base64url'),format:'der',type:'spki'});process.exit(c.verify('sha256',Buffer.from(m,'base64url'),k,Buffer.from(s,'base64url'))?0:1)"
        let p = Process(); p.executableURL = URL(fileURLWithPath:"/usr/bin/env"); p.arguments = ["node","-e",script,Base64URL.encode(signer.publicKeySPKI),Base64URL.encode(bytes),Base64URL.encode(sig)]; try p.run(); p.waitUntilExit(); XCTAssertEqual(p.terminationStatus,0)
    }
    func testCanonicalVector() throws {
        let url = Bundle.module.url(forResource:"canonical-vector",withExtension:"json",subdirectory:"Resources") ?? Bundle.module.url(forResource:"canonical-vector",withExtension:"json")!
        let raw = try JSONSerialization.jsonObject(with:Data(contentsOf:url)) as! [String:Any]
        let c = try JSONDecoder().decode(Challenge.self,from:JSONSerialization.data(withJSONObject:raw["challenge"]!))
        XCTAssertEqual(try c.canonicalBytes().map { String(format:"%02x",$0) }.joined(),raw["canonical_hex"] as? String)
    }
    func testProofReplayAndContext() throws {
        let (v,raw) = try fixture(); let c = v.challenge; let data = try request(raw); let (svc,signer) = try service(v)
        let proof = try svc.proof(forJSON:data,context:context(c),nowMillis:c.issuedAt+1000)
        XCTAssertTrue(SignatureInterop.verifyDeviceSignature(spki:signer.publicKeySPKI,signatureDER:proof,message:try c.canonicalBytes()))
        XCTAssertThrowsError(try svc.proof(forJSON:data,context:context(c),nowMillis:c.issuedAt+1000))
        for ctx in [context(c,account:"other"),context(c,session:"other"),context(c,association:"other"),context(c,browser:.chrome)] { XCTAssertThrowsError(try service(v).0.proof(forJSON:data,context:ctx,nowMillis:c.issuedAt+1000)) }
        XCTAssertThrowsError(try service(v,device:"other").0.proof(forJSON:data,context:context(c),nowMillis:c.issuedAt+1000))
        XCTAssertThrowsError(try service(v).0.proof(forJSON:data,context:context(c),nowMillis:c.expiresAt))
        XCTAssertThrowsError(try service(v).0.proof(forJSON:data,context:context(c),nowMillis:c.issuedAt-5001))
    }
    func testTamperingAndGenericErrors() throws {
        let (v,raw) = try fixture(); let c = v.challenge
        for (key,value) in [("purpose","other"),("audience","https://other.invalid"),("issuerKeyId","other"),("nonce","bad"),("id","tampered"),("account","other")] {
            let altered = try request(raw) { $0[key] = value }
            let result = try service(v).0.response(forJSON:altered,context:context(c),nowMillis:c.issuedAt+1000)
            XCTAssertEqual(String(decoding:result,as:UTF8.self),#"{"ok":false,"error":"Device verification failed."}"#)
        }
        XCTAssertThrowsError(try Base64URL.decode("AA=="))
        XCTAssertThrowsError(try StrictJSON.validate(Data(#"{"x":1,"\u0078":2}"#.utf8)))
        XCTAssertThrowsError(try StrictJSON.validate(Data(#"{"x":{"a":1,"a":2}}"#.utf8)))
        XCTAssertThrowsError(try StrictJSON.validate(Data([255])))
    }
    func testFraming() throws {
        let (v,raw) = try fixture(); let c = v.challenge; let input = try NativeFrameDecoder.encode(request(raw)); var host = try NativeMessagingHost(service:service(v).0); var responses:[Data] = []
        for byte in input { responses += try host.receive(Data([byte]),context:context(c),nowMillis:c.issuedAt+1) }
        try host.finish(); XCTAssertEqual(responses.count,1)
        var decoder = NativeFrameDecoder(); let bodies = try decoder.consume(responses[0]); try decoder.finish()
        XCTAssertEqual((try JSONSerialization.jsonObject(with:bodies[0]) as! [String:Any])["ok"] as? Bool,true)
        var oversized = NativeFrameDecoder(); XCTAssertThrowsError(try oversized.consume(Data([1,0,16,0]))); XCTAssertThrowsError(try oversized.consume(Data([0])))
        var chunk = NativeFrameDecoder(); XCTAssertThrowsError(try chunk.consume(Data(repeating:0,count:65_537)))
        var incomplete = NativeFrameDecoder(); _ = try incomplete.consume(Data([1,0])); XCTAssertThrowsError(try incomplete.finish())
    }
    func testSecureEnclaveAdapterRejectsInvalidInputsBeforeKeychainAccess() throws {
        XCTAssertThrowsError(try SecureEnclaveSigner.provisionAfterExplicitApproval(deviceID:"synthetic", uniqueTag:Data()))
        XCTAssertThrowsError(try SecureEnclaveSigner.openAfterExplicitApproval(deviceID:"synthetic", uniqueTag:Data(), expectedSPKISHA256:Data()))
        XCTAssertThrowsError(try SecureEnclaveSigner.provisionAfterExplicitApproval(deviceID:"bad id", uniqueTag:Data(repeating:1,count:32)))
    }
    func testKeySelectionAndOperationalErrorsWithoutKeychain() throws {
        let expected = Data(repeating: 7, count: 32)
        XCTAssertNoThrow(try DeviceKeySelection.requireSingleMatch(fingerprints: [expected], expected: expected))
        XCTAssertThrowsError(try DeviceKeySelection.requireSingleMatch(fingerprints: [], expected: expected)) { XCTAssertEqual($0 as? DeviceKeyError, .notFound) }
        XCTAssertThrowsError(try DeviceKeySelection.requireSingleMatch(fingerprints: [expected, expected], expected: expected)) { XCTAssertEqual($0 as? DeviceKeyError, .duplicate) }
        XCTAssertThrowsError(try DeviceKeySelection.requireSingleMatch(fingerprints: [Data(repeating:8,count:32)], expected: expected)) { XCTAssertEqual($0 as? DeviceKeyError, .keyMismatch) }
        XCTAssertThrowsError(try DeviceKeySelection.requireSingleMatch(fingerprints: [expected], expected: Data())) { XCTAssertEqual($0 as? DeviceKeyError, .malformed) }
        XCTAssertEqual(DeviceKeySelection.error(for: errSecInteractionNotAllowed), .lockedOrDenied)
        XCTAssertEqual(DeviceKeySelection.error(for: errSecAuthFailed), .lockedOrDenied)
        XCTAssertEqual(DeviceKeySelection.error(for: errSecNotAvailable), .unavailable)
        XCTAssertEqual(DeviceKeySelection.error(for: errSecItemNotFound), .notFound)
        XCTAssertEqual(DeviceKeySelection.error(for: -999999), .operationFailed)
    }
    final class MockEnrollment: AuthenticatedEnrollmentStore {
        var calls = 0; var allowed = true; var fingerprint = Data()
        func lookup(_ c: Challenge, browser: ExpectedContext.Browser) throws -> HostEnrollment {
            calls += 1; guard allowed else { throw DeviceProofError.invalid }
            return HostEnrollment(device:c.device, account:c.account, session:c.session, association:c.association, browser:browser, expectedSPKISHA256:fingerprint)
        }
    }
    final class MockProvider: HostSignerProvider {
        var calls = 0; let signer: InMemoryDeviceSigner
        init(_ signer: InMemoryDeviceSigner) { self.signer = signer }
        func open(_ enrollment: HostEnrollment) throws -> DeviceSigner { calls += 1; return signer }
    }
    func testResearchHostAuthenticationOrderRevocationAndReplay() throws {
        let (v,raw) = try fixture(); let c = v.challenge
        let signer = InMemoryDeviceSigner(deviceID:c.device), store = MockEnrollment(), provider = MockProvider(signer)
        store.fingerprint = Data(SHA256.hash(data:signer.publicKeySPKI))
        let engine = try ResearchHostEngine(issuerSPKI:[c.issuerKeyId:Base64URL.decode(v.issuerPublicKeySpki)], enrollmentStore:store, signerProvider:provider)
        func roundtrip(_ body:Data, browser:ExpectedContext.Browser = .safari) throws -> Bool {
            let output = try engine.receive(NativeFrameDecoder.encode(body), browser:browser, nowMillis:c.issuedAt+1)
            var parser = NativeFrameDecoder(); let data = try parser.consume(output[0])[0]
            return (try JSONSerialization.jsonObject(with:data) as! [String:Any])["ok"] as! Bool
        }
        XCTAssertFalse(try roundtrip(request(raw) { $0["id"] = "tampered" }))
        XCTAssertEqual(store.calls,0); XCTAssertEqual(provider.calls,0)
        XCTAssertFalse(try roundtrip(request(raw),browser:.chrome)); XCTAssertEqual(store.calls,0)
        store.allowed = false; XCTAssertFalse(try roundtrip(request(raw))); XCTAssertEqual(provider.calls,0)
        store.allowed = true; store.fingerprint = Data(repeating:7,count:32)
        XCTAssertFalse(try roundtrip(request(raw))); XCTAssertEqual(provider.calls,1)
        store.fingerprint = Data(SHA256.hash(data:signer.publicKeySPKI))
        XCTAssertTrue(try roundtrip(request(raw))); XCTAssertEqual(provider.calls,2)
        XCTAssertFalse(try roundtrip(request(raw))); XCTAssertEqual(provider.calls,2)
        store.allowed = false; XCTAssertFalse(try roundtrip(request(raw))); XCTAssertEqual(provider.calls,2)
        try engine.finish()
    }
    func testHostCacheEvictsOnlyExpiredChallengesAndRejectsClockRollback() throws {
        let (v, raw) = try fixture(); let base = v.challenge.issuedAt
        let issuer = Curve25519.Signing.PrivateKey(), signer = InMemoryDeviceSigner(deviceID:v.challenge.device)
        let prefix = Data([0x30,0x2a,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x03,0x21,0x00])
        let store = MockEnrollment(), provider = MockProvider(signer)
        store.fingerprint = Data(SHA256.hash(data:signer.publicKeySPKI))
        let engine = try ResearchHostEngine(issuerSPKI:["issuer-test":prefix+issuer.publicKey.rawRepresentation], enrollmentStore:store, signerProvider:provider)
        func message(_ index:Int, issued:Int64) throws -> Data {
            var fields = raw["challenge"] as! [String:Any]
            fields["issuerKeyId"] = "issuer-test"; fields["id"] = "id-\(index)"; fields["session"] = "session-\(index)"
            fields["issuedAt"] = issued; fields["expiresAt"] = issued + 30_000
            let c = try JSONDecoder().decode(Challenge.self, from:JSONSerialization.data(withJSONObject:fields))
            let signature = try issuer.signature(for:c.canonicalBytes())
            return try JSONSerialization.data(withJSONObject:["type":"sign_challenge","challenge":fields,"serverSignature":Base64URL.encode(signature)])
        }
        func roundtrip(_ msg:Data, now:Int64) throws -> Bool {
            let response = try engine.receive(NativeFrameDecoder.encode(msg), browser:.safari, nowMillis:now)
            var parser = NativeFrameDecoder(); let body = try parser.consume(response[0])[0]
            return (try JSONSerialization.jsonObject(with:body) as! [String:Any])["ok"] as! Bool
        }
        for i in 0..<100 { XCTAssertTrue(try roundtrip(message(i,issued:base),now:base+1)) }
        XCTAssertFalse(try roundtrip(message(100,issued:base),now:base+1))
        XCTAssertFalse(try roundtrip(message(0,issued:base),now:base+1))
        XCTAssertTrue(try roundtrip(message(100,issued:base+30_001),now:base+30_001))
        XCTAssertFalse(try roundtrip(message(0,issued:base),now:base+1))
    }
    func testBHENNodeInteropAndStrictEnrollment() throws {
        let url = Bundle.module.url(forResource:"bhen-vector",withExtension:"json",subdirectory:"Resources") ?? Bundle.module.url(forResource:"bhen-vector",withExtension:"json")!
        let raw = try JSONSerialization.jsonObject(with:Data(contentsOf:url)) as! [String:Any]
        var fields = raw["challenge"] as! [String:Any]
        let c = try JSONDecoder().decode(EnrollmentChallenge.self,from:JSONSerialization.data(withJSONObject:fields))
        let canonical = try c.canonicalBytes()
        XCTAssertEqual(canonical.map { String(format:"%02x",$0) }.joined(), raw["canonicalHex"] as? String)
        XCTAssertTrue(try SignatureInterop.issuerKey(spki:Base64URL.decode(raw["issuerSpki"] as! String)).isValidSignature(Base64URL.decode(raw["serverSignature"] as! String),for:canonical))
        XCTAssertTrue(try SignatureInterop.verifyDeviceSignature(spki:Base64URL.decode(raw["deviceSpki"] as! String),signatureDER:Base64URL.decode(raw["proof"] as! String),message:canonical))
        let signer = InMemoryDeviceSigner(deviceID:c.machineId), issuer = Curve25519.Signing.PrivateKey()
        let prefix = Data([0x30,0x2a,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x03,0x21,0x00])
        fields["fingerprint"] = Data(SHA256.hash(data:signer.publicKeySPKI)).map { String(format:"%02x",$0) }.joined()
        let updated = try JSONDecoder().decode(EnrollmentChallenge.self,from:JSONSerialization.data(withJSONObject:fields))
        let signature = try issuer.signature(for:updated.canonicalBytes())
        func request(_ f:[String:Any]) throws -> Data { try JSONSerialization.data(withJSONObject:["challenge":f,"serverSignature":Base64URL.encode(signature)]) }
        let expected = EnrollmentExpectedContext(approval:c.id,machine:c.machineId,manager:c.manager,managerSession:c.managerSession,account:c.account,session:c.session)
        let trust = [c.issuerKeyId:prefix+issuer.publicKey.rawRepresentation]
        let proof = try EnrollmentProof.sign(requestData:request(fields),issuerSPKI:trust,expected:expected,signer:signer,nowMillis:c.issuedAt+1000)
        XCTAssertTrue(SignatureInterop.verifyDeviceSignature(spki:signer.publicKeySPKI,signatureDER:proof,message:try updated.canonicalBytes()))
        let script = "const c=require('node:crypto');const [p,m,s]=process.argv.slice(1);const k=c.createPublicKey({key:Buffer.from(p,'base64url'),format:'der',type:'spki'});process.exit(c.verify('sha256',Buffer.from(m,'base64url'),k,Buffer.from(s,'base64url'))?0:1)"
        let p = Process(); p.executableURL = URL(fileURLWithPath:"/usr/bin/env"); p.arguments = ["node","-e",script,Base64URL.encode(signer.publicKeySPKI),Base64URL.encode(try updated.canonicalBytes()),Base64URL.encode(proof)]; try p.run(); p.waitUntilExit(); XCTAssertEqual(p.terminationStatus,0)
        for key in ["audience","issuerKeyId","id","machineId","fingerprint","manager","managerSession","account","session","nonce"] {
            var bad = fields; bad[key] = "tampered"
            XCTAssertThrowsError(try EnrollmentProof.sign(requestData:request(bad),issuerSPKI:trust,expected:expected,signer:signer,nowMillis:c.issuedAt+1000))
        }
        // A trusted issuer's valid signature on a different audience must
        // still be rejected, even if local expected account/session match.
        var wrongAudience = fields; wrongAudience["audience"] = "https://other.example.invalid"
        var wrongBytes = Data([0x42,0x48,0x45,0x4e,0x02])
        for key in ["audience","issuerKeyId","id","machineId","fingerprint","manager","managerSession","account","session"] {
            let value = Data((wrongAudience[key] as! String).utf8); var length = UInt16(value.count).bigEndian
            withUnsafeBytes(of:&length) { wrongBytes.append(contentsOf:$0) }; wrongBytes.append(value)
        }
        wrongBytes.append(try Base64URL.decode(c.nonce))
        for time in [c.issuedAt,c.expiresAt] { var value = UInt64(time).bigEndian; withUnsafeBytes(of:&value) { wrongBytes.append(contentsOf:$0) } }
        let wrongSignature = try issuer.signature(for:wrongBytes)
        let wrongRequest = try JSONSerialization.data(withJSONObject:["challenge":wrongAudience,"serverSignature":Base64URL.encode(wrongSignature)])
        XCTAssertThrowsError(try EnrollmentProof.sign(requestData:wrongRequest,issuerSPKI:trust,expected:expected,signer:signer,nowMillis:c.issuedAt+1000))
        var oldVersion = fields; oldVersion["v"] = 1
        XCTAssertThrowsError(try EnrollmentProof.sign(requestData:request(oldVersion),issuerSPKI:trust,expected:expected,signer:signer,nowMillis:c.issuedAt+1000))
        var noAudience = fields; noAudience.removeValue(forKey:"audience")
        XCTAssertThrowsError(try EnrollmentProof.sign(requestData:request(noAudience),issuerSPKI:trust,expected:expected,signer:signer,nowMillis:c.issuedAt+1000))
        XCTAssertThrowsError(try EnrollmentProof.sign(requestData:request(fields),issuerSPKI:trust,expected:expected,signer:signer,nowMillis:c.expiresAt))
        let wrong = EnrollmentExpectedContext(approval:c.id,machine:c.machineId,manager:c.manager,managerSession:c.managerSession,account:c.account,session:"other")
        XCTAssertThrowsError(try EnrollmentProof.sign(requestData:request(fields),issuerSPKI:trust,expected:wrong,signer:signer,nowMillis:c.issuedAt+1000))
    }
    func testIssuerRotation() throws {
        let (v,raw) = try fixture(); let c = v.challenge; let svc = try service(v).0
        let next = Curve25519.Signing.PrivateKey(); let prefix = Data([0x30,0x2a,0x30,0x05,0x06,0x03,0x2b,0x65,0x70,0x03,0x21,0x00])
        var fields = raw["challenge"] as! [String:Any]; fields["issuerKeyId"] = "issuer-next"
        let challenge = try JSONDecoder().decode(Challenge.self,from:JSONSerialization.data(withJSONObject:fields))
        let signature = try next.signature(for:challenge.canonicalBytes())
        let msg = try JSONSerialization.data(withJSONObject:["type":"sign_challenge","challenge":fields,"serverSignature":Base64URL.encode(signature)])
        XCTAssertThrowsError(try svc.proof(forJSON:msg,context:context(c),nowMillis:c.issuedAt+1))
        try svc.trustIssuer(keyID:"issuer-next",spki:prefix+next.publicKey.rawRepresentation)
        XCTAssertNoThrow(try svc.proof(forJSON:msg,context:context(c),nowMillis:c.issuedAt+1))
        svc.retireIssuer(keyID:c.issuerKeyId)
        XCTAssertThrowsError(try svc.proof(forJSON:request(raw),context:context(c),nowMillis:c.issuedAt+1))
    }
}
