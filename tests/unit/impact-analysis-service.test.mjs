import test from "node:test";
import assert from "node:assert/strict";
import {
  ImpactAnalysisService, IMPACT_CONFIDENCE, IMPACT_SCAN_DEFAULTS, IMPACT_TYPE_COVERAGE,
  calculateImpactLevel, buildDeploymentScope
} from "../../addon/shared/impact-analysis-service.js";
import {createComponent} from "../../addon/shared/component-model.js";

const now = 1_750_000_000_000;
const SUBJECT_ID = "301000000000001AAA";

function subject() {
  return createComponent({id: SUBJECT_ID, type: "Flow", apiName: "Account_Automation", orgId: "org", retrievedAt: now});
}

let counter = 0;
function nextId() {
  counter += 1;
  return `01p00000000${String(counter).padStart(4, "0")}AAA`;
}

/** A native index record: referrer (MetadataComponent*) references referenced (Ref*). */
function record(referrer, referenced) {
  return {
    MetadataComponentId: referrer.id,
    MetadataComponentName: referrer.apiName,
    MetadataComponentType: referrer.type,
    RefMetadataComponentId: referenced.id,
    RefMetadataComponentName: referenced.apiName,
    RefMetadataComponentType: referenced.type,
    RefMetadataComponentNamespace: referenced.namespace || null
  };
}

/**
 * Fake capabilities: `graph` maps an id to the dependency records where it
 * appears on the queried side, per direction.
 */
function capabilities({usedBy = {}, dependsOn = {}, fieldMetadata = [], objectsById = {}, objectIdsByName = {}, failDirections = []} = {}) {
  return {
    listDependenciesFor: async (ids, {direction}) => {
      if (failDirections.includes(direction)) throw new Error(`${direction} source down`);
      const table = direction === "usedBy" ? usedBy : dependsOn;
      return {records: ids.flatMap(id => table[id] || []), totalSize: 0, done: true};
    },
    queryTooling: async soql => {
      if (soql.includes("FROM CustomField WHERE Id IN")) {
        return {records: Object.entries(fieldMetadata).map(([id, meta]) => ({Id: id, TableEnumOrId: meta.entity})), totalSize: 0};
      }
      if (soql.includes("FROM CustomObject WHERE Id IN")) {
        return {records: Object.entries(objectsById).map(([id, name]) => ({Id: id, DeveloperName: name, NamespacePrefix: null})), totalSize: 0};
      }
      if (soql.includes("FROM CustomField") && soql.includes("Metadata")) {
        return {records: Object.entries(fieldMetadata)
          .filter(([, meta]) => meta.developerName)
          .map(([id, meta]) => ({Id: id, DeveloperName: meta.developerName, TableEnumOrId: meta.entity, Metadata: meta.metadata || {}})),
        totalSize: 0};
      }
      if (soql.includes("FROM CustomObject WHERE DeveloperName IN")) {
        return {records: Object.entries(objectIdsByName).map(([name, id]) => ({Id: id, DeveloperName: name, NamespacePrefix: null})), totalSize: 0};
      }
      return {records: [], totalSize: 0};
    }
  };
}

function service(caps) {
  return new ImpactAnalysisService({capabilities: caps, orgId: "org", now: () => now});
}

test("walks both directions breadth-first with confirmed confidence and levels", async () => {
  const classA = {id: nextId(), apiName: "CallerA", type: "ApexClass"};
  const classB = {id: nextId(), apiName: "CallerB", type: "ApexClass"};
  const target = {id: nextId(), apiName: "SharedHelper", type: "ApexClass"};
  const caps = capabilities({
    usedBy: {
      [SUBJECT_ID]: [record(classA, {id: SUBJECT_ID, apiName: "Account_Automation", type: "Flow"})],
      [classA.id]: [record(classB, classA)]
    },
    dependsOn: {
      [SUBJECT_ID]: [record({id: SUBJECT_ID, apiName: "Account_Automation", type: "Flow"}, target)]
    }
  });
  const analysis = await service(caps).analyze(subject());
  const usedBy = analysis.nodes.filter(node => node.direction === "usedBy");
  const dependsOn = analysis.nodes.filter(node => node.direction === "dependsOn");
  assert.equal(usedBy.length, 2);
  assert.equal(usedBy.find(node => node.apiName === "CallerA").depth, 1);
  assert.equal(usedBy.find(node => node.apiName === "CallerB").depth, 2);
  assert.equal(dependsOn.length, 1);
  assert.ok(analysis.nodes.every(node => node.confidence === IMPACT_CONFIDENCE.CONFIRMED));
  assert.equal(analysis.sourceStates.usedBy.state, "available");
  assert.equal(analysis.sourceStates.dependsOn.state, "available");
  assert.equal(analysis.scannedAt, now);
  assert.equal(analysis.summary.confirmedReferences, 2);
  assert.equal(analysis.summary.directReferences, 1);
  assert.equal(analysis.summary.automationReferences, 2); // ApexClass is automation
  assert.equal(analysis.summary.level, "Medium");
});

