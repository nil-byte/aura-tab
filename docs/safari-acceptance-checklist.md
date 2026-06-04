# Safari Acceptance Checklist

## Local Run

- Safari host app builds in Xcode from `safari/AuraTabSafari/Aura Tab/Aura Tab.xcodeproj`.
- Extension can be enabled in macOS Safari.
- Clicking the Safari toolbar action opens Aura Tab in a dedicated tab.

## Core Experience

- Backgrounds load from remote sources and local files.
- Auto-refresh still rotates backgrounds without crashing idle/background contexts.
- Quick Links, Dock, Launchpad, drag-and-drop, and link editing work.
- Search executes through the configured engine URL flow.

## Safari-first Replacements

- Bookmark import works from an exported HTML bookmark file.
- Favicon loading works without relying on Chrome `/_favicon/`.
- Settings persist through extension storage.

## Secondary Flows

- Photos window opens, browses, favorites, and applies wallpapers.
- Backup/export and restore complete without fatal errors.
- Localization still switches correctly across supported languages.
