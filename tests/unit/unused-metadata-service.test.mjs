import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  UnusedMetadataService, UNUSED_CLASSIFICATIONS, UNUSED_MODES,
  COMPONENT_TYPES, CacheStore, MemoryStorage,
  InMemoryIDBStore, IntelligenceRepository, DEFAULT_INTELLIGENCE_STORES,
  ERROR_CATEGORIES, SalesforceError, extractDetailReferences
} from "../../addon/shared/index.js";

const ids = {
  object: "01I000000000001",
  field: "00N000000000001",
  flow: "300000000000001",
  flowVersion: "301000000000001",
  apex: "01p000000000001",
  trigger: "01q000000000001",
  rule: "03d000000000001",
  layout: "00h000000000001"
};

function inventories(overrides = {}) {
  return {
    // As the capability layer returns them: Tooling DeveloperName without __c, and the real API name beside it.
    CustomObject: [{Id: ids.object, DeveloperName: "Invoice", QualifiedApiName: "Invoice__c", MasterLabel: "Invoice", DeploymentStatus: "Deployed"}],
    CustomField: [{Id: ids.field, DeveloperName: "Legacy", QualifiedApiName: "Legacy__c", TableEnumOrId: "Account"}],
    Flow: [{DurableId: ids.flow,
      ApiName: "Order_Flow",
      Label: "Order Flow",
      IsActive: true,
      LatestVersionId: ids.flowVersion}],
    ApexClass: [{Id: ids.apex, Name: "OrderService", Status: "Active"}],
    ApexTrigger: [{Id: ids.trigger, Name: "OrderTrigger", Status: "Active", TableEnumOrId: "Account"}],
    ValidationRule: [{Id: ids.rule,
      ValidationName: "Legacy_Check",
      Active: false,
      EntityDefinition: {QualifiedApiName: "Account"}}],
    Layout: [{Id: ids.layout, Name: "Account Layout", EntityDefinition: {QualifiedApiName: "Account"}}],
    ...overrides
  };
}

function capabilities({data = inventories(), dependencies = [], fail = {}, detail = {Metadata: {formula: "Account.Legacy__c"}}} = {}) {
  const calls = [];
  const methodType = {
    listCustomObjects: "CustomObject",
    listCustomFields: "CustomField",
    listFlowDefinitionViews: "Flow",
    listApexClasses: "ApexClass",
    listApexTriggers: "ApexTrigger",
    listValidationRules: "ValidationRule",
    listLayouts: "Layout"
  };
  const result = {calls};
  for (const [method, type] of Object.entries(methodType)) {
    result[method] = async () => {
      calls.push(method);
      if (fail[type]) throw fail[type];
      return {records: data[type] || []};
    };
  }
  result.listMetadataDependencies = async () => {
    calls.push("listMetadataDependencies");
    if (fail.dependencies) throw fail.dependencies;
    return {records: dependencies};
  };
  result.getDependencies = async (id, {direction}) => {
    calls.push(`getDependencies:${direction}:${id}`);
    if (fail.deepDependencies) throw fail.deepDependencies;
    return {records: dependencies};
  };
  result.getUnusedMetadataDetail = async request => {
    calls.push(`detail:${request.type}:${request.id}`);
    if (fail.detail) throw fail.detail;
    return detail;
  };
  return result;
}

function fieldReference() {
  return {
    MetadataComponentId: ids.flow,
    MetadataComponentName: "Order_Flow",
    MetadataComponentType: "Flow",
    RefMetadataComponentId: ids.field,
    RefMetadataComponentName: "Account.Legacy__c",
    RefMetadataComponentType: "CustomField"
  };
}

async function repository() {
  const store = new InMemoryIDBStore({stores: DEFAULT_INTELLIGENCE_STORES});
  return new IntelligenceRepository({store}).open();
}

