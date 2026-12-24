# ADR-0044: Android apps: Keepbox Files and Keepbox Photos, like the iPhone's

- **Status:** Accepted (in progress)
- **Date:** 2026-11-21

## Context

With iOS (ADR-0040) and the Mac (ADR-0042) done, and Windows paused (ADR-0043), Allen wants Android. He chose:

- **Two apps like the iPhone's**, Files first, then Photos.
- **Kotlin + Jetpack Compose.**
- **Google Play internal testing**, the TestFlight equivalent.

The Mac has Android Studio, the SDK and emulators, so everything is built and tested here.

## Decision

- **Project:** `apps/android`, Gradle (Kotlin DSL, version catalog). Gradle 9.9, Android Gradle Plugin 9.5, Kotlin 2.4, Compose BOM 2026.11. Android 10 (API 29) and later.
- **Modules:**
  - **`core`** (Android library), the counterpart of KeepboxCore:
    - server discovery and browser sign-in (ADR-0033): a Custom Tab opens the server's page, which sends the browser back to the app's own scheme; the app polls for the token;
    - accounts, with tokens encrypted by an Android Keystore key and never in plain files or backups;
    - the API client (OkHttp + kotlinx.serialization), uploads (resumable above 8 MiB), and the sync feed (ADR-0042);
    - unit tests on the JVM, plus server tests against the dev server with a throwaway user, as for the other clients.
  - **`files`**, the Keepbox Files app (`com.allenjblodgett.keepbox.files`):
    - Compose with Material 3: spaces, folders, Shared with me, search, open and share, upload, new folder, rename, move, trash;
    - several accounts;
    - **a Documents Provider**, so Keepbox appears in the system file picker and other apps can open and save Keepbox files. This is the Android equivalent of the iPhone's Files-app location.
  - **`photos`** (next), the Keepbox Photos app: timeline, viewer, video streaming with Cast, and camera backup with WorkManager.
- **One sign-in for both apps, as on the iPhone:** both apps are signed with the same key. Sharing goes through `AccountManager` with a custom account type, decided when Photos starts.
- **Look:** Material 3 with dynamic color and Keepbox teal as the fallback seed. Same wording and features as the iPhone apps, with Android's own navigation patterns.
- **Distribution:** an upload key, an Android App Bundle, and Play internal testing. That needs a Google Play developer account, set up when there's something to install.

## Consequences

- The Kotlin core mirrors the Swift and C# cores, so behaviour, wording and tests stay aligned across clients.
- The Documents Provider gives Android apps the same reach into Keepbox as the iPhone's Files app.
