import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {
  InMemoryIDBStore,
  applyBounds,
  IntelligenceRepository,
  DEFAULT_INTELLIGENCE_STORES,
  createComponent,
  createRelationship,
  createEvidence,
  RELATIONSHIP_TYPES,
  EVIDENCE_SOURCE_TYPES
} from "../../addon/shared/index.js";

describe("IndexedDB foundation (in-memory implementation)", () => {
  const stores = {
    snapshots: {maxEntries: 3, maxAgeMs: 100_000},
    evidence: {}
  };

  test("open/get/put/delete/getAll/count/clear round-trip", async () => {
    const idb = await new InMemoryIDBStore({stores}).open();
    await idb.put("evidence", "ev-1", {payload: {n: 1}, timestamp: 1000});
    const read = await idb.get("evidence", "ev-1");
    assert.deepEqual(read, {payload: {n: 1}, timestamp: 1000});
    assert.equal(await idb.count("evidence"), 1);
    await idb.put("evidence", "ev-2", {payload: {n: 2}, timestamp: 2000});
    assert.equal((await idb.getAll("evidence")).length, 2);
    await idb.delete("evidence", "ev-1");
    assert.equal(await idb.get("evidence", "ev-1"), null);
    await idb.clear("evidence");
    assert.equal(await idb.count("evidence"), 0);
  });

  test("cloned reads protect stored values from caller mutation", async () => {
    const idb = await new InMemoryIDBStore({stores}).open();
    await idb.put("evidence", "ev-1", {payload: {n: 1}});
    const read = await idb.get("evidence", "ev-1");
    read.payload.n = 999;
    const reread = await idb.get("evidence", "ev-1");
    assert.equal(reread.payload.n, 1);
  });

  test("bounded growth evicts oldest entries first (maxEntries)", async () => {
    const idb = await new InMemoryIDBStore({stores}).open();
    const now = Date.now();
    for (let i = 1; i <= 5; i += 1) {
      // newest entry gets the most recent timestamp so the maxAgeMs filter does not interfere
      await idb.put("snapshots", `s-${i}`, {value: i, timestamp: now - ((6 - i) * 1000)});
    }
    assert.equal(await idb.count("snapshots"), 3);
    const remaining = await idb.getAll("snapshots");
    assert.deepEqual(remaining.map(x => x.value).sort(), [3, 4, 5]);
  });

  test("bounded growth evicts expired entries (maxAgeMs)", async () => {
    const idb = await new InMemoryIDBStore({stores}).open();
    const now = Date.now();
    await idb.put("snapshots", "old", {value: 0, timestamp: now - 200_000});
    await idb.put("snapshots", "new", {value: 1, timestamp: now - 50_000});
    const all = await idb.getAll("snapshots");
    // old is past maxAgeMs -> dropped even before maxEntries is hit
    assert.deepEqual(all.map(x => x.value), [1]);
  });

  test("putMany commits a collection and applies bounded growth once", async () => {
    const idb = await new InMemoryIDBStore({stores}).open();
    const now = Date.now();
    await idb.putMany("snapshots", Array.from({length: 5}, (_, index) => [
      `batch-${index}`,
      {value: index, timestamp: now - ((5 - index) * 1000)}
    ]));
    assert.equal(await idb.count("snapshots"), 3);
    assert.deepEqual((await idb.getAll("snapshots")).map(item => item.value).sort(), [2, 3, 4]);
  });

  test("unknown store names throw", async () => {
    const idb = await new InMemoryIDBStore({stores}).open();
    await assert.rejects(() => idb.get("missing", "k"), /Unknown object store/);
  });

  test("closed stores reject further operations", async () => {
    const idb = await new InMemoryIDBStore({stores}).open();
    await idb.close();
    await assert.rejects(() => idb.get("evidence", "k"), /closed/);
  });
});

