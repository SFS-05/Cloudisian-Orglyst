/**
 * @file Request/Query Planner.
 *
 * A conservative, reusable planning layer that sits between feature services
 * and the Salesforce capability layer. It provides:
 *   - request deduplication (in-flight coalescing by key)
 *   - bounded concurrency (async semaphore)
 *   - batching support (partition + sequential batches)
 *   - basic retry/backoff for TRANSIENT errors only
 *   - cache awareness (read fresh -> skip network; else execute + store)
 *   - request cancellation where practical (logical abort; the underlying
 *     sfConn XHR cannot be aborted today)
 *   - normalized errors (SalesforceError)
 *   - basic API-limit awareness (bounded request budget per window)
 *
 * Import-pure (clock/sleep injectable) so it runs in Node unit tests.
 */

import {
  ERROR_CATEGORIES,
  SalesforceError,
  isRetryableError
} from "./errors.js";

/** Default planner limits. */
export const DEFAULT_PLANNER_LIMITS = Object.freeze({
  maxConcurrency: 4,
  retries: 2,
  baseBackoffMs: 250,
  maxBackoffMs: 5000,
  maxRequestsPerWindow: null, // null => unlimited (caller opts in)
  windowMs: 60_000
});

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Bounded async semaphore. */
class Semaphore {
  constructor(max) {
    this.max = Math.max(1, max || 1);
    this.active = 0;
    this.waiters = [];
  }

  acquire() {
    if (this.active < this.max) {
      this.active += 1;
      return Promise.resolve();
    }
    return new Promise(resolve => {
      this.waiters.push(resolve);
    });
  }

  release() {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }
}
/**
 * Request planner.
 *
 * Options:
 *   maxConcurrency: number            max simultaneous executions
 *   retries: number                   retries for transient failures (0..n)
 *   baseBackoffMs / maxBackoffMs      exponential backoff bounds
 *   jitter: boolean                   add jitter to backoff
 *   maxRequestsPerWindow / windowMs   API-limit budget (null => unlimited)
 *   clock: () => number               injectable time (default Date.now)
 *   sleep: (ms) => Promise            injectable delay (default setTimeout)
 */
export class RequestPlanner {
  constructor({
    maxConcurrency = DEFAULT_PLANNER_LIMITS.maxConcurrency,
    retries = DEFAULT_PLANNER_LIMITS.retries,
    baseBackoffMs = DEFAULT_PLANNER_LIMITS.baseBackoffMs,
    maxBackoffMs = DEFAULT_PLANNER_LIMITS.maxBackoffMs,
    jitter = true,
    maxRequestsPerWindow = DEFAULT_PLANNER_LIMITS.maxRequestsPerWindow,
    windowMs = DEFAULT_PLANNER_LIMITS.windowMs,
    clock = () => Date.now(),
    sleep = defaultSleep
  } = {}) {
    this.maxConcurrency = maxConcurrency;
    this.retries = retries;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.jitter = jitter;
    this.maxRequestsPerWindow = maxRequestsPerWindow;
    this.windowMs = windowMs;
    this.clock = clock;
    this.sleep = sleep;

    this._semaphore = new Semaphore(maxConcurrency);
    this._inFlight = new Map(); // key -> promise
    this._abortControllers = new Map(); // key -> controller
    this._requestTimes = []; // rolling window for budget
    this.stats = {executed: 0, deduped: 0, cacheHits: 0, budgetExceeded: 0, failed: 0};
  }

  get inFlightCount() {
    return this._inFlight.size;
  }

  get activeCount() {
    return this._semaphore.active;
  }

  /**
   * Plan and execute one request.
   *
   * @param {Object} request
   * @param {string} request.key      - dedupe identity (stable, per logical call)
   * @param {Function} request.execute - async () => raw result
   * @param {string|null} [request.cacheKey] - key in `cacheStore` when set
   * @param {Object|null} [request.cacheStore] - CacheStore instance
   * @param {number|null} [request.maxAgeMs] - freshness window for cached reads
   * @param {boolean} [request.retryable] - allow retries on transient errors
   *   (default false: never auto-retry destructive or non-idempotent work)
   * @param {boolean} [request.useBudget] - count against the per-window budget
   * @param {boolean} [request.forceRefresh] - bypass a cache read for an
   *   explicit refresh, while still writing the new result back to cache.
   * @param {AbortSignal|null} [request.signal] - caller cancellation signal
   * @returns {Promise<{source: string, data: *, cachedEntry?: Object}>}
   */
  async plan(request) {
    const {
      key,
      execute,
      cacheKey = null,
      cacheStore = null,
      maxAgeMs = null,
      retryable = false,
      useBudget = true,
      forceRefresh = false,
      signal = null
    } = request || {};

    if (typeof key !== "string" || key === "") {
      throw new TypeError("RequestPlanner.plan requires a non-empty key");
    }
    if (typeof execute !== "function") {
      throw new TypeError("RequestPlanner.plan requires an execute function");
    }
    if (signal && signal.aborted) {
      throw this._cancelledError(key);
    }

    // 1. Cache: serve fresh entries without touching the network.
    if (!forceRefresh && cacheKey && cacheStore) {
      const result = await cacheStore.read(cacheKey, {maxAgeMs, now: this.clock()});
      if (result.state === "fresh") {
        this.stats.cacheHits += 1;
        return {source: "cache", data: result.entry.data, cachedEntry: result.entry};
      }
    }

    // 2. Dedupe: coalesce in-flight identical logical requests.
    if (this._inFlight.has(key)) {
      this.stats.deduped += 1;
      return this._inFlight.get(key);
    }

    // 3. Budget guard (API-limit awareness).
    if (useBudget && this._isBudgetExhausted()) {
      this.stats.budgetExceeded += 1;
      throw new SalesforceError(
        ERROR_CATEGORIES.BUDGET_EXCEEDED,
        "Request budget exceeded for the current window; retry later",
        {method: "plan"}
      );
    }

    const controller = {aborted: false};
    let cleanupAbortListener = null;
    if (signal) {
      const onAbort = () => {
        controller.aborted = true;
        if (this._abortControllers.get(key) === controller) {
          this._abortControllers.delete(key);
        }
      };
      signal.addEventListener("abort", onAbort, {once: true});
      cleanupAbortListener = () => signal.removeEventListener("abort", onAbort);
    }
    this._abortControllers.set(key, controller);

    const promise = this._runRequest({
      key,
      execute,
      cacheKey,
      cacheStore,
      maxAgeMs,
      retryable,
      useBudget,
      forceRefresh,
      controller
    }).finally(() => {
      this._inFlight.delete(key);
      this._abortControllers.delete(key);
      if (cleanupAbortListener) {
        cleanupAbortListener();
      }
    });

    this._inFlight.set(key, promise);
    return promise;
  }

