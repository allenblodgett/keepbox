import XCTest

/// Fixing faces grouped with the wrong person (CLOUD-44). scripts/test-ui.sh
/// gives the second test user a made-up, unnamed person in six photos.
final class PeopleUITests: XCTestCase {
    private let env = ProcessInfo.processInfo.environment
    private var shots = 0
    private lazy var api = URL(string: "http://\(env["KEEPBOX_TEST_SERVER"] ?? "localhost:3000")/api/v1")!

    private func snap(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let dir = env["SCREENSHOT_DIR"] {
            shots += 1
            try? shot.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/people-\(String(format: "%02d", shots))-\(name).png"))
        }
    }

    private func get(_ path: String, token: String? = nil, json body: [String: String]? = nil) -> Any? {
        var request = URLRequest(url: URL(string: api.absoluteString + path)!)
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try? JSONSerialization.data(withJSONObject: body)
        }
        let done = expectation(description: path)
        nonisolated(unsafe) var result: Any?
        URLSession(configuration: .ephemeral).dataTask(with: request) { data, _, _ in
            result = data.flatMap { try? JSONSerialization.jsonObject(with: $0) }
            done.fulfill()
        }.resume()
        wait(for: [done], timeout: 20)
        return result
    }

    /// Photos per person, by name ("" for unnamed).
    private func people(_ token: String, _ space: String) -> [String: Int] {
        let list = get("/media/people?spaceId=\(space)", token: token) as? [[String: Any]] ?? []
        return Dictionary(list.map { (($0["name"] as? String) ?? "", $0["photoCount"] as? Int ?? 0) }, uniquingKeysWith: +)
    }

    func testFixFaces() throws {
        let email = try XCTUnwrap(env["KEEPBOX_TEST_EMAIL2"], "Run through scripts/test-ui.sh")
        let password = try XCTUnwrap(env["KEEPBOX_TEST_PASSWORD"])
        let login = get("/auth/login", json: ["email": email, "password": password]) as? [String: Any]
        let token = try XCTUnwrap(login?["token"] as? String)
        let spaces = get("/spaces", token: token) as? [[String: Any]] ?? []
        let space = try XCTUnwrap(spaces.first { $0["kind"] as? String == "personal" }?["id"] as? String)
        XCTAssertEqual(people(token, space), ["": 6], "The made-up person wasn't seeded")

        let app = try SignIn.run(env: env, test: self, ready: "Library", as: email)
        app.tabBars.buttons["People"].tap()
        let person = app.buttons.matching(NSPredicate(format: "label CONTAINS '6 photos'")).firstMatch
        XCTAssertTrue(person.waitForExistence(timeout: 20), "No person in People")
        person.tap()

        // ---- several photos: they're someone else ----
        let tiles = app.descendants(matching: .any).matching(identifier: "asset")
        XCTAssertTrue(tiles.firstMatch.waitForExistence(timeout: 20))
        app.buttons["Select"].tap()
        tiles.element(boundBy: 0).tap()
        tiles.element(boundBy: 1).tap()
        XCTAssertTrue(app.navigationBars["2 Selected"].waitForExistence(timeout: 5))
        snap("selected")
        app.buttons["whoIsThis"].tap()
        let name = app.textFields["whoName"]
        XCTAssertTrue(name.waitForExistence(timeout: 10))
        Thread.sleep(forTimeInterval: 2) // the faces load
        snap("who-is-this")
        name.tap()
        name.typeText("Riley Test")
        app.buttons["whoSave"].tap()
        XCTAssertTrue(name.waitForNonExistence(timeout: 20), "The sheet didn't close")
        XCTAssertEqual(people(token, space), ["": 4, "Riley Test": 2])
        XCTAssertTrue(app.navigationBars["Unnamed person"].waitForExistence(timeout: 10))
        XCTAssertTrue(waitForCount(tiles, 4), "The person's page didn't drop the moved photos")
        snap("moved")

        // ---- one face, from the photo's Info: not Riley ----
        app.navigationBars.buttons.element(boundBy: 0).tap()
        let riley = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Riley Test'")).firstMatch
        XCTAssertTrue(riley.waitForExistence(timeout: 20))
        riley.tap()
        XCTAssertTrue(tiles.firstMatch.waitForExistence(timeout: 20))
        tiles.firstMatch.tap()
        app.buttons["Info"].tap()
        let face = app.buttons["face-Riley Test"]
        XCTAssertTrue(face.waitForExistence(timeout: 10), "No face in Info")

        // The name goes to that person's page under People, closing the viewer.
        face.tap()
        let show = app.buttons["Show Riley Test’s Photos"]
        XCTAssertTrue(show.waitForExistence(timeout: 5))
        snap("face-menu")
        show.tap()
        XCTAssertTrue(app.buttons["Info"].waitForNonExistence(timeout: 10), "The viewer stayed open")
        XCTAssertTrue(app.navigationBars["Riley Test"].waitForExistence(timeout: 15), "Riley's page didn't open")
        XCTAssertTrue(app.tabBars.buttons["People"].isSelected || app.buttons["People"].isSelected, "Not under People")
        Thread.sleep(forTimeInterval: 2) // the photos load
        snap("riley-from-info")

        // And "Not Riley" takes this face out.
        tiles.firstMatch.tap()
        app.buttons["Info"].tap()
        XCTAssertTrue(face.waitForExistence(timeout: 10))
        face.tap()
        let not = app.buttons["Not Riley Test"]
        XCTAssertTrue(not.waitForExistence(timeout: 5))
        not.tap()
        XCTAssertTrue(face.waitForNonExistence(timeout: 20))
        XCTAssertEqual(people(token, space)["Riley Test"], 1)
        snap("not-riley")
    }

    private func waitForCount(_ query: XCUIElementQuery, _ count: Int) -> Bool {
        let end = Date().addingTimeInterval(15)
        while Date() < end {
            if query.count == count { return true }
            Thread.sleep(forTimeInterval: 0.5)
        }
        return false
    }
}
