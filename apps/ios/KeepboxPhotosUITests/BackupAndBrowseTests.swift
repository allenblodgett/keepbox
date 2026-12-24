import XCTest

/// Keepbox Photos (CLOUD-60): sign in, back up the camera roll, browse it.
final class BackupAndBrowseTests: XCTestCase {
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
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/photos-\(String(format: "%02d", shots))-\(name).png"))
        }
    }

    func testBackUpAndBrowse() throws {
        let app = try SignIn.run(env: env, test: self, ready: "Library") { [weak self] in self?.snap($0) }
        snap("empty-library")

        // ---- backup ----
        app.tabBars.buttons["Backup"].tap()
        let toggle = app.switches["backupToggle"]
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        toggle.switches.firstMatch.exists ? toggle.switches.firstMatch.tap() : toggle.tap()
        // If the system asks for photo access (not granted in advance), allow it.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        for label in ["Allow Full Access", "Allow Access to All Photos", "Allow"] {
            let button = springboard.buttons[label]
            if button.waitForExistence(timeout: 2) { button.tap(); break }
        }
        let status = app.staticTexts["backupStatus"]
        XCTAssertTrue(status.waitForExistence(timeout: 10))
        let deadline = Date().addingTimeInterval(180)
        while status.label != "Up to date" && Date() < deadline { Thread.sleep(forTimeInterval: 1) }
        snap("backup-done")
        XCTAssertEqual(status.label, "Up to date", "Backup didn't finish")
        let count = app.staticTexts["backupCount"].label
        XCTAssertTrue(count.hasSuffix("backed up") && !count.hasPrefix("0 of"), count)

        // ---- browse ----
        app.tabBars.buttons["Library"].tap()
        app.swipeDown() // refresh
        let tile = app.descendants(matching: .any).matching(identifier: "asset").firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 30), "The backed-up photos aren't in the library")
        Thread.sleep(forTimeInterval: 3) // thumbnails (made by the server's worker)
        snap("library")
        tile.tap()
        let favorite = app.buttons["favorite"]
        XCTAssertTrue(favorite.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 2)
        snap("viewer")
        favorite.tap()
        XCTAssertTrue(app.buttons["Unfavorite"].waitForExistence(timeout: 10))

        // Info lists the people in it (or says why it can't).
        app.buttons["Info"].tap()
        XCTAssertTrue(app.staticTexts["People"].waitForExistence(timeout: 10), "No People section in Info")
        snap("info")
        // Owners can edit details here, as on the web.
        let titleField = app.textFields["Title"]
        if titleField.waitForExistence(timeout: 3) {
            titleField.tap()
            titleField.typeText("Sunrise")
            let tagsField = app.textFields["Tags, separated by commas"]
            tagsField.tap()
            tagsField.typeText("mountains")
            app.buttons["Save"].tap()
            XCTAssertTrue(app.buttons["#mountains"].waitForExistence(timeout: 10) || app.staticTexts["#mountains"].waitForExistence(timeout: 2), "Tags didn't save")
        }
        // Close the keyboard if it's up, then the sheet.
        for _ in 0..<3 where app.staticTexts["People"].exists {
            app.swipeDown(velocity: .fast)
            Thread.sleep(forTimeInterval: 1)
        }

        // Zoom in, pan around (stays on the same photo), then dragging it down closes it.
        let photo = app.descendants(matching: .any).matching(identifier: "viewerImage").firstMatch
        XCTAssertTrue(photo.waitForExistence(timeout: 10))
        photo.pinch(withScale: 3, velocity: 2)
        photo.swipeLeft()
        XCTAssertTrue(app.buttons["Unfavorite"].exists, "Panning a zoomed photo turned the page")
        snap("zoomed")
        photo.doubleTap()

        // Full resolution: a photo bigger than the 2048 px preview shows its original
        // once downloaded (a pie fills in meanwhile). Only the photo on screen loads one.
        let original = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier == 'viewerImage' AND value == 'original'")).firstMatch
        var found = original.waitForExistence(timeout: 8)
        for _ in 0..<4 where !found {
            app.swipeLeft()
            found = original.waitForExistence(timeout: 8)
        }
        snap("full-resolution")
        XCTAssertTrue(found, "No photo showed its full-resolution original")
        // A hold alone doesn't close it; hold and drag down does (a plain drag too).
        original.press(forDuration: 1.0)
        XCTAssertTrue(favorite.waitForExistence(timeout: 2), "A hold without a drag closed the viewer")
        let grab = original.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
        grab.press(forDuration: 0.6, thenDragTo: grab.withOffset(CGVector(dx: 0, dy: 300)))
        XCTAssertTrue(favorite.waitForNonExistence(timeout: 5), "Hold and drag down didn't close the viewer")

        // ---- the long-press menu's Open and Select, and the mosaic layout ----
        let someTile = app.descendants(matching: .any).matching(identifier: "asset").firstMatch
        someTile.press(forDuration: 1.0)
        XCTAssertTrue(app.buttons["Open"].firstMatch.waitForExistence(timeout: 5), "No Open in the menu")
        snap("context-menu")
        app.buttons["Open"].firstMatch.tap()
        let viewerPhoto = app.descendants(matching: .any).matching(identifier: "viewerImage").firstMatch
        XCTAssertTrue(viewerPhoto.waitForExistence(timeout: 10), "Open didn't show the viewer")
        let grabbed = viewerPhoto.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
        grabbed.press(forDuration: 0.6, thenDragTo: grabbed.withOffset(CGVector(dx: 0, dy: 300)))
        XCTAssertTrue(viewerPhoto.waitForNonExistence(timeout: 5))

        // Pinching resizes the photos (fewer across), and the menu does too.
        let tiles = app.descendants(matching: .any).matching(identifier: "asset")
        XCTAssertTrue(someTile.waitForExistence(timeout: 5))
        let before = someTile.frame.width
        app.scrollViews.firstMatch.pinch(withScale: 2.5, velocity: 3)
        let bigger = expectation(for: NSPredicate { _, _ in tiles.firstMatch.frame.width > before * 1.2 }, evaluatedWith: nil)
        wait(for: [bigger], timeout: 5)
        snap("pinched-bigger")
        let pinched = tiles.firstMatch.frame.width
        app.buttons["libraryMenu"].tap()
        app.buttons["Smaller"].tap()
        // The size buttons can leave the menu open.
        if app.buttons["Smaller"].exists { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05)).tap() }
        let smaller = expectation(for: NSPredicate { _, _ in tiles.firstMatch.frame.width < pinched * 0.9 }, evaluatedWith: nil)
        wait(for: [smaller], timeout: 5)

        someTile.press(forDuration: 1.0)
        XCTAssertTrue(app.buttons["Select"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Select"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["1 Selected"].waitForExistence(timeout: 5), "Select didn't start with that photo")
        app.buttons["Done"].firstMatch.tap()
        app.buttons["libraryMenu"].tap()
        app.buttons["Layout"].tap()
        app.buttons["Mosaic"].tap()
        XCTAssertTrue(someTile.waitForExistence(timeout: 5))
        snap("mosaic")
        app.buttons["libraryMenu"].tap()
        app.buttons["Layout"].tap()
        app.buttons["Square"].tap()

        // ---- sorting: oldest first puts another month on top, and back ----
        let monthHeader = app.staticTexts.matching(NSPredicate(format: "label MATCHES '^[A-Z][a-z]+ [0-9]{4}$'")).firstMatch
        XCTAssertTrue(monthHeader.waitForExistence(timeout: 10))
        let newestMonth = monthHeader.label
        app.buttons["libraryMenu"].tap()
        app.buttons["Sort"].tap()
        app.buttons["Oldest First"].tap()
        let oldestOnTop = expectation(for: NSPredicate(format: "label != %@", newestMonth), evaluatedWith: monthHeader)
        wait(for: [oldestOnTop], timeout: 10)
        snap("oldest-first")
        app.buttons["libraryMenu"].tap()
        app.buttons["Sort"].tap()
        app.buttons["Newest First"].tap()
        let newestBack = expectation(for: NSPredicate(format: "label == %@", newestMonth), evaluatedWith: monthHeader)
        wait(for: [newestBack], timeout: 10)

        // ---- the library's filters ----
        app.buttons["libraryMenu"].tap()
        app.buttons["Show"].tap()
        app.buttons["Videos only"].tap()
        // Only the video is left; it plays with Keepbox's controls, and a tap always
        // brings back the viewer's bars (the system player used to swallow it).
        let video = app.descendants(matching: .any).matching(identifier: "asset").firstMatch
        XCTAssertTrue(video.waitForExistence(timeout: 10), "The videos filter shows no video")
        video.tap()
        let playPause = app.buttons["playPause"]
        XCTAssertTrue(playPause.waitForExistence(timeout: 15), "The video has no controls")
        XCTAssertTrue(app.buttons["AirPlay"].exists, "No AirPlay button")
        Thread.sleep(forTimeInterval: 3)
        snap("video")
        let pausedOrPlaying = playPause.label
        XCTAssertEqual(pausedOrPlaying, "Pause", "The video didn't start playing")
        // A tap on the picture, away from the controls in the middle.
        let picture = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        picture.tap()
        XCTAssertTrue(playPause.waitForNonExistence(timeout: 5), "A tap didn't hide the controls")
        snap("video-clean")
        picture.tap()
        XCTAssertTrue(app.buttons["Close"].waitForExistence(timeout: 5), "A tap didn't bring the bars back")
        XCTAssertTrue(playPause.exists)
        app.buttons["Close"].tap()
        XCTAssertTrue(video.waitForExistence(timeout: 10))
        app.buttons["libraryMenu"].tap()
        app.buttons["Show"].tap()
        app.buttons["Photos and videos"].tap()
        XCTAssertTrue(someTile.waitForExistence(timeout: 10))

        // ---- archive, and back ----
        someTile.press(forDuration: 1.0)
        app.buttons["Archive"].tap()
        app.tabBars.buttons["Albums"].tap()
        app.buttons["Archive"].firstMatch.tap()
        let archived = app.descendants(matching: .any).matching(identifier: "asset").firstMatch
        XCTAssertTrue(archived.waitForExistence(timeout: 10), "Archive is empty")
        snap("archive")
        archived.press(forDuration: 1.0)
        app.buttons["Unarchive"].tap()
        XCTAssertTrue(app.staticTexts["Nothing archived"].waitForExistence(timeout: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        snap("albums-sections")
        app.tabBars.buttons["Library"].tap()

        // ---- favorites ----
        app.buttons["libraryMenu"].tap()
        app.buttons["Favorites"].tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(identifier: "asset").firstMatch.waitForExistence(timeout: 10), "Favorites is empty")
        snap("favorites")
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // ---- albums: a new one from the long-press menu ----
        let first = app.descendants(matching: .any).matching(identifier: "asset").firstMatch
        first.press(forDuration: 1.0)
        app.buttons["Add to Album…"].tap()
        app.buttons["New Album…"].tap()
        let albumName = "Trip \(Int.random(in: 100...999))"
        app.alerts.textFields.firstMatch.typeText(albumName)
        app.alerts.buttons["Create"].tap()
        // The sheet closes once the album exists.
        XCTAssertTrue(app.buttons["New Album…"].waitForNonExistence(timeout: 10), "The album wasn't made")
        Thread.sleep(forTimeInterval: 0.5)
        // The photo's Info lists the album; tapping it goes to the album under Albums.
        first.tap()
        app.buttons["Info"].tap()
        let albumRow = app.buttons["album-\(albumName)"]
        // Below People and Details: scroll the sheet to it.
        for _ in 0..<4 where !albumRow.waitForExistence(timeout: 2) { app.swipeUp() }
        XCTAssertTrue(albumRow.waitForExistence(timeout: 10), "The album isn't in Info")
        albumRow.tap()
        XCTAssertTrue(app.buttons["Info"].waitForNonExistence(timeout: 10), "The viewer stayed open")
        XCTAssertTrue(app.navigationBars[albumName].waitForExistence(timeout: 10), "The album didn't open")
        snap("album-from-info")
        app.navigationBars[albumName].buttons.element(boundBy: 0).tap()
        let albumCard = app.buttons.containing(.staticText, identifier: albumName).firstMatch
        XCTAssertTrue(albumCard.waitForExistence(timeout: 10), "The new album isn't listed")
        snap("albums")
        albumCard.tap()
        let inAlbum = app.descendants(matching: .any).matching(identifier: "asset").firstMatch
        XCTAssertTrue(inAlbum.waitForExistence(timeout: 10))
        // Rename it from its menu.
        app.buttons["albumMenu"].tap()
        app.buttons["Rename…"].tap()
        let renameField = app.alerts.textFields.firstMatch
        XCTAssertTrue(renameField.waitForExistence(timeout: 5))
        renameField.typeText(" renamed")
        app.alerts.buttons["Save"].tap()
        XCTAssertTrue(app.navigationBars["\(albumName) renamed"].waitForExistence(timeout: 10), "The album wasn't renamed")
        inAlbum.press(forDuration: 1.0)
        app.buttons["Remove from Album"].tap()
        XCTAssertTrue(app.staticTexts["This album is empty"].waitForExistence(timeout: 10))
        app.navigationBars.buttons.element(boundBy: 0).tap()

        // ---- comments on a photo ----
        app.tabBars.buttons["Library"].tap()
        first.press(forDuration: 1.0)
        app.buttons["Comments"].tap()
        let draft = app.textFields["commentDraft"].exists ? app.textFields["commentDraft"] : app.textViews["commentDraft"]
        XCTAssertTrue(draft.waitForExistence(timeout: 10))
        draft.tap()
        draft.typeText("What a light")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.staticTexts["What a light"].waitForExistence(timeout: 10), "The comment didn't appear")
        app.buttons["Done"].firstMatch.tap()

        // ---- people ----
        app.tabBars.buttons["People"].tap()
        XCTAssertTrue(app.navigationBars["People"].waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 2)
        snap("people")

        // Running again finds nothing new.
        app.tabBars.buttons["Backup"].tap()
        let again = app.buttons["Back Up Now"]
        if again.waitForExistence(timeout: 10) {
            again.tap()
            let until = Date().addingTimeInterval(60)
            while status.label != "Up to date" && Date() < until { Thread.sleep(forTimeInterval: 1) }
            XCTAssertEqual(status.label, "Up to date")
        }
    }
}