  async _runRequest({key, execute, cacheKey, cacheStore, maxAgeMs, retryable, useBudget, controller}) {
    await this._semaphore.acquire();
    let attempt = 0;
    try {
      for (;;) {
        if (controller.aborted) {
          throw this._cancelledError(key);
        }
        try {
          const data = await execute();
          if (useBudget) {
            this._recordRequest();
          }
          this.stats.executed += 1;

          if (cacheKey && cacheStore) {
            await cacheStore.set(cacheKey, {
              data,
              timestamp: this.clock(),
              durationHours: maxAgeMs != null ? maxAgeMs / 3600_000 : null
            });
          }
          return {source: "network", data};
        } catch (error) {
          if (controller.aborted) {
            throw this._cancelledError(key);
          }
          const normalized = error instanceof SalesforceError ? error : null;
          if (!retryable || !(normalized ? isRetryableError(normalized) : isRetryableError(error))) {
            this.stats.failed += 1;
            throw error;
          }
          if (attempt >= this.retries) {
            this.stats.failed += 1;
            throw error;
          }
          await this._backoff(attempt, error);
          attempt += 1;
        }
      }
    } finally {
      this._semaphore.release();
    }
  }

  /**
   * Run many planned requests in batches. Within a batch, requests share the
   * planner concurrency limit; batches run sequentially to avoid request storms.
   *
   * @param {Array} items - Array of plan()-compatible request objects.
   * @param {Object} [opts]
   * @param {number} [opts.batchSize] - default 25 (composite API limit style).
   * @param {boolean} [opts.stopOnError] - abort remaining batches on first error.
   * @returns {Promise<Array<{ok: boolean, value?: *, error?: Error}>>}
   */
  async batch(items, {batchSize = 25, stopOnError = false} = {}) {
    if (!Array.isArray(items)) {
      throw new TypeError("RequestPlanner.batch requires an array of requests");
    }
    const results = new Array(items.length);
    for (let start = 0; start < items.length; start += batchSize) {
      const chunk = items.slice(start, start + batchSize);
      const chunkResults = await Promise.all(chunk.map(item => this.plan(item)
        .then(value => ({ok: true, value}))
        .catch(error => ({ok: false, error}))));
      for (let i = 0; i < chunk.length; i += 1) {
        results[start + i] = chunkResults[i];
      }
      if (stopOnError && chunkResults.some(result => !result.ok)) {
        break;
      }
    }
    return results;
  }

  /** Logically cancel an in-flight (or queued) request by key. */
  abort(key) {
    const controller = this._abortControllers.get(key);
    if (controller) {
      controller.aborted = true;
    }
    return Boolean(controller);
  }

  /** Reset budget/stat bookkeeping (useful between org-scope changes). */
  resetStats() {
    this.stats = {executed: 0, deduped: 0, cacheHits: 0, budgetExceeded: 0, failed: 0};
    this._requestTimes = [];
  }

  _isBudgetExhausted() {
    if (this.maxRequestsPerWindow == null) {
      return false;
    }
    this._pruneRequestTimes();
    return this._requestTimes.length >= this.maxRequestsPerWindow;
  }

  _recordRequest() {
    this._requestTimes.push(this.clock());
    this._pruneRequestTimes();
  }

  _pruneRequestTimes() {
    if (this.windowMs == null) {
      return;
    }
    const cutoff = this.clock() - this.windowMs;
    this._requestTimes = this._requestTimes.filter(ts => ts > cutoff);
  }

  async _backoff(attempt, error) {
    const base = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * (2 ** attempt)
    );
    const delay = this.jitter ? base * (0.8 + (Math.random() * 0.4)) : base;
    await this.sleep(delay);
    void error; // debug surface available to callers via the thrown error
  }

  _cancelledError(key) {
    return new SalesforceError(
      ERROR_CATEGORIES.CANCELLED,
      `Request cancelled: ${key}`,
      {method: "plan"}
    );
  }
}