test("marks managed package endpoints and reports the managed-package gap", async () => {
  // The index exposes a namespace only on the referenced (Ref) side, so managed
  // detection is exact for what a component depends on and understated for referrers.
  const managed = {id: nextId(), apiName: "PackageClass", type: "ApexClass", namespace: "acme"};
  const caps = capabilities({
    dependsOn: {[SUBJECT_ID]: [record({id: SUBJECT_ID, apiName: "Account_Automation", type: "Flow"}, managed)]}
  });
  const analysis = await service(caps).analyze(subject());
  const node = analysis.nodes.find(item => item.apiName === "PackageClass");
  assert.equal(node.namespace, "acme");
  assert.equal(node.managed, true);
  assert.equal(analysis.summary.managedReferences, 1);
  assert.ok(analysis.coverage.gaps.some(gap => gap.includes("managed package")));
});

test("derives possible references from field definitions (lookup, value set, controlling field)", async () => {
  const fieldId = nextId();
  const objectId = nextId();
  const contactId = nextId();
  const field = {id: fieldId, apiName: "Priority__c", type: "CustomField"};
  const caps = capabilities({
    dependsOn: {[SUBJECT_ID]: [record({id: SUBJECT_ID, apiName: "Account_Automation", type: "Flow"}, field)]},
    fieldMetadata: {[fieldId]: {entity: objectId, developerName: "Priority__c", metadata: {referenceTo: "Contact__c", valueSet: {valueSetName: "Priorities", controllingField: "Stage__c"}}}},
    objectsById: {[objectId]: "Account"},
    objectIdsByName: {"Contact__c": contactId}
  });
  const analysis = await service(caps).analyze(subject());
  const enhanced = analysis.nodes.find(node => node.type === "CustomField" && node.confidence === IMPACT_CONFIDENCE.CONFIRMED);
  assert.equal(enhanced.apiName, "Account.Priority__c");
  const possible = analysis.nodes.filter(node => node.confidence === IMPACT_CONFIDENCE.POSSIBLE);
  assert.equal(possible.length, 3);
  const lookup = possible.find(node => node.type === "CustomObject");
  assert.equal(lookup.apiName, "Contact__c");
  assert.equal(lookup.id, contactId);
  assert.equal(lookup.via[0].apiName, "Account.Priority__c");
  assert.ok(possible.some(node => node.type === "GlobalValueSet" && node.apiName === "Priorities"));
  assert.ok(possible.some(node => node.type === "CustomField" && node.apiName === "Account.Stage__c"));
  assert.equal(analysis.summary.possibleReferences, 3);
});

test("a missing Salesforce id yields an honest unavailable report, not zero impact", async () => {
  const component = createComponent({id: null, type: "CustomLabel", apiName: "Welcome", orgId: "org", retrievedAt: now});
  const analysis = await service(capabilities()).analyze(component);
  assert.equal(analysis.nodes.length, 0);
  assert.equal(analysis.sourceStates.usedBy.state, "unavailable");
  assert.equal(analysis.summary.level, "Unknown");
  assert.ok(analysis.coverage.gaps.length >= 2);
});

test("one failing direction is reported and the other still scans", async () => {
  const classA = {id: nextId(), apiName: "CallerA", type: "ApexClass"};
  const caps = capabilities({
    usedBy: {[SUBJECT_ID]: [record(classA, {id: SUBJECT_ID, apiName: "Account_Automation", type: "Flow"})]},
    failDirections: ["dependsOn"]
  });
  const analysis = await service(caps).analyze(subject());
  assert.equal(analysis.sourceStates.dependsOn.state, "unavailable");
  assert.equal(analysis.sourceStates.usedBy.state, "available");
  assert.equal(analysis.nodes.length, 1);
  assert.ok(analysis.coverage.gaps.some(gap => gap.includes("Depends on")));
});

