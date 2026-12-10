(function (global) {
  'use strict';

  const Dianshu = global.Dianshu = global.Dianshu || {};

  const DB_NAME = 'dianshu_camera_db';
  const DB_VERSION = 1;
  const STORE_NAME = 'records';
  const SETTINGS_KEY = 'dianshu_camera_settings_v1';
  const FALLBACK_KEY = 'dianshu_camera_records_fallback_v1';

  const DEFAULT_SETTINGS = {
    provider: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    model: 'gemini-3.8-flash',
    apiKey: '',
    markerColor: '#ff5e2b',
    showNumbers: true,
    markerSize: 12,
    steelType: 'rebar',
    yoloModel: 'hd26n960',
    denseMode: false,
    sensitivity: 58,
    sizeHint: 0
  };

  function loadSettings() {
    try {
      const raw = localStorage.getItem(SETTINGS_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    } catch (_) {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function saveSettings(partial) {
    const next = { ...loadSettings(), ...partial };
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    } catch (_) {}
    return next;
  }

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!global.indexedDB) {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
    });
    return dbPromise;
  }

  async function saveRecord(record) {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(record);
        tx.oncomplete = () => resolve(record);
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      // Fallback for restricted private browsing (store thumbnails only, capped to 10)
      const list = readFallback();
      const compact = { ...record, imageDataUrl: record.thumbnail };
      const idx = list.findIndex(r => r.id === record.id);
      if (idx >= 0) list[idx] = compact; else list.unshift(compact);
      writeFallback(list.slice(0, 10));
      return compact;
    }
  }

  async function listRecords() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).getAll();
        req.onsuccess = () => {
          const rows = (req.result || []).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          resolve(rows);
        };
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return readFallback().sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    }
  }

  async function getRecord(id) {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
    } catch (_) {
      return readFallback().find(r => r.id === id) || null;
    }
  }

  async function deleteRecord(id) {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      writeFallback(readFallback().filter(r => r.id !== id));
    }
  }

  async function clearRecords() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch (_) {
      writeFallback([]);
    }
  }

  function readFallback() {
    try {
      return JSON.parse(localStorage.getItem(FALLBACK_KEY) || '[]');
    } catch (_) {
      return [];
    }
  }

  function writeFallback(list) {
    try {
      localStorage.setItem(FALLBACK_KEY, JSON.stringify(list));
    } catch (_) {}
  }

  Dianshu.Storage = {
    DEFAULT_SETTINGS,
    loadSettings,
    saveSettings,
    saveRecord,
    listRecords,
    getRecord,
    deleteRecord,
    clearRecords
  };
})(window);
