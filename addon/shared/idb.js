/**
 * @file IndexedDB foundation.
 *
 * A small promise-based object-store facade with **bounded growth semantics**:
 * every store may declare `maxEntries` and `maxAgeMs`; writes enforce both by
 * evicting the oldest entries (timestamp on the stored value) so the local
 * intelligence store can never grow unboundedly.
 *
 * Two implementations share the same interface:
 *   - `NativeIDBStore`  -> browser `indexedDB`
 *   - `InMemoryIDBStore` -> pure in-memory (unit tests, fallback)
 *
 * Import-pure. `indexedDB` is only touched inside methods, never at import.
 */

/** Clone a value defensively (structured-clone-like) for JSON-safe data. */
function cloneValue(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function entryTimestamp(value) {
  return value && (value.timestamp ?? value.retrievedAt ?? value.generatedAt ?? value.lastFetch ?? null);
}

/** Apply bounded-growth policy to one store's entries (oldest evicted first). */
export function applyBounds(entries, {maxAgeMs = null, maxEntries = null, now = Date.now()} = {}) {
  let list = [...entries];
  if (maxAgeMs != null) {
    const cutoff = now - maxAgeMs;
    list = list.filter(([, value]) => {
      const ts = entryTimestamp(value);
      return ts == null || ts > cutoff;
    });
  }
  if (maxEntries != null && list.length > maxEntries) {
    list.sort((a, b) => {
      const ta = entryTimestamp(a[1]) ?? 0;
      const tb = entryTimestamp(b[1]) ?? 0;
      return ta - tb;
    });
    list = list.slice(list.length - maxEntries);
  }
  return list;
}

/**
 * Promise-based object-store facade. Methods:
 *   open(), get(store, key), put(store, key, value), putMany(store, entries), delete(store, key),
 *   getAll(store), clear(store), count(store), close()
 *
 * `config.stores` shape:
 *   { [storeName]: {keyPath?: string, indexes?: string[], maxEntries?: number, maxAgeMs?: number} }
 */
export class InMemoryIDBStore {
  constructor({stores = {}} = {}) {
    this._stores = new Map();
    this._config = {};
    for (const [name, config] of Object.entries(stores || {})) {
      this._stores.set(name, new Map());
      this._config[name] = config || {};
    }
    this._closed = false;
  }

  async open() {
    this._closed = false;
    return this;
  }

  _requireStore(store) {
    if (this._closed) {
      throw new Error("IDB store is closed");
    }
    if (!this._stores.has(store)) {
      throw new Error(`Unknown object store: ${store}`);
    }
    return this._stores.get(store);
  }

  async get(store, key) {
    const map = this._requireStore(store);
    return map.has(key) ? cloneValue(map.get(key)) : null;
  }

  async put(store, key, value) {
    await this.putMany(store, [[key, value]]);
    return true;
  }

  /** Write a collection with one bounded-growth pass instead of one per item. */
  async putMany(store, entries) {
    const map = this._requireStore(store);
    if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
    for (const [key, value] of entries) {
      map.set(key, cloneValue(value));
    }
    const config = this._config[store] || {};
    if (config.maxEntries != null || config.maxAgeMs != null) {
      const bounded = applyBounds([...map.entries()], {
        maxAgeMs: config.maxAgeMs ?? null,
        maxEntries: config.maxEntries ?? null
      });
      if (bounded.length !== map.size) {
        map.clear();
        for (const [k, v] of bounded) {
          map.set(k, v);
        }
      }
    }
    return true;
  }

  async delete(store, key) {
    return this._requireStore(store).delete(key);
  }

  async getAll(store) {
    return [...this._requireStore(store).values()].map(cloneValue);
  }

  async clear(store) {
    this._requireStore(store).clear();
    return true;
  }

  async count(store) {
    return this._requireStore(store).size;
  }

  async close() {
    this._closed = true;
    return true;
  }
}

export class IDBOpError extends Error {
  constructor(message, cause = null) {
    super(message);
    this.name = "IDBOpError";
    this.cause = cause;
  }
}

/** Wrap a native IndexedDB request into a promise. */
function requestPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new IDBOpError("IndexedDB request failed", request.error));
  });
}

/** Wrap a transaction lifecycle (all operations settled) into a promise. */
function transactionPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(new IDBOpError("IndexedDB transaction failed", tx.error));
    tx.onabort = () => reject(new IDBOpError("IndexedDB transaction aborted", tx.error));
  });
}

/**
 * Browser implementation of the same facade using native `indexedDB`.
 *
 * The database handle, upgrade logic and per-store config mirror the in-memory
 * implementation, including bounded-growth enforcement on write.
 */
export class NativeIDBStore {
  constructor({name = "sfir_intelligence", version = 1, stores = {}} = {}) {
    this._name = name;
    this._version = version;
    this._stores = stores;
    this._db = null;
  }

