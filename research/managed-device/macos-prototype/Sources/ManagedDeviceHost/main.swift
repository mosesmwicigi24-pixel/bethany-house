import Foundation
import ManagedDevice

// Research executable is intentionally permanently disabled. It accepts bounded
// framed input only to exercise the host protocol, never opens keys and never
// treats invocation parameters as proof of browser origin. No install manifest.
var decoder = NativeFrameDecoder()
do {
    while let chunk = try FileHandle.standardInput.read(upToCount: NativeFrameDecoder.maximumChunkSize), !chunk.isEmpty {
        for _ in try decoder.consume(chunk) {
            let response = Data(#"{"ok":false,"error":"Device verification is not enabled."}"#.utf8)
            try FileHandle.standardOutput.write(contentsOf: NativeFrameDecoder.encode(response))
        }
    }
    try decoder.finish()
} catch {
    // No request or diagnostic details are emitted to stdout or stderr.
    exit(1)
}
