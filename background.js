/**
 * background.js — Service Worker
 * Handles keyboard shortcuts, tab events, and cross-script messaging.
 */

// Listen for keyboard shortcut (Cmd/Ctrl+Shift+D)
chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'toggle-extension') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !isValidUrl(tab.url)) return;

    try {
      const response = await chrome.tabs.sendMessage(tab.id, { action: 'toggle' });
      if (response) {
        chrome.action.setBadgeText({
          text: response.isActive ? 'ON' : '',
          tabId: tab.id
        });
        chrome.action.setBadgeBackgroundColor({ color: '#0A84FF', tabId: tab.id });
      }
    } catch (e) {
      // Content script not yet injected — inject it
      await injectContentScript(tab.id);
    }
  }
});

// Update badge when a tab navigates
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    chrome.action.setBadgeText({ text: '', tabId });
  }
});

// Inject content script dynamically (for tabs opened before extension install)
async function injectContentScript(tabId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['contentScript.js']
    });
  } catch (e) {
    // Content script already injected or cannot be injected, ignore to prevent console warnings
  }
}

function isValidUrl(url) {
  return url && /^(https?|file):\/\//.test(url);
}

// Handle messages from popup that need background-level access
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === 'injectScript') {
    chrome.tabs.get(msg.tabId, (tab) => {
      if (chrome.runtime.lastError || !isValidUrl(tab?.url)) {
        sendResponse({ success: false, error: 'Invalid tab' });
        return;
      }
      injectContentScript(msg.tabId).then(() => {
        sendResponse({ success: true });
      });
    });
    return true; // async response
  }
});
