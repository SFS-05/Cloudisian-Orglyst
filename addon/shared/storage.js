/**
 * @file Local storage abstraction.
 *
 * Three tiers, used for distinct purposes:
 *   - memory        -> ephemeral state (per page/session)
 *   - IndexedDB      -> structured intelligence data (see idb.js)
 *   - localStorage   -> small preferences/configuration only
 *
 * This module is import-pure. Browser stores (localStorage) are injected by the
 * page when wiring the service; nothing accesses them at import time.
 */

/** Named storage tiers. */
export const STORAGE_TIERS = Object.freeze({
  MEMORY: "memory",
  INDEXED_DB: "indexedDB",
  PREFERENCES: "localStorage"
});

/**
 * In-memory key/value store. Values are stored by reference but cloned on read
 * so caller mutation cannot corrupt shared state unexpectedly.
 */
export class MemoryStorage {
  constructor({initial = null} = {}) {
    this._map = new Map();
    if (initial && typeof initial === "object") {
      for (const [key, value] of Object.entries(initial)) {
        this._map.set(key, cloneValue(value));
      }
    }
  }

  async get(key) {
    return this._map.has(key) ? cloneValue(this._map.get(key)) : null;
  }

  async set(key, value) {
    this._map.set(key, cloneValue(value));
    return true;
  }

  async remove(key) {
    return this._map.delete(key);
  }

  async clear() {
    this._map.clear();
    return true;
  }

  async keys() {
    return [...this._map.keys()];
  }

  async size() {
    return this._map.size;
  }
}

/**
 * Preferences store over a browser `localStorage`-like object. Values are JSON
 * serialized, so only JSON-safe values are allowed.
 */
export class LocalStorageBacked {
  constructor(storage, {prefix = ""} = {}) {
    if (!storage || typeof storage.getItem !== "function") {
      throw new TypeError("LocalStorageBacked requires a storage object (getItem/setItem/removeItem)");
    }
    this.storage = storage;
    this.prefix = prefix;
  }

  _key(key) {
    return this.prefix ? `${this.prefix}${key}` : key;
  }

  async get(key) {
    const raw = this.storage.getItem(this._key(key));
    if (raw == null) {
      return null;
    }
    try {
      return JSON.parse(raw);
    } catch {
      return null; // malformed preference is treated as missing
    }
  }

  async set(key, value) {
    this.storage.setItem(this._key(key), JSON.stringify(value));
    return true;
  }

  async remove(key) {
    this.storage.removeItem(this._key(key));
    return true;
  }

  async clear() {
    const storage = this.storage;
    if (typeof storage.clear === "function") {
      storage.clear();
    }
    return true;
  }

  async keys() {
    const storage = this.storage;
    if (typeof storage.keys === "function") {
      return storage.keys(this._key("")).filter(key => key.startsWith(this.prefix));
    }
    return [];
  }
}

/**
 * Tiered storage service handed to feature services. Which tier a value lives
 * in is an explicit policy decision, never an accident.
 */
export class StorageService {
  constructor({memory = null, preferences = null, indexedDB = null} = {}) {
    this._memory = memory || new MemoryStorage();
    this._preferences = preferences;
    this._indexedDB = indexedDB;
  }

  /** Ephemeral, in-memory state (cleared on page unload). */
  getMemory() {
    return this._memory;
  }

  /** Small configuration/preferences only (JSON-safe values). */
  getPreferences() {
    return this._preferences;
  }

  /** Structured intelligence store (IndexedDB facade). May be null when unavailable. */
  getIndexedDB() {
    return this._indexedDB;
  }

  /** Resolved tier policy for a given logical key type. */
  tierFor(what) {
    return STORAGE_TIERS[what] || STORAGE_TIERS.MEMORY;
  }
}

/** Deep clone helper (JSON-safe data). Kept local to storage layer. */
function cloneValue(value) {
  if (value === undefined) {
    return undefined;
  }
  return JSON.parse(JSON.stringify(value));
}
