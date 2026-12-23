/**
 * contentScript.js — Core Change Detection & Replay Engine
 *
 * CRITICAL ARCHITECTURE NOTES:
 * 1. Runs at document_start — DOM is parsed incrementally.
 * 2. Anti-flash style is applied at earliest opportunity to prevent content flashing.
 * 3. Message listener registered SYNCHRONOUSLY at top-level.
 * 4. isReplaying flag suppresses self-mutation loops during change restoration.
 * 5. waitForElement uses a single unified observer with strict setTimeout fallback to avoid hangs.
 * 6. Dynamic URL normalization supports SPAs (pushState/replaceState/popstate).
 * 7. Dual-layer CSS enforcement: applies inline style with !important AND injects a
 *    high-priority <style id="__devtools_persist_overrides__"> with !important rules so
 *    website JavaScript (e.g. layout scripts, React/Vue hydration) cannot revert styles.
 * 8. Multi-stage lifecycle re-enforcement at document_start, DOMContentLoaded, and load.
 */

(function () {
  // ─── Double-injection guard ───────────────────────────────────────────────
  if (window.__devtoolsPersistV2) return;
  window.__devtoolsPersistV2 = true;

  // ─── Shared URL normalizer ────────────────────────────────────────────────
  function normalizeUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url);
      u.hash = ''; // Strip hash fragment
      if (u.protocol === 'file:') {
        return u.href;
      }
      let pathname = u.pathname;
      if (pathname.length > 1 && pathname.endsWith('/')) {
        pathname = pathname.slice(0, -1);
      }
      return u.origin + pathname + (u.search || '');
    } catch {
      return url.split('#')[0];
    }
  }

  // ─── Constants & Dynamic Scoping ──────────────────────────────────────────
  const PREFIX = 'devtools_persist_';
  let pageUrl = normalizeUrl(window.location.href);
  let storageKey = PREFIX + pageUrl;
  const DEBOUNCE_MS = 300;
  const MAX_CHANGES = 500;
  const ELEMENT_WAIT_TIMEOUT = 1800;

  // ─── State ────────────────────────────────────────────────────────────────
  let isActive = false;
  let isReplaying = false;      // Guard against recording own mutations during replay
  let changes = [];             // In-memory change list
  const changeIndexByKey = new Map(); // O(1) deduplication index
  let observer = null;          // MutationObserver instance
  let styleObservers = [];      // Per-<style> observers
  let pendingFlush = null;      // Debounce timer
  let isSaving = false;         // Storage save mutex
  let pendingSaveQueue = [];    // Queued { key, data, url, resolve, reject }
  let isWaitingDomReady = false;
  let reEnforceTimer = null;
  let debugMode = false;
  let globalOverrideStyleEl = null; // High-priority persistent stylesheet
  const DEBUG_STORAGE_KEY = PREFIX + 'debug';

  // Single shared observer queue for pending element lookups
  const pendingElementWaiters = new Set();
  let elementWaitObserver = null;

  // ─── Logging ──────────────────────────────────────────────────────────────
  function log(...args) {
    if (debugMode) console.log('[DevTools Persist]', ...args);
  }

  // ─── Data Validation ──────────────────────────────────────────────────────
  function isValidChange(c) {
    if (!c || typeof c !== 'object') return false;
    const validTypes = ['characterData', 'attribute', 'inlineStyle', 'nodeInserted', 'nodeRemoved', 'stylesheet', 'jsOverride'];
    if (!validTypes.includes(c.type)) return false;
    if (c.type === 'characterData' && (!c.selector || typeof c.newValue !== 'string')) return false;
    if (c.type === 'attribute' && (!c.selector || !c.attributeName)) return false;
    if (c.type === 'inlineStyle' && (!c.selector || typeof c.cssText !== 'string')) return false;
    if (c.type === 'nodeInserted' && (!c.parentSelector || typeof c.outerHTML !== 'string')) return false;
    if (c.type === 'stylesheet' && typeof c.cssText !== 'string') return false;
    if (c.type === 'jsOverride' && typeof c.code !== 'string') return false;
    return true;
  }

  function safeQuerySelector(selector, root = document) {
    if (!selector || typeof selector !== 'string') return null;
    try {
      return root.querySelector(selector);
    } catch {
      return null;
    }
  }

  function isSafeSelector(selector) {
    if (!selector || typeof selector !== 'string') return false;
    if (/[{}]/.test(selector)) return false;
    try {
      document.createDocumentFragment().querySelector(selector);
      return true;
    } catch {
      return false;
    }
  }

  function sanitizeImportedHtml(html) {
    if (!html || typeof html !== 'string') return '';
    const template = document.createElement('template');
    template.innerHTML = html;
    const blockedTags = template.content.querySelectorAll('script, iframe, object, embed, base, meta');
    blockedTags.forEach(el => el.remove());

    const allEls = template.content.querySelectorAll('*');
    allEls.forEach(el => {
      if (!el.attributes) return;
      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        const val = attr.value.trim().toLowerCase();
        if (name.startsWith('on')) {
          el.removeAttribute(attr.name);
        } else if (
          (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'formaction') &&
          /^(javascript|vbscript):/i.test(val)
        ) {
          el.removeAttribute(attr.name);
        }
      }
    });
    return template.innerHTML;
  }

  // ─── Badge Synchronization ────────────────────────────────────────────────
  function syncBadge() {
    chrome.runtime.sendMessage({
      action: 'updateBadge',
      isActive,
      count: changes.length
    }).catch(() => {});
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  ANTI-FLASH ENGINE
  // ═══════════════════════════════════════════════════════════════════════════
  let antiFlashStyle = null;

  function applyAntiFlash() {
    if (antiFlashStyle) return;
    const root = document.head || document.documentElement;
    if (!root) return;
    antiFlashStyle = document.createElement('style');
    antiFlashStyle.id = '__devtools_persist_antiflash__';
    antiFlashStyle.textContent = 'html { visibility: hidden !important; }';
    root.appendChild(antiFlashStyle);
    log('Anti-flash applied — page hidden');
  }

  function removeAntiFlash() {
    if (!antiFlashStyle) return;
    requestAnimationFrame(() => {
      if (antiFlashStyle && antiFlashStyle.parentNode) {
        antiFlashStyle.remove();
        antiFlashStyle = null;
      }
      log('Anti-flash removed — page revealed');
    });
  }

  function scheduleAntiFlashFallback() {
    setTimeout(() => {
      if (antiFlashStyle) {
        if (debugMode) console.warn('[DevTools Persist] Anti-flash safety timeout triggered — revealing page');
        antiFlashStyle.remove();
        antiFlashStyle = null;
      }
    }, 2500);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  GLOBAL CSS OVERRIDES (DEFEATS WEBSITE JS & STYLESHEET RESETS)
  // ═══════════════════════════════════════════════════════════════════════════
  function splitCssDeclarations(cssText) {
    const declarations = [];
    let current = '';
    let quote = null;
    let parenDepth = 0;

    for (let i = 0; i < cssText.length; i++) {
      const ch = cssText[i];
      if (quote) {
        current += ch;
        if (ch === quote && cssText[i - 1] !== '\\') {
          quote = null;
        }
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        current += ch;
      } else if (ch === '(') {
        parenDepth++;
        current += ch;
      } else if (ch === ')') {
        if (parenDepth > 0) parenDepth--;
        current += ch;
      } else if (ch === ';' && parenDepth === 0) {
        if (current.trim()) declarations.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) declarations.push(current.trim());
    return declarations;
  }

  function makeCssTextImportant(cssText) {
    if (!cssText || typeof cssText !== 'string') return '';
    return splitCssDeclarations(cssText)
      .map(trimmed => {
        if (/!important\s*$/i.test(trimmed)) return trimmed + ';';
        return trimmed + ' !important;';
      })
      .join(' ');
  }

  function ensureGlobalOverrideStylesheet(changesList) {
    const rules = [];
    for (const c of changesList) {
      if (c.type === 'inlineStyle' && c.selector && c.cssText && isSafeSelector(c.selector)) {
        const importantCss = makeCssTextImportant(c.cssText);
        if (importantCss) {
          rules.push(`${c.selector} { ${importantCss} }`);
        }
      }
    }

    if (rules.length === 0) {
      if (globalOverrideStyleEl && globalOverrideStyleEl.parentNode) {
        globalOverrideStyleEl.remove();
        globalOverrideStyleEl = null;
      }
      return;
    }

    const root = document.head || document.documentElement;
    if (!root) return;

    if (!globalOverrideStyleEl || !globalOverrideStyleEl.parentNode) {
      globalOverrideStyleEl = document.createElement('style');
      globalOverrideStyleEl.id = '__devtools_persist_overrides__';
      globalOverrideStyleEl.setAttribute('data-devtools-persist', 'overrides');
      root.appendChild(globalOverrideStyleEl);
    }

    globalOverrideStyleEl.textContent = rules.join('\n');
    log('Global override stylesheet updated with', rules.length, 'rules');
  }

  function applyCssWithImportance(element, cssText) {
    if (!element || !element.style || !cssText) return;
    const dummy = document.createElement('div');
    dummy.style.cssText = cssText;
    for (let i = 0; i < dummy.style.length; i++) {
      const prop = dummy.style[i];
      const val = dummy.style.getPropertyValue(prop);
      element.style.setProperty(prop, val, 'important');
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  MESSAGE LISTENER — SYNCHRONOUS TOP-LEVEL REGISTRATION
  // ═══════════════════════════════════════════════════════════════════════════
  chrome.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
    switch (msg.action) {
      case 'getState':
        sendResponse({
          isActive,
          changesCount: changes.length,
          url: pageUrl,
          debugMode
        });
        return false;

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
        // 1. Process any pending mutation records from observer immediately (only if active)
        if (isActive) {
          if (observer) {
            const pending = observer.takeRecords();
            if (pending && pending.length > 0) {
              onMutations(pending);
            }
          }

          // 2. If nothing recorded yet, scan active inline styles on page
          if (changes.length === 0) {
            scanActiveInlineStyles();
          }
        }

        // 3. Immediately update global override stylesheet with !important rules
        ensureGlobalOverrideStylesheet(changes);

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
          rebuildChangeIndex();
          ensureGlobalOverrideStylesheet(changes);
          saveToStorage()
            .then(() => {
              syncBadge();
              sendResponse({ success: true, changesCount: changes.length });
            })
            .catch((err) => {
              sendResponse({ success: false, error: err.message });
            });
          return true;
        }
        sendResponse({ success: false, error: 'Invalid index' });
        return false;

      case 'setDebug':
        debugMode = !!msg.enabled;
        chrome.storage.local.set({ [DEBUG_STORAGE_KEY]: debugMode }, () => {
          sendResponse({ success: true, debugMode });
        });
        return true;

      case 'urlChanged':
        if (msg.newUrl) {
          handleUrlChange(msg.newUrl);
        }
        sendResponse({ success: true, url: pageUrl });
        return false;

      case 'injectJS':
        if (msg.code && typeof msg.code === 'string') {
          const override = {
            type: 'jsOverride',
            code: msg.code,
            enabled: true,
            timestamp: Date.now(),
            label: msg.label || 'Custom Override'
          };
          executeScriptInPage(msg.code)
            .then(() => {
              // Persist explicit user JS override even when auto-tracking is OFF
              upsertChange(override);
              return saveToStorage();
            })
            .then(() => {
              syncBadge();
              sendResponse({ success: true, changesCount: changes.length });
            })
            .catch((e) => {
              sendResponse({ success: false, error: e.message });
            });
          return true; // async
        } else {
          sendResponse({ success: false, error: 'No code provided' });
          return false;
        }

      case 'exportChanges':
        sendResponse({
          json: JSON.stringify({ url: pageUrl, exportedAt: Date.now(), changes }, null, 2)
        });
        return false;

      case 'importChanges':
        try {
          const data = JSON.parse(msg.json);
          if (!Array.isArray(data.changes)) throw new Error('Invalid format: changes array missing');
          const valid = data.changes
            .filter(isValidChange)
            .filter(c => {
              if (c.selector && !isSafeSelector(c.selector)) return false;
              if (c.parentSelector && !isSafeSelector(c.parentSelector)) return false;
              return true;
            })
            .map(c => c.type === 'nodeInserted'
              ? { ...c, outerHTML: sanitizeImportedHtml(c.outerHTML) }
              : c
            );
          if (valid.length === 0 && data.changes.length > 0) {
            throw new Error('No valid change records found in JSON');
          }
          changes = valid.slice(0, MAX_CHANGES);
          rebuildChangeIndex();
          ensureGlobalOverrideStylesheet(changes);
          saveToStorage()
            .then(() => replayAll(changes))
            .then(() => {
              syncBadge();
              sendResponse({ success: true, count: changes.length });
            })
            .catch((err) => {
              sendResponse({ success: false, error: err.message });
            });
        } catch (e) {
          sendResponse({ success: false, error: e.message });
        }
        return true;

      default:
        return false;
    }
  });

  // ═══════════════════════════════════════════════════════════════════════════
  //  ACTIVE STYLE SCANNER (Captures edits even if tracking wasn't active yet)
  // ═══════════════════════════════════════════════════════════════════════════
  function scanActiveInlineStyles() {
    if (!isActive) return;
    const styledElements = document.querySelectorAll('[style]');
    styledElements.forEach(el => {
      if (isOwnElement(el)) return;
      const cssText = el.style.cssText;
      if (cssText && cssText.trim()) {
        const selector = generateSelector(el);
        if (selector) {
          recordChange({
            type: 'inlineStyle',
            selector,
            cssText: cssText.trim(),
            timestamp: Date.now()
          });
        }
      }
    });
  }

  function isOwnElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.hasAttribute && el.hasAttribute('data-devtools-persist')) return true;
    if (el.id === '__devtools_persist_antiflash__' || el.id === '__devtools_persist_overrides__') return true;
    return false;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  SPA URL CHANGE HANDLER
  // ═══════════════════════════════════════════════════════════════════════════
  function disconnectObservers() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    styleObservers.forEach(o => o.disconnect());
    styleObservers = [];
  }

  function handleUrlChange(newUrl) {
    const normalized = normalizeUrl(newUrl);
    if (!normalized || normalized === pageUrl) return;

    log('URL change detected:', pageUrl, '->', normalized);

    // 1. Immediately flush pending changes for the previous URL (captures old key/data)
    flushImmediately();

    // 2. Disconnect old route observers & timers cleanly
    disconnectObservers();
    clearTimeout(reEnforceTimer);
    reEnforceTimer = null;

    // 3. Switch URL state
    pageUrl = normalized;
    storageKey = PREFIX + pageUrl;

    // 4. Clear current memory changes and rebuild index
    changes = [];
    changeIndexByKey.clear();
    ensureGlobalOverrideStylesheet([]);

    // 5. Run fast-init for the new route
    fastInit();
  }

  window.addEventListener('popstate', () => handleUrlChange(window.location.href));
  window.addEventListener('hashchange', () => handleUrlChange(window.location.href));

  // ═══════════════════════════════════════════════════════════════════════════
  //  FAST-PATH INITIALIZATION
  // ═══════════════════════════════════════════════════════════════════════════
  function fastInit() {
    chrome.storage.local.get([storageKey, DEBUG_STORAGE_KEY], (result) => {
      if (chrome.runtime.lastError) {
        if (debugMode) console.warn('[DevTools Persist] Fast init storage error:', chrome.runtime.lastError.message);
        loadSettings();
        return;
      }

      if (typeof result[DEBUG_STORAGE_KEY] === 'boolean') {
        debugMode = result[DEBUG_STORAGE_KEY];
      }

      const saved = result[storageKey];
      const validSaved = Array.isArray(saved) ? saved.filter(isValidChange) : [];

      if (validSaved.length > 0) {
        applyAntiFlash();
        scheduleAntiFlashFallback();

        changes = validSaved;
        rebuildChangeIndex();
        log(`Fast-path: replaying ${changes.length} saved changes`);

        // Apply global override stylesheet instantly at document_start
        ensureGlobalOverrideStylesheet(changes);

        replayAll(changes).then(() => {
          removeAntiFlash();
          log('Replay complete — page revealed');
          loadSettings();
          syncBadge();
        }).catch((e) => {
          console.error('[DevTools Persist] Replay failed:', e);
          removeAntiFlash();
          loadSettings();
          syncBadge();
        });
      } else {
        changes = [];
        changeIndexByKey.clear();
        ensureGlobalOverrideStylesheet([]);
        loadSettings();
        syncBadge();
      }
    });
  }

  function loadSettings() {
    const settingsKey = PREFIX + 'settings';
    chrome.storage.local.get(settingsKey, (result) => {
      const settings = (result && result[settingsKey]) || {};
      const pageSetting = settings[pageUrl];
      // Bug 1 Fix: Recording must be OFF on first installation and remain OFF after
      // browser restart or extension reload unless explicitly enabled by the user.
      const shouldTrack = Boolean(pageSetting && pageSetting.autoTrack === true);
      if (shouldTrack) {
        startTracking();
      } else {
        disconnectObservers();
        isActive = false;
        syncBadge();
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  CHANGE TRACKING
  // ═══════════════════════════════════════════════════════════════════════════
  function startTracking() {
    isActive = true;

    if (!observer) {
      if (document.readyState === 'loading') {
        if (!isWaitingDomReady) {
          isWaitingDomReady = true;
          document.addEventListener('DOMContentLoaded', () => {
            isWaitingDomReady = false;
            if (!isActive) return;
            _attachObserver();
            observeStylesheets();
          }, { once: true });
        }
      } else {
        _attachObserver();
        observeStylesheets();
      }
    }

    log('Tracking started');
    saveTrackingSetting(true);
    syncBadge();
  }

  function _attachObserver() {
    if (observer || !document.documentElement) return;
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
    disconnectObservers();
    isActive = false;
    log('Tracking stopped');

    saveTrackingSetting(false);
    syncBadge();
  }

  function saveTrackingSetting(active) {
    const settingsKey = PREFIX + 'settings';
    chrome.storage.local.get(settingsKey, (result) => {
      const settings = (result && result[settingsKey]) || {};
      settings[pageUrl] = { autoTrack: active };
      chrome.storage.local.set({ [settingsKey]: settings });
    });
  }

  // ─── MutationObserver callback ────────────────────────────────────────────
  function onMutations(mutationsList) {
    // Bug 1 Fix: When OFF, no new changes may be captured or saved
    if (!isActive || isReplaying) return;

    for (const mutation of mutationsList) {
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
    if (isReplaying) return true;
    const target = mutation.target;
    if (target.nodeType === Node.ELEMENT_NODE) {
      if (target.hasAttribute && target.hasAttribute('data-devtools-persist')) return true;
      if (target.closest && target.closest('[data-devtools-persist]')) return true;
      if (target.id === '__devtools_persist_antiflash__' || target.id === '__devtools_persist_overrides__') return true;
    }
    if (target.nodeType === Node.TEXT_NODE && target.parentElement) {
      const parent = target.parentElement;
      if (parent.id === '__devtools_persist_antiflash__' || parent.id === '__devtools_persist_overrides__') return true;
      if (parent.hasAttribute && parent.hasAttribute('data-devtools-persist')) return true;
    }
    return false;
  }

  function handleCharacterData(mutation) {
    const parent = mutation.target.parentElement;
    if (!parent) return;
    const selector = generateSelector(parent);
    if (!selector) return;

    const textNodeIndex = Array.from(parent.childNodes).indexOf(mutation.target);

    const change = {
      type: 'characterData',
      selector,
      textNodeIndex: textNodeIndex !== -1 ? textNodeIndex : 0,
      oldValue: mutation.oldValue,
      newValue: mutation.target.nodeValue,
      timestamp: Date.now()
    };
    recordChange(change);
    log('Text changed:', selector, '->', (change.newValue || '').slice(0, 50));
  }

  function parseStyleProperties(styleStr) {
    const props = {};
    if (!styleStr || typeof styleStr !== 'string') return props;
    const parts = styleStr.split(';');
    for (const p of parts) {
      const idx = p.indexOf(':');
      if (idx > -1) {
        const key = p.slice(0, idx).trim().toLowerCase();
        const val = p.slice(idx + 1).trim();
        if (key && val) props[key] = val;
      }
    }
    return props;
  }

  function diffStyles(oldStyleStr, newStyleStr) {
    const oldProps = parseStyleProperties(oldStyleStr);
    const newProps = parseStyleProperties(newStyleStr);
    const changed = {};
    let primaryProperty = null;
    let primaryValue = null;

    for (const [prop, val] of Object.entries(newProps)) {
      if (oldProps[prop] !== val) {
        changed[prop] = val;
        if (!primaryProperty || prop === 'width') {
          primaryProperty = prop;
          primaryValue = val;
        }
      }
    }

    if (!primaryProperty && newProps.width) {
      primaryProperty = 'width';
      primaryValue = newProps.width;
      changed.width = newProps.width;
    }

    return { properties: changed, primaryProperty, primaryValue };
  }

  function handleAttributeChange(mutation) {
    const el = mutation.target;
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return;

    if (mutation.attributeName === 'data-devtools-persist') return;
    if (mutation.attributeName === 'data-restored') return;

    const selector = generateSelector(el);
    if (!selector) return;

    if (mutation.attributeName === 'style') {
      const oldStyleStr = mutation.oldValue || '';
      const newStyleStr = el.style.cssText || el.getAttribute('style') || '';
      const trimmedStyle = newStyleStr.trim();

      if (!trimmedStyle) {
        const change = {
          type: 'inlineStyle',
          selector,
          cssText: '',
          cleared: true,
          property: null,
          value: null,
          properties: {},
          timestamp: Date.now()
        };
        recordChange(change);
        ensureGlobalOverrideStylesheet(changes);
        log('Inline style cleared:', selector);
        return;
      }

      const styleDiff = diffStyles(oldStyleStr, trimmedStyle);
      const change = {
        type: 'inlineStyle',
        selector,
        cssText: trimmedStyle,
        property: styleDiff.primaryProperty || (trimmedStyle.includes('width') ? 'width' : null),
        value: styleDiff.primaryValue || el.style.width || null,
        properties: styleDiff.properties,
        timestamp: Date.now()
      };
      recordChange(change);
      // Immediately enforce in global override stylesheet with !important
      ensureGlobalOverrideStylesheet(changes);
      log('Inline style changed:', selector, change.property, change.value);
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

  function countMatchingPrecedingSiblings(previousSibling, tagName, className, textSample) {
    let count = 0;
    let prev = previousSibling;
    const targetClasses = className ? className.split(/\s+/).filter(Boolean) : [];
    while (prev) {
      if (prev.nodeType === Node.ELEMENT_NODE) {
        const matchesTag = !tagName || (prev.tagName && prev.tagName.toLowerCase() === tagName);
        let matchesClass = true;
        if (targetClasses.length > 0) {
          matchesClass = prev.classList
            ? targetClasses.every(c => prev.classList.contains(c))
            : ((prev.getAttribute && prev.getAttribute('class')) || '').trim() === className;
        }
        const matchesText = !textSample || (prev.textContent || '').includes(textSample);
        if (matchesTag && matchesClass && matchesText) {
          count++;
        }
      }
      prev = prev.previousSibling;
    }
    return count;
  }

  function handleChildListChange(mutation) {
    const parentTarget = mutation.target;
    const addedList = Array.from(mutation.addedNodes);
    const removedList = Array.from(mutation.removedNodes);
    const hasAddedText = addedList.some(n => n.nodeType === Node.TEXT_NODE);

    // Track added nodes (elements and direct text nodes on element parents)
    addedList.forEach(node => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (parentTarget && parentTarget.nodeType === Node.ELEMENT_NODE && !isOwnElement(parentTarget)) {
          const parentSel = generateSelector(parentTarget);
          if (!parentSel) return;
          const textNodeIndex = Array.from(parentTarget.childNodes).indexOf(node);
          recordChange({
            type: 'characterData',
            selector: parentSel,
            textNodeIndex: textNodeIndex !== -1 ? textNodeIndex : 0,
            oldValue: '',
            newValue: node.nodeValue || '',
            timestamp: Date.now()
          });
          log('Text node added:', parentSel);
        }
        return;
      }

      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.hasAttribute && node.hasAttribute('data-devtools-persist')) return;
      if (node.id === '__devtools_persist_antiflash__' || node.id === '__devtools_persist_overrides__') return;

      const parentSelector = generateSelector(parentTarget);
      const selector = generateSelector(node);
      const siblings = Array.from(parentTarget.childNodes);
      const insertIndex = siblings.indexOf(node);

      const change = {
        type: 'nodeInserted',
        selector,
        parentSelector,
        outerHTML: node.outerHTML,
        insertIndex: insertIndex !== -1 ? insertIndex : null,
        timestamp: Date.now()
      };
      recordChange(change);
      log('Node inserted:', selector);
    });

    // Track removed nodes safely
    removedList.forEach(node => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (!hasAddedText && parentTarget && parentTarget.nodeType === Node.ELEMENT_NODE && !isOwnElement(parentTarget)) {
          if (parentTarget.textContent === '') {
            const parentSel = generateSelector(parentTarget);
            if (!parentSel) return;
            recordChange({
              type: 'characterData',
              selector: parentSel,
              textNodeIndex: 0,
              oldValue: node.nodeValue || '',
              newValue: '',
              timestamp: Date.now()
            });
            log('Text node cleared:', parentSel);
          }
        }
        return;
      }

      if (node.nodeType !== Node.ELEMENT_NODE) return;
      if (node.hasAttribute && node.hasAttribute('data-devtools-persist')) return;
      if (node.id === '__devtools_persist_antiflash__' || node.id === '__devtools_persist_overrides__') return;

      const parentSelector = generateSelector(parentTarget);
      let selector = null;
      if (node.id && typeof node.id === 'string' && node.id.trim()) {
        try {
          const esc = CSS.escape(node.id.trim());
          selector = '#' + esc;
        } catch {}
      }

      const tagName = node.tagName ? node.tagName.toLowerCase() : null;
      const className = node.getAttribute ? (node.getAttribute('class') || '').trim() : '';
      const textSample = (node.textContent || '').trim().slice(0, 80);
      const childIndex = countMatchingPrecedingSiblings(mutation.previousSibling, tagName, className, textSample);

      const change = {
        type: 'nodeRemoved',
        selector,
        parentSelector,
        tagName,
        className: className || null,
        textSample,
        childIndex,
        timestamp: Date.now()
      };
      recordChange(change);
      log('Node removed:', selector || `${change.tagName} from ${parentSelector}`);
    });
  }

  // ─── Stylesheet observation ───────────────────────────────────────────────
  function observeStylesheets() {
    const styles = document.querySelectorAll('style');
    styles.forEach((styleEl, idx) => {
      if (styleEl.hasAttribute('data-devtools-persist')) return;
      if (styleEl.id === '__devtools_persist_antiflash__' || styleEl.id === '__devtools_persist_overrides__') return;
      const styleId = styleEl.id ? `id_${styleEl.id}` : `sheet_${idx}`;
      watchStyleElement(styleEl, styleId);
    });
  }

  function watchStyleElement(styleEl, styleId) {
    const obs = new MutationObserver(() => {
      if (!isActive || isReplaying) return;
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

  // ─── Change recording with O(1) deduplication ────────────────────────────
  function getChangeKey(change) {
    if (change.type === 'attribute') {
      return `attr:${change.selector}:${change.attributeName}`;
    } else if (change.type === 'inlineStyle') {
      return `style:${change.selector}`;
    } else if (change.type === 'characterData') {
      return `text:${change.selector}:${change.textNodeIndex ?? 0}`;
    } else if (change.type === 'stylesheet') {
      return `sheet:${change.styleId || 'default'}`;
    } else if (change.type === 'jsOverride') {
      return `js:${change.code}`;
    }
    return null;
  }

  function upsertChange(change) {
    const key = getChangeKey(change);
    if (key && changeIndexByKey.has(key)) {
      const existingIdx = changeIndexByKey.get(key);
      if (existingIdx < changes.length && getChangeKey(changes[existingIdx]) === key) {
        changes[existingIdx] = change;
        return;
      }
    }

    changes.push(change);
    if (key) {
      changeIndexByKey.set(key, changes.length - 1);
    }

    if (changes.length > MAX_CHANGES) {
      changes.shift();
      rebuildChangeIndex();
    }
  }

  function recordChange(change) {
    if (!isActive || isReplaying) return;
    upsertChange(change);
  }

  function rebuildChangeIndex() {
    changeIndexByKey.clear();
    for (let i = 0; i < changes.length; i++) {
      const key = getChangeKey(changes[i]);
      if (key) {
        changeIndexByKey.set(key, i);
      }
    }
  }

  // ─── Storage Layer with Debouncing & Flush Handlers ───────────────────────
  function scheduleFlush() {
    clearTimeout(pendingFlush);
    pendingFlush = setTimeout(() => {
      pendingFlush = null;
      saveToStorage();
    }, DEBOUNCE_MS);
  }

  function flushImmediately() {
    if (observer && isActive) {
      const pending = observer.takeRecords();
      if (pending && pending.length > 0) {
        onMutations(pending);
      }
    }
    if (pendingFlush) {
      clearTimeout(pendingFlush);
      pendingFlush = null;
      saveToStorage();
    }
  }

  window.addEventListener('beforeunload', flushImmediately);
  window.addEventListener('pagehide', flushImmediately);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      flushImmediately();
    }
  });

  function saveToStorage(targetKey = storageKey, targetChanges = changes.slice(0, MAX_CHANGES), targetUrl = pageUrl) {
    return new Promise((resolve, reject) => {
      const last = pendingSaveQueue[pendingSaveQueue.length - 1];
      if (last && last.key === targetKey) {
        last.data = targetChanges;
        last.url = targetUrl;
        last.resolvers.push({ resolve, reject });
      } else {
        pendingSaveQueue.push({
          key: targetKey,
          data: targetChanges,
          url: targetUrl,
          resolvers: [{ resolve, reject }]
        });
      }
      if (isSaving) return;

      processSaveQueue();
    });
  }

  function processSaveQueue() {
    if (pendingSaveQueue.length === 0) {
      isSaving = false;
      return;
    }

    isSaving = true;
    const item = pendingSaveQueue.shift();

    chrome.storage.local.set({ [item.key]: item.data }, () => {
      const err = chrome.runtime.lastError;
      if (err) {
        log('Save failed:', err.message);
        item.resolvers.forEach(r => r.reject(new Error(err.message)));
      } else {
        log(`Saved ${item.data.length} changes for ${item.url}`);
        item.resolvers.forEach(r => r.resolve());
      }

      isSaving = false;
      if (pendingSaveQueue.length > 0) {
        processSaveQueue();
      }
    });
  }

  async function clearAllChanges() {
    clearTimeout(pendingFlush);
    pendingFlush = null;
    changes = [];
    changeIndexByKey.clear();
    ensureGlobalOverrideStylesheet([]);
    document.querySelectorAll('style[data-devtools-persist]').forEach(el => el.remove());
    return new Promise((resolve, reject) => {
      chrome.storage.local.remove(storageKey, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        log('Changes cleared');
        syncBadge();
        resolve();
      });
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  REPLAY ENGINE (WITH MULTI-STAGE RE-ENFORCEMENT)
  // ═══════════════════════════════════════════════════════════════════════════
  async function replayAll(savedChanges) {
    if (!Array.isArray(savedChanges) || savedChanges.length === 0) return 0;

    isReplaying = true;
    try {
      const deduplicated = deduplicateChanges(savedChanges);
      log(`Replaying ${deduplicated.length} unique changes (from ${savedChanges.length} recorded)`);

      // 1. Immediately inject global CSS overrides with !important declarations
      ensureGlobalOverrideStylesheet(deduplicated);

      const groups = {
        stylesheet:    [],
        nodeInserted:  [],
        attribute:     [],
        inlineStyle:   [],
        characterData: [],
        nodeRemoved:   [],
        jsOverride:    []
      };

      for (const change of deduplicated) {
        if (groups[change.type]) {
          groups[change.type].push(change);
        }
      }

      let applied = 0;

      // 2. Stylesheets first — inject <style> elements immediately
      for (const change of groups.stylesheet) {
        try { applyStylesheet(change); applied++; } catch (e) { if (debugMode) console.warn('[DevTools Persist] stylesheet replay failed:', e.message); }
      }

      // 3. DOM structure: nodeInserted (Sequential, needed before attributes/styles apply)
      for (const change of groups.nodeInserted) {
        try { await applySingleChange(change); applied++; } catch (e) { if (debugMode) console.warn('[DevTools Persist] nodeInserted replay failed:', e.message); }
      }

      // 4. Attributes + inline styles in parallel
      const attrAndStyleResults = await Promise.allSettled([
        ...groups.attribute.map(c => applySingleChange(c)),
        ...groups.inlineStyle.map(c => applySingleChange(c))
      ]);
      applied += attrAndStyleResults.filter(r => r.status === 'fulfilled').length;

      // 5. Character data (text changes) in parallel
      const textResults = await Promise.allSettled(
        groups.characterData.map(c => applySingleChange(c))
      );
      applied += textResults.filter(r => r.status === 'fulfilled').length;

      // 6. DOM structure: nodeRemoved (Sequential)
      for (const change of groups.nodeRemoved) {
        try { await applySingleChange(change); applied++; } catch (e) { if (debugMode) console.warn('[DevTools Persist] nodeRemoved replay failed:', e.message); }
      }

      // 7. JS overrides last
      for (const change of groups.jsOverride) {
        try { await applySingleChange(change); applied++; } catch (e) { if (debugMode) console.warn('[DevTools Persist] jsOverride replay failed:', e.message); }
      }

      log(`Replay complete: ${applied}/${deduplicated.length} changes applied`);
      clearTimeout(reEnforceTimer);
      reEnforceTimer = setTimeout(reEnforceSavedChanges, 1000);
      return applied;
    } finally {
      isReplaying = false;
    }
  }

  // ─── Multi-Stage Lifecycle Re-enforcement ─────────────────────────────────
  // Defeats late-running website layout scripts, jQuery, or React hydration
  function reEnforceSavedChanges() {
    if (changes.length === 0) return;
    isReplaying = true;
    try {
      ensureGlobalOverrideStylesheet(changes);

      for (const change of changes) {
        if (change.type === 'inlineStyle') {
          const el = safeQuerySelector(change.selector);
          if (el) {
            if (change.cleared || change.cssText === '') {
              el.removeAttribute('style');
              continue;
            }
            if (change.property && change.value) {
              const cleanVal = String(change.value).replace(/!important/i, '').trim();
              el.style.setProperty(change.property, cleanVal, 'important');
            }
            if (change.properties && typeof change.properties === 'object') {
              for (const [p, v] of Object.entries(change.properties)) {
                el.style.setProperty(p, String(v).replace(/!important/i, '').trim(), 'important');
              }
            }
            if (change.cssText) {
              applyCssWithImportance(el, change.cssText);
            }
          }
        } else if (change.type === 'attribute') {
          const el = safeQuerySelector(change.selector);
          if (el && el.getAttribute(change.attributeName) !== change.newValue) {
            if (change.newValue === null || change.newValue === undefined) {
              el.removeAttribute(change.attributeName);
            } else {
              el.setAttribute(change.attributeName, change.newValue);
            }
          }
        } else if (change.type === 'characterData') {
          const el = safeQuerySelector(change.selector);
          if (el) {
            const childNodes = Array.from(el.childNodes);
            if (typeof change.textNodeIndex === 'number' && childNodes[change.textNodeIndex]?.nodeType === Node.TEXT_NODE) {
              if (childNodes[change.textNodeIndex].nodeValue !== change.newValue) {
                childNodes[change.textNodeIndex].nodeValue = change.newValue;
              }
            }
          }
        }
      }
    } finally {
      isReplaying = false;
    }
  }

  document.addEventListener('DOMContentLoaded', reEnforceSavedChanges);
  window.addEventListener('load', reEnforceSavedChanges);

  function deduplicateChanges(changesArr) {
    const seen = new Map();
    for (const change of changesArr) {
      let key = getChangeKey(change);
      if (!key) {
        // nodeInserted / nodeRemoved: keep all (order matters)
        key = `${change.type}:${Date.now()}:${Math.random()}`;
      }
      seen.set(key, change);
    }
    return Array.from(seen.values());
  }

  function applyStylesheet(change) {
    const escapedId = CSS.escape(String(change.styleId || 'default'));
    let styleEl = null;

    if (typeof change.styleId === 'string' && change.styleId.startsWith('id_')) {
      const domId = change.styleId.slice(3);
      styleEl = safeQuerySelector('#' + CSS.escape(domId));
    }
    if (!styleEl) {
      styleEl = safeQuerySelector(`style[data-devtools-persist="${escapedId}"]`);
    }
    if (!styleEl) {
      const root = document.head || document.documentElement;
      if (!root) return;
      styleEl = document.createElement('style');
      styleEl.setAttribute('data-devtools-persist', String(change.styleId || 'default'));
      root.appendChild(styleEl);
    }
    styleEl.textContent = change.cssText;
    log('Applied stylesheet:', change.styleId);
  }

  function executeScriptInPage(code) {
    return new Promise((resolve, reject) => {
      const root = document.head || document.documentElement;
      if (!root) {
        reject(new Error('Document root is not ready'));
        return;
      }

      let cspError = null;
      let execError = null;

      function onCsp(e) {
        if (
          e &&
          e.blockedURI === 'inline' &&
          typeof e.violatedDirective === 'string' &&
          e.violatedDirective.startsWith('script-src')
        ) {
          cspError = new Error('Blocked by page Content-Security-Policy (script-src)');
        }
      }

      function onWindowError(e) {
        execError = (e && e.error) || new Error((e && e.message) || 'Script execution error');
      }

      document.addEventListener('securitypolicyviolation', onCsp);
      window.addEventListener('error', onWindowError);

      const script = document.createElement('script');
      script.textContent = code;
      script.setAttribute('data-devtools-persist', 'override');
      try {
        root.appendChild(script);
      } catch (e) {
        execError = e;
      } finally {
        script.remove();
      }

      setTimeout(() => {
        document.removeEventListener('securitypolicyviolation', onCsp);
        window.removeEventListener('error', onWindowError);
        if (cspError) reject(cspError);
        else if (execError) reject(execError);
        else resolve();
      }, 0);
    });
  }

  async function applySingleChange(change) {
    switch (change.type) {
      case 'characterData': {
        const el = await waitForElement(change.selector, ELEMENT_WAIT_TIMEOUT);
        if (!el) { log('Could not find element for characterData:', change.selector); return; }
        const childNodes = Array.from(el.childNodes);
        if (typeof change.textNodeIndex === 'number' && childNodes[change.textNodeIndex]?.nodeType === Node.TEXT_NODE) {
          childNodes[change.textNodeIndex].nodeValue = change.newValue;
        } else {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let node;
          let matched = false;
          while ((node = walker.nextNode())) {
            if (node.nodeValue === change.oldValue || node.nodeValue === change.newValue) {
              node.nodeValue = change.newValue;
              matched = true;
              break;
            }
          }
          if (!matched && el.childNodes.length === 0 && change.newValue !== '') {
            el.appendChild(document.createTextNode(change.newValue));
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
        if (change.cleared || change.cssText === '') {
          el.removeAttribute('style');
          break;
        }
        if (change.property && change.value) {
          const cleanVal = String(change.value).replace(/!important/i, '').trim();
          el.style.setProperty(change.property, cleanVal, 'important');
        }
        if (change.properties && typeof change.properties === 'object') {
          for (const [p, v] of Object.entries(change.properties)) {
            el.style.setProperty(p, String(v).replace(/!important/i, '').trim(), 'important');
          }
        }
        if (change.cssText) {
          applyCssWithImportance(el, change.cssText);
        }
        break;
      }

      case 'nodeInserted': {
        const parent = await waitForElement(change.parentSelector, ELEMENT_WAIT_TIMEOUT);
        if (!parent) { log('Could not find parent for nodeInserted:', change.parentSelector); return; }

        const template = document.createElement('template');
        template.innerHTML = change.outerHTML || '';
        const newNode = template.content.firstElementChild || template.content.firstChild;
        if (!newNode) return;

        if (newNode.setAttribute) {
          newNode.setAttribute('data-devtools-persist', 'restored');
        }

        if (newNode.id) {
          const existing = document.getElementById(newNode.id);
          if (existing && existing.parentNode === parent) return;
        } else if (newNode.nodeType === Node.ELEMENT_NODE) {
          const alreadyRestored = Array.from(parent.children).some(child =>
            child.getAttribute &&
            child.getAttribute('data-devtools-persist') === 'restored' &&
            child.tagName === newNode.tagName &&
            child.textContent === newNode.textContent
          );
          if (alreadyRestored) return;
        }

        const siblings = Array.from(parent.childNodes);
        const targetIndex = typeof change.insertIndex === 'number'
          ? change.insertIndex
          : (typeof change.nextSiblingIndex === 'number' ? change.nextSiblingIndex : null);

        if (targetIndex !== null && targetIndex >= 0 && targetIndex < siblings.length) {
          parent.insertBefore(newNode, siblings[targetIndex]);
        } else {
          parent.appendChild(newNode);
        }
        break;
      }

      case 'nodeRemoved': {
        if (change.selector && change.selector.startsWith('#')) {
          const el = safeQuerySelector(change.selector);
          if (el) el.remove();
        } else if (change.parentSelector) {
          const parent = await waitForElement(change.parentSelector, ELEMENT_WAIT_TIMEOUT);
          if (!parent) break;

          const targetClasses = change.className ? change.className.split(/\s+/).filter(Boolean) : [];
          const candidates = Array.from(parent.children).filter(child => {
            if (change.tagName && child.tagName.toLowerCase() !== change.tagName) return false;
            if (targetClasses.length > 0) {
              const hasAllClasses = child.classList
                ? targetClasses.every(c => child.classList.contains(c))
                : ((child.getAttribute && child.getAttribute('class')) || '').trim() === change.className;
              if (!hasAllClasses) return false;
            }
            if (change.textSample && !(child.textContent || '').includes(change.textSample)) return false;
            return true;
          });

          if (candidates.length === 1) {
            candidates[0].remove();
          } else if (candidates.length > 1 && typeof change.childIndex === 'number' && candidates[change.childIndex]) {
            candidates[change.childIndex].remove();
          } else if (change.selector && !['div', 'p', 'span', 'li', 'a', 'section', 'header', 'footer'].includes(change.selector.toLowerCase())) {
            const el = safeQuerySelector(change.selector, parent);
            if (el && el !== document.body && el !== document.documentElement) el.remove();
          }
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
            await executeScriptInPage(change.code);
          } catch (e) {
            if (debugMode) console.warn('[DevTools Persist] JS override failed:', e.message);
          }
        }
        break;
      }
    }
  }

  // ─── High-performance Unified waitForElement ─────────────────────────────
  function checkPendingElementWaiters() {
    if (pendingElementWaiters.size === 0) {
      if (elementWaitObserver) {
        elementWaitObserver.disconnect();
        elementWaitObserver = null;
      }
      return;
    }

    for (const waiter of Array.from(pendingElementWaiters)) {
      const el = safeQuerySelector(waiter.selector);
      if (el) {
        waiter.cleanup();
        waiter.resolve(el);
      }
    }

    if (pendingElementWaiters.size === 0 && elementWaitObserver) {
      elementWaitObserver.disconnect();
      elementWaitObserver = null;
    }
  }

  function waitForElement(selector, timeout = ELEMENT_WAIT_TIMEOUT) {
    return new Promise((resolve) => {
      if (!selector || typeof selector !== 'string') return resolve(null);

      // Fast check if element already exists
      const existing = safeQuerySelector(selector);
      if (existing) return resolve(existing);

      // Register waiter
      const waiter = { selector, resolve, cleanup: null };

      // STRICT TIMEOUT: Guarantee resolution even if page never mutates
      const timer = setTimeout(() => {
        waiter.cleanup();
        resolve(null);
      }, timeout);

      waiter.cleanup = () => {
        clearTimeout(timer);
        pendingElementWaiters.delete(waiter);
      };

      pendingElementWaiters.add(waiter);

      // Ensure single shared observer is observing
      if (!elementWaitObserver && document.documentElement) {
        elementWaitObserver = new MutationObserver(() => {
          checkPendingElementWaiters();
        });
        elementWaitObserver.observe(document.documentElement, { childList: true, subtree: true });
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════════════
  //  SELECTOR GENERATION (ROBUST AGAINST SIBLING SHIFTS AND ANCESTOR IDs)
  // ═══════════════════════════════════════════════════════════════════════════
  function generateSelector(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
    if (element === document.body) return 'body';
    if (element === document.documentElement) return 'html';

    // 1. Direct unique ID
    if (element.id && typeof element.id === 'string' && element.id.trim()) {
      try {
        const escaped = CSS.escape(element.id.trim());
        if (document.querySelectorAll('#' + escaped).length === 1 && document.querySelector('#' + escaped) === element) {
          return '#' + escaped;
        }
      } catch { /* ignore */ }
    }

    const parts = [];
    let el = element;

    while (el && el !== document.documentElement && el.nodeType === Node.ELEMENT_NODE) {
      let seg = el.tagName.toLowerCase();

      // Check if current ancestor el has a unique ID and candidate path is unique
      if (el !== element && el.id && typeof el.id === 'string' && el.id.trim()) {
        try {
          const escaped = CSS.escape(el.id.trim());
          if (document.querySelectorAll('#' + escaped).length === 1) {
            parts.unshift('#' + escaped);
            const candidate = parts.join(' > ');
            if (document.querySelectorAll(candidate).length === 1 && document.querySelector(candidate) === element) {
              return candidate;
            }
            parts.shift(); // Not unique yet; continue up the tree
          }
        } catch { /* ignore */ }
      }

      // Include primary class if present to increase specificity and resilience
      if (el.classList && el.classList.length > 0) {
        for (const cls of Array.from(el.classList)) {
          if (!cls || cls.length < 2 || cls.startsWith('__devtools')) continue;
          try {
            seg += '.' + CSS.escape(cls);
            break;
          } catch { /* ignore */ }
        }
      }

      const parent = el.parentNode;
      if (parent && parent.children) {
        const sameTag = Array.from(parent.children).filter(c => c.tagName === el.tagName);
        const idx = sameTag.indexOf(el) + 1;
        seg += `:nth-of-type(${idx})`;
      }

      parts.unshift(seg);
      el = el.parentNode;
    }

    return parts.length > 0 ? parts.join(' > ') : null;
  }

  // ─── Boot — runs at document_start ────────────────────────────────────────
  fastInit();

})();