describe("Likely Unused Metadata evidence service", () => {
  test("supports all seven metadata types, including Custom Object, and classifies a Flow-referenced field", async () => {
    const service = new UnusedMetadataService({capabilities: capabilities({dependencies: [fieldReference()]}), orgId: "org"});
    const scan = await service.scan();
    assert.deepEqual(new Set(scan.results.map(item => item.candidate.component.type)), new Set([
      COMPONENT_TYPES.CUSTOM_OBJECT, COMPONENT_TYPES.CUSTOM_FIELD, COMPONENT_TYPES.FLOW, COMPONENT_TYPES.APEX_CLASS,
      COMPONENT_TYPES.APEX_TRIGGER, COMPONENT_TYPES.VALIDATION_RULE, COMPONENT_TYPES.LAYOUT
    ]));
    const object = scan.results.find(item => item.candidate.component.type === COMPONENT_TYPES.CUSTOM_OBJECT);
    assert.equal(object.candidate.component.label, "Invoice");
    assert.equal(object.candidate.metadataFullName, "Invoice__c");
    const field = scan.results.find(item => item.candidate.component.type === COMPONENT_TYPES.CUSTOM_FIELD);
    assert.equal(field.classification, UNUSED_CLASSIFICATIONS.REFERENCED);
    assert.equal(field.confidence, "high");
    assert.equal(field.evidenceCounts.flowReferences, 1);
    assert.equal(field.impact.usedBy.length, 1);
    assert.equal(scan.results.find(item => item.candidate.component.type === COMPONENT_TYPES.LAYOUT)
      .candidate.metadataFullName, "Account-Account Layout");
  });

  test("a verified Apex reference is Referenced and overrides missing runtime evidence", async () => {
    const dependency = {...fieldReference(),
      MetadataComponentId: ids.apex,
      MetadataComponentName: "OrderService",
      MetadataComponentType: "ApexClass"};
    const scan = await new UnusedMetadataService({capabilities: capabilities({dependencies: [dependency]})}).scan();
    const field = scan.results.find(item => item.candidate.component.type === COMPONENT_TYPES.CUSTOM_FIELD);
    assert.equal(field.classification, UNUSED_CLASSIFICATIONS.REFERENCED);
    assert.equal(field.evidenceCounts.apexReferences, 1);
    assert.ok(field.missingEvidence.some(item => item.source === "Runtime usage"));
  });

  test("Validation Rule and Layout references are separately counted", async () => {
    const base = fieldReference();
    const dependencies = [
      {...base, MetadataComponentId: ids.rule, MetadataComponentName: "Account.Legacy_Check", MetadataComponentType: "ValidationRule"},
      {...base, MetadataComponentId: ids.layout, MetadataComponentName: "Account Layout", MetadataComponentType: "Layout"}
    ];
    const scan = await new UnusedMetadataService({capabilities: capabilities({dependencies})}).scan();
    const field = scan.results.find(item => item.candidate.component.type === COMPONENT_TYPES.CUSTOM_FIELD);
    assert.equal(field.evidenceCounts.validationReferences, 1);
    assert.equal(field.evidenceCounts.layoutReferences, 1);
    assert.equal(field.classification, UNUSED_CLASSIFICATIONS.REFERENCED);
  });

  test("Quick Scan with no detected references remains Possibly Unused", async () => {
    const scan = await new UnusedMetadataService({capabilities: capabilities()}).scan({mode: UNUSED_MODES.QUICK});
    const layout = scan.results.find(item => item.candidate.component.type === COMPONENT_TYPES.LAYOUT);
    assert.equal(layout.classification, UNUSED_CLASSIFICATIONS.POSSIBLY_UNUSED);
    assert.equal(layout.confidence, "low");
    assert.match(layout.limitations.join(" "), /External integrations/);
  });

  test("active metadata is Likely Used but an incoming reference takes precedence", async () => {
    const dependency = {...fieldReference(),
      RefMetadataComponentId: ids.flow,
      RefMetadataComponentName: "Order_Flow",
      RefMetadataComponentType: "Flow"};
    const withoutReference = await new UnusedMetadataService({capabilities: capabilities()}).scan();
    const activeFlow = withoutReference.results.find(item => item.candidate.component.type === COMPONENT_TYPES.FLOW);
    assert.equal(activeFlow.classification, UNUSED_CLASSIFICATIONS.LIKELY_USED);
    assert.ok(activeFlow.evidence.some(item => item.source === "Salesforce inventory: Flows"
      && item.payload.active === true));
    const withReference = await new UnusedMetadataService({capabilities: capabilities({dependencies: [dependency]})}).scan();
    assert.equal(withReference.results.find(item => item.candidate.component.type === COMPONENT_TYPES.FLOW).classification,
      UNUSED_CLASSIFICATIONS.REFERENCED);
  });

  test("dependency authorization or API failure never creates an unused conclusion", async () => {
    for (const category of [ERROR_CATEGORIES.AUTHORIZATION, ERROR_CATEGORIES.SERVER_ERROR]) {
      const error = new SalesforceError(category, "dependency unavailable");
      const scan = await new UnusedMetadataService({capabilities: capabilities({fail: {dependencies: error}})}).scan();
      const field = scan.results.find(item => item.candidate.component.type === COMPONENT_TYPES.CUSTOM_FIELD);
      assert.equal(field.classification, UNUSED_CLASSIFICATIONS.INSUFFICIENT_EVIDENCE);
      assert.equal(scan.dependencyState.state, "unavailable");
    }
  });

  test("one failed inventory is explicit and does not erase successful types", async () => {
    const scan = await new UnusedMetadataService({capabilities: capabilities({fail: {
      Layout: new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "layout denied")
    }})}).scan();
    assert.equal(scan.sourceStates.Layout.state, "unavailable");
    assert.equal(scan.results.some(item => item.candidate.component.type === COMPONENT_TYPES.LAYOUT), false);
    assert.ok(scan.results.length > 0);
  });

  test("Deep Analysis only yields Likely Unused for inspected inactive metadata", async () => {
    const service = new UnusedMetadataService({capabilities: capabilities()});
    const scan = await service.scan();
    const rule = scan.results.find(item => item.candidate.component.type === COMPONENT_TYPES.VALIDATION_RULE);
    assert.equal(rule.classification, UNUSED_CLASSIFICATIONS.POSSIBLY_UNUSED);
    const deep = await service.deepAnalyze(rule);
    assert.equal(deep.classification, UNUSED_CLASSIFICATIONS.LIKELY_UNUSED);
    assert.equal(deep.confidence, "medium");
    assert.equal(deep.sourceDetail.state, "available");
    assert.ok(deep.evidence.some(item => item.source === "Selected Salesforce metadata detail"
      && item.payload.definitionInspected === true));
  });

  test("failed deep source inspection remains Possibly Unused with explicit missing evidence", async () => {
    const service = new UnusedMetadataService({capabilities: capabilities({fail: {
      detail: new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "source denied")
    }})});
    const rule = (await service.scan()).results.find(item => item.candidate.component.type === COMPONENT_TYPES.VALIDATION_RULE);
    const deep = await service.deepAnalyze(rule);
    assert.equal(deep.classification, UNUSED_CLASSIFICATIONS.POSSIBLY_UNUSED);
    assert.ok(deep.missingEvidence.some(item => item.source === "Definition/source inspection" && item.state === "Unavailable"));
  });

  test("deep analysis builds outgoing static impact without treating it as incoming usage", async () => {
    const service = new UnusedMetadataService({capabilities: capabilities()});
    const rule = (await service.scan()).results.find(item => item.candidate.component.type === COMPONENT_TYPES.VALIDATION_RULE);
    const deep = await service.deepAnalyze(rule);
    assert.ok(deep.impact.dependsOn.some(item => item.targetComponent.apiName === "Account.Legacy__c"));
    assert.equal(deep.impact.usedBy.length, 0);
  });

  test("snapshots record observation start and compare additions/removals", async () => {
    const repo = await repository();
    const data = inventories();
    const caps = capabilities({data});
    const service = new UnusedMetadataService({capabilities: caps,
      orgId: "org",
      repository: repo,
      cacheMaxAgeMs: 0,
      now: (() => { let value = Date.now(); return () => ++value; })()});
    const first = await service.scan();
    data.Layout = [];
    data.ApexClass.push({Id: "01p000000000002", Name: "NewClass"});
    const second = await service.scan({forceRefresh: true});
    assert.equal(first.comparison.added.length, 7);
    assert.equal(second.comparison.added.length, 1);
    assert.equal(second.comparison.removed.length, 1);
    assert.equal(second.comparison.historicalObservationBegan, first.analyzedAt);
  });

  test("fresh cache prevents repeated API calls and a failed refresh preserves it", async () => {
    const data = inventories();
    const caps = capabilities({data});
    const cache = new CacheStore({backend: new MemoryStorage()});
    const service = new UnusedMetadataService({capabilities: caps, cacheStore: cache});
    const first = await service.scan();
    const calls = caps.calls.length;
    const cached = await service.scan();
    assert.equal(cached.cacheState, "fresh");
    assert.equal(caps.calls.length, calls);
    Object.keys(data).forEach(type => { data[type] = null; });
    for (const method of ["listCustomObjects", "listCustomFields", "listFlowDefinitionViews", "listApexClasses", "listApexTriggers", "listValidationRules", "listLayouts"]) {
      caps[method] = async () => { throw new Error("refresh failed"); };
    }
    const stale = await service.scan({forceRefresh: true});
    assert.equal(stale.cacheState, "stale");
    assert.equal(stale.results.length, first.results.length);
    assert.match(stale.refreshError.message, /refresh failed/);
    const preserved = await service.scan();
    assert.equal(preserved.results.length, first.results.length);
  });

  test("a dependency-source failure during refresh preserves the last successful classifications", async () => {
    const caps = capabilities();
    const service = new UnusedMetadataService({capabilities: caps,
      cacheStore: new CacheStore({backend: new MemoryStorage()})});
    const first = await service.scan();
    caps.listMetadataDependencies = async () => {
      throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "dependency refresh denied");
    };

    const stale = await service.scan({forceRefresh: true});

    assert.equal(stale.cacheState, "stale");
    assert.equal(stale.results.length, first.results.length);
    assert.deepEqual(stale.results.map(item => item.classification), first.results.map(item => item.classification));
    assert.match(stale.refreshError.message, /dependency refresh denied/);
  });

  test("large inventories are analyzed incrementally and report real progress", async () => {
    const many = Array.from({length: 1200}, (_, index) => ({
      Id: `01p${String(index).padStart(12, "0")}`,
      Name: `Class_${index}`
    }));
    const progress = [];
    const service = new UnusedMetadataService({capabilities: capabilities({data: inventories({ApexClass: many})})});
    const scan = await service.scan({onProgress: item => progress.push(item)});
    assert.equal(scan.results.filter(item => item.candidate.component.type === COMPONENT_TYPES.APEX_CLASS).length, 1200);
    assert.ok(progress.some(item => item.stage === "classify" && item.completed === scan.results.length));
  });

  test("cancellation stops analysis without producing a misleading result", async () => {
    const controller = new AbortController();
    controller.abort();
    const service = new UnusedMetadataService({capabilities: capabilities()});
    await assert.rejects(() => service.scan({signal: controller.signal}),
      error => error.category === ERROR_CATEGORIES.CANCELLED);
  });

  test("untrusted metadata remains inert text in normalized results", async () => {
    const malicious = '<img src=x onerror="globalThis.pwned=true">';
    const data = inventories({ApexClass: [{Id: ids.apex, Name: malicious}]});
    const result = await new UnusedMetadataService({capabilities: capabilities({data})}).scan();
    const item = result.results.find(candidate => candidate.candidate.component.type === COMPONENT_TYPES.APEX_CLASS);
    assert.equal(item.candidate.component.apiName, malicious);
    assert.equal(globalThis.pwned, undefined);
  });

  test("minimal static extraction documents its deliberately narrow coverage", () => {
    const candidate = {component: {type: COMPONENT_TYPES.APEX_CLASS}};
    const refs = extractDetailReferences(candidate, {Body: "Account.Legacy__c = value;"});
    assert.deepEqual(refs, [{type: COMPONENT_TYPES.CUSTOM_FIELD, apiName: "Account.Legacy__c", sourcePath: "Static source token"}]);
  });
});
