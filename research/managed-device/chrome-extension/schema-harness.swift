// Test harness: compiles with the actual prototype Challenge.swift, then
// decodes exactly the object emitted by the Chrome transport fixture.
import Foundation

@main
struct SchemaHarness {
    static func main() throws {
        let input = FileHandle.standardInput.readDataToEndOfFile()
        let decoded = try JSONDecoder().decode(SignRequest.self, from: input)
        _ = try decoded.challenge.canonicalBytes()
        let signature = try Base64URL.decode(decoded.serverSignature)
        guard signature.count == 64 else { throw DeviceProofError.invalid }
        print(decoded.type)
    }
}
