/**
 * Popup plumbing shared by Command, Intelligence, Monitor and Agent.
 *
 * The analysis engines are loaded with a dynamic import on first use, so the
 * popup opens as fast as before. One set of services per org, all on the
 * existing Salesforce connection (sfConn): no second login, no second API layer.
 */
let enginesPromise = null;
const servicesByHost = new Map();

export function loadEngines() {
  enginesPromise = enginesPromise || import("../shared/index.js");
  return enginesPromise;
}

/** Services for one org, created on first use. */
export async function servicesFor(sfHost, sfConn, apiVersion) {
  const engines = await loadEngines();
  if (!servicesByHost.has(sfHost)) {
    const cacheStore = new engines.CacheStore({backend: new engines.MemoryStorage()});
    // A forbidden source is shown as Unavailable in its own card; it must not mask the whole popup.
    const capabilities = new engines.SalesforceCapabilityLayer({sfConn, apiVersion, cacheStore, sfConnDefaults: {forbiddenBanner: false}});
    const userAccess = new engines.UserAccessService({capabilities, orgId: sfHost, cacheStore});
    const page = new engines.PageContextService({capabilities, userAccess, orgId: sfHost});
    servicesByHost.set(sfHost, {engines,
      capabilities,
      userAccess,
      page,
      command: new engines.CommandSearchService({capabilities, host: sfHost, pageService: page}),
      // Record edits carry the same optional headers as "Show all data" edits (Options > Rest Header).
      preview: new engines.RecordPreviewService({capabilities, host: sfHost, updateHeaders: updateHeaders()}),
      monitor: null,
      risks: null,
      cacheStore,
      explorer: null,
      investigations: null});
  }
  return servicesByHost.get(sfHost);
}

/**
 * Org Explorer 360 for one org: Metadata 360's engine, with Permission
 * Analysis shared with User Access 360 (one cache, so a "who can" answer is
 * never fetched twice) and Monitor only when Changes is shown.
 */
export async function explorerFor(sfHost, sfConn, apiVersion) {
  const services = await servicesFor(sfHost, sfConn, apiVersion);
  if (!services.explorer) {
    const {engines, capabilities, userAccess, page, cacheStore} = services;
    const metadata360 = new engines.Metadata360Service({capabilities,
      permissionService: userAccess.analysis,
      unusedService: new engines.UnusedMetadataService({capabilities, orgId: sfHost, cacheStore}),
      orgId: sfHost,
      cacheStore});
    services.explorer = new engines.OrgExplorerService({capabilities,
      metadata360,
      userAccess,
      pageService: page,
      monitor: () => monitorFor(sfHost, sfConn, apiVersion),
      host: sfHost});
  }
  return services.explorer;
}

/** Investigation Center for one org, on the explorer and User Access 360. */
export async function investigationsFor(sfHost, sfConn, apiVersion) {
  const services = await servicesFor(sfHost, sfConn, apiVersion);
  if (!services.investigations) {
    const explorer = await explorerFor(sfHost, sfConn, apiVersion);
    services.investigations = new services.engines.InvestigationService({explorer,
      userAccess: services.userAccess,
      capabilities: services.capabilities});
  }
  return services.investigations;
}

function updateHeaders() {
  try {
    const value = JSON.parse(localStorage.getItem("createUpdateRestCalloutHeaders") || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** The org risk overview (Intelligence), on the same Monitor sources. */
export async function risksFor(sfHost, sfConn, apiVersion) {
  const services = await servicesFor(sfHost, sfConn, apiVersion);
  if (!services.risks) {
    const monitor = await monitorFor(sfHost, sfConn, apiVersion);
    services.risks = new services.engines.RiskOverviewService({capabilities: services.capabilities, monitor, host: sfHost});
  }
  return services.risks;
}

/** Monitor for one org, with this browser's Likely Unused history when available. */
export async function monitorFor(sfHost, sfConn, apiVersion) {
  const services = await servicesFor(sfHost, sfConn, apiVersion);
  if (!services.monitor) {
    const {engines} = services;
    let repository = null;
    try {
      const store = new engines.NativeIDBStore({name: "sfir_intelligence", version: 1, stores: engines.DEFAULT_INTELLIGENCE_STORES});
      repository = await new engines.IntelligenceRepository({store}).open();
    } catch {
      repository = null;
    }
    let tracker = null;
    try {
      const snapshots = await new engines.NativeIDBStore(engines.SNAPSHOT_DB).open();
      tracker = new engines.ChangeTracker({capabilities: services.capabilities, store: snapshots, host: sfHost});
    } catch {
      tracker = null;
    }
    services.monitor = services.monitor || new engines.MonitorService({capabilities: services.capabilities, host: sfHost, repository, tracker});
  }
  return services.monitor;
}

/** Per-tab UI state (last section, drafts): survives page navigation, never required. */
export const sessionState = {
  get(key, fallback = null) {
    try {
      const value = sessionStorage.getItem(`sfiai.${key}`);
      return value == null ? fallback : JSON.parse(value);
    } catch {
      return fallback;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(`sfiai.${key}`, JSON.stringify(value));
    } catch {
      // Storage can be unavailable (private windows, blocked site data); the UI works without it.
    }
  }
};

/** Per-org list in this browser (Command's recent items). */
export const localList = {
  get(key) {
    try {
      const value = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  },
  set(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Not remembered this time; nothing depends on it.
    }
  }
};
