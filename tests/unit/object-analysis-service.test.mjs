import {describe, test} from "node:test";
import assert from "node:assert/strict";
import {
  ObjectAnalysisService, changeRisk, changeChecklist, fillRateQueries, fillRates, objectReferenceGroups, SalesforceError, ERROR_CATEGORIES
} from "../../addon/shared/index.js";

const FIELD_ID = "00N000000000001AAA";
const OTHER_FIELD_ID = "00N000000000002AAA";

const describeProject = {name: "Project__c",
  label: "Project",
  labelPlural: "Projects",
  custom: true,
  keyPrefix: "a01",
  fields: [
    {name: "Id", label: "Record ID", type: "id", aggregatable: true},
    {name: "Name", label: "Project Name", type: "string", nillable: false, createable: true, aggregatable: true},
    {name: "Status__c", label: "Status", type: "picklist", custom: true, nillable: true, createable: true, aggregatable: true},
    {name: "Budget__c", label: "Budget", type: "currency", custom: true, nillable: true, createable: true, aggregatable: true},
    {name: "Notes__c", label: "Notes", type: "textarea", custom: true, nillable: true, createable: true, aggregatable: false},
    {name: "Account__c", label: "Account", type: "reference", custom: true, referenceTo: ["Account"], nillable: false, createable: true, aggregatable: true},
    {name: "Score__c", label: "Score", type: "double", custom: true, calculatedFormula: "1", aggregatable: true}
  ],
  childRelationships: [{relationshipName: "Tasks__r"}, {relationshipName: null}],
  recordTypeInfos: [{master: true}, {master: false, active: true}]};

function fakes({failApprovals = false, failReferences = false, failHolders = false} = {}) {
  const tooling = [];
  const queries = [];
  const capabilities = {
    apiVersion: "66.0",
    describeObject: async () => describeProject,
    rest: async url => {
      if (url.includes("/limits/recordCount")) return {sObjects: [{name: "Project__c", count: 150000}]};
      throw new Error(`unexpected ${url}`);
    },
    queryTooling: async soql => {
      tooling.push(soql);
      if (/FROM EntityDefinition/.test(soql)) return {records: [{DurableId: "01I000000000001AAA", QualifiedApiName: "Project__c"}]};
      if (/FROM ValidationRule/.test(soql)) {
        return {records: [{Id: "03d000000000001AAA", ValidationName: "Budget_Required", Active: true, ErrorMessage: "Add a budget"},
          {Id: "03d000000000002AAA", ValidationName: "Old_Rule", Active: false}]};
      }
      if (/COUNT\(\) FROM Layout/.test(soql)) return {totalSize: 2, records: []};
      if (/FROM CustomField/.test(soql)) return {records: [{Id: FIELD_ID, DeveloperName: "Status"}, {Id: OTHER_FIELD_ID, DeveloperName: "Budget"}]};
      if (/FROM MetadataComponentDependency/.test(soql)) {
        if (failReferences) throw new SalesforceError(ERROR_CATEGORIES.SERVER_ERROR, "Dependency index unavailable");
        return {records: [
          {MetadataComponentId: "01p000000000001AAA", MetadataComponentName: "ProjectService", MetadataComponentType: "ApexClass", RefMetadataComponentName: "Status__c"},
          {MetadataComponentId: "01p000000000001AAA", MetadataComponentName: "ProjectService", MetadataComponentType: "ApexClass", RefMetadataComponentName: "Budget__c"},
          {MetadataComponentId: "300000000000001AAA", MetadataComponentName: "Project_Sync", MetadataComponentType: "Flow", RefMetadataComponentName: "Status__c"},
          {MetadataComponentId: "00h000000000001AAA", MetadataComponentName: "Project Layout", MetadataComponentType: "Layout", RefMetadataComponentName: "Project__c"},
          // A formula field of the object itself: part of the object, not a dependent.
          {MetadataComponentId: OTHER_FIELD_ID, MetadataComponentName: "Budget__c", MetadataComponentType: "CustomField", RefMetadataComponentName: "Status__c"}]};
      }
      throw new Error(`unexpected tooling ${soql}`);
    },
    query: async soql => {
      queries.push(soql);
      if (/FROM ProcessDefinition/.test(soql)) {
        if (failApprovals) throw new SalesforceError(ERROR_CATEGORIES.AUTHORIZATION, "No access to approvals");
        return {records: [{Id: "04a000000000001AAA", Name: "Big budget approval", State: "Active"}]};
      }
      if (/COUNT_DISTINCT\(AssigneeId\)/.test(soql)) {
        if (failHolders) throw new SalesforceError(ERROR_CATEGORIES.BAD_REQUEST, "Semi-join not supported");
        return {records: [{n: /PermissionsEdit = true\)$/.test(soql) ? 42 : 120}]};
      }
      if (/FROM ObjectPermissions WHERE SobjectType/.test(soql)) {
        return {records: [
          {ParentId: "0PS1", Parent: {IsOwnedByProfile: true}, PermissionsRead: true, PermissionsEdit: true, PermissionsCreate: true},
          {ParentId: "0PS2", Parent: {IsOwnedByProfile: false}, PermissionsRead: true, PermissionsEdit: true, PermissionsModifyAllRecords: true},
          {ParentId: "0PS3", Parent: {IsOwnedByProfile: false}, PermissionsRead: true}]};
      }
      if (/^SELECT COUNT\(Id\) total/.test(soql)) {
        return {records: [{total: 200, c0: 200, c1: 50, c2: 0, c3: 200, c4: 10}]};
      }
      throw new Error(`unexpected ${soql}`);
    }
  };
  const pageService = {automation: async () => ({
    flows: [{id: "300000000000001AAA", label: "Project Sync", active: true}, {id: "300000000000002AAA", label: "Old", active: false}],
    triggers: [{id: "01q000000000001AAA", name: "ProjectTrigger", active: true}],
    flowsError: null,
    triggersError: null})};
  return {tooling, queries, service: new ObjectAnalysisService({capabilities, pageService, now: () => 1_700_000_000_000})};
}

