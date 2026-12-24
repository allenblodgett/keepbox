// swift-tools-version: 6.2
import PackageDescription

// Full-offline sync for Keepbox for Mac (ADR-0042): a real folder kept in step
// with a space or folder on the server, both ways.
let package = Package(
    name: "KeepboxSync",
    platforms: [.macOS(.v26)],
    products: [.library(name: "KeepboxSync", targets: ["KeepboxSync"])],
    dependencies: [.package(path: "../../../ios/Packages/KeepboxCore")],
    targets: [
        .target(name: "KeepboxSync", dependencies: ["KeepboxCore"], linkerSettings: [.linkedLibrary("sqlite3")]),
        .testTarget(name: "KeepboxSyncTests", dependencies: ["KeepboxSync"]),
    ]
)
