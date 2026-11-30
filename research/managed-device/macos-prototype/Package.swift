// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "ManagedDevicePrototype",
    platforms: [.macOS(.v13)],
    products: [.library(name: "ManagedDevice", targets: ["ManagedDevice"]), .executable(name: "managed-device-host", targets: ["ManagedDeviceHost"])],
    targets: [
        .target(name: "ManagedDevice"),
        .executableTarget(name: "ManagedDeviceHost", dependencies: ["ManagedDevice"]),
        .testTarget(name: "ManagedDeviceTests", dependencies: ["ManagedDevice"], resources: [.copy("Resources")]),
    ]
)
