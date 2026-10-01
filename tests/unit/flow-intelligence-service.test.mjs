import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  FlowIntelligenceService,
  parseFlowMetadata,
  buildFlowKnowledge,
  buildFlowMetrics,
  buildFlowGraph,
  analyzeFlow,
  RELATIONSHIP_TYPES,
  ERROR_CATEGORIES,
  SalesforceError,
  CacheStore,
  MemoryStorage
} from "../../addon/shared/index.js";

const definition = {DurableId: "300000000000000",
  ApiName: "Order_Automation",
  Label: "Order Automation",
  ActiveVersionId: "301000000000000",
  ActiveVersionNumber: 7,
  LatestVersionId: "301000000000001",
  LatestVersionNumber: 8,
  ProcessType: "AutoLaunchedFlow"};
const flowVersion = {Id: "301000000000000",
  DefinitionId: definition.DurableId,
  Definition: {DeveloperName: "Order_Automation"},
  MasterLabel: "Order Automation",
  VersionNumber: 7,
  Status: "Active",
  ProcessType: "AutoLaunchedFlow",
  Metadata: {
    processType: "AutoLaunchedFlow",
    startElementReference: "Get_Account",
    start: {triggerType: "RecordAfterSave", object: "Order__c", filterFormula: "{!$Record.Status__c} = 'New'"},
    recordLookups: [{name: "Get_Account", label: "Get Account", object: "Account"}],
    decisions: [{name: "Customer_Decision", label: "Is Customer?", connector: {targetReference: "Update_Order"}}, {name: "Second_Decision", label: "Needs review?"}],
    recordUpdates: [{name: "Update_Order", object: "Order__c", inputAssignments: [{field: "Status__c", value: "{!$Record.Status__c}"}]}, {name: "Update_Account", object: "Account"}],
    actionCalls: [{name: "Call_Apex", actionType: "apex", actionName: "OrderActions.submit"}],
    subflows: [{name: "Notify", flowName: "Order_Notify"}]
  }};

function metadataDefinition(apiName, namespacePrefix = null) {
  return {
    DurableId: null,
    ApiName: apiName,
    Label: null,
    PackageState: null,
    ActiveVersionId: null,
    ActiveVersionNumber: null,
    LatestVersionId: `metadata:${apiName}`,
    LatestVersionNumber: null,
    Status: "unavailable",
    ProcessType: "unavailable",
    MetadataFullName: apiName,
    MetadataNamespacePrefix: namespacePrefix,
    DiscoverySource: "METADATA"
  };
}

