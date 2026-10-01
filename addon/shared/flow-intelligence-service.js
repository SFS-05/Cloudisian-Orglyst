/**
 * Local Flow Intelligence normalization and analysis.
 *
 * This service consumes Salesforce Metadata returned through
 * SalesforceCapabilityLayer. It never performs transport/auth work and never
 * invents Flow facts: unsupported shapes remain `unavailable`.
 */
import {COMPONENT_TYPES, createComponent} from "./component-model.js";
import {createRelationship, RELATIONSHIP_TYPES} from "./relationship-model.js";
import {createEvidence, EVIDENCE_CONFIDENCE, EVIDENCE_SOURCE_TYPES} from "./evidence-model.js";
import {CacheStore, CACHE_STATES, makeCacheEntry} from "./cache.js";
import {ERROR_CATEGORIES, SalesforceError} from "./errors.js";

const ELEMENTS = Object.freeze({
  decisions: "Decision",
  assignments: "Assignment",
  collectionProcessors: "Collection",
  customErrors: "Custom Error",
  loops: "Loop",
  waits: "Wait",
  recordLookups: "Get Records",
  recordCreates: "Create Records",
  recordUpdates: "Update Records",
  recordDeletes: "Delete Records",
  actionCalls: "Action",
  apexPluginCalls: "Apex Plugin",
  subflows: "Subflow",
  screens: "Screen",
  transforms: "Transform"
});
const DML_KEYS = new Set(["recordCreates", "recordUpdates", "recordDeletes"]);
const RESOURCE_TYPES = Object.freeze({
  variables: "Variable",
  constants: "Constant",
  formulas: "Formula",
  choices: "Choice",
  dynamicChoiceSets: "Dynamic Choice",
  textTemplates: "Text Template"
});
const NON_ELEMENT_METADATA_KEYS = new Set([
  ...Object.keys(ELEMENTS), ...Object.keys(RESOURCE_TYPES), "start"
]);

function array(value) {
  return value == null ? [] : (Array.isArray(value) ? value : [value]);
}

