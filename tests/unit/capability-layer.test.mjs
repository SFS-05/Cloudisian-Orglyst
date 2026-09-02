import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {
  SalesforceCapabilityLayer,
  CAPABILITIES,
  ERROR_CATEGORIES,
  SalesforceError
} from "../../addon/shared/index.js";

function toolingSoql(url) {
  return decodeURIComponent(new URL(url, "https://example.test").searchParams.get("q") || "");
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