describe("applyBounds helper", () => {
  test("evicts oldest when over maxEntries", () => {
    const entries = [
      ["a", {timestamp: 1}],
      ["b", {timestamp: 5}],
      ["c", {timestamp: 3}]
    ];
    const bounded = applyBounds(entries, {maxEntries: 2});
    assert.deepEqual(bounded.map(([k]) => k).sort(), ["b", "c"]);
  });

  test("drops entries older than maxAgeMs", () => {
    const entries = [
      ["a", {timestamp: 1000}],
      ["b", {timestamp: 5000}]
    ];
    const now = 6000;
    const bounded = applyBounds(entries, {maxAgeMs: 4000, now});
    assert.deepEqual(bounded.map(([k]) => k), ["b"]);
  });

  test("untimed entries sort as oldest for count eviction (age never assumed fresh)", () => {
    const entries = [
      ["untimed", {data: 1}],
      ["old", {timestamp: 1}],
      ["recent", {timestamp: 100}]
    ];
    const bounded = applyBounds(entries, {maxEntries: 2});
    assert.deepEqual(bounded.map(([k]) => k).sort(), ["old", "recent"]);
  });
});

describe("intelligence repository", () => {
  test("serializes canonical intelligence artifacts and retrieves graph edges", async () => {
    const store = new InMemoryIDBStore({stores: DEFAULT_INTELLIGENCE_STORES});
    const repository = await new IntelligenceRepository({store}).open();
    const now = Date.now();
    const flow = createComponent({type: "Flow", apiName: "Order_Flow", orgId: "00D000000000000"});
    const object = createComponent({type: "CustomObject", apiName: "Order__c", orgId: "00D000000000000"});
    const evidence = createEvidence({
      id: "evidence:1",
      sourceType: EVIDENCE_SOURCE_TYPES.API_QUERY,
      sourceComponent: flow
    });
    const relationship = createRelationship({
      source: flow,
      target: object,
      type: RELATIONSHIP_TYPES.STATIC_REFERENCE,
      evidenceId: evidence.id
    });

    await repository.putComponent(flow);
    await repository.putComponent(object);
    await repository.putEvidence(evidence);
    await repository.putRelationship(relationship);
    await repository.putSnapshot({
      id: "snapshot:1",
      scope: flow.key,
      retrievedAt: now,
      componentKeys: [flow.key, object.key],
      relationshipIds: [relationship.id],
      evidenceIds: [evidence.id]
    });
    await repository.putAnalysisResult({
      id: "analysis:1",
      componentKey: flow.key,
      conclusion: "No conclusion",
      generatedAt: now,
      evidenceIds: [evidence.id]
    });

    assert.deepEqual(await repository.getComponent(flow.key), flow);
    assert.equal((await repository.listRelationshipsFor(flow.key))[0].id, relationship.id);
    assert.deepEqual(await repository.getEvidence(evidence.id), evidence);
    assert.equal((await repository.getSnapshot("snapshot:1")).scope, flow.key);
    assert.equal((await repository.getAnalysisResult("analysis:1")).conclusion, "No conclusion");
  });

  test("bulk repository methods use one store batch per artifact collection", async () => {
    const store = new InMemoryIDBStore({stores: DEFAULT_INTELLIGENCE_STORES});
    await store.open();
    const originalPutMany = store.putMany.bind(store);
    const batches = [];
    store.putMany = async (name, entries) => {
      batches.push({name, count: entries.length});
      return originalPutMany(name, entries);
    };
    const repository = new IntelligenceRepository({store});
    const components = ["One__c", "Two__c"].map(apiName => createComponent({type: "CustomObject", apiName}));

    await repository.putComponents(components);

    assert.deepEqual(batches, [{name: "components", count: 2}]);
    assert.equal((await store.getAll("components")).length, 2);
  });

  test("rejects snapshots and analysis results that try to persist Salesforce records", async () => {
    const store = new InMemoryIDBStore({stores: DEFAULT_INTELLIGENCE_STORES});
    const repository = await new IntelligenceRepository({store}).open();
    const snapshot = {
      id: "snapshot:records",
      scope: "scope",
      retrievedAt: 1,
      componentKeys: [],
      relationshipIds: [],
      evidenceIds: [],
      records: [{Id: "001000000000000"}]
    };
    await assert.rejects(() => repository.putSnapshot(snapshot), /must not contain Salesforce records/);
  });
});
