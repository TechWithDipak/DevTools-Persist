/**
 * storageManager.js
 * Handles all chrome.storage.local operations for persisting page modifications.
 * Uses per-URL scoped keys with versioning support.
 */

const StorageManager = (() => {
  const PREFIX = 'devtools_persist_';
  const META_KEY = 'devtools_persist_meta';
  const MAX_CHANGES_PER_URL = 500;

  /**
   * Normalize a URL into a stable storage key.
   * Strips hash and trailing slash for consistency.
   */
  function urlToKey(url) {
    try {
      const u = new URL(url);
      // Normalize: remove hash, trailing slash on pathname
      let path = u.pathname.replace(/\/$/, '') || '/';
      return PREFIX + u.origin + path + u.search;
    } catch {
      return PREFIX + url;
    }
  }

  /**
   * Get all stored changes for a given URL.
   * @returns {Promise<Array>}
   */
  async function getChanges(url) {
    const key = urlToKey(url);
    return new Promise((resolve) => {
      chrome.storage.local.get(key, (result) => {
        if (chrome.runtime.lastError) {
          console.warn('[StorageManager] getChanges error:', chrome.runtime.lastError.message);
          resolve([]);
          return;
        }
        resolve(Array.isArray(result[key]) ? result[key] : []);
      });
    });
  }

  /**
   * Save changes for a given URL.
   * Enforces max size cap to prevent runaway storage.
   * @param {string} url
   * @param {Array} changes
   */
  async function saveChanges(url, changes) {
    const key = urlToKey(url);
    // Cap at maximum
    const trimmed = changes.slice(-MAX_CHANGES_PER_URL);
    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ [key]: trimmed }, () => {
        if (chrome.runtime.lastError) {
          console.error('[StorageManager] saveChanges error:', chrome.runtime.lastError.message);
          reject(chrome.runtime.lastError);
          return;
        }
        updateMeta(url);
        resolve();
      });
    });
  }

  /**
   * Clear all changes for a given URL.
   */
  async function clearChanges(url) {
    const key = urlToKey(url);
    return new Promise((resolve) => {
      chrome.storage.local.remove(key, () => {
        if (chrome.runtime.lastError) {
          console.warn('[StorageManager] clearChanges error:', chrome.runtime.lastError.message);
        }
        removeMeta(url);
        resolve();
      });
    });
  }

  /**
   * Get metadata about all tracked URLs (for the popup list view).
   */
  async function getAllMeta() {
    return new Promise((resolve) => {
      chrome.storage.local.get(META_KEY, (result) => {
        resolve(result[META_KEY] || {});
      });
    });
  }

  /**
   * Update URL metadata entry (last modified, count).
   */
  async function updateMeta(url) {
    const meta = await getAllMeta();
    const changes = await getChanges(url);
    meta[url] = {
      url,
      lastModified: Date.now(),
      changesCount: changes.length
    };
    chrome.storage.local.set({ [META_KEY]: meta });
  }

  async function removeMeta(url) {
    const meta = await getAllMeta();
    delete meta[url];
    chrome.storage.local.set({ [META_KEY]: meta });
  }

  /**
   * Export all data for a URL as JSON string.
   */
  async function exportChanges(url) {
    const changes = await getChanges(url);
    return JSON.stringify({ url, exportedAt: Date.now(), changes }, null, 2);
  }

  /**
   * Import changes from a JSON string.
   * Validates format before writing.
   */
  async function importChanges(url, jsonStr) {
    let data;
    try {
      data = JSON.parse(jsonStr);
    } catch {
      throw new Error('Invalid JSON format');
    }
    if (!Array.isArray(data.changes)) {
      throw new Error('Missing "changes" array in import data');
    }
    await saveChanges(url, data.changes);
    return data.changes.length;
  }

  /**
   * Get total storage usage in bytes (approximate).
   */
  async function getStorageStats() {
    return new Promise((resolve) => {
      chrome.storage.local.getBytesInUse(null, (bytes) => {
        resolve({ bytesUsed: bytes });
      });
    });
  }

  return {
    getChanges,
    saveChanges,
    clearChanges,
    getAllMeta,
    exportChanges,
    importChanges,
    getStorageStats
  };
})();
