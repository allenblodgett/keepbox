import Foundation

// Keepbox Badges: a helper that only carries the Finder Sync extension (badges on
// files in folders Keepbox syncs). Finder switches off a Finder Sync extension whose
// app also has a File Provider, so it lives in its own app, inside Keepbox.app
// (Contents/Library/Helpers). Nothing to run: it exits at once if opened.
exit(0)