describe("Object & impact: change risk from evidence", () => {
  test("every point names its reason; nothing measured is never counted as safe", () => {
    const risk = changeRisk({records: 150000, automation: 4, references: 3, apex: 1, editors: 42, requiredFields: 2});
    assert.equal(risk.score, 2 + 2 + 1 + 1 + 1);
    assert.equal(risk.level, "High");
    assert.ok(risk.reasons[0].reason.startsWith(`${(150000).toLocaleString()} records`), "numbers in the reader's format");
    assert.deepEqual(risk.unknown, []);
    const blind = changeRisk({});
    assert.equal(blind.level, "Low");
    assert.equal(blind.unknown.length, 4, "records, automation, references and editors were not measured");
    assert.equal(changeRisk({records: 2_000_000, automation: 9, references: 40, apex: 5, editors: 500}).level, "Critical");
  });

  test("the checklist follows the evidence, and always ends with a sandbox and a rollback", () => {
    const steps = changeChecklist({automation: {flows: [{active: true}], triggers: [{active: true}, {active: false}], validationRules: [{active: true}]},
      references: {groups: [{type: "ApexClass", count: 2}, {type: "Layout", count: 3}]},
      editors: 42,
      records: 150000});
    assert.ok(steps.some(step => /1 active record-triggered flow/.test(step)));
    assert.ok(steps.some(step => /1 active Apex trigger/.test(step)));
    assert.ok(steps.some(step => /2 Apex classes and triggers/.test(step)));
    assert.ok(steps.some(step => /3 page layouts/.test(step)));
    assert.ok(steps.some(step => /42 active users/.test(step)));
    assert.ok(steps.some(step => /full sandbox/.test(step)));
    assert.match(steps.at(-1), /rollback/);
  });

  test("fill rate: one COUNT query per batch of countable fields, emptiest first", () => {
    const fields = describeProject.fields.map(field => ({...field}));
    const batches = fillRateQueries("Project__c", fields, 3);
    assert.deepEqual(batches.map(batch => batch.fields), [["Name", "Status__c", "Budget__c"], ["Account__c", "Score__c"]], "no Id, no long text");
    assert.equal(batches[0].soql, "SELECT COUNT(Id) total, COUNT(Name) c0, COUNT(Status__c) c1, COUNT(Budget__c) c2 FROM Project__c");
    const rows = fillRates(fields, [{fields: ["Name", "Status__c"], row: {total: 200, c0: 200, c1: 0}}, {fields: ["Budget__c"], row: null, error: "Timed out"}]);
    assert.deepEqual(rows.map(row => [row.name, row.percent]), [["Status__c", 0], ["Name", 100], ["Budget__c", null]]);
    assert.equal(rows.at(-1).error, "Timed out");
  });

  test("references are counted once per component and grouped by kind", () => {
    const groups = objectReferenceGroups([
      {MetadataComponentId: "a", MetadataComponentName: "A", MetadataComponentType: "ApexClass"},
      {MetadataComponentId: "a", MetadataComponentName: "A", MetadataComponentType: "ApexClass"},
      {MetadataComponentId: "b", MetadataComponentName: "B", MetadataComponentType: "Flow"},
      {MetadataComponentId: "c", MetadataComponentName: "C", MetadataComponentType: "FlowDefinition"}]);
    assert.deepEqual(groups.map(group => [group.label, group.count]), [["Flows", 2], ["Apex classes", 1]]);
  });
});

