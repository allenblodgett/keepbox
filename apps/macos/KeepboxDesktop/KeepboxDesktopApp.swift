import AppKit
import KeepboxCore
import SwiftUI

/// Keepbox for Mac (ADR-0042): lives in the menu bar; its window manages
/// accounts and what syncs where.
@main
struct KeepboxDesktopApp: App {
    @State private var model = DesktopModel()

    var body: some Scene {
        MenuBarExtra {
            MenuPopover()
                .environment(model)
                .environment(model.accounts)
        } label: {
            Image(model.overall.icon)
                .accessibilityLabel("Keepbox: \(model.overall.text)")
        }
        .menuBarExtraStyle(.window)

        Window("Keepbox", id: MainWindow.id) {
            MainWindow()
                .environment(model)
                .environment(model.accounts)
        }
        .defaultSize(width: 860, height: 580)
        .windowResizability(.contentMinSize)
        // First run (nobody signed in): open the window to sign in. Otherwise just the menu bar.
        .defaultLaunchBehavior(model.accounts.accounts.isEmpty ? .presented : .suppressed)
    }
}

/// A menu bar app shows in the Dock and the app switcher only while its window is open.
enum Dock {
    @MainActor static func show(_ visible: Bool) {
        NSApp.setActivationPolicy(visible ? .regular : .accessory)
        if visible { NSApp.activate() }
    }
}