function text(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readableMetadataType(value) {
  return String(value || COMPONENT_TYPES.UNKNOWN)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ");
}

function readName(element, fallback) {
  return text(element?.name) || text(element?.label) || fallback;
}

function values(value, output = []) {
  if (typeof value === "string") output.push(value);
  else if (Array.isArray(value)) value.forEach(item => values(item, output));
  else if (value && typeof value === "object") Object.values(value).forEach(item => values(item, output));
  return output;
}

/**
 * Only treat explicit $Record/$Record__Prior paths as field references. Other
 * dotted Flow resource paths can look like fields but are not necessarily
 * Salesforce metadata, so they deliberately remain unclassified.
 */
function extractRecordFieldTokens(value) {
  const found = new Set();
  for (const source of values(value)) {
    for (const match of source.matchAll(/(?:\{!)?\$(?:Record|Record__Prior)\.([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)/g)) {
      found.add(match[1]);
    }
  }
  return [...found];
}

function addExplicitFields(target, entries) {
  for (const entry of array(entries)) {
    const field = text(entry?.field) || text(entry?.fieldName);
    if (field) target.add(field);
  }
}

function addObjectReference(target, value) {
  const objectName = text(value);
  if (objectName) target.add(objectName);
}

function connectorTarget(connector) {
  if (typeof connector === "string") return text(connector);
  return text(connector?.targetReference) || text(connector?.connector?.targetReference);
}

function readConnectors(key, element) {
  const connectors = [];
  const seen = new Set();
  const add = (connector, type, label = null) => {
    for (const candidate of array(connector)) {
      const target = connectorTarget(candidate);
      if (!target) continue;
      const normalizedLabel = text(label);
      const dedupeKey = `${type}:${normalizedLabel || ""}:${target}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      connectors.push(Object.freeze({target, type, label: normalizedLabel}));
    }
  };

  add(element?.connector, "connector");
  add(element?.faultConnector, "faultConnector", "Fault");
  add(element?.defaultConnector, "defaultConnector", text(element?.defaultConnectorLabel) || "Default");
  add(element?.nextValueConnector, "nextValueConnector", "Next value");
  add(element?.noMoreValuesConnector, "noMoreValuesConnector", "After last value");

  if (key === "decisions") {
    for (const rule of array(element?.rules)) {
      add(rule?.connector, "ruleConnector", text(rule?.label) || text(rule?.name) || "Rule");
    }
  }
  if (key === "waits") {
    for (const event of array(element?.waitEvents)) {
      add(event?.connector, "waitEventConnector", text(event?.label) || text(event?.name) || "Wait event");
    }
  }
  if (key === "start") {
    for (const path of array(element?.scheduledPaths)) {
      add(path?.connector, "scheduledPathConnector", text(path?.label) || text(path?.name) || "Scheduled path");
    }
  }
  return connectors;
}

function elementReferences(key, element) {
  const objectNames = new Set();
  const fieldNames = new Set(extractRecordFieldTokens(element));
  const apexActions = new Set();
  const subflows = new Set();
  const otherMetadata = new Set();
  if (DML_KEYS.has(key) || key === "recordLookups") {
    const objectName = text(element?.object) || text(element?.sObject) || text(element?.objectType);
    if (objectName) objectNames.add(objectName);
    addExplicitFields(fieldNames, element?.inputAssignments);
    addExplicitFields(fieldNames, element?.outputAssignments);
    addExplicitFields(fieldNames, element?.filters);
    addExplicitFields(fieldNames, element?.sortOptions);
  }
  if (key === "actionCalls") {
    const actionName = text(element?.actionName);
    const actionType = text(element?.actionType);
    if (actionName && actionType?.toLowerCase() === "apex") {
      apexActions.add(actionName);
    } else if (actionName) {
      otherMetadata.add(`Action (${actionType || "type unavailable"}): ${actionName}`);
    }
  }
  if (key === "apexPluginCalls") {
    const apexName = text(element?.apexClass) || text(element?.actionName);
    if (apexName) apexActions.add(apexName);
  }
  if (key === "subflows") {
    const flowName = text(element?.flowName) || text(element?.subflowName);
    if (flowName) subflows.add(flowName);
  }
  if (key === "screens") {
    for (const field of array(element?.fields)) {
      const extensionName = text(field?.extensionName);
      if (extensionName) otherMetadata.add(`Screen component: ${extensionName}`);
    }
  }
  return {objectNames, fieldNames, apexActions, subflows, otherMetadata};
}

function normalizeResources(metadata, refs) {
  const resources = [];
  for (const [key, type] of Object.entries(RESOURCE_TYPES)) {
    array(metadata[key]).forEach((resource, index) => {
      if (!resource || typeof resource !== "object") return;
      const name = readName(resource, `${key}-${index + 1}`);
      resources.push(Object.freeze({
        id: `${key}:${name}`,
        key,
        type,
        name,
        label: text(resource.label) || name,
        dataType: text(resource.dataType) || "unavailable",
        isCollection: resource.isCollection ?? null,
        isInput: resource.isInput ?? null,
        isOutput: resource.isOutput ?? null,
        objectType: text(resource.objectType),
        raw: resource
      }));
      addObjectReference(refs.objects, resource.objectType);
      addObjectReference(refs.objects, resource.object);
      addObjectReference(refs.objects, resource.sObject);
      addExplicitFields(refs.fields, resource.filters);
      addExplicitFields(refs.fields, resource.sortOptions);
      const picklistField = text(resource.picklistField) || text(resource.field);
      if (picklistField) refs.fields.add(picklistField);
      extractRecordFieldTokens(resource).forEach(field => refs.fields.add(field));
    });
  }
  return resources;
}

function normalizeUnsupportedElements(metadata) {
  const elements = [];
  Object.entries(metadata).forEach(([metadataKey, value]) => {
    if (NON_ELEMENT_METADATA_KEYS.has(metadataKey)) return;
    array(value).forEach((entry, index) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return;
      const name = text(entry.name) || text(entry.label);
      const hasElementShape = name && (entry.locationX != null || entry.locationY != null
        || entry.connector != null || entry.faultConnector != null || entry.defaultConnector != null);
      if (!hasElementShape) return;
      elements.push(Object.freeze({
        id: `unsupported:${metadataKey}:${name}`,
        key: `unsupported:${metadataKey}`,
        type: "Unsupported / Unknown",
        name,
        label: text(entry.label) || name || `${metadataKey}-${index + 1}`,
        metadataType: metadataKey,
        actionType: null,
        actionName: null,
        flowName: null,
        object: null,
        connectors: Object.freeze(readConnectors(metadataKey, entry)),
        raw: entry
      }));
    });
  });
  return elements;
}

/** Parse Salesforce's structured Flow Metadata object into a small UI model. */
export function parseFlowMetadata({flowVersion, definition, orgId = null, scannerCore = null} = {}) {
  if (!flowVersion || !flowVersion.Id || !flowVersion.Metadata || typeof flowVersion.Metadata !== "object") {
    throw new TypeError("Flow version metadata is unavailable or malformed");
  }
  const metadata = flowVersion.Metadata;
  const startMetadata = array(metadata.start).find(item => item && typeof item === "object") || {};
  const apiName = text(flowVersion.Definition?.DeveloperName) || text(definition?.ApiName)
    || text(definition?.DeveloperName) || text(metadata.fullName) || flowVersion.Id;
  // The existing Flow Scanner core owns the compatible Flow metadata parser.
  // Construct it when supplied by the extension page to retain compatibility
  // with the parser used by Flow Scanner. The normalized UI model remains
  // deliberately small and serializable, and can degrade when that parser
  // encounters a newer element shape.
  let scannerParsed = null;
  let scannerParseLimitation = null;
  if (scannerCore?.Flow) {
    try {
      scannerParsed = new scannerCore.Flow(apiName, metadata);
    } catch (error) {
      // A newer/unsupported metadata shape must not blank the page. The local
      // normalized view can still expose the verified portions it understands.
      scannerParseLimitation = `Flow Scanner core could not parse every element: ${error.message}`;
    }
  }
  const flow = createComponent({
    id: flowVersion.Id,
    type: COMPONENT_TYPES.FLOW,
    apiName,
    label: text(flowVersion.MasterLabel) || text(definition?.Label) || text(definition?.MasterLabel)
      || text(metadata.label) || apiName,
    orgId,
    sourceReference: `Tooling:Flow:${flowVersion.Id}`,
    metadata: null
  });
  const elements = [];
  const refs = {
    objects: new Set(), fields: new Set(), apexActions: new Set(), subflows: new Set(), otherMetadata: new Set()
  };
  addObjectReference(refs.objects, startMetadata.object);
  addObjectReference(refs.objects, startMetadata.triggerObject);
  addExplicitFields(refs.fields, startMetadata.filters);
  extractRecordFieldTokens(startMetadata).forEach(item => refs.fields.add(item));
  for (const [key, type] of Object.entries(ELEMENTS)) {
    array(metadata[key]).forEach((element, index) => {
      if (!element || typeof element !== "object") return;
      const name = readName(element, `${key}-${index + 1}`);
      const node = Object.freeze({id: `${key}:${name}`,
        key,
        type,
        name,
        label: text(element.label) || name,
        actionType: text(element.actionType),
        actionName: text(element.actionName) || text(element.apexClass),
        flowName: text(element.flowName) || text(element.subflowName),
        object: text(element.object) || text(element.sObject) || text(element.objectType),
        connectors: Object.freeze(readConnectors(key, element)),
        raw: element});
      elements.push(node);
      const result = elementReferences(key, element);
      result.objectNames.forEach(item => refs.objects.add(item));
      result.fieldNames.forEach(item => refs.fields.add(item));
      result.apexActions.forEach(item => refs.apexActions.add(item));
      result.subflows.forEach(item => refs.subflows.add(item));
      result.otherMetadata.forEach(item => refs.otherMetadata.add(item));
    });
  }
  elements.push(...normalizeUnsupportedElements(metadata));
  const resources = normalizeResources(metadata, refs);
  const definitionId = text(flowVersion.DefinitionId) || text(definition?.DurableId)
    || text(definition?.Id) || text(definition?.DefinitionId) || text(flowVersion.Definition?.Id);
  const processType = text(flowVersion.ProcessType) || text(metadata.processType)
    || text(definition?.ProcessType) || "unavailable";
  const triggerType = text(startMetadata.triggerType) || text(metadata.triggerType)
    || text(definition?.TriggerType) || "unavailable";
  const triggerObject = text(startMetadata.object) || text(startMetadata.triggerObject)
    || text(definition?.TriggerObjectOrEventLabel) || "unavailable";
  const conditions = startMetadata.filterFormula ?? startMetadata.filters ?? "unavailable";
  const scheduled = startMetadata.scheduledPaths ?? "unavailable";
  const startConnectors = readConnectors("start", startMetadata);
  const startElementReference = text(metadata.startElementReference);
  if (startElementReference && !startConnectors.some(item => item.target === startElementReference)) {
    startConnectors.push(Object.freeze({target: startElementReference, type: "startElementReference", label: null}));
  }
  return Object.freeze({
    component: flow,
    identity: {id: flowVersion.Id,
      definitionId: definitionId || null,
      apiName,
      label: flow.label,
      version: flowVersion.VersionNumber ?? null,
      status: flowVersion.Status || metadata.status || "unavailable",
      processType,
      activeVersionId: text(definition?.ActiveVersionId),
      activeVersionNumber: definition?.ActiveVersionNumber ?? null,
      latestVersionId: text(definition?.LatestVersionId),
      latestVersionNumber: definition?.LatestVersionNumber ?? null},
    start: Object.freeze({
      triggerType,
      triggerObject,
      conditions,
      scheduled,
      connectors: Object.freeze(startConnectors)
    }),
    elements: Object.freeze(elements),
    resources: Object.freeze(resources),
    references: Object.freeze(Object.fromEntries(Object.entries(refs).map(([key, set]) => [key, [...set].sort()]))),
    scannerElementCount: scannerParsed?.elements?.length ?? null,
    scannerParseLimitation,
    rawMetadata: metadata
  });
}

/** Build measurable Flow characteristics without assigning a synthetic score. */
export function buildFlowMetrics(model) {
  const count = key => model.elements.filter(item => item.key === key).length;
  return Object.freeze({
    totalElements: model.elements.length,
    decisions: count("decisions"),
    loops: count("loops"),
    assignments: count("assignments"),
    getRecords: count("recordLookups"),
    createRecords: count("recordCreates"),
    updateRecords: count("recordUpdates"),
    deleteRecords: count("recordDeletes"),
    apexActions: model.elements.filter(item => item.key === "apexPluginCalls"
      || (item.key === "actionCalls" && item.actionType?.toLowerCase() === "apex")).length,
    subflows: count("subflows"),
    unsupported: model.elements.filter(item => item.key.startsWith("unsupported:")).length
  });
}

/** Convert the parsed Flow into a renderer-neutral graph for Diagram and Tree views. */
export function buildFlowGraph(model) {
  const nodes = [Object.freeze({id: "__start__", type: "Start", label: "Start", raw: model.start}),
    ...model.elements.map(item => Object.freeze({
      id: item.name,
      type: item.type,
      label: item.label,
      metadataType: item.key,
      object: item.object,
      raw: item.raw
    }))];
  const edges = [];
  const appendEdges = (source, connectors) => array(connectors).forEach(connector => {
    const target = typeof connector === "string" ? text(connector) : text(connector?.target);
    if (!target) return;
    edges.push(Object.freeze({
      id: `${source}:${target}:${edges.length}`,
      source,
      target,
      type: typeof connector === "string" ? "connector" : (text(connector.type) || "connector"),
      label: typeof connector === "string" ? null : text(connector.label)
    }));
  });
  appendEdges("__start__", model.start.connectors);
  model.elements.forEach(item => appendEdges(item.name, item.connectors));
  const nodeIds = new Set(nodes.map(node => node.id));
  edges.forEach(edge => {
    if (nodeIds.has(edge.target)) return;
    nodeIds.add(edge.target);
    nodes.push(Object.freeze({
      id: edge.target,
      type: "Unsupported / Unknown",
      label: edge.target,
      metadataType: "unresolvedConnectorTarget",
      object: null,
      raw: null
    }));
  });
  return Object.freeze({nodes: Object.freeze(nodes), edges: Object.freeze(edges)});
}

/** Build explainable static relationships and evidence from locally parsed metadata. */
export function buildFlowKnowledge(model) {
  const evidence = [];
  const relationships = [];
  const targets = [
    ["objects", COMPONENT_TYPES.CUSTOM_OBJECT], ["fields", COMPONENT_TYPES.CUSTOM_FIELD],
    ["apexActions", COMPONENT_TYPES.APEX_CLASS], ["subflows", COMPONENT_TYPES.FLOW],
    ["otherMetadata", COMPONENT_TYPES.UNKNOWN]
  ];
  for (const [group, type] of targets) {
    for (const apiName of model.references[group] || []) {
      const item = createComponent({type, apiName, orgId: model.component.orgId, sourceReference: `parsed-flow:${model.component.id}`});
      const itemEvidence = createEvidence({id: `flow-reference:${model.component.id}:${group}:${apiName}`,
        sourceType: EVIDENCE_SOURCE_TYPES.STATIC_REFERENCE,
        sourceComponent: model.component,
        source: `Flow.Metadata:${model.component.id}`,
        confidence: EVIDENCE_CONFIDENCE.HIGH,
        payload: {referenceType: group, apiName},
        limitations: "Parsed locally from the selected Flow version; dynamic references may not be resolved."});
      evidence.push(itemEvidence);
      relationships.push(createRelationship({source: model.component,
        target: item,
        type: RELATIONSHIP_TYPES.STATIC_REFERENCE,
        evidenceId: itemEvidence.id,
        evidenceSource: itemEvidence.source,
        confidence: EVIDENCE_CONFIDENCE.HIGH}));
    }
  }
  return {evidence, relationships};
}

/** Deterministic, evidence-linked findings. No risk score is assigned. */
export function analyzeFlow(model, knowledge = buildFlowKnowledge(model)) {
  const findings = [];
  const add = (severity, title, reason, predicate, limitation = null, minimum = 1) => {
    const matched = model.elements.filter(predicate);
    if (matched.length < minimum) return;
    const ev = createEvidence({id: `flow-finding:${model.component.id}:${title}`,
      sourceType: EVIDENCE_SOURCE_TYPES.LOCAL_ANALYSIS,
      sourceComponent: model.component,
      source: `flow-analysis:${model.component.id}`,
      confidence: EVIDENCE_CONFIDENCE.HIGH,
      payload: {elements: matched.map(item => item.name)},
      limitations: limitation});
    knowledge.evidence.push(ev);
    findings.push({severity, title, reason, evidenceId: ev.id, confidence: "high", limitation});
  };
  add("medium", "Apex action present", "One or more action elements reference an Apex action.",
    item => item.key === "apexPluginCalls" || (item.key === "actionCalls" && item.actionType?.toLowerCase() === "apex"));
  add("low", "Subflow present", "The Flow invokes one or more subflows.", item => item.key === "subflows");
  add("medium", "Multiple record writes", "The Flow contains multiple create or update record operations.", item => item.key === "recordCreates" || item.key === "recordUpdates", null, 2);
  add("medium", "Record deletion present", "The Flow contains a delete record operation.", item => item.key === "recordDeletes");
  add("medium", "Multiple record deletions", "The Flow contains multiple delete record operations.",
    item => item.key === "recordDeletes", "This is a structural count, not a runtime execution count.", 2);
  add("medium", "Complex branching", "The Flow contains multiple decision elements.", item => item.key === "decisions", null, 2);
  add("unknown", "Unsupported Flow construct", "The selected Flow contains an element shape that the local parser does not fully understand.",
    item => item.key.startsWith("unsupported:"), "The element is shown as Unsupported / Unknown and no behavior is inferred.");
  if (model.elements.length > 50) {
    add("medium", "High element count", `The Flow contains ${model.elements.length} supported elements.`, () => true,
      "Element count is a maintainability signal, not an execution-frequency measurement.");
  }
  const runtimeLimitation = "Absence of local runtime evidence does not mean zero Flow usage.";
  const runtimeEvidence = createEvidence({
    id: `flow-finding:${model.component.id}:runtime-evidence-unavailable`,
    sourceType: EVIDENCE_SOURCE_TYPES.LOCAL_ANALYSIS,
    sourceComponent: model.component,
    source: `flow-analysis:${model.component.id}`,
    confidence: null,
    payload: {runtimeEvidenceRetrieved: false},
    limitations: runtimeLimitation
  });
  knowledge.evidence.push(runtimeEvidence);
  findings.push({severity: "unknown",
    title: "Runtime execution frequency unavailable",
    reason: "No runtime evidence was retrieved for this analysis.",
    evidenceId: runtimeEvidence.id,
    confidence: null,
    limitation: runtimeLimitation});
  return {findings, evidence: knowledge.evidence, relationships: knowledge.relationships};
}

function synthesizeDefinition(flowVersion, requestedDefinitionId, definition) {
  const selectedIsActive = text(flowVersion.Status)?.toLowerCase() === "active";
  const activeVersionId = text(definition?.ActiveVersionId) || (selectedIsActive ? flowVersion.Id : null);
  const latestVersionId = text(definition?.LatestVersionId);
  const activeVersionNumber = definition?.ActiveVersionNumber
    ?? (activeVersionId === flowVersion.Id ? flowVersion.VersionNumber ?? null : null);
  const latestVersionNumber = definition?.LatestVersionNumber
    ?? (latestVersionId === flowVersion.Id ? flowVersion.VersionNumber ?? null : null);
  return {
    ...(definition && typeof definition === "object" ? definition : {}),
    DurableId: text(flowVersion.DefinitionId) || text(flowVersion.Definition?.Id)
      || text(definition?.DurableId) || text(definition?.Id) || text(definition?.DefinitionId) || text(requestedDefinitionId),
    ApiName: text(definition?.ApiName) || text(definition?.DeveloperName)
      || text(flowVersion.Definition?.DeveloperName) || text(flowVersion.Metadata?.fullName),
    Label: text(definition?.Label) || text(definition?.MasterLabel)
      || text(flowVersion.MasterLabel) || text(flowVersion.Metadata?.label),
    ProcessType: text(flowVersion.ProcessType) || text(flowVersion.Metadata?.processType)
      || text(definition?.ProcessType) || "unavailable",
    ActiveVersionId: activeVersionId,
    ActiveVersionNumber: activeVersionNumber,
    LatestVersionId: latestVersionId,
    LatestVersionNumber: latestVersionNumber
  };
}

function buildVersionContext(flowVersion, definition) {
  const selectedStatus = text(flowVersion.Status) || text(flowVersion.Metadata?.status) || "unavailable";
  const activeVersionId = text(definition.ActiveVersionId);
  const latestVersionId = text(definition.LatestVersionId);
  return Object.freeze({
    definitionId: text(definition.DurableId) || text(flowVersion.DefinitionId),
    selectedVersionId: flowVersion.Id,
    selectedVersionNumber: flowVersion.VersionNumber ?? null,
    selectedStatus,
    activeVersionId,
    activeVersionNumber: definition.ActiveVersionNumber ?? null,
    latestVersionId,
    latestVersionNumber: definition.LatestVersionNumber ?? null,
    isActive: activeVersionId ? activeVersionId === flowVersion.Id
    : (selectedStatus === "unavailable" ? null : selectedStatus.toLowerCase() === "active"),
    isLatest: latestVersionId ? latestVersionId === flowVersion.Id : null
  });
}

const INVENTORY_ONLY_LIMITATION = "Salesforce exposes this Flow in the Setup inventory, but did not expose its implementation metadata to the authenticated session. Logic, dependencies, findings, and source metadata cannot be verified for this Flow.";

function isInventoryDefinition(definition) {
  return text(definition?.DiscoverySource) === "FLOW_DEFINITION_VIEW";
}

function isRecoverableDetailError(error) {
  if (!error) return true;
  if ([
    ERROR_CATEGORIES.AUTHORIZATION,
    ERROR_CATEGORIES.BAD_REQUEST,
    ERROR_CATEGORIES.NOT_FOUND,
    ERROR_CATEGORIES.UNSUPPORTED_CAPABILITY
  ].includes(error.category)) return true;
  return /not found|not available|unavailable|not supported|insufficient access|not accessible/i.test(error.message || "");
}

function inventoryVersionNumber(flowId, definition) {
  if (flowId && flowId === definition?.ActiveVersionId) return definition.ActiveVersionNumber ?? null;
  if (flowId && flowId === definition?.LatestVersionId) return definition.LatestVersionNumber ?? null;
  return definition?.LatestVersionNumber ?? definition?.ActiveVersionNumber ?? null;
}

function buildInventoryOnlyAnalysis({flowId, definitionId, definition, orgId, detailError}) {
  const durableId = text(definition?.DurableId) || text(definition?.Id) || text(definitionId);
  const apiName = text(definition?.ApiName) || text(definition?.DeveloperName) || durableId || text(flowId);
  const label = text(definition?.Label) || text(definition?.MasterLabel) || apiName;
  const selectedVersionId = text(flowId) || text(definition?.LatestVersionId) || text(definition?.ActiveVersionId);
  const selectedVersionNumber = inventoryVersionNumber(selectedVersionId, definition);
  const status = text(definition?.Status) || (selectedVersionId && selectedVersionId === definition?.ActiveVersionId ? "Active" : "unavailable");
  const component = createComponent({
    id: selectedVersionId || durableId,
    type: COMPONENT_TYPES.FLOW,
    apiName,
    namespace: text(definition?.NamespacePrefix),
    label,
    orgId,
    sourceReference: `FlowDefinitionView:${durableId || apiName}`
  });
  const emptyReferences = Object.freeze({
    objects: Object.freeze([]),
    fields: Object.freeze([]),
    apexActions: Object.freeze([]),
    subflows: Object.freeze([]),
    otherMetadata: Object.freeze([])
  });
  const model = Object.freeze({
    component,
    identity: Object.freeze({
      id: selectedVersionId || durableId,
      definitionId: durableId,
      apiName,
      label,
      version: selectedVersionNumber,
      status,
      processType: text(definition?.ProcessType) || "unavailable",
      activeVersionId: text(definition?.ActiveVersionId),
      activeVersionNumber: definition?.ActiveVersionNumber ?? null,
      latestVersionId: text(definition?.LatestVersionId),
      latestVersionNumber: definition?.LatestVersionNumber ?? null
    }),
    start: Object.freeze({
      triggerType: text(definition?.TriggerType) || "unavailable",
      triggerObject: text(definition?.TriggerObjectOrEventLabel) || "unavailable",
      conditions: "unavailable",
      scheduled: "unavailable",
      connectors: Object.freeze([])
    }),
    elements: Object.freeze([]),
    resources: Object.freeze([]),
    references: emptyReferences,
    scannerElementCount: null,
    scannerParseLimitation: INVENTORY_ONLY_LIMITATION,
    rawMetadata: null
  });
  const evidence = createEvidence({
    id: `flow-inventory:${durableId || apiName}`,
    sourceType: EVIDENCE_SOURCE_TYPES.API_QUERY,
    sourceComponent: component,
    source: "Salesforce REST Query API: FlowDefinitionView",
    confidence: EVIDENCE_CONFIDENCE.HIGH,
    payload: {
      apiName,
      label,
      status,
      processType: model.identity.processType,
      version: selectedVersionNumber,
      isTemplate: definition?.IsTemplate ?? null,
      packageState: text(definition?.PackageState) || "unavailable"
    },
    limitations: INVENTORY_ONLY_LIMITATION
  });
  return {
    model,
    versionContext: Object.freeze({
      definitionId: durableId,
      selectedVersionId,
      selectedVersionNumber,
      selectedStatus: status,
      activeVersionId: text(definition?.ActiveVersionId),
      activeVersionNumber: definition?.ActiveVersionNumber ?? null,
      latestVersionId: text(definition?.LatestVersionId),
      latestVersionNumber: definition?.LatestVersionNumber ?? null,
      isActive: selectedVersionId && definition?.ActiveVersionId ? selectedVersionId === definition.ActiveVersionId : null,
      isLatest: selectedVersionId && definition?.LatestVersionId ? selectedVersionId === definition.LatestVersionId : null
    }),
    findings: [],
    evidence: [evidence],
    relationships: [],
    inventoryOnly: true,
    analysisAvailability: "inventory-only",
    limitation: INVENTORY_ONLY_LIMITATION,
    detailError: errorSummary(detailError)
  };
}

function nativeDependencyItem(model, record, direction) {
  const isUsedBy = direction === "usedBy";
  const id = text(isUsedBy ? record?.MetadataComponentId : record?.RefMetadataComponentId);
  const apiName = text(isUsedBy ? record?.MetadataComponentName : record?.RefMetadataComponentName) || id;
  const type = text(isUsedBy ? record?.MetadataComponentType : record?.RefMetadataComponentType)
    || COMPONENT_TYPES.UNKNOWN;
  if (!apiName) return null;
  const component = createComponent({
    id,
    type,
    apiName,
    namespace: isUsedBy ? null : text(record?.RefMetadataComponentNamespace),
    orgId: model.component.orgId,
    sourceReference: `MetadataComponentDependency:${id || apiName}`
  });
  const selectedFlowName = model.component.qualifiedName || model.component.apiName;
  const relatedName = component.qualifiedName || component.apiName;
  const readableType = readableMetadataType(type);
  const description = isUsedBy
    ? `${readableType} ${relatedName} references the selected Flow ${selectedFlowName}.`
    : `The selected Flow ${selectedFlowName} references ${readableType} ${relatedName}.`;
  const evidence = createEvidence({
    id: `flow-native-dependency:${direction}:${model.component.id}:${id || apiName}`,
    sourceType: EVIDENCE_SOURCE_TYPES.NATIVE_DEPENDENCY,
    sourceComponent: model.component,
    source: "Salesforce Tooling API: MetadataComponentDependency",
    confidence: EVIDENCE_CONFIDENCE.HIGH,
    payload: {
      direction,
      relationship: description,
      selectedFlow: {apiName: selectedFlowName, componentType: model.component.type},
      relatedComponent: {
        id,
        apiName: relatedName,
        componentType: type,
        namespace: component.namespace
      }
    },
    limitations: "Salesforce dependency coverage varies by metadata type and org capability."
  });
  const relationship = createRelationship({
    source: isUsedBy ? component : model.component,
    target: isUsedBy ? model.component : component,
    type: RELATIONSHIP_TYPES.NATIVE_DEPENDENCY,
    evidenceId: evidence.id,
    evidenceSource: evidence.source,
    confidence: EVIDENCE_CONFIDENCE.HIGH
  });
  return Object.freeze({direction, description, component, evidence, relationship});
}

async function loadNativeDependencies(capabilities, model, options) {
  const empty = {dependsOn: [], usedBy: [], errors: {dependsOn: null, usedBy: null}};
  if (typeof capabilities.getDependencies !== "function" || !isSalesforceId(model.component.id)) return empty;
  const result = {...empty, errors: {...empty.errors}};
  const componentIds = [...new Set([model.component.id, model.identity.definitionId].filter(isSalesforceId))];
  for (const direction of ["dependsOn", "usedBy"]) {
    const records = [];
    const errors = [];
    for (const componentId of componentIds) {
      try {
        const response = await capabilities.getDependencies(componentId, {...options, direction});
        records.push(...array(response?.records));
      } catch (error) {
        errors.push(errorSummary(error));
      }
    }
    const uniqueRecords = [...new Map(records.map(record => {
      const key = [record?.MetadataComponentId, record?.RefMetadataComponentId,
        record?.MetadataComponentType, record?.RefMetadataComponentType].join(":");
      return [key, record];
    })).values()];
    result[direction] = uniqueRecords.map(record => nativeDependencyItem(model, record, direction)).filter(Boolean);
    result.errors[direction] = errors.length === componentIds.length ? errors.join("; ") : null;
  }
  return result;
}

/** Feature service: all Salesforce access flows through the shared capability layer. */
export class FlowIntelligenceService {
  constructor({
    capabilities,
    orgId = null,
    cacheStore = new CacheStore(),
    cacheMaxAgeMs = 5 * 60_000,
    now = () => Date.now(),
    maxCachedFlows = 25,
    scannerCore = null
  } = {}) {
    if (!capabilities || typeof capabilities.getFlowVersion !== "function") throw new TypeError("FlowIntelligenceService requires shared capabilities");
    this.capabilities = capabilities;
    this.orgId = orgId;
    this.cacheStore = cacheStore;
    this.cacheMaxAgeMs = cacheMaxAgeMs;
    this.now = now;
    this.maxCachedFlows = maxCachedFlows;
    this.scannerCore = scannerCore;
    this.cacheKeys = [];
  }
  async listFlows(options = {}) {
    const {forceRefresh = false, ...capabilityOptions} = options;
    const cacheKey = `flow-intelligence:${this.orgId || "current-org"}:flow-list`;
    const cached = await this.cacheStore.read(cacheKey, {maxAgeMs: this.cacheMaxAgeMs, now: this.now()});
    if (!forceRefresh) {
      if (cached.state === CACHE_STATES.FRESH) {
        const cachedDiagnostics = withoutRawDiscoveryIdentifiers(cached.entry.data.diagnostics);
        return {...cached.entry.data,
          diagnostics: {...cachedDiagnostics,
            cachedRecordCount: cached.entry.data.records?.length ?? 0,
            rawEvidenceState: "cache"},
          cacheState: CACHE_STATES.FRESH,
          retrievedAt: cached.entry.timestamp};
      }
    }
    const data = await discoverFlowPopulation(this.capabilities, {...capabilityOptions, forceRefresh});
    const cachedSource = cached.entry?.data?.diagnostics?.discoverySource;
    const lostCachedSource = (cachedSource === "METADATA"
      && data.diagnostics?.discoverySource !== "METADATA"
      && data.diagnostics?.metadataError)
      || (cachedSource === "FLOW_DEFINITION_VIEW"
        && data.diagnostics?.discoverySource !== "FLOW_DEFINITION_VIEW"
        && data.diagnostics?.flowDefinitionViewError);
    if (forceRefresh && cached.state === CACHE_STATES.FRESH && lostCachedSource) {
      const error = new SalesforceError(
        ERROR_CATEGORIES.UNKNOWN,
        `The primary Flow inventory refresh failed; the previous ${cached.entry.data.records?.length ?? 0}-Flow discovery cache was preserved.`
      );
      error.discoveryDiagnostics = data.diagnostics;
      throw error;
    }
    const liveDiagnostics = {...data.diagnostics,
      cachedRecordCount: data.records?.length ?? 0,
      rawEvidenceState: "live"};
    const cacheDiagnostics = withoutRawDiscoveryIdentifiers(liveDiagnostics);
    const cacheData = {...data,
      diagnostics: cacheDiagnostics};
    const timestamp = this.now();
    await this.cacheStore.set(cacheKey, makeCacheEntry(cacheData, {
      now: timestamp,
      orgId: this.orgId,
      source: data.source
    }));
    return {...data, diagnostics: liveDiagnostics, cacheState: "network", retrievedAt: timestamp};
  }
  async analyze(flowId, definitionId, options = {}) {
    const {forceRefresh = false, definition = null, ...capabilityOptions} = options;
    const cacheDefinitionId = text(definitionId) || text(definition?.DurableId) || text(definition?.Id)
      || text(definition?.DefinitionId) || "unknown-definition";
    const cacheKey = `flow-intelligence:${this.orgId || "current-org"}:${flowId}:${cacheDefinitionId}`;
    if (!forceRefresh) {
      const cached = await this.cacheStore.read(cacheKey, {maxAgeMs: this.cacheMaxAgeMs, now: this.now()});
      if (cached.state === CACHE_STATES.FRESH) {
        return {...cached.entry.data, cacheState: CACHE_STATES.FRESH, retrievedAt: cached.entry.timestamp};
      }
    }
    const metadataFullName = text(definition?.MetadataFullName);
    const metadataOnlySelection = metadataFullName && String(flowId).startsWith("metadata:");
    let metadataRecord = null;
    let flowVersion = null;
    let detailSource = "TOOLING";
    let detailError = null;
    if (!metadataOnlySelection && isSalesforceId(flowId)) {
      try {
        flowVersion = await this.capabilities.getFlowVersion(flowId, capabilityOptions);
      } catch (error) {
        if (!isInventoryDefinition(definition) || !isRecoverableDetailError(error)) throw error;
        detailError = error;
      }
    }
    if (!flowVersion && metadataFullName && typeof this.capabilities.getFlowComponent === "function") {
      try {
        metadataRecord = await this.capabilities.getFlowComponent(metadataFullName, capabilityOptions);
        flowVersion = metadataFlowVersion(metadataFullName, metadataRecord, definition);
        detailSource = "METADATA";
      } catch (error) {
        if (!isInventoryDefinition(definition) || !isRecoverableDetailError(error)) throw error;
        detailError = error;
      }
    }
    let data;
    if (!flowVersion && isInventoryDefinition(definition)) {
      data = buildInventoryOnlyAnalysis({flowId, definitionId, definition, orgId: this.orgId, detailError});
      detailSource = "INVENTORY";
    } else {
      if (!flowVersion) throw detailError || new Error("Selected Flow version was not found.");
      const normalizedDefinition = synthesizeDefinition(flowVersion, definitionId, definition);
      const model = parseFlowMetadata({
        flowVersion, definition: normalizedDefinition, orgId: this.orgId, scannerCore: this.scannerCore
      });
      data = {
        model,
        versionContext: buildVersionContext(flowVersion, normalizedDefinition),
        metrics: buildFlowMetrics(model),
        graph: buildFlowGraph(model),
        ...analyzeFlow(model)
      };
    }
    const nativeDependencies = await loadNativeDependencies(this.capabilities, data.model, capabilityOptions);
    const nativeItems = [...nativeDependencies.dependsOn, ...nativeDependencies.usedBy];
    data = {
      ...data,
      nativeDependencies,
      evidence: [...(data.evidence || []), ...nativeItems.map(item => item.evidence)],
      relationships: [...(data.relationships || []), ...nativeItems.map(item => item.relationship)]
    };
    const timestamp = this.now();
    let cacheSource = "Salesforce Tooling API: Flow";
    if (detailSource === "METADATA") {
      cacheSource = "Salesforce Metadata API: readMetadata Flow";
    }
    if (detailSource === "INVENTORY") {
      cacheSource = "Salesforce REST Query API: FlowDefinitionView inventory-only";
    }
    await this.cacheStore.set(cacheKey, makeCacheEntry(data, {
      now: timestamp,
      orgId: this.orgId,
      source: cacheSource
    }));
    this.cacheKeys = this.cacheKeys.filter(key => key !== cacheKey);
    this.cacheKeys.push(cacheKey);
    if (this.cacheKeys.length > this.maxCachedFlows) {
      const expiredKey = this.cacheKeys.shift();
      if (expiredKey && expiredKey !== cacheKey) await this.cacheStore.remove(expiredKey);
    }
    return {...data, cacheState: "network", retrievedAt: timestamp};
  }
}

function withoutRawDiscoveryIdentifiers(diagnostics = {}) {
  const safeDiagnostics = {...diagnostics};
  delete safeDiagnostics.rawDefinitionIdentifiers;
  delete safeDiagnostics.rawVersionIdentifiers;
  delete safeDiagnostics.metadataIdentifiers;
  return safeDiagnostics;
}

async function discoverFlowPopulation(capabilities, options) {
  let flowDefinitionView = null;
  let tooling = null;
  let metadata = null;
  let flowDefinitionViewError = null;
  let toolingError = null;
  let metadataError = null;
  if (typeof capabilities.listFlowDefinitionViews === "function") {
    try {
      flowDefinitionView = await capabilities.listFlowDefinitionViews(options);
    } catch (error) {
      flowDefinitionViewError = error;
    }
  }
  const flowDefinitionViewCount = flowDefinitionView?.records?.length ?? 0;
  if (flowDefinitionViewCount > 0) {
    return {
      ...flowDefinitionView,
      records: flowDefinitionView.records,
      source: "Salesforce REST Query API: FlowDefinitionView",
      diagnostics: {
        ...(flowDefinitionView.diagnostics || {}),
        discoverySource: "FLOW_DEFINITION_VIEW",
        primarySource: "FlowDefinitionView (Salesforce Setup inventory)",
        fallbackSource: "Tooling API / Metadata API for selected Flow details",
        sourceReason: `The normal Query API returned ${flowDefinitionViewCount} Flow definitions, including Setup-visible installed and template definitions.`,
        flowDefinitionViewCount,
        flowDefinitionViewError: null,
        toolingNormalizedCount: null,
        metadataComponentCount: null,
        metadataManagedComponentCount: null,
        normalizedCount: flowDefinitionViewCount
      }
    };
  }
  try {
    tooling = await capabilities.listFlowDefinitions(options);
  } catch (error) {
    toolingError = error;
  }
  if (typeof capabilities.listFlowComponents === "function") {
    try {
      metadata = await capabilities.listFlowComponents(options);
    } catch (error) {
      metadataError = error;
    }
  }

  const toolingCount = tooling?.records?.length ?? 0;
  const metadataCount = metadata?.records?.length ?? 0;
  if (!tooling && (!metadata || metadataCount === 0)) {
    const error = toolingError || metadataError || flowDefinitionViewError
      || new Error("Salesforce returned no usable Flow discovery source.");
    error.discoveryDiagnostics = discoverySourceDiagnostics(tooling, metadata, toolingError, metadataError, "NONE", 0,
      flowDefinitionView, flowDefinitionViewError);
    throw error;
  }

  const useMetadata = metadataCount > toolingCount;
  const records = useMetadata
    ? mergeMetadataAndToolingFlows(metadata.records, tooling?.records || [])
    : (tooling?.records || metadata?.records || []);
  const discoverySource = useMetadata ? "METADATA" : (tooling ? "TOOLING" : "METADATA");
  const base = discoverySource === "METADATA" ? metadata : tooling;
  return {
    ...(base || {}),
    records,
    source: discoverySource === "METADATA"
      ? "Salesforce Metadata API: listMetadata Flow (Tooling enrichment when available)"
      : "Salesforce Tooling API: FlowDefinition + Flow",
    diagnostics: {
      ...(tooling?.diagnostics || {}),
      ...(metadata?.diagnostics || {}),
      ...discoverySourceDiagnostics(tooling, metadata, toolingError, metadataError, discoverySource, records.length,
        flowDefinitionView, flowDefinitionViewError),
      normalizedCount: records.length
    }
  };
}

function discoverySourceDiagnostics(tooling, metadata, toolingError, metadataError, discoverySource, normalizedCount,
  flowDefinitionView = null, flowDefinitionViewError = null) {
  const toolingCount = tooling?.records?.length;
  const metadataCount = metadata?.records?.length;
  const sourceReason = discoverySource === "METADATA"
    ? (toolingError
      ? `Tooling discovery failed; Metadata API returned ${metadataCount ?? 0} Flow components.`
      : `Metadata API returned ${metadataCount ?? 0} Flow components versus ${toolingCount ?? 0} Tooling definitions.`)
    : (metadataError
      ? `Metadata API listMetadata failed; Tooling returned ${toolingCount ?? 0} definitions.`
      : `Tooling returned ${toolingCount ?? 0} definitions versus ${metadataCount ?? 0} Metadata API Flow components.`);
  return {
    discoverySource,
    primarySource: discoverySource === "METADATA" ? "Metadata API" : (discoverySource === "TOOLING" ? "Tooling API" : "Unavailable"),
    fallbackSource: discoverySource === "METADATA" && tooling ? "Tooling API enrichment"
    : (discoverySource === "TOOLING" && (metadata || metadataError)
      ? `Metadata API comparison${metadataError ? " (failed)" : ""}` : "None"),
    sourceReason,
    toolingNormalizedCount: toolingCount ?? null,
    metadataComponentCount: metadataCount ?? metadata?.diagnostics?.metadataComponentCount ?? null,
    metadataHttpStatus: metadata?.diagnostics?.metadataHttpStatus ?? metadataError?.responseMeta?.status ?? null,
    metadataDurationMs: metadata?.diagnostics?.metadataDurationMs ?? metadataError?.responseMeta?.durationMs ?? null,
    metadataError: errorSummary(metadataError),
    toolingError: errorSummary(toolingError),
    flowDefinitionViewCount: flowDefinitionView?.records?.length ?? 0,
    flowDefinitionViewError: errorSummary(flowDefinitionViewError),
    normalizedCount
  };
}

function isSalesforceId(value) {
  return typeof value === "string" && /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(value);
}

function mergeMetadataAndToolingFlows(metadataRecords, toolingRecords) {
  const toolingByName = new Map(toolingRecords
    .filter(record => text(record.ApiName))
    .map(record => [text(record.ApiName).toLocaleLowerCase(), record]));
  const usedTooling = new Set();
  const records = metadataRecords.map(metadataRecord => {
    const key = text(metadataRecord.ApiName).toLocaleLowerCase();
    const toolingRecord = toolingByName.get(key);
    if (toolingRecord) usedTooling.add(key);
    return {
      ...metadataRecord,
      ...(toolingRecord || {}),
      MetadataFullName: metadataRecord.MetadataFullName,
      MetadataNamespacePrefix: metadataRecord.MetadataNamespacePrefix,
      MetadataComponentId: metadataRecord.MetadataComponentId,
      DiscoverySource: "METADATA"
    };
  });
  toolingRecords.forEach(record => {
    const key = text(record.ApiName).toLocaleLowerCase();
    if (!usedTooling.has(key)) records.push({...record, DiscoverySource: "TOOLING"});
  });
  return records.sort((a, b) => text(a.Label || a.ApiName).localeCompare(text(b.Label || b.ApiName)));
}

function metadataFlowVersion(fullName, metadataRecord, definition) {
  if (!metadataRecord) return null;
  return {
    Id: `metadata:${fullName}`,
    DefinitionId: text(definition?.DurableId),
    Definition: {DeveloperName: fullName},
    MasterLabel: text(metadataRecord.label) || text(definition?.Label),
    VersionNumber: null,
    Status: text(metadataRecord.status) || "unavailable",
    ProcessType: text(metadataRecord.processType) || "unavailable",
    Metadata: metadataRecord
  };
}

function errorSummary(error) {
  if (!error) return null;
  return `${error.category || error.name || "unknown"}: ${error.message || "Unknown error"}`;
}
