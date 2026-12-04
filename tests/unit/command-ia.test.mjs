import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  buildUtilities, utilityForShortcut, allUtilities, commandTiles, contextComponent, localResults, recentResults, RESULT_GROUPS,
  PAGE_KINDS, classifyInvestigation, INVESTIGATION_KINDS, storableInvestigation, rememberInvestigation, InvestigationService,
  OrgExplorerService, explorerTabs, referenceGroups, dependencyMetrics, featureLinks, dependencyExplorerHref, explainQuestion,
  relationshipCounts, normalizeMetadata360SearchRecord, findMetadata360Match, buildNativeEvidence, createComponent,
  SalesforceCapabilityLayer, COVERAGE
} from "../../addon/shared/index.js";

const host = "acme.my.salesforce.com";
const params = href => Object.fromEntries(new URL(href, "chrome-extension://x/").searchParams);
const record = {kind: PAGE_KINDS.RECORD, recordId: "001000000000001AAA", objectApiName: "Account"};

describe("Utilities: the legacy tools, secondary but complete", () => {
  test("every original tool is listed in its group, with the page's context and its old shortcut", () => {
    const groups = buildUtilities({hostArg: `host=${host}`,
      exportHref: `data-export.html?host=${host}&query=SELECT+Id+FROM+Account`,
      home: {label: "Setup Home", detail: "Setup", href: `https://${host}/lightning/setup/SetupOneHome/home`},
      tokenAvailable: true,
      apiStatistics: true});
    assert.deepEqual(groups.map(group => group.label), ["Data", "Metadata", "Developer", "Org"]);
    const all = allUtilities(groups);
    assert.deepEqual(all.map(item => item.label), ["Data Export", "Data Import", "Download Metadata", "Field Creator", "Dependencies Explorer",
      "Logs Viewer", "API Explorer", "REST Explorer", "Event Monitor", "API Debug Stats", "Org Limits", "Setup Home", "Generate Access Token", "Options"]);
    assert.equal(all.find(item => item.id === "data-export").href, `data-export.html?host=${host}&query=SELECT+Id+FROM+Account`);
    const shortcuts = Object.fromEntries(all.filter(item => item.shortcut).map(item => [item.shortcut, item.id]));
    assert.deepEqual(shortcuts, {E: "data-export",
      I: "data-import",
      D: "metadata-retrieve",
      T: "field-creator",
      C: "dependencies-explorer",
      V: "debug-log",
      X: "explore-api",
      M: "event-monitor",
      B: "api-statistics",
      L: "limits",
      H: "home",
      P: "options"});
    assert.equal(utilityForShortcut(groups, "e").id, "data-export");
    assert.equal(utilityForShortcut(groups, "z"), null);
    assert.equal(utilityForShortcut(groups, "Escape"), null);
  });

  test("hidden buttons stay hidden, and the legacy Download Metadata page is kept when chosen", () => {
    const groups = buildUtilities({hostArg: `host=${host}`, legacyDownloadMetadata: true, show: id => id !== "org-limits"});
    const ids = allUtilities(groups).map(item => item.id);
    assert.equal(ids.includes("limits"), false);
    assert.equal(ids.includes("generate-token"), false, "no token action without a client id");
    assert.equal(ids.includes("api-statistics"), false);
    assert.equal(allUtilities(groups).find(item => item.id === "metadata-retrieve").href, `metadata-retrieve-legacy.html?host=${host}`);
  });
});

