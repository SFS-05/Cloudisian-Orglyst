import {test, describe} from "node:test";
import assert from "node:assert/strict";
import {
  COMPONENT_TYPES,
  createComponent,
  componentKey,
  qualifiedName,
  isComponent,
  sameComponent,
  RELATIONSHIP_TYPES,
  createRelationship,
  relationshipKey,
  isRelationship,
  EVIDENCE_SOURCE_TYPES,
  EVIDENCE_CONFIDENCE,
  createEvidence,
  createEvidenceSet,
  isEvidence
} from "../../addon/shared/index.js";

describe("canonical component model", () => {
  test("builds a stable identity with namespace and orgId", () => {
    const c = createComponent({
      type: COMPONENT_TYPES.CUSTOM_FIELD,
      apiName: "Tier__c",
      namespace: "pkg",
      label: "Customer Tier",
      orgId: "00D000000000001",
      sourceReference: "FieldDefinition:Account.Tier__c"
    });
    assert.equal(c.apiName, "Tier__c");
    assert.equal(c.sourceReference, "FieldDefinition:Account.Tier__c");
    assert.equal(c.qualifiedName, "pkg__Tier__c");
    assert.equal(c.key, "00D000000000001:CustomField:pkg__Tier__c");
    assert.equal(qualifiedName("Tier__c", "pkg"), "pkg__Tier__c");
    assert.equal(componentKey("CustomField", "Tier__c", "pkg", "00D000000000001"), c.key);
    assert.equal(isComponent(c), true);
    assert.equal(Object.isFrozen(c), true);
  });

  test("rejects components without a type or identity", () => {
    assert.throws(() => createComponent({apiName: "X"}), /type/i);
    assert.throws(() => createComponent({type: "CustomObject"}), /apiName|id/i);
  });

  test("sameComponent compares by canonical key", () => {
    const a = createComponent({type: "ApexClass", apiName: "MyClass"});
    const b = createComponent({type: "ApexClass", apiName: "MyClass"});
    const c = createComponent({type: "ApexClass", apiName: "Other"});
    assert.equal(sameComponent(a, b), true);
    assert.equal(sameComponent(a, c), false);
    assert.equal(isComponent({}), false);
  });
});

describe("relationship model", () => {
  const flow = createComponent({type: "Flow", apiName: "Renewal_Flow"});
  const cls = createComponent({type: "ApexClass", apiName: "RenewalHelper"});

  test("distinguishes native vs static vs usage relationship types", () => {
    assert.equal(RELATIONSHIP_TYPES.NATIVE_DEPENDENCY, "nativeDependency");
    assert.equal(RELATIONSHIP_TYPES.STATIC_REFERENCE, "staticReference");
    assert.equal(RELATIONSHIP_TYPES.USAGE, "usage");
    assert.equal(RELATIONSHIP_TYPES.PERMISSION, "permission");
    assert.equal(RELATIONSHIP_TYPES.CONTAINMENT, "containment");
  });

  test("constructs a typed relationship with source/target/evidence", () => {
    const rel = createRelationship({
      source: flow,
      target: cls,
      type: RELATIONSHIP_TYPES.STATIC_REFERENCE,
      evidenceId: "ev-1",
      evidenceSource: "flow-metadata:Renewal_Flow",
      confidence: "high"
    });
    assert.equal(isRelationship(rel), true);
    assert.equal(rel.source, flow.key);
    assert.equal(rel.target, cls.key);
    assert.equal(rel.type, RELATIONSHIP_TYPES.STATIC_REFERENCE);
    assert.equal(rel.evidenceId, "ev-1");
    assert.equal(rel.evidenceSource, "flow-metadata:Renewal_Flow");
    assert.equal(rel.confidence, "high");
    assert.equal(rel.id, `${relationshipKey(flow, RELATIONSHIP_TYPES.STATIC_REFERENCE, cls)}:${rel.timestamp}`);
    assert.equal(Object.isFrozen(rel), true);
  });

  test("rejects invalid relationship inputs", () => {
    assert.throws(() => createRelationship({source: {}, target: cls, type: RELATIONSHIP_TYPES.STATIC_REFERENCE}), /source/);
    assert.throws(() => createRelationship({source: flow, target: cls, type: "genericDependency"}), /relationship type/);
  });
});

describe("evidence model", () => {
  const field = createComponent({type: "CustomField", apiName: "Legacy__c"});

  test("constructs evidence with all provenance fields", () => {
    const ev = createEvidence({
      sourceType: EVIDENCE_SOURCE_TYPES.API_QUERY,
      sourceComponent: field,
      source: "tooling:EntityDefinition",
      api: "/services/data/v66.0/tooling/query",
      confidence: EVIDENCE_CONFIDENCE.HIGH,
      payload: {totalSize: 0},
      limitations: ["Native deps only; external integrations cannot be ruled out"]
    });
    assert.equal(isEvidence(ev), true);
    assert.equal(ev.sourceType, EVIDENCE_SOURCE_TYPES.API_QUERY);
    assert.equal(ev.source, "tooling:EntityDefinition");
    assert.equal(ev.confidence, EVIDENCE_CONFIDENCE.HIGH);
    assert.equal(ev.limitations[0], "Native deps only; external integrations cannot be ruled out");
    assert.equal(Object.isFrozen(ev), true);
    assert.ok(Number.isFinite(ev.retrievedAt));
  });

  test("rejects unsupported source types and confidence bands", () => {
    assert.throws(() => createEvidence({sourceType: "madeUp"}), /sourceType/);
    assert.throws(() => createEvidence({sourceType: EVIDENCE_SOURCE_TYPES.API_READ, confidence: "certain"}), /confidence/);
  });

  test("evidence set backs a conclusion with multiple evidence items", () => {
    const zeroNative = createEvidence({
      sourceType: EVIDENCE_SOURCE_TYPES.NATIVE_DEPENDENCY,
      sourceComponent: field,
      payload: {count: 0}
    });
    const zeroStatic = createEvidence({
      sourceType: EVIDENCE_SOURCE_TYPES.STATIC_REFERENCE,
      sourceComponent: field,
      payload: {count: 0}
    });
    const noHistory = createEvidence({
      sourceType: EVIDENCE_SOURCE_TYPES.LOCAL_HISTORY,
      sourceComponent: field,
      payload: {observed: false}
    });
    const set = createEvidenceSet({
      conclusion: "Possibly Unused",
      items: [zeroNative, zeroStatic, noHistory]
    });
    assert.equal(set.kind, "evidenceSet");
    assert.equal(set.items.length, 3);
    assert.throws(() => createEvidenceSet({conclusion: "", items: []}), /conclusion/);
    assert.throws(() => createEvidenceSet({conclusion: "x", items: [{junk: true}]}), /evidence/);
  });
});
