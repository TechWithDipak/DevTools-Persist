# Lessons Learned & Root Cause Analysis

**Document Version:** 1.0  
**Start Date:** 2026-10-24  
**Project:** DevTools Persist Extension  

---

## 1. Bug Index & Root Cause Analyses

### Bug #1: MutationObserver Timeout Hang in `waitForElement`
- **Symptom:** When a selector for a previously saved change no longer exists on the page (or page stops mutating before the element appears), the replay process hangs indefinitely. The anti-flash style keeps the page hidden until a crude 3-second fallback timer abruptly forces the page visible.
- **Root Cause:** In `waitForElement`, the timeout check `Date.now() - start > timeout` was placed *only* inside the `MutationObserver` callback. If no DOM mutations occur after page load, the observer never triggers, so the condition is never evaluated and `resolve(null)` is never called.
- **Fix:** Add an explicit `setTimeout` that disconnects the observer and resolves `null` when `timeout` milliseconds elapse, accompanied by a `clearTimeout` when an element is found.
- **Prevention Rule:** Never rely on event or observer callbacks to trigger a timeout condition; always use a dedicated timer (`setTimeout`) alongside the event/observer.

### Bug #2: Replay Self-Mutation & Infinite Recording Loop
- **Symptom:** Replaying saved changes on page load triggers the extension's own `MutationObserver`, recording identical duplicate changes and generating unnecessary storage writes.
- **Root Cause:** `isOwnMutation` only checked for the `data-devtools-persist` attribute and anti-flash element ID. It did not guard regular DOM modifications (text, attributes, styles, inserted nodes) made by the replay engine itself. Furthermore, `loadSettings()` could start tracking while replay was actively in progress.
- **Fix:** Introduce an explicit `isReplaying` boolean flag. In `onMutations`, immediately bail out if `isReplaying` is true. Ensure tracking is only initiated after replay finishes.
- **Prevention Rule:** Any system that both modifies the DOM and observes DOM mutations must have an explicit suppression flag (`isReplaying`) active during replay/restoration.

### Bug #3: Destructive Node Removal Deleting Wrong Elements
- **Symptom:** Deleting an element in DevTools without an ID causes the first element with that tag name (often the first `<div>` on the page) to be removed when the page reloads.
- **Root Cause:** When a node is removed, `node.parentNode` is null by the time `MutationRecord.removedNodes` is inspected. `generateSelector(node)` cannot walk up the DOM tree and returns just `'div'`, leading to `document.querySelector('div').remove()` on reload.
- **Fix:** Capture the parent selector from `mutation.target` and store structural fingerprints (tag name, class list, attributes, and sibling context) so that only the matching child of that specific parent is removed, or skip removal if the node cannot be uniquely identified.
- **Prevention Rule:** Never evaluate relative selectors on detached nodes; always anchor to the mutation target (parent) and its children context.

### Bug #4: Storage Write Drops on Rapid Page Refresh
- **Symptom:** Edits made in DevTools immediately before pressing Cmd+R / F5 are lost.
- **Root Cause:** Storage writes are debounced with a 300ms `setTimeout`. Refreshing or navigating before 300ms cancels or aborts the pending timer before `chrome.storage.local.set` is called.
- **Fix:** Listen to `beforeunload` and `visibilitychange` events to immediately flush any pending mutations to storage synchronously or via immediate async trigger.
- **Prevention Rule:** Any debounced write pattern in browser extensions must include immediate unload flush handlers.

### Bug #5: URL Storage Key Mismatch (Hash & Trailing Slash Differences)
- **Symptom:** Changes saved on a page with a URL hash (e.g. `#section`) show 0 bytes and no stats in the popup, or fail to replay when navigating via direct URL.
- **Root Cause:** `contentScript.js` stripped the hash when forming `PAGE_URL`, whereas `popup.js` formed storage keys using `tab.url` which included the hash fragment.
- **Fix:** Implement a shared `normalizeUrl` routine that strips hash fragments, normalizes trailing slashes, and produces consistent storage keys across all scripts.
- **Prevention Rule:** Standardize key generation through a single normalization function across all extension entry points.

### Bug #6: URL Normalization on `file:` Opaque Origins
- **Symptom:** Opening a local file in Chrome (`file:///path/index.html`) produced `null/path/index.html` as the normalized URL.
- **Root Cause:** The WHATWG URL specification defines `new URL('file:...').origin` as `"null"`. Concatenating `u.origin + pathname` resulted in `"null/..."`.
- **Fix:** Added `if (u.protocol === 'file:') return u.href;` after stripping the hash fragment.
- **Prevention Rule:** Always verify behavior of standard APIs with non-HTTP protocols (`file:`, `blob:`, `data:`).

### Bug #7: Text Node Keystroke History Accumulation & Parallel Race
- **Symptom:** Editing text inside an element in DevTools generated dozens of change records (one per keystroke). On reload, replaying them in parallel caused race conditions where earlier keystrokes could overwrite later ones.
- **Root Cause:** Key in deduplication included `mutation.oldValue`. Every keystroke had a different `oldValue`, making each keystroke a distinct record.
- **Fix:** Key text node changes by `selector + textNodeIndex`. Every continuous keystroke on the same text node replaces the previous draft in $O(1)$ time, saving only the final result.
- **Prevention Rule:** State mutations representing incremental user input should key on the identity of the target rather than the delta state.