  /** Returns the browser indexedDB singleton (throws when unavailable). */
  _resolveIndexedDB() {
    const scope = (typeof self !== "undefined" ? self
      : (typeof window !== "undefined" ? window : null));
    const idb = scope && scope.indexedDB ? scope.indexedDB : null;
    if (!idb) {
      throw new Error("indexedDB is not available in this environment");
    }
    return idb;
  }

  async open() {
    if (this._db) {
      return this;
    }
    const idb = this._resolveIndexedDB();
    this._db = await new Promise((resolve, reject) => {
      const request = idb.open(this._name, this._version);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const [name, config] of Object.entries(this._stores)) {
          if (!db.objectStoreNames.contains(name)) {
            const store = config.keyPath ? db.createObjectStore(name, {keyPath: config.keyPath}) : db.createObjectStore(name);
            for (const index of config.indexes || []) {
              store.createIndex(index, index, {unique: false});
            }
          }
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(new IDBOpError("Failed to open IndexedDB", request.error));
    });
    return this;
  }

  _ensureOpen() {
    if (!this._db) {
      throw new Error("NativeIDBStore is not open; call open() first");
    }
  }

  async _tx(store, mode, fn) {
    this._ensureOpen();
    const db = this._db;
    const tx = db.transaction(store, mode);
    const objectStore = tx.objectStore(store);
    const result = fn(objectStore);
    await transactionPromise(tx);
    return result;
  }

  async get(store, key) {
    const value = await this._tx(store, "readonly", (os) => requestPromise(os.get(key)));
    return value == null ? null : cloneValue(value);
  }

  async put(store, key, value) {
    await this.putMany(store, [[key, value]]);
    return true;
  }

  /** Commit many values in one transaction and enforce bounds once. */
  async putMany(store, entries) {
    if (!Array.isArray(entries)) throw new TypeError("entries must be an array");
    if (!entries.length) return true;
    const config = this._stores[store] || {};
    const cloned = entries.map(([key, value]) => [key, cloneValue(value)]);
    await this._tx(store, "readwrite", (os) => Promise.all(
      cloned.map(([key, value]) => requestPromise(os.put(value, key)))
    ));
    if (config.maxEntries != null || config.maxAgeMs != null) {
      await this._enforceBounds(store, config);
    }
    return true;
  }

  /** Scan all [key, value] pairs in a store via a cursor. */
  async _scan(store) {
    return this._tx(store, "readonly", (os) => new Promise((resolve, reject) => {
      const entries = [];
      const request = os.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (cursor) {
          entries.push([cursor.primaryKey, cursor.value]);
          cursor.continue();
        } else {
          resolve(entries);
        }
      };
      request.onerror = () => reject(new IDBOpError("Failed to scan IndexedDB entries", request.error));
    }));
  }

  async _enforceBounds(store, config) {
    const entries = await this._scan(store);
    const bounded = applyBounds(entries, {
      maxAgeMs: config.maxAgeMs ?? null,
      maxEntries: config.maxEntries ?? null,
      now: Date.now()
    });
    if (bounded.length === entries.length) {
      return true;
    }
    const remove = new Set(entries.map(([key]) => key));
    for (const [key] of bounded) {
      remove.delete(key);
    }
    await this._tx(store, "readwrite", (os) => {
      const reqs = [];
      for (const key of remove) {
        reqs.push(requestPromise(os.delete(key)));
      }
      return Promise.all(reqs);
    });
    return true;
  }

  async delete(store, key) {
    await this._tx(store, "readwrite", (os) => requestPromise(os.delete(key)));
    return true;
  }

  async getAll(store) {
    const values = await this._tx(store, "readonly", (os) => requestPromise(os.getAll()));
    return values.map(cloneValue);
  }

  async clear(store) {
    await this._tx(store, "readwrite", (os) => requestPromise(os.clear()));
    return true;
  }

  async count(store) {
    return this._tx(store, "readonly", (os) => requestPromise(os.count()));
  }

  async close() {
    if (this._db) {
      this._db.close();
      this._db = null;
    }
    return true;
  }
}

/**
 * Bounded schema for intelligence artifacts. It intentionally has no store for
 * arbitrary SObject records: values here are component identities, graph edges,
 * explainability evidence and compact local-analysis summaries only.
 */
export const DEFAULT_INTELLIGENCE_STORES = Object.freeze({
  components: Object.freeze({maxEntries: 5_000, maxAgeMs: 7 * 24 * 3600_000}),
  relationships: Object.freeze({maxEntries: 10_000, maxAgeMs: 7 * 24 * 3600_000}),
  evidence: Object.freeze({maxEntries: 10_000, maxAgeMs: 7 * 24 * 3600_000}),
  snapshots: Object.freeze({maxEntries: 250, maxAgeMs: 30 * 24 * 3600_000}),
  analysisResults: Object.freeze({maxEntries: 500, maxAgeMs: 30 * 24 * 3600_000})
});

