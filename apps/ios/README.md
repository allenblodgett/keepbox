# Keepbox for iOS

Two apps (CLOUD-57), iOS 26 and later:

- **Keepbox Files** (`KeepboxFiles/`): browse, preview, share, upload and manage files.
- **Keepbox Photos** (`KeepboxPhotos/`, CLOUD-60): camera roll backup and browsing. It's a standalone app, like Photos on the web: uploads go straight into a Photos library, never through Files.

Both use **KeepboxCore** (`Packages/KeepboxCore`). It handles finding a server, signing in through the browser, the Keychain, accounts, the API client, and downloads and resumable uploads.

The bundle IDs start with `com.allenjblodgett.keepbox` (since the rename from Nuvola, ADR-0047). They are permanent once an app is on the App Store.

## Building

The Xcode project is generated from `project.yml` with [XcodeGen](https://github.com/yonaskolb/XcodeGen) and isn't committed:

```sh
cd apps/ios
xcodegen generate
open Keepbox.xcodeproj
```

To run on a device, set your team (`DEVELOPMENT_TEAM`) in `project.yml`.

## Testing (locally, against the dev server)

Start the server (`pnpm dev` at the repository root), then:

```sh
scripts/test-core.sh   # KeepboxCore: unit tests plus a real sign-in, uploads and downloads (swift test, macOS)
scripts/test-ui.sh     # Keepbox Files on the simulator: browser sign-in, folders, sign-out
SCREENSHOT_DIR=/tmp/shots scripts/test-ui.sh   # …and keep screenshots
```

Each script creates a throwaway user and deletes it afterwards.

## Signing in

Apps never see a password (ADR-0033, ADR-0040):

1. The app finds the server (`/.well-known/cloud-configuration`).
2. It starts an app sign-in with a return address on its own URL scheme.
3. It opens the server's own sign-in page in the system browser sheet (`ASWebAuthenticationSession`), so password, two-step, single sign-on and directory accounts all work, and an existing Safari sign-in is reused.
4. After the person allows the app, the page sends the browser back to the app, which closes the sheet.
5. The app collects its token, once, with its private poll token.

The token is stored in the Keychain, readable after first unlock and never synced. Accounts are kept apart by the server's `instanceId`.

## Keepbox in Apple's Files app

The `KeepboxFilesProvider` extension (CLOUD-61) adds each signed-in account to the Files app, with on-demand downloads. New items, edits, renames and moves sync back to the server, and deletes go to Keepbox's trash.

Its menu for folders, photos and videos has **Add to Keepbox Photos**, which adds them to your own Photos library, each folder becoming an album. The app's long-press menu has **Add to Photos…**, which can also choose a team space's library. Nothing is copied, as on the web (CLOUD-26).

The app and the extension share the account list (app group `group.com.allenjblodgett.keepbox`) and the tokens (Keychain, same group).

Builds from before this sharing kept tokens where newer simulator builds can't read them, so sign in once more after updating from such a build.

## Keepbox Photos

- **Browsing:**
  - Library: a timeline by month, with server-made thumbnails cached by content hash.
  - Viewer: swipe, zoom, play videos, favorite, info, send a copy, and delete (to the library's trash).
  - Also: albums, favorites, and search.
- **Backup:**
  - What's uploaded: the camera roll's originals, oldest first, into your personal library, as resumable uploads.
  - No duplicates: a local record per account skips what's done, and the server also skips exact duplicates.
  - Rules: Wi-Fi only unless cellular is allowed, pauses in Low Power Mode, and continues in the background (`BGProcessingTask`).
- **Sign-in:** Keepbox Files and Keepbox Photos share one sign-in (the same app group and Keychain group). Signing out of either signs out both.

To test it, run `SCHEME=KeepboxPhotos scripts/test-ui.sh`. It seeds the simulator's camera roll once, grants photo access, and runs a backup to "Up to date".