describe("Command: quick actions, explore and recent", () => {
  test("the same nine quick actions everywhere, each a full feature aimed at the open page", () => {
    const ids = ["inspect-record", "impact-explorer", "analyze-object", "check-access", "find-dependencies", "compare-records", "metadata-360", "explain-ai",
      "ask-agent"];
    const home = commandTiles({kind: PAGE_KINDS.HOME}, {host});
    const onRecord = commandTiles(record, {host});
    assert.deepEqual(home.map(tile => tile.id), ids);
    assert.deepEqual(onRecord.map(tile => tile.id), ids);
    const tile = (tiles, id) => tiles.find(item => item.id === id);
    // Inspect record is Record 360 on this record (or its open box without one).
    assert.deepEqual(tile(onRecord, "inspect-record").action, {type: "record360", recordId: record.recordId, objectApiName: "Account"});
    assert.deepEqual(tile(home, "inspect-record").action, {type: "record360", recordId: null, objectApiName: null});
    // Impact Explorer: the newest feature, aimed at the page's object (or a field, or a flow); without one it opens its picker.
    assert.equal(tile(onRecord, "impact-explorer").label, "Impact Explorer");
    assert.equal(tile(onRecord, "impact-explorer").isNew, true, "the newest feature carries a NEW badge");
    assert.equal(onRecord.filter(item => item.isNew).length, 1, "one NEW badge at a time");
    assert.deepEqual(tile(onRecord, "impact-explorer").action, {type: "impact", subject: {type: "CustomObject", q: "Account"}});
    assert.deepEqual(tile(home, "impact-explorer").action, {type: "impact", subject: null});
    const onField = commandTiles({kind: PAGE_KINDS.FIELD, objectRef: "Account", fieldRef: "Region__c"}, {host});
    assert.deepEqual(tile(onField, "impact-explorer").action.subject, {type: "CustomField", q: "Account.Region__c"});
    const onFlow = commandTiles({kind: PAGE_KINDS.FLOW, flowDefinitionId: "300000000000001AAA"}, {host});
    assert.deepEqual(tile(onFlow, "impact-explorer").action.subject, {type: "Flow", q: "300000000000001AAA"});
    assert.equal(tile(onFlow, "impact-explorer").detail, "What a change to this flow would reach");
    // Analyze object and Analyze impact are one feature: Object & impact.
    assert.equal(tile(onRecord, "analyze-object").label, "Object & impact");
    assert.deepEqual(tile(onRecord, "analyze-object").action, {type: "object-analysis", objectApiName: "Account"});
    assert.deepEqual(tile(home, "analyze-object").action, {type: "object-analysis", objectApiName: null});
    assert.equal(home.some(item => item.id === "analyze-impact"), false);
    assert.deepEqual(tile(onRecord, "compare-records").action, {type: "record360", recordId: record.recordId, objectApiName: "Account", tab: "compare"});
    assert.deepEqual(params(tile(onRecord, "check-access").href), {host, user: "me", tab: "records", record: record.recordId});
    assert.deepEqual(params(tile(home, "check-access").href), {host, user: "me"});
    assert.deepEqual(tile(onRecord, "find-dependencies").action, {type: "explore", component: {type: "CustomObject", q: "Account"}, tab: "Used By"});
    assert.equal(tile(onRecord, "explain-ai").action.type, "agent");
    assert.match(tile(onRecord, "explain-ai").action.question, /Account record/);
    assert.deepEqual(params(tile(onRecord, "metadata-360").href), {host, type: "CustomObject", q: "Account"});
    assert.deepEqual(tile(home, "ask-agent").action, {type: "agent"});
  });

  test("without the Agent (store build): seven quick actions, none of them opens the Agent", () => {
    const ids = ["inspect-record", "impact-explorer", "analyze-object", "check-access", "find-dependencies", "compare-records", "metadata-360"];
    assert.deepEqual(commandTiles({kind: PAGE_KINDS.HOME}, {host, agent: false}).map(tile => tile.id), ids);
    assert.deepEqual(commandTiles(record, {host, agent: false}).map(tile => tile.id), ids);
  });

  test("the open page as a component: object, field, flow, user, permission set", () => {
    assert.deepEqual(contextComponent(record), {type: "CustomObject", q: "Account"});
    assert.deepEqual(contextComponent({kind: PAGE_KINDS.FIELD, objectRef: "Account", fieldRef: "Region__c"}), {type: "CustomField", q: "Account.Region__c"});
    assert.deepEqual(contextComponent({kind: PAGE_KINDS.FLOW, flowDefinitionId: "300000000000001AAA"}), {type: "Flow", q: "300000000000001AAA"});
    assert.deepEqual(contextComponent({kind: PAGE_KINDS.USER, userId: "005000000000001AAA"}), {type: "User", q: "005000000000001AAA"});
    assert.equal(contextComponent({kind: PAGE_KINDS.HOME}), null);
  });

  test("a question can become an investigation; the workspaces are found by name, not by entity words", () => {
    const question = localResults("Why can't John edit Account?", {host});
    assert.deepEqual(question[0].action, {type: "investigate", question: "Why can't John edit Account?"});
    assert.equal(question[0].group, RESULT_GROUPS.EXPLORE);
    assert.deepEqual(localResults("explorer", {host}).filter(item => item.group === RESULT_GROUPS.EXPLORE).map(item => item.label),
      ["Impact Explorer", "Org Explorer 360"]);
    assert.deepEqual(localResults("blast radius", {host}).length, 0, "a phrase is not a keyword");
    assert.deepEqual(localResults("impact", {host})[0].action, {type: "impact"});
    assert.equal(localResults("investigat", {host})[0].label, "Investigation Center");
    assert.equal(localResults("flow", {host}).some(item => item.group === RESULT_GROUPS.EXPLORE), false);
    assert.equal(localResults("export", {host}).find(item => item.group === RESULT_GROUPS.TOOLS).group, "Tools");
  });

  test("the tools are found in Search, with the popup's link for the open page and their key", () => {
    const toolLinks = {"data-export": {href: "data-export.html?host=h&query=SELECT+Id+FROM+Account", shortcut: "E"}};
    const exportTool = localResults("data export", {host, toolLinks}).find(item => item.group === RESULT_GROUPS.TOOLS);
    assert.equal(exportTool.href, "data-export.html?host=h&query=SELECT+Id+FROM+Account");
    assert.match(exportTool.detail, /key E$/);
    assert.equal(localResults("data import", {host}).find(item => item.group === RESULT_GROUPS.TOOLS).href, `data-import.html?host=${host}`);
    // Generate Access Token only where the popup offers it (a Consumer Key is set), as an action.
    assert.equal(localResults("token", {host}).some(item => item.label === "Generate Access Token"), false);
    const token = localResults("token", {host, toolLinks: {"generate-token": {href: "#", shortcut: null}}}).find(item => item.label === "Generate Access Token");
    assert.deepEqual(token.action, {type: "generate-token"});
    assert.equal(token.href, undefined);
  });

  test("recent search matches what was opened or analyzed", () => {
    const recent = [{key: "object:Account", label: "Account", group: "Objects"}, {key: "explore:Flow:300", label: "Region Sync", detail: "Flow"}];
    assert.deepEqual(recentResults("regi", recent).map(item => [item.label, item.group, item.key]), [["Region Sync", "Recent", "recent:explore:Flow:300"]]);
    assert.deepEqual(recentResults("a", recent), [], "one letter is not a search");
  });
});

