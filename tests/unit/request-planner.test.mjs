import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {
  RequestPlanner,
  ERROR_CATEGORIES,
  SalesforceError,
  CacheStore,
  MemoryStorage
} from "../../addon/shared/index.js";

const immediateSleep = async () => {};

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

describe("request planner", () => {
  test("deduplicates in-flight identical requests (execute once, same result)", async () => {
    const planner = new RequestPlanner({sleep: immediateSleep});
    let calls = 0;
    const execute = async () => {
      calls += 1;
      await delay(10);
      return {n: 1};
    };
    const [r1, r2] = await Promise.all([
      planner.plan({key: "k", execute}),
      planner.plan({key: "k", execute})
    ]);
    assert.equal(calls, 1);
    assert.equal(r1.source, "network");
    assert.deepEqual(r2.data, {n: 1});
    assert.equal(planner.stats.deduped, 1);
    assert.equal(planner.inFlightCount, 0);
  });

  test("enforces bounded concurrency", async () => {
    const planner = new RequestPlanner({maxConcurrency: 2, sleep: immediateSleep});
    let active = 0;
    let maxActive = 0;
    const item = label => ({
      key: `k:${label}`,
      retryable: false,
      execute: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await delay(5);
        active -= 1;
        return label;
      }
    });
    const labels = ["a", "b", "c", "d", "e", "f"];
    const results = await Promise.all(labels.map(l => planner.plan(item(l))));
    assert.deepEqual(results.map(r => r.data), labels);
    assert.ok(maxActive <= 2, `max observed concurrency ${maxActive} exceeded limit`);
  });

  test("batch() marks failures without throwing; stopOnError aborts later batches", async () => {
    const planner = new RequestPlanner({sleep: immediateSleep});
    const boom = new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "nope");
    const failing = {
      key: "b:fail",
      retryable: false,
      execute: async () => {
        throw boom;
      }
    };
    let ranAfter = 0;
    const after = {
      key: "b:after",
      retryable: false,
      execute: async () => {
        ranAfter += 1;
        return 1;
      }
    };
    const results = await planner.batch([failing, after], {batchSize: 1, stopOnError: true});
    assert.equal(results[0].ok, false);
    assert.equal(results[0].error, boom);
    assert.equal(ranAfter, 0, "stopOnError must not run later batches");
  });

  test("retries transient failures with backoff, then succeeds", async () => {
    let attempts = 0;
    const planner = new RequestPlanner({
      retries: 3,
      jitter: false,
      baseBackoffMs: 1,
      sleep: immediateSleep
    });
    const transient = new SalesforceError(ERROR_CATEGORIES.NETWORK_FAILURE, "flaky");
    const execute = async () => {
      attempts += 1;
      if (attempts < 3) {
        throw transient;
      }
      return "ok";
    };
    const result = await planner.plan({key: "k", execute, retryable: true});
    assert.equal(result.data, "ok");
    assert.equal(attempts, 3);
    assert.equal(planner.stats.executed, 1);
  });

  test("does NOT retry authentication failures even when retryable=true", async () => {
    const planner = new RequestPlanner({retries: 3, sleep: immediateSleep});
    let attempts = 0;
    const auth = new SalesforceError(ERROR_CATEGORIES.AUTHENTICATION, "expired", {statusCode: 401});
    const execute = async () => {
      attempts += 1;
      throw auth;
    };
    await assert.rejects(
      () => planner.plan({key: "k", execute, retryable: true}),
      error => error.category === ERROR_CATEGORIES.AUTHENTICATION
    );
    assert.equal(attempts, 1);
  });

  test("default retryable=false never auto-retries destructive operations", async () => {
    const planner = new RequestPlanner({retries: 3, sleep: immediateSleep});
    let attempts = 0;
    const transient = new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "5xx");
    const execute = async () => {
      attempts += 1;
      throw transient;
    };
    await assert.rejects(() => planner.plan({key: "k", execute}));
    assert.equal(attempts, 1);
  });

  test("enforces the per-window request budget", async () => {
    let now = 1000;
    const planner = new RequestPlanner({
      maxRequestsPerWindow: 2,
      windowMs: 60_000,
      clock: () => now,
      sleep: immediateSleep
    });
    await planner.plan({key: "a", execute: async () => 1});
    await planner.plan({key: "b", execute: async () => 2});
    await assert.rejects(
      () => planner.plan({key: "c", execute: async () => 3}),
      error => error.category === ERROR_CATEGORIES.BUDGET_EXCEEDED
    );
    assert.equal(planner.stats.budgetExceeded, 1);

    // after the window elapses, the budget resets
    now += 61_000;
    const r = await planner.plan({key: "c", execute: async () => 3});
    assert.equal(r.data, 3);
  });

  test("cache awareness: fresh entries skip the network and are stored on miss", async () => {
    const planner = new RequestPlanner({sleep: immediateSleep});
    const cacheStore = new CacheStore({backend: new MemoryStorage()});
    let calls = 0;
    const execute = async () => {
      calls += 1;
      return {v: 42};
    };
    const first = await planner.plan({
      key: "k", cacheKey: "ck", cacheStore, maxAgeMs: 60_000, execute
    });
    assert.equal(first.source, "network");
    assert.equal(first.data.v, 42);

    const second = await planner.plan({
      key: "k", cacheKey: "ck", cacheStore, maxAgeMs: 60_000, execute
    });
    assert.equal(second.source, "cache");
    assert.equal(second.data.v, 42);
    assert.equal(calls, 1);
    assert.equal(planner.stats.cacheHits, 1);
  });

  test("forceRefresh bypasses a fresh cache entry and replaces it", async () => {
    const planner = new RequestPlanner({sleep: immediateSleep});
    const cacheStore = new CacheStore({backend: new MemoryStorage()});
    await cacheStore.set("ck", {data: {v: 1}, timestamp: Date.now(), durationHours: 1});
    const result = await planner.plan({
      key: "refresh",
      cacheKey: "ck",
      cacheStore,
      maxAgeMs: 60_000,
      forceRefresh: true,
      execute: async () => ({v: 2})
    });
    assert.equal(result.source, "network");
    assert.deepEqual((await cacheStore.read("ck")).entry.data, {v: 2});
  });

  test("logical cancellation throws CANCELLED and stops retries", async () => {
    const planner = new RequestPlanner({retries: 5, sleep: immediateSleep});
    let attempts = 0;
    const execute = async () => {
      attempts += 1;
      throw new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "flaky");
    };
    const promise = planner.plan({key: "k", execute, retryable: true}).catch(error => error);
    planner.abort("k");
    const result = await promise;
    assert.equal(result.category, ERROR_CATEGORIES.CANCELLED);
    // abort() fires before the queued executor microtask runs, so execute never ran
    assert.equal(attempts, 0);
  });

  test("rejects plan() without a key or execute", async () => {
    const planner = new RequestPlanner();
    await assert.rejects(() => planner.plan({key: "", execute: async () => 1}), /key/);
    await assert.rejects(() => planner.plan({key: "k"}), /execute/);
  });

  test("batches with sequential batches and per-item results", async () => {
    const planner = new RequestPlanner({sleep: immediateSleep});
    const items = Array.from({length: 10}, (_, i) => ({
      key: `b:${i}`,
      retryable: false,
      execute: async () => i
    }));
    const results = await planner.batch(items, {batchSize: 4});
    assert.equal(results.length, 10);
    assert.ok(results.every(r => r.ok));
    assert.deepEqual(results.map(r => r.value.data).sort((a, b) => a - b),
      [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});
