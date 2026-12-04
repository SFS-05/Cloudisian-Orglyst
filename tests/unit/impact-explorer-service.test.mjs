import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  ImpactExplorerService, IMPACT_TYPES, guessSubject, findMentions, dependencyItem, reachGroups, reachItems, textOnlyMentions,
  impactRisk, impactChecklist, blindSpots, impactText, objectParts, recommendations, flowApiName, flowKind, flowStart, ERROR_CATEGORIES, SalesforceError
} from "../../addon/shared/index.js";

const host = "acme.my.salesforce.com";
const params = href => Object.fromEntries(new URL(href, "chrome-extension://x/").searchParams);
const FIELD_ID = "00N000000000001";
const ids = {flow: "301000000000001AAA",
  service: "01p000000000001AAA",
  sync: "01p000000000003AAA",
  other: "01p000000000004AAA",
  rule: "03d000000000001AAA",
  layout: "00h000000000001AAA",
  formula: "00N000000000002AAA"};

/**
 * Flows as FlowDefinitionView returns them: one built in the org (a 300 Id as its DurableId), and one
 * Salesforce provides in a managed package, whose DurableId is its namespaced name, not an Id.
 */
const FLOWS = [{DurableId: "300000000000001AAA",
  ApiName: "Account_Before_Save",
  Label: "Account Before Save",
  ProcessType: "AutoLaunchedFlow",
  TriggerType: "RecordBeforeSave",
  RecordTriggerType: "CreateAndUpdate",
  TriggerObjectOrEventLabel: "Account",
  NamespacePrefix: null,
  IsActive: true,
  ActiveVersionId: ids.flow,
  LatestVersionId: "301000000000002AAA",
  VersionNumber: 2},
{DurableId: "standard_approvals__EvaluateApproval",
  ApiName: "EvaluateApproval",
  Label: "Approvals Workflow: Evaluate Approval Requests",
  Description: "Evaluates approval requests.",
  ProcessType: "Flow",
  TriggerType: null,
  NamespacePrefix: "standard_approvals",
  ManageableState: "installed",
  IsTemplate: true,
  IsActive: true,
  ActiveVersionId: "301000000000009AAA",
  LatestVersionId: "301000000000009AAA",
  VersionNumber: 1,
  LastModifiedDate: "2026-10-01T18:54:00.000+0000",
  LastModifiedBy: "Jyoti Bhalse"}];

/** A dependency row as Salesforce's MetadataComponentDependency returns it. */
const row = (id, name, type) => ({MetadataComponentId: id,
  MetadataComponentName: name,
  MetadataComponentType: type,
  MetadataComponentNamespace: null,
  RefMetadataComponentId: FIELD_ID,
  RefMetadataComponentName: "Region",
  RefMetadataComponentType: "CustomField",
  RefMetadataComponentNamespace: null});

/**
 * Capabilities answering in Salesforce's shapes for Account.Region__c: a custom picklist used by a
 * flow, a validation rule, a formula field, a layout and AccountService; RegionSync names it only in
 * its code; LegacyStuff has a longer name that merely starts with it.
 */