describe("Flow Intelligence local parser", () => {
  test("normalizes supported Flow metadata, trigger, nodes and references", () => {
    const model = parseFlowMetadata({flowVersion, definition, orgId: "00D000000000000"});
    assert.equal(model.identity.apiName, "Order_Automation");
    assert.equal(model.start.triggerType, "RecordAfterSave");
    assert.equal(model.start.triggerObject, "Order__c");
    assert.deepEqual(model.start.connectors, [{target: "Get_Account", type: "startElementReference", label: null}]);
    assert.equal(model.elements.length, 7);
    assert.deepEqual(model.references.objects, ["Account", "Order__c"]);
    assert.ok(model.references.fields.includes("Status__c"));
    assert.deepEqual(model.references.apexActions, ["OrderActions.submit"]);
    assert.deepEqual(model.references.subflows, ["Order_Notify"]);
  });

  test("creates evidence-backed static relationships and deterministic findings", () => {
    const model = parseFlowMetadata({flowVersion, definition});
    const knowledge = buildFlowKnowledge(model);
    const analysis = analyzeFlow(model, knowledge);
    assert.ok(analysis.relationships.every(item => item.type === RELATIONSHIP_TYPES.STATIC_REFERENCE));
    assert.ok(analysis.relationships.every(item => item.evidenceId));
    assert.ok(analysis.findings.some(item => item.title === "Apex action present"));
    assert.ok(analysis.findings.some(item => item.title === "Multiple record writes"));
    assert.ok(analysis.findings.some(item => item.title === "Complex branching"));
    assert.ok(analysis.findings.some(item => item.severity === "unknown"));
    assert.ok(analysis.findings.every(item => item.evidenceId));
    assert.ok(analysis.evidence.some(item => item.id === analysis.findings.find(item => item.severity === "unknown").evidenceId));
  });

  test("keeps non-Apex actions classified as other metadata", () => {
    const genericActionVersion = {
      ...flowVersion,
      Metadata: {
        ...flowVersion.Metadata,
        actionCalls: [{name: "Send_Email", actionType: "emailSimple", actionName: "sendEmail"}]
      }
    };

    const model = parseFlowMetadata({flowVersion: genericActionVersion, definition});
    const analysis = analyzeFlow(model);

    assert.deepEqual(model.references.apexActions, []);
    assert.deepEqual(model.references.otherMetadata, ["Action (emailSimple): sendEmail"]);
    assert.equal(analysis.findings.some(item => item.title === "Apex action present"), false);
  });

  test("rejects malformed metadata and leaves unsupported metadata out of normalized elements", () => {
    assert.throws(() => parseFlowMetadata({flowVersion: {...flowVersion, Metadata: null}, definition}), /malformed/);
    const model = parseFlowMetadata({flowVersion: {...flowVersion, Metadata: {...flowVersion.Metadata, unsupportedThing: [{name: "Nope"}]}}, definition});
    assert.equal(model.elements.some(item => item.name === "Nope"), false);
  });

  test("represents element-shaped unsupported metadata and exposes deterministic metrics and graph edges", () => {
    const version = {...flowVersion,
      Metadata: {...flowVersion.Metadata,
        futureNodes: [{name: "Future_Node",
          label: "Future Node",
          locationX: 10,
          locationY: 20,
          connector: {targetReference: "Update_Order"}}]}};
    const model = parseFlowMetadata({flowVersion: version, definition});
    const unsupported = model.elements.find(item => item.name === "Future_Node");
    const metrics = buildFlowMetrics(model);
    const graph = buildFlowGraph(model);
    const analysis = analyzeFlow(model);

    assert.equal(unsupported.type, "Unsupported / Unknown");
    assert.equal(metrics.unsupported, 1);
    assert.equal(metrics.decisions, 2);
    assert.equal(metrics.updateRecords, 2);
    assert.ok(graph.edges.some(edge => edge.source === "Future_Node" && edge.target === "Update_Order"));
    assert.ok(analysis.findings.some(finding => finding.title === "Unsupported Flow construct"));
  });

  test("uses the existing Flow Scanner core when the extension supplies it", () => {
    let received = null;
    class ExistingFlowParser { constructor(apiName, metadata) { received = {apiName, metadata}; this.elements = []; } }
    parseFlowMetadata({flowVersion, definition, scannerCore: {Flow: ExistingFlowParser}});
    assert.equal(received.apiName, "Order_Automation");
    assert.equal(received.metadata, flowVersion.Metadata);
  });

  test("keeps verified local metadata visible when the scanner core cannot parse an unsupported shape", () => {
    class RejectingFlowParser { constructor() { throw new Error("unsupported element"); } }
    const model = parseFlowMetadata({flowVersion, definition, scannerCore: {Flow: RejectingFlowParser}});
    assert.equal(model.identity.apiName, "Order_Automation");
    assert.match(model.scannerParseLimitation, /unsupported element/);
  });
});

