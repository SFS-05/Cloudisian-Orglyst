import test from "node:test";
import assert from "node:assert/strict";
import dagre from "dagre";
import {
  buildImpactGraphModel, layoutImpactGraph, GRAPH_GROUP_THRESHOLD, GRAPH_BOX_KINDS
} from "../../addon/shared/impact-graph-layout.js";

const subject = {id: "301000000000001AAA", type: "Flow", apiName: "Account_Automation"};

function node(overrides) {
  return {key: `usedBy:${overrides.id}`,
    direction: "usedBy",
    depth: 1,
    type: "ApexClass",
    apiName: overrides.apiName || overrides.id,
    namespace: null,
    confidence: "confirmed",
    via: [{id: subject.id, apiName: subject.apiName, type: subject.type}],
    pills: [],
    dynamic: false,
    repeated: false,
    ...overrides};
}

function analysis(nodes, edges = []) {
  return {subject, nodes, edges};
}

test("subject tops the layer order and deeper nodes sit below their parents", () => {
  const caller = node({id: "01p000000000001AAA"});
  const deepCaller = node({id: "01p000000000002AAA",
    depth: 2,
    via: [{id: caller.id, apiName: caller.apiName, type: caller.type}]});
  const layout = layoutImpactGraph(buildImpactGraphModel(analysis([caller, deepCaller]), "usedBy"), dagre);
  const byKey = new Map(layout.boxes.map(box => [box.key, box]));
  assert.ok(byKey.get("subject").y < byKey.get(caller.key).y, "subject above level 1");
  assert.ok(byKey.get(caller.key).y < byKey.get(deepCaller.key).y, "level 1 above level 2");
  assert.deepEqual(layout.edges.map(edge => `${edge.from}→${edge.to}`),
    [`subject→${caller.key}`, `${caller.key}→${deepCaller.key}`]);
  assert.ok(layout.edges.every(edge => edge.points.length >= 2));
});

test("a level × type above the threshold becomes one expandable group box", () => {
  const members = Array.from({length: GRAPH_GROUP_THRESHOLD + 1}, (_, index) =>
    node({id: `01p0000000000${String(index).padStart(3, "0")}AAA`}));
  const grouped = buildImpactGraphModel(analysis(members), "usedBy");
  assert.equal(grouped.boxes.length, 2); // subject + one group box
  const group = grouped.boxes.find(box => box.kind === GRAPH_BOX_KINDS.GROUP);
  assert.equal(group.count, GRAPH_GROUP_THRESHOLD + 1);
  assert.equal(grouped.edges.length, 1); // member edges deduplicate into the group
  assert.equal(grouped.edges[0].to, group.key);

  const expanded = buildImpactGraphModel(analysis(members), "usedBy", new Set([`1:ApexClass`]));
  assert.equal(expanded.boxes.length, GRAPH_GROUP_THRESHOLD + 2);
  assert.equal(expanded.edges.length, GRAPH_GROUP_THRESHOLD + 1);
});

test("grouping spans directions without mixing their boxes", () => {
  const members = Array.from({length: GRAPH_GROUP_THRESHOLD + 1}, (_, index) => node({
    id: `01p0000000000${String(index).padStart(3, "0")}AAA`,
    direction: "dependsOn"}));
  const model = buildImpactGraphModel(analysis(members), "usedBy");
  assert.equal(model.boxes.length, 1, "no usedBy nodes, no group boxes");
});

test("possible edges keep their confidence and follow the field they derive from", () => {
  const field = node({id: "00N000000000001AAA", type: "CustomField", apiName: "Account.Industry"});
  const target = node({key: "usedBy:CustomObject:Contact",
    id: null,
    type: "CustomObject",
    apiName: "Contact",
    confidence: "possible",
    via: [{id: field.id, apiName: field.apiName, type: field.type}]});
  const reportEdge = {source: field.key, target: target.key, direction: "usedBy", confidence: "possible"};
  const model = buildImpactGraphModel(analysis([field, target], [reportEdge]), "usedBy");
  const derived = model.edges.find(edge => edge.to === target.key);
  assert.equal(derived.from, field.key);
  assert.equal(derived.confidence, "possible");
});

test("a node whose parent was cut by the scan bound still attaches to the subject", () => {
  const orphan = node({id: "01p000000000009AAA",
    depth: 2,
    via: [{id: "01p999999999999AAA", apiName: "Cut", type: "ApexClass"}]});
  const model = buildImpactGraphModel(analysis([orphan]), "usedBy");
  assert.deepEqual(model.edges.map(edge => `${edge.from}→${edge.to}`), [`subject→${orphan.key}`]);
});

test("layout is deterministic for the same model", () => {
  const members = [node({id: "01p000000000001AAA"}), node({id: "01p000000000002AAA", type: "Flow"})];
  const first = layoutImpactGraph(buildImpactGraphModel(analysis(members), "usedBy"), dagre);
  const second = layoutImpactGraph(buildImpactGraphModel(analysis(members), "usedBy"), dagre);
  assert.deepEqual(first, second);
});
