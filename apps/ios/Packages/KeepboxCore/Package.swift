// swift-tools-version: 6.2
import PackageDescription

// Shared by Keepbox's iOS apps (CLOUD-58): servers, sign-in, Keychain, API client.
let package = Package(
    name: "KeepboxCore",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "KeepboxCore", targets: ["KeepboxCore"])],
    targets: [
        .target(name: "KeepboxCore"),
        .testTarget(name: "KeepboxCoreTests", dependencies: ["KeepboxCore"]),
    ]
)
