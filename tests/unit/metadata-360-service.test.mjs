import test from "node:test";
import assert from "node:assert/strict";
import {CacheStore} from "../../addon/shared/cache.js";
import {MemoryStorage} from "../../addon/shared/storage.js";
import {
  Metadata360Service, METADATA_360_RELATIONSHIP_LIMIT,
  normalizeMetadata360SearchRecord, calculateMetadata360Impact
} from "../../addon/shared/metadata-360-service.js";
import {buildMetadata360AIContext} from "../../addon/shared/ai-context.js";
import {createComponent} from "../../addon/shared/component-model.js";

const now = 1_750_000_000_000;
const flowRecord = {
  DurableId: "301000000000001AAA",
  ApiName: "Account_Automation",
  Label: "Account Automation",
  ProcessType: "AutoLaunchedFlow",
  IsActive: true,
  ManageableState: "unmanaged"
};

function dependency(index, direction = "usedBy") {
  const selected = flowRecord.DurableId;
  return direction === "usedBy" ? {
    MetadataComponentId: `01p00000000${String(index).padStart(4, "0")}AAA`,
    MetadataComponentName: `Caller${index}`,
    MetadataComponentType: "ApexClass",
    RefMetadataComponentId: selected,
    RefMetadataComponentName: flowRecord.ApiName,
    RefMetadataComponentType: "Flow"
  } : {
    MetadataComponentId: selected,
    MetadataComponentName: flowRecord.ApiName,
    MetadataComponentType: "Flow",
    RefMetadataComponentId: `01p00000000${String(index).padStart(4, "0")}AAA`,
    RefMetadataComponentName: `Target${index}`,
    RefMetadataComponentType: "ApexClass"
  };
}

function capabilities(overrides = {}) {
  return {
    searchMetadataComponents: async type => ({records: type === "Flow" ? [flowRecord] : [], source: "REST Query API"}),
    getDependencies: async (_id, {direction}) => ({records: [dependency(1, direction)]}),
    ...overrides
  };
}

function service(options = {}) {
  return new Metadata360Service({capabilities: capabilities(),
    orgId: "example.my.salesforce.com",
    cacheStore: new CacheStore({backend: new MemoryStorage()}),
    now: () => now,
    ...options});
}

test("normalizes multiple supported component identities without raw bodies", () => {
  const flow = normalizeMetadata360SearchRecord(flowRecord, "Flow", {orgId: "org", retrievedAt: now});
  const field = normalizeMetadata360SearchRecord({DurableId: "Account.Industry",
    QualifiedApiName: "Industry",
    Label: "Industry",
    EntityDefinition: {QualifiedApiName: "Account"}}, "CustomField", {retrievedAt: now});
  assert.equal(flow.component.apiName, "Account_Automation");
  assert.equal(flow.active, true);
  assert.equal(field.component.apiName, "Account.Industry");
  assert.equal(field.parentObject, "Account");
  assert.equal(Object.prototype.hasOwnProperty.call(flow.component.metadata, "Body"), false);
});

test("scoped search caches results and preserves explicit source state", async () => {
  let calls = 0;
  const instance = service({capabilities: capabilities({searchMetadataComponents: async () => {
    calls += 1;
    return {records: [flowRecord, flowRecord], source: "REST Query API"};
  }})});
  const first = await instance.search("Account", {type: "Flow"});
  const second = await instance.search("Account", {type: "Flow"});
  assert.equal(first.results.length, 1);
  assert.equal(first.sourceStates.Flow.state, "available");
  assert.equal(second.cacheState, "fresh");
  assert.equal(calls, 1);
});

test("All search returns partial results without converting source failure to no match", async () => {
  const instance = service({capabilities: capabilities({searchMetadataComponents: async type => {
    if (type === "ApexClass") throw new Error("No tooling access");
    return {records: type === "Flow" ? [flowRecord] : [], source: "Salesforce API"};
  }})});
  const result = await instance.search("Account", {type: "All"});
  assert.equal(result.results.length, 1);
  assert.equal(result.sourceStates.ApexClass.state, "unavailable");
  assert.equal(result.sourceStates.Flow.state, "available");
});