function fakeCapabilities({fail = {}, dependencies = null, editors = 128} = {}) {
  const calls = [];
  const guard = (key, value) => {
    calls.push(key);
    if (fail[key]) throw fail[key];
    return value;
  };
  return {
    calls,
    apiVersion: "66.0",
    describeGlobal: async () => guard("global", {sobjects: [{name: "Account", label: "Account", queryable: true},
      {name: "Project__c", label: "Project", queryable: true, custom: true}]}),
    describeObject: async name => guard(`describe:${name}`, {name: "Account",
      label: "Account",
      custom: false,
      keyPrefix: "001",
      fields: [
        {name: "Name",
          label: "Account Name",
          type: "string",
          custom: false,
          nillable: false,
          createable: true,
          defaultedOnCreate: false,
          aggregatable: true,
          groupable: true,
          permissionable: false},
        {name: "Industry",
          label: "Industry",
          type: "picklist",
          custom: false,
          nillable: true,
          aggregatable: true,
          groupable: true,
          permissionable: true,
          picklistValues: [{value: "Banking", active: true}]},
        {name: "Region__c",
          label: "Region",
          type: "picklist",
          custom: true,
          nillable: true,
          createable: true,
          aggregatable: true,
          groupable: true,
          permissionable: true,
          picklistValues: [{value: "EMEA", active: true}, {value: "APAC", active: true}, {value: "Old", active: false}]}]}),
    getFieldDefinition: async (object, field) => guard("definition", {records: [{DurableId: `${object}.${FIELD_ID}`, QualifiedApiName: field, Label: "Region"}]}),
    getDependenciesFor: async (list, {direction}) => guard(`dependencies:${direction}`, {done: true,
      records: dependencies ?? [row(ids.flow, "Account_Before_Save", "Flow"), row(ids.service, "AccountService", "ApexClass"),
        row(ids.rule, "Region_Required", "ValidationRule"), row(ids.layout, "Account Layout", "Layout"), row(ids.formula, "Region_Label", "CustomField"),
        // The same component twice (two references) is one component.
        row(ids.service, "AccountService", "ApexClass")]}),
    searchCode: async (term, options) => guard("code", {failures: [],
      term,
      options,
      records: [{attributes: {type: "ApexClass"}, Id: ids.service, Name: "AccountService"}, {attributes: {type: "ApexClass"}, Id: ids.sync, Name: "RegionSync"},
        {attributes: {type: "ApexClass"}, Id: ids.other, Name: "LegacyStuff"}]}),
    getApexSources: async (type, list) => guard("sources", {records: [
      {Id: ids.service, Name: "AccountService", NamespacePrefix: null, Body: "public class AccountService {\n  void go(Account a) {\n    a.Region__c = 'EMEA';\n  }\n}"},
      {Id: ids.sync, Name: "RegionSync", NamespacePrefix: null, Body: "public class RegionSync {\n  String f = 'Region__c';\n  Object v = rec.get(f);\n}"},
      {Id: ids.other, Name: "LegacyStuff", NamespacePrefix: null, Body: "public class LegacyStuff { String x = 'Region__cOld'; }"}
    ].filter(record => list.includes(record.Id))}),
    getFieldGrants: async () => guard("grants", {records: [
      {ParentId: "0PS000000000001AAA",
        Parent: {Label: "System Administrator", IsOwnedByProfile: true, Profile: {Name: "System Administrator"}},
        PermissionsRead: true,
        PermissionsEdit: true},
      {ParentId: "0PS000000000002AAA", Parent: {Label: "Sales Ops", Name: "Sales_Ops", IsOwnedByProfile: false}, PermissionsRead: true, PermissionsEdit: true},
      {ParentId: "0PS000000000003AAA", Parent: {Label: "Viewers", Name: "Viewers", IsOwnedByProfile: false}, PermissionsRead: true, PermissionsEdit: false}]}),
    countFieldEditors: async () => guard("editors", editors),
    countFieldValues: async () => guard("fill", {total: 54000, filled: 44280}),
    topFieldValues: async () => guard("values", [{value: "EMEA", count: 30000}, {value: "Old", count: 1200}, {value: "APAC", count: 13080}]),
    searchMetadataComponents: async (type, term) => guard(`meta:${type}`, {records: {
      // ApiName or Label LIKE the term: the namespaced name matches neither, as in Salesforce.
      Flow: FLOWS.filter(flow => [flow.ApiName, flow.Label].some(value => value.toLowerCase().includes(String(term).toLowerCase())))
        .map(flow => ({...flow, Description: undefined, LastModifiedBy: undefined})),
      ApexClass: [{Id: ids.service, Name: "AccountService", NamespacePrefix: null, Status: "Active"}],
      ApexTrigger: [],
      ValidationRule: []
    }[type] || [],
    term}),
    // FlowDefinitionView by exact identity: DurableId, API name (with or without the namespace) or label.
    findFlowDefinition: async term => guard("flow-exact", {records: FLOWS.filter(flow => [flow.DurableId, flow.ApiName, flow.Label,
      flow.NamespacePrefix ? `${flow.NamespacePrefix}__${flow.ApiName}` : null].includes(term))}),
    searchCustomFields: async () => guard("custom-fields", {records: [{Id: `${FIELD_ID}AAA`,
      DeveloperName: "Region",
      QualifiedApiName: "Region__c",
      EntityDefinition: {QualifiedApiName: "Account"}}]}),
    // The dependency index names a custom field bare; Tooling CustomField gives its object.
    getCustomFieldNames: async list => guard("field-names", {records: [{Id: ids.formula, QualifiedApiName: "Region_Label__c", EntityDefinition: {QualifiedApiName: "Account"}}]
      .filter(record => list.includes(record.Id))}),
    getApexTestCoverage: async () => guard("coverage", {covered: 60, uncovered: 40, tests: [{id: "01p000000000009AAA", name: "AccountServiceTest", methods: ["a", "b"]}]}),
    getApexTriggerDetail: async () => guard("trigger", {records: []}),
    getValidationRuleDetail: async () => guard("rule", {records: []})
  };
}

