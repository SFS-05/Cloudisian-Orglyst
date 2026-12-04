import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {
  SalesforceCapabilityLayer,
  CacheStore,
  MemoryStorage,
  CAPABILITIES,
  ERROR_CATEGORIES,
  SalesforceError
} from "../../addon/shared/index.js";

function toolingSoql(url) {
  return new URL(url, "https://example.test").searchParams.get("q") || "";
}

function createFakeSfConn({toolingHandler = null, normalHandler = null} = {}) {
  const calls = [];
  const restOptions = [];
  return {
    apiVersion: "66.0",
    instanceHostname: "my-org.my.salesforce.com",
    sessionId: "tok123",
    calls,
    restOptions,
    async getSession(sfHost) {
      calls.push(["getSession", sfHost]);
      return "session-ok";
    },
    async rest(url, options = {}) {
      calls.push(["rest", url, options.method || "GET"]);
      restOptions.push({url, options});
      if (options.responseMeta) {
        options.responseMeta.status = 200;
        options.responseMeta.durationMs = 2;
      }
      if (url.includes("forbidden")) {
        throw Object.assign(new Error("Access denied"), {name: "Forbidden"});
      }
      if (url.includes("unauthorized")) {
        throw Object.assign(new Error("Bad token"), {name: "Unauthorized"});
      }
      if (url.includes("tooling/query")) {
        if (toolingHandler) return toolingHandler(toolingSoql(url), calls);
        return {records: [1, 2], done: true};
      }
      if (url.includes("/query/")) {
        if (normalHandler) return normalHandler(toolingSoql(url), calls);
        return {ok: 1};
      }
      if (url.includes("graphql")) {
        return {data: {uiapi: {query: {}}}, ok: 1};
      }
      return {ok: 1};
    },
    wsdl(apiVersion, apiName) {
      calls.push(["wsdl", apiVersion, apiName]);
      return {apiName, servicePortAddress: "/services/Soap/m/66.0"};
    },
    async soap(wsdl, method, args) {
      calls.push(["soap", method, JSON.stringify(args)]);
      return {result: "soap-ok"};
    }
  };
}

