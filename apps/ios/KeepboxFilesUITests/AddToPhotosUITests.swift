import UIKit
import XCTest

/// "Add to Photos" from Keepbox Files and from Apple's Files app (CLOUD-26).
final class AddToPhotosUITests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private var shots = 0
    private static let session: URLSession = {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration)
    }()
    private lazy var api = URL(string: "http://\(env["KEEPBOX_TEST_SERVER"] ?? "localhost:3000")/api/v1")!

    private func snap(_ name: String, _ app: XCUIApplication? = nil) {
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let app {
            let tree = XCTAttachment(string: app.debugDescription)
            tree.name = "\(name)-tree"
            tree.lifetime = .keepAlways
            add(tree)
        }
        if let dir = env["SCREENSHOT_DIR"] {
            shots += 1
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/photos-\(String(format: "%02d", shots))-\(name).png"))
        }
    }

    private func call(_ method: String, _ path: String, token: String? = nil, json: Any? = nil, body: Data? = nil) throws -> (Int, Data) {
        var request = URLRequest(url: URL(string: api.absoluteString + path)!)
        request.httpMethod = method
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let json {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: json)
        } else if let body {
            request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
            request.httpBody = body
        }
        let done = expectation(description: path)
        nonisolated(unsafe) var result: (Int, Data) = (0, Data())
        Self.session.dataTask(with: request) { data, response, _ in
            result = ((response as? HTTPURLResponse)?.statusCode ?? 0, data ?? Data())
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 20)
        return result
    }

    private func json(_ data: Data) -> Any? { try? JSONSerialization.jsonObject(with: data) }

    /// A real JPEG, different each time (Photos skips pictures it already has).
    private func photo(_ hue: CGFloat) -> Data {
        UIGraphicsImageRenderer(size: CGSize(width: 64, height: 48)).image { context in
            UIColor(hue: hue, saturation: 0.7, brightness: 0.9, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: 0, width: 64, height: 48))
            UIColor(hue: CGFloat.random(in: 0...1), saturation: 1, brightness: 0.5, alpha: 1).setFill()
            context.fill(CGRect(x: CGFloat.random(in: 0...40), y: 10, width: 20, height: 20))
        }.jpegData(compressionQuality: 0.9)!
    }

    private func photoCount(_ token: String) -> Int {
        let (_, data) = (try? call("GET", "/media/timeline?limit=200", token: token)) ?? (0, Data())
        return ((json(data) as? [String: Any])?["items"] as? [Any])?.count ?? -1
    }

    private func albumTitles(_ token: String) -> [String] {
        let (_, data) = (try? call("GET", "/media/albums", token: token)) ?? (0, Data())
        return (json(data) as? [[String: Any]] ?? []).compactMap { $0["title"] as? String }
    }

    private func waitFor(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if condition() { return true }
            Thread.sleep(forTimeInterval: 1)
        }
        return false
    }

    func testAddToPhotos() throws {
        let email = try XCTUnwrap(env["KEEPBOX_TEST_EMAIL"], "Run through scripts/test-ui.sh")
        let password = try XCTUnwrap(env["KEEPBOX_TEST_PASSWORD"])
        let (status, login) = try call("POST", "/auth/login", json: ["email": email, "password": password])
        let token = try XCTUnwrap((json(login) as? [String: Any])?["token"] as? String, "login \(status)")
        let (_, spacesData) = try call("GET", "/spaces", token: token)
        let personal = try XCTUnwrap((json(spacesData) as? [[String: Any]])?.first { $0["kind"] as? String == "personal" }?["id"] as? String)

        // A folder with two photos, and one photo on its own for the Files app.
        let album = "Harbor \(Int.random(in: 1000...9999))"
        let (made, folderData) = try call("POST", "/files/folders", token: token, json: ["name": album, "spaceId": personal])
        XCTAssertEqual(made, 201)
        let folder = try XCTUnwrap((json(folderData) as? [String: Any])?["id"] as? String)
        for (i, hue) in [0.1, 0.6].enumerated() {
            let (put, _) = try call("PUT", "/files/content?spaceId=\(personal)&parentId=\(folder)&name=pier-\(i).jpg", token: token, body: photo(hue))
            XCTAssertEqual(put, 201)
        }
        let (put, _) = try call("PUT", "/files/content?spaceId=\(personal)&name=lighthouse.jpg", token: token, body: photo(0.3))
        XCTAssertEqual(put, 201)
        XCTAssertEqual(photoCount(token), 0)

        // ---- in Keepbox Files: the folder, as an album ----
        let app = try SignIn.run(env: env, test: self, ready: "My files")
        app.buttons["My files"].tap()
        let row = app.buttons[album]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.press(forDuration: 1.0)
        snap("menu", app)
        app.buttons["Add to Photos…"].tap()
        XCTAssertTrue(app.switches["Make an album for each folder"].waitForExistence(timeout: 10))
        snap("sheet", app)
        app.buttons["addToPhotos"].tap()
        let result = app.staticTexts["photosImportResult"]
        XCTAssertTrue(result.waitForExistence(timeout: 20), "No result shown")
        XCTAssertEqual(result.label, "2 items added")
        snap("added", app)
        XCTAssertEqual(photoCount(token), 2)
        XCTAssertTrue(albumTitles(token).contains(album), "No album for the folder")
        app.buttons["Done"].firstMatch.tap()

        // ---- in Apple's Files app ----
        let files = XCUIApplication(bundleIdentifier: "com.apple.DocumentsApp")
        files.launch()
        let browse = files.tabBars.buttons["Browse"]
        if browse.waitForExistence(timeout: 10) {
            browse.tap()
            browse.tap()
        }
        let back = files.buttons["BackButton"]
        while back.exists && back.isHittable { back.tap() }
        let location = files.staticTexts["Keepbox Files"].firstMatch
        XCTAssertTrue(location.waitForExistence(timeout: 20), "The Keepbox location isn't in Files")
        location.tap()
        // A fresh simulator asks once to turn the location on.
        let turnOn = files.buttons["Turn On"].firstMatch
        if turnOn.waitForExistence(timeout: 3) { turnOn.tap() }
        let account = files.staticTexts["Keepbox (dev)"].firstMatch
        if account.waitForExistence(timeout: 3) { account.tap() }
        let myFiles = files.staticTexts["My files"].firstMatch
        let found = myFiles.waitForExistence(timeout: 20)
        snap("files-account", files)
        XCTAssertTrue(found)
        myFiles.tap()
        let cell = files.cells["lighthouse, jpg"]
        XCTAssertTrue(cell.waitForExistence(timeout: 20), "My files didn't list")
        cell.press(forDuration: 1.2)
        snap("files-menu", files)
        let action = files.buttons["Add to Keepbox Photos"].firstMatch
        if !action.waitForExistence(timeout: 3) {
            // Providers' actions can sit in a submenu.
            for more in ["More", "Keepbox Files"] where files.buttons[more].firstMatch.exists {
                files.buttons[more].firstMatch.tap()
                break
            }
            snap("files-submenu", files)
        }
        XCTAssertTrue(action.waitForExistence(timeout: 5), "No Add to Keepbox Photos in the Files menu")
        action.tap()
        XCTAssertTrue(waitFor(timeout: 30) { self.photoCount(token) == 3 }, "The photo didn't reach Photos")
        snap("files-added", files)
    }

    /// Several items at once: select two photos, add them to Photos, then trash everything.
    func testSelectSeveral() throws {
        let email = try XCTUnwrap(env["KEEPBOX_TEST_EMAIL"], "Run through scripts/test-ui.sh")
        let password = try XCTUnwrap(env["KEEPBOX_TEST_PASSWORD"])
        let (status, login) = try call("POST", "/auth/login", json: ["email": email, "password": password])
        let token = try XCTUnwrap((json(login) as? [String: Any])?["token"] as? String, "login \(status)")
        let (_, spacesData) = try call("GET", "/spaces", token: token)
        let personal = try XCTUnwrap((json(spacesData) as? [[String: Any]])?.first { $0["kind"] as? String == "personal" }?["id"] as? String)
        let name = "Dock \(Int.random(in: 1000...9999))"
        let (_, folderData) = try call("POST", "/files/folders", token: token, json: ["name": name, "spaceId": personal])
        let folder = try XCTUnwrap((json(folderData) as? [String: Any])?["id"] as? String)
        for (i, hue) in [0.15, 0.45, 0.8].enumerated() {
            let (put, _) = try call("PUT", "/files/content?spaceId=\(personal)&parentId=\(folder)&name=boat-\(i).jpg", token: token, body: photo(hue))
            XCTAssertEqual(put, 201)
        }
        let before = photoCount(token)

        let app = try SignIn.run(env: env, test: self, ready: "My files")
        app.buttons["My files"].tap()
        let row = app.buttons[name]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        row.tap()
        let first = app.descendants(matching: .any)["boat-0.jpg"].firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 10))

        app.buttons["View options"].tap()
        app.buttons["Select"].tap()
        XCTAssertTrue(app.buttons["doneSelecting"].waitForExistence(timeout: 5))
        first.tap()
        app.descendants(matching: .any)["boat-2.jpg"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["2 Selected"].waitForExistence(timeout: 5), "Selection count not shown")
        snap("selected", app)

        app.buttons["selectionAddToPhotos"].tap()
        XCTAssertTrue(app.buttons["addToPhotos"].waitForExistence(timeout: 10))
        snap("selected-sheet", app)
        app.buttons["addToPhotos"].tap()
        let result = app.staticTexts["photosImportResult"]
        XCTAssertTrue(result.waitForExistence(timeout: 20))
        XCTAssertEqual(result.label, "2 items added")
        XCTAssertEqual(photoCount(token), before + 2)
        app.buttons["Done"].firstMatch.tap()

        // Out of selecting, a tap opens again; back in, Select All and trash.
        app.buttons["View options"].tap()
        app.buttons["Select"].tap()
        app.buttons["Select All"].tap()
        XCTAssertTrue(app.navigationBars["3 Selected"].waitForExistence(timeout: 5))
        app.buttons["Move to Trash"].tap()
        XCTAssertTrue(app.staticTexts["This folder is empty"].waitForExistence(timeout: 20), "Selected items weren't trashed")
        snap("trashed", app)
    }
}