const field = {type: IMPACT_TYPES.FIELD, q: "Account.Region__c"};

async function analyzeField(options = {}) {
  const service = new ImpactExplorerService({capabilities: fakeCapabilities(options), host, now: () => Date.parse("2026-10-23T10:00:00Z")});
  const subject = await service.resolve(field);
  const streamed = [];
  const report = await service.analyze(subject, {onPart: name => streamed.push(name)});
  return {service, subject, report, streamed};
}

describe("Impact Explorer: reading the evidence", () => {
  test("Object.Field and Ids say what they are; anything else is searched by name", () => {
    assert.deepEqual(guessSubject("Account.Region__c"), {type: "CustomField", q: "Account.Region__c"});
    assert.deepEqual(guessSubject("01p000000000001AAA"), {type: "ApexClass", q: "01p000000000001AAA"});
    assert.deepEqual(guessSubject("300000000000001"), {type: "Flow", q: "300000000000001"});
    assert.equal(guessSubject("AccountService"), null);
    assert.equal(guessSubject("001000000000001AAA"), null, "a record Id is not something a change is made to");
  });

  test("code mentions are whole words, with their line numbers; a longer name that starts the same is not one", () => {
    const body = "class A {\n  a.Region__c = 1;\n  b.region__c = 2;\n  c.Region__cOld = 3;\n  d.Region__c = 4;\n}";
    assert.deepEqual(findMentions(body, "Region__c"), [{line: 2, text: "a.Region__c = 1;"}, {line: 3, text: "b.region__c = 2;"}]);
    assert.deepEqual(findMentions("String s = 'Region__cOld';", "Region__c"), []);
    assert.deepEqual(findMentions("(hidden)", "Region__c"), []);
  });

  test("a dependency row is a component with its kind and where it opens; Impact Explorer can open the next one", () => {
    const flow = dependencyItem(row(ids.flow, "Account_Before_Save", "Flow"), "usedBy", host);
    assert.equal(flow.kind, "flows");
    assert.deepEqual(params(flow.href), {host, flowId: ids.flow});
    assert.deepEqual(flow.impact, {type: "Flow", q: "Account_Before_Save"});
    const apex = dependencyItem(row(ids.service, "AccountService", "ApexClass"), "usedBy", host);
    assert.deepEqual(params(apex.href), {host, type: "ApexClass", q: ids.service});
    assert.deepEqual(apex.impact, {type: "ApexClass", q: ids.service});
    const lwc = dependencyItem(row("0Rb000000000001AAA", "regionPicker", "LightningComponentBundle"), "usedBy", host);
    assert.equal(lwc.kind, "ui");
    assert.equal(lwc.impact, undefined, "Impact Explorer does not analyze Lightning components");
    assert.deepEqual(reachGroups([apex, lwc, flow]).map(group => group.key), ["flows", "code", "ui"], "drawn in a fixed order");
  });
});

