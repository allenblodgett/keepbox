import XCTest

/// Sharing and comments in Keepbox Files (CLOUD-62).
final class SharingUITests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private var shots = 0

    private func snap(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = env["SCREENSHOT_DIR"] {
            shots += 1
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/share-\(String(format: "%02d", shots))-\(name).png"))
        }
    }

    func testShareAndComment() throws {
        let other = try XCTUnwrap(env["KEEPBOX_TEST_EMAIL2"], "Run through scripts/test-ui.sh")
        let app = try SignIn.run(env: env, test: self, ready: "My files")
        app.buttons["My files"].tap()

        // A folder to share.
        let name = "Shared trip \(Int.random(in: 1000...9999))"
        app.buttons["add"].tap()
        app.buttons["New Folder"].tap()
        let field = app.alerts.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText(name)
        app.alerts.buttons["Create"].tap()
        let folder = app.buttons[name]
        XCTAssertTrue(folder.waitForExistence(timeout: 10))

        // ---- share with a person ----
        folder.press(forDuration: 1.0)
        app.buttons["Share…"].tap()
        let people = app.textFields["sharePeople"]
        XCTAssertTrue(people.waitForExistence(timeout: 10))
        people.tap()
        people.typeText(other)
        let match = app.buttons.containing(.staticText, identifier: other).firstMatch
        XCTAssertTrue(match.waitForExistence(timeout: 10), "\(other) wasn't found")
        match.tap()
        XCTAssertTrue(app.buttons.matching(identifier: "role-\(other.split(separator: "@")[0])").firstMatch.waitForExistence(timeout: 2)
            || app.staticTexts["Can view"].waitForExistence(timeout: 10) || app.buttons["Can view"].waitForExistence(timeout: 5),
            "They don't have access")
        snap("shared-with-person")

        // ---- a public link ----
        let createLink = app.buttons["Create a Link"]
        if createLink.waitForExistence(timeout: 5) {
            createLink.tap()
            app.buttons["Create"].tap()
            XCTAssertTrue(app.staticTexts["newLink"].waitForExistence(timeout: 10), "No link address shown")
            snap("link-created")
        }
        app.buttons["Done"].firstMatch.tap()

        // ---- comments ----
        folder.press(forDuration: 1.0)
        app.buttons["Comments"].tap()
        let draft = app.textFields["commentDraft"].exists ? app.textFields["commentDraft"] : app.textViews["commentDraft"]
        XCTAssertTrue(draft.waitForExistence(timeout: 10))
        draft.tap()
        draft.typeText("Looks good for June")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.staticTexts["Looks good for June"].waitForExistence(timeout: 10)
            || app.descendants(matching: .any).matching(identifier: "Looks good for June").firstMatch.waitForExistence(timeout: 3),
            "The comment didn't appear")
        snap("commented")
        app.buttons["Done"].firstMatch.tap()
        // The list shows that it has a comment.
        XCTAssertTrue(app.buttons["1 comment"].waitForExistence(timeout: 10) || app.buttons["1 unread comment"].exists)
        snap("comment-badge")
    }
}
