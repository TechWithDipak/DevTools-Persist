# DevTools Persist

DevTools Persist is a powerful Chrome extension that allows you to persist DOM, CSS, and JS changes made through Chrome DevTools across page reloads. It ensures a zero-flicker experience when restoring changes and makes it incredibly easy to iteratively test frontend tweaks.

## Features

- **DOM & CSS Persistence:** Automatically tracks and saves all node insertions, removals, text edits, and attribute/style changes made to the live page.
- **Zero-Flicker Reloads:** Employs an instant anti-flash engine at `document_start` to ensure your modified page renders immediately without flashing the original content.
- **Custom JS Overrides:** Inject custom JavaScript to execute on every page reload to test programmatic logic alongside UI changes.
- **Export & Import:** Export all your recorded page modifications into a JSON file, and import them easily to share tweaks with colleagues or across devices.
- **Per-Site Scoping:** Tracks changes and storage limits on a per-URL basis.
- **Keyboard Shortcut:** Easily toggle tracking on/off with `Cmd/Ctrl + Shift + D`.

## Installation

1. Clone or download this repository.
2. Open Chrome and navigate to `chrome://extensions/`.
3. Enable **Developer mode** in the top right corner.
4. Click on **Load unpacked** and select the folder containing this extension's code.

## Usage

1. **Activate:** Navigate to any webpage and press `Cmd/Ctrl + Shift + D`, or click the extension icon and toggle **Track Changes** to 'Active'.
2. **Edit:** Open Chrome DevTools (`Cmd/Ctrl + Option + I` or `F12`) and start editing the page (modifying CSS, changing text, deleting nodes, adding attributes).
3. **Save:** Your changes are automatically monitored. Click **Save Snapshot** in the extension popup to ensure everything is stored safely.
4. **Reload:** Refresh the page. DevTools Persist will instantly apply all your saved changes without any noticeable flicker.

## Architecture

- **Manifest V3:** Built using the latest Chrome Extension manifest standards.
- **`contentScript.js`:** The core engine injected at `document_start`. Handles both real-time mutation observation and the high-performance replay mechanism.
- **`background.js`:** Service worker that orchestrates tab states and keyboard shortcuts.
- **`popup.js` / `popup.html`:** The intuitive user interface for managing your modifications, monitoring storage space, and importing/exporting data.

## Notes

- Internal browser pages (like `chrome://` or `edge://`) are restricted by design and cannot be modified by extensions.
- Storage stats in the popup reflect the exact byte size of your tracked modifications for the active tab.

## License

MIT License