describe("salesforce capability layer", () => {
  test("requires the existing sfConn (never creates a second transport)", () => {
    assert.throws(() => new SalesforceCapabilityLayer({sfConn: null}), /sfConn/);
  });

  test("exposes capabilities and session state without leaking the token", () => {
    const sfConn = createFakeSfConn();
    const layer = new SalesforceCapabilityLayer({sfConn});
    assert.equal(layer.isAvailable, true);
    assert.deepEqual(layer.capabilities(), Object.values(CAPABILITIES));
    const state = layer.sessionState;
    assert.equal(state.hostname, "my-org.my.salesforce.com");
    assert.equal(state.hasSession, true);
    assert.equal("sessionId" in state, false);
    assert.equal(JSON.stringify(state).includes("tok123"), false);
  });

  test("transport defaults reach every call, and a call can still set its own", async () => {
    const sfConn = createFakeSfConn();
    const layer = new SalesforceCapabilityLayer({sfConn, sfConnDefaults: {forbiddenBanner: false}});
    await layer.rest("/services/data/v66.0/limits");
    await layer.query("SELECT Id FROM Account");
    await layer.rest("/services/data/v66.0/sobjects", {forbiddenBanner: true});
    assert.deepEqual(sfConn.restOptions.map(call => call.options.forbiddenBanner), [false, false, true]);
    const plain = createFakeSfConn();
    await new SalesforceCapabilityLayer({sfConn: plain}).rest("/services/data/v66.0/limits");
    assert.equal("forbiddenBanner" in plain.restOptions[0].options, false, "without defaults nothing changes");
  });

  test("routes REST through the existing sfConn and normalizes Forbidden", async () => {
    const sfConn = createFakeSfConn();
    const layer = new SalesforceCapabilityLayer({sfConn});
    const data = await layer.rest("/services/data/v66.0/limits");
    assert.deepEqual(data, {ok: 1});
    assert.deepEqual(sfConn.calls[0], ["rest", "/services/data/v66.0/limits", "GET"]);

    await assert.rejects(
      () => layer.rest("/forbidden"),
      error => error.category === ERROR_CATEGORIES.AUTHORIZATION
    );
    await assert.rejects(
      () => layer.rest("/unauthorized"),
      error => error.category === ERROR_CATEGORIES.AUTHENTICATION
    );
  });

  test("query() builds normal and Tooling URLs and paginates when asked", async () => {
    const sfConn = createFakeSfConn();
    const layer = new SalesforceCapabilityLayer({sfConn});
    const normal = await layer.query("SELECT Id FROM Account");
    assert.deepEqual(normal, {ok: 1});
    const soql = "SELECT Id,Metadata FROM Flow WHERE Id='x'";
    const tooling = await layer.query(soql, {tooling: true});
    assert.deepEqual(tooling.records, [1, 2]);
    assert.ok(sfConn.calls.some(call => call[0] === "rest" && call[1].includes("/tooling/query/")
      && call[1].includes("SELECT%20Id%2CMetadata%20FROM%20Flow")));
    const toolingCall = sfConn.restOptions.find(call => call.url.includes("/tooling/query/"));
    assert.equal(toolingCall.options.method, "GET");
    assert.equal(toolingCall.options.api, "normal");
    assert.equal(toolingCall.options.responseType, "json");
    assert.equal(toolingCall.options.useCache, false);
  });

  test("graphql() posts to the GraphQL endpoint", async () => {
    const sfConn = createFakeSfConn();
    const layer = new SalesforceCapabilityLayer({sfConn});
    const result = await layer.graphql("{ uiapi { query { Account { edges } } } }");
    assert.equal(result.ok, 1);
    assert.ok(sfConn.calls.some(call => call[0] === "rest" && call[1].includes("/graphql")
      && call[2] === "POST"));
  });

  test("query pagination stops safely when Salesforce repeats a continuation URL", async () => {
    const repeated = "/services/data/v66.0/tooling/query/repeated";
    const sfConn = createFakeSfConn({toolingHandler() {
      return {records: [{Id: "first"}], done: false, nextRecordsUrl: repeated};
    }});
    const originalRest = sfConn.rest.bind(sfConn);
    sfConn.rest = async (url, options) => {
      if (url === repeated) {
        sfConn.calls.push(["rest", url, options?.method || "GET"]);
        return {records: [{Id: "second"}], done: false, nextRecordsUrl: repeated};
      }
      return originalRest(url, options);
    };
    const layer = new SalesforceCapabilityLayer({sfConn});

    await assert.rejects(
      () => layer.queryTooling("SELECT Id FROM Flow", {allPages: true}),
      error => error.category === ERROR_CATEGORIES.MALFORMED_RESPONSE && /repeated nextRecordsUrl/.test(error.message)
    );
    assert.equal(sfConn.calls.filter(call => call[1] === repeated).length, 1);
  });

  test("feature-facing read contracts stay scoped and route through shared queries", async () => {
    const sfConn = createFakeSfConn();
    const layer = new SalesforceCapabilityLayer({sfConn});
    const flowId = "300000000000000";
    const permissionSetId = "0PS000000000000";
    const userId = "005000000000000";

    await layer.getFlowDefinition(flowId);
    await layer.getPermissionAssignments({assigneeId: userId});
    await layer.getObjectPermissions([permissionSetId]);
    await layer.getFieldPermissions([permissionSetId], {fieldApiNames: ["Account.Name"]});
    await layer.getDependencies(flowId);
    await layer.getDependencies(flowId, {direction: "usedBy"});

    const urls = sfConn.calls.filter(call => call[0] === "rest").map(call => call[1]);
    assert.ok(urls.some(url => url.includes("FROM%20FlowDefinition%20WHERE") && url.includes(flowId)));
    assert.equal(urls.some(url => /FlowDefinitionView/i.test(decodeURIComponent(url))), false);
    assert.ok(urls.some(url => url.includes("PermissionSetAssignment") && url.includes(userId)));
    assert.ok(urls.some(url => url.includes("ObjectPermissions") && url.includes(permissionSetId)));
    assert.ok(urls.some(url => url.includes("FieldPermissions") && url.includes("Account.Name")));
    assert.ok(urls.some(url => url.includes("MetadataComponentDependency") && url.includes(flowId)));
    assert.ok(urls.some(url => decodeURIComponent(url).includes(`RefMetadataComponentId = '${flowId}'`)));
    assert.throws(() => layer.getDependencies(flowId, {direction: "sideways"}), /dependsOn or usedBy/);
  });

  test("lists the complete Setup-equivalent FlowDefinitionView inventory through the normal Query API", async () => {
    const definitions = Array.from({length: 55}, (_, index) => ({
      DurableId: `300${String(index).padStart(12, "0")}AAA`,
      ApiName: index === 0 ? "Voice_Calls_Routed_to_Basic_Queue_with_Case_Creation"
      : (index === 1 ? "sfdc_default_ReportExport_Protection_Flow" : `Installed_Flow_${index}`),
      Label: index === 0 ? "Voice Calls Routed to Basic Queue with Case Creation"
      : (index === 1 ? "The default Report Export Policy Flow." : `Installed Flow ${index}`),
      ProcessType: index === 1 ? "TransactionSecurityFlow" : "AutoLaunchedFlow",
      TriggerType: null,
      TriggerObjectOrEventLabel: null,
      NamespacePrefix: index > 1 ? "pkg" : null,
      ActiveVersionId: `301${String(index).padStart(12, "0")}AAA`,
      LatestVersionId: `301${String(index).padStart(12, "0")}AAA`,
      VersionNumber: 1,
      IsActive: index !== 1,
      IsTemplate: index === 0,
      ManageableState: index === 1 ? "unmanaged" : "installed"
    }));
    const queries = [];
    const sfConn = createFakeSfConn({normalHandler(soql) {
      queries.push(soql);
      assert.match(soql, /FROM FlowDefinitionView/);
      return {records: definitions, totalSize: definitions.length, done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    const result = await layer.listFlowDefinitionViews();

    assert.equal(result.records.length, 55);
    assert.equal(result.source, "FlowDefinitionView");
    assert.equal(result.records.find(item => item.ApiName.startsWith("Voice_Calls")).Label,
      "Voice Calls Routed to Basic Queue with Case Creation");
    const reportPolicy = result.records.find(item => item.ApiName === "sfdc_default_ReportExport_Protection_Flow");
    assert.equal(reportPolicy.PackageState, "unmanaged");
    assert.equal(reportPolicy.Status, "Inactive");
    assert.equal(result.records.find(item => item.IsTemplate).IsTemplate, true);
    assert.match(result.records.find(item => item.NamespacePrefix === "pkg").MetadataFullName, /^pkg__Installed_Flow_/);
    assert.equal(result.diagnostics.flowDefinitionViewCount, 55);
    assert.equal(result.diagnostics.flowDefinitionViewManagedCount, 54);
    assert.equal(result.diagnostics.flowDefinitionViewTemplateCount, 1);
    assert.equal(result.diagnostics.definitionObject, "FlowDefinitionView");
    assert.equal(result.diagnostics.endpoint, "/services/data/v66.0/query");
    assert.deepEqual(result.diagnostics.httpStatuses, [200]);
    assert.equal(queries.length, 1);
    const queryCall = sfConn.restOptions.find(call => call.url.includes("FlowDefinitionView"));
    assert.equal(queryCall.url.includes("/tooling/"), false);
    assert.equal(queryCall.options.api, "normal");
    assert.doesNotMatch(queries[0], /\bMetadata\b/);
  });

  test("lists all lightweight Flow versions and groups active/latest definition summaries without metadata bodies", async () => {
    const activeId = "301000000000001";
    const latestId = "301000000000002";
    const definitionId = "300000000000001";
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      if (/FROM FlowDefinition\b/.test(soql)) {
        return {records: [{Id: definitionId,
          DeveloperName: "Order_Automation",
          MasterLabel: "Order Automation",
          ManageableState: "unmanaged",
          ActiveVersionId: activeId,
          LatestVersionId: latestId}],
        totalSize: 1,
        done: true};
      }
      if (/FROM Flow\b/.test(soql)) {
        return {records: [
          {Id: activeId,
            DefinitionId: definitionId,
            Definition: {DeveloperName: "Order_Automation"},
            MasterLabel: "Order Automation",
            VersionNumber: 3,
            Status: "Active",
            ProcessType: "AutoLaunchedFlow"},
          {Id: latestId,
            DefinitionId: definitionId,
            Definition: {DeveloperName: "Order_Automation"},
            MasterLabel: "Order Automation",
            VersionNumber: 4,
            Status: "Draft",
            ProcessType: "AutoLaunchedFlow"}
        ],
        totalSize: 2,
        done: true};
      }
      throw new Error(`Unexpected Tooling query: ${soql}`);
    }});
    const diagnosticEvents = [];
    const layer = new SalesforceCapabilityLayer({sfConn,
      diagnostic: (event, payload) => diagnosticEvents.push({event, payload})});

    const result = await layer.listFlowDefinitions();

    assert.equal(result.source, "FlowDefinition + Flow");
    assert.deepEqual(result.records, [{
      DurableId: definitionId,
      ApiName: "Order_Automation",
      Label: "Order Automation",
      PackageState: "unmanaged",
      ActiveVersionId: activeId,
      ActiveVersionNumber: 3,
      LatestVersionId: latestId,
      LatestVersionNumber: 4,
      Status: "Draft",
      ProcessType: "AutoLaunchedFlow",
      TriggerType: "unavailable",
      TriggerObjectOrEventLabel: "unavailable"
    }]);
    assert.ok(queries.some(query => /FROM Flow\b/.test(query)));
    assert.equal(queries.some(query => /FROM FlowDefinition\b/.test(query)), true);
    assert.equal(queries.some(query => /FlowDefinitionView/i.test(query)), false);
    assert.equal(queries.some(query => /\bMetadata\b/.test(query)), false);
    assert.equal(result.diagnostics.rawDefinitionCount, 1);
    assert.equal(result.diagnostics.rawVersionCount, 2);
    assert.equal(result.diagnostics.normalizedCount, 1);
    assert.deepEqual(result.diagnostics.httpStatuses, [200]);
    assert.equal(result.diagnostics.requestDurationMs, 4);
    assert.equal(result.diagnostics.transport, "sfConn.rest");
    assert.equal(result.diagnostics.method, "GET");
    assert.equal(result.diagnostics.apiMode, "normal");
    assert.equal(result.diagnostics.requestedDefinitionLimit, null);
    assert.deepEqual(result.diagnostics.definitionPages.map(page => page.recordCount), [1]);
    assert.deepEqual(result.diagnostics.versionPages.map(page => page.recordCount), [2]);
    assert.equal(result.diagnostics.rawDefinitionIdentifiers[0].label, "Order Automation");
    assert.equal(result.diagnostics.rawVersionIdentifiers.length, 2);
    assert.match(result.diagnostics.definitionSoql, /MasterLabel, ManageableState/);
    assert.equal(diagnosticEvents.length, 1);
    assert.equal(diagnosticEvents[0].event, "flow-discovery");
    assert.deepEqual(diagnosticEvents[0].payload.rawDefinitions[0], {
      id: definitionId,
      label: "Order Automation",
      apiName: "Order_Automation",
      packageState: "unmanaged",
      activeVersionId: activeId,
      latestVersionId: latestId
    });
    assert.deepEqual(diagnosticEvents[0].payload.normalizedFlows[0].searchableFields,
      ["Order Automation", "Order_Automation"]);
  });

  test("paginates Flow versions before choosing the latest version for each definition", async () => {
    const definitionId = "300000000000005";
    const activeId = "301000000000006";
    const latestId = "301000000000007";
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      if (/FROM FlowDefinition\b/.test(soql)) {
        return {records: [{Id: definitionId,
          DeveloperName: "Paged_Flow",
          MasterLabel: "Paged Flow",
          ManageableState: "installed",
          ActiveVersionId: activeId,
          LatestVersionId: latestId}],
        totalSize: 1,
        done: true};
      }
      assert.match(soql, /FROM Flow\b/);
      return {
        records: [{
          Id: activeId,
          DefinitionId: definitionId,
          Definition: {DeveloperName: "Paged_Flow"},
          MasterLabel: "Paged Flow",
          VersionNumber: 10,
          Status: "Active",
          ProcessType: "AutoLaunchedFlow"
        }],
        totalSize: 2,
        done: false,
        nextRecordsUrl: "/services/data/v66.0/tooling/query/next-page"
      };
    }});
    const originalRest = sfConn.rest.bind(sfConn);
    sfConn.rest = async (url, options) => {
      if (url.endsWith("/next-page")) {
        sfConn.calls.push(["rest", url, options?.method || "GET"]);
        if (options?.responseMeta) {
          options.responseMeta.status = 200;
          options.responseMeta.durationMs = 3;
        }
        return {records: [{
          Id: latestId,
          DefinitionId: definitionId,
          Definition: {DeveloperName: "Paged_Flow"},
          MasterLabel: "Paged Flow",
          VersionNumber: 11,
          Status: "Draft",
          ProcessType: "AutoLaunchedFlow"
        }],
        done: true};
      }
      return originalRest(url, options);
    };
    const layer = new SalesforceCapabilityLayer({sfConn});

    const result = await layer.listFlowDefinitions({limit: 1});

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].ActiveVersionId, activeId);
    assert.equal(result.records[0].LatestVersionId, latestId);
    assert.equal(result.records[0].LatestVersionNumber, 11);
    assert.equal(result.records[0].PackageState, "installed");
    assert.deepEqual(result.diagnostics.versionPages.map(page => page.recordCount), [1, 1]);
    assert.deepEqual(result.diagnostics.versionPages.map(page => page.hasNextRecordsUrl), [true, false]);
    assert.ok(sfConn.calls.some(call => call[1].endsWith("/next-page")));
  });

  test("returns the complete visible definition list instead of silently slicing after 100", async () => {
    const definitions = Array.from({length: 125}, (_, index) => ({
      Id: `300${String(index).padStart(12, "0")}AAA`,
      DeveloperName: index === 124 ? "Late_Page_Flow" : `Flow_${index}`,
      MasterLabel: index === 124 ? "Late Page Flow" : `Flow ${index}`,
      ManageableState: index % 2 ? "installed" : "unmanaged",
      ActiveVersionId: `301${String(index).padStart(12, "0")}AAA`,
      LatestVersionId: `301${String(index).padStart(12, "0")}AAA`
    }));
    const versions = definitions.map((definition, index) => ({
      Id: definition.LatestVersionId,
      DefinitionId: definition.Id,
      Definition: {DeveloperName: definition.DeveloperName},
      MasterLabel: definition.MasterLabel,
      ManageableState: definition.ManageableState,
      VersionNumber: 1,
      Status: index % 3 === 0 ? "Draft" : (index % 3 === 1 ? "Active" : "Obsolete"),
      ProcessType: "AutoLaunchedFlow"
    }));
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      if (/FROM FlowDefinition\b/.test(soql)) return {records: definitions, totalSize: definitions.length, done: true};
      if (/FROM Flow\b/.test(soql)) return {records: versions, totalSize: versions.length, done: true};
      throw new Error(`Unexpected Tooling query: ${soql}`);
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    const result = await layer.listFlowDefinitions();

    assert.equal(result.records.length, 125);
    assert.equal(result.totalDefinitionCount, 125);
    assert.equal(result.truncated, false);
    assert.equal(result.records.find(record => record.ApiName === "Late_Page_Flow").Label, "Late Page Flow");
  });

  test("getFlowDefinition falls back from an unsupported object and groups its Flow versions", async () => {
    const definitionId = "300000000000002";
    const activeId = "301000000000003";
    const draftId = "301000000000004";
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      if (/FROM FlowDefinition\b/.test(soql)) {
        throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "sObject type 'FlowDefinition' is not supported", {
          statusCode: 400,
          body: [{errorCode: "INVALID_TYPE", message: "sObject type 'FlowDefinition' is not supported"}]
        });
      }
      if (/FROM Flow\b/.test(soql) && /DefinitionId =/.test(soql)) {
        return {records: [
          {Id: activeId,
            DefinitionId: definitionId,
            Definition: {DeveloperName: "Fallback_Flow"},
            MasterLabel: "Fallback Flow",
            VersionNumber: 8,
            Status: "Active",
            ProcessType: "AutoLaunchedFlow"},
          {Id: draftId,
            DefinitionId: definitionId,
            Definition: {DeveloperName: "Fallback_Flow"},
            MasterLabel: "Fallback Flow",
            VersionNumber: 9,
            Status: "Draft",
            ProcessType: "AutoLaunchedFlow"}
        ],
        totalSize: 2,
        done: true};
      }
      throw new Error(`Unexpected Tooling query: ${soql}`);
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    const result = await layer.getFlowDefinition(definitionId);

    assert.equal(result.ActiveVersionId, activeId);
    assert.equal(result.ActiveVersionNumber, 8);
    assert.equal(result.LatestVersionId, draftId);
    assert.equal(result.LatestVersionNumber, 9);
    assert.equal(result.Status, "Draft");
    assert.equal(queries.filter(query => /FROM FlowDefinition\b/.test(query)).length, 1);
    assert.equal(queries.some(query => /FlowDefinitionView/i.test(query)), false);
  });

  test("retries only progressively smaller Flow field sets for INVALID_FIELD", async () => {
    const flowId = "301000000000005";
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      if (/\bMasterLabel\b/.test(soql)) {
        throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "No such column 'MasterLabel'", {
          statusCode: 400,
          body: [{errorCode: "INVALID_FIELD", message: "No such column 'MasterLabel'"}]
        });
      }
      return {records: [{Id: flowId,
        DefinitionId: "300000000000003",
        VersionNumber: 2,
        Status: "Active",
        ProcessType: "Flow",
        Metadata: {label: "Compatible Flow"}}],
      done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    const result = await layer.getFlowVersion(flowId);

    assert.equal(result.Id, flowId);
    assert.equal(queries.length, 2);
    assert.match(queries[0], /MasterLabel/);
    assert.doesNotMatch(queries[1], /MasterLabel/);
    assert.equal(queries.some(query => /FlowDefinitionView/i.test(query)), false);
  });

  test("remembers the compatible Flow field profile instead of repeating a rejected query", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      if (/\bMasterLabel\b/.test(soql)) {
        throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "No such column 'MasterLabel'", {
          statusCode: 400,
          body: [{errorCode: "INVALID_FIELD", message: "No such column 'MasterLabel'"}]
        });
      }
      return {records: [], totalSize: 0, done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    await layer.listFlowVersions();
    await layer.listFlowVersions();

    assert.equal(queries.filter(query => /\bMasterLabel\b/.test(query)).length, 3);
    assert.equal(queries.length, 5);
  });

  test("does not retry an unsupported Flow object as an optional-field fallback", async () => {
    const queries = [];
    const unsupported = new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "sObject type 'Flow' is not supported", {
      statusCode: 400,
      body: [{errorCode: "INVALID_TYPE", message: "sObject type 'Flow' is not supported"}]
    });
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      throw unsupported;
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    await assert.rejects(() => layer.listFlowDefinitions(), error => error === unsupported);
    assert.equal(queries.length, 2);
    assert.match(queries[0], /FROM FlowDefinition\b/);
    assert.match(queries[1], /FROM Flow\b/);
  });

  test("keeps Flow definitions selectable when DefinitionId is not exposed", async () => {
    const flowId = "301000000000008";
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      if (/FROM FlowDefinition\b/.test(soql)) {
        throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "FlowDefinition unsupported", {
          statusCode: 400,
          body: [{errorCode: "INVALID_TYPE", message: "FlowDefinition unsupported"}]
        });
      }
      if (/\bDefinitionId\b/.test(soql)) {
        throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "No such column 'DefinitionId'", {
          statusCode: 400,
          body: [{errorCode: "INVALID_FIELD", message: "No such column 'DefinitionId'"}]
        });
      }
      const record = {
        Id: flowId,
        Definition: {DeveloperName: "Relationship_Only_Flow"},
        VersionNumber: 5,
        Status: "Obsolete",
        ProcessType: "AutoLaunchedFlow"
      };
      if (/\bMetadata\b/.test(soql)) record.Metadata = {fullName: "Relationship_Only_Flow"};
      return {records: [record],
        totalSize: 1,
        done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    const result = await layer.listFlowDefinitions();

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].DurableId, null);
    assert.equal(result.records[0].ApiName, "Relationship_Only_Flow");
    assert.equal(result.records[0].LatestVersionId, flowId);
    assert.equal(result.records[0].Status, "Obsolete");
    assert.equal((await layer.getFlowVersion(flowId)).Metadata.fullName, "Relationship_Only_Flow");
  });

  test("does not convert authentication or authorization failures into schema fallbacks", async () => {
    for (const category of [ERROR_CATEGORIES.AUTHENTICATION, ERROR_CATEGORIES.AUTHORIZATION]) {
      const queries = [];
      const expected = new SalesforceError(category, "Access failed");
      const sfConn = createFakeSfConn({toolingHandler(soql) {
        queries.push(soql);
        throw expected;
      }});
      const layer = new SalesforceCapabilityLayer({sfConn});

      await assert.rejects(() => layer.getFlowDefinition("300000000000004"), error => error === expected);
      assert.equal(queries.length, 1);
      assert.match(queries[0], /FROM FlowDefinition\b/);
    }
  });

  test("feature-facing contracts require scoped Salesforce IDs", async () => {
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn()});
    await assert.rejects(() => layer.getFlowDefinition("bad-id"), /Salesforce ID/);
    assert.throws(() => layer.getPermissionAssignments(), /requires/);
    assert.throws(() => layer.getObjectPermissions([]), /between 1 and 200/);
    assert.throws(() => layer.getFieldPermissions(["invalid"]), /Salesforce ID/);
  });

  test("metadata() routes through sfConn.soap and the Metadata WSDL", async () => {
    const sfConn = createFakeSfConn();
    const layer = new SalesforceCapabilityLayer({sfConn});
    const result = await layer.metadata("readMetadata", {type: "ApexClass", fullNames: ["Foo"]});
    assert.equal(result.result, "soap-ok");
    assert.deepEqual(sfConn.calls[0], ["wsdl", "66.0", "Metadata"]);
    assert.deepEqual(sfConn.calls[1], ["soap", "readMetadata", JSON.stringify({type: "ApexClass", fullNames: ["Foo"]})]);
  });

  test("lists lightweight Flow identities and reads only the selected Flow through existing Metadata SOAP", async () => {
    const sfConn = createFakeSfConn();
    sfConn.soap = async (wsdl, method, args, options = {}) => {
      sfConn.calls.push(["soap", method, JSON.stringify(args)]);
      if (options.responseMeta) {
        options.responseMeta.status = 200;
        options.responseMeta.durationMs = 7;
      }
      if (method === "listMetadata") {
        return [
          {id: "301000000000001AAA", fullName: "Cancel_Order", type: "Flow"},
          {id: "301000000000002AAA", fullName: "pkg__Managed_Flow", type: "Flow", namespacePrefix: "pkg"},
          {fullName: "Not_A_Flow", type: "ApexClass"}
        ];
      }
      if (method === "readMetadata") {
        return {records: {fullName: "Cancel_Order", label: "Cancel Order", processType: "AutoLaunchedFlow"}};
      }
      throw new Error(`Unexpected Metadata operation: ${method}`);
    };
    const layer = new SalesforceCapabilityLayer({sfConn});

    const list = await layer.listFlowComponents();
    assert.equal(list.source, "Metadata API");
    assert.deepEqual(list.records.map(record => record.ApiName), ["Cancel_Order", "pkg__Managed_Flow"]);
    assert.equal(list.records[0].LatestVersionId, "metadata:Cancel_Order");
    assert.equal(list.records[0].Metadata, undefined);
    assert.equal(list.diagnostics.metadataOperation, "listMetadata");
    assert.equal(list.diagnostics.metadataComponentCount, 2);
    assert.equal(list.diagnostics.metadataManagedComponentCount, 1);
    assert.equal(list.diagnostics.metadataHttpStatus, 200);

    const selected = await layer.getFlowComponent("Cancel_Order");
    assert.equal(selected.label, "Cancel Order");
    assert.deepEqual(sfConn.calls.filter(call => call[0] === "soap").map(call => call[1]),
      ["listMetadata", "readMetadata"]);
  });

  test("Likely Unused inventories and dependency evidence reuse scoped sfConn Tooling queries", async () => {
    const objectId = "01I000000000001";
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      if (/FROM CustomField\b/.test(soql)) {
        // Salesforce's Tooling DeveloperName has no __c (Legacy for Legacy__c).
        return {records: [{Id: "00N000000000001", DeveloperName: "Legacy", TableEnumOrId: objectId}], done: true};
      }
      if (/FROM CustomObject\b/.test(soql)) {
        return {records: [{Id: objectId, DeveloperName: "Invoice", NamespacePrefix: null}], done: true};
      }
      if (/FROM ApexClass\b/.test(soql)) return {records: [{Id: "01p000000000001", Name: "LegacyClass"}], done: true};
      if (/FROM ApexTrigger\b/.test(soql)) return {records: [{Id: "01q000000000001", Name: "LegacyTrigger"}], done: true};
      if (/FROM ValidationRule\b/.test(soql)) return {records: [{Id: "03d000000000001", ValidationName: "LegacyRule"}], done: true};
      if (/FROM Layout\b/.test(soql)) return {records: [{Id: "00h000000000001", Name: "Legacy Layout"}], done: true};
      if (/FROM MetadataComponentDependency\b/.test(soql)) return {records: [], done: true};
      throw new Error(`Unexpected Tooling query: ${soql}`);
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    const [objects, fields, classes, triggers, rules, layouts, dependencies] = await Promise.all([
      layer.listCustomObjects(),
      layer.listCustomFields(),
      layer.listApexClasses(),
      layer.listApexTriggers(),
      layer.listValidationRules(),
      layer.listLayouts(),
      layer.listMetadataDependencies({componentTypes: ["CustomField", "Flow"]})
    ]);

    // The real API names: the suffix (and a namespace) added to DeveloperName.
    assert.equal(objects.records[0].QualifiedApiName, "Invoice__c");
    assert.equal(fields.records[0].QualifiedApiName, "Legacy__c");
    assert.equal(fields.records[0].EntityDefinition.QualifiedApiName, "Invoice__c");
    assert.equal(classes.records[0].Name, "LegacyClass");
    assert.equal(triggers.records[0].Name, "LegacyTrigger");
    assert.equal(rules.records[0].ValidationName, "LegacyRule");
    assert.equal(layouts.records[0].Name, "Legacy Layout");
    assert.deepEqual(dependencies.records, []);
    assert.ok(queries.every(query => !/\bBody\b|\bMetadata\b/.test(query)));
    assert.match(queries.find(query => /MetadataComponentDependency/.test(query)),
      /MetadataComponentType IN \('CustomField', 'Flow'\)/);
  });

  test("custom object API names take their suffix from the org's object list; fields get __c and their namespace", async () => {
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      if (/FROM CustomObject\b/.test(soql)) {
        return {records: [{Id: "01I000000000001", DeveloperName: "Rate", NamespacePrefix: null},
          {Id: "01I000000000002", DeveloperName: "Order_Event", NamespacePrefix: "acme"},
          {Id: "01I000000000003", DeveloperName: "Invoice", NamespacePrefix: null}],
        done: true};
      }
      return {records: [], done: true};
    }});
    const rest = sfConn.rest.bind(sfConn);
    sfConn.rest = async (url, options = {}) => (/\/sobjects\/?$/.test(url)
      ? {sobjects: [{name: "Rate__mdt"}, {name: "acme__Order_Event__e"}, {name: "Account"}]} : rest(url, options));
    const layer = new SalesforceCapabilityLayer({sfConn});
    const objects = await layer.listCustomObjects();
    assert.deepEqual(objects.records.map(record => record.QualifiedApiName), ["Rate__mdt", "acme__Order_Event__e", "Invoice__c"]);
  });

  test("Likely Unused deep detail lazily retrieves only the selected component", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      return {records: [{Id: "01p000000000001", Body: "Account.Legacy__c = true;"}], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});

    const detail = await layer.getUnusedMetadataDetail({type: "ApexClass", id: "01p000000000001"});

    assert.equal(detail.Body, "Account.Legacy__c = true;");
    assert.equal(queries.length, 1);
    assert.match(queries[0], /SELECT Id, Body FROM ApexClass WHERE Id = '01p000000000001'/);
    await assert.rejects(() => layer.getUnusedMetadataDetail({type: "Profile"}), /Unsupported cleanup-analysis/);
  });

  test("Permission Analysis uses scoped normal and Tooling queries through sfConn", async () => {
    const normalQueries = [];
    const toolingQueries = [];
    const sfConn = createFakeSfConn({
      normalHandler(soql) {
        normalQueries.push(soql);
        return {records: [], done: true};
      },
      toolingHandler(soql) {
        toolingQueries.push(soql);
        return {records: [], done: true};
      }
    });
    const layer = new SalesforceCapabilityLayer({sfConn});
    const userId = "005000000000001";
    const profileId = "00e000000000001";
    const permissionSetId = "0PS000000000001";

    await layer.searchPermissionUsers("Ada");
    await layer.listPermissionUsers();
    await layer.getPermissionUser(userId);
    await layer.searchPermissionObjects("Account");
    await layer.searchPermissionFields("Industry");
    await layer.getPermissionSetDetails([permissionSetId]);
    await layer.getProfilePermissionSet(profileId);
    await layer.getPermissionAssignmentsForSets([permissionSetId]);
    await layer.getUsersByProfileIds([profileId]);
    await layer.getObjectPermissionSources("Account");
    await layer.getFieldPermissionSources("Account.Industry");
    await layer.getSystemPermissionSources("PermissionsModifyAllData");

    assert.ok(normalQueries.some(query => /FROM User WHERE \(Name LIKE '%Ada%'/i.test(query)));
    assert.ok(normalQueries.some(query => /FROM User WITH USER_MODE ORDER BY IsActive DESC, Name/i.test(query)));
    assert.ok(normalQueries.some(query => /UserRole\.Name/.test(query)));
    assert.ok(normalQueries.some(query => new RegExp(`FROM User WHERE Id = '${userId}'`).test(query)));
    assert.ok(normalQueries.some(query => /FROM ObjectPermissions WHERE SObjectType = 'Account'/.test(query)));
    assert.ok(normalQueries.some(query => /FROM FieldPermissions WHERE Field = 'Account\.Industry'/.test(query)));
    assert.ok(normalQueries.some(query => /PermissionsModifyAllData = true/.test(query)));
    assert.ok(toolingQueries.some(query => /FROM EntityDefinition/.test(query)));
    assert.ok(toolingQueries.some(query => /FROM FieldDefinition/.test(query)));
    assert.ok(toolingQueries.filter(query => /FROM (Entity|Field)Definition/.test(query))
      .every(query => !/\sOR\s/i.test(query)));
    assert.equal(sfConn.calls.some(call => call[0] === "soap"), false);
  });

  test("Permission field search avoids unsupported Tooling disjunctions and merges duplicate matches", async () => {
    const queries = [];
    const record = {DurableId: "Account.AccountNumber",
      QualifiedApiName: "AccountNumber",
      Label: "Account Number",
      EntityDefinition: {QualifiedApiName: "Account"}};
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      if (/FROM FieldDefinition/.test(soql)) return {records: [record], done: true};
      return {records: [], done: true};
    }})});

    const result = await layer.searchPermissionFields("AccountNumber");

    assert.equal(result.records.length, 1);
    assert.equal(result.records[0].DurableId, "Account.AccountNumber");
    assert.equal(result.searchQueriesUsed, 2);
    assert.ok(queries.every(query => !/\sOR\s/i.test(query)));
    assert.ok(queries.some(query => /WHERE QualifiedApiName LIKE/.test(query)));
    assert.ok(queries.some(query => /WHERE Label LIKE/.test(query)));
  });

  test("Permission Analysis rejects unscoped identifiers and unsupported permission fields", async () => {
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn()});
    assert.throws(() => layer.searchPermissionUsers(""), /searchTerm/);
    assert.throws(() => layer.getPermissionUser("not-an-id"), /Salesforce ID/i);
    assert.throws(() => layer.getObjectPermissionSources("Account' OR Name != '"), /objectApiName/);
    assert.throws(() => layer.getFieldPermissionSources("Account"), /fieldApiName/);
    // Any PermissionSet Permissions* field may be asked about (the service checks
    // it against the org's describe); anything not shaped like one is refused.
    for (const field of ["Name", "PermissionsApiEnabled = true OR Id != null", "Permissions", "permissionsApiEnabled"]) {
      assert.throws(() => layer.getSystemPermissionSources(field), /Unsupported system permission/);
    }
    const answering = new SalesforceCapabilityLayer({sfConn: createFakeSfConn({normalHandler() {
      return {records: [], totalSize: 0, done: true};
    }})});
    const sources = await answering.getSystemPermissionSources("PermissionsAuthorApex");
    assert.deepEqual(sources.records, []);
  });

  test("system permission fields are read in chunks so the GET URL stays within Salesforce's limit", async () => {
    const queries = [];
    const fields = Array.from({length: 450}, (_, index) => `PermissionsGenerated${index}`);
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn({normalHandler(soql) {
      queries.push(soql);
      if (!soql.includes("PermissionsGenerated")) {
        return {records: [{Id: "0PS000000000001AAA", Name: "Standard", IsOwnedByProfile: true}], totalSize: 1, done: true};
      }
      const selected = soql.slice("SELECT Id, ".length, soql.indexOf(" FROM ")).split(", ");
      return {records: [{Id: "0PS000000000001AAA", ...Object.fromEntries(selected.map(name => [name, name.endsWith("7")]))}],
        totalSize: 1,
        done: true};
    }})});

    const result = await layer.getPermissionSetDetails(["0PS000000000001AAA"], {systemPermissionFields: fields});

    const record = result.records[0];
    assert.equal(record.Name, "Standard", "identity fields come from the first query");
    assert.equal(Object.keys(record).filter(key => key.startsWith("PermissionsGenerated")).length, 450);
    assert.equal(record.PermissionsGenerated7, true);
    assert.equal(record.PermissionsGenerated8, false);
    const fieldQueries = queries.filter(soql => soql.includes("PermissionsGenerated"));
    assert.equal(fieldQueries.length, Math.ceil(450 / 80));
    for (const soql of queries) {
      const url = `/services/data/v66.0/query/?q=${encodeURIComponent(soql)}`;
      assert.ok(url.length < 12_000, `query URL stays well under the 16 KB limit (${url.length})`);
    }
  });

  test("orgs with more than 500 system permission fields (Industries clouds, Agentforce) load every field", async () => {
    const fields = Array.from({length: 720}, (_, index) => `PermissionsGenerated${index}`);
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn({normalHandler(soql) {
      if (!soql.includes("PermissionsGenerated")) {
        return {records: [{Id: "0PS000000000001AAA", Name: "System Administrator", IsOwnedByProfile: true}], totalSize: 1, done: true};
      }
      const selected = soql.slice("SELECT Id, ".length, soql.indexOf(" FROM ")).split(", ");
      return {records: [{Id: "0PS000000000001AAA", ...Object.fromEntries(selected.map(name => [name, true]))}], totalSize: 1, done: true};
    }})});

    const result = await layer.getProfilePermissionSet("00e000000000001AAA", {systemPermissionFields: fields});

    assert.equal(Object.keys(result.records[0]).filter(key => key.startsWith("PermissionsGenerated")).length, 720);
  });

  test("identity only: a permission set without its system permission fields", async () => {
    const queries = [];
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn({normalHandler(soql) {
      queries.push(soql);
      return {records: [{Id: "0PS000000000001AAA", Name: "System Administrator", IsOwnedByProfile: true}], totalSize: 1, done: true};
    }})});

    const result = await layer.getProfilePermissionSet("00e000000000001AAA", {withSystemPermissions: false});

    assert.equal(result.records[0].Name, "System Administrator");
    assert.deepEqual(result.unavailablePermissionFields, []);
    assert.equal(queries.some(soql => /Permissions[A-Z]/.test(soql)), false, "no Permissions* field is queried");
  });

  test("a system permission field this org lacks is isolated; the others still load", async () => {
    const fields = ["PermissionsApiEnabled", "PermissionsNotInThisOrg", "PermissionsViewSetup", "PermissionsAuthorApex"];
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn({normalHandler(soql) {
      if (soql.includes("PermissionsNotInThisOrg")) {
        throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "No such column 'PermissionsNotInThisOrg'", {
          statusCode: 400,
          body: [{errorCode: "INVALID_FIELD", message: "No such column 'PermissionsNotInThisOrg' on entity 'PermissionSet'"}]
        });
      }
      if (!soql.includes("PermissionsApiEnabled") && !soql.includes("PermissionsViewSetup") && !soql.includes("PermissionsAuthorApex")) {
        return {records: [{Id: "0PS000000000001AAA", Name: "Standard"}], totalSize: 1, done: true};
      }
      const selected = soql.slice("SELECT Id, ".length, soql.indexOf(" FROM ")).split(", ");
      return {records: [{Id: "0PS000000000001AAA", ...Object.fromEntries(selected.map(name => [name, true]))}], totalSize: 1, done: true};
    }})});

    const result = await layer.getPermissionSetDetails(["0PS000000000001AAA"], {systemPermissionFields: fields});

    assert.deepEqual(result.unavailablePermissionFields, ["PermissionsNotInThisOrg"]);
    assert.equal(result.records[0].PermissionsApiEnabled, true);
    assert.equal(result.records[0].PermissionsViewSetup, true);
    assert.equal(result.records[0].PermissionsAuthorApex, true);
    assert.equal("PermissionsNotInThisOrg" in result.records[0], false);
  });

  test("Metadata 360 search uses allowlisted scoped queries and merges duplicate matches", async () => {
    const queries = [];
    const record = {Id: "01p000000000001AAA", Name: "AccountService", Status: "Active"};
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      return {records: [record], totalSize: 1, done: true};
    }})});

    const result = await layer.searchMetadataComponents("ApexClass", "Account", {limit: 10});

    assert.equal(result.records.length, 1);
    assert.equal(result.source, "Tooling API");
    assert.equal(queries.length, 1);
    assert.match(queries[0], /FROM ApexClass WHERE Name LIKE '%Account%' ORDER BY Name LIMIT 10/);
    assert.doesNotMatch(queries[0], /\sOR\s/i);
    assert.doesNotMatch(queries[0], /\bBody\b|\bMetadata\b/);
  });

  test("Metadata 360 rejects unsafe scope and retrieves only one dependency direction", async () => {
    const queries = [];
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      return {records: [], totalSize: 0, done: true};
    }})});
    await assert.rejects(() => layer.searchMetadataComponents("WorkflowRule", "Rule"), /Unsupported Metadata 360/);
    await assert.rejects(() => layer.searchMetadataComponents("Flow", ""), /searchTerm/);
    await layer.getDependencies("301000000000001AAA", {direction: "usedBy"});
    assert.equal(queries.length, 1);
    assert.match(queries[0], /WHERE RefMetadataComponentId = '301000000000001AAA'/);
    assert.doesNotMatch(queries[0], /\bBody\b|\bMetadata\b/);
  });

  test("metadata() defaults to retryable=false (deploy-style ops never auto-retried)", () => {
    const sfConn = createFakeSfConn();
    let attempts = 0;
    const faulty = {
      ...sfConn,
      async soap() {
        attempts += 1;
        throw new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "5xx");
      }
    };
    const layer2 = new SalesforceCapabilityLayer({sfConn: faulty});
    return assert.rejects(
      () => layer2.metadata("deploy", {zipFile: "x"}),
      error => error.category === ERROR_CATEGORIES.SERVER_ERROR
    ).then(() => assert.equal(attempts, 1));
  });

  test("REST writes are never retried even when a caller requests retryable", async () => {
    const sfConn = createFakeSfConn();
    let attempts = 0;
    sfConn.rest = async () => {
      attempts += 1;
      throw new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "5xx");
    };
    const layer = new SalesforceCapabilityLayer({sfConn});
    await assert.rejects(() => layer.rest("/services/data/v66.0/sobjects/Account", {
      method: "POST", body: {Name: "never sent"}, retryable: true
    }));
    assert.equal(attempts, 1);
  });

  test("getSession passthrough never re-implements authentication", async () => {
    const sfConn = createFakeSfConn();
    const layer = new SalesforceCapabilityLayer({sfConn});
    const result = await layer.getSession("some-host.my.salesforce.com");
    assert.equal(result, "session-ok");
    assert.equal(sfConn.calls[0][0], "getSession");
  });

  test("unsupportedCapability signals a stable category", () => {
    const layer = new SalesforceCapabilityLayer({sfConn: createFakeSfConn()});
    const err = layer.unsupportedCapability("streaming");
    assert.equal(err.category, ERROR_CATEGORIES.UNSUPPORTED_CAPABILITY);
  });
});