test("the scan is bounded by maxNodes and reports truncation", async () => {
  const referrers = Array.from({length: 30}, () => ({id: nextId(), apiName: `Caller${counter}`, type: "ApexClass"}));
  const caps = capabilities({
    usedBy: {[SUBJECT_ID]: referrers.map(referrer => record(referrer, {id: SUBJECT_ID, apiName: "Account_Automation", type: "Flow"}))}
  });
  const analysis = await service(caps).analyze(subject(), {maxNodes: 26});
  assert.ok(analysis.nodes.length <= 26);
  assert.equal(analysis.summary.truncated, true);
  assert.ok(analysis.coverage.gaps.some(gap => gap.includes("bound")));
});

test("repeated components are not re-traversed (cycles terminate)", async () => {
  const a = {id: nextId(), apiName: "A", type: "ApexClass"};
  const b = {id: nextId(), apiName: "B", type: "ApexClass"};
  const caps = capabilities({
    dependsOn: {
      [SUBJECT_ID]: [record({id: SUBJECT_ID, apiName: "Account_Automation", type: "Flow"}, a)],
      [a.id]: [record(a, b)],
      [b.id]: [record(b, a)] // cycle back to a
    }
  });
  const analysis = await service(caps).analyze(subject(), {depth: 3});
  const names = analysis.nodes.filter(node => node.direction === "dependsOn").map(node => node.apiName).sort();
  assert.deepEqual(names, ["A", "B"]);
});

test("coverage reports per-type observations with the static trust model", async () => {
  const classA = {id: nextId(), apiName: "CallerA", type: "ApexClass"};
  const caps = capabilities({usedBy: {[SUBJECT_ID]: [record(classA, {id: SUBJECT_ID, apiName: "Account_Automation", type: "Flow"})]}});
  const analysis = await service(caps).analyze(subject());
  const apexRow = analysis.coverage.types.find(row => row.type === "ApexClass");
  assert.equal(apexRow.coverage, "high");
  assert.equal(apexRow.observed, 1);
  const fieldRow = analysis.coverage.types.find(row => row.type === "CustomField");
  assert.equal(fieldRow.coverage, IMPACT_TYPE_COVERAGE.CustomField.coverage);
  assert.ok(analysis.coverage.gaps.some(gap => gap.includes("Standard objects")));
});

test("calculateImpactLevel matches Metadata 360 thresholds", () => {
  assert.equal(calculateImpactLevel({confirmedReferences: 0, automationReferences: 0}).level, "Low");
  assert.equal(calculateImpactLevel({confirmedReferences: 3, automationReferences: 0}).level, "Medium");
  assert.equal(calculateImpactLevel({confirmedReferences: 10, automationReferences: 0}).level, "High");
  assert.equal(calculateImpactLevel({confirmedReferences: 20, automationReferences: 0}).level, "Critical");
  assert.equal(calculateImpactLevel({confirmedReferences: 1, automationReferences: 1}).level, "Medium");
  assert.equal(calculateImpactLevel({dependencyState: "partial"}).level, "Unknown");
});

test("buildDeploymentScope groups members and honors the managed toggle", () => {
  const nodes = [
    {direction: "dependsOn", type: "ApexClass", apiName: "Helper", namespace: null, dynamic: false},
    {direction: "dependsOn", type: "ApexClass", apiName: "Packaged", namespace: "acme", dynamic: false},
    {direction: "usedBy", type: "ApexClass", apiName: "Caller", namespace: null, dynamic: false},
    {direction: "dependsOn", type: "Installed Package", apiName: "acme", namespace: "acme", dynamic: false},
    {direction: "dependsOn", type: "User", apiName: "someone@example.com", namespace: null, dynamic: false}
  ];
  const scoped = buildDeploymentScope(subject(), nodes, {direction: "dependsOn"});
  assert.deepEqual([...scoped.membersByType.get("ApexClass")], ["Helper"]);
  assert.deepEqual([...scoped.membersByType.get("Flow")], ["Account_Automation"]);
  assert.equal(scoped.membersByType.has("Installed Package"), false);
  assert.equal(scoped.membersByType.has("User"), false);
  assert.equal(scoped.excludedManaged, 1);
  const withManaged = buildDeploymentScope(subject(), nodes, {direction: "dependsOn", includeManaged: true});
  assert.deepEqual([...withManaged.membersByType.get("ApexClass")], ["Helper", "Packaged"]);
});

test("defaults clamp depth and maxNodes to safe bounds", async () => {
  const caps = capabilities();
  const analysis = await service(caps).analyze(subject(), {depth: 99, maxNodes: 1});
  assert.equal(analysis.depth, 3);
  assert.equal(analysis.maxNodes, 25);
  assert.equal(IMPACT_SCAN_DEFAULTS.maxDepth, 2);
});