### Bug #8: Multiple MutationObservers on Document Startup
- **Symptom:** High CPU usage and main-thread contention at `document_start` when dozens of saved changes each spawned their own `MutationObserver`.
- **Root Cause:** `waitForElement` was instantiating an independent `MutationObserver` for every element being resolved.
- **Fix:** Unified into a single shared `elementWaitObserver` that checks a `Set` of pending waiters on each mutation batch, automatically disconnecting when all waiters are resolved.
- **Prevention Rule:** Coalesce observers observing the same root node into a single observer queue.

### Bug #9: Stylesheet / JavaScript Overrides Reverting Layout Edits (e.g., Width 79% vs 100%)
- **Symptom:** User changes element width from 79% to 100% and clicks Save Snapshot, but on reload the website reverts back to 79%.
- **Root Causes:**
  1. Leaf elements without an ID produced deeply nested, fragile `:nth-of-type` selectors because `generateSelector` had a variable reference bug (`element.id` instead of `el.id`), skipping ancestor ID boundaries.
  2. Single-stage replay at `document_start` applied inline styles before the website's own JavaScript (e.g. layout calculators, jQuery, React hydration) ran, which subsequently overwrote `style.width` back to `79%`.
  3. Stylesheet rules with `!important` take precedence over JavaScript `style.cssText` assignments without `!important`.
- **Fix:**
  1. Corrected ancestor ID resolution and added stable class selectors.
  2. Injected a global `<style id="__devtools_persist_overrides__">` containing `!important` for all saved inline styles, which wins against both website stylesheets and inline JavaScript mutations.
  3. Added multi-stage lifecycle re-enforcement at `DOMContentLoaded`, `window.load`, and post-hydration to detect and re-assert styles if overwritten.
  4. Enabled automatic tracking by default so DevTools edits made prior to opening the popup are never missed.
- **Prevention Rule:** Never rely solely on inline DOM property assignments when persisting user styles against dynamic website scripts; always pair with a high-specificity `!important` stylesheet injection.

### Bug #10: Recording Enabled by Default & Observation Logic Bypass
- **Symptom:** Extension began tracking and capturing changes immediately upon page load without user consent or interaction. Turning off tracking in the popup could still allow pending flushes or scan logic to capture styles.
- **Root Cause:** `loadSettings()` fell back to `autoTrack !== false`, which evaluated to `true` on initial install and on any page where `pageSetting` was not yet stored. Additionally, `onMutations`, `recordChange`, and `scanActiveInlineStyles` did not check `isActive`, allowing changes to enter `changes` and persist to storage even when tracking was inactive.
- **Fix:** Changed `shouldTrack` to `Boolean(pageSetting && pageSetting.autoTrack === true)`. Added explicit `if (!isActive) return;` guards in `onMutations`, `recordChange`, and `scanActiveInlineStyles`. Disconnected observers when inactive while preserving the fast-path replay of existing saved records.
- **Prevention Rule:** System defaults for active monitoring/recording must be opt-in (`default: false`), and state must be strictly enforced at every ingestion boundary in addition to the presentation layer.

### Bug #11: Selector Collisions on Multi-Box Structures & Loss of Isolated CSS Width Edits
- **Symptom:** Changing one box's width (e.g. from 79% to 100%) on a website with multiple boxes either applied the width to all boxes, applied it to the first box instead of the inspected box, or failed to persist on reload.
- **Root Cause:**
  1. **Selector Collision:** When sibling boxes are placed in separate wrapper elements (e.g., `<div class="col"><div class="box"></div></div>`), each wrapper only had one child of tag `div`, so `sameTag.length === 1`. `:nth-of-type` was omitted, producing `... > div.box`. This collided across all boxes on the page, causing `document.querySelector` to select the first box, and the global override stylesheet to force `width: 100%` across all boxes.
  2. **Property Blindness:** Changes were recorded only as raw `cssText`. The specific edited CSS property (`width`) and its target value (`100%`) were not isolated or preserved.
  3. **Storage Flush Loss:** Edits made right before page refresh were lost if the 300ms debounce timer had not fired and `MutationObserver` records remained in the un-delivered microtask queue.
- **Fix:**
  1. Updated `generateSelector` to index tag segments at every hierarchy level and verified candidate selectors against the DOM (`querySelectorAll(candidate).length === 1 && querySelector(candidate) === element`).
  2. Implemented `diffStyles` to parse and isolate changed CSS properties (`property: 'width'`, `value: '100%'`).
  3. Set `change.property` and `change.value` with `!important` priority during single change replay and multi-stage lifecycle re-enforcement.
  4. Enhanced `flushImmediately` to synchronously drain `observer.takeRecords()` and attached listeners to both `beforeunload` and `pagehide`.
- **Prevention Rule:** Never generate relative selectors on structured components without verifying uniqueness against `querySelectorAll`; always isolate discrete style property deltas alongside full stylesheet strings.

---

## 2. General Engineering Takeaways
1. **Idempotent Restoration:** Every replay operation should be safe to run multiple times without duplicating or corrupting state.
2. **Safe HTML Evaluation:** Use `<template>` rather than `div.innerHTML` to parse dynamic HTML fragments without dropping context-specific elements like `<tr>`, `<td>`, or `<svg>`.
3. **Fail-Safe Selectors:** Any query against user or DOM-derived selector strings must be guarded with `try...catch` against `DOMException`.
4. **CSS Specificity Overwrites:** Persistent styling overrides must declare `!important` to prevent framework scripts or responsive layout handlers from resetting user values.
5. **Selector Uniqueness Invariant:** A selector is only valid if `querySelectorAll(sel).length === 1 && querySelector(sel) === element`.