describe("capability layer: the Universal Finder's searches", () => {
  test("search scope: the object names from Salesforce's scopeOrder list, cached; anything that is not an API name is dropped", async () => {
    const sfConn = createFakeSfConn();
    const rest = sfConn.rest.bind(sfConn);
    let asked = 0;
    sfConn.rest = async (url, options = {}) => {
      if (/\/search\/scopeOrder$/.test(url)) {
        asked++;
        return [{type: "Account", url: "/services/data/v66.0/sobjects/Account"}, {type: "Project__c", url: "/services/data/v66.0/sobjects/Project__c"},
          {type: "x' OR y"}, null];
      }
      return rest(url, options);
    };
    // The popup's layer has a memory cache store.
    const layer = new SalesforceCapabilityLayer({sfConn, cacheStore: new CacheStore({backend: new MemoryStorage()})});
    assert.deepEqual(await layer.searchScopeOrder(), ["Account", "Project__c"]);
    assert.deepEqual(await layer.searchScopeOrder(), ["Account", "Project__c"]);
    assert.equal(asked, 1, "read once, then cached");
  });

  test("custom fields anywhere: __c and the namespace dropped, spaces as one-character wildcards, and every field's object named", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      if (/FROM CustomField\b/.test(soql)) {
        return {records: [
          {Id: "00N000000000001AAA", DeveloperName: "Annual_Revenue", NamespacePrefix: null, TableEnumOrId: "Account"},
          // A standard object whose name is 18 letters long, like an Id: it is still a name.
          {Id: "00N000000000002AAA", DeveloperName: "Annual_Revenue", NamespacePrefix: null, TableEnumOrId: "ServiceAppointment"},
          {Id: "00N000000000003AAA", DeveloperName: "Annual_Revenue", NamespacePrefix: "acme", TableEnumOrId: "01I000000000001AAA"}],
        done: true};
      }
      if (/FROM CustomObject\b/.test(soql)) return {records: [{Id: "01I000000000001AAA", DeveloperName: "Invoice", NamespacePrefix: "acme"}], done: true};
      throw new Error(`Unexpected Tooling query: ${soql}`);
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    const found = await layer.searchCustomFields("annual revenue", {limit: 10});
    assert.equal(queries[0], "SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId FROM CustomField WHERE DeveloperName LIKE '%annual_revenue%' "
      + "ORDER BY DeveloperName LIMIT 10");
    assert.deepEqual(found.records.map(record => `${record.EntityDefinition.QualifiedApiName}.${record.QualifiedApiName}`),
      ["Account.Annual_Revenue__c", "ServiceAppointment.Annual_Revenue__c", "acme__Invoice__c.acme__Annual_Revenue__c"]);
    assert.equal(queries.filter(query => /FROM CustomObject/.test(query)).length, 1, "only the custom object's Id is looked up");
    assert.match(queries[1], /WHERE Id IN \('01I000000000001AAA'\)/);

    const lastFieldQuery = () => queries.findLast(query => /FROM CustomField\b/.test(query));
    await layer.searchCustomFields("acme__Rate__c");
    assert.match(lastFieldQuery(), /WHERE DeveloperName LIKE '%Rate%' AND NamespacePrefix = 'acme' /);
    await layer.searchCustomFields("x' OR Id != null");
    assert.match(lastFieldQuery(), /DeveloperName LIKE '%x\\'_OR_Id_!=_null%'/, "quotes escaped; words joined by a one-character wildcard");
    await layer.searchCustomFields("00N000000000002AAA");
    assert.match(lastFieldQuery(), /WHERE Id = '00N000000000002AAA' /);
  });

  test("a custom object's API name by its Id", async () => {
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      assert.match(soql, /^SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject WHERE Id = '01I000000000001AAA' LIMIT 1$/);
      return {records: [{Id: "01I000000000001AAA", DeveloperName: "Invoice", NamespacePrefix: null}], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    assert.equal(await layer.customObjectById("01I000000000001AAA"), "Invoice__c");
    await assert.rejects(() => layer.customObjectById("Account"), /Salesforce ID/);
  });

  test("code search: Tooling SOSL per kind; one kind Salesforce refuses is reported, the other still answers", async () => {
    const urls = [];
    const sfConn = createFakeSfConn();
    sfConn.rest = async url => {
      const decoded = decodeURIComponent(url);
      urls.push(decoded);
      if (/ApexPage/.test(decoded)) throw Object.assign(new Error("Access denied"), {name: "Forbidden"});
      return {searchRecords: [{attributes: {type: "ApexClass", url: "/services/data/v66.0/tooling/sobjects/ApexClass/01p000000000001AAA"},
        Id: "01p000000000001AAA",
        Name: "Billing",
        NamespacePrefix: null}]};
    };
    const layer = new SalesforceCapabilityLayer({sfConn});
    const result = await layer.searchCode("Region__c {x}", {limit: 7, kinds: ["apex", "visualforce"]});
    // The two requests run at once, in either order.
    const apex = urls.find(url => url.includes("ApexClass("));
    assert.ok(apex.endsWith("/services/data/v66.0/tooling/search/?q=FIND {Region__c \\{x\\}*} IN ALL FIELDS RETURNING "
      + "ApexClass(Id, Name, NamespacePrefix), ApexTrigger(Id, Name, NamespacePrefix, TableEnumOrId) LIMIT 7"), apex);
    assert.ok(urls.some(url => url.endsWith("RETURNING ApexPage(Id, Name, NamespacePrefix), ApexComponent(Id, Name, NamespacePrefix) LIMIT 7")));
    assert.deepEqual(result.records.map(record => record.Name), ["Billing"]);
    assert.equal(result.failures.length, 1);
    assert.equal(result.failures[0].kind, "visualforce");
    assert.equal(result.failures[0].category, ERROR_CATEGORIES.AUTHORIZATION);
    assert.deepEqual(await layer.searchCode("a"), {records: [], failures: []}, "under 2 characters, nothing is asked");
  });

  test("the Recycle Bin: queryAll for one deleted record, by validated names and Id", async () => {
    const urls = [];
    const sfConn = createFakeSfConn();
    sfConn.rest = async url => {
      urls.push(decodeURIComponent(url));
      return {records: [{attributes: {type: "Account"}, Id: "001000000000001AAA", Name: "Old Co"}]};
    };
    const layer = new SalesforceCapabilityLayer({sfConn});
    const deleted = await layer.findDeletedRecord("Account", "001000000000001AAA", ["Name"]);
    assert.equal(deleted.Name, "Old Co");
    assert.ok(urls[0].endsWith("/queryAll/?q=SELECT Id, Name FROM Account WHERE Id = '001000000000001AAA' AND IsDeleted = true LIMIT 1"), urls[0]);
    await assert.rejects(() => layer.findDeletedRecord("Account; DELETE", "001000000000001AAA"), /API name/);
    await assert.rejects(() => layer.findDeletedRecord("Account", "001000000000001AAA", ["Name, Secret__c"]), /API name/);
  });
});

describe("capability layer: Impact Explorer's reads", () => {
  test("dependencies for several Ids at once, in one bounded Tooling query", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      return {records: [], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    await layer.getDependenciesFor(["300000000000001AAA", "301000000000001AAA", "300000000000001AAA"], {direction: "usedBy"});
    assert.match(queries[0], /FROM MetadataComponentDependency WHERE RefMetadataComponentId IN \('300000000000001AAA', '301000000000001AAA'\)$/);
    await layer.getDependenciesFor(["01p000000000001AAA"], {direction: "dependsOn"});
    assert.match(queries[1], /WHERE MetadataComponentId IN \('01p000000000001AAA'\)$/);
    await assert.rejects(async () => layer.getDependenciesFor(["x' OR 1=1"]), /Salesforce ID/);
    await assert.rejects(async () => layer.getDependenciesFor(["01p000000000001AAA"], {direction: "sideways"}), /direction/);
  });

  test("one flow by exact identity: its DurableId (an Id or a name), its namespaced API name, then its label, first match wins", async () => {
    const queries = [];
    const provided = {DurableId: "standard_approvals__EvaluateApproval", ApiName: "EvaluateApproval", NamespacePrefix: "standard_approvals"};
    const sfConn = createFakeSfConn({normalHandler(soql) {
      queries.push(soql);
      // This org's view has no RecordTriggerType: the richest field set falls back to the next.
      if (/\bRecordTriggerType\b/.test(soql)) {
        throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "No such column 'RecordTriggerType'", {statusCode: 400,
          body: [{errorCode: "INVALID_FIELD", message: "No such column 'RecordTriggerType'"}]});
      }
      if (/WHERE NamespacePrefix = 'standard_approvals' AND ApiName = 'EvaluateApproval' LIMIT 5$/.test(soql)
        || /WHERE DurableId = 'standard_approvals__EvaluateApproval' LIMIT 5$/.test(soql)) return {records: [provided], done: true};
      return {records: [], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    const byDurableId = await layer.findFlowDefinition("standard_approvals__EvaluateApproval");
    assert.deepEqual(byDurableId.records, [provided]);
    assert.equal(byDurableId.matchedBy, "DurableId");
    assert.equal(queries.length, 2, "one retry without the missing field, then the first shape matched");
    assert.match(queries[1], /^SELECT DurableId, ApiName, Label, Description, .* FROM FlowDefinitionView WHERE DurableId = 'standard_approvals__EvaluateApproval' LIMIT 5$/);

    queries.length = 0;
    const missing = await layer.findFlowDefinition("Evaluate it: O'Brien's \\ flow");
    assert.deepEqual(missing.records, []);
    assert.deepEqual(queries, [String.raw`SELECT DurableId, ApiName, Label, Description, ProcessType, TriggerType, TriggerObjectOrEventLabel, NamespacePrefix, ManageableState, `
      + String.raw`IsTemplate, ActiveVersionId, LatestVersionId, VersionNumber, IsActive, LastModifiedDate, LastModifiedBy FROM FlowDefinitionView `
      + String.raw`WHERE Label = 'Evaluate it: O\'Brien\'s \\ flow' LIMIT 5`], "a label is the only shape it can be, quoted for an exact match");

    queries.length = 0;
    await layer.findFlowDefinition("other__Thing");
    assert.deepEqual(queries.map(soql => soql.replace(/^.* WHERE /, "")), ["DurableId = 'other__Thing' LIMIT 5", "ApiName = 'other__Thing' LIMIT 5",
      "NamespacePrefix = 'other' AND ApiName = 'Thing' LIMIT 5", "Label = 'other__Thing' LIMIT 5"]);
    await assert.rejects(async () => layer.findFlowDefinition("  "), /between 1 and 255/);
  });

  test("Permission Analysis suggestions: recent sign-ins, recent custom fields, the org's own code first; bounded, read-only", async () => {
    const queries = [];
    let ownCode = false;
    const sfConn = createFakeSfConn({
      normalHandler(soql) {
        queries.push(soql);
        if (/FROM ApexClass WHERE NamespacePrefix = null/.test(soql)) return {records: ownCode ? [{Id: "01p000000000001AAA", Name: "Mine"}] : [], done: true};
        if (/FROM ApexClass ORDER BY/.test(soql)) return {records: [{Id: "01p000000000002AAA", Name: "Packaged", NamespacePrefix: "acme"}], done: true};
        return {records: [], done: true};
      },
      toolingHandler(soql) {
        queries.push(soql);
        return {records: [{Id: "00N000000000001AAA", DeveloperName: "Region", NamespacePrefix: null, TableEnumOrId: "Account"}], done: true};
      }
    });
    const layer = new SalesforceCapabilityLayer({sfConn});
    await layer.recentlyActiveUsers({limit: 25});
    assert.match(queries.at(-1), /FROM User WHERE IsActive = true AND LastLoginDate != null WITH USER_MODE ORDER BY LastLoginDate DESC LIMIT 25$/);
    const fields = await layer.recentCustomFields({limit: 50});
    assert.match(queries.at(-1), /FROM CustomField ORDER BY LastModifiedDate DESC LIMIT 50$/);
    assert.equal(`${fields.records[0].EntityDefinition.QualifiedApiName}.${fields.records[0].QualifiedApiName}`, "Account.Region__c");
    const packaged = await layer.recentCode("ApexClass", {limit: 50});
    assert.deepEqual([packaged.managedIncluded, packaged.records[0].Name], [true, "Packaged"], "no code of its own: the packages' code, said so");
    ownCode = true;
    const own = await layer.recentCode("ApexClass", {limit: 40});
    assert.deepEqual([own.managedIncluded, own.records[0].Name], [false, "Mine"]);
    assert.match(queries.at(-1), /^SELECT Id, Name, NamespacePrefix, Status, ApiVersion, LastModifiedDate, LastModifiedBy\.Name FROM ApexClass WHERE NamespacePrefix = null ORDER BY LastModifiedDate DESC LIMIT 40$/);
    await assert.rejects(async () => layer.recentCode("User"), /ApexClass or ApexPage/);
    await assert.rejects(async () => layer.recentlyActiveUsers({limit: 500}), /limit/);
  });

  test("custom fields named with their object, by validated Ids", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      queries.push(soql);
      if (/FROM CustomField WHERE Id IN/.test(soql)) {
        return {records: [{Id: "00N000000000002AAA", DeveloperName: "Region_Label", NamespacePrefix: null, TableEnumOrId: "Account"},
          {Id: "00N000000000003AAA", DeveloperName: "Score", NamespacePrefix: "acme", TableEnumOrId: "01I000000000001AAA"}],
        done: true};
      }
      if (/FROM CustomObject WHERE Id IN/.test(soql)) return {records: [{Id: "01I000000000001AAA", DeveloperName: "Project", NamespacePrefix: null}], done: true};
      return {records: [], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    const named = await layer.getCustomFieldNames(["00N000000000002AAA", "00N000000000003AAA", "00N000000000002AAA"]);
    assert.match(queries[0], /FROM CustomField WHERE Id IN \('00N000000000002AAA', '00N000000000003AAA'\)$/);
    assert.deepEqual(named.records.map(record => `${record.EntityDefinition.QualifiedApiName}.${record.QualifiedApiName}`), ["Account.Region_Label__c", "Project__c.acme__Score__c"]);
    await assert.rejects(async () => layer.getCustomFieldNames(["00N' OR Id != null"]), /Salesforce ID/);
  });

  test("one field's grants, editors, fill and values: validated names, read-only aggregate queries", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({normalHandler(soql) {
      queries.push(soql);
      if (/COUNT_DISTINCT/.test(soql)) return {records: [{n: 12}], done: true};
      if (/^SELECT COUNT\(Id\) total/.test(soql)) return {records: [{total: 50, c0: 20}], done: true};
      if (/GROUP BY/.test(soql)) return {records: [{v: "EMEA", n: 9}, {v: null, n: 3}], done: true};
      return {records: [], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    await layer.getFieldGrants("Account", "Region__c");
    assert.match(queries[0], /FROM FieldPermissions WHERE SobjectType = 'Account' AND Field = 'Account\.Region__c'$/);
    assert.equal(await layer.countFieldEditors("Account", "Region__c"), 12);
    assert.match(queries[1], /PermissionSetId IN \(SELECT ParentId FROM FieldPermissions WHERE SobjectType = 'Account' AND Field = 'Account\.Region__c' AND PermissionsEdit = true\)$/);
    assert.deepEqual(await layer.countFieldValues("Account", "Region__c"), {total: 50, filled: 20});
    assert.equal(queries[2], "SELECT COUNT(Id) total, COUNT(Region__c) c0 FROM Account");
    assert.deepEqual(await layer.topFieldValues("Account", "Region__c", {limit: 5}), [{value: "EMEA", count: 9}]);
    assert.equal(queries[3], "SELECT Region__c v, COUNT(Id) n FROM Account WHERE Region__c != null GROUP BY Region__c ORDER BY COUNT(Id) DESC LIMIT 5");
    await assert.rejects(async () => layer.countFieldValues("Account", "Name) FROM User --"), /API name/);
    await assert.rejects(async () => layer.getFieldGrants("Account; DELETE", "Name"), /API name/);
  });

  test("Apex code and test coverage, by validated Ids only", async () => {
    const urls = [];
    const sfConn = createFakeSfConn({toolingHandler(soql) {
      urls.push(soql);
      if (/FROM ApexCodeCoverageAggregate/.test(soql)) return {records: [{NumLinesCovered: 30, NumLinesUncovered: 10}], done: true};
      if (/FROM ApexCodeCoverage\b/.test(soql)) {
        return {records: [{ApexTestClassId: "01p000000000009AAA", TestMethodName: "b"}, {ApexTestClassId: "01p000000000009AAA", TestMethodName: "a"}], done: true};
      }
      if (/FROM ApexClass WHERE Id IN/.test(soql)) return {records: [{Id: "01p000000000009AAA", Name: "ServiceTest", NamespacePrefix: null}], done: true};
      return {records: [], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    const coverage = await layer.getApexTestCoverage("01p000000000001AAA");
    assert.deepEqual(coverage, {covered: 30, uncovered: 10, tests: [{id: "01p000000000009AAA", name: "ServiceTest", methods: ["a", "b"]}]});
    await layer.getApexSources("ApexClass", ["01p000000000001AAA"]);
    assert.ok(urls.some(soql => soql === "SELECT Id, Name, NamespacePrefix, Body FROM ApexClass WHERE Id IN ('01p000000000001AAA')"));
    assert.throws(() => layer.getApexSources("ApexPage", ["066000000000001AAA"]), /ApexClass or ApexTrigger/);
    assert.throws(() => layer.getApexSources("ApexClass", Array.from({length: 26}, (_, index) => `01p${String(index).padStart(15, "0")}`)), /At most 25/);
  });
});

describe("capability layer: Impact Explorer's recommendations", () => {
  test("recent changes per kind, bounded and newest first; a kind Salesforce refuses does not hide the others", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({
      toolingHandler(soql) {
        queries.push(soql);
        if (/FROM CustomField\b/.test(soql)) {
          return {records: [{Id: "00N000000000001AAA",
            DeveloperName: "Region",
            NamespacePrefix: null,
            TableEnumOrId: "Account",
            LastModifiedDate: "2026-10-22T09:00:00.000+0000",
            LastModifiedBy: {Name: "Ada Admin"}}],
          done: true};
        }
        throw Object.assign(new Error("Access denied"), {name: "Forbidden"});
      },
      normalHandler(soql) {
        queries.push(soql);
        return {records: [], done: true};
      }
    });
    const layer = new SalesforceCapabilityLayer({sfConn});
    const result = await layer.recentComponentChanges({days: 30, limit: 4});
    assert.equal(result.records.CustomField[0].QualifiedApiName, "Region__c");
    assert.equal(result.records.CustomField[0].EntityDefinition.QualifiedApiName, "Account");
    assert.deepEqual(result.records.ValidationRule, []);
    assert.deepEqual(result.failures, [{kind: "ValidationRule", message: "Access denied"}]);
    assert.ok(queries.every(soql => !/FROM (?:CustomField|FlowDefinitionView|ApexClass|ApexTrigger|ValidationRule)\b/.test(soql)
      || /LastModifiedDate = LAST_N_DAYS:30 ORDER BY LastModifiedDate DESC LIMIT 4$/.test(soql)), queries.join("\n"));
    assert.ok(queries.some(soql => /FROM ApexClass WHERE NamespacePrefix = null AND /.test(soql)), "managed code is not recommended");
    await assert.rejects(async () => layer.recentComponentChanges({days: 0}), /days/);
    await assert.rejects(async () => layer.recentComponentChanges({limit: 50}), /limit/);
  });

  test("what runs on every save: active record-triggered flows and active unmanaged triggers", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({normalHandler(soql) {
      queries.push(soql);
      return {records: [], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    await layer.activeSaveAutomation({limit: 3});
    assert.ok(queries.some(soql => /FROM FlowDefinitionView WHERE IsActive = true AND TriggerType IN \('RecordBeforeSave', 'RecordAfterSave', 'RecordBeforeDelete'\) ORDER BY LastModifiedDate DESC LIMIT 3$/.test(soql)));
    assert.ok(queries.some(soql => /FROM ApexTrigger WHERE Status = 'Active' AND NamespacePrefix = null ORDER BY LastModifiedDate DESC LIMIT 3$/.test(soql)));
  });

  test("record counts: only well-formed rows, cached", async () => {
    const sfConn = createFakeSfConn();
    const rest = sfConn.rest.bind(sfConn);
    let asked = 0;
    sfConn.rest = async (url, options = {}) => {
      if (/\/limits\/recordCount$/.test(url)) {
        asked++;
        return {sObjects: [{name: "Account", count: 12}, {name: "Bad"}, null]};
      }
      return rest(url, options);
    };
    const layer = new SalesforceCapabilityLayer({sfConn, cacheStore: new CacheStore({backend: new MemoryStorage()})});
    assert.deepEqual(await layer.getRecordCounts(), [{name: "Account", count: 12}]);
    await layer.getRecordCounts();
    assert.equal(asked, 1);
  });
});

describe("capability layer: who has access through permission set groups", () => {
  test("custom permissions by label, API name or Id, with the term escaped", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({normalHandler(soql) {
      queries.push(soql);
      return {records: [], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    await layer.searchCustomPermissions("refund's");
    assert.match(queries[0], /FROM CustomPermission WHERE MasterLabel LIKE '%refund\\'s%' OR DeveloperName LIKE '%refund\\'s%' ORDER BY MasterLabel LIMIT 25$/);
    await layer.searchCustomPermissions("0CP000000000001AAA");
    assert.match(queries[1], /WHERE Id = '0CP000000000001AAA' ORDER BY/);
    await layer.searchCustomPermissions("");
    assert.match(queries[2], /FROM CustomPermission ORDER BY MasterLabel LIMIT 25$/);
  });

  test("a group's structure: the group, its components, its combined permission set and its muting permission set", async () => {
    const queries = [];
    const sfConn = createFakeSfConn({normalHandler(soql) {
      queries.push(soql);
      if (/FROM PermissionSetGroup WHERE/.test(soql)) return {records: [{Id: "0PG000000000001AAA", MasterLabel: "Support Bundle", Status: "Updated"}], done: true};
      if (/FROM PermissionSetGroupComponent WHERE PermissionSetGroupId/.test(soql)) {
        return {records: [{PermissionSetGroupId: "0PG000000000001AAA", PermissionSetId: "0PS000000000003AAA"},
          {PermissionSetGroupId: "0PG000000000001AAA", PermissionSetId: "0QM000000000001AAA"}],
        done: true};
      }
      if (/FROM PermissionSet WHERE PermissionSetGroupId/.test(soql)) return {records: [{Id: "0PS000000000005AAA", PermissionSetGroupId: "0PG000000000001AAA"}], done: true};
      if (/FROM MutingPermissionSet/.test(soql)) return {records: [{Id: "0QM000000000001AAA", MasterLabel: "No Edit"}], done: true};
      return {records: [], done: true};
    }});
    const layer = new SalesforceCapabilityLayer({sfConn});
    const structure = await layer.getPermissionSetGroupStructure(["0PG000000000001AAA"]);
    assert.equal(structure.groups[0].MasterLabel, "Support Bundle");
    assert.equal(structure.components.length, 2);
    assert.equal(structure.combined[0].Id, "0PS000000000005AAA");
    assert.deepEqual(structure.muting.map(row => row.MasterLabel), ["No Edit"]);
    assert.ok(queries.some(soql => /FROM MutingPermissionSet WHERE Id IN \('0QM000000000001AAA'\)$/.test(soql)), "only the muting component is looked up");
    await layer.getGroupsContainingPermissionSets(["0PS000000000003AAA"]);
    assert.ok(queries.some(soql => /FROM PermissionSetGroupComponent WHERE PermissionSetId IN \('0PS000000000003AAA'\)$/.test(soql)));
    await assert.rejects(async () => layer.getPermissionSetGroupStructure(["x' OR Id != null"]), /Salesforce ID/);
  });
});
