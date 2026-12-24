import XCTest

/// Signing in through the browser sheet, shared by both apps' UI tests.
enum SignIn {
    /// Adds the dev server and signs in; `ready` is something on the first screen after.
    @discardableResult
    /// `as` picks the second test user (KEEPBOX_TEST_EMAIL2) or another.
    static func run(env: [String: String], test: XCTestCase, ready: String, as user: String? = nil, arguments: [String] = [], snap: (String) -> Void = { _ in }) throws -> XCUIApplication {
        let email = try XCTUnwrap(user ?? env["KEEPBOX_TEST_EMAIL"], "Run through scripts/test-ui.sh")
        let password = try XCTUnwrap(env["KEEPBOX_TEST_PASSWORD"])
        let app = XCUIApplication()
        app.launchArguments = ["-resetForUITests"] + arguments
        app.launch()

        // ---- the server ----
        let address = app.textFields["serverAddress"]
        XCTAssertTrue(address.waitForExistence(timeout: 10))
        snap("welcome")
        address.tap()
        // The keyboard's one-time "slide to type" introduction.
        let intro = app.otherElements["UIContinuousPathIntroductionView"].buttons["Continue"]
        if intro.waitForExistence(timeout: 2) { intro.tap() }
        address.typeText(env["KEEPBOX_TEST_SERVER"] ?? "localhost:3000")
        app.buttons["findServer"].tap()
        let signIn = app.buttons["signIn"]
        XCTAssertTrue(signIn.waitForExistence(timeout: 15))
        snap("server-found")
        signIn.tap()

        // ---- the browser sheet: allow it, sign in, approve the app ----
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let proceed = springboard.buttons["Continue"]
        if proceed.waitForExistence(timeout: 10) { proceed.tap() }
        // The sheet is Safari's (out of process); fall back to the app's own tree.
        let safari = XCUIApplication(bundleIdentifier: "com.apple.SafariViewService")
        func field(_ type: XCUIElement.ElementType, _ label: String) -> XCUIElement {
            let inSafari = safari.descendants(matching: type)[label].firstMatch
            return inSafari.exists ? inSafari : app.descendants(matching: type)[label].firstMatch
        }
        // Safari may still be signed in to Keepbox (the sheet shares its session):
        // then the approval page comes straight away.
        let deadline = Date().addingTimeInterval(25)
        while Date() < deadline && !field(.textField, "Email or username").exists && !field(.button, "Allow").exists {
            Thread.sleep(forTimeInterval: 0.5)
        }
        if !field(.button, "Allow").exists {
            let email1 = field(.textField, "Email or username")
            XCTAssertTrue(email1.waitForExistence(timeout: 2), "Keepbox's sign-in page didn't appear")
            snap("browser-sign-in")
            // Keystrokes can be lost while the page takes focus: check, and retype if needed.
            for _ in 0..<3 {
                email1.focus()
                if let typed = email1.value as? String, !typed.isEmpty, typed != "Email or username" {
                    email1.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: typed.count + 2))
                }
                Thread.sleep(forTimeInterval: 0.3)
                email1.typeText(email)
                if (email1.value as? String) == email { break }
            }
            // The keyboard covers the password field on smaller screens: close it first.
            for done in [safari.buttons["Done"], safari.toolbars.buttons["Done"], app.buttons["Done"]] where done.exists {
                done.tap()
                break
        }
        let passwordField = field(.secureTextField, "Password")
        // Bring it above the keyboard if needed.
        let page = safari.webViews.firstMatch.exists ? safari.webViews.firstMatch : app.webViews.firstMatch
        for _ in 0..<3 where !passwordField.isHittable || passwordField.frame.maxY > safari.frame.height * 0.45 {
            page.swipeUp()
        }
        passwordField.focus()
        // Return submits (the keyboard's bar covers the Sign in button).
        passwordField.typeText(password + "\n")
        }
        let allow = field(.button, "Allow")
        let until = Date().addingTimeInterval(20)
        while !field(.button, "Allow").exists && Date() < until { Thread.sleep(forTimeInterval: 0.5) }
        let allowButton = field(.button, "Allow")
        XCTAssertTrue(allowButton.exists, "The approval page didn't appear")
        _ = allow
        snap("approve-app")
        allowButton.tap()

        XCTAssertTrue(app.buttons[ready].waitForExistence(timeout: 20) || app.staticTexts[ready].waitForExistence(timeout: 5), "Not signed in after approving")
        return app
    }

}

extension XCUIElement {
    /// Web fields sometimes need a second tap before the keyboard is theirs.
    func focus() {
        for _ in 0..<5 {
            tap()
            if (value(forKey: "hasKeyboardFocus") as? Bool) == true { return }
            Thread.sleep(forTimeInterval: 0.5)
        }
    }

    func clearAndType(_ text: String) {
        tap()
        if let value = value as? String, !value.isEmpty {
            typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
        }
        typeText(text)
    }
}
