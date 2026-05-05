/**
 * contentScript.js — Core Change Detection & Replay
 *
 * CRITICAL ARCHITECTURE NOTES (lessons from previous versions):
 * 1. Message listener MUST be registered SYNCHRONOUSLY at top level (not inside async/await)
 * 2. Use IIFE guard to prevent double-injection
 * 3. No dynamic require/import — all helpers defined inline or injected separately
 * 4. Return `true` from message handler only when response will be async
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
  //  INITIALIZATION — Runs on page load
  // ═══════════════════════════════════════════════════════════════════════════
  async function init() {
    // Load saved state
    const saved = await loadFromStorage();
    changes = Array.isArray(saved) ? saved : [];

    // Auto-replay saved changes
    if (changes.length > 0) {
      log(`Replaying ${changes.length} saved changes`);
      await replayAll(changes);
    }

    // Check if tracking was active on last session
    const settingsKey = PREFIX + 'settings';
    chrome.storage.local.get(settingsKey, (result) => {
      const settings = result[settingsKey] || {};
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

    observer = new MutationObserver(onMutations);
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeOldValue: true,
      characterData: true,
      characterDataOldValue: true
    });

    // Also observe existing <style> elements
    observeStylesheets();
    log('Tracking started');

    // Persist the setting
    saveTrackingSetting(true);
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
      const settings = result[settingsKey] || {};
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
    // Skip our injected <style> tags
    if (target.nodeType === Node.ELEMENT_NODE) {
      if (target.hasAttribute('data-devtools-persist')) return true;
      if (target.closest('[data-devtools-persist]')) return true;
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

  function loadFromStorage() {
    return new Promise((resolve) => {
      chrome.storage.local.get(STORAGE_KEY, (result) => {
        if (chrome.runtime.lastError) {
          console.warn('[DevTools Persist] Load failed:', chrome.runtime.lastError.message);
          resolve([]);
          return;
        }
        resolve(result[STORAGE_KEY] || []);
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
  //  REPLAY ENGINE (inline — no cross-script import needed)
  // ═══════════════════════════════════════════════════════════════════════════
  async function replayAll(savedChanges) {
    const ORDER = ['stylesheet', 'attribute', 'inlineStyle', 'characterData', 'nodeInserted', 'nodeRemoved', 'jsOverride'];
    const sorted = [...savedChanges].sort((a, b) => {
      const ai = ORDER.indexOf(a.type);
      const bi = ORDER.indexOf(b.type);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    let applied = 0;
    for (const change of sorted) {
      try {
        await applySingleChange(change);
        applied++;
      } catch (e) {
        console.warn('[DevTools Persist] Replay failed:', e.message);
      }
    }
    log(`Replay: ${applied}/${sorted.length} changes applied`);
    return applied;
  }

  async function applySingleChange(change) {
    switch (change.type) {
      case 'characterData': {
        const el = await waitForElement(change.selector, 4000);
        if (!el) return;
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
        const el = await waitForElement(change.selector, 4000);
        if (!el) return;
        if (change.newValue === null || change.newValue === undefined) {
          el.removeAttribute(change.attributeName);
        } else {
          el.setAttribute(change.attributeName, change.newValue);
        }
        break;
      }

      case 'inlineStyle': {
        const el = await waitForElement(change.selector, 4000);
        if (!el) return;
        el.style.cssText = change.cssText;
        break;
      }

      case 'nodeInserted': {
        const parent = await waitForElement(change.parentSelector, 4000);
        if (!parent) return;
        // Idempotency: check if already present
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
        let styleEl = document.querySelector(`style[data-devtools-persist="${change.styleId}"]`);
        if (!styleEl) {
          styleEl = document.createElement('style');
          styleEl.setAttribute('data-devtools-persist', change.styleId);
          document.head.appendChild(styleEl);
        }
        styleEl.textContent = change.cssText;
        break;
      }

      case 'jsOverride': {
        if (change.enabled !== false) {
          try {
            // eslint-disable-next-line no-new-func
            new Function(change.code)();
          } catch (e) {
            console.warn('[DevTools Persist] JS override failed:', e.message);
          }
        }
        break;
      }
    }
  }

  /**
   * Wait for an element matching `selector` to appear in DOM.
   * Uses MutationObserver for async elements.
   */
  function waitForElement(selector, timeout) {
    return new Promise((resolve) => {
      if (!selector) return resolve(null);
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
          resolve(null);
        }
      });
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

  // ─── Boot ──────────────────────────────────────────────────────────────────
  init().catch(e => console.error('[DevTools Persist] Init failed:', e));

})();
