import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {
  CACHE_STATES,
  evaluateEntry,
  isFresh,
  makeCacheEntry,
  CacheStore,
  MemoryStorage
} from "../../addon/shared/index.js";

describe("cache semantics", () => {
  const now = 1_700_000_000_000;

  test("missing entries evaluate to MISSING", () => {
    const result = evaluateEntry(null, {now});
    assert.equal(result.state, CACHE_STATES.MISSING);
  });

  test("entries without a data field are treated as MISSING", () => {
    const result = evaluateEntry({timestamp: now - 100}, {now});
    assert.equal(result.state, CACHE_STATES.MISSING);
  });

  test("explicitly unavailable entries are never presented as truth", () => {
    const entry = makeCacheEntry(null, {unavailable: true, now, durationHours: 24});
    const result = evaluateEntry(entry, {now});
    assert.equal(result.state, CACHE_STATES.UNAVAILABLE);
  });

  test("entries without timestamp can never be FRESH", () => {
    const result = evaluateEntry({data: {x: 1}}, {now});
    assert.equal(result.state, CACHE_STATES.STALE);
  });

  test("fresh while within durationHours, stale after (self-describing TTL)", () => {
    const entry = makeCacheEntry({sobjects: []}, {durationHours: 1, now});
    assert.equal(evaluateEntry(entry, {now}).state, CACHE_STATES.FRESH);
    assert.equal(evaluateEntry(entry, {now: now + 3600_000}).state, CACHE_STATES.FRESH);
    assert.equal(evaluateEntry(entry, {now: now + 3600_001}).state, CACHE_STATES.STALE);
    assert.equal(isFresh(entry, {now}), true);
  });

  test("maxAgeMs fallback applies when the entry carries no durationHours", () => {
    const entry = makeCacheEntry({data: 1}, {now});
    assert.equal(evaluateEntry(entry, {maxAgeMs: 1000, now: now + 500}).state, CACHE_STATES.FRESH);
    assert.equal(evaluateEntry(entry, {maxAgeMs: 1000, now: now + 1500}).state, CACHE_STATES.STALE);
  });

  test("freshness aging reports the actual age in ms", () => {
    const entry = makeCacheEntry(1, {durationHours: 1, now});
    const result = evaluateEntry(entry, {now: now + 60_000});
    assert.equal(result.ageMs, 60_000);
  });
});

describe("CacheStore", () => {
  test("read/readIfFresh round-trip against a memory backend", async () => {
    const store = new CacheStore({backend: new MemoryStorage()});
    const entry = makeCacheEntry({v: 1}, {durationHours: 1, now: 1_000_000});
    await store.set("k", entry);
    // now exactly at retrieval time => fresh
    const fresh = await store.read("k", {maxAgeMs: 3600_000, now: 1_000_000});
    assert.equal(fresh.state, CACHE_STATES.FRESH);
    assert.equal(fresh.entry.data.v, 1);
    const hit = await store.readIfFresh("k", {maxAgeMs: 3600_000, now: 1_000_000});
    assert.equal(hit.state, CACHE_STATES.FRESH);
    await store.remove("k");
    const gone = await store.read("k", {now: 1_000_000});
    assert.equal(gone.state, CACHE_STATES.MISSING);
  });
});
