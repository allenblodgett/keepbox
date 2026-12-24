import XCTest

/// The real thing on the simulator, against the dev server (scripts/test-ui.sh):
/// add a server, sign in through the browser sheet, work with a folder, sign out.
final class SignInAndFilesTests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private var shots = 0

    override func setUp() {
        continueAfterFailure = false
    }

    /// Saves a screenshot for review (and attaches it to the result).
    private func snap(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = env["SCREENSHOT_DIR"] {
            shots += 1
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(String(format: "%02d", shots))-\(name).png"))
        }
    }

    @discardableResult
    private func signIn() throws -> XCUIApplication {
        try SignIn.run(env: env, test: self, ready: "My files") { [weak self] in self?.snap($0) }
    }

    func testSignInAndWorkWithFiles() throws {
        let app = try signIn()
        // ---- signed in ----
        let myFiles = app.buttons["My files"]
        snap("spaces")
        myFiles.tap()

        // ---- a folder: create, rename, trash ----
        let add = app.buttons["add"]
        XCTAssertTrue(add.waitForExistence(timeout: 10))
        add.tap()
        app.buttons["New Folder"].tap()
        let nameField = app.alerts.textFields.firstMatch
        XCTAssertTrue(nameField.waitForExistence(timeout: 5))
        nameField.typeText("Trip photos")
        app.alerts.buttons["Create"].tap()
        let folder = app.buttons["Trip photos"]
        XCTAssertTrue(folder.waitForExistence(timeout: 10))
        snap("folder-created")

        folder.press(forDuration: 1.0)
        app.buttons["Rename…"].tap()
        let renameField = app.alerts.textFields.firstMatch
        XCTAssertTrue(renameField.waitForExistence(timeout: 5))
        renameField.clearAndType("Trip 2026")
        app.alerts.buttons["Rename"].tap()
        // The first tap sometimes lands while the keyboard is still settling.
        if app.alerts.firstMatch.waitForExistence(timeout: 2) { app.alerts.buttons["Rename"].tap() }
        let renamed = app.buttons["Trip 2026"]
        XCTAssertTrue(renamed.waitForExistence(timeout: 10))

        renamed.tap()
        XCTAssertTrue(app.staticTexts["This folder is empty"].waitForExistence(timeout: 10))
        snap("empty-folder")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        renamed.swipeLeft()
        app.buttons["Trash"].tap()
        XCTAssertTrue(renamed.waitForNonExistence(timeout: 10))

        // ---- the trash: restore, then delete for good ----
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let trash = app.buttons["trash"]
        XCTAssertTrue(trash.waitForExistence(timeout: 10), "No Trash in the spaces list")
        trash.tap()
        let trashed = app.cells.containing(.staticText, identifier: "Trip 2026").firstMatch
        XCTAssertTrue(trashed.waitForExistence(timeout: 10), "The folder isn't in the trash")
        snap("trash")
        trashed.swipeRight()
        app.buttons["Restore"].tap()
        XCTAssertTrue(app.staticTexts["Trash is empty"].waitForExistence(timeout: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        myFiles.tap()
        XCTAssertTrue(renamed.waitForExistence(timeout: 10), "Not restored")
        renamed.swipeLeft()
        app.buttons["Trash"].tap()
        XCTAssertTrue(renamed.waitForNonExistence(timeout: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        trash.tap()
        XCTAssertTrue(trashed.waitForExistence(timeout: 10))
        trashed.press(forDuration: 1.0)
        app.buttons["Delete Forever"].tap()
        app.buttons["Delete Forever"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Trash is empty"].waitForExistence(timeout: 10), "Not deleted")
        snap("trash-empty")

        // ---- keep a file offline, then remove it from Offline & Storage ----
        app.navigationBars.buttons.element(boundBy: 0).tap()
        myFiles.tap()
        let notes = app.buttons["field-notes.txt"]
        XCTAssertTrue(notes.waitForExistence(timeout: 10), "The seeded file isn't there")
        notes.press(forDuration: 1.0)
        app.buttons["Keep Offline"].tap()
        XCTAssertTrue(app.images["Kept offline"].waitForExistence(timeout: 10), "No offline badge")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        app.buttons["storage"].tap()
        let kept = app.buttons["kept-field-notes.txt"]
        XCTAssertTrue(kept.waitForExistence(timeout: 10), "Not listed as kept offline")
        snap("storage")
        kept.swipeLeft()
        app.buttons["Remove"].tap()
        XCTAssertTrue(app.staticTexts["No files kept offline"].waitForExistence(timeout: 10))

        // ---- the Sync tab: the offline download is among the recent ----
        app.tabBars.buttons["Sync"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["download-field-notes.txt"].waitForExistence(timeout: 10), "Download not on the Sync tab")
        snap("sync")
        app.tabBars.buttons["Files"].tap()

        // ---- search: a tap previews the file; Show in Folder opens where it is ----
        app.tabBars.buttons["Search"].tap()
        let searchField = app.searchFields.firstMatch
        XCTAssertTrue(searchField.waitForExistence(timeout: 10))
        searchField.tap()
        searchField.typeText("field-notes")
        let result = app.buttons["field-notes.txt"]
        XCTAssertTrue(result.waitForExistence(timeout: 10), "Not found by search")
        snap("search")
        result.tap()
        // Quick Look shows the text (in a text view or as static text).
        let deadline = Date().addingTimeInterval(20)
        var previewed = false
        while !previewed && Date() < deadline {
            let texts = app.textViews.allElementsBoundByIndex.compactMap { $0.value as? String }
                + app.staticTexts.allElementsBoundByIndex.map { $0.label }
            previewed = texts.contains { $0.contains("Notes for the trip") }
            if !previewed { Thread.sleep(forTimeInterval: 1) }
        }
        snap("search-preview")
        XCTAssertTrue(previewed, "Tapping a result didn't preview it")
        let close = app.buttons["Done"].exists ? app.buttons["Done"] : app.navigationBars.buttons.element(boundBy: 0)
        close.tap()
        XCTAssertTrue(result.waitForExistence(timeout: 10))
        result.press(forDuration: 1.0)
        app.buttons["Show in Folder"].tap()
        XCTAssertTrue(app.navigationBars["My files"].waitForExistence(timeout: 10), "Show in Folder didn't open My files")
        XCTAssertTrue(app.buttons["field-notes.txt"].waitForExistence(timeout: 10))
        snap("show-in-folder")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        // Searching hides the tabs: close the search first.
        let closeSearch = app.buttons["Close"].firstMatch
        if closeSearch.waitForExistence(timeout: 3) { closeSearch.tap() }
        app.tabBars.buttons["Files"].tap()

        // ---- sign out ----
        if !app.buttons["Account"].waitForExistence(timeout: 2) { app.navigationBars.buttons.element(boundBy: 0).tap() }
        app.buttons["Account"].tap()
        snap("account-menu")
        app.buttons["Sign out"].tap()
        app.buttons["Sign out"].firstMatch.tap()
        XCTAssertTrue(app.textFields["serverAddress"].waitForExistence(timeout: 10))
    }
}