describe("Investigation Center: understanding the question", () => {
  const field = {kind: PAGE_KINDS.FIELD, objectRef: "Account", fieldRef: "Region__c"};

  test("each example question goes to the feature that answers it", () => {
    const why = classifyInvestigation("Why can't John edit Account?");
    assert.equal(why.kind, INVESTIGATION_KINDS.ACCESS_WHY);
    assert.deepEqual([why.user, why.permission, why.target.q], [{name: "John"}, "edit", "Account"]);
    assert.equal(classifyInvestigation("Why can I see Case?").user.self, true);
    assert.equal(classifyInvestigation("Who can edit Account?").kind, INVESTIGATION_KINDS.ACCESS_WHO);
    assert.equal(classifyInvestigation("Who has access to Opportunity?").permission, "read");
    assert.equal(classifyInvestigation("Where is AnnualRevenue used?").kind, INVESTIGATION_KINDS.USED_BY);
    assert.equal(classifyInvestigation("What depends on Account?").kind, INVESTIGATION_KINDS.USED_BY);
    assert.equal(classifyInvestigation("What does My_Flow depend on?").kind, INVESTIGATION_KINDS.DEPENDS_ON);
    assert.deepEqual(classifyInvestigation("Why is My_Flow failing?").target, {type: "Flow", q: "My_Flow", fromPage: false});
    assert.deepEqual(classifyInvestigation("Is Account.Region__c potentially unused?").target, {type: "CustomField", q: "Account.Region__c", fromPage: false});
    assert.equal(classifyInvestigation("Summarize my org").kind, INVESTIGATION_KINDS.AGENT);
  });

  test("'this field' and 'this object' mean the open page", () => {
    assert.deepEqual(classifyInvestigation("Is this field potentially unused?", field).target, {type: "CustomField", q: "Account.Region__c", fromPage: true});
    assert.deepEqual(classifyInvestigation("What depends on this object?", record).target, {type: "CustomObject", q: "Account", fromPage: true});
  });

  test("what is kept: identity, result and source names; never user lists or links to records", () => {
    const stored = storableInvestigation({id: "inv-1",
      question: "Who can edit Account?",
      kind: INVESTIGATION_KINDS.ACCESS_WHO,
      startedAt: 1,
      finishedAt: 2,
      status: "complete",
      component: {type: "CustomObject", id: null, apiName: "Account", label: "Account", parent: "x"},
      result: {headline: "3 active users can edit Account", summary: "Including Ada, Bob", sample: ["Ada", "Bob"]},
      evidence: Array.from({length: 12}, (unused, index) => ({source: `S${index}`, detail: "d"})),
      related: [{label: "Account", component: {type: "CustomObject", apiName: "Account"}}, {label: "Permission Analysis", href: {page: "x"}}],
      steps: [{id: "question"}]}, {saved: true});
    assert.equal(stored.saved, true);
    assert.equal(stored.at, 2);
    assert.equal(stored.result.sample, undefined);
    assert.equal(stored.evidence.length, 8);
    assert.deepEqual(stored.related, [{label: "Account", component: {type: "CustomObject", apiName: "Account"}}]);
    assert.equal(stored.steps, undefined);
    assert.equal(stored.component.parent, undefined);
    const list = rememberInvestigation([{id: "a"}, {id: "inv-1"}, {id: "b"}], stored, 2);
    assert.deepEqual(list.map(item => item.id), ["inv-1", "a"]);
  });
});