test("profile builds directional evidence and deterministic impact", async () => {
  const instance = service();
  const item = normalizeMetadata360SearchRecord(flowRecord, "Flow", {retrievedAt: now});
  const profile = await instance.loadProfile(item);
  assert.equal(profile.dependencies.items.length, 1);
  assert.equal(profile.usedBy.items.length, 1);
  assert.equal(profile.impact.level, "Medium");
  assert.ok(profile.evidence.every(entry => entry.id));
  assert.equal(profile.access.state, "notRequested");
  assert.equal(profile.usage.state, "notRequested");
});

test("a dependency endpoint can become a profile without inventory metadata", async () => {
  const instance = service();
  const component = createComponent({id: "01p000000000002AAA",
    type: "ApexClass",
    apiName: "AccountHelper",
    orgId: "org",
    retrievedAt: now});
  const profile = await instance.loadProfile({component,
    status: "Unavailable",
    inventorySource: "Verified Salesforce dependency evidence"});
  assert.equal(profile.component.apiName, "AccountHelper");
  assert.equal(profile.sourceStates.inventory.state, "available");
});

test("partial dependency failure produces Unknown instead of a false low-impact claim", async () => {
  const instance = service({capabilities: capabilities({getDependencies: async (_id, {direction}) => {
    if (direction === "usedBy") throw new Error("Forbidden");
    return {records: []};
  }})});
  const profile = await instance.loadProfile(normalizeMetadata360SearchRecord(flowRecord, "Flow", {retrievedAt: now}));
  assert.equal(profile.impact.level, "Unknown");
  assert.equal(profile.usedBy.state, "unavailable");
  assert.ok(profile.risks.some(risk => risk.level === "Unknown"));
});

test("large graphs are bounded while verified source counts remain visible", async () => {
  const count = 160;
  const instance = service({capabilities: capabilities({getDependencies: async (_id, {direction}) => ({
    records: Array.from({length: count}, (_, index) => dependency(index, direction))
  })})});
  const profile = await instance.loadProfile(normalizeMetadata360SearchRecord(flowRecord, "Flow", {retrievedAt: now}));
  assert.equal(profile.relationships.length, METADATA_360_RELATIONSHIP_LIMIT);
  assert.equal(profile.sourceStates.usedBy.count, count);
  assert.equal(profile.sourceStates.usedBy.truncated, true);
  assert.equal(profile.impact.confirmedReferences, count);
  assert.ok(profile.limitations.some(item => item.includes("bounded")));
});

test("access and usage are lazy and reuse injected feature services", async () => {
  let permissionCalls = 0;
  let usageCalls = 0;
  const objectItem = normalizeMetadata360SearchRecord({DurableId: "Account.Industry",
    QualifiedApiName: "Industry",
    Label: "Industry",
    EntityDefinition: {QualifiedApiName: "Account"}}, "CustomField", {retrievedAt: now});
  const instance = service({
    permissionService: {analyze: async ({mode, subject}) => {
      permissionCalls += 1;
      return {status: "complete", mode, subject, summary: {grants: 2}, evidence: [], relationships: [], limitations: []};
    }},
    unusedService: {analyzeComponent: async item => {
      usageCalls += 1;
      return {classification: "Possibly Unused",
        confidence: "low",
        reason: item.component.apiName,
        limitations: [],
        evidence: [],
        relationships: [],
        evidenceIds: []};
    }}
  });
  const profile = await instance.loadProfile(objectItem);
  assert.equal(permissionCalls, 0);
  assert.equal(usageCalls, 0);
  assert.equal((await instance.loadAccess(profile)).state, "available");
  assert.equal((await instance.loadUsage(profile)).classification, "Possibly Unused");
  assert.equal(permissionCalls, 1);
  assert.equal(usageCalls, 1);
});

test("unsupported integrations remain explicit and AI context is evidence bounded", async () => {
  const instance = service();
  const profile = await instance.loadProfile(normalizeMetadata360SearchRecord(flowRecord, "Flow", {retrievedAt: now}));
  const access = await instance.loadAccess(profile);
  const context = buildMetadata360AIContext(profile, {access});
  assert.equal(access.state, "unsupported");
  assert.equal(context.contextType, "metadata");
  assert.ok(context.verifiedEvidence.length > 0);
  assert.ok(context.limitations.length > 0);
});

test("impact is Unknown when evidence is unavailable", () => {
  assert.equal(calculateMetadata360Impact({dependencyState: "partial"}).level, "Unknown");
});
