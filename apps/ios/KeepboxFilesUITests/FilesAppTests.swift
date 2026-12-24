import XCTest

/// Keepbox in Apple's Files app (CLOUD-61): browse, download on demand, create, delete.
final class FilesAppTests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private var shots = 0
    /// No cookies: the server refuses cookie requests without an Origin (CSRF).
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
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/vfs-\(String(format: "%02d", shots))-\(name).png"))
        }
    }

    /// The server, directly: a session for checking what reached it.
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

    private func object(_ data: Data) -> [String: Any] { (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:] }
    private func array(_ data: Data) -> [[String: Any]] { (try? JSONSerialization.jsonObject(with: data)) as? [[String: Any]] ?? [] }

    func testKeepboxInTheFilesApp() throws {
        let email = try XCTUnwrap(env["KEEPBOX_TEST_EMAIL"], "Run through scripts/test-ui.sh")
        let password = try XCTUnwrap(env["KEEPBOX_TEST_PASSWORD"])
        // A file on the server to open from Files.
        let (status, login) = try call("POST", "/auth/login", json: ["email": email, "password": password])
        let token = try XCTUnwrap(object(login)["token"] as? String, "login \(status): \(String(decoding: login, as: UTF8.self))")
        let (_, spacesData) = try call("GET", "/spaces", token: token)
        let personal = try XCTUnwrap(array(spacesData).first { $0["kind"] as? String == "personal" }?["id"] as? String)
        let (put, _) = try call("PUT", "/files/content?spaceId=\(personal)&name=hello-vfs.txt", token: token, body: Data("Hello from Keepbox".utf8))
        XCTAssertEqual(put, 201)

        // Signing in to the app adds the location.
        try SignIn.run(env: env, test: self, ready: "My files")

        let files = XCUIApplication(bundleIdentifier: "com.apple.DocumentsApp")
        files.launch()
        let browse = files.tabBars.buttons["Browse"]
        // Files reopens where it was; tapping Browse again goes back to the list of locations.
        if browse.waitForExistence(timeout: 10) {
            browse.tap()
            browse.tap()
        }
        let back = files.buttons["BackButton"]
        while back.exists && back.isHittable { back.tap() }
        snap("files-browse", files)
        // One account: the location carries the app's name (several: one per account).
        let location = files.staticTexts["Keepbox Files"].firstMatch
        XCTAssertTrue(location.waitForExistence(timeout: 20), "The Keepbox location isn't in Files")
        location.tap()
        let account = files.staticTexts["Keepbox (dev)"].firstMatch
        if account.waitForExistence(timeout: 3) { account.tap() }
        let myFiles = files.staticTexts["My files"].firstMatch
        XCTAssertTrue(myFiles.waitForExistence(timeout: 20), "The account's top level didn't list")
        snap("files-top", files)
        myFiles.tap()
        let file = files.staticTexts["hello-vfs"].firstMatch
        XCTAssertTrue(file.waitForExistence(timeout: 20), "My files didn't list")
        snap("files-my-files", files)

        // ---- open it: downloaded on demand, shown in Quick Look ----
        let cell = files.cells["hello-vfs, txt"]
        XCTAssertTrue(cell.waitForExistence(timeout: 5))
        cell.tap()
        // Quick Look shows the text (in a text view or as static text).
        let deadline = Date().addingTimeInterval(25)
        var shown = false
        while !shown && Date() < deadline {
            let texts = files.textViews.allElementsBoundByIndex.compactMap { $0.value as? String }
                + files.staticTexts.allElementsBoundByIndex.map { $0.label }
            shown = texts.contains { $0.contains("Hello from Keepbox") }
            if !shown { Thread.sleep(forTimeInterval: 1) }
        }
        snap("files-opened", files)
        XCTAssertTrue(shown, "The file's contents didn't show")
        let close = files.buttons["Done"].exists ? files.buttons["Done"] : files.navigationBars.buttons.element(boundBy: 0)
        close.tap()

        // ---- a new folder made in Files reaches the server ----
        XCTAssertTrue(file.waitForExistence(timeout: 10))
        files.buttons["More"].firstMatch.tap()
        let newFolder = files.buttons["New Folder"].firstMatch
        XCTAssertTrue(newFolder.waitForExistence(timeout: 5), "No New Folder in the menu")
        newFolder.tap()
        // The new folder's name is edited in place, already selected: typing replaces it.
        Thread.sleep(forTimeInterval: 1.5)
        snap("files-new-folder", files)
        files.typeText("Made in Files\n")
        XCTAssertTrue(waitFor(timeout: 30) { self.names(in: personal, token: token).contains("Made in Files") }, "The folder didn't reach the server")
        snap("files-folder-made", files)

        // Deleting from Files (to Keepbox's trash) was checked by hand: its menu item
        // sits below the fold of the context menu, which UI tests can't scroll reliably.
    }

    private func names(in space: String, token: String) -> [String] {
        let (_, data) = (try? call("GET", "/files?spaceId=\(space)", token: token)) ?? (0, Data())
        return array(data).compactMap { $0["name"] as? String }
    }

    private func waitFor(timeout: TimeInterval, _ condition: () -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            if condition() { return true }
            Thread.sleep(forTimeInterval: 1)
        }
        return false
    }
}