describe("Object & impact: one object", () => {
  test("records, automation, access and references come together into the change risk", async () => {
    const {service, tooling} = fakes();
    const analysis = await service.analyze("Project__c");
    assert.equal(analysis.label, "Project");
    assert.equal(analysis.records.value, 150000);
    assert.deepEqual(analysis.counts, {fields: 7, custom: 5, required: 2, formulas: 1, lookups: 1, children: 1, recordTypes: 1});
    // Active: 1 flow + 1 trigger + 1 validation rule + 1 approval process.
    assert.equal(analysis.automation.active, 4);
    assert.equal(analysis.layouts.value, 2);
    assert.deepEqual(analysis.references.value.groups.map(group => [group.label, group.count]),
      [["Apex classes", 1], ["Flows", 1], ["Page layouts", 1]], "the object's own formula field is not a dependent");
    assert.ok(tooling.some(soql => soql.includes(`RefMetadataComponentId IN ('01I000000000001AAA', '${FIELD_ID}', '${OTHER_FIELD_ID}')`)),
      "the custom object and every custom field are looked up");
    assert.deepEqual(analysis.access.grants.edit, {profiles: 1, permissionSets: 1});
    assert.deepEqual(analysis.access.grants.modifyAll, {profiles: 0, permissionSets: 1});
    assert.equal(analysis.access.editors.value, 42);
    assert.equal(analysis.access.readers.value, 120);
    assert.equal(analysis.risk.level, "High");
    assert.ok(analysis.checklist.some(step => /Big budget|validation rule/.test(step)));
  });

  test("a part Salesforce refuses says why and is not counted as safe; the rest stays", async () => {
    const {service} = fakes({failApprovals: true, failReferences: true, failHolders: true});
    const analysis = await service.analyze("Project__c");
    assert.match(analysis.automation.approvalsError.message, /No access to approvals/);
    assert.equal(analysis.automation.validationRules.length, 2);
    assert.match(analysis.references.error.message, /Dependency index unavailable/);
    assert.equal(analysis.access.editors.value, null);
    assert.ok(analysis.risk.unknown.includes("what references it"));
    assert.ok(analysis.risk.unknown.includes("how many users can edit it"));
  });

  test("field fill rate across all records, measured on request", async () => {
    const {service, queries} = fakes();
    const analysis = await service.analyze("Project__c");
    const progress = [];
    const fill = await service.fillRates(analysis, {onProgress: step => progress.push(step)});
    assert.ok(queries.some(soql => soql.startsWith("SELECT COUNT(Id) total, COUNT(Name) c0")));
    assert.equal(fill.total, 200);
    assert.equal(fill.empty, 1, "Budget__c is never filled");
    assert.equal(fill.skipped, 1, "Notes__c (long text) cannot be counted");
    assert.equal(fill.rows[0].name, "Budget__c");
    assert.deepEqual(progress.at(-1), {done: 1, total: 1});
    await assert.rejects(() => service.analyze("bad name!"), /API name/);
  });
});
