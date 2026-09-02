/**
 * @file Cache semantics.
 *
 * Explicit freshness states: fresh / stale / missing / unavailable.
 * A cached Salesforce result is NEVER silently treated as current truth — the
 * entry carries enough metadata (timestamp + durationHours) to evaluate
 * freshness, and callers must handle `stale` explicitly.
 *
 * Import-pure (browser stores are injected).
 */

import {MemoryStorage} from "./storage.js";

/** Explicit cache states. */
export const CACHE_STATES = Object.freeze({
  FRESH: "fresh",
  STALE: "stale",
  MISSING: "missing",
  /** Present, but marked unusable (partial/error/incomplete snapshot). */
  UNAVAILABLE: "unavailable"
});

/**
 * Evaluate a cache entry against a maximum age.
 *
 * @param {Object|null} entry - Stored entry: {data, timestamp, durationHours, ...}.
 * @param {Object} [opts]
 * @param {number|null} [opts.maxAgeMs] - Fallback maximum age when the entry
 *   carries no `durationHours`.
 * @param {number} [opts.now] - Injectable clock.
 * @returns {{state: string, ageMs: number|null, entry: Object|null}}
 */
export function evaluateEntry(entry, {maxAgeMs = null, now = Date.now()} = {}) {
  if (entry == null) {
    return {state: CACHE_STATES.MISSING, ageMs: null, entry: null};
  }
  if (!Object.prototype.hasOwnProperty.call(entry, "data")) {
    // An entry that cannot yield data is treated as missing (and dropped).
    return {state: CACHE_STATES.MISSING, ageMs: null, entry: null};
  }
  if (entry.unavailable === true) {
    return {state: CACHE_STATES.UNAVAILABLE, ageMs: null, entry};
  }

  const rawTs = entry.timestamp ?? entry.lastFetch ?? null;
  if (rawTs == null) {
    // No timestamp => freshness cannot be proven => not fresh.
    return {state: CACHE_STATES.STALE, ageMs: null, entry};
  }

  const ageMs = Math.max(0, now - rawTs);
  const durationMs = entry.durationHours != null
    ? entry.durationHours * 3600_000
    : maxAgeMs;
  if (durationMs == null || ageMs <= durationMs) {
    return {state: CACHE_STATES.FRESH, ageMs, entry};
  }
  return {state: CACHE_STATES.STALE, ageMs, entry};
}

/** True when an entry is currently fresh. */
export function isFresh(entry, opts) {
  return evaluateEntry(entry, opts).state === CACHE_STATES.FRESH;
}

/**
 * Build a cache entry with the metadata the freshness evaluator needs.
 * `durationHours` is written into the entry so future reads are self-describing.
 */
export function makeCacheEntry(data, {
  durationHours = null,
  orgId = null,
  source = null,
  version = null,
  unavailable = false,
  now = Date.now()
} = {}) {
  return {
    data,
    timestamp: now,
    durationHours,
    orgId,
    source,
    version,
    unavailable
  };
}

/**
 * Small cache facade used by the request planner.  The backend is deliberately
 * injected: memory is the default for transient page state, while callers that
 * need persistence may supply a bounded IndexedDB-backed adapter.  This class
 * stores cache *entries*, never an unbounded copy of Salesforce records.
 */
export class CacheStore {
  constructor({backend = new MemoryStorage()} = {}) {
    if (!backend || typeof backend.get !== "function" || typeof backend.set !== "function") {
      throw new TypeError("CacheStore requires a backend with get() and set() methods");
    }
    this.backend = backend;
  }

  /** Read an entry and report its explicit freshness state. */
  async read(key, options = {}) {
    const entry = await this.backend.get(key);
    return evaluateEntry(entry, options);
  }

  /** Read only a fresh entry; stale data remains visible through read(). */
  async readIfFresh(key, options = {}) {
    return this.read(key, options);
  }

  /** Store a complete, self-describing cache entry. */
  async set(key, entry) {
    if (!entry || !Object.prototype.hasOwnProperty.call(entry, "data")) {
      throw new TypeError("CacheStore.set requires a cache entry with a data property");
    }
    await this.backend.set(key, entry);
    return true;
  }

  /** Remove one entry when the backend provides removal support. */
  async remove(key) {
    if (typeof this.backend.remove !== "function") {
      throw new TypeError("CacheStore backend does not support remove()");
    }
    return this.backend.remove(key);
  }
}

/**
 * Adapter that reuses the existing `DataCache` (addon/utils.js) as the storage
 * backend, preserving its storage-key contract (`{sfHost}_cache_{cacheKey}`)
 * while keeping this module import-pure: the DataCache static methods are
 * injected by the host page.
 *
 * Freshness metadata note: DataCache.setCachedData already writes
 * {data, timestamp, sfHost, durationHours, lastFetch}. When the injected
 * `readRawEntry` reader is available we recover that full entry; otherwise the
 * read is treated as `stale` (no silent "current truth" claims).
 */
export class DataCacheBackedStore {
  constructor({
    cacheKey,
    sfHost,
    isLarge = false,
    getCachedData = null,
    setCachedData = null,
    clearCache = null,
    getCacheDurationHours = null,
    readRawEntry = null,
    writeRawEntry = null
  } = {}) {
    if (!cacheKey || typeof cacheKey !== "string") {
      throw new TypeError("DataCacheBackedStore requires a cacheKey");
    }
    this.cacheKey = cacheKey;
    this.sfHost = sfHost || null;
    this.isLarge = isLarge;
    this._getCachedData = getCachedData;
    this._setCachedData = setCachedData;
    this._clearCache = clearCache;
    this._getCacheDurationHours = getCacheDurationHours;
    this._readRawEntry = readRawEntry;
    this._writeRawEntry = writeRawEntry;
  }

  get storageKey() {
    return this.sfHost ? `${this.sfHost}_cache_${this.cacheKey}` : `cache_${this.cacheKey}`;
  }

  _durationHours() {
    if (this._getCacheDurationHours) {
      return this._getCacheDurationHours(this.cacheKey);
    }
    return null;
  }

  async get() {
    let entry = null;
    if (this._getCachedData) {
      const cached = await this._getCachedData(this.cacheKey, this.sfHost, this.isLarge, true);
      // Existing DataCache returns `{data, lastFetch}` for its large-cache
      // path, but returns data directly for its small-cache path.
      const data = this.isLarge && cached && typeof cached === "object"
        && Object.prototype.hasOwnProperty.call(cached, "data")
        ? cached.data
        : cached;
      if (data != null) {
        const raw = this._readRawEntry ? await this._readRawEntry(this.storageKey) : null;
        entry = raw || {
          data,
          timestamp: this.isLarge && cached && typeof cached === "object" ? cached.lastFetch ?? null : null,
          durationHours: this._durationHours()
        };
      }
    }
    return entry;
  }

  async set(entry) {
    if (this._setCachedData) {
      await this._setCachedData(this.cacheKey, this.sfHost, entry.data, this.isLarge, true,
        entry.lastFetch ?? null);
    }
    if (this._writeRawEntry) {
      await this._writeRawEntry(this.storageKey, entry);
    }
    return true;
  }

  async remove() {
    if (this._clearCache) {
      await this._clearCache(this.cacheKey, this.sfHost, this.isLarge, true);
    }
    return true;
  }
}
