import Foundation
import Security
import CryptoKit
import LocalAuthentication

/// Safe local operational categories; never return underlying Keychain details
/// to a browser. DeviceChallengeService intentionally exposes generic errors.
public enum DeviceKeyError: Error, Equatable {
    case malformed, unavailable, lockedOrDenied, notFound, duplicate, keyMismatch, operationFailed
}

/// Pure checks for testing without making Keychain calls. A supplied expected
/// fingerprint is meaningful only when obtained from authenticated enrollment.
enum DeviceKeySelection {
    static func requireSingleMatch(fingerprints: [Data], expected: Data) throws {
        guard expected.count == 32 else { throw DeviceKeyError.malformed }
        guard !fingerprints.isEmpty else { throw DeviceKeyError.notFound }
        guard fingerprints.count == 1 else { throw DeviceKeyError.duplicate }
        guard fingerprints[0].count == 32, fingerprints[0] == expected else { throw DeviceKeyError.keyMismatch }
    }
    static func error(for status: OSStatus) -> DeviceKeyError {
        switch status {
        case errSecItemNotFound: return .notFound
        case errSecInteractionNotAllowed, errSecAuthFailed, errSecUserCanceled: return .lockedOrDenied
        case errSecNotAvailable: return .unavailable
        case errSecParam: return .malformed
        default: return .operationFailed
        }
    }
    static func error(for error: CFError?) -> DeviceKeyError {
        guard let error = error, CFErrorGetDomain(error) == kCFErrorDomainOSStatus else { return .operationFailed }
        return self.error(for: OSStatus(CFErrorGetCode(error)))
    }
}

/// Opt-in research adapter. Never invoked by tests or installed by this package.
/// The caller must provide authorization, onboarding, authenticated storage of
/// the tag, issuer trust, and a safe recovery/revocation workflow.
@available(macOS 13.0, *)
public final class SecureEnclaveSigner: DeviceSigner {
    private let key: SecKey
    public let deviceID: String
    public let publicKeySPKI: Data
    private static let p256Prefix = Data([0x30,0x59,0x30,0x13,0x06,0x07,0x2a,0x86,0x48,0xce,0x3d,0x02,0x01,0x06,0x08,0x2a,0x86,0x48,0xce,0x3d,0x03,0x01,0x07,0x03,0x42,0x00])

    private init(key: SecKey, deviceID: String) throws {
        guard identifier(deviceID), let attrs = SecKeyCopyAttributes(key) as? [CFString: Any],
              let token = attrs[kSecAttrTokenID] as? String, token == (kSecAttrTokenIDSecureEnclave as String),
              let pub = SecKeyCopyPublicKey(key),
              let raw = SecKeyCopyExternalRepresentation(pub, nil) as Data?,
              raw.count == 65, raw.first == 4 else { throw DeviceKeyError.operationFailed }
        self.key = key; self.deviceID = deviceID; self.publicKeySPKI = Self.p256Prefix + raw
    }

    /// Explicitly creates a persistent Secure Enclave key, only if invoked by a
    /// future approved enrollment application. Never invoked from library init.
    /// Use a fresh unique random tag per enrollment, recorded only after the
    /// server confirms enrollment. No software-key fallback is allowed.
    public static func provisionAfterExplicitApproval(deviceID: String, uniqueTag: Data) throws -> SecureEnclaveSigner {
        guard identifier(deviceID), (24...64).contains(uniqueTag.count) else { throw DeviceKeyError.malformed }
        var error: Unmanaged<CFError>?
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                                                           [.privateKeyUsage], &error) else { throw DeviceKeySelection.error(for: error?.takeRetainedValue()) }
        let attributes: [CFString: Any] = [
            kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
            kSecAttrKeySizeInBits: 256,
            kSecAttrTokenID: kSecAttrTokenIDSecureEnclave,
            kSecPrivateKeyAttrs: [kSecAttrIsPermanent: true, kSecAttrApplicationTag: uniqueTag,
                                  kSecAttrAccessControl: access]
        ]
        guard let key = SecKeyCreateRandomKey(attributes as CFDictionary, &error) else { throw DeviceKeySelection.error(for: error?.takeRetainedValue()) }
        // If public-key extraction fails, report an error. An administrator's
        // reviewed cleanup procedure must remove the orphan key by exact tag.
        return try SecureEnclaveSigner(key: key, deviceID: deviceID)
    }

    /// Fingerprint is SHA-256 over the exact DER SPKI. It MUST come from an
    /// authenticated, integrity-protected enrollment record, not the browser.
    /// This method is never invoked by the tests with valid input.
    public static func openAfterExplicitApproval(deviceID: String, uniqueTag: Data,
                                                  expectedSPKISHA256: Data) throws -> SecureEnclaveSigner {
        guard identifier(deviceID), (24...64).contains(uniqueTag.count), expectedSPKISHA256.count == 32 else {
            throw DeviceKeyError.malformed
        }
        let authContext = LAContext()
        authContext.interactionNotAllowed = true
        let query: [CFString: Any] = [kSecClass: kSecClassKey, kSecAttrApplicationTag: uniqueTag,
                                     kSecAttrKeyType: kSecAttrKeyTypeECSECPrimeRandom,
                                     kSecAttrKeyClass: kSecAttrKeyClassPrivate,
                                     kSecReturnRef: true, kSecMatchLimit: kSecMatchLimitAll,
                                     kSecUseAuthenticationContext: authContext]
        var result: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        guard status == errSecSuccess else { throw DeviceKeySelection.error(for: status) }
        guard let matches = result as? [SecKey], !matches.isEmpty else { throw DeviceKeyError.operationFailed }
        // Reject duplicates regardless of fingerprint; never choose arbitrarily.
        guard matches.count == 1 else { throw DeviceKeyError.duplicate }
        let signer = try SecureEnclaveSigner(key: matches[0], deviceID: deviceID)
        try DeviceKeySelection.requireSingleMatch(fingerprints: [Data(SHA256.hash(data: signer.publicKeySPKI))], expected: expectedSPKISHA256)
        return signer
    }

    /// DER ECDSA-P256/SHA256. Public interface intentionally cannot assert who
    /// requested a signature; use only behind a verified challenge service.
    public func sign(_ message: Data) throws -> Data {
        let algorithm = SecKeyAlgorithm.ecdsaSignatureMessageX962SHA256
        guard SecKeyIsAlgorithmSupported(key, .sign, algorithm),
              let signature = SecKeyCreateSignature(key, algorithm, message as CFData, nil) as Data? else {
            throw DeviceKeyError.operationFailed
        }
        return signature
    }
}
