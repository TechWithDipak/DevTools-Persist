/**
 * background.js — Service Worker
 * Handles keyboard shortcuts, tab events, SPA navigations, and cross-script messaging.
 */

// Shared URL normalizer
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

function isValidUrl(url) {
  return url && /^(https?|file):\/\//.test(url);
}

// Listen for keyboard shortcut (Cmd/Ctrl+Shift+D)
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-extension') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !isValidUrl(tab.url)) return;

    try {
      const response = await chrome.tabs.sendMessage(tab.id, { action: 'toggle' });
      if (response) {
        updateTabBadge(tab.id, response.isActive, response.changesCount);
      }
    } catch (e) {
      // Content script not yet injected — inject it, then toggle
      const injected = await injectContentScript(tab.id);
      if (injected) {
        try {
          const response = await chrome.tabs.sendMessage(tab.id, { action: 'toggle' });
          if (response) {
            updateTabBadge(tab.id, response.isActive, response.changesCount);
          }
        } catch {
          // Tab might have navigated away or rejected messaging
        }
      }
    }
  }
});

// Update badge when a tab navigates or changes URL (including SPAs)
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    // Full navigation started — clear badge until page responds
    chrome.action.setBadgeText({ text: '', tabId });
    return;
  }

  // Handle SPA navigation (pushState/replaceState/hash) when not a full page load
  if (changeInfo.url && isValidUrl(changeInfo.url)) {
    chrome.tabs.sendMessage(tabId, {
      action: 'urlChanged',
      newUrl: changeInfo.url
    }).catch(() => {
      // Script might not be listening yet, ignore
    });
  }
});

function updateTabBadge(tabId, isActive, count) {
  if (isActive) {
    const badgeText = count > 0 ? String(count) : 'ON';
    chrome.action.setBadgeText({ text: badgeText, tabId });
    chrome.action.setBadgeBackgroundColor({ color: '#0A84FF', tabId });
  } else {
    chrome.action.setBadgeText({ text: '', tabId });
  }
}

// Inject content script dynamically (for tabs opened before extension install)
async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['contentScript.js']
    });
    return true;
  } catch (e) {
    // Content script already injected or cannot be injected
    return false;
  }
}

// Handle messages from content script & popup
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'injectScript') {
    chrome.tabs.get(msg.tabId, (tab) => {
      if (chrome.runtime.lastError || !isValidUrl(tab?.url)) {
        sendResponse({ success: false, error: 'Invalid tab' });
        return;
      }
      injectContentScript(msg.tabId).then((success) => {
        sendResponse({ success });
      });
    });
    return true; // async response
  }

  if (msg.action === 'updateBadge') {
    const tabId = sender.tab ? sender.tab.id : msg.tabId;
    if (tabId) {
      updateTabBadge(tabId, msg.isActive, msg.count);
      sendResponse({ success: true });
    } else {
      sendResponse({ success: false, error: 'No tab id' });
    }
    return false;
  }
});