function fieldItem(apiName = "Account.Region__c", id = "00N000000000001AAA") {
  return {component: createComponent({id, type: "CustomField", apiName, label: apiName.split(".")[1]}), parentObject: "Account", status: "Unavailable"};
}

function profileWith(usedBy, {available = true, count = usedBy.length} = {}) {
  return {usedBy: {state: available ? "available" : "unavailable", items: usedBy, error: null},
    dependencies: {state: available ? "available" : "unavailable", items: []},
    sourceStates: available ? {usedBy: {state: "available", count}, dependsOn: {state: "available", count: 0}}
    : {usedBy: {state: "unavailable", reason: "No Salesforce durable ID was exposed."}, dependsOn: {state: "unavailable", reason: "No Salesforce durable ID was exposed."}},
    impact: {level: "Medium", reason: "2 verified component references were detected.", limitation: "Dynamic references are not indexed."},
    risks: []};
}

const referencing = [
  {sourceComponent: createComponent({id: "300000000000001AAA", type: "Flow", apiName: "Region_Sync", label: "Region Sync"})},
  {sourceComponent: createComponent({id: "01p000000000001AAA", type: "ApexClass", apiName: "RegionService"})}
];

describe("Investigation Center: running on existing features", () => {
  const capabilities = {describeGlobal: async () => ({sobjects: [{name: "Account", label: "Account"}]}),
    describeObject: async () => ({fields: [{name: "Region__c"}]})};

  test("'where is it used' answers from the dependency profile, step by step, with evidence", async () => {
    const item = fieldItem();
    const steps = [];
    const service = new InvestigationService({capabilities,
      userAccess: {},
      explorer: {resolve: async ({type, q}) => (type === "CustomField" && q === "Account.Region__c" ? item : null),
        profile: async () => profileWith(referencing)},
      now: () => 1000});
    const result = await service.run("Where is Account.Region__c used?", {onStep: live => steps.push(live.steps.map(step => step.state).join(","))});
    assert.equal(result.status, "complete");
    assert.equal(result.result.headline, "2 components reference Account.Region__c");
    assert.match(result.result.summary, /1 apex class, 1 flow/i);
    assert.deepEqual(result.evidence[0], {source: "MetadataComponentDependency (Tooling API)", detail: "2 incoming references for Account.Region__c"});
    assert.deepEqual(result.component, {type: "CustomField", id: "00N000000000001AAA", apiName: "Account.Region__c", label: "Region__c", parent: "Account"});
    assert.ok(result.related.some(related => related.component?.apiName === "Region_Sync"));
    assert.ok(steps.some(states => states === "done,running,pending,pending"));
    assert.equal(steps[steps.length - 1], "done,done,done,done");
  });

  test("a standard field the index does not cover is 'not determined', never 'unused'", async () => {
    const item = fieldItem("Account.AnnualRevenue", "Account.AnnualRevenue");
    const service = new InvestigationService({capabilities: {...capabilities, describeGlobal: async () => ({sobjects: []})},
      userAccess: {},
      explorer: {search: async () => ({groups: [{results: [item]}]}), profile: async () => profileWith([], {available: false})}});
    const result = await service.run("Where is AnnualRevenue used?");
    assert.equal(result.status, "partial");
    assert.equal(result.result.headline, "Not determined for Account.AnnualRevenue");
    assert.match(result.result.summary, /not in the index/);
  });

  test("'why can't' explains with User Access 360 and names the other users it matched", async () => {
    const state = (granted, value) => ({state: value, granted, sources: granted ? [{kind: "Profile", label: "Standard User"}] : [], notes: null});
    const userAccess = {
      searchUsers: async () => ({users: [{id: "005000000000001AAA", name: "John Smith", active: true}, {id: "005000000000002AAA", name: "John Doe", active: true}]}),
      loadCore: async () => ({identity: {name: "John Smith"},
        sources: [{id: "0PS1", kind: "Profile", label: "Standard User"}],
        coverage: COVERAGE.COMPLETE,
        systemPermissions: {},
        systemDefinitions: {},
        retrievedAt: 1}),
      loadObjectAccess: async (core, {objectApiName}) => ({coverage: COVERAGE.COMPLETE,
        rows: [{apiName: objectApiName,
          permissions: {read: state(true, "Granted"),
            create: state(false, "Not Granted"),
            edit: state(false, "Not Granted"),
            delete: state(false, "Not Granted"),
            viewAll: state(false, "Not Granted"),
            modifyAll: state(false, "Not Granted")}}]})
    };
    const result = await new InvestigationService({capabilities, userAccess, explorer: {}}).run("Why can't John edit Account?");
    assert.equal(result.result.headline, "John Smith cannot edit Account");
    assert.equal(result.result.verdict, "denied");
    assert.match(result.result.summary, /No effective Account\.Edit permission detected for John Smith/);
    assert.ok(result.limitations.some(note => /Also matched: John Doe/.test(note)));
    assert.ok(result.limitations.some(note => /Record-level sharing/.test(note)));
  });

  test("a question no feature answers goes to the Agent; a missing user fails honestly", async () => {
    const service = new InvestigationService({capabilities, userAccess: {searchUsers: async () => ({users: []})}, explorer: {}});
    const agent = await service.run("Summarize my org");
    assert.equal(agent.status, "agent");
    assert.deepEqual(agent.related, [{label: "Ask the Agent", agent: true}]);
    const missing = await service.run("Why can't Zed edit Account?");
    assert.equal(missing.status, "failed");
    assert.match(missing.result.summary, /No user matching "Zed"/);
  });

  test("without the Agent (store build), an unanswerable question says what Investigations can answer", async () => {
    const service = new InvestigationService({capabilities, userAccess: {searchUsers: async () => ({users: []})}, explorer: {}, agent: false});
    const result = await service.run("Summarize my org");
    assert.equal(result.status, "unanswered");
    assert.equal(result.result.headline, "Orglyst can't answer this kind of question yet");
    assert.match(result.result.summary, /why a user can or can't access something/);
    assert.deepEqual(result.related, []);
  });
});

describe("Org Explorer 360", () => {
  test("tabs per type, references grouped, and dependency numbers with their source", () => {
    assert.deepEqual(explorerTabs("CustomObject"), ["Overview", "Fields", "Used By", "Dependencies", "Access", "Automation", "Impact", "Changes"]);
    assert.equal(explorerTabs("CustomField").includes("Fields"), false);
    const groups = referenceGroups(referencing, "usedBy");
    assert.deepEqual(groups.map(group => [group.label, group.count]), [["Apex Class", 1], ["Flow", 1]]);
    const metrics = dependencyMetrics(profileWith(referencing, {count: 2}));
    assert.deepEqual(metrics.map(metric => [metric.key, metric.value]), [["usedBy", 2], ["flows", 1], ["apex", 1], ["validationRules", 0], ["layouts", 0], ["dependsOn", 0]]);
    assert.ok(metrics.every(metric => metric.source === "MetadataComponentDependency"));
    const unavailable = dependencyMetrics(profileWith([], {available: false}));
    assert.deepEqual(unavailable.map(metric => [metric.value, metric.state]), [[null, "unavailable"], [null, "unavailable"]]);
    assert.equal(unavailable[0].reason, "No Salesforce durable ID was exposed.");
  });

  test("links into the existing features, and the Agent question carries only shown evidence", () => {
    const links = featureLinks(fieldItem(), host);
    assert.deepEqual(links.map(link => link.id), ["metadata-360", "permission-analysis", "dependencies-explorer"]);
    assert.deepEqual(params(links[0].href), {host, type: "CustomField", q: "Account.Region__c"});
    assert.deepEqual(params(links[2].href), {host, metadataType: "CustomField", metadataItemId: "00N000000000001AAA"});
    assert.equal(dependencyExplorerHref({type: "CustomObject", id: "Account"}, host), null);
    const question = explainQuestion(fieldItem(), [{label: "Used by", value: 2, source: "MetadataComponentDependency", state: "available"},
      {label: "Flows", value: null, state: "unavailable"}]);
    assert.match(question, /field Account\.Region__c/);
    assert.match(question, /Used by: 2 \(MetadataComponentDependency\)/);
    assert.doesNotMatch(question, /Flows/);
  });

  test("an object's numbers come from describe, automation and a COUNT, each named; a failure is Unavailable", async () => {
    const queries = [];
    const capabilities = {
      describeObject: async () => ({label: "Account",
        custom: false,
        keyPrefix: "001",
        fields: [{name: "Name", type: "string"}, {name: "ParentId", type: "reference"}, {name: "Region__c", type: "picklist", custom: true}],
        childRelationships: [{relationshipName: "Contacts"}, {relationshipName: null}]}),
      query: async soql => {
        queries.push(soql);
        if (/ObjectPermissions/.test(soql)) return {totalSize: 9};
        throw new Error("no");
      }
    };
    const pageService = {automation: async () => ({flows: [{id: "300", active: true}, {id: "301", active: false}],
      triggers: null,
      triggersError: new Error("ApexTrigger is not visible to you")})};
    const explorer = new OrgExplorerService({capabilities, metadata360: {}, userAccess: {}, pageService, host});
    const overview = await explorer.overview({component: createComponent({type: "CustomObject", id: "Account", apiName: "Account"})});
    const metric = key => overview.metrics.find(item => item.key === key);
    assert.deepEqual([metric("fields").value, metric("fields").detail, metric("fields").source], [3, "1 custom", "Object describe"]);
    assert.deepEqual([metric("relationships").value, metric("relationships").detail], [2, "1 lookups · 1 child"]);
    assert.deepEqual([metric("flows").value, metric("flows").detail], [2, "1 active · record-triggered"]);
    assert.deepEqual([metric("triggers").value, metric("triggers").state, metric("triggers").reason], [null, "unavailable", "ApexTrigger is not visible to you"]);
    assert.equal(metric("grants").value, 9);
    assert.match(queries[0], /SobjectType = 'Account' AND PermissionsRead = true/);
    assert.deepEqual(relationshipCounts({fields: [], childRelationships: []}), {lookups: 0, children: 0, total: 0});
  });

  test("access reuses User Access 360's reverse lookups (read first, then edit)", async () => {
    const calls = [];
    const userAccess = {findUsersWithObjectAccess: async (object, permission) => {
      calls.push(`${object}:${permission}`);
      return {users: permission === "read" ? [{user: {label: "Ada"}}, {user: {label: "Bob"}}] : [{user: {label: "Ada"}}], unknown: 0, report: {limitations: []}};
    }};
    const explorer = new OrgExplorerService({capabilities: {}, metadata360: {}, userAccess, host});
    const access = await explorer.access({component: createComponent({type: "CustomObject", apiName: "Account"})}, null);
    assert.deepEqual(calls, ["Account:read", "Account:edit"]);
    assert.deepEqual([access.read.count, access.edit.count, access.read.sample], [2, 1, ["Ada", "Bob"]]);
  });
});

describe("Shared fixes behind Org Explorer", () => {
  test("a custom field on a standard object is Object.Field, with its own 00N Id for the dependency index", () => {
    const item = normalizeMetadata360SearchRecord({DurableId: "Account.00N000000000001",
      QualifiedApiName: "Region__c",
      Label: "Region",
      EntityDefinition: {QualifiedApiName: "Account"}}, "CustomField", {retrievedAt: 1});
    assert.equal(item.component.apiName, "Account.Region__c");
    assert.equal(item.component.id, "00N000000000001");
    assert.equal(item.parentObject, "Account");
    const onCustomObject = normalizeMetadata360SearchRecord({DurableId: "01I000000000001.00N000000000002",
      QualifiedApiName: "Score__c",
      EntityDefinition: {QualifiedApiName: "Project__c"}}, "CustomField", {retrievedAt: 1});
    assert.deepEqual([onCustomObject.component.apiName, onCustomObject.component.id], ["Project__c.Score__c", "00N000000000002"]);
    assert.equal(findMetadata360Match([item, onCustomObject], "account.region__c"), item);
    assert.equal(findMetadata360Match([item, onCustomObject], "Nope"), null);
  });

  test("dependency rows match a component whether Salesforce returns a 15- or 18-character Id", () => {
    const candidate = {component: createComponent({id: "00N000000000001", type: "CustomField", apiName: "Account.Region__c"})};
    const native = buildNativeEvidence(candidate, [{MetadataComponentId: "300000000000001AAA",
      MetadataComponentType: "Flow",
      MetadataComponentName: "Region_Sync",
      RefMetadataComponentId: "00N000000000001AAA",
      RefMetadataComponentType: "CustomField",
      RefMetadataComponentName: "Region"}], true, 1);
    assert.equal(native.incoming.length, 1);
    assert.equal(native.incoming[0].sourceComponent.apiName, "Region_Sync");
  });

  test("field search by Object.Field asks for the object's fields by name (custom fields' DurableIds hold Ids)", async () => {
    const queries = [];
    const sfConn = {apiVersion: "66.0",
      instanceHostname: "acme.my.salesforce.com",
      async getSession() { return "ok"; },
      async rest(url) {
        const soql = new URL(url, "https://x.test").searchParams.get("q") || "";
        queries.push(soql);
        return /EntityDefinition.QualifiedApiName = 'Account'/.test(soql)
          ? {records: [{DurableId: "Account.00N000000000001", QualifiedApiName: "Region__c", Label: "Region", EntityDefinition: {QualifiedApiName: "Account"}}], done: true}
          : {records: [], done: true};
      }};
    const layer = new SalesforceCapabilityLayer({sfConn});
    const result = await layer.searchPermissionFields("Account.Region__c");
    assert.ok(queries.some(soql => /WHERE EntityDefinition.QualifiedApiName = 'Account' AND QualifiedApiName LIKE 'Region\\_\\_c%'/.test(soql)));
    assert.equal(result.records[0].QualifiedApiName, "Region__c");
  });
});
