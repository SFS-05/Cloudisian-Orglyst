import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {
  MemoryStorage,
  LocalStorageBacked,
  StorageService,
  STORAGE_TIERS
} from "../../addon/shared/index.js";

function createFakeLocalStorage() {
  const map = new Map();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
    },
    removeItem(key) {
      map.delete(key);
    },
    map
  };
}

describe("memory storage", () => {
  test("get/set/remove/clear/keys round-trip and clone values", async () => {
    const store = new MemoryStorage();
    await store.set("a", {nested: {v: 1}});
    const read = await store.get("a");
    assert.deepEqual(read, {nested: {v: 1}});
    // caller mutations must not corrupt the store
    read.nested.v = 999;
    const reread = await store.get("a");
    assert.equal(reread.nested.v, 1);

    assert.deepEqual(await store.keys(), ["a"]);
    assert.equal(await store.size(), 1);
    await store.set("b", "two");
    await store.remove("a");
    assert.equal(await store.get("a"), null);
    await store.clear();
    assert.equal(await store.size(), 0);
  });

  test("can be seeded from an initial object", async () => {
    const store = new MemoryStorage({initial: {x: [1, 2]}});
    assert.deepEqual(await store.get("x"), [1, 2]);
  });
});

describe("localStorage-backed preferences", () => {
  test("serializes JSON-safe values and treats malformed JSON as missing", async () => {
    const storage = createFakeLocalStorage();
    const prefs = new LocalStorageBacked(storage, {prefix: "sfir_"});
    await prefs.set("aiProvider", {name: "einstein"});
    assert.equal(storage.map.get("sfir_aiProvider"), JSON.stringify({name: "einstein"}));
    assert.deepEqual(await prefs.get("aiProvider"), {name: "einstein"});

    storage.map.set("sfir_bad", "{not json");
    assert.equal(await prefs.get("bad"), null);

    await prefs.remove("aiProvider");
    assert.equal(await prefs.get("aiProvider"), null);
  });

  test("prefix isolates namespaces", async () => {
    const storage = createFakeLocalStorage();
    const orgA = new LocalStorageBacked(storage, {prefix: "orgA_"});
    const orgB = new LocalStorageBacked(storage, {prefix: "orgB_"});
    await orgA.set("k", "a");
    await orgB.set("k", "b");
    assert.equal(await orgA.get("k"), "a");
    assert.equal(await orgB.get("k"), "b");
  });
});

describe("storage service tiering", () => {
  test("wires memory/preferences/indexedDB tiers", () => {
    const idb = {fake: true};
    const service = new StorageService({
      memory: new MemoryStorage(),
      preferences: new LocalStorageBacked(createFakeLocalStorage()),
      indexedDB: idb
    });
    assert.equal(service.getIndexedDB(), idb);
    assert.equal(service.tierFor("MEMORY"), STORAGE_TIERS.MEMORY);
    assert.equal(service.tierFor("INDEXED_DB"), STORAGE_TIERS.INDEXED_DB);
    assert.equal(service.tierFor("PREFERENCES"), STORAGE_TIERS.PREFERENCES);
    assert.equal(service.tierFor("NOPE"), STORAGE_TIERS.MEMORY);
  });
});
