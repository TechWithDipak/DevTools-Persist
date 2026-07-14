/**
 * popup.js — Extension Popup Controller
 *
 * CRITICAL RULES (from hard-won debugging):
 * 1. Use ONLY callback-style chrome APIs here, NOT async/await at top level.
 *    Any silent exception before button listeners are attached = dead buttons.
 * 2. Attach ALL button listeners FIRST (synchronously in DOMContentLoaded).
 * 3. Async work (tab queries, messaging) happens AFTER buttons are live.
 * 4. Always handle chrome.runtime.lastError in every callback.
 * 5. sendMessage callbacks must check lastError before reading response.
 */

document.addEventListener('DOMContentLoaded', function () {

  // ─── DOM refs ──────────────────────────────────────────────────────────
  const toggle       = document.getElementById('track-toggle');
  const toggleWrap   = document.getElementById('toggle-wrap');
  const saveBtn      = document.getElementById('save-btn');
  const clearBtn     = document.getElementById('clear-btn');
  const refreshBtn   = document.getElementById('refresh-btn');
  const devToggleBtn = document.getElementById('dev-toggle-btn');
  const devPanel     = document.getElementById('dev-panel');
  const devChevron   = document.getElementById('dev-chevron');
  const debugToggle  = document.getElementById('debug-toggle');
  const jsCodeArea   = document.getElementById('js-code');
  const injectJsBtn  = document.getElementById('inject-js-btn');
  const exportBtn    = document.getElementById('export-btn');
  const importBtn    = document.getElementById('import-btn');
  const importFile   = document.getElementById('import-file');
  const changesList  = document.getElementById('changes-list');
  const emptyState   = document.getElementById('empty-state');
  const statusBadge  = document.getElementById('status-badge');
  const statusDot    = document.getElementById('status-dot');
  const statusLabel  = document.getElementById('status-label');
  const urlText      = document.getElementById('url-text');
  const statChanges  = document.getElementById('stat-changes');
  const statSize     = document.getElementById('stat-size');
  const statStatus   = document.getElementById('stat-status');
  const restrictedNotice = document.getElementById('restricted-notice');
  const mainContent  = document.getElementById('main-content');
  const toastContainer = document.getElementById('toast-container');

  // ─── State ─────────────────────────────────────────────────────────────
  let currentTabId  = null;
  let currentTabUrl = null;
  let isReady       = false; // content script is reachable

  // ═══════════════════════════════════════════════════════════════════════
  //  STEP 1: Attach all button listeners SYNCHRONOUSLY (before any async)
  // ═══════════════════════════════════════════════════════════════════════

  // Toggle tracking
  toggleWrap.addEventListener('click', function (e) {
    // Clicking the label fires twice — use only the checkbox change
  });

  toggle.addEventListener('change', function () {
    if (!isReady) {
      toggle.checked = !toggle.checked; // revert
      showToast('Extension not ready on this page', 'warning');
      return;
    }
    sendToContent({ action: 'toggle' }, function (resp) {
      if (!resp) { showToast('No response from page', 'error'); return; }
      updateStatus(resp.isActive, resp.changesCount);
    });
  });

  // Save snapshot
  saveBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    saveBtn.textContent = 'Saving…';
    saveBtn.disabled = true;
    sendToContent({ action: 'saveSnapshot' }, function (resp) {
      saveBtn.innerHTML = getSaveIcon() + ' Save Snapshot';
      saveBtn.disabled = false;
      if (!resp || !resp.success) {
        showToast('Save failed', 'error');
        return;
      }
      showToast('Snapshot saved — ' + resp.changesCount + ' change' + (resp.changesCount !== 1 ? 's' : ''), 'success');
      refreshChangesList();
      refreshStats();
    });
  });

  // Clear changes
  clearBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    if (!confirm('Clear all saved changes for this page? This cannot be undone.')) return;
    sendToContent({ action: 'clearChanges' }, function (resp) {
      if (!resp || !resp.success) { showToast('Clear failed', 'error'); return; }
      showToast('All changes cleared', 'success');
      statChanges.textContent = '0';
      statStatus.textContent = 'Clean';
      renderChangesList([]);
      refreshStats();
    });
  });

  // Refresh changes list
  refreshBtn.addEventListener('click', function () {
    refreshChangesList();
    refreshStats();
  });

  // Developer panel toggle
  devToggleBtn.addEventListener('click', function () {
    const isOpen = devPanel.style.display !== 'none';
    devPanel.style.display = isOpen ? 'none' : 'block';
    devChevron.classList.toggle('open', !isOpen);
    devToggleBtn.setAttribute('aria-expanded', String(!isOpen));
  });

  // Debug toggle
  debugToggle.addEventListener('change', function () {
    if (!isReady) return;
    sendToContent({ action: 'setDebug', enabled: debugToggle.checked }, null);
  });

  // Inject JS
  injectJsBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    const code = jsCodeArea.value.trim();
    if (!code) { showToast('No code to inject', 'warning'); return; }
    injectJsBtn.textContent = 'Injecting…';
    injectJsBtn.disabled = true;
    sendToContent({ action: 'injectJS', code: code, label: 'Custom Override' }, function (resp) {
      injectJsBtn.textContent = 'Inject & Save';
      injectJsBtn.disabled = false;
      if (!resp || !resp.success) {
        showToast('Injection failed: ' + (resp && resp.error ? resp.error : 'unknown error'), 'error');
        return;
      }
      showToast('JS injected & saved', 'success');
      jsCodeArea.value = '';
      refreshChangesList();
    });
  });

  // Export JSON
  exportBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    sendToContent({ action: 'exportChanges' }, function (resp) {
      if (!resp || !resp.json) { showToast('Export failed', 'error'); return; }
      const blob = new Blob([resp.json], { type: 'application/json' });
      const url  = URL.createObjectURL(blob);
      const a    = document.createElement('a');
      a.href     = url;
      a.download = 'devtools-persist-' + Date.now() + '.json';
      a.click();
      URL.revokeObjectURL(url);
      showToast('Exported successfully', 'success');
    });
  });

  // Import JSON
  importBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    importFile.click();
  });

  importFile.addEventListener('change', function () {
    const file = importFile.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (e) {
      sendToContent({ action: 'importChanges', json: e.target.result }, function (resp) {
        if (!resp || !resp.success) {
          showToast('Import failed: ' + (resp && resp.error ? resp.error : 'bad format'), 'error');
          return;
        }
        showToast('Imported ' + resp.count + ' changes', 'success');
        refreshChangesList();
        refreshStats();
      });
    };
    reader.readAsText(file);
    importFile.value = ''; // reset so same file can be re-imported
  });

  // ═══════════════════════════════════════════════════════════════════════
  //  STEP 2: Query active tab and connect to content script
  // ═══════════════════════════════════════════════════════════════════════
  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    if (chrome.runtime.lastError || !tabs || !tabs.length) {
      showRestrictedState('Could not query active tab');
      return;
    }

    const tab = tabs[0];
    currentTabId = tab.id;

    // Check if URL is valid for extension operation
    if (!tab.url || !/^(https?|file):\/\//.test(tab.url)) {
      showRestrictedState(tab.url || 'browser internal page');
      return;
    }

    currentTabUrl = tab.url;
    // Shorten URL for display
    try {
      const u = new URL(tab.url);
      urlText.textContent = u.hostname + (u.pathname !== '/' ? u.pathname : '');
    } catch {
      urlText.textContent = tab.url;
    }

    // Try to get state from content script
    attemptConnect();
  });

  // ─── Connection logic ─────────────────────────────────────────────────
  function attemptConnect() {
    sendToContent({ action: 'getState' }, function (resp) {
      if (!resp) {
        // Content script not yet responding — try injecting it
        chrome.runtime.sendMessage({ action: 'injectScript', tabId: currentTabId }, function () {
          if (chrome.runtime.lastError) { /* ignore */ }
          // Retry once after a brief delay
          setTimeout(function () {
            sendToContent({ action: 'getState' }, function (resp2) {
              if (!resp2) {
                showRestrictedState('Could not connect to page. Please refresh the tab.');
                return;
              }
              isReady = true;
              applyInitialState(resp2);
            });
          }, 350);
        });
        return;
      }
      isReady = true;
      applyInitialState(resp);
    });
  }

  function applyInitialState(resp) {
    updateStatus(resp.isActive, resp.changesCount);
    toggle.checked = resp.isActive;
    refreshChangesList();
    refreshStats();
  }

  // ─── Helpers ──────────────────────────────────────────────────────────

  function showRestrictedState(reason) {
    restrictedNotice.style.display = 'flex';
    mainContent.style.opacity = '0.5';
    mainContent.style.pointerEvents = 'none';
    urlText.textContent = reason || 'Restricted page';
    statStatus.textContent = 'N/A';
  }

  function updateStatus(active, count) {
    toggle.checked = active;
    statusBadge.classList.toggle('active', active);
    statusLabel.textContent = active ? 'Active' : 'Inactive';
    statChanges.textContent = count || '0';
    statStatus.textContent  = active ? 'Tracking' : 'Paused';

    const sublabel = document.getElementById('track-sublabel');
    if (sublabel) {
      sublabel.textContent = active ? 'Monitoring DOM & CSS edits…' : 'Monitor DOM & CSS edits';
    }
  }

  function refreshChangesList() {
    if (!isReady) return;
    sendToContent({ action: 'getChanges' }, function (resp) {
      if (!resp) return;
      renderChangesList(resp.changes || []);
      statChanges.textContent = (resp.changes || []).length;
    });
  }

  function refreshStats() {
    if (!currentTabUrl) return;
    const key = 'devtools_persist_' + currentTabUrl;
    chrome.storage.local.getBytesInUse(null, function (bytes) {
      if (chrome.runtime.lastError) return;
      statSize.textContent = formatBytes(bytes);
    });
  }

  function renderChangesList(changes) {
    changesList.innerHTML = '';

    if (!changes || changes.length === 0) {
      changesList.appendChild(emptyState);
      return;
    }

    // Show most recent 30 changes, newest first
    const visible = changes.slice(-30).reverse();
    visible.forEach(function (change, i) {
      const realIndex = changes.length - 1 - i;
      const item = document.createElement('div');
      item.className = 'change-item';

      const badge = document.createElement('span');
      badge.className = 'change-type-badge badge-' + change.type;
      badge.textContent = labelForType(change.type);

      const info = document.createElement('div');
      info.className = 'change-info';

      const selector = document.createElement('span');
      selector.className = 'change-selector';
      selector.title = change.selector || change.styleId || change.label || '';
      selector.textContent = truncate(change.selector || change.styleId || change.label || '(unknown)', 28);

      const time = document.createElement('span');
      time.className = 'change-time';
      time.textContent = change.timestamp ? timeAgo(change.timestamp) : '';

      info.appendChild(selector);
      info.appendChild(time);

      const delBtn = document.createElement('button');
      delBtn.className = 'change-delete-btn';
      delBtn.title = 'Delete this change';
      delBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none"><line x1="18" y1="6" x2="6" y2="18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/><line x1="6" y1="6" x2="18" y2="18" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>';
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        sendToContent({ action: 'deleteChange', index: realIndex }, function (resp) {
          if (resp && resp.success) {
            item.style.opacity = '0';
            item.style.transform = 'translateX(10px)';
            item.style.transition = 'all 0.15s ease';
            setTimeout(function () { refreshChangesList(); }, 150);
          }
        });
      });

      item.appendChild(badge);
      item.appendChild(info);
      item.appendChild(delBtn);
      changesList.appendChild(item);
    });
  }

  // ─── Messaging helper ──────────────────────────────────────────────────
  /**
   * Send a message to the content script on the current tab.
   * Always handles lastError before calling the callback.
   */
  function sendToContent(msg, callback) {
    if (!currentTabId) {
      if (callback) callback(null);
      return;
    }
    chrome.tabs.sendMessage(currentTabId, msg, function (response) {
      if (chrome.runtime.lastError) {
        // Silently handle — content script not ready
        if (callback) callback(null);
        return;
      }
      if (callback) callback(response);
    });
  }

  // ─── Toast system ──────────────────────────────────────────────────────
  function showToast(message, type) {
    const toast = document.createElement('div');
    toast.className = 'toast ' + (type || '');

    // Prefix a contextual icon for visual scanning
    const icons = {
      success: '✓',
      error:   '✕',
      warning: '⚠'
    };
    const icon = icons[type];
    if (icon) {
      const iconSpan = document.createElement('span');
      iconSpan.style.cssText = 'font-weight:800;font-size:11px;opacity:0.9';
      iconSpan.textContent = icon;
      toast.appendChild(iconSpan);
    }

    const text = document.createElement('span');
    text.textContent = message;
    toast.appendChild(text);

    toastContainer.appendChild(toast);

    setTimeout(function () {
      toast.style.animation = 'toast-out 200ms ease forwards';
      setTimeout(function () {
        if (toast.parentNode) toast.parentNode.removeChild(toast);
      }, 200);
    }, 2500);
  }

  // ─── Utilities ────────────────────────────────────────────────────────
  function labelForType(type) {
    const map = {
      characterData: 'Text',
      attribute:     'Attr',
      inlineStyle:   'Style',
      nodeInserted:  'Added',
      nodeRemoved:   'Removed',
      stylesheet:    'CSS',
      jsOverride:    'JS'
    };
    return map[type] || type;
  }

  function truncate(str, max) {
    if (!str) return '';
    return str.length > max ? '…' + str.slice(-(max - 1)) : str;
  }

  function timeAgo(ts) {
    const diff = Date.now() - ts;
    if (diff < 60000)  return Math.round(diff / 1000) + 's ago';
    if (diff < 3600000) return Math.round(diff / 60000) + 'm ago';
    if (diff < 86400000) return Math.round(diff / 3600000) + 'h ago';
    return new Date(ts).toLocaleDateString();
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function getSaveIcon() {
    return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none"><path d="M19 21H5a2 2 0 01-2-2V5a2 2 0 012-2h11l5 5v11a2 2 0 01-2 2z" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><polyline points="17 21 17 13 7 13 7 21" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><polyline points="7 3 7 8 15 8" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
  }

});
