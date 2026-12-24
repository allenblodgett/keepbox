import XCTest

/// The Sync tab works through uploads three at a time.
final class SyncUITests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment

    private func snap(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testUploadsOnSyncTab() throws {
        let app = try SignIn.run(env: env, test: self, ready: "My files", arguments: ["-testUploads"])
        app.tabBars.buttons["Sync"].tap()
        let first = app.descendants(matching: .any)["upload-sync-test-6.bin"]
        XCTAssertTrue(first.waitForExistence(timeout: 30), "Uploads didn't show on the Sync tab")
        snap("sync-uploading")
        let done = app.staticTexts["Recent"]
        XCTAssertTrue(done.waitForExistence(timeout: 120), "Uploads didn't finish")
        // All six finished.
        let last = app.descendants(matching: .any)["upload-sync-test-6.bin"]
        let deadline = Date.now.addingTimeInterval(120)
        while !(last.exists && last.label.contains("Uploaded")) && Date.now < deadline { _ = last.waitForExistence(timeout: 1) }
        XCTAssertTrue(last.label.contains("Uploaded"), "The last upload didn't finish: \(last.label)")
        XCTAssertFalse(app.buttons["Stop All"].exists)
        snap("sync-done")

        // A download shows too: keep a file offline, then look.
        app.tabBars.buttons["Files"].tap()
        app.buttons["My files"].tap()
        let notes = app.buttons["field-notes.txt"]
        XCTAssertTrue(notes.waitForExistence(timeout: 10), "The seeded file isn't there")
        notes.press(forDuration: 1.0)
        app.buttons["Keep Offline"].tap()
        XCTAssertTrue(app.images["Kept offline"].waitForExistence(timeout: 10), "No offline badge")
        app.tabBars.buttons["Sync"].tap()
        let download = app.descendants(matching: .any)["download-field-notes.txt"]
        XCTAssertTrue(download.waitForExistence(timeout: 10), "The download isn't on the Sync tab")
        XCTAssertTrue(download.label.contains("Kept offline"), download.label)
        snap("sync-download")
        app.buttons["Clear"].tap()
        XCTAssertTrue(app.staticTexts["Everything’s Up to Date"].waitForExistence(timeout: 10))
    }
}