describe("Flow Intelligence service", () => {
  test("uses injected shared capabilities and preserves their errors", async () => {
    const calls = [];
    const capabilities = {
      async listFlowDefinitions() { return {records: [definition]}; },
      async getFlowVersion(id) { calls.push(["version", id]); return flowVersion; },
      async getFlowDefinition() { throw new Error("analyze must not issue a second FlowDefinition query"); }
    };
    const service = new FlowIntelligenceService({capabilities});
    assert.equal((await service.listFlows()).records.length, 1);
    const result = await service.analyze(flowVersion.Id, definition.DurableId, {definition});
    assert.equal(result.model.identity.version, 7);
    assert.deepEqual(calls, [["version", flowVersion.Id]]);
    assert.equal(result.versionContext.activeVersionNumber, 7);
    assert.equal(result.versionContext.latestVersionNumber, 8);
  });

  test("loads native forward and reverse dependencies as evidence-backed relationships", async () => {
    const directions = [];
    const capabilities = {
      async getFlowVersion() { return flowVersion; },
      async getDependencies(id, options) {
        directions.push([id, options.direction]);
        if (options.direction === "usedBy") {
          return {records: [{
            MetadataComponentId: "01p000000000001",
            MetadataComponentName: "FlowCaller",
            MetadataComponentType: "ApexClass",
            RefMetadataComponentId: flowVersion.Id,
            RefMetadataComponentName: definition.ApiName,
            RefMetadataComponentType: "Flow"
          }]};
        }
        return {records: [{
          MetadataComponentId: flowVersion.Id,
          MetadataComponentName: definition.ApiName,
          MetadataComponentType: "Flow",
          RefMetadataComponentId: "01I000000000001",
          RefMetadataComponentName: "Account",
          RefMetadataComponentType: "CustomObject"
        }]};
      }
    };
    const service = new FlowIntelligenceService({capabilities});
    const result = await service.analyze(flowVersion.Id, definition.DurableId, {definition});

    assert.deepEqual(directions, [
      [flowVersion.Id, "dependsOn"], [definition.DurableId, "dependsOn"],
      [flowVersion.Id, "usedBy"], [definition.DurableId, "usedBy"]
    ]);
    assert.equal(result.nativeDependencies.dependsOn[0].component.apiName, "Account");
    assert.equal(result.nativeDependencies.dependsOn[0].component.type, "CustomObject");
    assert.match(result.nativeDependencies.dependsOn[0].description,
      /selected Flow Order_Automation references Custom Object Account/);
    assert.equal(result.nativeDependencies.dependsOn[0].evidence.payload.relatedComponent.apiName,
      "Account");
    assert.equal(result.nativeDependencies.usedBy[0].component.apiName, "FlowCaller");
    assert.match(result.nativeDependencies.usedBy[0].description,
      /Apex Class FlowCaller references the selected Flow Order_Automation/);
    assert.equal(result.nativeDependencies.usedBy[0].relationship.type, "nativeDependency");
    assert.ok(result.evidence.some(item => item.sourceType === "nativeDependency"));
  });

  test("does not relabel a capability failure as a Flow finding", async () => {
    const auth = new SalesforceError(ERROR_CATEGORIES.AUTHENTICATION, "expired");
    const service = new FlowIntelligenceService({capabilities: {
      async getFlowVersion() { throw auth; }
    }});
    await assert.rejects(() => service.analyze("301000000000000", "300000000000000", {definition}), error => error === auth);
  });

  test("keeps a Setup-visible protected Flow usable with verified inventory-only facts", async () => {
    const calls = [];
    const protectedDefinition = {
      ...definition,
      ApiName: "AddAttnd",
      Label: "Add or Modify Service Appointment Attendees",
      ProcessType: "Appointments",
      PackageState: "installed",
      IsTemplate: true,
      MetadataFullName: "AddAttnd",
      DiscoverySource: "FLOW_DEFINITION_VIEW"
    };
    const service = new FlowIntelligenceService({capabilities: {
      async getFlowVersion(id) { calls.push(["tooling", id]); return null; },
      async getFlowComponent(name) { calls.push(["metadata", name]); return null; }
    }});

    const result = await service.analyze(protectedDefinition.LatestVersionId, protectedDefinition.DurableId,
      {definition: protectedDefinition});

    assert.equal(result.inventoryOnly, true);
    assert.equal(result.analysisAvailability, "inventory-only");
    assert.equal(result.model.identity.apiName, "AddAttnd");
    assert.equal(result.model.identity.label, "Add or Modify Service Appointment Attendees");
    assert.equal(result.model.identity.processType, "Appointments");
    assert.deepEqual(result.model.elements, []);
    assert.deepEqual(result.findings, []);
    assert.equal(result.evidence.length, 1);
    assert.equal(result.evidence[0].sourceType, "apiQuery");
    assert.match(result.limitation, /did not expose its implementation metadata/);
    assert.deepEqual(calls, [["tooling", protectedDefinition.LatestVersionId], ["metadata", "AddAttnd"]]);
  });

  test("falls back from protected-detail authorization errors but preserves session failures", async () => {
    const protectedDefinition = {
      ...definition,
      MetadataFullName: "Managed_Flow",
      DiscoverySource: "FLOW_DEFINITION_VIEW"
    };
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "implementation is protected");
    const service = new FlowIntelligenceService({capabilities: {
      async getFlowVersion() { throw denied; },
      async getFlowComponent() { return null; }
    }});
    const result = await service.analyze(flowVersion.Id, definition.DurableId, {definition: protectedDefinition});
    assert.equal(result.inventoryOnly, true);
    assert.match(result.detailError, /authorization/);

    const expired = new SalesforceError(ERROR_CATEGORIES.AUTHENTICATION, "expired");
    const expiredService = new FlowIntelligenceService({capabilities: {
      async getFlowVersion() { throw expired; },
      async getFlowComponent() { throw new Error("must not hide an expired session"); }
    }});
    await assert.rejects(() => expiredService.analyze(flowVersion.Id, definition.DurableId,
      {definition: protectedDefinition}), error => error === expired);
  });

  test("reuses fresh analysis cache and explicitly refreshes stale data", async () => {
    let now = 1_000;
    let versionCalls = 0;
    const capabilities = {
      async getFlowVersion() { versionCalls += 1; return flowVersion; }
    };
    const service = new FlowIntelligenceService({
      capabilities,
      cacheStore: new CacheStore({backend: new MemoryStorage()}),
      cacheMaxAgeMs: 100,
      now: () => now
    });
    const first = await service.analyze(flowVersion.Id, definition.DurableId, {definition});
    const second = await service.analyze(flowVersion.Id, definition.DurableId, {definition});
    assert.equal(first.cacheState, "network");
    assert.equal(second.cacheState, "fresh");
    assert.equal(versionCalls, 1);
    now += 101;
    const staleRefresh = await service.analyze(flowVersion.Id, definition.DurableId, {definition});
    assert.equal(staleRefresh.cacheState, "network");
    assert.equal(versionCalls, 2);
  });

  test("caches only the lightweight Flow list and manual refresh re-queries Salesforce", async () => {
    let now = 5_000;
    let listCalls = 0;
    const capabilities = {
      async getFlowVersion() { return flowVersion; },
      async listFlowDefinitions() {
        listCalls += 1;
        return {records: [{...definition, PackageState: "installed"}],
          source: "FlowDefinition + Flow",
          diagnostics: {
            normalizedCount: 1,
            rawDefinitionIdentifiers: [{id: definition.DurableId, label: definition.Label, apiName: definition.ApiName}],
            rawVersionIdentifiers: [{id: definition.LatestVersionId, label: definition.Label, apiName: definition.ApiName}]
          }};
      }
    };
    const service = new FlowIntelligenceService({
      capabilities,
      cacheStore: new CacheStore({backend: new MemoryStorage()}),
      cacheMaxAgeMs: 100,
      now: () => now
    });

    const first = await service.listFlows();
    const cached = await service.listFlows();
    const refreshed = await service.listFlows({forceRefresh: true});

    assert.equal(first.cacheState, "network");
    assert.equal(cached.cacheState, "fresh");
    assert.equal(refreshed.cacheState, "network");
    assert.equal(cached.retrievedAt, 5_000);
    assert.equal(listCalls, 2);
    assert.equal(first.diagnostics.cachedRecordCount, 1);
    assert.equal(cached.diagnostics.cachedRecordCount, 1);
    assert.equal(first.diagnostics.rawEvidenceState, "live");
    assert.equal(first.diagnostics.rawDefinitionIdentifiers.length, 1);
    assert.equal(cached.diagnostics.rawEvidenceState, "cache");
    assert.equal(cached.diagnostics.rawDefinitionIdentifiers, undefined);
    assert.equal(cached.diagnostics.rawVersionIdentifiers, undefined);
    assert.equal("Metadata" in cached.records[0], false);
    now += 101;
    await service.listFlows();
    assert.equal(listCalls, 3);
  });

  test("prefers the Setup-equivalent FlowDefinitionView population over incomplete Tooling and Metadata lists", async () => {
    let viewCalls = 0;
    const setupDefinitions = Array.from({length: 55}, (_, index) => ({
      ...definition,
      DurableId: `300${String(index).padStart(12, "0")}AAA`,
      ApiName: index === 0 ? "Voice_Calls_Routed_to_Basic_Queue_with_Case_Creation" : `Setup_Flow_${index}`,
      Label: index === 0 ? "Voice Calls Routed to Basic Queue with Case Creation" : `Setup Flow ${index}`,
      LatestVersionId: `301${String(index).padStart(12, "0")}AAA`,
      DiscoverySource: "FLOW_DEFINITION_VIEW"
    }));
    const capabilities = {
      async getFlowVersion() { return flowVersion; },
      async listFlowDefinitionViews() {
        viewCalls += 1;
        return {records: setupDefinitions,
          diagnostics: {flowDefinitionViewCount: setupDefinitions.length,
            rawDefinitionIdentifiers: setupDefinitions.map(record => ({
              id: record.DurableId, label: record.Label, apiName: record.ApiName
            }))}};
      },
      async listFlowDefinitions() { throw new Error("Tooling inventory must not replace FlowDefinitionView"); },
      async listFlowComponents() { throw new Error("Metadata inventory must not replace FlowDefinitionView"); }
    };
    const service = new FlowIntelligenceService({capabilities,
      cacheStore: new CacheStore({backend: new MemoryStorage()})});

    const result = await service.listFlows();

    assert.equal(result.records.length, 55);
    assert.equal(result.records[0].Label, "Voice Calls Routed to Basic Queue with Case Creation");
    assert.equal(result.diagnostics.discoverySource, "FLOW_DEFINITION_VIEW");
    assert.equal(result.diagnostics.primarySource, "FlowDefinitionView (Salesforce Setup inventory)");
    assert.equal(result.diagnostics.toolingNormalizedCount, null);
    assert.equal(viewCalls, 1);
  });

  test("a failed forced refresh never overwrites the last successful list cache", async () => {
    let fail = false;
    let listCalls = 0;
    const cacheStore = new CacheStore({backend: new MemoryStorage()});
    const service = new FlowIntelligenceService({
      capabilities: {
        async getFlowVersion() { return flowVersion; },
        async listFlowDefinitions() {
          listCalls += 1;
          if (fail) throw new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "refresh failed");
          return {records: [definition], diagnostics: {normalizedCount: 1}};
        }
      },
      cacheStore
    });

    await service.listFlows();
    fail = true;
    await assert.rejects(() => service.listFlows({forceRefresh: true}), /refresh failed/);
    const cached = await service.listFlows();

    assert.equal(listCalls, 2);
    assert.equal(cached.records.length, 1);
    assert.equal(cached.cacheState, "fresh");
  });

  test("uses a larger Metadata Flow population, enriches it with Tooling, and loads selected metadata only", async () => {
    let toolingCalls = 0;
    let metadataListCalls = 0;
    let metadataReadCalls = 0;
    const metadataRecords = [metadataDefinition("Order_Automation"), metadataDefinition("Cancel_Order"),
      metadataDefinition("pkg__Managed_Flow", "pkg"),
      ...Array.from({length: 52}, (_, index) => metadataDefinition(`Metadata_Flow_${index + 1}`))];
    const capabilities = {
      async getFlowVersion() { throw new Error("Metadata-only selection must not use Tooling detail"); },
      async listFlowDefinitions() {
        toolingCalls += 1;
        return {records: [definition], diagnostics: {rawDefinitionCount: 1, rawVersionCount: 1}};
      },
      async listFlowComponents() {
        metadataListCalls += 1;
        return {records: metadataRecords,
          diagnostics: {metadataComponentCount: metadataRecords.length,
            metadataManagedComponentCount: 1,
            metadataIdentifiers: metadataRecords.map(record => ({apiName: record.ApiName}))}};
      },
      async getFlowComponent(fullName) {
        metadataReadCalls += 1;
        return {fullName,
          label: "Cancel Order",
          processType: "AutoLaunchedFlow",
          status: "Active",
          start: {triggerType: "Autolaunched"}};
      }
    };
    const service = new FlowIntelligenceService({capabilities,
      cacheStore: new CacheStore({backend: new MemoryStorage()})});

    const first = await service.listFlows();
    const cached = await service.listFlows();
    const cancel = first.records.find(record => record.ApiName === "Cancel_Order");
    const enriched = first.records.find(record => record.ApiName === "Order_Automation");

    assert.equal(first.records.length, 55);
    assert.equal(first.diagnostics.discoverySource, "METADATA");
    assert.equal(first.diagnostics.primarySource, "Metadata API");
    assert.equal(first.diagnostics.toolingNormalizedCount, 1);
    assert.equal(first.diagnostics.metadataComponentCount, 55);
    assert.equal(enriched.Label, "Order Automation");
    assert.equal(cancel.LatestVersionId, "metadata:Cancel_Order");
    assert.equal(cached.diagnostics.discoverySource, "METADATA");
    assert.equal(cached.diagnostics.metadataIdentifiers, undefined);
    assert.equal(toolingCalls, 1);
    assert.equal(metadataListCalls, 1);

    const analysis = await service.analyze(cancel.LatestVersionId, null, {definition: cancel});
    assert.equal(analysis.model.identity.apiName, "Cancel_Order");
    assert.equal(analysis.model.identity.label, "Cancel Order");
    assert.equal(metadataReadCalls, 1);
  });

  test("keeps Tooling primary when Metadata is smaller and explains Metadata failure fallback", async () => {
    let failMetadata = false;
    const toolingRecords = [definition, {...definition, DurableId: "300000000000001", ApiName: "Second_Flow"}];
    const capabilities = {
      async getFlowVersion() { return flowVersion; },
      async listFlowDefinitions() { return {records: toolingRecords, diagnostics: {normalizedCount: 2}}; },
      async listFlowComponents() {
        if (failMetadata) throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "Metadata denied");
        return {records: [metadataDefinition("Order_Automation")], diagnostics: {metadataComponentCount: 1}};
      }
    };
    const service = new FlowIntelligenceService({capabilities,
      cacheStore: new CacheStore({backend: new MemoryStorage()}),
      cacheMaxAgeMs: 0});

    const first = await service.listFlows();
    assert.equal(first.diagnostics.discoverySource, "TOOLING");
    assert.equal(first.records.length, 2);
    failMetadata = true;
    const fallback = await service.listFlows({forceRefresh: true});
    assert.equal(fallback.diagnostics.discoverySource, "TOOLING");
    assert.match(fallback.diagnostics.metadataError, /authorization: Metadata denied/);
  });

  test("a failed Metadata refresh cannot replace a larger Metadata-backed cache with one Tooling Flow", async () => {
    let failMetadata = false;
    const cacheStore = new CacheStore({backend: new MemoryStorage()});
    const capabilities = {
      async getFlowVersion() { return flowVersion; },
      async listFlowDefinitions() { return {records: [definition], diagnostics: {normalizedCount: 1}}; },
      async listFlowComponents() {
        if (failMetadata) throw new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Metadata unavailable");
        return {records: [metadataDefinition("Order_Automation"), metadataDefinition("Cancel_Order")],
          diagnostics: {metadataComponentCount: 2}};
      }
    };
    const service = new FlowIntelligenceService({capabilities, cacheStore});

    const first = await service.listFlows();
    assert.equal(first.diagnostics.discoverySource, "METADATA");
    failMetadata = true;
    await assert.rejects(() => service.listFlows({forceRefresh: true}), /cache was preserved/);
    const cached = await service.listFlows();
    assert.equal(cached.records.length, 2);
    assert.equal(cached.diagnostics.discoverySource, "METADATA");
  });
});