/**
 * Repository over an IDB facade. The supplied store may be NativeIDBStore or
 * InMemoryIDBStore; keeping it injectable makes storage policy testable.
 */
export class IntelligenceRepository {
  constructor({store} = {}) {
    if (!store || typeof store.get !== "function" || typeof store.put !== "function") {
      throw new TypeError("IntelligenceRepository requires an IndexedDB-compatible store");
    }
    this.store = store;
  }

  async open() {
    if (typeof this.store.open === "function") {
      await this.store.open();
    }
    return this;
  }

  async putComponent(component) {
    requireKind(component, "component", "key");
    return this.store.put("components", component.key, cloneSerializable(component));
  }

  async putComponents(components) {
    const values = components || [];
    values.forEach(component => requireKind(component, "component", "key"));
    return this._putMany("components", values.map(component => [component.key, component]));
  }

  async getComponent(key) {
    return this.store.get("components", key);
  }

  async putRelationship(relationship) {
    requireKind(relationship, "relationship");
    return this.store.put("relationships", relationship.id, cloneSerializable(relationship));
  }

  async putRelationships(relationships) {
    const values = relationships || [];
    values.forEach(relationship => requireKind(relationship, "relationship"));
    return this._putMany("relationships", values.map(relationship => [relationship.id, relationship]));
  }

  async listRelationshipsFor(componentKey) {
    return (await this.store.getAll("relationships"))
      .filter(relationship => relationship.source === componentKey || relationship.target === componentKey);
  }

  async putEvidence(evidence) {
    requireKind(evidence, "evidence");
    return this.store.put("evidence", evidence.id, cloneSerializable(evidence));
  }

  async putEvidenceBatch(evidence) {
    const values = evidence || [];
    values.forEach(item => requireKind(item, "evidence"));
    return this._putMany("evidence", values.map(item => [item.id, item]));
  }

  async getEvidence(id) {
    return this.store.get("evidence", id);
  }

  /** Store a compact snapshot of local observations, never raw Salesforce records. */
  async putSnapshot(snapshot) {
    validateSnapshot(snapshot);
    return this.store.put("snapshots", snapshot.id, cloneSerializable(snapshot));
  }

  async getSnapshot(id) {
    return this.store.get("snapshots", id);
  }

  /** Store a compact, evidence-linked analysis result. */
  async putAnalysisResult(result) {
    validateAnalysisResult(result);
    return this.store.put("analysisResults", result.id, cloneSerializable(result));
  }

  async putAnalysisResults(results) {
    const values = results || [];
    values.forEach(validateAnalysisResult);
    return this._putMany("analysisResults", values.map(result => [result.id, result]));
  }

  async getAnalysisResult(id) {
    return this.store.get("analysisResults", id);
  }

  async _putMany(storeName, entries) {
    if (!entries.length) return true;
    const serialized = entries.map(([key, value]) => [key, cloneSerializable(value)]);
    if (typeof this.store.putMany === "function") {
      return this.store.putMany(storeName, serialized);
    }
    await Promise.all(serialized.map(([key, value]) => this.store.put(storeName, key, value)));
    return true;
  }
}

function requireKind(value, kind, identity = "id") {
  if (!value || value.kind !== kind || typeof value[identity] !== "string") {
    throw new TypeError(`Expected a ${kind} record with a ${identity}`);
  }
}

function validateSnapshot(snapshot) {
  if (!snapshot || typeof snapshot.id !== "string" || typeof snapshot.scope !== "string"
    || !Number.isFinite(snapshot.retrievedAt)) {
    throw new TypeError("Snapshot requires id, scope and retrievedAt");
  }
  validateStringArray(snapshot.componentKeys, "snapshot.componentKeys");
  validateStringArray(snapshot.relationshipIds, "snapshot.relationshipIds");
  validateStringArray(snapshot.evidenceIds, "snapshot.evidenceIds");
  if (snapshot.records != null || snapshot.rawRecords != null) {
    throw new TypeError("Snapshots must not contain Salesforce records");
  }
}

function validateAnalysisResult(result) {
  if (!result || typeof result.id !== "string" || typeof result.componentKey !== "string"
    || typeof result.conclusion !== "string" || !Number.isFinite(result.generatedAt)) {
    throw new TypeError("Analysis result requires id, componentKey, conclusion and generatedAt");
  }
  validateStringArray(result.evidenceIds, "analysisResult.evidenceIds");
  if (result.records != null || result.rawRecords != null) {
    throw new TypeError("Analysis results must not contain Salesforce records");
  }
}

function validateStringArray(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== "string")) {
    throw new TypeError(`${name} must be an array of strings`);
  }
}

function cloneSerializable(value) {
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (error) {
    throw new TypeError(`Intelligence repository value is not JSON-serializable: ${error.message}`);
  }
}
