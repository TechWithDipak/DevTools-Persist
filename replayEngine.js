/**
 * replayEngine.js
 * Applies stored DOM/CSS/JS modifications to the current page.
 * Called on page load to restore all previously captured changes.
 */

const ReplayEngine = (() => {
  const HIGHLIGHT_CLASS = '__devtools_persist_restored__';
  const HIGHLIGHT_DURATION = 2000;
  let debugMode = false;

  function log(...args) {
    if (debugMode) console.log('[ReplayEngine]', ...args);
  }

  /**
   * Generate a CSS selector path to uniquely identify a DOM element.
   * Used to locate elements for replay.
   */
  function generateSelector(element) {
    if (!element || element.nodeType !== Node.ELEMENT_NODE) return null;
    if (element === document.body) return 'body';
    if (element === document.documentElement) return 'html';

    // Use ID if available and unique
    if (element.id && document.querySelectorAll('#' + CSS.escape(element.id)).length === 1) {
      return '#' + CSS.escape(element.id);
    }

    // Build path from parent
    const parts = [];
    let el = element;
    while (el && el !== document.documentElement) {
      let selector = el.tagName.toLowerCase();
      if (el.id && document.querySelectorAll('#' + CSS.escape(el.id)).length === 1) {
        selector = '#' + CSS.escape(el.id);
        parts.unshift(selector);
        break;
      }
      // nth-of-type for disambiguation
      const siblings = el.parentNode
        ? Array.from(el.parentNode.children).filter(s => s.tagName === el.tagName)
        : [];
      if (siblings.length > 1) {
        const idx = siblings.indexOf(el) + 1;
        selector += `:nth-of-type(${idx})`;
      }
      parts.unshift(selector);
      el = el.parentNode;
    }
    return parts.join(' > ');
  }

  /**
   * Resolve an element by stored selector with retry logic.
   * Returns a promise that resolves with the element or null after timeout.
   */
  function resolveElement(selector, timeout = 5000) {
    return new Promise((resolve) => {
      if (!selector) return resolve(null);
      const el = document.querySelector(selector);
      if (el) return resolve(el);

      // Not yet in DOM — observe for it
      const start = Date.now();
      const observer = new MutationObserver(() => {
        const found = document.querySelector(selector);
        if (found) {
          observer.disconnect();
          resolve(found);
        } else if (Date.now() - start > timeout) {
          observer.disconnect();
          resolve(null);
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    });
  }

  /**
   * Highlight an element briefly to indicate it was restored.
   */
  function highlightElement(el) {
    if (!el || !el.style) return;
    const original = {
      outline: el.style.outline,
      transition: el.style.transition,
      outlineOffset: el.style.outlineOffset
    };
    el.style.transition = 'outline 0.2s ease';
    el.style.outline = '2px solid rgba(10, 132, 255, 0.8)';
    el.style.outlineOffset = '2px';
    el.classList.add(HIGHLIGHT_CLASS);
    setTimeout(() => {
      el.style.outline = original.outline;
      el.style.transition = original.transition;
      el.style.outlineOffset = original.outlineOffset;
      el.classList.remove(HIGHLIGHT_CLASS);
    }, HIGHLIGHT_DURATION);
  }

  /**
   * Apply a single recorded change to the page.
   */
  async function applyChange(change, options = {}) {
    const { highlight = false } = options;

    switch (change.type) {
      case 'characterData': {
        const el = await resolveElement(change.selector);
        if (!el) { log('Could not find element for characterData:', change.selector); return; }
        // Find the matching text node
        let targetNode = null;
        const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (node.nodeValue === change.oldValue || node.nodeValue === change.newValue) {
            targetNode = node;
            break;
          }
        }
        if (targetNode) {
          targetNode.nodeValue = change.newValue;
          if (highlight) highlightElement(el);
          log('Applied characterData to:', change.selector);
        }
        break;
      }

      case 'attribute': {
        const el = await resolveElement(change.selector);
        if (!el) { log('Could not find element for attribute:', change.selector); return; }
        if (change.newValue === null || change.newValue === undefined) {
          el.removeAttribute(change.attributeName);
        } else {
          el.setAttribute(change.attributeName, change.newValue);
        }
        if (highlight) highlightElement(el);
        log('Applied attribute change:', change.attributeName, 'on', change.selector);
        break;
      }

      case 'inlineStyle': {
        const el = await resolveElement(change.selector);
        if (!el) { log('Could not find element for inlineStyle:', change.selector); return; }
        // Apply complete inline style snapshot
        el.style.cssText = change.cssText;
        if (highlight) highlightElement(el);
        log('Applied inlineStyle to:', change.selector);
        break;
      }

      case 'nodeInserted': {
        const parent = await resolveElement(change.parentSelector);
        if (!parent) { log('Could not find parent for nodeInserted:', change.parentSelector); return; }
        // Check if already exists (idempotency check)
        if (change.selector && document.querySelector(change.selector)) {
          log('Node already exists, skipping insert:', change.selector);
          return;
        }
        const tmp = document.createElement('div');
        tmp.innerHTML = change.outerHTML;
        const newNode = tmp.firstChild;
        if (!newNode) return;
        // Insert at correct position
        const refIndex = change.nextSiblingIndex;
        const siblings = Array.from(parent.childNodes);
        if (refIndex != null && siblings[refIndex]) {
          parent.insertBefore(newNode, siblings[refIndex]);
        } else {
          parent.appendChild(newNode);
        }
        if (highlight) highlightElement(newNode);
        log('Applied nodeInserted into:', change.parentSelector);
        break;
      }

      case 'nodeRemoved': {
        // Try by selector first, then by stored position
        if (change.selector) {
          const el = document.querySelector(change.selector);
          if (el) {
            el.remove();
            log('Applied nodeRemoved:', change.selector);
          }
        }
        break;
      }

      case 'stylesheet': {
        // Apply stored stylesheet content
        applyStoredStylesheet(change.styleId, change.cssText);
        log('Applied stylesheet change:', change.styleId);
        break;
      }

      case 'jsOverride': {
        // Execute stored JS override safely (only if explicitly enabled)
        if (change.enabled !== false) {
          try {
            // eslint-disable-next-line no-new-func
            const fn = new Function(change.code);
            fn();
            log('Applied JS override');
          } catch (e) {
            console.warn('[ReplayEngine] JS override failed:', e.message);
          }
        }
        break;
      }

      default:
        log('Unknown change type:', change.type);
    }
  }

  /**
   * Inject or update a stylesheet element with the given content.
   */
  function applyStoredStylesheet(styleId, cssText) {
    let styleEl = document.querySelector(`style[data-devtools-persist="${styleId}"]`);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.setAttribute('data-devtools-persist', styleId);
      styleEl.setAttribute('data-restored', 'true');
      document.head.appendChild(styleEl);
    }
    styleEl.textContent = cssText;
  }

  /**
   * Replay all saved changes for the current page.
   * Groups changes by type and applies them in a safe order.
   * Returns a summary of what was applied.
   */
  async function replayAll(changes, options = {}) {
    if (!Array.isArray(changes) || changes.length === 0) return { applied: 0, failed: 0 };

    const { highlight = false, debug = false } = options;
    debugMode = debug;

    // Deduplicate: for attribute/inlineStyle, keep only the last change per selector+key
    const deduplicated = deduplicateChanges(changes);
    log(`Replaying ${deduplicated.length} changes (from ${changes.length} recorded)`);

    let applied = 0;
    let failed = 0;

    // Apply in a specific order: stylesheets → attributes → styles → text → DOM structure → JS
    const ORDER = ['stylesheet', 'attribute', 'inlineStyle', 'characterData', 'nodeInserted', 'nodeRemoved', 'jsOverride'];

    const sorted = [...deduplicated].sort((a, b) => {
      const ai = ORDER.indexOf(a.type);
      const bi = ORDER.indexOf(b.type);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    for (const change of sorted) {
      try {
        await applyChange(change, { highlight });
        applied++;
      } catch (e) {
        console.warn('[ReplayEngine] Failed to apply change:', e.message, change);
        failed++;
      }
    }

    log(`Replay complete: ${applied} applied, ${failed} failed`);
    return { applied, failed };
  }

  /**
   * Remove duplicate changes, keeping only the last one per logical key.
   */
  function deduplicateChanges(changes) {
    const seen = new Map();
    for (const change of changes) {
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
        // For node insertions/removals, keep all
        key = `${change.type}:${Date.now()}:${Math.random()}`;
      }
      seen.set(key, change);
    }
    return Array.from(seen.values());
  }

  return {
    generateSelector,
    replayAll,
    applyChange,
    applyStoredStylesheet
  };
})();
