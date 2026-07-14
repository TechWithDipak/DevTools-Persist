/**
 * contentScript.js — Core Change Detection & Replay
 *
 * CRITICAL ARCHITECTURE NOTES:
 * 1. This script runs at document_start — the DOM is not yet parsed when it executes.
 * 2. The anti-flash style MUST be injected synchronously before any async work.
 * 3. Message listener MUST be registered SYNCHRONOUSLY at top level (not inside async/await).
 * 4. Use IIFE guard to prevent double-injection.
 * 5. No dynamic require/import — all helpers defined inline.
 * 6. Return `true` from message handler only when response will be async.
 *
 * FLICKER FIX STRATEGY:
 * - At document_start, inject `visibility: hidden` on <html> immediately.
 * - This prevents any flash of original content while storage loads.
 * - Only hide if there are actual saved changes for this URL.
 * - Remove the hide style immediately after all changes are replayed.
 * - If no saved changes exist, the page renders normally with zero overhead.
 */

(function () {
  // ─── Double-injection guard ───────────────────────────────────────────────
  if (window.__devtoolsPersistV2) return;
  window.__devtoolsPersistV2 = true;

  // ─── Constants ────────────────────────────────────────────────────────────
  const PREFIX = 'devtools_persist_';
  const PAGE_URL = window.location.origin + window.location.pathname + window.location.search;
  const STORAGE_KEY = PREFIX + PAGE_URL;
  const DEBOUNCE_MS = 300;
  const MAX_CHANGES = 500;
  /**
   * Maximum ms to wait for an element to appear during replay.
   * Reduced from 4000ms to keep replay snappy; elements should appear quickly
   * when replaying at document_start since we observe mutations.
   */
  const ELEMENT_WAIT_TIMEOUT = 2000;

  // ─── State ────────────────────────────────────────────────────────────────
  let isActive = false;
  let changes = [];        // in-memory change list
  let observer = null;     // MutationObserver instance
  let styleObservers = []; // per-<style> observers
  let pendingFlush = null; // debounce timer
  let debugMode = false;

  // ─── Logging ──────────────────────────────────────────────────────────────
  function log(...args) {
    if (debugMode) console.log('[DevTools Persist]', ...args);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  ANTI-FLASH ENGINE
  //  Injected synchronously at document_start.
  //  Hides the entire page until our replay finishes, then reveals it.
  //  This guarantees ZERO visible flash of original content.
  // ═══════════════════════════════════════════════════════════════════════════

  let antiFlashStyle = null;

  /**
   * Hide the entire page instantly by injecting a visibility:hidden style.
   * We target the root <html> element so it works even before <body> exists.
   * The style element is tracked so we can remove it precisely after replay.
   */
  function applyAntiFlash() {
    if (antiFlashStyle) return; // already applied
    antiFlashStyle = document.createElement('style');
    antiFlashStyle.id = '__devtools_persist_antiflash__';
    // Use visibility:hidden (not display:none) to preserve layout and avoid
    // triggering layout recalculations when we reveal the page.
    antiFlashStyle.textContent = 'html { visibility: hidden !important; }';
    // At document_start, document.head may not exist yet — use documentElement as fallback.
    (document.head || document.documentElement).appendChild(antiFlashStyle);
    log('Anti-flash applied — page hidden');
  }

  /**
   * Reveal the page by removing the anti-flash style.
   * Called immediately after replay is complete.
   * A tiny requestAnimationFrame ensures the patched DOM is painted before reveal.
   */
  function removeAntiFlash() {
    if (!antiFlashStyle) return;
    // Use rAF so the browser paints the already-modified DOM before revealing.
    requestAnimationFrame(() => {
      if (antiFlashStyle && antiFlashStyle.parentNode) {
        antiFlashStyle.remove();
        antiFlashStyle = null;
      }
      log('Anti-flash removed — page revealed');
    });
  }

  /**
   * Safety net: if the page never loads (e.g., extension crashes mid-replay),
   * ensure the page is always revealed within 3 seconds.
   */
  function scheduleAntiFlashFallback() {
    setTimeout(() => {
      if (antiFlashStyle) {
        console.warn('[DevTools Persist] Anti-flash safety timeout triggered — revealing page');
        antiFlashStyle.remove();
        antiFlashStyle = null;
      }
    }, 3000);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  MESSAGE LISTENER — MUST BE SYNCHRONOUS (top-level, before any await)
  // ═══════════════════════════════════════════════════════════════════════════
  chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
    switch (msg.action) {
      case 'getState':
        sendResponse({
          isActive,
          changesCount: changes.length,
          url: PAGE_URL
        });
        return false; // synchronous response

      case 'toggle':
        if (isActive) {
          stopTracking();
        } else {
          startTracking();
        }
        sendResponse({ isActive, changesCount: changes.length });
        return false;

      case 'startTracking':
        startTracking();
        sendResponse({ success: true, isActive });
        return false;

      case 'stopTracking':
        stopTracking();
        sendResponse({ success: true, isActive });
        return false;

      case 'saveSnapshot':
        saveToStorage().then(() => {
          sendResponse({ success: true, changesCount: changes.length });
        }).catch((err) => {
          sendResponse({ success: false, error: err.message });
        });
        return true; // async

      case 'clearChanges':
        clearAllChanges().then(() => {
          sendResponse({ success: true });
        }).catch((err) => {
          sendResponse({ success: false, error: err.message });
        });
        return true; // async

      case 'getChanges':
        sendResponse({ changes: changes.slice() });
        return false;

      case 'deleteChange':
        if (typeof msg.index === 'number' && changes[msg.index]) {
          changes.splice(msg.index, 1);
          scheduleFlush();
          sendResponse({ success: true });
        } else {
          sendResponse({ success: false, error: 'Invalid index' });
        }
        return false;

      case 'setDebug':
        debugMode = !!msg.enabled;
        sendResponse({ success: true, debugMode });
        return false;

      case 'injectJS':
        // Safely inject custom JS (stored as jsOverride change)
        if (msg.code && typeof msg.code === 'string') {
          const override = {
            type: 'jsOverride',
            code: msg.code,
            enabled: true,
            timestamp: Date.now(),
            label: msg.label || 'Custom Override'
          };
          changes.push(override);
          // Execute immediately
          try {
            // eslint-disable-next-line no-new-func
            new Function(msg.code)();
            scheduleFlush();
            sendResponse({ success: true });
          } catch (e) {
            changes.pop();
            sendResponse({ success: false, error: e.message });
          }
        } else {
          sendResponse({ success: false, error: 'No code provided' });
        }
        return false;

      case 'exportChanges':
        sendResponse({
          json: JSON.stringify({ url: PAGE_URL, exportedAt: Date.now(), changes }, null, 2)
        });
        return false;

      case 'importChanges':
        try {
          const data = JSON.parse(msg.json);
          if (!Array.isArray(data.changes)) throw new Error('Invalid format');
          changes = data.changes.slice(0, MAX_CHANGES);
          saveToStorage().then(() => sendResponse({ success: true, count: changes.length }));
        } catch (e) {
          sendResponse({ success: false, error: e.message });
        }
        return true;

      default:
        return false;
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  //  FAST-PATH INITIALIZATION
  //  Runs immediately (synchronously) from storage before the DOM is ready.
  //  This is the key to zero-flicker: we check storage once with a single call,
  //  hide the page if we have changes, then replay them as fast as possible.
  // ═══════════════════════════════════════════════════════════════════════════

  /**
   * Fast-path init: single storage read → hide if needed → replay → reveal.
   * This runs synchronously via callback at document_start, giving us the
   * earliest possible execution window.
   */
  function fastInit() {
    chrome.storage.local.get(STORAGE_KEY, (result) => {
      if (chrome.runtime.lastError) {
        if (debugMode) console.warn('[DevTools Persist] Fast init storage error:', chrome.runtime.lastError.message);
        // Still need to load settings for auto-tracking
        loadSettings();
        return;
      }

      const saved = result[STORAGE_KEY];
      const hasSavedChanges = Array.isArray(saved) && saved.length > 0;

      if (hasSavedChanges) {
        // Apply anti-flash BEFORE replay — hides page immediately
        applyAntiFlash();
        // Schedule safety fallback in case of any replay failure
        scheduleAntiFlashFallback();

        changes = saved;
        log(`Fast-path: replaying ${changes.length} saved changes`);

        // Replay and then reveal — the await chain keeps anti-flash active throughout
        replayAll(changes).then(() => {
          removeAntiFlash();
          log('Replay complete — page revealed');
        }).catch((e) => {
          console.error('[DevTools Persist] Replay failed:', e);
          removeAntiFlash(); // Always reveal on error
        });
      }

      // Restore auto-tracking state regardless of whether there were changes
      loadSettings();
    });
  }

  /**
   * Load auto-tracking setting and start observer if it was active.
   */
  function loadSettings() {
    const settingsKey = PREFIX + 'settings';
    chrome.storage.local.get(settingsKey, (result) => {
      const settings = (result && result[settingsKey]) || {};
      if (settings[PAGE_URL] && settings[PAGE_URL].autoTrack) {
        startTracking();
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  CHANGE TRACKING
  // ═══════════════════════════════════════════════════════════════════════════
  function startTracking() {
    if (observer) return; // already observing
    isActive = true;

    // If DOM isn't ready yet (document_start), wait for it before observing.
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        _attachObserver();
        observeStylesheets();
      }, { once: true });
    } else {
      _attachObserver();
      observeStylesheets();
    }

    log('Tracking started');
    saveTrackingSetting(true);
  }

  function _attachObserver() {
    if (observer) return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      characterData: true,
      characterDataOldValue: true
    });
  }

  function stopTracking() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    styleObservers.forEach(o => o.disconnect());
    styleObservers = [];
    isActive = false;
    log('Tracking stopped');

    saveTrackingSetting(false);
  }

  function saveTrackingSetting(active) {
    const settingsKey = PREFIX + 'settings';
    chrome.storage.local.get(settingsKey, (result) => {
      const settings = (result && result[settingsKey]) || {};
      settings[PAGE_URL] = { autoTrack: active };
      chrome.storage.local.set({ [settingsKey]: settings });
    });
  }

  // ─── MutationObserver callback ────────────────────────────────────────────
  function onMutations(mutationsList) {
    for (const mutation of mutationsList) {
      // Ignore changes made by the extension itself (restored elements)
      if (isOwnMutation(mutation)) continue;

      if (mutation.type === 'characterData') {
        handleCharacterData(mutation);
      } else if (mutation.type === 'attributes') {
        handleAttributeChange(mutation);
      } else if (mutation.type === 'childList') {
        handleChildListChange(mutation);
      }
    }
    scheduleFlush();
  }

  function isOwnMutation(mutation) {
    const target = mutation.target;
    // Skip our injected <style> tags and the anti-flash style
    if (target.nodeType === Node.ELEMENT_NODE) {
      if (target.hasAttribute('data-devtools-persist')) return true;
      if (target.closest && target.closest('[data-devtools-persist]')) return true;
      if (target.id === '__devtools_persist_antiflash__') return true;
    }
    // Skip text node changes inside our own style elements
    if (target.nodeType === Node.TEXT_NODE && target.parentElement) {
      const parent = target.parentElement;
      if (parent.id === '__devtools_persist_antiflash__') return true;
      if (parent.hasAttribute && parent.hasAttribute('data-devtools-persist')) return true;
    }
    return false;
  }

  function handleCharacterData(mutation) {
    const parent = mutation.target.parentElement;
    if (!parent) return;
    const selector = generateSelector(parent);
    if (!selector) return;

    const change = {
      type: 'characterData',
      selector,
      oldValue: mutation.oldValue,
      newValue: mutation.target.nodeValue,
      timestamp: Date.now()
    };
    recordChange(change);
    log('Text changed:', selector, '->', change.newValue.slice(0, 50));
  }

  function handleAttributeChange(mutation) {
    const el = mutation.target;
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;

    // Skip internal extension attributes
    if (mutation.attributeName === 'data-devtools-persist') return;
    if (mutation.attributeName === 'data-restored') return;

    const selector = generateSelector(el);
    if (!selector) return;

    // For inline style attribute, capture full cssText
    if (mutation.attributeName === 'style') {
      const change = {
        type: 'inlineStyle',
        selector,
        cssText: el.style.cssText,
        timestamp: Date.now()
      };
      recordChange(change);
      log('Inline style changed:', selector);
    } else {
      const newValue = el.getAttribute(mutation.attributeName);
      const change = {
        type: 'attribute',
        selector,
        attributeName: mutation.attributeName,
        oldValue: mutation.oldValue,
        newValue: newValue,
        timestamp: Date.now()
      };
      recordChange(change);
      log('Attribute changed:', mutation.attributeName, 'on', selector);
    }
  }

  function handleChildListChange(mutation) {
    // Track added nodes
    mutation.addedNodes.forEach(node => {
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.hasAttribute && node.hasAttribute('data-devtools-persist')) return;
      // Skip our anti-flash element
      if (node.id === '__devtools_persist_antiflash__') return;

      const parentSelector = generateSelector(mutation.target);
      const selector = generateSelector(node);
      const siblings = Array.from(mutation.target.childNodes);
      const nextSibling = mutation.nextSibling;
      const nextSiblingIndex = nextSibling ? siblings.indexOf(nextSibling) : null;

      const change = {
        type: 'nodeInserted',
        selector,
        parentSelector,
        outerHTML: node.outerHTML,
        nextSiblingIndex,
        timestamp: Date.now()
      };
      recordChange(change);
      log('Node inserted:', selector);
    });

    // Track removed nodes
    mutation.removedNodes.forEach(node => {
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.hasAttribute && node.hasAttribute('data-devtools-persist')) return;
      if (node.id === '__devtools_persist_antiflash__') return;

      const parentSelector = generateSelector(mutation.target);
      const selector = generateSelector(node); // might be null since removed

      const change = {
        type: 'nodeRemoved',
        selector,
        parentSelector,
        outerHTML: node.outerHTML,
        timestamp: Date.now()
      };
      recordChange(change);
      log('Node removed:', selector || '(unknown)');
    });
  }

  // ─── Stylesheet observation ───────────────────────────────────────────────
  function observeStylesheets() {
    const styles = document.querySelectorAll('style');
    styles.forEach((styleEl, idx) => {
      if (styleEl.hasAttribute('data-devtools-persist')) return;
      if (styleEl.id === '__devtools_persist_antiflash__') return;
      watchStyleElement(styleEl, `sheet_${idx}`);
    });
  }

  function watchStyleElement(styleEl, styleId) {
    const obs = new MutationObserver(() => {
      const change = {
        type: 'stylesheet',
        styleId,
        cssText: styleEl.textContent,
        timestamp: Date.now()
      };
      recordChange(change);
      scheduleFlush();
      log('Stylesheet modified:', styleId);
    });
    obs.observe(styleEl, { characterData: true, childList: true, subtree: true });
    styleObservers.push(obs);
  }

  // ─── Change recording ─────────────────────────────────────────────────────
  function recordChange(change) {
    // Deduplicate: for attribute/style/text, replace previous same-key entry
    let key = null;
    if (change.type === 'attribute') {
      key = `attr:${change.selector}:${change.attributeName}`;
    } else if (change.type === 'inlineStyle') {
      key = `style:${change.selector}`;
    } else if (change.type === 'characterData') {
      key = `text:${change.selector}:${change.oldValue}`;
    } else if (change.type === 'stylesheet') {
      key = `sheet:${change.styleId}`;
    }

    if (key) {
      const idx = changes.findIndex(c => {
        if (c.type !== change.type) return false;
        if (change.type === 'attribute') return c.selector === change.selector && c.attributeName === change.attributeName;
        if (change.type === 'inlineStyle') return c.selector === change.selector;
        if (change.type === 'characterData') return c.selector === change.selector && c.oldValue === change.oldValue;
        if (change.type === 'stylesheet') return c.styleId === change.styleId;
        return false;
      });
      if (idx !== -1) {
        changes[idx] = change;
        return;
      }
    }

    changes.push(change);
    if (changes.length > MAX_CHANGES) changes.shift();
  }

  // ─── Debounced storage flush ──────────────────────────────────────────────
  function scheduleFlush() {
    clearTimeout(pendingFlush);
    pendingFlush = setTimeout(saveToStorage, DEBOUNCE_MS);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  STORAGE LAYER
  // ═══════════════════════════════════════════════════════════════════════════
  function saveToStorage() {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [STORAGE_KEY]: changes }, () => {
        if (chrome.runtime.lastError) {
          console.error('[DevTools Persist] Save failed:', chrome.runtime.lastError.message);
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        log(`Saved ${changes.length} changes`);
        resolve();
      });
    });
  }

  async function clearAllChanges() {
    changes = [];
    return new Promise((resolve) => {
      chrome.storage.local.remove(STORAGE_KEY, () => {
        log('Changes cleared');
        resolve();
      });
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  OPTIMIZED REPLAY ENGINE
  //  Key performance improvements over the original:
  //  1. Stylesheets applied instantly (no element waiting needed)
  //  2. Attribute + inlineStyle changes batched with Promise.all (parallel)
  //  3. characterData applied in parallel
  //  4. Only nodeInserted/nodeRemoved are sequential (order matters for DOM)
  //  5. JS overrides run last, in sequence
  // ═══════════════════════════════════════════════════════════════════════════

  async function replayAll(savedChanges) {
    if (!Array.isArray(savedChanges) || savedChanges.length === 0) return 0;

    // Deduplicate first — keep only last change per logical key
    const deduplicated = deduplicateChanges(savedChanges);
    log(`Replaying ${deduplicated.length} unique changes (from ${savedChanges.length} recorded)`);

    // Group by type for optimized batching
    const groups = {
      stylesheet:    [],
      attribute:     [],
      inlineStyle:   [],
      characterData: [],
      nodeInserted:  [],
      nodeRemoved:   [],
      jsOverride:    []
    };

    for (const change of deduplicated) {
      if (groups[change.type]) {
        groups[change.type].push(change);
      }
    }

    let applied = 0;

    // 1. Stylesheets first — inject <style> elements immediately, no DOM wait needed
    for (const change of groups.stylesheet) {
      try { applyStylesheet(change); applied++; } catch (e) { if (debugMode) console.warn('[DevTools Persist] stylesheet replay failed:', e.message); }
    }

    // 2. DOM structure: nodeInserted (Sequential, needed for attributes to apply on newly created nodes)
    for (const change of groups.nodeInserted) {
      try { await applySingleChange(change); applied++; } catch (e) { if (debugMode) console.warn('[DevTools Persist] nodeInserted replay failed:', e.message); }
    }

    // 3. Attributes + inline styles in parallel — independent per element
    const attrAndStyleResults = await Promise.allSettled([
      ...groups.attribute.map(c => applySingleChange(c)),
      ...groups.inlineStyle.map(c => applySingleChange(c))
    ]);
    applied += attrAndStyleResults.filter(r => r.status === 'fulfilled').length;

    // 4. Character data (text changes) in parallel — independent per node
    const textResults = await Promise.allSettled(
      groups.characterData.map(c => applySingleChange(c))
    );
    applied += textResults.filter(r => r.status === 'fulfilled').length;

    // 5. DOM structure: nodeRemoved — must be sequential to preserve order
    for (const change of groups.nodeRemoved) {
      try { await applySingleChange(change); applied++; } catch (e) { if (debugMode) console.warn('[DevTools Persist] nodeRemoved replay failed:', e.message); }
    }

    // 6. JS overrides last — sequential so they run in recorded order
    for (const change of groups.jsOverride) {
      try { await applySingleChange(change); applied++; } catch (e) { if (debugMode) console.warn('[DevTools Persist] jsOverride replay failed:', e.message); }
    }

    log(`Replay complete: ${applied}/${deduplicated.length} changes applied`);
    return applied;
  }

  /**
   * Deduplicate changes — for keyed types, keep only the last one.
   */
  function deduplicateChanges(changesArr) {
    const seen = new Map();
    for (const change of changesArr) {
      let key;
      if (change.type === 'attribute') {
        key = `attr:${change.selector}:${change.attributeName}`;
      } else if (change.type === 'inlineStyle') {
        key = `style:${change.selector}`;
      } else if (change.type === 'characterData') {
        key = `text:${change.selector}:${change.oldValue}`;
      } else if (change.type === 'stylesheet') {
        key = `sheet:${change.styleId}`;
      } else if (change.type === 'jsOverride') {
        key = `js:${change.code}`;
      } else {
        // nodeInserted / nodeRemoved: keep all (order matters)
        key = `${change.type}:${Date.now()}:${Math.random()}`;
      }
      seen.set(key, change);
    }
    return Array.from(seen.values());
  }

  /**
   * Apply a stylesheet change — no element-waiting needed, directly inject.
   */
  function applyStylesheet(change) {
    let styleEl = document.querySelector(`style[data-devtools-persist="${change.styleId}"]`);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.setAttribute('data-devtools-persist', change.styleId);
      // At document_start, head may not exist yet — use documentElement as fallback
      (document.head || document.documentElement).appendChild(styleEl);
    }
    styleEl.textContent = change.cssText;
    log('Applied stylesheet:', change.styleId);
  }

  async function applySingleChange(change) {
    switch (change.type) {
      case 'characterData': {
        const el = await waitForElement(change.selector, ELEMENT_WAIT_TIMEOUT);
        if (!el) { log('Could not find element for characterData:', change.selector); return; }
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (node.nodeValue === change.oldValue || node.nodeValue === change.newValue) {
            node.nodeValue = change.newValue;
            break;
          }
        }
        break;
      }

      case 'attribute': {
        const el = await waitForElement(change.selector, ELEMENT_WAIT_TIMEOUT);
        if (!el) { log('Could not find element for attribute:', change.selector); return; }
        if (change.newValue === null || change.newValue === undefined) {
          el.removeAttribute(change.attributeName);
        } else {
          el.setAttribute(change.attributeName, change.newValue);
        }
        break;
      }

      case 'inlineStyle': {
        const el = await waitForElement(change.selector, ELEMENT_WAIT_TIMEOUT);
        if (!el) { log('Could not find element for inlineStyle:', change.selector); return; }
        el.style.cssText = change.cssText;
        break;
      }

      case 'nodeInserted': {
        const parent = await waitForElement(change.parentSelector, ELEMENT_WAIT_TIMEOUT);
        if (!parent) { log('Could not find parent for nodeInserted:', change.parentSelector); return; }
        // Idempotency: don't insert if already present
        if (change.selector && document.querySelector(change.selector)) return;
        const tmp = document.createElement('div');
        tmp.innerHTML = change.outerHTML;
        const newNode = tmp.firstChild;
        if (!newNode) return;
        const siblings = Array.from(parent.childNodes);
        if (change.nextSiblingIndex != null && siblings[change.nextSiblingIndex]) {
          parent.insertBefore(newNode, siblings[change.nextSiblingIndex]);
        } else {
          parent.appendChild(newNode);
        }
        break;
      }

      case 'nodeRemoved': {
        if (change.selector) {
          const el = document.querySelector(change.selector);
          if (el) el.remove();
        }
        break;
      }

      case 'stylesheet': {
        applyStylesheet(change);
        break;
      }

      case 'jsOverride': {
        if (change.enabled !== false) {
          try {
            // eslint-disable-next-line no-new-func
            new Function(change.code)();
          } catch (e) {
            if (debugMode) console.warn('[DevTools Persist] JS override failed:', e.message);
          }
        }
        break;
      }
    }
  }

  /**
   * Wait for an element matching `selector` to appear in DOM.
   * At document_start, elements haven't been parsed yet — we use MutationObserver
   * to efficiently detect when they appear without polling.
   * The observer fires as the parser adds each element to the DOM.
   */
  function waitForElement(selector, timeout) {
    return new Promise((resolve) => {
      if (!selector) return resolve(null);

      // Immediate check — might already exist if DOM is partially built
      const existing = document.querySelector(selector);
      if (existing) return resolve(existing);

      const start = Date.now();
      const obs = new MutationObserver(() => {
        const found = document.querySelector(selector);
        if (found) {
          obs.disconnect();
          resolve(found);
        } else if (Date.now() - start > timeout) {
          obs.disconnect();
          resolve(null); // element never appeared
        }
      });
      if (!document.documentElement) {
        // Fallback if somehow DOM is totally empty
        setTimeout(() => waitForElement(selector, timeout).then(resolve), 50);
        return;
      }
      obs.observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  SELECTOR GENERATION
  // ═══════════════════════════════════════════════════════════════════════════
  function generateSelector(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
    if (element === document.body) return 'body';
    if (element === document.documentElement) return 'html';

    // Unique ID shortcut
    if (element.id) {
      try {
        const escaped = CSS.escape(element.id);
        if (document.querySelectorAll('#' + escaped).length === 1) {
          return '#' + escaped;
        }
      } catch { /* ignore */ }
    }

    const parts = [];
    let el = element;

    while (el && el !== document.documentElement && el.nodeType === Node.ELEMENT_NODE) {
      let seg = el.tagName.toLowerCase();

      if (el.id) {
        try {
          const escaped = CSS.escape(el.id);
          if (document.querySelectorAll('#' + escaped).length === 1) {
            parts.unshift('#' + escaped);
            break;
          }
        } catch { /* ignore */ }
      }

      const parent = el.parentNode;
      if (parent) {
        const sameTag = Array.from(parent.children).filter(c => c.tagName === el.tagName);
        if (sameTag.length > 1) {
          const idx = sameTag.indexOf(el) + 1;
          seg += `:nth-of-type(${idx})`;
        }
      }

      parts.unshift(seg);
      el = el.parentNode;
    }

    return parts.length > 0 ? parts.join(' > ') : null;
  }

  // ─── Boot — runs at document_start ────────────────────────────────────────
  // fastInit does ONE storage read, hides page if needed, replays, reveals.
  // This is the entire restore lifecycle in a single efficient call.
  fastInit();

})();
