/**
 * popup.js — Extension Popup Controller
 *
 * Uses callback-style chrome APIs and attaches all UI listeners synchronously
 * on DOMContentLoaded so controls never stall if tab messaging fails.
 */

document.addEventListener('DOMContentLoaded', function () {
  // ─── DOM refs ───────────────────────────────────────────────────────────
  const toggle            = document.getElementById('track-toggle');
  const saveBtn           = document.getElementById('save-btn');
  const saveBtnLabel      = saveBtn.querySelector('.btn-label');
  const clearBtn          = document.getElementById('clear-btn');
  const clearConfirmGroup = document.getElementById('clear-confirm-group');
  const confirmClearBtn   = document.getElementById('confirm-clear-btn');
  const cancelClearBtn    = document.getElementById('cancel-clear-btn');
  const devToggleBtn      = document.getElementById('dev-toggle-btn');
  const devPanel          = document.getElementById('dev-panel');
  const devChevron        = document.getElementById('dev-chevron');
  const debugToggle       = document.getElementById('debug-toggle');
  const jsCodeArea        = document.getElementById('js-code');
  const injectJsBtn       = document.getElementById('inject-js-btn');
  const injectJsLabel     = injectJsBtn.querySelector('.btn-label');
  const exportBtn         = document.getElementById('export-btn');
  const importBtn         = document.getElementById('import-btn');
  const importFile        = document.getElementById('import-file');
  const changesList       = document.getElementById('changes-list');
  const emptyState        = document.getElementById('empty-state');
  const statusLabel       = document.getElementById('status-label');
  const urlText           = document.getElementById('url-text');
  const statChanges       = document.getElementById('stat-changes');
  const statSize          = document.getElementById('stat-size');
  const restrictedNotice  = document.getElementById('restricted-notice');
  const restrictedText    = document.getElementById('restricted-text');
  const mainContent       = document.getElementById('main-content');
  const toastContainer    = document.getElementById('toast-container');
  const shortcutKbd       = document.getElementById('shortcut-kbd');

  // ─── State ──────────────────────────────────────────────────────────────
  let currentTabId     = null;
  let currentTabUrl    = null;
  let isReady          = false;
  let isDeleting       = false;
  let clearResetTimer  = null;

  // Platform-accurate keyboard shortcut hint
  const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
  if (shortcutKbd) {
    shortcutKbd.textContent = isMac ? '⌘⇧D' : 'Ctrl+Shift+D';
  }

  // ════════════════════════════════════════════════════════════════════════
  //  STEP 1: Attach all listeners synchronously
  // ════════════════════════════════════════════════════════════════════════

  toggle.addEventListener('change', function () {
    if (!isReady) {
      toggle.checked = !toggle.checked;
      showToast('Extension not ready on this page', 'warning');
      return;
    }
    sendToContent({ action: 'toggle' }, function (resp) {
      if (!resp) {
        toggle.checked = !toggle.checked;
        showToast('No response from page', 'error');
        return;
      }
      updateStatus(resp.isActive, resp.changesCount);
      syncExtensionBadge(resp.isActive, resp.changesCount);
    });
  });

  saveBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    saveBtnLabel.textContent = 'Saving…';
    saveBtn.disabled = true;
    sendToContent({ action: 'saveSnapshot' }, function (resp) {
      saveBtnLabel.textContent = 'Save Snapshot';
      saveBtn.disabled = false;
      if (!resp || !resp.success) {
        showToast('Save failed', 'error');
        return;
      }
      showToast('Saved ' + resp.changesCount + ' change' + (resp.changesCount !== 1 ? 's' : ''), 'success');
      refreshChangesList();
      refreshStats();
      syncExtensionBadge(toggle.checked, resp.changesCount);
    });
  });

  // Inline two-step clear confirmation (avoids native confirm() closing popup)
  clearBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    showClearConfirm(true);
  });

  cancelClearBtn.addEventListener('click', function () {
    showClearConfirm(false);
  });

  confirmClearBtn.addEventListener('click', function () {
    showClearConfirm(false);
    if (!isReady) return;
    sendToContent({ action: 'clearChanges' }, function (resp) {
      if (!resp || !resp.success) { showToast('Clear failed', 'error'); return; }
      showToast('All changes cleared', 'success');
      statChanges.textContent = '0';
      renderChangesList([]);
      refreshStats();
      syncExtensionBadge(toggle.checked, 0);
    });
  });

  devToggleBtn.addEventListener('click', function () {
    const isHidden = devPanel.hidden;
    devPanel.hidden = !isHidden;
    devChevron.classList.toggle('open', isHidden);
    devToggleBtn.setAttribute('aria-expanded', String(isHidden));
  });

  debugToggle.addEventListener('change', function () {
    if (!isReady) return;
    sendToContent({ action: 'setDebug', enabled: debugToggle.checked }, function (resp) {
      if (!resp || !resp.success) {
        debugToggle.checked = !debugToggle.checked;
      }
    });
  });

  injectJsBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    const code = jsCodeArea.value.trim();
    if (!code) { showToast('No code to run', 'warning'); return; }
    injectJsLabel.textContent = 'Running…';
    injectJsBtn.disabled = true;
    sendToContent({ action: 'injectJS', code: code, label: 'Custom Override' }, function (resp) {
      injectJsLabel.textContent = 'Run & Save';
      injectJsBtn.disabled = false;
      if (!resp || !resp.success) {
        showToast('Failed: ' + (resp && resp.error ? resp.error : 'unknown error'), 'error');
        return;
      }
      showToast('JS applied & saved', 'success');
      jsCodeArea.value = '';
      refreshChangesList();
      refreshStats();
      if (typeof resp.changesCount === 'number') {
        syncExtensionBadge(toggle.checked, resp.changesCount);
      }
    });
  });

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
      showToast('Exported JSON', 'success');
    });
  });

  importBtn.addEventListener('click', function () {
    if (!isReady) { showToast('Not available on this page', 'warning'); return; }
    importFile.click();
  });

  importFile.addEventListener('change', function () {
    const file = importFile.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (e) {
      try {
        const parsed = JSON.parse(e.target.result);
        if (!parsed || !Array.isArray(parsed.changes)) {
          showToast('Import failed: invalid JSON structure', 'error');
          return;
        }
      } catch {
        showToast('Import failed: malformed JSON', 'error');
        return;
      }
      sendToContent({ action: 'importChanges', json: e.target.result }, function (resp) {
        if (!resp || !resp.success) {
          showToast('Import failed: ' + (resp && resp.error ? resp.error : 'bad format'), 'error');
          return;
        }
        showToast('Imported ' + resp.count + ' change' + (resp.count !== 1 ? 's' : ''), 'success');
        refreshChangesList();
        refreshStats();
        syncExtensionBadge(toggle.checked, resp.count);
      });
    };
    reader.readAsText(file);
    importFile.value = '';
  });

  // ════════════════════════════════════════════════════════════════════════
  //  STEP 2: Query active tab and connect to content script
  // ════════════════════════════════════════════════════════════════════════
  chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
    if (chrome.runtime.lastError || !tabs || !tabs.length) {
      showRestrictedState('Could not query active tab');
      return;
    }

    const tab = tabs[0];
    currentTabId = tab.id;

    if (!tab.url || !/^(https?|file):\/\//.test(tab.url)) {
      showRestrictedState('Unavailable on browser internal pages');
      return;
    }

    currentTabUrl = normalizeUrl(tab.url);
    try {
      const u = new URL(tab.url);
      const displayUrl = u.protocol === 'file:'
        ? u.pathname
        : u.hostname + (u.pathname !== '/' ? u.pathname : '');
      urlText.textContent = displayUrl;
      urlText.title = tab.url;
    } catch {
      urlText.textContent = tab.url;
      urlText.title = tab.url;
    }

    attemptConnect();
  });

  function attemptConnect() {
    sendToContent({ action: 'getState' }, function (resp) {
      if (!resp) {
        chrome.runtime.sendMessage({ action: 'injectScript', tabId: currentTabId }, function () {
          if (chrome.runtime.lastError) { /* ignore */ }
          setTimeout(function () {
            sendToContent({ action: 'getState' }, function (resp2) {
              if (!resp2) {
                showRestrictedState('Could not connect to page. Reload the tab and try again.');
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
    debugToggle.checked = Boolean(resp.debugMode);
    refreshChangesList();
    refreshStats();
  }

  // ─── Helpers ────────────────────────────────────────────────────────────

  function showClearConfirm(show) {
    clearTimeout(clearResetTimer);
    clearBtn.hidden = show;
    saveBtn.hidden = show;
    clearConfirmGroup.hidden = !show;
    if (show) {
      clearResetTimer = setTimeout(function () {
        showClearConfirm(false);
      }, 4000);
    }
  }

  function showRestrictedState(reason) {
    restrictedNotice.hidden = false;
    if (restrictedText && reason) {
      restrictedText.textContent = reason;
    }
    mainContent.classList.add('disabled');
    mainContent.inert = true;
    mainContent.querySelectorAll('button, input, textarea').forEach(function (el) {
      el.disabled = true;
    });
    if (!urlText.textContent || urlText.textContent === 'Loading…') {
      urlText.textContent = 'Restricted page';
    }
  }

  function updateStatus(active, count) {
    toggle.checked = Boolean(active);
    statusLabel.textContent = active ? 'Recording' : 'Paused';
    statusLabel.classList.toggle('active', Boolean(active));
    statChanges.textContent = String(count || 0);
  }

  function syncExtensionBadge(isActive, count) {
    if (!currentTabId) return;
    chrome.runtime.sendMessage({
      action: 'updateBadge',
      tabId: currentTabId,
      isActive: Boolean(isActive),
      count: count || 0
    }, function () {
      if (chrome.runtime.lastError) { /* ignore */ }
    });
  }

  function refreshChangesList() {
    if (!isReady) return;
    sendToContent({ action: 'getChanges' }, function (resp) {
      if (!resp) return;
      const list = resp.changes || [];
      renderChangesList(list);
      statChanges.textContent = String(list.length);
    });
  }

  function refreshStats() {
    if (!currentTabUrl) return;
    const key = 'devtools_persist_' + currentTabUrl;
    chrome.storage.local.getBytesInUse(key, function (bytes) {
      if (chrome.runtime.lastError) return;
      statSize.textContent = formatBytes(bytes);
    });
  }

  function createDeleteIcon() {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');

    const line1 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line1.setAttribute('x1', '18');
    line1.setAttribute('y1', '6');
    line1.setAttribute('x2', '6');
    line1.setAttribute('y2', '18');
    line1.setAttribute('stroke', 'currentColor');
    line1.setAttribute('stroke-width', '2');
    line1.setAttribute('stroke-linecap', 'round');

    const line2 = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    line2.setAttribute('x1', '6');
    line2.setAttribute('y1', '6');
    line2.setAttribute('x2', '18');
    line2.setAttribute('y2', '18');
    line2.setAttribute('stroke', 'currentColor');
    line2.setAttribute('stroke-width', '2');
    line2.setAttribute('stroke-linecap', 'round');

    svg.appendChild(line1);
    svg.appendChild(line2);
    return svg;
  }

  function describeChange(change) {
    if (change.type === 'inlineStyle') {
      if (change.cleared || change.cssText === '') return 'style cleared';
      if (change.property && change.value) return change.property + ': ' + change.value;
      return change.cssText || '';
    }
    if (change.type === 'characterData') {
      return change.newValue ? '"' + change.newValue + '"' : 'text cleared';
    }
    if (change.type === 'attribute') {
      return change.attributeName + (change.newValue != null ? '=' + change.newValue : ' removed');
    }
    if (change.type === 'jsOverride') {
      return change.code || '';
    }
    if (change.type === 'nodeRemoved') {
      return change.tagName ? 'removed <' + change.tagName + '>' : 'element removed';
    }
    if (change.type === 'nodeInserted') {
      return 'element inserted';
    }
    return '';
  }

  function renderChangesList(changes) {
    while (changesList.firstChild) {
      changesList.removeChild(changesList.firstChild);
    }

    if (!changes || changes.length === 0) {
      changesList.appendChild(emptyState);
      return;
    }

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
      const targetName = change.selector || change.parentSelector || change.styleId || change.label || '(unknown)';
      selector.title = targetName;
      selector.textContent = truncate(targetName, 32);

      const meta = document.createElement('div');
      meta.className = 'change-meta';

      const detail = describeChange(change);
      if (detail) {
        const detailSpan = document.createElement('span');
        detailSpan.className = 'change-detail';
        detailSpan.title = detail;
        detailSpan.textContent = detail;
        meta.appendChild(detailSpan);
      }

      if (change.timestamp) {
        const timeSpan = document.createElement('span');
        timeSpan.textContent = (detail ? '· ' : '') + timeAgo(change.timestamp);
        meta.appendChild(timeSpan);
      }

      info.appendChild(selector);
      info.appendChild(meta);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'change-delete-btn';
      delBtn.title = 'Delete this change';
      delBtn.setAttribute('aria-label', 'Delete ' + labelForType(change.type) + ' change on ' + targetName);
      delBtn.appendChild(createDeleteIcon());
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (isDeleting) return;
        isDeleting = true;
        changesList.querySelectorAll('.change-delete-btn').forEach(function (btn) {
          btn.disabled = true;
        });

        sendToContent({ action: 'deleteChange', index: realIndex }, function (resp) {
          isDeleting = false;
          if (!resp || !resp.success) {
            showToast('Failed to delete change', 'error');
            refreshChangesList();
            return;
          }
          refreshChangesList();
          refreshStats();
          syncExtensionBadge(toggle.checked, resp.changesCount);
        });
      });

      item.appendChild(badge);
      item.appendChild(info);
      item.appendChild(delBtn);
      changesList.appendChild(item);
    });
  }

  function sendToContent(msg, callback) {
    if (!currentTabId) {
      if (callback) callback(null);
      return;
    }
    chrome.tabs.sendMessage(currentTabId, msg, function (response) {
      if (chrome.runtime.lastError) {
        if (callback) callback(null);
        return;
      }
      if (callback) callback(response);
    });
  }

  function showToast(message, type) {
    const toast = document.createElement('div');
    toast.className = 'toast ' + (type || '');
    toast.textContent = message;
    toastContainer.appendChild(toast);

    setTimeout(function () {
      if (toast.parentNode) toast.parentNode.removeChild(toast);
    }, 2400);
  }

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
    if (diff < 60000) return Math.max(0, Math.round(diff / 1000)) + 's ago';
    if (diff < 3600000) return Math.round(diff / 60000) + 'm ago';
    if (diff < 86400000) return Math.round(diff / 3600000) + 'h ago';
    return new Date(ts).toLocaleDateString();
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function normalizeUrl(url) {
    if (!url || typeof url !== 'string') return '';
    try {
      const u = new URL(url);
      u.hash = '';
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
});