describe("Impact Explorer: a field", () => {
  test("resolves with its facts and the custom field's own Id, the one the dependency index knows", async () => {
    const {subject} = await analyzeField();
    assert.equal(subject.apiName, "Account.Region__c");
    assert.equal(subject.id, FIELD_ID);
    assert.equal(subject.parentLabel, "Account");
    assert.deepEqual(subject.field.picklist, ["EMEA", "APAC"], "inactive picklist values are not listed as active");
    assert.ok(subject.facts.some(fact => fact.label === "Picklist values" && fact.value === "2 active"));
  });

  test("what it affects, what it needs, what names it only in code, who can edit it and how full it is, each streamed as it arrives", async () => {
    const {report, streamed} = await analyzeField();
    assert.deepEqual([...streamed].sort(), ["access", "code", "data", "dependsOn", "usedBy"]);
    const {usedBy, dependsOn, code, access, data} = report.parts;
    assert.equal(usedBy.total, 5, "one component, however many references");
    assert.deepEqual(reachGroups(usedBy.items).map(group => `${group.key} ${group.count}`), ["flows 1", "rules 1", "fields 1", "code 1", "ui 1"]);
    // The index names the formula field bare ("Region_Label"); Tooling gives its object.
    assert.equal(usedBy.items.find(item => item.type === "CustomField").name, "Account.Region_Label__c");
    assert.equal(dependsOn.state, "available", "a custom field's formula can refer to other fields");
    assert.equal(dependsOn.total, 0, "the field itself is not something it needs");
    assert.deepEqual(code.items.map(item => item.name), ["AccountService", "RegionSync"], "LegacyStuff only has a longer name");
    assert.deepEqual(textOnlyMentions(report.parts).map(item => item.name), ["RegionSync"], "AccountService is already in the index");
    const reach = reachItems(report);
    assert.deepEqual(reach.find(item => item.name === "AccountService").lines, [{line: 3, text: "a.Region__c = 'EMEA';"}]);
    assert.equal(reach.find(item => item.name === "RegionSync").kind, "text");
    assert.equal(access.users, 128);
    assert.equal(access.profiles, 1);
    assert.equal(access.permissionSets, 1);
    assert.equal(access.readers, 3);
    assert.deepEqual(access.sources.map(source => `${source.kind}: ${source.label}${source.edit ? " (edit)" : ""}`),
      ["Permission set: Sales Ops (edit)", "Profile: System Administrator (edit)", "Permission set: Viewers"]);
    assert.equal(data.percent, 82);
    assert.deepEqual(data.inactive, ["Old"], "a value in the data that is not an active picklist value");
  });

  test("the risk names every reason, the summary says it in one sentence, and nothing unmeasured is called safe", async () => {
    const {report} = await analyzeField();
    assert.equal(report.risk.level, "Critical");
    assert.equal(report.risk.incomplete, false);
    assert.deepEqual(report.risk.reasons.map(item => item.text), [
      "5 components use it",
      "128 active users can edit it",
      "2 flows and rules use it: a change can make them fail when records are saved",
      "1 Apex class or Visualforce page uses it: deployments and tests can fail",
      "1 more class or trigger names it in code that Salesforce does not track: a change can break it without warning",
      "44,280 records hold a value: a type or value change must handle them",
      "1 value in your data is not active in the picklist"]);
    assert.equal(report.summary,
      "Critical change risk: 5 components use it, 1 more names it in code, 128 active users can edit it and 82% of 54,000 records hold a value.");
  });

  test("the checklist and blind spots come from the same evidence; the summary copies as text", async () => {
    const {report} = await analyzeField();
    const steps = impactChecklist(report);
    assert.match(steps[0], /^Open the 1 flow that uses it/);
    assert.ok(steps.includes("Tell the 128 active users who can edit it before the change goes live."));
    assert.ok(steps.some(step => step.startsWith("Read the 1 class that names it only in code (RegionSync): Salesforce does not track it")));
    assert.ok(steps.some(step => step.startsWith("Map the 1 value in your data")));
    assert.ok(steps.some(step => step.startsWith("Check reports, list views and integrations by hand")));
    assert.match(steps.at(-1), /sandbox first/);
    assert.deepEqual(blindSpots(report).map(spot => `${spot.key} ${spot.state}`),
      ["index covered", "dynamic partial", "reports missing", "external missing", "sharing partial"]);
    const text = impactText(report);
    assert.match(text, /^Impact of changing Account\.Region__c \(Field on Account\)\nChange risk: Critical/);
    assert.match(text, /\nWhat it affects \(5\): Automation \(flows\) 1 · Validation and workflow rules 1 · Fields 1 · Apex and Visualforce 1 · UI \(layouts, pages and components\) 1\n/);
    assert.match(text, /\n {2}- Field: Account\.Region_Label__c\n/);
    assert.match(text, /Named only in code \(1\): RegionSync/);
    assert.match(text, /\nWhat it needs \(0\): nothing that Salesforce tracks\n/);
    assert.match(text, /Access: 128 active users can edit it/);
    assert.match(text, /Not covered by this analysis:\n {2}- Names built while code runs: 3 classes and triggers were read for the name/);
    assert.match(text, /\n {2}- Reports, list views and dashboards: /);
  });

  test("a part Salesforce does not answer is unknown, never zero, and the level becomes a floor", async () => {
    const denied = new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No Tooling access");
    const {report} = await analyzeField({fail: {"dependencies:usedBy": denied, editors: denied, grants: denied}});
    assert.equal(report.parts.usedBy.state, "unavailable");
    assert.equal(report.parts.usedBy.error.message, "No Tooling access");
    assert.equal(report.parts.access.state, "unavailable");
    assert.ok(report.risk.incomplete);
    assert.deepEqual(report.risk.unknown, ["what uses it", "who can edit it"]);
    assert.match(report.summary, /change risk on what could be measured: /);
    assert.deepEqual(blindSpots(report)[0], {key: "index", state: "missing", title: "References Salesforce tracks", text: "No Tooling access"});
  });

  test("a standard field is not in the dependency index: that is said, and its name is too common to search as code", async () => {
    const service = new ImpactExplorerService({capabilities: fakeCapabilities(), host});
    const industry = await service.analyze(await service.resolve({type: "CustomField", q: "Account.Industry"}));
    assert.equal(industry.subject.id, null);
    assert.equal(industry.parts.usedBy.state, "unsupported");
    assert.equal(industry.parts.dependsOn, undefined, "no Id: nothing to look its references up by");
    assert.ok(industry.risk.unknown.includes("what uses it (Salesforce does not track references to standard fields)"));
    assert.match(industry.parts.code.note, /may mean another object's field/);
    const name = await service.analyze(await service.resolve({type: "CustomField", q: "Account.Name"}));
    assert.equal(name.parts.code.state, "unsupported");
    assert.match(name.parts.access.note, /does not control this field's access separately/);
    assert.equal(name.subject.field.required, true);
  });

  test("a field nobody can see is not found, and the message says why it might be", async () => {
    const service = new ImpactExplorerService({capabilities: fakeCapabilities(), host});
    await assert.rejects(service.resolve({type: "CustomField", q: "Account.Secret__c"}),
      error => error.category === ERROR_CATEGORIES.NOT_FOUND && /field-level security hides it/.test(error.message));
    await assert.rejects(service.resolve({type: "CustomField", q: "not a field"}), /Object\.Field/);
  });
});

describe("Impact Explorer: flows, Apex and objects", () => {
  test("a flow is looked up by every Id the index may know it by; its own versions are not something else using it", async () => {
    const capabilities = fakeCapabilities({dependencies: [
      {MetadataComponentId: ids.flow, MetadataComponentName: "Account_Before_Save", MetadataComponentType: "Flow", RefMetadataComponentId: "301000000000002AAA"},
      {MetadataComponentId: "0Rb000000000001AAA",
        MetadataComponentName: "regionPicker",
        MetadataComponentType: "LightningComponentBundle",
        RefMetadataComponentId: "300000000000001AAA"}]});
    const seen = [];
    const getDependenciesFor = capabilities.getDependenciesFor;
    capabilities.getDependenciesFor = async (list, options) => {
      seen.push(list);
      return getDependenciesFor(list, options);
    };
    const service = new ImpactExplorerService({capabilities, host});
    const subject = await service.resolve({type: "Flow", q: "Account_Before_Save"});
    assert.deepEqual(subject.ids, ["300000000000001AAA", ids.flow, "301000000000002AAA"]);
    const report = await service.analyze(subject);
    assert.deepEqual(seen[0], subject.ids);
    assert.deepEqual(report.parts.usedBy.items.map(item => item.name), ["regionPicker"]);
    assert.equal(report.parts.access.kind, "automatic", "a record-triggered flow runs for whoever saves the record");
    assert.equal(report.parts.access.note, "It starts by itself on Account: when a record is created or updated, before it is saved. "
      + "It runs for whoever changes the record, whatever their access.");
    assert.ok(report.risk.reasons.some(item => item.text === "It runs automatically on Account records"));
    assert.equal(subject.kindLabel, "Record-triggered flow");
    assert.deepEqual(subject.facts.find(fact => fact.label === "Starts"), {label: "Starts", value: "When a record is created or updated, before it is saved", wide: true});
  });

  test("a flow Salesforce provides, whose DurableId is its name: found again from its suggestion, with what it is and what cannot be read", async () => {
    const capabilities = fakeCapabilities({dependencies: [{MetadataComponentId: "301000000000009AAA",
      MetadataComponentName: "EvaluateApproval",
      MetadataComponentType: "Flow",
      MetadataComponentNamespace: "standard_approvals",
      RefMetadataComponentId: "01p000000000005AAA",
      RefMetadataComponentName: "ApprovalEvaluator",
      RefMetadataComponentType: "ApexClass",
      RefMetadataComponentNamespace: "standard_approvals"}]});
    const service = new ImpactExplorerService({capabilities, host});
    // The picker suggests it by its label and passes its DurableId on.
    const suggestion = (await service.suggest("Evaluate Approval")).find(item => item.type === "Flow");
    assert.deepEqual(suggestion, {type: "Flow",
      q: "standard_approvals__EvaluateApproval",
      label: "Approvals Workflow: Evaluate Approval Requests",
      detail: "Screen flow · standard_approvals__EvaluateApproval"});
    const subject = await service.resolve(suggestion);
    assert.equal(subject.id, null, "its DurableId is not an Id");
    assert.equal(subject.durableId, "standard_approvals__EvaluateApproval");
    assert.equal(subject.apiName, "standard_approvals__EvaluateApproval");
    assert.equal(subject.name, "EvaluateApproval", "Apex names it apart from its namespace");
    assert.equal(subject.key, "flow:standard_approvals__evaluateapproval", "a name is a key whole, not cut to 15 characters");
    assert.deepEqual(subject.ids, ["301000000000009AAA"], "its version Id is what the dependency index knows");
    assert.deepEqual(subject.facts.map(fact => `${fact.label}: ${fact.value}`), ["Starts: When a user runs it from a page, button or action", "Status: Active",
      "Version: 1", "Managed package: standard_approvals", "Template: Yes", `Last changed: ${new Date("2026-10-01T18:54:00.000+0000").toLocaleDateString()} by Jyoti Bhalse`]);
    assert.equal(subject.description, "Evaluates approval requests.");
    assert.equal(subject.flow.installed, true);
    // Its namespaced name and its label find it too.
    assert.equal((await service.resolve({type: "Flow", q: "standard_approvals__EvaluateApproval"})).durableId, "standard_approvals__EvaluateApproval");
    assert.equal((await service.resolve({type: "Flow", q: "Approvals Workflow: Evaluate Approval Requests"})).durableId, "standard_approvals__EvaluateApproval");

    const report = await service.analyze(subject);
    assert.deepEqual(report.parts.dependsOn.items.map(item => `${item.typeLabel}: ${item.name}`), ["Apex class: standard_approvals__ApprovalEvaluator"]);
    assert.equal(report.parts.access.state, "unsupported");
    assert.match(report.parts.access.reason, /no record Id, so which profiles and permission sets can run it cannot be read/);
    assert.ok(report.risk.unknown.includes("who can run it"), "what cannot be read is unknown, never safe");
    assert.ok(blindSpots(report).some(spot => spot.key === "package" && spot.state === "partial" && /standard_approvals package/.test(spot.text)));
  });

  test("a flow's kind, start and API name in Setup's words", () => {
    assert.equal(flowApiName({ApiName: "EvaluateApproval", NamespacePrefix: "standard_approvals"}), "standard_approvals__EvaluateApproval");
    assert.equal(flowApiName({ApiName: "ns__Already", NamespacePrefix: "ns"}), "ns__Already");
    assert.equal(flowKind({ProcessType: "AutoLaunchedFlow", TriggerType: "Scheduled"}), "Schedule-triggered flow");
    assert.equal(flowKind({ProcessType: "Workflow"}), "Process Builder process");
    assert.equal(flowKind({ProcessType: "UserProvisioningFlow"}), "User Provisioning Flow");
    assert.equal(flowStart({TriggerType: "RecordAfterSave", RecordTriggerType: "Update"}), "When a record is updated, after it is saved");
    assert.equal(flowStart({TriggerType: "RecordBeforeDelete"}), "Before a record is deleted");
    assert.equal(flowStart({ProcessType: "Workflow"}), null, "nothing said when the type does not say");
  });

  test("an Apex class: its tests and coverage, and a deployment below 75% is a reason", async () => {
    const service = new ImpactExplorerService({capabilities: fakeCapabilities(), host});
    const report = await service.analyze(await service.resolve({type: "ApexClass", q: "AccountService"}));
    assert.equal(report.parts.tests.percent, 60);
    assert.ok(report.risk.reasons.some(item => item.text === "Test coverage is 60%: a deployment needs 75%"));
    assert.equal(report.risk.reasons.some(item => /No test class/.test(item.text)), false, "a test class covers it");
    assert.equal(report.parts.code.items.some(item => item.name === "AccountService"), false, "a class never mentions itself as a reach");
    assert.ok(impactChecklist(report).some(step => step.startsWith("Run the 1 test class that covers it")));
  });

  test("an object reuses Object & impact's analysis, as the same parts as every other type", async () => {
    const analysis = {objectApiName: "Account",
      references: {value: {groups: [{type: "Flow", label: "Flows", count: 2, items: [{id: ids.flow, name: "Account_Before_Save"}]}], total: 2}},
      access: {editors: {value: 40}, readers: {value: 90}, grants: null, note: "note"},
      records: {value: 1234},
      automation: {flows: [], triggers: [], validationRules: [], approvals: [], active: 0},
      risk: {level: "Medium",
        score: 4,
        reasons: [{points: 2, reason: "2 components reference it"}, {points: 2, reason: "40 active users can edit its records"}],
        unknown: []}};
    const objectAnalysis = {analyze: async () => analysis};
    const service = new ImpactExplorerService({capabilities: fakeCapabilities(), objectAnalysis, host});
    const report = await service.analyze(await service.resolve({type: "CustomObject", q: "Account"}));
    // Each field in the describe says whether it is custom: Region__c is; Name and Industry are standard.
    assert.deepEqual(report.subject.facts.map(fact => `${fact.label}: ${fact.value}`), ["Kind: Standard object", "Custom fields: 1", "Standard fields: 2", "Id prefix: 001"]);
    assert.equal(report.parts.usedBy.total, 2);
    assert.equal(report.parts.usedBy.items[0].kind, "flows");
    assert.match(report.parts.usedBy.note, /Salesforce does not track references to standard objects themselves/);
    assert.equal(report.parts.access.users, 40);
    assert.equal(report.parts.data.records, 1234);
    assert.equal(report.risk.level, "Medium");
    assert.equal(report.parts.code, undefined, "a standard object's name is in nearly every class: not searched as text");
    assert.equal(objectParts({state: "unavailable", error: {message: "x"}}, {custom: false}).usedBy.state, "unavailable");
  });

  test("a cancelled analysis stops and reports nothing", async () => {
    const controller = new AbortController();
    const service = new ImpactExplorerService({capabilities: fakeCapabilities(), host});
    const subject = await service.resolve(field);
    const parts = [];
    const pending = service.analyze(subject, {signal: controller.signal, onPart: name => parts.push(name)});
    controller.abort();
    await assert.rejects(pending, error => error.category === ERROR_CATEGORIES.CANCELLED);
    assert.deepEqual(parts, []);
  });
});

describe("Impact Explorer: choosing what to analyze", () => {
  test("Object.Field suggests that object's fields; a name suggests objects, fields, flows and Apex; an Id says its type", async () => {
    const service = new ImpactExplorerService({capabilities: fakeCapabilities(), host});
    const fields = await service.suggest("Account.Reg");
    assert.deepEqual(fields.map(item => item.q), ["Account.Region__c"]);
    const mixed = await service.suggest("acc");
    assert.deepEqual(mixed.map(item => `${item.type}:${item.label}`), ["CustomObject:Account", "CustomField:Account.Region__c",
      "Flow:Account Before Save", "ApexClass:AccountService"]);
    assert.deepEqual(await service.suggest("01p000000000001AAA"), [{type: "ApexClass",
      q: "01p000000000001AAA",
      label: "01p000000000001AAA",
      detail: "Apex class, by Id"}]);
    assert.deepEqual(await service.suggest("a"), []);
  });

  test("a suggestion source that fails leaves the others", async () => {
    const service = new ImpactExplorerService({capabilities: fakeCapabilities({fail: {"custom-fields": new Error("boom")}}), host});
    const mixed = await service.suggest("acc");
    assert.equal(mixed.some(item => item.type === "CustomField"), false);
    assert.ok(mixed.some(item => item.type === "Flow"));
  });

  test("a risk without evidence is Low only when everything was measured", () => {
    const empty = {subject: {type: "CustomField", field: {}},
      parts: {usedBy: {state: "available", items: [], total: 0},
        code: {state: "available", items: []},
        access: {state: "available", users: 0},
        data: {state: "available", filled: 0, inactive: []}}};
    assert.deepEqual(impactRisk(empty), {level: "Low", score: 0, reasons: [], unknown: [], incomplete: false});
  });
});

describe("Impact Explorer: recommended from the org", () => {
  const changes = {failures: [],
    records: {
      CustomField: [{Id: "00N000000000001AAA",
        QualifiedApiName: "Region__c",
        EntityDefinition: {QualifiedApiName: "Account"},
        LastModifiedDate: "2026-10-22T09:00:00.000+0000",
        LastModifiedBy: {Name: "Ada Admin"}}],
      // FlowDefinitionView's LastModifiedBy is the name itself, not a relationship.
      Flow: [{DurableId: "300000000000001AAA",
        ApiName: "Account_Before_Save",
        Label: "Account Before Save",
        IsActive: true,
        LastModifiedDate: "2026-10-23T08:00:00.000+0000",
        LastModifiedBy: "Jane Rep"}],
      ApexClass: [{Id: "01p000000000001AAA", Name: "AccountService", LastModifiedDate: "2026-10-20T08:00:00.000+0000", LastModifiedBy: {Name: "Dev"}}],
      ApexTrigger: [],
      ValidationRule: [{Id: "03d000000000001AAA",
        ValidationName: "Region_Required",
        Active: false,
        EntityDefinition: {QualifiedApiName: "Account"},
        LastModifiedDate: "2026-10-21T08:00:00.000+0000",
        LastModifiedBy: {Name: "Ada Admin"}}]}};
  const automation = {failures: [],
    records: {
      Flow: [{DurableId: "300000000000001AAA",
        ApiName: "Account_Before_Save",
        Label: "Account Before Save",
        TriggerObjectOrEventLabel: "Account",
        LastModifiedDate: "2026-10-23T08:00:00.000+0000"}],
      ApexTrigger: [{Id: "01q000000000001AAA", Name: "AccountTrigger", TableEnumOrId: "Account", LastModifiedDate: "2026-09-01T08:00:00.000+0000"}]}};
  const counts = [{name: "Account", count: 54000}, {name: "AccountHistory", count: 900000}, {name: "Project__c", count: 1200},
    {name: "Rate__mdt", count: 40}, {name: "Empty__c", count: 0}, {name: "Hidden__c", count: 5000}];
  const sobjects = [{name: "Account", label: "Account", queryable: true}, {name: "AccountHistory", label: "Account History", queryable: true},
    {name: "Project__c", label: "Project", queryable: true, custom: true}, {name: "Rate__mdt", label: "Rate", queryable: true}, {name: "Empty__c", label: "Empty"}];

  test("recent changes newest first, what runs on every save, and the objects people change with the most records", () => {
    const groups = recommendations({changes, automation, counts, sobjects});
    assert.deepEqual(groups.map(group => group.key), ["changed", "automation", "objects"]);
    assert.deepEqual(groups[0].items.map(item => `${item.type}:${item.label}`), ["Flow:Account Before Save", "CustomField:Account.Region__c",
      "ValidationRule:Account.Region_Required", "ApexClass:AccountService"]);
    assert.equal(groups[0].items[0].by, "Jane Rep", "a flow's LastModifiedBy is its name");
    assert.equal(groups[0].items[1].q, "Account.Region__c");
    assert.equal(groups[0].items[2].kind, "Validation rule · inactive");
    assert.deepEqual(groups[1].items.map(item => item.kind), ["Record-triggered flow on Account", "Apex trigger on Account"]);
    // History, metadata types, empty objects and objects you cannot see are not recommended.
    assert.deepEqual(groups[2].items.map(item => `${item.q} ${item.count}`), ["Account 54000", "Project__c 1200"]);
  });

  test("a group with nothing in it is left out", () => {
    assert.deepEqual(recommendations({changes: {records: {}}, automation: null, counts: [], sobjects}), []);
  });

  test("read once, kept five minutes; a source Salesforce refuses is listed, and the rest still recommend", async () => {
    let now = 0;
    const capabilities = {...fakeCapabilities(),
      recentComponentChanges: async () => changes,
      activeSaveAutomation: async () => ({records: {Flow: [], ApexTrigger: []}, failures: [{kind: "ApexTrigger", message: "No access to Apex"}]}),
      getRecordCounts: async () => {
        throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No access to limits");
      }};
    let asked = 0;
    const recent = capabilities.recentComponentChanges;
    capabilities.recentComponentChanges = async options => {
      asked++;
      return recent(options);
    };
    const service = new ImpactExplorerService({capabilities, host, now: () => now});
    const first = await service.recommend();
    assert.deepEqual(first.groups.map(group => group.key), ["changed"]);
    assert.deepEqual(first.failures, ["No access to Apex", "No access to limits"]);
    now = 60_000;
    await service.recommend();
    assert.equal(asked, 1, "kept for five minutes");
    now = 6 * 60_000;
    await service.recommend();
    assert.equal(asked, 2, "read again after five minutes");
    await service.recommend({forceRefresh: true});
    assert.equal(asked, 3, "Refresh reads again at once");
  });
});
