/**
 * @file Impact graph layout.
 *
 * Turns an impact-analysis report into a layered graph picture: the subject at
 * the top, each scan level below it, edges flowing downward (in "What it
 * affects" the change propagates down; in "What it needs" the dependency does).
 *
 * Two scale rules keep the picture honest:
 * - a level × type larger than GRAPH_GROUP_THRESHOLD collapses into one group
 *   box ("Flow · 24"); expanding it brings the members back;
 * - if the grouped model still exceeds GRAPH_BOX_LIMIT boxes, the page shows
 *   the list instead — a hairball graph would claim clarity it does not have.
 *
 * Import-pure: dagre is injected, so the module runs in Node unit tests and in
 * the extension page (where dagre is a vendored global).
 */

/** A level × type group larger than this renders as one expandable box. */
export const GRAPH_GROUP_THRESHOLD = 8;
/** Even grouped, the graph stops rendering past this many boxes. */
export const GRAPH_BOX_LIMIT = 120;

export const GRAPH_BOX_KINDS = Object.freeze({
  SUBJECT: "subject",
  COMPONENT: "component",
  GROUP: "group"
});

const SUBJECT_BOX = {width: 240, height: 64};
const COMPONENT_BOX = {width: 210, height: 56};
const GROUP_BOX = {width: 190, height: 48};

function boxSize(kind) {
  if (kind === GRAPH_BOX_KINDS.SUBJECT) return SUBJECT_BOX;
  if (kind === GRAPH_BOX_KINDS.GROUP) return GROUP_BOX;
  return COMPONENT_BOX;
}

function sortNodes(nodes) {
  return [...nodes].sort((left, right) => left.depth - right.depth
    || left.type.localeCompare(right.type)
    || String(left.apiName).localeCompare(String(right.apiName)));
}

/**
 * Group/expand decision for one scan direction.
 *
 * @param {Object} analysis - Frozen impact-analysis report.
 * @param {string} direction - "usedBy" or "dependsOn".
 * @param {Set<string>} [expandedGroups] - Group keys ("depth:type") currently expanded.
 * @returns {{boxes: Array, edges: Array, groupedTypes: number}} Boxes in
 *   deterministic order; edges run from the shallower box to the deeper one.
 */
export function buildImpactGraphModel(analysis, direction, expandedGroups = new Set()) {
  const nodes = sortNodes((analysis.nodes || []).filter(node => node.direction === direction));
  const byId = new Map(nodes.filter(node => node.id).map(node => [node.id, node]));
  const groupSizes = new Map();
  for (const node of nodes) {
    const groupKey = `${node.depth}:${node.type}`;
    groupSizes.set(groupKey, (groupSizes.get(groupKey) || 0) + 1);
  }
  const boxes = [];
  const boxKeys = new Set();
  const boxFor = new Map(); // node key -> box key (identity for component boxes, group key for grouped members)
  const edges = [];
  const edgeByKey = new Map();
  let groupedTypes = 0;

  const subjectBox = {key: "subject",
    kind: GRAPH_BOX_KINDS.SUBJECT,
    label: analysis.subject.apiName,
    sublabel: analysis.subject.type};
  boxes.push(subjectBox);

  const pushEdge = (from, to, confidence) => {
    if (!from || !to || from === to) return;
    const key = `${from}→${to}`;
    const existing = edgeByKey.get(key);
    if (existing) {
      if (confidence === "confirmed") existing.confidence = confidence;
      return;
    }
    const edge = {from, to, confidence};
    edgeByKey.set(key, edge);
    edges.push(edge);
  };

  for (const node of nodes) {
    const groupKey = `${node.depth}:${node.type}`;
    const grouped = groupSizes.get(groupKey) > GRAPH_GROUP_THRESHOLD && !expandedGroups.has(groupKey);
    if (grouped) {
      const boxKey = `group:${direction}:${groupKey}`;
      boxFor.set(node.key, boxKey);
      if (!boxKeys.has(boxKey)) {
        boxKeys.add(boxKey);
        boxes.push({key: boxKey,
          kind: GRAPH_BOX_KINDS.GROUP,
          label: node.type,
          sublabel: `${groupSizes.get(groupKey)} components`,
          depth: node.depth,
          type: node.type,
          groupKey,
          count: groupSizes.get(groupKey)});
        groupedTypes += 1;
      }
    } else {
      boxFor.set(node.key, node.key);
      boxKeys.add(node.key);
      boxes.push({key: node.key,
        kind: GRAPH_BOX_KINDS.COMPONENT,
        label: node.apiName,
        sublabel: node.type,
        depth: node.depth,
        node});
    }
  }

  for (const node of nodes) {
    const to = boxFor.get(node.key);
    if (!to) continue;
    if (node.confidence === "possible") {
      // Derived edges in the report name the field they came from.
      const reportEdge = (analysis.edges || []).find(edge => edge.target === node.key && edge.direction === direction);
      const from = reportEdge ? boxFor.get(reportEdge.source) : null;
      // A derived reference whose field was grouped still shows, via the group.
      pushEdge(from || "subject", to, "possible");
      continue;
    }
    if (node.depth === 1) {
      pushEdge("subject", to, node.confidence);
      continue;
    }
    // Deeper levels: the real parent is the via entry pointing back one level.
    // It exists in the same direction list because BFS commits level N before
    // level N+1; the subject fallback only fires if the node cap cut a parent.
    const parent = (node.via || []).map(via => byId.get(via.id)).find(Boolean);
    pushEdge(parent ? boxFor.get(parent.key) : "subject", to, node.confidence);
  }

  return {boxes, edges, groupedTypes};
}

/**
 * Layered layout via dagre. Returns boxes with absolute top-left coordinates
 * and edges with waypoints, plus the canvas size.
 */
export function layoutImpactGraph(model, dagre) {
  if (!dagre) throw new TypeError("layoutImpactGraph requires dagre");
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({rankdir: "TB", nodesep: 36, ranksep: 84, marginx: 24, marginy: 24});
  graph.setDefaultEdgeLabel(() => ({}));
  for (const box of model.boxes) {
    const {width, height} = boxSize(box.kind);
    graph.setNode(box.key, {width, height});
  }
  for (const edge of model.edges) graph.setEdge(edge.from, edge.to);
  dagre.layout(graph);
  return {
    width: graph.graph().width,
    height: graph.graph().height,
    boxes: model.boxes.map(box => {
      const positioned = graph.node(box.key);
      const {width, height} = boxSize(box.kind);
      return {...box, x: positioned.x - width / 2, y: positioned.y - height / 2, width, height};
    }),
    edges: model.edges.map(edge => ({...edge, points: graph.edge(edge.from, edge.to).points}))
  };
}
