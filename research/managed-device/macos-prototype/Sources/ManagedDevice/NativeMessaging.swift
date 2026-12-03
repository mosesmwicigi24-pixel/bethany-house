import Foundation

/// Test-only bridge: transport and caller identity must be supplied by an
/// authenticated browser adapter; this does not register or run a host.
public struct NativeMessagingHost {
    private var decoder = NativeFrameDecoder()
    private let service: DeviceChallengeService
    public init(service: DeviceChallengeService) { self.service = service }
    public mutating func receive(_ chunk: Data, context: ExpectedContext, nowMillis: Int64) throws -> [Data] {
        try decoder.consume(chunk).map {
            try NativeFrameDecoder.encode(service.response(forJSON: $0, context: context, nowMillis: nowMillis))
        }
    }
    public mutating func finish() throws { try decoder.finish() }
}

/// Incremental Chrome native-messaging framing. It accepts at most 64 KiB per
/// read and at most 1 MiB per frame; it never allocates the advertised payload
/// before validating the length. A malformed frame permanently fails closed.
public struct NativeFrameDecoder {
    public static let maximumFrameSize = 1_048_576
    public static let maximumChunkSize = 65_536
    private var header: [UInt8] = []
    private var body = Data()
    private var expected: Int?
    private var failed = false
    public init() {}

    public mutating func consume(_ chunk: Data) throws -> [Data] {
        guard !failed, chunk.count <= Self.maximumChunkSize else { failed = true; throw DeviceProofError.invalid }
        var frames: [Data] = []
        for byte in chunk {
            if expected == nil {
                header.append(byte)
                if header.count == 4 {
                    let size = UInt32(header[0]) | (UInt32(header[1]) << 8) | (UInt32(header[2]) << 16) | (UInt32(header[3]) << 24)
                    guard size > 0, size <= UInt32(Self.maximumFrameSize) else { failed = true; throw DeviceProofError.invalid }
                    expected = Int(size)
                    header.removeAll(keepingCapacity: true)
                }
            } else {
                body.append(byte)
                if body.count == expected {
                    frames.append(body)
                    body = Data()
                    expected = nil
                }
            }
        }
        return frames
    }
    public mutating func finish() throws {
        guard !failed, header.isEmpty, expected == nil, body.isEmpty else { failed = true; throw DeviceProofError.invalid }
    }
    public static func encode(_ body: Data) throws -> Data {
        guard !body.isEmpty, body.count <= maximumFrameSize else { throw DeviceProofError.invalid }
        var n = UInt32(body.count).littleEndian
        var result = Data()
        Swift.withUnsafeBytes(of: &n) { result.append(contentsOf: $0) }
        result.append(body)
        return result
    }
}

/// Reject duplicate keys before JSONDecoder sees them. This parser only
/// validates structure and duplicate object keys; JSONSerialization performs
/// full JSON syntax validation as a second independent check.
public enum StrictJSON {
    public static func validate(_ data: Data) throws {
        guard !data.isEmpty, data.count <= NativeFrameDecoder.maximumFrameSize,
              String(data: data, encoding: .utf8) != nil else { throw DeviceProofError.invalid }
        var scanner = Scanner(bytes: Array(data))
        try scanner.parse()
        do { _ = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) }
        catch { throw DeviceProofError.invalid }
    }

    private struct Scanner {
        let bytes: [UInt8]
        var index = 0
        mutating func whitespace() {
            while index < bytes.count && [9, 10, 13, 32].contains(bytes[index]) { index += 1 }
        }
        mutating func takeString() throws -> String {
            guard index < bytes.count, bytes[index] == 34 else { throw DeviceProofError.invalid }
            let start = index; index += 1
            while index < bytes.count {
                let b = bytes[index]
                if b == 34 {
                    index += 1
                    do {
                        guard let decoded = try JSONSerialization.jsonObject(with: Data(bytes[start..<index]), options: [.fragmentsAllowed]) as? String else { throw DeviceProofError.invalid }
                        return decoded
                    } catch { throw DeviceProofError.invalid }
                }
                if b == 92 {
                    index += 1
                    guard index < bytes.count else { throw DeviceProofError.invalid }
                }
                index += 1
            }
            throw DeviceProofError.invalid
        }
        mutating func value(_ depth: Int) throws {
            guard depth <= 32 else { throw DeviceProofError.invalid }
            whitespace()
            guard index < bytes.count else { throw DeviceProofError.invalid }
            switch bytes[index] {
            case 34: _ = try takeString()
            case 123:
                index += 1; whitespace(); var keys = Set<String>()
                if index < bytes.count && bytes[index] == 125 { index += 1; return }
                while true {
                    whitespace(); let key = try takeString()
                    guard keys.insert(key).inserted else { throw DeviceProofError.invalid }
                    whitespace(); guard index < bytes.count, bytes[index] == 58 else { throw DeviceProofError.invalid }
                    index += 1; try value(depth + 1); whitespace()
                    guard index < bytes.count else { throw DeviceProofError.invalid }
                    let next = bytes[index]; index += 1
                    if next == 125 { return }
                    guard next == 44 else { throw DeviceProofError.invalid }
                }
            case 91:
                index += 1; whitespace()
                if index < bytes.count && bytes[index] == 93 { index += 1; return }
                while true {
                    try value(depth + 1); whitespace()
                    guard index < bytes.count else { throw DeviceProofError.invalid }
                    let next = bytes[index]; index += 1
                    if next == 93 { return }
                    guard next == 44 else { throw DeviceProofError.invalid }
                }
            default:
                let start = index
                while index < bytes.count && ![9, 10, 13, 32, 44, 93, 125].contains(bytes[index]) { index += 1 }
                guard index > start else { throw DeviceProofError.invalid }
                do { _ = try JSONSerialization.jsonObject(with: Data(bytes[start..<index]), options: [.fragmentsAllowed]) }
                catch { throw DeviceProofError.invalid }
            }
        }
        mutating func parse() throws {
            try value(0); whitespace()
            guard index == bytes.count else { throw DeviceProofError.invalid }
        }
    }
}
