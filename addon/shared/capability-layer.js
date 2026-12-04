/**
 * @file Salesforce Capability Layer.
 *
 * A thin, stable abstraction ON TOP of the existing `sfConn` transport. It
 * deliberately contains NO authentication logic and NO second connection
 * implementation: every call routes through `sfConn` (optionally mediated by a
 * RequestPlanner for dedupe/concurrency/cache/retry).
 *
 * Feature services consume this layer; they never call `sfConn`, `fetch` or
 * `XMLHttpRequest` directly.
 *
 * Capabilities implemented for Phase 1 (only what future features need):
 *   - session/auth state (passthrough to sfConn)
 *   - REST requests
 *   - SOQL queries (normal + Tooling, optional pagination)
 *   - GraphQL (thin REST wrapper)
 *   - Metadata API (SOAP, passthrough to sfConn.soap)
 * Streaming is deliberately NOT implemented here (event-monitor already speaks
 * CometD directly and no Phase 2-5 feature needs it through this core).
 */

import {RequestPlanner, DEFAULT_PLANNER_LIMITS} from "./request-planner.js";
import {normalizeRestError, normalizeSoapError, ERROR_CATEGORIES, SalesforceError} from "./errors.js";

/** Capabilities this layer exposes. */
export const CAPABILITIES = Object.freeze({
  REST: "rest",
  QUERY: "query",
  GRAPHQL: "graphql",
  METADATA: "metadata",
  SESSION: "session"
});

/** Options consumed by the planner, never forwarded to sfConn. */
const PLANNER_ONLY_KEYS = new Set([
  "key", "cacheKey", "cacheStore", "maxAgeMs", "retryable", "useBudget", "forceRefresh", "signal"
]);

const SAFE_RETRY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const SAFE_METADATA_RETRY_METHODS = new Set([
  "describeMetadata", "readMetadata", "listMetadata", "checkRetrieveStatus", "checkDeployStatus"
]);

// Permissions* fields per PermissionSet query: keeps the GET URL well under
// Salesforce's limit even with 200 Ids in the same statement.
/** The suffixes of custom objects' API names (custom objects and settings, metadata types, events, external and big objects). */
const CUSTOM_SUFFIX = /__(?:c|mdt|e|x|b)$/i;

/** A custom field's API name from its Tooling DeveloperName, which has neither the namespace nor __c. */
export function customFieldApiName(developerName, namespace = null) {
  const name = String(developerName || "");
  if (!name || /__c$/i.test(name)) return name || null;
  return `${namespace && !name.startsWith(`${namespace}__`) ? `${namespace}__` : ""}${name}__c`;
}

const SYSTEM_PERMISSION_FIELD_CHUNK = 80;
const MAX_SYSTEM_PERMISSION_FIELDS = 3000;

const USER_SEARCH_FIELDS = Object.freeze([
  "Name", "Username", "Email", "Alias", "FederationIdentifier", "Profile.Name", "UserRole.Name", "Profile.UserLicense.Name"
]);
const USER_LIST_FIELDS = "Id, Name, FirstName, LastName, Username, Email, Alias, FederationIdentifier, IsActive, UserType, "
  + "ProfileId, Profile.Name, Profile.UserLicense.Name, UserRoleId, UserRole.Name, LastLoginDate";
const USER_IDENTITY_FIELDS = `${USER_LIST_FIELDS}, CommunityNickname, ManagerId, Manager.Name, Department, Title, `
  + "CompanyName, Division, LocaleSidKey, LanguageLocaleKey, TimeZoneSidKey, EmailEncodingKey, CreatedDate, "
  + "CreatedBy.Name, LastModifiedDate, LastModifiedBy.Name";
const USER_IDENTITY_OPTIONAL_FIELDS = "LastPasswordChangeDate, Profile.UserType, UserRole.DeveloperName";

// Allowlisted name lookups for SetupEntityAccess targets. The Id list is
// appended by the caller: every entry ends with the Id column name.
const SETUP_ENTITY_QUERIES = Object.freeze({
  ApexClass: Object.freeze([
    "SELECT Id, Name, NamespacePrefix, Status FROM ApexClass WHERE Id",
    "SELECT Id, Name, NamespacePrefix FROM ApexClass WHERE Id"
  ]),
  ApexPage: Object.freeze([
    "SELECT Id, Name, MasterLabel, NamespacePrefix FROM ApexPage WHERE Id",
    "SELECT Id, Name, NamespacePrefix FROM ApexPage WHERE Id"
  ]),
  FlowDefinition: Object.freeze([
    "SELECT DurableId, ApiName, Label, ProcessType, TriggerType, IsActive, ActiveVersionId, LatestVersionId, "
      + "NamespacePrefix, LastModifiedDate FROM FlowDefinitionView WHERE DurableId",
    "SELECT DurableId, ApiName, Label, ProcessType, IsActive, ActiveVersionId, LatestVersionId FROM FlowDefinitionView WHERE DurableId"
  ]),
  TabSet: Object.freeze([
    "SELECT DurableId, DeveloperName, Label, NamespacePrefix, UiType FROM AppDefinition WHERE DurableId",
    "SELECT DurableId, DeveloperName, Label FROM AppDefinition WHERE DurableId"
  ]),
  CustomPermission: Object.freeze([
    "SELECT Id, DeveloperName, MasterLabel, NamespacePrefix FROM CustomPermission WHERE Id",
    "SELECT Id, DeveloperName, MasterLabel FROM CustomPermission WHERE Id"
  ]),
  ConnectedApplication: Object.freeze([
    "SELECT Id, Name FROM ConnectedApplication WHERE Id"
  ])
});

// One flow's description in FlowDefinitionView, from the most to the fewest fields, for orgs and API
// versions that lack some of them (RecordTriggerType, InstalledPackageName...).
const FLOW_DETAIL_FIELDS = Object.freeze([
  "DurableId, ApiName, Label, Description, ProcessType, TriggerType, RecordTriggerType, TriggerObjectOrEventLabel, NamespacePrefix, "
    + "InstalledPackageName, ManageableState, IsTemplate, ActiveVersionId, LatestVersionId, VersionNumber, IsActive, LastModifiedDate, LastModifiedBy",
  "DurableId, ApiName, Label, Description, ProcessType, TriggerType, TriggerObjectOrEventLabel, NamespacePrefix, ManageableState, IsTemplate, "
    + "ActiveVersionId, LatestVersionId, VersionNumber, IsActive, LastModifiedDate, LastModifiedBy",
  "DurableId, ApiName, Label, ProcessType, TriggerType, TriggerObjectOrEventLabel, NamespacePrefix, ActiveVersionId, LatestVersionId, VersionNumber, IsActive",
  "DurableId, ApiName, Label, ActiveVersionId, LatestVersionId, IsActive"
]);

// Standard objects with an observable share table: object -> share table,
// parent field and access-level field. Custom objects use <Object>__Share.
const STANDARD_SHARE_TABLES = Object.freeze({
  Account: Object.freeze({object: "AccountShare", parentField: "AccountId", levelField: "AccountAccessLevel"}),
  Opportunity: Object.freeze({object: "OpportunityShare", parentField: "OpportunityId", levelField: "OpportunityAccessLevel"}),
  Case: Object.freeze({object: "CaseShare", parentField: "CaseId", levelField: "CaseAccessLevel"}),
  Lead: Object.freeze({object: "LeadShare", parentField: "LeadId", levelField: "LeadAccessLevel"}),
  Contact: Object.freeze({object: "ContactShare", parentField: "ContactId", levelField: "ContactAccessLevel"})
});

const SUPPORTED_SYSTEM_PERMISSION_FIELDS = new Set([
  "PermissionsModifyAllData",
  "PermissionsViewAllData",
  "PermissionsManageUsers",
  "PermissionsCustomizeApplication",
  "PermissionsApiEnabled"
]);

export const METADATA_360_SEARCH_TYPES = Object.freeze([
  "Flow", "ApexClass", "ApexTrigger", "CustomObject", "CustomField", "ValidationRule", "Layout",
  "PermissionSet", "Profile", "User", "RecordType", "LightningWebComponent", "AuraComponent",
  "EmailTemplate", "CustomLabel", "StaticResource", "ApexPage", "ApexComponent"
]);
const METADATA_360_SEARCH_TYPE_SET = new Set(METADATA_360_SEARCH_TYPES);

// Match REST Explorer's proven normal-API GET path. Flow Intelligence consumes
// parsed JSON instead of the raw XHR because the capability layer owns
// pagination and response normalization.
const SFCONN_QUERY_OPTIONS = Object.freeze({
  method: "GET",
  api: "normal",
  responseType: "json",
  useCache: false
});

/**
 * Salesforce capability layer.
 *
 * @param {Object} deps
 * @param {Object} deps.sfConn - The existing connector (sfConn from inspector.js).
 *   Required. Never replaced or duplicated.
 * @param {string} [deps.apiVersion] - APIVersion for URL building. When omitted,
 *   `deps.sfConn.apiVersion` is used, else a defensive default.
 * @param {RequestPlanner|null} [deps.planner] - Optional shared planner.
 * @param {Object|null} [deps.cacheStore] - Optional default CacheStore used when
 *   calls pass `cacheKey` without their own `cacheStore`.
 */
export class SalesforceCapabilityLayer {
  constructor({sfConn = null, apiVersion = null, planner = null, cacheStore = null, diagnostic = null, sfConnDefaults = {}} = {}) {
    if (!sfConn) {
      throw new TypeError("SalesforceCapabilityLayer requires sfConn (the existing connector)");
    }
    this.sfConn = sfConn;
    this.apiVersion = apiVersion || sfConn.apiVersion || "66.0";
    this.planner = planner || new RequestPlanner(DEFAULT_PLANNER_LIMITS);
    this.defaultCacheStore = cacheStore || null;
    this.diagnostic = typeof diagnostic === "function" ? diagnostic : null;
    // Transport options every call carries unless it sets its own (e.g. {forbiddenBanner: false}).
    this.sfConnDefaults = Object.freeze({...sfConnDefaults});
    // Remember the smallest successful optional-field profile for this org so
    // subsequent calls do not keep sending a query the org has already
    // rejected. Profiles never mask auth/permission failures.
    this.toolingQueryProfiles = new Map();
  }

  /** True when the underlying transport is present. */
  get isAvailable() {
    return Boolean(this.sfConn);
  }

  /** Current session state (never captures the token value). */
  get sessionState() {
    return {
      hostname: this.sfConn.instanceHostname ?? null,
      hasSession: Boolean(this.sfConn.sessionId)
    };
  }

  /** Capabilities exposed (for feature-service discovery). */
  capabilities() {
    return Object.values(CAPABILITIES);
  }

  /**
   * Ensure a session is established for `sfHost`. Passthrough to sfConn
   * (never re-implements auth).
   */
  async getSession(sfHost) {
    return this.planner.plan({
      key: `session:${sfHost}`,
      retryable: false,
      useBudget: false,
      execute: () => this.sfConn.getSession(sfHost)
    }).then(result => result.data);
  }

  /**
   * REST request. All sfConn.rest options are passed through except
   * planner-only keys (key/cacheKey/retryable/...).
   *
   * @param {string} url - Absolute or relative REST URL.
   * @param {Object} [options] - sfConn.rest options + planner options.
   * @returns {Promise<*>} Normalized data (cached or network).
   */
  rest(url, options = {}) {
    const {
      cacheKey = null,
      cacheStore = this.defaultCacheStore,
      maxAgeMs = null,
      retryable = false,
      useBudget = true,
      forceRefresh = false,
      signal = null
    } = options;

    const sfConnOptions = {};
    for (const [key, value] of Object.entries(options)) {
      if (!PLANNER_ONLY_KEYS.has(key)) {
        sfConnOptions[key] = value;
      }
    }

    const method = (options.method || "GET").toUpperCase();
    return this.planner.plan({
      key: options.key || `rest:${method}:${url}`,
      cacheKey,
      cacheStore,
      maxAgeMs,
      retryable: retryable && SAFE_RETRY_METHODS.has(method),
      useBudget,
      forceRefresh,
      signal,
      execute: () => this._executeRest(url, sfConnOptions)
    }).then(result => result.data);
  }
  /**
   * SOQL query against the REST query resource (normal or Tooling API).
   *
   * @param {string} soql - The SOQL statement.
   * @param {Object} [options]
   * @param {boolean} [options.tooling] - Query the Tooling API when true.
   * @param {boolean} [options.allPages] - Follow nextRecordsUrl until `done`
   *   and aggregate all records (use with care; bounded by planner budget).
   * @param {Object} [options] - forwarded planner options (key/cacheKey/retryable/...).
   * @returns {Promise<Object>} {records, totalSize, done, nextRecordsUrl, ...}
   */
  query(soql, options = {}) {
    const {tooling = false, allPages = false, ...plannerOptions} = options;
    const base = `/services/data/v${this.apiVersion}/${tooling ? "tooling/" : ""}query/?q=${encodeURIComponent(soql)}`;

    return this.planner.plan({
      key: plannerOptions.key || `query:${tooling ? "tooling" : "normal"}:${soql}`,
      cacheKey: plannerOptions.cacheKey ?? null,
      cacheStore: plannerOptions.cacheStore ?? this.defaultCacheStore,
      maxAgeMs: plannerOptions.maxAgeMs ?? null,
      retryable: plannerOptions.retryable ?? false,
      useBudget: plannerOptions.useBudget ?? true,
      forceRefresh: plannerOptions.forceRefresh ?? false,
      signal: plannerOptions.signal ?? null,
      execute: async () => {
        const firstResponse = await this._executeRestWithMeta(base, SFCONN_QUERY_OPTIONS);
        const first = firstResponse.data;
        const responseDiagnostics = {
          httpStatuses: firstResponse.meta.status == null ? [] : [firstResponse.meta.status],
          durationMs: Number(firstResponse.meta.durationMs) || 0,
          pages: [queryPageDiagnostic(first, 1, firstResponse.meta)]
        };
        if (!allPages) return first;
        if (first.done) {
          return {...first, pageCount: 1, responseDiagnostics};
        }
        if (!first.nextRecordsUrl) {
          throw paginationError("Salesforce returned an incomplete query page without nextRecordsUrl.", base);
        }
        const records = [...(first.records || [])];
        let next = first.nextRecordsUrl;
        let pageCount = 1;
        const followedUrls = new Set();
        while (next) {
          if (followedUrls.has(next)) {
            throw paginationError("Salesforce returned a repeated nextRecordsUrl; pagination was stopped safely.", next);
          }
          followedUrls.add(next);
          const pageResponse = await this._executeRestWithMeta(next, SFCONN_QUERY_OPTIONS);
          const page = pageResponse.data;
          if (pageResponse.meta.status != null) responseDiagnostics.httpStatuses.push(pageResponse.meta.status);
          responseDiagnostics.durationMs += Number(pageResponse.meta.durationMs) || 0;
          responseDiagnostics.pages.push(queryPageDiagnostic(page, pageCount + 1, pageResponse.meta));
          records.push(...(page.records || []));
          pageCount += 1;
          if (page.done) {
            next = null;
          } else if (page.nextRecordsUrl) {
            next = page.nextRecordsUrl;
          } else {
            throw paginationError("Salesforce returned an incomplete query page without nextRecordsUrl.", next);
          }
        }
        return {...first,
          records,
          totalSize: first.totalSize ?? records.length,
          done: true,
          nextRecordsUrl: null,
          pageCount,
          responseDiagnostics};
      }
    }).then(result => result.data);
  }

  /**
   * GraphQL request (thin REST wrapper; body {query, [variables], [operationName]}).
   */
  graphql(queryString, {variables = null, operationName = null, ...plannerOptions} = {}) {
    if (typeof queryString !== "string" || queryString === "") {
      throw new TypeError("GraphQL query string is required");
    }
    const body = {query: queryString};
    if (variables != null) {
      body.variables = variables;
    }
    if (operationName != null) {
      body.operationName = operationName;
    }
    return this.rest(
      `/services/data/v${this.apiVersion}/graphql`,
      {
        method: "POST",
        body,
        key: plannerOptions.key || `graphql:${operationName || ""}:${queryString}:${JSON.stringify(variables)}`,
        retryable: false /* mutations are non-idempotent by default */
      }
    );
  }

  /** Query the Tooling API through the shared query/planner path. */
  queryTooling(soql, options = {}) {
    return this.query(soql, {...options, tooling: true});
  }

  /**
   * Execute progressively smaller Tooling queries when an optional field is
   * unavailable in an org/API. Authentication, authorization and other
   * failures are never converted into schema fallbacks.
   */
  async _queryToolingWithFieldFallback(queries, options = {}, keyPrefix = "tooling-fallback", profileKey = keyPrefix) {
    return this._queryWithFieldFallback(queries, options, keyPrefix, `tooling:${profileKey}`, true);
  }

  /**
   * Execute progressively smaller normal Query API requests for standard
   * read-only objects such as FlowDefinitionView.
   */
  async _queryNormalWithFieldFallback(queries, options = {}, keyPrefix = "query-fallback", profileKey = keyPrefix) {
    return this._queryWithFieldFallback(queries, options, keyPrefix, `normal:${profileKey}`, false);
  }

  async _queryWithFieldFallback(queries, options, keyPrefix, profileKey, tooling) {
    const {key: suppliedKey = null, ...queryOptions} = options;
    let lastError = null;
    const firstProfile = Math.min(this.toolingQueryProfiles.get(profileKey) || 0, queries.length - 1);
    for (let index = firstProfile; index < queries.length; index += 1) {
      try {
        const result = await this.query(queries[index], {
          ...queryOptions,
          tooling,
          key: `${suppliedKey || keyPrefix}:${index}`
        });
        this.toolingQueryProfiles.set(profileKey, index);
        return {...result, queryProfile: index, soql: queries[index]};
      } catch (error) {
        lastError = error;
        if (!isUnsupportedFieldError(error) || index === queries.length - 1) throw error;
      }
    }
    throw lastError;
  }

  /**
   * Retrieve one definition summary. FlowDefinition contributes only fields
   * already used elsewhere in the extension; Flow rows determine latest.
   */
  async getFlowDefinition(flowDefinitionId, options = {}) {
    const id = requireSalesforceId(flowDefinitionId, "flowDefinitionId");
    let definition = null;
    try {
      const result = await this.queryTooling(
        `SELECT Id, DeveloperName, ActiveVersionId FROM FlowDefinition WHERE Id = '${id}'`,
        {...options, key: options.key || `flow-definition:${id}`}
      );
      definition = result.records?.[0] || null;
    } catch (error) {
      if (!isSchemaCompatibilityError(error)) throw error;
    }
    const versions = await this._queryFlowVersionSummaries(
      `WHERE DefinitionId = '${id}'`, {...options, allPages: true}, `flow-definition-versions:${id}`
    );
    return buildFlowDefinitionSummaries(definition ? [definition] : [], versions.records || [], 1).records[0] || null;
  }

  /**
   * List lightweight Flow versions for the picker. This deliberately reuses
   * the Tooling Flow query shape already used by Dependencies Explorer and
   * does not retrieve Metadata bodies.
   */
  async listFlowVersions({limit = null, ...options} = {}) {
    if (limit != null && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      throw new TypeError("limit must be between 1 and 200");
    }
    const result = await this._queryFlowVersionSummaries(
      "", {...options, allPages: true}, `flow-versions:${limit ?? "all"}`
    );
    return {
      ...result,
      records: result.records || [],
      source: "Flow",
      limitations: result.queryProfile > 0
        ? "One or more optional Flow fields are not exposed by this org/API; unavailable values are shown explicitly."
        : null
    };
  }

  /**
   * Normalize lightweight Flow version rows into definition summaries. The
   * version query is paginated before the definition limit is applied so one
   * highly-versioned Flow cannot crowd other definitions out of the picker.
   * Flow metadata bodies are intentionally not selected here.
   */
  async listFlowDefinitions({limit = null, ...options} = {}) {
    if (limit != null && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      throw new TypeError("limit must be between 1 and 200");
    }
    let definitions = {records: [], queryProfile: null};
    let definitionLimitation = null;
    try {
      definitions = await this._queryFlowDefinitionSummaries({...options, allPages: true});
    } catch (error) {
      if (!isSchemaCompatibilityError(error)) throw error;
      definitionLimitation = "FlowDefinition list metadata is unavailable in this org/API; labels and package state fall back to fields exposed by Flow.";
    }
    const versions = await this.listFlowVersions({limit, ...options});
    const limitations = [definitionLimitation, versions.limitations].filter(Boolean).join(" ") || null;
    const response = buildFlowDefinitionSummaries(definitions.records || [], versions.records || [], limit, {
      source: definitions.records?.length ? "FlowDefinition + Flow" : versions.source,
      definitionQueryProfile: definitions.queryProfile,
      queryProfile: versions.queryProfile,
      limitations,
      totalVersionCount: versions.totalSize ?? versions.records?.length ?? 0
    });
    const diagnostics = {
      endpoint: `/services/data/v${this.apiVersion}/tooling/query`,
      hostname: this.sfConn.instanceHostname ?? null,
      apiVersion: this.apiVersion,
      transport: "sfConn.rest",
      method: SFCONN_QUERY_OPTIONS.method,
      apiMode: SFCONN_QUERY_OPTIONS.api,
      responseType: SFCONN_QUERY_OPTIONS.responseType,
      cacheBuster: SFCONN_QUERY_OPTIONS.useCache,
      rawResponse: false,
      requestedDefinitionLimit: limit,
      definitionObject: "FlowDefinition",
      definitionSoql: definitions.soql || null,
      definitionQueryProfile: definitions.queryProfile ?? null,
      rawDefinitionCount: definitions.records?.length ?? 0,
      definitionTotalSize: definitions.totalSize ?? definitions.records?.length ?? 0,
      definitionPageCount: definitions.pageCount ?? 1,
      definitionPages: definitions.responseDiagnostics?.pages || [],
      versionObject: "Flow",
      versionSoql: versions.soql || null,
      versionQueryProfile: versions.queryProfile ?? null,
      rawVersionCount: versions.records?.length ?? 0,
      versionTotalSize: versions.totalSize ?? versions.records?.length ?? 0,
      versionPageCount: versions.pageCount ?? 1,
      versionPages: versions.responseDiagnostics?.pages || [],
      normalizedCount: response.records.length,
      httpStatuses: [...new Set([
        ...(definitions.responseDiagnostics?.httpStatuses || []),
        ...(versions.responseDiagnostics?.httpStatuses || [])
      ])],
      requestDurationMs: (definitions.responseDiagnostics?.durationMs || 0)
        + (versions.responseDiagnostics?.durationMs || 0),
      rawDefinitionIdentifiers: (definitions.records || []).map(flowDefinitionDiagnostic),
      rawVersionIdentifiers: (versions.records || []).map(flowVersionDiagnostic)
    };
    if (this.diagnostic) {
      this._emitDiagnostic("flow-discovery", {
        ...diagnostics,
        rawDefinitions: diagnostics.rawDefinitionIdentifiers,
        rawVersions: diagnostics.rawVersionIdentifiers,
        normalizedFlows: response.records.map(normalizedFlowDiagnostic)
      });
    }
    return {...response, diagnostics};
  }

  /**
   * List the Setup-equivalent Flow definition inventory. FlowDefinitionView is
   * a standard Query API object (not a Tooling object) and includes installed,
   * namespaced and template definitions that Tooling Flow/FlowDefinition and
   * Metadata listMetadata can legitimately omit.
   */
  async listFlowDefinitionViews({limit = null, ...options} = {}) {
    if (limit != null && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      throw new TypeError("limit must be between 1 and 200");
    }
    const result = await this._queryNormalWithFieldFallback(
      [
        "SELECT DurableId, ApiName, Label, ProcessType, TriggerType, TriggerObjectOrEventLabel, NamespacePrefix, "
          + "ActiveVersionId, LatestVersionId, VersionNumber, IsActive, IsTemplate, ManageableState "
          + "FROM FlowDefinitionView ORDER BY Label, ApiName",
        "SELECT DurableId, ApiName, Label, ProcessType, TriggerType, NamespacePrefix, ActiveVersionId, "
          + "LatestVersionId, VersionNumber, IsActive, ManageableState FROM FlowDefinitionView ORDER BY Label, ApiName",
        "SELECT DurableId, ApiName, Label, ProcessType, ActiveVersionId, LatestVersionId, VersionNumber, IsActive "
          + "FROM FlowDefinitionView ORDER BY Label, ApiName",
        "SELECT DurableId, ApiName, Label, ActiveVersionId, LatestVersionId "
          + "FROM FlowDefinitionView ORDER BY Label, ApiName"
      ],
      {...options, allPages: true},
      `flow-definition-view-list:${limit ?? "all"}`,
      "flow-definition-view-list"
    );
    const response = buildFlowDefinitionViewSummaries(result.records || [], limit, {
      queryProfile: result.queryProfile,
      limitations: result.queryProfile > 0
        ? "One or more optional FlowDefinitionView fields are unavailable in this org/API; the complete identity list is retained and missing values are shown explicitly."
        : null
    });
    const diagnostics = {
      endpoint: `/services/data/v${this.apiVersion}/query`,
      hostname: this.sfConn.instanceHostname ?? null,
      apiVersion: this.apiVersion,
      transport: "sfConn.rest",
      method: SFCONN_QUERY_OPTIONS.method,
      apiMode: SFCONN_QUERY_OPTIONS.api,
      responseType: SFCONN_QUERY_OPTIONS.responseType,
      cacheBuster: SFCONN_QUERY_OPTIONS.useCache,
      rawResponse: false,
      requestedDefinitionLimit: limit,
      definitionObject: "FlowDefinitionView",
      definitionSoql: result.soql || null,
      definitionQueryProfile: result.queryProfile ?? null,
      rawDefinitionCount: result.records?.length ?? 0,
      definitionTotalSize: result.totalSize ?? result.records?.length ?? 0,
      definitionPageCount: result.pageCount ?? 1,
      definitionPages: result.responseDiagnostics?.pages || [],
      flowDefinitionViewCount: result.records?.length ?? 0,
      flowDefinitionViewTotalSize: result.totalSize ?? result.records?.length ?? 0,
      flowDefinitionViewManagedCount: (result.records || [])
        .filter(record => record.ManageableState && record.ManageableState !== "unmanaged").length,
      flowDefinitionViewTemplateCount: (result.records || []).filter(record => record.IsTemplate === true).length,
      flowDefinitionViewPageCount: result.pageCount ?? 1,
      flowDefinitionViewPages: result.responseDiagnostics?.pages || [],
      versionObject: null,
      versionSoql: null,
      versionQueryProfile: null,
      rawVersionCount: null,
      versionTotalSize: null,
      versionPageCount: null,
      versionPages: [],
      normalizedCount: response.records.length,
      httpStatuses: result.responseDiagnostics?.httpStatuses || [],
      requestDurationMs: result.responseDiagnostics?.durationMs || 0,
      rawDefinitionIdentifiers: (result.records || []).map(flowDefinitionViewDiagnostic),
      rawVersionIdentifiers: []
    };
    if (this.diagnostic) {
      this._emitDiagnostic("flow-discovery", {
        ...diagnostics,
        rawDefinitions: diagnostics.rawDefinitionIdentifiers,
        rawVersions: [],
        normalizedFlows: response.records.map(normalizedFlowDiagnostic)
      });
    }
    return {...response, diagnostics};
  }

  _emitDiagnostic(event, payload) {
    if (!this.diagnostic) return;
    try {
      this.diagnostic(event, payload);
    } catch {
      // Development diagnostics must never interrupt Salesforce retrieval.
    }
  }

  /** Query the supported lightweight FlowDefinition fields; never retrieves Metadata. */
  _queryFlowDefinitionSummaries(options = {}) {
    return this._queryToolingWithFieldFallback(
      [
        "SELECT Id, DeveloperName, MasterLabel, ManageableState, ActiveVersionId, LatestVersionId "
          + "FROM FlowDefinition ORDER BY DeveloperName",
        "SELECT Id, DeveloperName, MasterLabel, ActiveVersionId, LatestVersionId "
          + "FROM FlowDefinition ORDER BY DeveloperName",
        "SELECT Id, DeveloperName, MasterLabel, ActiveVersionId FROM FlowDefinition ORDER BY DeveloperName",
        "SELECT Id, DeveloperName, ActiveVersionId FROM FlowDefinition ORDER BY DeveloperName"
      ],
      options,
      "flow-definition-list",
      "flow-definition-list"
    );
  }

  /** Retrieve lightweight summaries for explicitly selected Flow version IDs. */
  getFlowVersionSummaries(flowIds, options = {}) {
    const ids = requireSalesforceIds(flowIds, "flowIds");
    return this._queryFlowVersionSummaries(
      `WHERE Id IN (${toSoqlIdList(ids)})`, {...options, rowLimit: ids.length},
      `flow-version-summaries:${ids.join(",")}`
    );
  }

  _queryFlowVersionSummaries(where, options, keyPrefix) {
    const {rowLimit = null, ...queryOptions} = options;
    const limitClause = rowLimit == null ? "" : ` LIMIT ${rowLimit}`;
    return this._queryToolingWithFieldFallback(
      [
        "SELECT Id, DefinitionId, Definition.DeveloperName, MasterLabel, ManageableState, VersionNumber, Status, ProcessType "
          + `FROM Flow ${where} ORDER BY Definition.DeveloperName, VersionNumber DESC${limitClause}`,
        "SELECT Id, DefinitionId, Definition.DeveloperName, MasterLabel, VersionNumber, Status, ProcessType "
          + `FROM Flow ${where} ORDER BY Definition.DeveloperName, VersionNumber DESC${limitClause}`,
        "SELECT Id, Definition.DeveloperName, MasterLabel, VersionNumber, Status, ProcessType "
          + `FROM Flow ${where} ORDER BY Definition.DeveloperName, VersionNumber DESC${limitClause}`,
        "SELECT Id, DefinitionId, Definition.DeveloperName, VersionNumber, Status, ProcessType "
          + `FROM Flow ${where} ORDER BY Definition.DeveloperName, VersionNumber DESC${limitClause}`,
        "SELECT Id, DefinitionId, Definition.DeveloperName, VersionNumber, Status "
          + `FROM Flow ${where} ORDER BY Definition.DeveloperName, VersionNumber DESC${limitClause}`,
        "SELECT Id, Definition.DeveloperName, VersionNumber, Status "
          + `FROM Flow ${where} ORDER BY Definition.DeveloperName, VersionNumber DESC${limitClause}`
      ],
      queryOptions,
      keyPrefix,
      "flow-version-summary"
    );
  }

  /** Retrieve one selected Flow version and its Salesforce-supplied Metadata. */
  getFlowVersion(flowId, options = {}) {
    const id = requireSalesforceId(flowId, "flowId");
    return this._queryToolingWithFieldFallback(
      [
        `SELECT Id, DefinitionId, Definition.DeveloperName, MasterLabel, VersionNumber, Status, ProcessType, Metadata FROM Flow WHERE Id = '${id}'`,
        `SELECT Id, DefinitionId, Definition.DeveloperName, VersionNumber, Status, ProcessType, Metadata FROM Flow WHERE Id = '${id}'`,
        `SELECT Id, DefinitionId, VersionNumber, Status, Metadata FROM Flow WHERE Id = '${id}'`,
        `SELECT Id, VersionNumber, Status, Metadata FROM Flow WHERE Id = '${id}'`
      ],
      options,
      `flow-version:${id}`,
      "flow-version-detail"
    ).then(result => result.records?.[0] || null);
  }

  /**
   * List lightweight Flow component identities through the existing Metadata
   * API path used by Download Metadata. listMetadata returns FileProperties;
   * it does not retrieve any Flow XML/body.
   */
  async listFlowComponents(options = {}) {
    const responseMeta = {};
    const result = await this.metadata(
      "listMetadata",
      {queries: {type: "Flow"}},
      {
        key: options.key || "metadata:listMetadata:Flow",
        retryable: options.retryable ?? true,
        responseMeta
      }
    );
    const fileProperties = (Array.isArray(result) ? result : (result ? [result] : []))
      .filter(item => item && (!item.type || item.type === "Flow") && typeof item.fullName === "string" && item.fullName.trim());
    const records = [...new Map(fileProperties.map(item => {
      const fullName = item.fullName.trim();
      return [fullName, {
        DurableId: null,
        ApiName: fullName,
        Label: null,
        PackageState: item.manageableState ?? null,
        ActiveVersionId: null,
        ActiveVersionNumber: null,
        LatestVersionId: `metadata:${fullName}`,
        LatestVersionNumber: null,
        Status: "unavailable",
        ProcessType: "unavailable",
        TriggerType: "unavailable",
        TriggerObjectOrEventLabel: "unavailable",
        MetadataFullName: fullName,
        MetadataNamespacePrefix: item.namespacePrefix ?? null,
        MetadataComponentId: item.id ?? null,
        DiscoverySource: "METADATA"
      }];
    })).values()].sort((a, b) => a.ApiName.localeCompare(b.ApiName));
    return {
      records,
      source: "Metadata API",
      diagnostics: {
        metadataOperation: "listMetadata",
        metadataType: "Flow",
        metadataEndpoint: `/services/Soap/m/${this.apiVersion}`,
        metadataHttpStatus: responseMeta.status ?? null,
        metadataDurationMs: Number(responseMeta.durationMs) || 0,
        metadataComponentCount: records.length,
        metadataManagedComponentCount: records.filter(record => record.MetadataNamespacePrefix).length,
        metadataIdentifiers: records.map(record => ({
          id: record.MetadataComponentId,
          label: null,
          apiName: record.ApiName,
          namespacePrefix: record.MetadataNamespacePrefix
        }))
      }
    };
  }

  /** Retrieve one selected Flow definition through Metadata readMetadata. */
  async getFlowComponent(fullName, options = {}) {
    const name = requireMetadataFullName(fullName, "fullName");
    const result = await this.metadata(
      "readMetadata",
      {type: "Flow", fullNames: [name]},
      {key: options.key || `metadata:readMetadata:Flow:${name}`, retryable: options.retryable ?? true}
    );
    const records = result?.records == null ? [] : (Array.isArray(result.records) ? result.records : [result.records]);
    return records.find(record => record?.fullName === name) || records[0] || null;
  }

  /**
   * Lightweight inventories used by Likely Unused Metadata. These contracts
   * deliberately omit source/Metadata bodies; deep inspection is lazy.
   */
  async listCustomFields(options = {}) {
    const result = await this._queryToolingWithFieldFallback([
      "SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId, ManageableState FROM CustomField ORDER BY DeveloperName",
      "SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId FROM CustomField ORDER BY DeveloperName",
      "SELECT Id, DeveloperName, TableEnumOrId FROM CustomField ORDER BY DeveloperName"
    ], {...options, allPages: true}, "unused-custom-fields", "unused-custom-fields");
    return {...result, records: await this._withObjectNames(result.records || [], options)};
  }

  /**
   * Tooling CustomField rows with their API name (QualifiedApiName) and their object's name. A
   * standard object's TableEnumOrId is its name; a custom object's is its Id (01I...), looked up
   * here. (Some standard names are 15 or 18 letters long, like ServiceAppointment: only the 01I
   * prefix makes an Id.)
   */
  async _withObjectNames(records, options = {}) {
    const customObjectId = /^01I[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/;
    const objectIds = [...new Set(records.map(record => record.TableEnumOrId)
      .filter(value => typeof value === "string" && customObjectId.test(value)))];
    const objectName = objectIds.length ? await this._customObjectApiName(options) : null;
    const objectNames = new Map();
    for (let offset = 0; offset < objectIds.length; offset += 100) {
      const ids = objectIds.slice(offset, offset + 100);
      const objects = await this.queryTooling(
        `SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject WHERE Id IN (${toSoqlIdList(ids)})`,
        {key: `unused-custom-field-objects:${ids.join(",")}`, ...options}
      );
      for (const object of objects.records || []) {
        if (object.DeveloperName) objectNames.set(object.Id, objectName(object.DeveloperName, object.NamespacePrefix));
      }
    }
    return records.map(record => ({
      ...record,
      // The field's API name, which DeveloperName is not: it has neither the namespace nor __c.
      QualifiedApiName: customFieldApiName(record.DeveloperName, record.NamespacePrefix),
      EntityDefinition: objectNames.has(record.TableEnumOrId) ? {QualifiedApiName: objectNames.get(record.TableEnumOrId)}
      : (record.EntityDefinition || (typeof record.TableEnumOrId === "string" && !customObjectId.test(record.TableEnumOrId)
          && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(record.TableEnumOrId) ? {QualifiedApiName: record.TableEnumOrId} : record.EntityDefinition))
    }));
  }

  async listCustomObjects(options = {}) {
    const result = await this._queryToolingWithFieldFallback([
      "SELECT Id, DeveloperName, MasterLabel, NamespacePrefix, ManageableState, DeploymentStatus, LastModifiedDate FROM CustomObject ORDER BY DeveloperName",
      "SELECT Id, DeveloperName, MasterLabel, NamespacePrefix, ManageableState FROM CustomObject ORDER BY DeveloperName",
      "SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject ORDER BY DeveloperName"
    ], {...options, allPages: true}, "unused-custom-objects", "unused-custom-objects");
    const objectName = await this._customObjectApiName(options);
    return {...result,
      records: (result.records || []).map(record => ({...record,
        QualifiedApiName: record.DeveloperName ? objectName(record.DeveloperName, record.NamespacePrefix) : null}))};
  }

  /**
   * The API name of a custom object from its Tooling DeveloperName, which has neither the namespace
   * nor the suffix. The org's object list says which suffix it has (__c, __mdt, __e, __x, __b);
   * without that list, __c.
   */
  async _customObjectApiName(options = {}) {
    let names = [];
    try {
      names = ((await this.describeGlobal({signal: options.signal || null}))?.sobjects || []).map(item => item.name)
        .filter(name => CUSTOM_SUFFIX.test(name || ""));
    } catch (error) {
      if (error?.category === ERROR_CATEGORIES.CANCELLED) throw error;
      names = [];
    }
    const byBase = new Map(names.map(name => [name.replace(CUSTOM_SUFFIX, "").toLowerCase(), name]));
    return (developerName, namespace = null) => {
      const base = namespace && !developerName.startsWith(`${namespace}__`) ? `${namespace}__${developerName}` : developerName;
      if (CUSTOM_SUFFIX.test(base)) return base;
      return byBase.get(base.toLowerCase()) || `${base}__c`;
    };
  }

  listApexClasses(options = {}) {
    return this._queryToolingWithFieldFallback([
      "SELECT Id, Name, NamespacePrefix, Status, LastModifiedDate FROM ApexClass ORDER BY Name",
      "SELECT Id, Name, NamespacePrefix, Status FROM ApexClass ORDER BY Name",
      "SELECT Id, Name, NamespacePrefix FROM ApexClass ORDER BY Name"
    ], {...options, allPages: true}, "unused-apex-classes", "unused-apex-classes");
  }

  listApexTriggers(options = {}) {
    return this._queryToolingWithFieldFallback([
      "SELECT Id, Name, NamespacePrefix, Status, TableEnumOrId, LastModifiedDate FROM ApexTrigger ORDER BY Name",
      "SELECT Id, Name, NamespacePrefix, Status, TableEnumOrId FROM ApexTrigger ORDER BY Name",
      "SELECT Id, Name, NamespacePrefix FROM ApexTrigger ORDER BY Name"
    ], {...options, allPages: true}, "unused-apex-triggers", "unused-apex-triggers");
  }

  listValidationRules(options = {}) {
    return this._queryToolingWithFieldFallback([
      "SELECT Id, ValidationName, NamespacePrefix, EntityDefinition.QualifiedApiName, Active, LastModifiedDate FROM ValidationRule ORDER BY ValidationName",
      "SELECT Id, ValidationName, NamespacePrefix, EntityDefinition.QualifiedApiName, Active FROM ValidationRule ORDER BY ValidationName",
      "SELECT Id, ValidationName, NamespacePrefix FROM ValidationRule ORDER BY ValidationName"
    ], {...options, allPages: true}, "unused-validation-rules", "unused-validation-rules");
  }

  listLayouts(options = {}) {
    return this._queryToolingWithFieldFallback([
      "SELECT Id, Name, NamespacePrefix, EntityDefinition.QualifiedApiName, LastModifiedDate FROM Layout ORDER BY Name",
      "SELECT Id, Name, NamespacePrefix, EntityDefinition.QualifiedApiName FROM Layout ORDER BY Name",
      "SELECT Id, Name, NamespacePrefix FROM Layout ORDER BY Name"
    ], {...options, allPages: true}, "unused-layouts", "unused-layouts");
  }

  /**
   * Salesforce's native dependency graph, shared with Dependencies Explorer.
   * Callers may limit the graph to explicitly supported metadata types.
   */
  listMetadataDependencies({componentTypes = null, ...options} = {}) {
    let where = "";
    if (componentTypes != null) {
      if (!Array.isArray(componentTypes) || componentTypes.length === 0 || componentTypes.length > 50) {
        throw new TypeError("componentTypes must contain between 1 and 50 metadata type names");
      }
      const types = toSoqlStringList(componentTypes, "componentTypes");
      where = ` WHERE MetadataComponentType IN (${types}) OR RefMetadataComponentType IN (${types})`;
    }
    return this.queryTooling(
      "SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType, RefMetadataComponentId, "
        + `RefMetadataComponentName, RefMetadataComponentType, RefMetadataComponentNamespace FROM MetadataComponentDependency${where}`,
      {key: options.key || `unused-native-dependencies:${componentTypes?.join(",") || "all"}`, allPages: true, ...options}
    );
  }

  /** Lazy single-component detail for Likely Unused deep analysis. */
  async getUnusedMetadataDetail({type, id = null, flowVersionId = null, metadataFullName = null,
    forceRefresh = false, signal = null} = {}) {
    if (!["CustomObject", "CustomField", "Flow", "ApexClass", "ApexTrigger", "ValidationRule", "Layout"].includes(type)) {
      throw new TypeError(`Unsupported cleanup-analysis metadata type: ${String(type)}`);
    }
    const options = {forceRefresh, signal};
    if (type === "Flow") {
      let flow = null;
      if (flowVersionId && /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(flowVersionId)) {
        flow = await this.getFlowVersion(flowVersionId, options);
      }
      if (flow?.Metadata) return flow;
      if (!metadataFullName) return flow;
      const metadata = await this.getFlowComponent(metadataFullName, options);
      return metadata ? {
        Id: `metadata:${metadataFullName}`,
        Definition: {DeveloperName: metadataFullName},
        Metadata: metadata
      } : null;
    }
    if (id && /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(id)) {
      const field = ["ApexClass", "ApexTrigger"].includes(type) ? "Body" : "Metadata";
      try {
        const result = await this.queryTooling(
          `SELECT Id, ${field} FROM ${type} WHERE Id = '${requireSalesforceId(id, "id")}'`,
          {key: `unused-detail:${type}:${id}`, ...options}
        );
        if (result.records?.[0]) return result.records[0];
      } catch (error) {
        if (!metadataFullName || !isSchemaCompatibilityError(error)) throw error;
      }
    }
    if (!metadataFullName) return null;
    const name = requireMetadataFullName(metadataFullName, "metadataFullName");
    const result = await this.metadata(
      "readMetadata", {type, fullNames: [name]},
      {key: `unused-read-metadata:${type}:${name}`, retryable: true}
    );
    const records = result?.records == null ? [] : (Array.isArray(result.records) ? result.records : [result.records]);
    return records.find(record => record?.fullName === name) || records[0] || null;
  }

  /** Get PermissionSetAssignment records scoped to an assignee or permission set. */
  getPermissionAssignments({assigneeId = null, permissionSetId = null, ...options} = {}) {
    if (!assigneeId && !permissionSetId) {
      throw new TypeError("getPermissionAssignments requires assigneeId or permissionSetId");
    }
    const filters = [];
    if (assigneeId) {
      filters.push(`AssigneeId = '${requireSalesforceId(assigneeId, "assigneeId")}'`);
    }
    if (permissionSetId) {
      filters.push(`PermissionSetId = '${requireSalesforceId(permissionSetId, "permissionSetId")}'`);
    }
    return this._queryNormalWithFieldFallback([
      "SELECT Id, AssigneeId, Assignee.Name, Assignee.Username, Assignee.Email, Assignee.IsActive, "
        + "PermissionSetId, PermissionSet.Name, PermissionSet.Label, PermissionSet.IsOwnedByProfile, PermissionSetGroupId "
        + `FROM PermissionSetAssignment WHERE ${filters.join(" AND ")}`,
      "SELECT Id, AssigneeId, Assignee.Name, Assignee.Username, Assignee.IsActive, PermissionSetId, "
        + "PermissionSet.Name, PermissionSet.Label, PermissionSet.IsOwnedByProfile "
        + `FROM PermissionSetAssignment WHERE ${filters.join(" AND ")}`,
      "SELECT Id, AssigneeId, PermissionSetId, PermissionSet.Name, PermissionSet.Label, PermissionSet.IsOwnedByProfile "
        + `FROM PermissionSetAssignment WHERE ${filters.join(" AND ")}`
    ], {key: options.key || `permission-assignments:${filters.join("|")}`, ...options},
    "permission-assignments", "permission-assignments");
  }

  /** Get ObjectPermissions only for explicitly supplied permission sets. */
  getObjectPermissions(permissionSetIds, {objectApiNames = null, ...options} = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    const objectFilter = objectApiNames == null ? ""
      : ` AND SObjectType IN (${toSoqlStringList(objectApiNames, "objectApiNames")})`;
    return this.query(
      "SELECT Id, ParentId, SObjectType, PermissionsCreate, PermissionsRead, PermissionsEdit, PermissionsDelete, "
        + "PermissionsViewAllRecords, PermissionsModifyAllRecords FROM ObjectPermissions "
        + `WHERE ParentId IN (${toSoqlIdList(ids)})${objectFilter}`,
      {key: options.key || `object-permissions:${ids.join(",")}:${objectApiNames ? objectApiNames.join(",") : "all"}`,
        ...options}
    );
  }

  /** Get FieldPermissions only for explicitly supplied permission sets. */
  getFieldPermissions(permissionSetIds, {fieldApiNames = null, objectApiNames = null, ...options} = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    const fieldFilter = (fieldApiNames == null ? "" : ` AND Field IN (${toSoqlStringList(fieldApiNames, "fieldApiNames")})`)
      + (objectApiNames == null ? "" : ` AND SObjectType IN (${toSoqlStringList(objectApiNames.map(name => requireApiName(name, "objectApiNames", false)), "objectApiNames")})`);
    return this.query(
      "SELECT Id, ParentId, SObjectType, Field, PermissionsRead, PermissionsEdit FROM FieldPermissions "
        + `WHERE ParentId IN (${toSoqlIdList(ids)})${fieldFilter}`,
      {key: options.key || `field-permissions:${ids.join(",")}:${fieldApiNames ? fieldApiNames.join(",") : "all"}:${objectApiNames ? objectApiNames.join(",") : "all"}`,
        ...options}
    );
  }

  /** Focused user search for Permission Analysis. */
  searchPermissionUsers(searchTerm, {limit = 25, ...options} = {}) {
    const term = requireSearchTerm(searchTerm, "searchTerm");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    const isId = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(term);
    const escaped = escapeSoqlLike(term);
    const where = isId ? `Id = '${term}'`
      : `(Name LIKE '%${escaped}%' OR Username LIKE '%${escaped}%' OR Email LIKE '%${escaped}%')`;
    const limitedWhere = isId ? where : `(Name LIKE '%${escaped}%' OR Username LIKE '%${escaped}%')`;
    return this._queryNormalWithFieldFallback([
      "SELECT Id, Name, Username, Email, IsActive, UserType, ProfileId, Profile.Name, UserRoleId, UserRole.Name "
        + `FROM User WHERE ${where} WITH USER_MODE ORDER BY IsActive DESC, Name LIMIT ${limit}`,
      "SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name, UserRoleId, UserRole.Name "
        + `FROM User WHERE ${limitedWhere} WITH USER_MODE ORDER BY IsActive DESC, Name LIMIT ${limit}`,
      `SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name FROM User WHERE ${limitedWhere} WITH USER_MODE ORDER BY IsActive DESC, Name LIMIT ${limit}`,
      `SELECT Id, Name, Username, IsActive FROM User WHERE ${limitedWhere} WITH USER_MODE ORDER BY IsActive DESC, Name LIMIT ${limit}`
    ], {key: options.key || `permission-user-search:${term}:${limit}`, ...options},
    "permission-user-search", "permission-user-search");
  }

  /** Complete visible User directory for Permission Analysis. */
  listPermissionUsers(options = {}) {
    return this._queryNormalWithFieldFallback([
      "SELECT Id, Name, Username, Email, IsActive, UserType, ProfileId, Profile.Name, UserRoleId, UserRole.Name "
        + "FROM User WITH USER_MODE ORDER BY IsActive DESC, Name",
      "SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name, UserRoleId, UserRole.Name "
        + "FROM User WITH USER_MODE ORDER BY IsActive DESC, Name",
      "SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name "
        + "FROM User WITH USER_MODE ORDER BY IsActive DESC, Name",
      "SELECT Id, Name, Username, IsActive FROM User WITH USER_MODE ORDER BY IsActive DESC, Name"
    ], {key: options.key || "permission-user-directory", allPages: true, ...options},
    "permission-user-directory", "permission-user-directory");
  }

  getPermissionUser(userId, options = {}) {
    const id = requireSalesforceId(userId, "userId");
    return this._queryNormalWithFieldFallback([
      "SELECT Id, Name, Username, Email, IsActive, UserType, ProfileId, Profile.Name, UserRoleId, UserRole.Name "
        + `FROM User WHERE Id = '${id}' WITH USER_MODE LIMIT 1`,
      "SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name, UserRoleId, UserRole.Name "
        + `FROM User WHERE Id = '${id}' WITH USER_MODE LIMIT 1`,
      `SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name FROM User WHERE Id = '${id}' WITH USER_MODE LIMIT 1`,
      `SELECT Id, Name, Username, IsActive FROM User WHERE Id = '${id}' WITH USER_MODE LIMIT 1`
    ], {key: options.key || `permission-user:${id}`, ...options},
    "permission-user", "permission-user");
  }

  async searchPermissionObjects(searchTerm, {limit = 25, ...options} = {}) {
    const term = escapeSoqlLike(requireSearchTerm(searchTerm, "searchTerm"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    const key = options.key || `permission-object-search:${term}:${limit}`;
    const responses = [];
    responses.push(await this.queryTooling(
      "SELECT DurableId, QualifiedApiName, Label FROM EntityDefinition "
        + `WHERE QualifiedApiName LIKE '%${term}%' ORDER BY QualifiedApiName LIMIT ${limit}`,
      {...options, key: `${key}:api-name`}
    ));
    responses.push(await this.queryTooling(
      "SELECT DurableId, QualifiedApiName, Label FROM EntityDefinition "
        + `WHERE Label LIKE '%${term}%' ORDER BY QualifiedApiName LIMIT ${limit}`,
      {...options, key: `${key}:label`}
    ));
    return mergeSearchResponses(responses, limit, record => record.DurableId || record.QualifiedApiName);
  }

  async searchPermissionFields(searchTerm, {limit = 25, ...options} = {}) {
    const term = escapeSoqlLike(requireSearchTerm(searchTerm, "searchTerm"));
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    const key = options.key || `permission-field-search:${term}:${limit}`;
    const searchFields = term.includes(".") ? ["DurableId", "Label"] : ["QualifiedApiName", "Label"];
    const responses = [];
    // Object.Field: a custom field's DurableId holds its Id (Account.00N...), not its name, so search the object's fields by name.
    const qualified = String(searchTerm).trim().match(/^([A-Za-z][A-Za-z0-9_]{0,79})\.([A-Za-z0-9_]{1,80})$/);
    if (qualified) {
      try {
        responses.push(await this._queryToolingWithFieldFallback([
          "SELECT DurableId, QualifiedApiName, Label, EntityDefinition.QualifiedApiName FROM FieldDefinition "
            + `WHERE EntityDefinition.QualifiedApiName = '${qualified[1]}' AND QualifiedApiName LIKE '${escapeSoqlLike(qualified[2])}%' `
            + `ORDER BY QualifiedApiName LIMIT ${limit}`
        ], {key: `${key}:qualified`, ...options}, "permission-field-search-qualified", "permission-field-search-qualified"));
      } catch (error) {
        // The name searches below still run; a cancelled search stops here.
        if (options.signal?.aborted) throw error;
      }
    }
    for (const searchField of searchFields) {
      responses.push(await this._queryToolingWithFieldFallback([
        "SELECT DurableId, QualifiedApiName, Label, EntityDefinition.QualifiedApiName FROM FieldDefinition "
          + `WHERE ${searchField} LIKE '%${term}%' ORDER BY DurableId LIMIT ${limit}`,
        "SELECT DurableId, QualifiedApiName, Label FROM FieldDefinition "
          + `WHERE ${searchField} LIKE '%${term}%' ORDER BY DurableId LIMIT ${limit}`
      ], {key: `${key}:${searchField}`, ...options},
      `permission-field-search-${searchField}`, `permission-field-search-${searchField}`));
    }
    return mergeSearchResponses(responses, limit, record => record.DurableId
      || `${record.EntityDefinition?.QualifiedApiName || ""}.${record.QualifiedApiName || ""}`);
  }

  getPermissionSetDescribe(options = {}) {
    return this.rest(`/services/data/v${this.apiVersion}/sobjects/PermissionSet/describe`, {
      method: "GET",
      key: options.key || "permission-set-describe",
      cacheKey: options.cacheKey || "permission-set-describe",
      maxAgeMs: options.maxAgeMs ?? 60 * 60_000,
      retryable: true,
      ...options
    });
  }

  /** withSystemPermissions: false reads the identity only (Id, name, profile...), without Permissions* fields. */
  async getPermissionSetDetails(permissionSetIds, {systemPermissionFields = null, withSystemPermissions = true, ...options} = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    const permissionFields = withSystemPermissions ? requireSystemPermissionFields(systemPermissionFields) : null;
    const where = `Id IN (${toSoqlIdList(ids)})`;
    const base = await this._queryNormalWithFieldFallback(
      permissionSetIdentityQueries(where),
      {key: options.key || `permission-set-details:${ids.join(",")}`, allPages: true, ...options},
      "permission-set-details", "permission-set-details");
    return permissionFields ? this._withSystemPermissionFields(base, permissionFields, options, "permission-set-details")
      : {...base, unavailablePermissionFields: []};
  }

  async getProfilePermissionSet(profileId, {systemPermissionFields = null, withSystemPermissions = true, ...options} = {}) {
    const id = requireSalesforceId(profileId, "profileId");
    const permissionFields = withSystemPermissions ? requireSystemPermissionFields(systemPermissionFields) : null;
    const base = await this._queryNormalWithFieldFallback(
      permissionSetIdentityQueries(`ProfileId = '${id}'`, " LIMIT 1"),
      {key: options.key || `profile-permission-set:${id}`, ...options},
      "profile-permission-set", "profile-permission-set");
    return permissionFields ? this._withSystemPermissionFields(base, permissionFields, options, "profile-permission-set")
      : {...base, unavailablePermissionFields: []};
  }

  /**
   * Add PermissionSet system-permission fields to already-retrieved rows.
   *
   * The REST query resource is a GET: one query naming every Permissions*
   * field (about 450 in current orgs) exceeds Salesforce's URL limit and fails
   * as a whole. Fields are read in chunks by Id instead. A field this org does
   * not support is isolated by halving its chunk and reported as unavailable;
   * every other field still loads. Other failures are not masked.
   */
  async _withSystemPermissionFields(base, permissionFields, options, keyPrefix) {
    const records = (base?.records || []).map(record => ({...record}));
    const byId = new Map(records.filter(record => typeof record.Id === "string").map(record => [record.Id, record]));
    const unavailable = [];
    // The caller's request key names the identity query; chunk queries get their own.
    const queryOptions = {...options};
    delete queryOptions.key;
    const ids = [...byId.keys()];
    for (let offset = 0; offset < ids.length; offset += 200) {
      const idBatch = ids.slice(offset, offset + 200);
      for (let start = 0; start < permissionFields.length; start += SYSTEM_PERMISSION_FIELD_CHUNK) {
        await this._readPermissionFieldChunk(idBatch, permissionFields.slice(start, start + SYSTEM_PERMISSION_FIELD_CHUNK),
          queryOptions, keyPrefix, byId, unavailable);
      }
    }
    return {...base, records, unavailablePermissionFields: [...new Set(unavailable)]};
  }

  async _readPermissionFieldChunk(ids, fields, options, keyPrefix, byId, unavailable) {
    try {
      const result = await this.query(
        `SELECT Id, ${fields.join(", ")} FROM PermissionSet WHERE Id IN (${toSoqlIdList(ids)})`,
        {...options, allPages: true, key: `${keyPrefix}:fields:${ids.join(",")}:${fields.join(",")}`});
      for (const row of result.records || []) {
        const target = byId.get(row.Id);
        if (!target) continue;
        for (const field of fields) if (Object.prototype.hasOwnProperty.call(row, field)) target[field] = row[field];
      }
    } catch (error) {
      if (!isUnsupportedFieldError(error)) throw error;
      if (fields.length === 1) {
        unavailable.push(fields[0]);
        return;
      }
      const middle = Math.ceil(fields.length / 2);
      await this._readPermissionFieldChunk(ids, fields.slice(0, middle), options, keyPrefix, byId, unavailable);
      await this._readPermissionFieldChunk(ids, fields.slice(middle), options, keyPrefix, byId, unavailable);
    }
  }

  getSetupEntityAccess(permissionSetIds, options = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    return this._queryNormalWithFieldFallback([
      "SELECT Id, ParentId, SetupEntityId, SetupEntityType, SetupEntity.Name FROM SetupEntityAccess "
        + `WHERE ParentId IN (${toSoqlIdList(ids)})`,
      "SELECT Id, ParentId, SetupEntityId, SetupEntityType FROM SetupEntityAccess "
        + `WHERE ParentId IN (${toSoqlIdList(ids)})`
    ], {key: options.key || `setup-entity-access:${ids.join(",")}`, allPages: true, ...options},
    "setup-entity-access", "setup-entity-access");
  }

  getPermissionSetTabSettings(permissionSetIds, options = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    return this.query(
      "SELECT Id, ParentId, Name, Visibility FROM PermissionSetTabSetting "
        + `WHERE ParentId IN (${toSoqlIdList(ids)})`,
      {key: options.key || `permission-set-tabs:${ids.join(",")}`, allPages: true, ...options}
    );
  }

  getPermissionAssignmentsForSets(permissionSetIds, options = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    return this._queryNormalWithFieldFallback([
      "SELECT Id, AssigneeId, Assignee.Name, Assignee.Username, Assignee.Email, Assignee.IsActive, "
        + `PermissionSetId, PermissionSetGroupId FROM PermissionSetAssignment WHERE PermissionSetId IN (${toSoqlIdList(ids)})`,
      "SELECT Id, AssigneeId, Assignee.Name, Assignee.Username, Assignee.IsActive, "
        + `PermissionSetId FROM PermissionSetAssignment WHERE PermissionSetId IN (${toSoqlIdList(ids)})`,
      `SELECT Id, AssigneeId, PermissionSetId FROM PermissionSetAssignment WHERE PermissionSetId IN (${toSoqlIdList(ids)})`
    ], {key: options.key || `permission-assignments-for-sets:${ids.join(",")}`, allPages: true, ...options},
    "permission-assignments-for-sets", "permission-assignments-for-sets");
  }

  getUsersByProfileIds(profileIds, options = {}) {
    const ids = requireSalesforceIds(profileIds, "profileIds");
    return this._queryNormalWithFieldFallback([
      "SELECT Id, Name, Username, Email, IsActive, UserType, ProfileId, Profile.Name, UserRoleId, UserRole.Name FROM User "
        + `WHERE ProfileId IN (${toSoqlIdList(ids)}) WITH USER_MODE ORDER BY Name`,
      "SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name, UserRoleId, UserRole.Name FROM User "
        + `WHERE ProfileId IN (${toSoqlIdList(ids)}) WITH USER_MODE ORDER BY Name`,
      "SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name FROM User "
        + `WHERE ProfileId IN (${toSoqlIdList(ids)}) WITH USER_MODE ORDER BY Name`,
      `SELECT Id, Name, Username, IsActive, ProfileId FROM User WHERE ProfileId IN (${toSoqlIdList(ids)}) WITH USER_MODE ORDER BY Name`
    ], {key: options.key || `permission-users-for-profiles:${ids.join(",")}`, allPages: true, ...options},
    "permission-users-for-profiles", "permission-users-for-profiles");
  }

  // --- Who has access: assignment paths through permission set groups ------------------------

  /** Custom permissions by label or API name (or the one with this Id); an empty term lists the first ones. */
  searchCustomPermissions(searchTerm = "", {limit = 25, ...options} = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    const term = typeof searchTerm === "string" ? searchTerm.trim().slice(0, 255) : "";
    let where = "";
    if (/^0CP[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(term)) where = ` WHERE Id = '${term}'`;
    else if (term) where = ` WHERE MasterLabel LIKE '%${escapeSoqlLike(term)}%' OR DeveloperName LIKE '%${escapeSoqlLike(term)}%'`;
    return this.query(`SELECT Id, DeveloperName, MasterLabel, NamespacePrefix, Description FROM CustomPermission${where} ORDER BY MasterLabel LIMIT ${limit}`,
      {key: options.key || `custom-permission-search:${term}:${limit}`, ...options});
  }

  /** The permission set groups that include any of these permission sets as a component. */
  getGroupsContainingPermissionSets(permissionSetIds, options = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    return this.query(`SELECT PermissionSetGroupId, PermissionSetId FROM PermissionSetGroupComponent WHERE PermissionSetId IN (${toSoqlIdList(ids)})`,
      {key: options.key || `groups-containing:${ids.join(",")}`, allPages: true, ...options});
  }

  /**
   * Permission set groups as Salesforce builds them: the group (name, recalculation status), its
   * components, the combined permission set it is assigned through, and its muting permission set.
   */
  async getPermissionSetGroupStructure(groupIds, options = {}) {
    const ids = requireSalesforceIds(groupIds, "groupIds");
    const list = toSoqlIdList(ids);
    const [groups, components, combined] = await Promise.all([
      this.query(`SELECT Id, DeveloperName, MasterLabel, Status FROM PermissionSetGroup WHERE Id IN (${list})`,
        {key: `group-structure:groups:${ids.join(",")}`, allPages: true, ...options}),
      this.query(`SELECT PermissionSetGroupId, PermissionSetId FROM PermissionSetGroupComponent WHERE PermissionSetGroupId IN (${list})`,
        {key: `group-structure:components:${ids.join(",")}`, allPages: true, ...options}),
      this.query(`SELECT Id, PermissionSetGroupId FROM PermissionSet WHERE PermissionSetGroupId IN (${list})`,
        {key: `group-structure:combined:${ids.join(",")}`, allPages: true, ...options})
    ]);
    // A group's muting permission set is one of its components (Id prefix 0QM).
    const mutingIds = [...new Set((components?.records || []).map(row => row.PermissionSetId)
      .filter(id => /^0QM[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(id || "")))];
    const muting = mutingIds.length ? await this.query(`SELECT Id, DeveloperName, MasterLabel FROM MutingPermissionSet WHERE Id IN (${toSoqlIdList(mutingIds)})`,
      {key: `group-structure:muting:${mutingIds.join(",")}`, allPages: true, ...options}) : {records: []};
    return {groups: groups?.records || [],
      components: components?.records || [],
      combined: combined?.records || [],
      muting: muting?.records || []};
  }

  getObjectPermissionSources(objectApiName, options = {}) {
    const name = requireApiName(objectApiName, "objectApiName", false);
    return this.query(
      "SELECT Id, ParentId, SObjectType, PermissionsCreate, PermissionsRead, PermissionsEdit, PermissionsDelete, "
        + "PermissionsViewAllRecords, PermissionsModifyAllRecords FROM ObjectPermissions "
        + `WHERE SObjectType = '${name}'`,
      {key: options.key || `object-permission-sources:${name}`, allPages: true, ...options}
    );
  }

  getFieldPermissionSources(fieldApiName, options = {}) {
    const name = requireApiName(fieldApiName, "fieldApiName", true);
    return this.query(
      "SELECT Id, ParentId, SObjectType, Field, PermissionsRead, PermissionsEdit FROM FieldPermissions "
        + `WHERE Field = '${name}'`,
      {key: options.key || `field-permission-sources:${name}`, allPages: true, ...options}
    );
  }

  getSystemPermissionSources(permissionField, options = {}) {
    // The field name is validated here by shape; the service checks it against
    // the org's PermissionSet describe before asking.
    if (typeof permissionField !== "string" || !/^Permissions[A-Za-z0-9_]{1,80}$/.test(permissionField)) {
      throw new TypeError("Unsupported system permission field");
    }
    return this._queryNormalWithFieldFallback([
      `SELECT Id, Name, Label, IsOwnedByProfile, ProfileId, Profile.Name, ${permissionField} FROM PermissionSet `
        + `WHERE ${permissionField} = true`,
      `SELECT Id, Name, Label, IsOwnedByProfile, ProfileId, ${permissionField} FROM PermissionSet `
        + `WHERE ${permissionField} = true`
    ], {key: options.key || `system-permission-sources:${permissionField}`, allPages: true, ...options},
    "system-permission-sources", "system-permission-sources");
  }

  // --- User Access 360 -----------------------------------------------------
  // Read-only, allowlisted query shapes. Every value placed in SOQL is an
  // validated Salesforce ID, a validated API name, or an escaped LIKE term.

  /**
   * Bounded user search across name, username, email, alias, federation ID,
   * profile, role and license. An empty term browses one page, never the org.
   */
  searchUsers(searchTerm = "", {limit = 25, offset = 0, status = "all", ...options} = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    if (!Number.isInteger(offset) || offset < 0 || offset > 2000) throw new TypeError("offset must be between 0 and 2000");
    if (!["all", "active", "inactive"].includes(status)) throw new TypeError("status must be all, active or inactive");
    const term = typeof searchTerm === "string" ? searchTerm.trim() : "";
    if (term.length > 255) throw new TypeError("searchTerm must contain at most 255 characters");
    const filters = [];
    if (/^005[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(term)) {
      filters.push(`Id = '${term}'`);
    } else if (term) {
      const like = `'%${escapeSoqlLike(term)}%'`;
      filters.push(`(${USER_SEARCH_FIELDS.map(field => `${field} LIKE ${like}`).join(" OR ")})`);
    }
    if (status !== "all") filters.push(`IsActive = ${status === "active"}`);
    const where = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";
    const narrowWhere = term && !filters[0].startsWith("Id =")
      ? ` WHERE (Name LIKE '%${escapeSoqlLike(term)}%' OR Username LIKE '%${escapeSoqlLike(term)}%')`
        + (status !== "all" ? ` AND IsActive = ${status === "active"}` : "")
      : where;
    const tail = ` WITH USER_MODE ORDER BY IsActive DESC, Name LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ""}`;
    return this._queryNormalWithFieldFallback([
      `SELECT ${USER_LIST_FIELDS} FROM User${where}${tail}`,
      `SELECT Id, Name, Username, Email, Alias, IsActive, UserType, ProfileId, Profile.Name, UserRoleId, UserRole.Name, LastLoginDate FROM User${narrowWhere}${tail}`,
      `SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name FROM User${narrowWhere}${tail}`
    ], {key: options.key || `user-search:${term}:${status}:${limit}:${offset}`, ...options}, "user-search", "user-search");
  }

  /** Complete identity for one user; optional fields degrade one profile at a time. */
  getUserIdentity(userId, options = {}) {
    const id = requireSalesforceId(userId, "userId");
    return this._queryNormalWithFieldFallback([
      `SELECT ${USER_IDENTITY_FIELDS}, ${USER_IDENTITY_OPTIONAL_FIELDS} FROM User WHERE Id = '${id}' WITH USER_MODE LIMIT 1`,
      `SELECT ${USER_IDENTITY_FIELDS} FROM User WHERE Id = '${id}' WITH USER_MODE LIMIT 1`,
      `SELECT ${USER_LIST_FIELDS} FROM User WHERE Id = '${id}' WITH USER_MODE LIMIT 1`,
      `SELECT Id, Name, Username, Email, IsActive, UserType, ProfileId, Profile.Name, UserRoleId, UserRole.Name FROM User WHERE Id = '${id}' WITH USER_MODE LIMIT 1`
    ], {key: options.key || `user-identity:${id}`, ...options}, "user-identity", "user-identity");
  }

  /** Login state (frozen / locked). Requires user-management visibility. */
  getUserLogin(userId, options = {}) {
    const id = requireSalesforceId(userId, "userId");
    return this.query(`SELECT Id, UserId, IsFrozen, IsPasswordLocked, LastModifiedDate FROM UserLogin WHERE UserId = '${id}' LIMIT 1`,
      {key: options.key || `user-login:${id}`, ...options});
  }

  getPermissionSetGroups(groupIds, options = {}) {
    const ids = requireSalesforceIds(groupIds, "groupIds");
    return this._queryNormalWithFieldFallback([
      `SELECT Id, DeveloperName, MasterLabel, Description, Status, NamespacePrefix FROM PermissionSetGroup WHERE Id IN (${toSoqlIdList(ids)})`,
      `SELECT Id, DeveloperName, MasterLabel, Description FROM PermissionSetGroup WHERE Id IN (${toSoqlIdList(ids)})`
    ], {key: options.key || `permission-set-groups:${ids.join(",")}`, allPages: true, ...options},
    "permission-set-groups", "permission-set-groups");
  }

  getPermissionSetGroupComponents(groupIds, options = {}) {
    const ids = requireSalesforceIds(groupIds, "groupIds");
    return this._queryNormalWithFieldFallback([
      "SELECT Id, PermissionSetGroupId, PermissionSetId, PermissionSet.Name, PermissionSet.Label, PermissionSet.Type "
        + `FROM PermissionSetGroupComponent WHERE PermissionSetGroupId IN (${toSoqlIdList(ids)})`,
      "SELECT Id, PermissionSetGroupId, PermissionSetId, PermissionSet.Name, PermissionSet.Label "
        + `FROM PermissionSetGroupComponent WHERE PermissionSetGroupId IN (${toSoqlIdList(ids)})`,
      `SELECT Id, PermissionSetGroupId, PermissionSetId FROM PermissionSetGroupComponent WHERE PermissionSetGroupId IN (${toSoqlIdList(ids)})`
    ], {key: options.key || `permission-set-group-components:${ids.join(",")}`, allPages: true, ...options},
    "permission-set-group-components", "permission-set-group-components");
  }

  getMutingPermissionSets(ids, options = {}) {
    const values = requireSalesforceIds(ids, "mutingPermissionSetIds");
    return this.query(`SELECT Id, DeveloperName, MasterLabel FROM MutingPermissionSet WHERE Id IN (${toSoqlIdList(values)})`,
      {key: options.key || `muting-permission-sets:${values.join(",")}`, allPages: true, ...options});
  }

  getPermissionSetLicenseAssignments(userId, options = {}) {
    const id = requireSalesforceId(userId, "userId");
    return this._queryNormalWithFieldFallback([
      "SELECT Id, PermissionSetLicenseId, PermissionSetLicense.MasterLabel, PermissionSetLicense.DeveloperName "
        + `FROM PermissionSetLicenseAssign WHERE AssigneeId = '${id}'`,
      `SELECT Id, PermissionSetLicenseId FROM PermissionSetLicenseAssign WHERE AssigneeId = '${id}'`
    ], {key: options.key || `permission-set-licenses:${id}`, allPages: true, ...options},
    "permission-set-licenses", "permission-set-licenses");
  }

  /** Direct public group and queue memberships (not role-derived groups). */
  getUserGroupMemberships(userId, options = {}) {
    const id = requireSalesforceId(userId, "userId");
    return this._queryNormalWithFieldFallback([
      `SELECT Id, GroupId, Group.Name, Group.DeveloperName, Group.Type FROM GroupMember WHERE UserOrGroupId = '${id}'`,
      `SELECT Id, GroupId FROM GroupMember WHERE UserOrGroupId = '${id}'`
    ], {key: options.key || `group-memberships:${id}`, allPages: true, ...options},
    "group-memberships", "group-memberships");
  }

  /** Groups that stand for a role (Role / RoleAndSubordinates...) in sharing. */
  getRoleGroups(roleId, options = {}) {
    const id = requireSalesforceId(roleId, "roleId");
    return this.query(`SELECT Id, Type, RelatedId FROM Group WHERE RelatedId = '${id}'`,
      {key: options.key || `role-groups:${id}`, ...options});
  }

  /** Names for SetupEntityAccess targets, by entity type (allowlisted). */
  getSetupEntityDetails(entityType, entityIds, options = {}) {
    const ids = requireSalesforceIds(entityIds, "entityIds");
    const shape = SETUP_ENTITY_QUERIES[entityType];
    if (!shape) throw new TypeError(`Unsupported setup entity type: ${String(entityType)}`);
    return this._queryNormalWithFieldFallback(shape.map(query => `${query} IN (${toSoqlIdList(ids)})`),
      {key: options.key || `setup-entities:${entityType}:${ids.join(",")}`, allPages: true, tooling: false, ...options},
      `setup-entities-${entityType}`, `setup-entities-${entityType}`);
  }

  /** Which permission sets / profiles grant access to one setup entity (e.g. a flow). */
  getSetupEntityAccessForEntity(setupEntityId, options = {}) {
    const id = requireSalesforceId(setupEntityId, "setupEntityId");
    return this.query(`SELECT Id, ParentId, SetupEntityId, SetupEntityType FROM SetupEntityAccess WHERE SetupEntityId = '${id}'`,
      {key: options.key || `setup-entity-access-for:${id}`, allPages: true, ...options});
  }

  /** Global describe (object names, labels, key prefixes); cached for an hour. */
  describeGlobal(options = {}) {
    return this.rest(`/services/data/v${this.apiVersion}/sobjects`, {
      method: "GET",
      key: options.key || "describe-global",
      cacheKey: options.cacheKey || "describe-global",
      maxAgeMs: options.maxAgeMs ?? 60 * 60_000,
      retryable: true,
      ...options
    });
  }

  describeObject(objectApiName, options = {}) {
    const name = requireApiName(objectApiName, "objectApiName", false);
    return this.rest(`/services/data/v${this.apiVersion}/sobjects/${name}/describe`, {
      method: "GET",
      key: options.key || `describe:${name}`,
      cacheKey: options.cacheKey || `describe:${name}`,
      maxAgeMs: options.maxAgeMs ?? 60 * 60_000,
      retryable: true,
      ...options
    });
  }

  /** COUNT() of records whose OwnerId or CreatedById is the user (running user's visibility). */
  countUserRecords(objectApiName, relation, userId, options = {}) {
    const name = requireApiName(objectApiName, "objectApiName", false);
    const field = requireUserRelation(relation);
    const id = requireSalesforceId(userId, "userId");
    return this.query(`SELECT COUNT() FROM ${name} WHERE ${field} = '${id}'`,
      {key: options.key || `user-record-count:${name}:${field}:${id}`, ...options});
  }

  listUserRecords(objectApiName, relation, userId, {nameField = null, limit = 25, offset = 0, ...options} = {}) {
    const name = requireApiName(objectApiName, "objectApiName", false);
    const field = requireUserRelation(relation);
    const id = requireSalesforceId(userId, "userId");
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError("limit must be between 1 and 200");
    if (!Number.isInteger(offset) || offset < 0 || offset > 2000) throw new TypeError("offset must be between 0 and 2000");
    const label = nameField && nameField !== "Id" ? `, ${requireApiName(nameField, "nameField", false)}` : "";
    const tail = ` WHERE ${field} = '${id}' ORDER BY LastModifiedDate DESC LIMIT ${limit}${offset ? ` OFFSET ${offset}` : ""}`;
    return this._queryNormalWithFieldFallback([
      `SELECT Id${label}, OwnerId, CreatedById, CreatedDate, LastModifiedDate FROM ${name}${tail}`,
      `SELECT Id${label}, CreatedDate, LastModifiedDate FROM ${name}${tail}`
    ], {key: options.key || `user-records:${name}:${field}:${id}:${limit}:${offset}`, ...options},
    `user-records-${name}`, `user-records-${name}`);
  }

  /** Salesforce's own verdict of what one user can do with specific records. */
  getUserRecordAccess(userId, recordIds, options = {}) {
    const id = requireSalesforceId(userId, "userId");
    const ids = requireSalesforceIds(recordIds, "recordIds");
    return this._queryNormalWithFieldFallback([
      "SELECT RecordId, HasReadAccess, HasEditAccess, HasDeleteAccess, HasTransferAccess, HasAllAccess, MaxAccessLevel "
        + `FROM UserRecordAccess WHERE UserId = '${id}' AND RecordId IN (${toSoqlIdList(ids)})`,
      "SELECT RecordId, HasReadAccess, HasEditAccess, HasDeleteAccess, MaxAccessLevel "
        + `FROM UserRecordAccess WHERE UserId = '${id}' AND RecordId IN (${toSoqlIdList(ids)})`
    ], {key: options.key || `user-record-access:${id}:${ids.join(",")}`, ...options}, "user-record-access", "user-record-access");
  }

  getRecordOwner(objectApiName, recordId, options = {}) {
    const name = requireApiName(objectApiName, "objectApiName", false);
    const id = requireSalesforceId(recordId, "recordId");
    return this.query(`SELECT Id, OwnerId FROM ${name} WHERE Id = '${id}' LIMIT 1`,
      {key: options.key || `record-owner:${name}:${id}`, ...options});
  }

  /**
   * Share rows for one record. Standard objects use their own share table and
   * access-level field; custom objects use <Object>__Share. Objects without an
   * observable share table are reported as unsupported by the caller.
   */
  getRecordShares(objectApiName, recordId, options = {}) {
    const name = requireApiName(objectApiName, "objectApiName", false);
    const id = requireSalesforceId(recordId, "recordId");
    const table = shareTableFor(name);
    if (!table) {
      throw new SalesforceError(ERROR_CATEGORIES.UNSUPPORTED_CAPABILITY,
        `Share rows for ${name} are not observable through a supported share table.`);
    }
    return this.query(`SELECT Id, UserOrGroupId, ${table.levelField}, RowCause FROM ${table.object} WHERE ${table.parentField} = '${id}'`,
      {key: options.key || `record-shares:${name}:${id}`, allPages: true, ...options});
  }

  getLoginHistory(userId, {limit = 20, ...options} = {}) {
    const id = requireSalesforceId(userId, "userId");
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    return this._queryNormalWithFieldFallback([
      "SELECT Id, LoginTime, LoginType, Status, Application, Browser, Platform, SourceIp, LoginUrl "
        + `FROM LoginHistory WHERE UserId = '${id}' ORDER BY LoginTime DESC LIMIT ${limit}`,
      `SELECT Id, LoginTime, LoginType, Status, Application FROM LoginHistory WHERE UserId = '${id}' ORDER BY LoginTime DESC LIMIT ${limit}`
    ], {key: options.key || `login-history:${id}:${limit}`, ...options}, "login-history", "login-history");
  }

  /** Fields of one object as FieldDefinition (label, type) for field-level views. */
  getObjectFieldDefinitions(objectApiName, options = {}) {
    const name = requireApiName(objectApiName, "objectApiName", false);
    return this._queryToolingWithFieldFallback([
      "SELECT QualifiedApiName, Label, DataType, IsNillable, IsCalculated, IsCompound "
        + `FROM FieldDefinition WHERE EntityDefinition.QualifiedApiName = '${name}' ORDER BY QualifiedApiName`,
      `SELECT QualifiedApiName, Label, DataType FROM FieldDefinition WHERE EntityDefinition.QualifiedApiName = '${name}' ORDER BY QualifiedApiName`
    ], {key: options.key || `field-definitions:${name}`, allPages: true, ...options}, "field-definitions", "field-definitions");
  }

  /**
   * Scoped component search for Metadata 360. Query shapes are allowlisted and
   * always include a concrete name/label/Id predicate plus a hard row limit.
   */
  async searchMetadataComponents(metadataType, searchTerm, {limit = 25, ...options} = {}) {
    if (!METADATA_360_SEARCH_TYPE_SET.has(metadataType)) {
      throw new TypeError(`Unsupported Metadata 360 search type: ${String(metadataType)}`);
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new TypeError("limit must be between 1 and 50");
    const term = requireSearchTerm(searchTerm, "searchTerm");
    const escaped = escapeSoqlLike(term);
    const isId = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(term);
    if (metadataType === "User") return this.searchPermissionUsers(term, {limit, ...options});
    if (metadataType === "CustomObject") return this.searchPermissionObjects(term, {limit, ...options});
    if (metadataType === "CustomField") return this.searchPermissionFields(term, {limit, ...options});

    const descriptors = {
      Flow: {tooling: false,
        object: "FlowDefinitionView",
        id: "DurableId",
        name: "ApiName",
        label: "Label",
        fields: "DurableId, ApiName, Label, ProcessType, TriggerType, TriggerObjectOrEventLabel, NamespacePrefix, ActiveVersionId, LatestVersionId, VersionNumber, IsActive, IsTemplate, ManageableState"},
      ApexClass: {tooling: true,
        object: "ApexClass",
        id: "Id",
        name: "Name",
        fields: "Id, Name, NamespacePrefix, Status, LastModifiedDate"},
      ApexTrigger: {tooling: true,
        object: "ApexTrigger",
        id: "Id",
        name: "Name",
        fields: "Id, Name, NamespacePrefix, Status, TableEnumOrId, LastModifiedDate"},
      ValidationRule: {tooling: true,
        object: "ValidationRule",
        id: "Id",
        name: "ValidationName",
        fields: "Id, ValidationName, NamespacePrefix, EntityDefinition.QualifiedApiName, Active, LastModifiedDate"},
      Layout: {tooling: true,
        object: "Layout",
        id: "Id",
        name: "Name",
        fields: "Id, Name, NamespacePrefix, EntityDefinition.QualifiedApiName, LastModifiedDate"},
      PermissionSet: {tooling: false,
        object: "PermissionSet",
        id: "Id",
        name: "Name",
        label: "Label",
        fields: "Id, Name, Label, IsOwnedByProfile, ProfileId, Profile.Name"},
      Profile: {tooling: false, object: "Profile", id: "Id", name: "Name", fields: "Id, Name"},
      RecordType: {tooling: false,
        object: "RecordType",
        id: "Id",
        name: "DeveloperName",
        label: "Name",
        fields: "Id, Name, DeveloperName, SobjectType, IsActive, LastModifiedDate"},
      LightningWebComponent: {tooling: true,
        object: "LightningComponentBundle",
        id: "Id",
        name: "DeveloperName",
        fields: "Id, DeveloperName, NamespacePrefix, LastModifiedDate"},
      AuraComponent: {tooling: true,
        object: "AuraDefinitionBundle",
        id: "Id",
        name: "DeveloperName",
        fields: "Id, DeveloperName, NamespacePrefix, LastModifiedDate"},
      EmailTemplate: {tooling: true,
        object: "EmailTemplate",
        id: "Id",
        name: "Name",
        fields: "Id, Name, NamespacePrefix, LastModifiedDate"},
      CustomLabel: {tooling: true,
        object: "ExternalString",
        id: "Id",
        name: "Name",
        fields: "Id, Name, NamespacePrefix, LastModifiedDate"},
      StaticResource: {tooling: true,
        object: "StaticResource",
        id: "Id",
        name: "Name",
        fields: "Id, Name, NamespacePrefix, ContentType, CacheControl, LastModifiedDate"},
      ApexPage: {tooling: true,
        object: "ApexPage",
        id: "Id",
        name: "Name",
        fields: "Id, Name, MasterLabel, NamespacePrefix, LastModifiedDate"},
      ApexComponent: {tooling: true,
        object: "ApexComponent",
        id: "Id",
        name: "Name",
        fields: "Id, Name, MasterLabel, NamespacePrefix, LastModifiedDate"}
    };
    const descriptor = descriptors[metadataType];
    const run = where => this.query(
      `SELECT ${descriptor.fields} FROM ${descriptor.object} WHERE ${where} ORDER BY ${descriptor.label || descriptor.name} LIMIT ${limit}`,
      {...options,
        tooling: descriptor.tooling,
        key: `metadata-360-search:${metadataType}:${where}:${limit}`}
    );
    const responses = [];
    if (isId) responses.push(await run(`${descriptor.id} = '${term}'`));
    responses.push(await run(`${descriptor.name} LIKE '%${escaped}%'`));
    if (descriptor.label && descriptor.label !== descriptor.name) {
      responses.push(await run(`${descriptor.label} LIKE '%${escaped}%'`));
    }
    return {...mergeSearchResponses(responses, limit, record => record[descriptor.id] || record[descriptor.name]),
      metadataType,
      source: descriptor.tooling ? "Tooling API" : "REST Query API"};
  }

  /**
   * One flow by exact identity, with what it is: its DurableId (a 300 Id for flows built in the org,
   * a name such as standard_approvals__EvaluateApproval for some flows Salesforce provides), its API
   * name with or without its namespace, or its label. Each shape is its own query, first match wins;
   * fields this org's API lacks fall back to fewer. Read-only, exact matches, at most 5 rows.
   */
  async findFlowDefinition(value, options = {}) {
    const term = requireSearchTerm(value, "flow");
    const wheres = [];
    if (/^[A-Za-z0-9_]{1,255}$/.test(term)) wheres.push(`DurableId = '${term}'`);
    if (/^[A-Za-z][A-Za-z0-9_]{0,254}$/.test(term)) {
      wheres.push(`ApiName = '${term}'`);
      const namespaced = term.match(/^([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*)__([A-Za-z][A-Za-z0-9_]*)$/);
      if (namespaced) wheres.push(`NamespacePrefix = '${namespaced[1]}' AND ApiName = '${namespaced[2]}'`);
    }
    wheres.push(`Label = '${escapeSoqlString(term)}'`);
    for (const where of wheres) {
      let result;
      try {
        result = await this._queryNormalWithFieldFallback(FLOW_DETAIL_FIELDS.map(fields => `SELECT ${fields} FROM FlowDefinitionView WHERE ${where} LIMIT 5`),
          options, `flow-definition-find:${where}`, "flow-definition-find");
      } catch (error) {
        // A filter on a field this org's view lacks (NamespacePrefix on an old API) only rules out that shape.
        if (isUnsupportedFieldError(error)) continue;
        throw error;
      }
      if (result.records?.length) return {records: result.records, matchedBy: where.replace(/ = .*$/, ""), source: "FlowDefinitionView"};
    }
    return {records: [], matchedBy: null, source: "FlowDefinitionView"};
  }

  /**
   * The objects Salesforce's own search box searches for this user, most used first (the user's
   * search scope). Read-only, cached for half an hour; API names only.
   */
  async searchScopeOrder(options = {}) {
    const response = await this.rest(`/services/data/v${this.apiVersion}/search/scopeOrder`, {
      method: "GET",
      key: options.key || "search-scope-order",
      cacheKey: options.cacheKey || "search-scope-order",
      maxAgeMs: options.maxAgeMs ?? 30 * 60_000,
      retryable: true,
      ...options
    });
    return (Array.isArray(response) ? response : [])
      .map(item => item?.type)
      .filter(name => typeof name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,79}$/.test(name));
  }

  /**
   * Custom fields on every object whose API name contains the term, or the one custom field with
   * this Id. Tooling's DeveloperName has neither the namespace nor __c, so the term drops them;
   * spaces match underscores ("annual revenue" finds Annual_Revenue__c). Each record gets its
   * QualifiedApiName and its object's name.
   */
  async searchCustomFields(searchTerm, {limit = 25, ...options} = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    const term = requireSearchTerm(searchTerm, "searchTerm");
    let where;
    if (/^00N[a-zA-Z0-9]{12}(?:[a-zA-Z0-9]{3})?$/.test(term)) {
      where = `Id = '${term}'`;
    } else {
      const name = term.replace(/__(?:c|r|pc)$/i, "");
      const split = name.indexOf("__");
      const namespace = split > 0 ? name.slice(0, split) : null;
      const base = split > 0 ? name.slice(split + 2) : name;
      // Each word is escaped; the underscore between them is LIKE's one-character wildcard.
      const pattern = base.split(/\s+/).filter(Boolean).map(escapeSoqlLike).join("_");
      if (!pattern) return {records: [], totalSize: 0, done: true};
      where = `DeveloperName LIKE '%${pattern}%'`
        + (namespace && /^[A-Za-z][A-Za-z0-9]{0,14}$/.test(namespace) ? ` AND NamespacePrefix = '${namespace}'` : "");
    }
    const result = await this.queryTooling(
      `SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId FROM CustomField WHERE ${where} ORDER BY DeveloperName LIMIT ${limit}`,
      {key: options.key || `custom-field-search:${where}:${limit}`, ...options}
    );
    return {...result, records: await this._withObjectNames(result.records || [], options)};
  }

  /** The API name of one custom object, by its Id (01I...); null when Salesforce does not return it. */
  /**
   * Custom fields by Id, each with its API name and its object's. The dependency index names a
   * custom field by its DeveloperName alone ("Region"); this gives Account.Region__c.
   */
  async getCustomFieldNames(fieldIds, options = {}) {
    const ids = [...new Set(requireSalesforceIds(fieldIds, "fieldIds"))];
    const result = await this.queryTooling(`SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId FROM CustomField WHERE Id IN (${toSoqlIdList(ids)})`,
      {key: options.key || `custom-field-names:${ids.join(",")}`, ...options});
    return {records: await this._withObjectNames(result?.records || [], options)};
  }

  async customObjectById(objectId, options = {}) {
    const id = requireSalesforceId(objectId, "objectId");
    const result = await this.queryTooling(`SELECT Id, DeveloperName, NamespacePrefix FROM CustomObject WHERE Id = '${id}' LIMIT 1`,
      {key: options.key || `custom-object-by-id:${id}`, ...options});
    const record = result?.records?.[0];
    if (!record?.DeveloperName) return null;
    return (await this._customObjectApiName(options))(record.DeveloperName, record.NamespacePrefix);
  }

  /**
   * Apex classes and triggers (or Visualforce pages and components) whose name or code contains the
   * term, from Salesforce's search index (Tooling SOSL). Each kind is its own request, so a kind
   * Salesforce cannot search never hides the other; `failures` says which and why.
   */
  async searchCode(searchTerm, {limit = 25, kinds = ["apex"], ...options} = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    const term = soslSearchTerm(requireSearchTerm(searchTerm, "searchTerm"));
    if (!term) return {records: [], failures: []};
    const returning = {
      apex: "ApexClass(Id, Name, NamespacePrefix), ApexTrigger(Id, Name, NamespacePrefix, TableEnumOrId)",
      visualforce: "ApexPage(Id, Name, NamespacePrefix), ApexComponent(Id, Name, NamespacePrefix)"
    };
    const requested = kinds.filter(kind => returning[kind]);
    const settled = await Promise.allSettled(requested.map(kind => this.rest(
      `/services/data/v${this.apiVersion}/tooling/search/?q=${encodeURIComponent(`FIND {${term}} IN ALL FIELDS RETURNING ${returning[kind]} LIMIT ${limit}`)}`,
      {method: "GET", key: options.key ? `${options.key}:${kind}` : `code-search:${kind}:${term}:${limit}`, ...options}
    )));
    const records = [];
    const failures = [];
    settled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") {
        const value = outcome.value;
        records.push(...(Array.isArray(value) ? value : value?.searchRecords || []));
      } else {
        if (outcome.reason?.category === ERROR_CATEGORIES.CANCELLED || options.signal?.aborted) throw outcome.reason;
        failures.push({kind: requested[index],
          category: outcome.reason?.category || ERROR_CATEGORIES.UNKNOWN,
          message: outcome.reason?.message || "Salesforce did not answer."});
      }
    });
    return {records, failures};
  }

  // --- Impact Explorer: read-only, one component at a time ------------------------------------

  /**
   * The dependency index for several Ids of one component at once (a flow is known by its
   * definition Id and its version Ids). `usedBy`: what references them; `dependsOn`: what they
   * reference. Salesforce answers at most 2,000 rows; `done: false` or 2,000 rows means more exist.
   */
  getDependenciesFor(componentIds, {direction = "usedBy", ...options} = {}) {
    const ids = [...new Set(requireSalesforceIds(componentIds, "componentIds"))];
    if (!["dependsOn", "usedBy"].includes(direction)) throw new TypeError("direction must be dependsOn or usedBy");
    const idField = direction === "usedBy" ? "RefMetadataComponentId" : "MetadataComponentId";
    return this.queryTooling(
      "SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType, MetadataComponentNamespace, RefMetadataComponentId, "
        + "RefMetadataComponentName, RefMetadataComponentType, RefMetadataComponentNamespace "
        + `FROM MetadataComponentDependency WHERE ${idField} IN (${toSoqlIdList(ids)})`,
      {key: options.key || `dependencies-for:${direction}:${ids.join(",")}`, ...options}
    );
  }

  /**
   * What changed most recently, per kind Impact Explorer analyzes: custom fields (with their object's
   * name), flows, Apex classes and triggers (unmanaged: managed code cannot be changed here), and
   * validation rules. Each kind is its own query; `failures` names the kinds Salesforce refused.
   */
  async recentComponentChanges({days = 30, limit = 4, ...options} = {}) {
    if (!Number.isInteger(days) || days < 1 || days > 365) throw new TypeError("days must be between 1 and 365");
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new TypeError("limit must be between 1 and 20");
    const recent = `LastModifiedDate = LAST_N_DAYS:${days} ORDER BY LastModifiedDate DESC LIMIT ${limit}`;
    const sources = {
      CustomField: async () => this._withObjectNames((await this.queryTooling("SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId, LastModifiedDate, "
        + `LastModifiedBy.Name FROM CustomField WHERE ${recent}`, {key: `recent-changes:CustomField:${days}:${limit}`, ...options}))?.records || [], options),
      Flow: async () => (await this.query("SELECT DurableId, ApiName, Label, ProcessType, TriggerType, TriggerObjectOrEventLabel, IsActive, "
        + `LastModifiedDate, LastModifiedBy FROM FlowDefinitionView WHERE ${recent}`, {key: `recent-changes:Flow:${days}:${limit}`, ...options}))?.records || [],
      ApexClass: async () => (await this.query("SELECT Id, Name, LastModifiedDate, LastModifiedBy.Name FROM ApexClass "
        + `WHERE NamespacePrefix = null AND ${recent}`, {key: `recent-changes:ApexClass:${days}:${limit}`, ...options}))?.records || [],
      ApexTrigger: async () => (await this.query("SELECT Id, Name, TableEnumOrId, LastModifiedDate, LastModifiedBy.Name FROM ApexTrigger "
        + `WHERE NamespacePrefix = null AND ${recent}`, {key: `recent-changes:ApexTrigger:${days}:${limit}`, ...options}))?.records || [],
      ValidationRule: async () => (await this.queryTooling("SELECT Id, ValidationName, Active, EntityDefinition.QualifiedApiName, LastModifiedDate, "
        + `LastModifiedBy.Name FROM ValidationRule WHERE ${recent}`, {key: `recent-changes:ValidationRule:${days}:${limit}`, ...options}))?.records || []
    };
    return this._settleSources(sources, options.signal);
  }

  /** Active users who signed in most recently, latest first (Permission Analysis offers them before anything is typed). */
  recentlyActiveUsers({limit = 25, ...options} = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    const tail = `FROM User WHERE IsActive = true AND LastLoginDate != null WITH USER_MODE ORDER BY LastLoginDate DESC LIMIT ${limit}`;
    return this._queryNormalWithFieldFallback([
      `SELECT ${USER_LIST_FIELDS} ${tail}`,
      `SELECT Id, Name, Username, Email, IsActive, UserType, ProfileId, Profile.Name, UserRoleId, UserRole.Name, LastLoginDate ${tail}`,
      `SELECT Id, Name, Username, IsActive, ProfileId, Profile.Name, LastLoginDate ${tail}`
    ], {key: options.key || `recent-users:${limit}`, ...options}, "recent-users", "recent-users");
  }

  /** Custom fields changed most recently, on every object, each with its API name and its object's. */
  async recentCustomFields({limit = 50, ...options} = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError("limit must be between 1 and 200");
    const result = await this.queryTooling("SELECT Id, DeveloperName, NamespacePrefix, TableEnumOrId, LastModifiedDate, LastModifiedBy.Name "
      + `FROM CustomField ORDER BY LastModifiedDate DESC LIMIT ${limit}`, {key: options.key || `recent-custom-fields:${limit}`, ...options});
    return {records: await this._withObjectNames(result?.records || [], options)};
  }

  /**
   * The org's own Apex classes or Visualforce pages, changed most recently first. Installed packages'
   * code is left out unless the org has nothing else (a packaging org's code carries its namespace).
   */
  async recentCode(type, {limit = 50, ...options} = {}) {
    const fields = {ApexClass: "Id, Name, NamespacePrefix, Status, ApiVersion, LastModifiedDate, LastModifiedBy.Name",
      ApexPage: "Id, Name, MasterLabel, NamespacePrefix, ApiVersion, LastModifiedDate, LastModifiedBy.Name"}[type];
    if (!fields) throw new TypeError("type must be ApexClass or ApexPage");
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new TypeError("limit must be between 1 and 200");
    const run = where => this.query(`SELECT ${fields} FROM ${type}${where} ORDER BY LastModifiedDate DESC LIMIT ${limit}`,
      {key: `recent-code:${type}:${where}:${limit}`, ...options});
    const own = await run(" WHERE NamespacePrefix = null");
    if (own?.records?.length) return {records: own.records, managedIncluded: false};
    return {records: (await run(""))?.records || [], managedIncluded: true};
  }

  /** The automation that runs on every save: active record-triggered flows and active (unmanaged) Apex triggers. */
  async activeSaveAutomation({limit = 4, ...options} = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new TypeError("limit must be between 1 and 20");
    const sources = {
      Flow: async () => (await this.query("SELECT DurableId, ApiName, Label, TriggerType, TriggerObjectOrEventLabel, LastModifiedDate FROM FlowDefinitionView "
        + "WHERE IsActive = true AND TriggerType IN ('RecordBeforeSave', 'RecordAfterSave', 'RecordBeforeDelete') "
        + `ORDER BY LastModifiedDate DESC LIMIT ${limit}`, {key: `save-automation:Flow:${limit}`, ...options}))?.records || [],
      ApexTrigger: async () => (await this.query("SELECT Id, Name, TableEnumOrId, LastModifiedDate FROM ApexTrigger "
        + `WHERE Status = 'Active' AND NamespacePrefix = null ORDER BY LastModifiedDate DESC LIMIT ${limit}`, {key: `save-automation:ApexTrigger:${limit}`, ...options}))
        ?.records || []
    };
    return this._settleSources(sources, options.signal);
  }

  /** How many records each object holds (Salesforce's own approximate counts); cached for ten minutes. */
  async getRecordCounts(options = {}) {
    const response = await this.rest(`/services/data/v${this.apiVersion}/limits/recordCount`, {
      method: "GET",
      key: options.key || "record-counts",
      cacheKey: options.cacheKey || "record-counts",
      maxAgeMs: options.maxAgeMs ?? 10 * 60_000,
      retryable: true,
      ...options
    });
    return (response?.sObjects || []).filter(row => typeof row?.name === "string" && Number.isFinite(row.count));
  }

  /** Runs named sources at once: {records: {name: rows}, failures: [{kind, message}]}; a cancellation stops them all. */
  async _settleSources(sources, signal) {
    const names = Object.keys(sources);
    const settled = await Promise.allSettled(names.map(name => sources[name]()));
    const records = {};
    const failures = [];
    settled.forEach((outcome, index) => {
      if (outcome.status === "fulfilled") {
        records[names[index]] = outcome.value;
        return;
      }
      if (outcome.reason?.category === ERROR_CATEGORIES.CANCELLED || signal?.aborted) throw outcome.reason;
      records[names[index]] = [];
      failures.push({kind: names[index], message: outcome.reason?.message || "Salesforce did not answer."});
    });
    return {records, failures};
  }

  /** One field's definition (its DurableId holds a custom field's own Id, which the dependency index knows). */
  getFieldDefinition(objectApiName, fieldName, options = {}) {
    const object = requireApiName(objectApiName, "objectApiName", false);
    const field = requireApiName(fieldName, "fieldName", false);
    return this.queryTooling("SELECT DurableId, QualifiedApiName, Label, DataType, EntityDefinition.QualifiedApiName FROM FieldDefinition "
      + `WHERE EntityDefinition.QualifiedApiName = '${object}' AND QualifiedApiName = '${field}' LIMIT 1`,
    {key: options.key || `field-definition:${object}.${field}`, ...options});
  }

  /** The profiles and permission sets that grant Read or Edit on one field. */
  getFieldGrants(objectApiName, fieldName, options = {}) {
    const object = requireApiName(objectApiName, "objectApiName", false);
    const field = requireApiName(fieldName, "fieldName", false);
    return this.query("SELECT ParentId, Parent.Label, Parent.Name, Parent.IsOwnedByProfile, Parent.Profile.Name, PermissionsRead, PermissionsEdit "
      + `FROM FieldPermissions WHERE SobjectType = '${object}' AND Field = '${object}.${field}'`,
    {key: options.key || `field-grants:${object}.${field}`, allPages: true, ...options});
  }

  /** How many active users hold Edit on one field, through any profile, permission set or group. */
  async countFieldEditors(objectApiName, fieldName, options = {}) {
    const object = requireApiName(objectApiName, "objectApiName", false);
    const field = requireApiName(fieldName, "fieldName", false);
    const response = await this.query("SELECT COUNT_DISTINCT(AssigneeId) n FROM PermissionSetAssignment WHERE Assignee.IsActive = true "
      + `AND PermissionSetId IN (SELECT ParentId FROM FieldPermissions WHERE SobjectType = '${object}' AND Field = '${object}.${field}' `
      + "AND PermissionsEdit = true)", {key: options.key || `field-editors:${object}.${field}`, ...options});
    const value = response?.records?.[0]?.n;
    if (!Number.isFinite(value)) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not return the count of users.");
    return value;
  }

  /** How many records (that you can see) there are, and how many hold a value in one field. */
  async countFieldValues(objectApiName, fieldName, options = {}) {
    const object = requireApiName(objectApiName, "objectApiName", false);
    const field = requireApiName(fieldName, "fieldName", false);
    const response = await this.query(`SELECT COUNT(Id) total, COUNT(${field}) c0 FROM ${object}`,
      {key: options.key || `field-fill:${object}.${field}`, ...options});
    const row = response?.records?.[0];
    if (!row || !Number.isFinite(row.total)) throw new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, "Salesforce did not return the counts.");
    return {total: row.total, filled: Number.isFinite(row.c0) ? row.c0 : null};
  }

  /** The values one field holds most often (picklists and checkboxes), with how many records hold each. */
  async topFieldValues(objectApiName, fieldName, {limit = 25, ...options} = {}) {
    const object = requireApiName(objectApiName, "objectApiName", false);
    const field = requireApiName(fieldName, "fieldName", false);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new TypeError("limit must be between 1 and 50");
    const response = await this.query(`SELECT ${field} v, COUNT(Id) n FROM ${object} WHERE ${field} != null GROUP BY ${field} `
      + `ORDER BY COUNT(Id) DESC LIMIT ${limit}`, {key: options.key || `field-values:${object}.${field}:${limit}`, ...options});
    return (response?.records || []).map(row => ({value: row.v, count: row.n})).filter(row => row.value != null && Number.isFinite(row.count));
  }

  /** The code of a few Apex classes or triggers (managed package code comes back hidden). */
  getApexSources(type, ids, options = {}) {
    if (!["ApexClass", "ApexTrigger"].includes(type)) throw new TypeError("type must be ApexClass or ApexTrigger");
    const list = requireSalesforceIds(ids, "ids");
    if (list.length > 25) throw new TypeError("At most 25 sources at a time");
    return this.queryTooling(`SELECT Id, Name, NamespacePrefix, Body FROM ${type} WHERE Id IN (${toSoqlIdList(list)})`,
      {key: options.key || `apex-sources:${type}:${list.join(",")}`, ...options});
  }

  /**
   * Test coverage of one Apex class or trigger from the last test run: lines covered and not, and
   * the test classes (and methods) that cover it.
   */
  async getApexTestCoverage(classOrTriggerId, options = {}) {
    const id = requireSalesforceId(classOrTriggerId, "classOrTriggerId");
    const [aggregate, coverage] = await Promise.all([
      this.queryTooling(`SELECT NumLinesCovered, NumLinesUncovered FROM ApexCodeCoverageAggregate WHERE ApexClassOrTriggerId = '${id}'`,
        {key: `apex-coverage-aggregate:${id}`, ...options}),
      this.queryTooling(`SELECT ApexTestClassId, TestMethodName FROM ApexCodeCoverage WHERE ApexClassOrTriggerId = '${id}'`,
        {key: `apex-coverage-tests:${id}`, allPages: true, ...options})
    ]);
    const methods = new Map();
    for (const row of coverage?.records || []) {
      if (!row.ApexTestClassId) continue;
      if (!methods.has(row.ApexTestClassId)) methods.set(row.ApexTestClassId, new Set());
      if (row.TestMethodName) methods.get(row.ApexTestClassId).add(row.TestMethodName);
    }
    const testIds = [...methods.keys()].slice(0, 100);
    const names = testIds.length ? (await this.queryTooling(`SELECT Id, Name, NamespacePrefix FROM ApexClass WHERE Id IN (${toSoqlIdList(testIds)})`,
      {key: `apex-test-names:${testIds.join(",")}`, ...options}))?.records || [] : [];
    const nameOf = new Map(names.map(row => [row.Id, row.NamespacePrefix ? `${row.NamespacePrefix}__${row.Name}` : row.Name]));
    const row = aggregate?.records?.[0] || null;
    return {covered: row ? row.NumLinesCovered ?? null : null,
      uncovered: row ? row.NumLinesUncovered ?? null : null,
      tests: testIds.map(testId => ({id: testId, name: nameOf.get(testId) || testId, methods: [...methods.get(testId)].sort()}))
        .sort((left, right) => left.name.localeCompare(right.name))};
  }

  /** When one Apex trigger runs: its object, status and the save events it handles. */
  getApexTriggerDetail(triggerId, options = {}) {
    const id = requireSalesforceId(triggerId, "triggerId");
    return this.queryTooling("SELECT Id, Name, NamespacePrefix, TableEnumOrId, Status, UsageBeforeInsert, UsageAfterInsert, UsageBeforeUpdate, "
      + `UsageAfterUpdate, UsageBeforeDelete, UsageAfterDelete, UsageAfterUndelete FROM ApexTrigger WHERE Id = '${id}'`,
    {key: options.key || `apex-trigger-detail:${id}`, ...options});
  }

  /** One validation rule with its formula (the Metadata column is read one record at a time). */
  getValidationRuleDetail(ruleId, options = {}) {
    const id = requireSalesforceId(ruleId, "ruleId");
    return this.queryTooling("SELECT Id, ValidationName, Active, ErrorMessage, ErrorDisplayField, EntityDefinition.QualifiedApiName, Metadata "
      + `FROM ValidationRule WHERE Id = '${id}'`, {key: options.key || `validation-rule-detail:${id}`, ...options});
  }

  /**
   * One record in the Recycle Bin, by Id (queryAll sees deleted records; query does not). Null when
   * it is not there. Object and field names are validated API names.
   */
  async findDeletedRecord(objectApiName, recordId, fields = [], options = {}) {
    const name = requireApiName(objectApiName, "objectApiName", false);
    const id = requireSalesforceId(recordId, "recordId");
    const columns = ["Id", ...fields.map(field => requireApiName(field, "field", false)).filter(field => field !== "Id")];
    const soql = `SELECT ${columns.join(", ")} FROM ${name} WHERE Id = '${id}' AND IsDeleted = true LIMIT 1`;
    const result = await this.rest(`/services/data/v${this.apiVersion}/queryAll/?q=${encodeURIComponent(soql)}`,
      {method: "GET", key: options.key || `deleted-record:${id}`, ...options});
    return result?.records?.[0] || null;
  }

  /** Get native metadata dependencies for one explicitly requested component. */
  getDependencies(componentId, {direction = "dependsOn", ...options} = {}) {
    const id = requireSalesforceId(componentId, "componentId");
    if (!["dependsOn", "usedBy"].includes(direction)) {
      throw new TypeError("direction must be dependsOn or usedBy");
    }
    const idField = direction === "usedBy" ? "RefMetadataComponentId" : "MetadataComponentId";
    return this.queryTooling(
      "SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType, RefMetadataComponentId, "
        + "RefMetadataComponentName, RefMetadataComponentType, RefMetadataComponentNamespace "
        + `FROM MetadataComponentDependency WHERE ${idField} = '${id}'`,
      {key: options.key || `dependencies:${direction}:${id}`, ...options}
    );
  }

  /**
   * Metadata API call via SOAP. `method` is the Metadata API operation
   * (retrieve, deploy, checkDeployStatus, readMetadata, listMetadata, ...).
   * Default `retryable: false` — deployment-style operations must never be
   * auto-retried. Reads (readMetadata/listMetadata) may opt in.
   */
  metadata(method, args = {}, {headers = null, retryable = false, key = null, responseMeta = null} = {}) {
    return this.planner.plan({
      key: key || `metadata:${method}`,
      retryable: retryable && SAFE_METADATA_RETRY_METHODS.has(method),
      useBudget: true,
      execute: async () => {
        const wsdl = this.sfConn.wsdl(this.apiVersion, "Metadata");
        const soapOptions = {...(headers ? {headers} : {}), ...(responseMeta ? {responseMeta} : {})};
        try {
          return await this.sfConn.soap(wsdl, method, args, soapOptions);
        } catch (error) {
          const normalized = normalizeSoapError(error, {method});
          normalized.responseMeta = responseMeta;
          throw normalized;
        }
      }
    }).then(result => result.data);
  }

  /**
   * Explicit unsupported-capability error for surfaces that need to signal
   * "not available through this core" (e.g. streaming).
   */
  unsupportedCapability(name) {
    return new SalesforceError(
      ERROR_CATEGORIES.UNSUPPORTED_CAPABILITY,
      `Capability not supported by the shared intelligence core: ${name}`,
      {method: name}
    );
  }

  /** Single low-level execution path used by every REST-derived capability. */
  async _executeRest(url, options) {
    try {
      return await this.sfConn.rest(url, {...this.sfConnDefaults, ...options});
    } catch (error) {
      throw normalizeRestError(error, {url, method: options.method || "GET"});
    }
  }

  /** Existing sfConn transport with safe response status/timing capture. */
  async _executeRestWithMeta(url, options) {
    const responseMeta = {};
    try {
      const data = await this.sfConn.rest(url, {...this.sfConnDefaults, ...options, responseMeta});
      return {data, meta: responseMeta};
    } catch (error) {
      const normalized = normalizeRestError(error, {url, method: options.method || "GET"});
      normalized.responseMeta = responseMeta;
      throw normalized;
    }
  }
}

function requireSalesforceId(value, name) {
  if (typeof value !== "string" || !/^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(value)) {
    throw new TypeError(`${name} must be a 15- or 18-character Salesforce ID`);
  }
  return value;
}

function requireMetadataFullName(value, name) {
  if (typeof value !== "string" || !value.trim() || value === "*" || value.length > 400) {
    throw new TypeError(`${name} must be a concrete Metadata API fullName`);
  }
  return value.trim();
}

function requireSearchTerm(value, name) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 255) {
    throw new TypeError(`${name} must contain between 1 and 255 characters`);
  }
  return value.trim();
}

function escapeSoqlLike(value) {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")
    .replaceAll("%", "\\%").replaceAll("_", "\\_");
}

/** A value for an exact `=` comparison: only the quote and backslash are special there. */
function escapeSoqlString(value) {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

/** A SOSL FIND term: reserved characters escaped, then a prefix search; null under 2 characters. */
function soslSearchTerm(value) {
  const escaped = String(value).trim().slice(0, 100).replace(/[?&|!{}[\]()^~*:\\"'+-]/g, character => `\\${character}`);
  return escaped.length >= 2 ? `${escaped}*` : null;
}

function mergeSearchResponses(responses, limit, identity) {
  const records = [];
  const seen = new Set();
  for (const response of responses) {
    for (const record of response?.records || []) {
      const key = identity(record);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      records.push(record);
    }
  }
  records.sort((left, right) => String(left.Label || left.QualifiedApiName || left.DurableId)
    .localeCompare(String(right.Label || right.QualifiedApiName || right.DurableId)));
  return {records: records.slice(0, limit),
    totalSize: records.length,
    done: true,
    searchQueriesUsed: responses.length};
}

function requireApiName(value, name, field) {
  const pattern = field
    ? /^[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*$/
    : /^[A-Za-z][A-Za-z0-9_]*$/;
  if (typeof value !== "string" || value.length > 255 || !pattern.test(value)) {
    throw new TypeError(`${name} must be a valid ${field ? "Object.Field" : "object"} API name`);
  }
  return value;
}

function isUnsupportedFieldError(error) {
  if (error?.category !== ERROR_CATEGORIES.BAD_REQUEST) return false;
  let body = "";
  try {
    body = JSON.stringify(error.body ?? error.original?.detail ?? "");
  } catch {
    body = "";
  }
  const detail = `${error.message || ""} ${body}`;
  if (/INVALID_TYPE|sObject type/i.test(detail)) return false;
  return /INVALID_FIELD|No such column|didn't understand relationship|field .* not supported in this api/i.test(detail);
}

function isSchemaCompatibilityError(error) {
  if (error?.category !== ERROR_CATEGORIES.BAD_REQUEST) return false;
  let body = "";
  try {
    body = JSON.stringify(error.body ?? error.original?.detail ?? "");
  } catch {
    body = "";
  }
  return /INVALID_TYPE|INVALID_FIELD|No such column|didn't understand relationship|sObject type .* not supported|not supported in this api/i
    .test(`${error.message || ""} ${body}`);
}

function paginationError(message, url) {
  return new SalesforceError(ERROR_CATEGORIES.MALFORMED_RESPONSE, message, {url, method: "GET"});
}

function flowDefinitionDiagnostic(record) {
  return {
    id: record.Id ?? null,
    label: record.MasterLabel ?? null,
    apiName: record.DeveloperName ?? null,
    packageState: record.ManageableState ?? null,
    activeVersionId: record.ActiveVersionId ?? null,
    latestVersionId: record.LatestVersionId ?? null
  };
}

function flowDefinitionViewDiagnostic(record) {
  return {
    id: record.DurableId ?? record.Id ?? null,
    label: record.Label ?? null,
    apiName: record.ApiName ?? null,
    packageState: record.ManageableState ?? null,
    namespacePrefix: record.NamespacePrefix ?? null,
    isTemplate: record.IsTemplate ?? null,
    activeVersionId: record.ActiveVersionId ?? null,
    latestVersionId: record.LatestVersionId ?? null
  };
}

function flowVersionDiagnostic(record) {
  return {
    id: record.Id ?? null,
    definitionId: record.DefinitionId ?? record.Definition?.Id ?? null,
    label: record.MasterLabel ?? null,
    apiName: record.Definition?.DeveloperName ?? null,
    packageState: record.ManageableState ?? null,
    status: record.Status ?? null,
    version: record.VersionNumber ?? null,
    type: record.ProcessType ?? null
  };
}

function normalizedFlowDiagnostic(record) {
  return {
    id: record.DurableId ?? null,
    label: record.Label ?? null,
    apiName: record.ApiName ?? null,
    packageState: record.PackageState ?? null,
    status: record.Status ?? null,
    version: record.LatestVersionNumber ?? null,
    type: record.ProcessType ?? null,
    searchableFields: [record.Label, record.ApiName].filter(Boolean)
  };
}

function queryPageDiagnostic(page, pageNumber, responseMeta = {}) {
  return {
    page: pageNumber,
    recordCount: Array.isArray(page?.records) ? page.records.length : 0,
    reportedTotalSize: Number.isFinite(page?.totalSize) ? page.totalSize : null,
    done: page?.done === true,
    hasNextRecordsUrl: Boolean(page?.nextRecordsUrl),
    httpStatus: responseMeta.status ?? null,
    durationMs: Number(responseMeta.durationMs) || 0
  };
}

function buildFlowDefinitionViewSummaries(definitions, limit, context = {}) {
  const recordsByIdentity = new Map();
  definitions.forEach(definition => {
    const durableId = definition.DurableId || definition.Id || null;
    const apiName = definition.ApiName || null;
    const identity = durableId || (apiName ? `api:${String(apiName).toLocaleLowerCase()}` : null);
    if (!identity) return;
    const namespacePrefix = definition.NamespacePrefix || null;
    const metadataFullName = namespacePrefix && apiName && !String(apiName).startsWith(`${namespacePrefix}__`)
      ? `${namespacePrefix}__${apiName}` : apiName;
    const activeVersionId = definition.ActiveVersionId || null;
    const latestVersionId = definition.LatestVersionId || activeVersionId;
    const latestVersionNumber = definition.VersionNumber ?? null;
    recordsByIdentity.set(identity, {
      DurableId: durableId,
      ApiName: apiName,
      Label: definition.Label || null,
      PackageState: definition.ManageableState || null,
      NamespacePrefix: namespacePrefix,
      IsTemplate: definition.IsTemplate ?? null,
      ActiveVersionId: activeVersionId,
      ActiveVersionNumber: activeVersionId && activeVersionId === latestVersionId ? latestVersionNumber : null,
      LatestVersionId: latestVersionId,
      LatestVersionNumber: latestVersionNumber,
      Status: definition.IsActive === true ? "Active"
      : (definition.IsActive === false ? "Inactive" : "unavailable"),
      ProcessType: definition.ProcessType || "unavailable",
      TriggerType: definition.TriggerType || "unavailable",
      TriggerObjectOrEventLabel: definition.TriggerObjectOrEventLabel || "unavailable",
      MetadataFullName: metadataFullName,
      MetadataNamespacePrefix: namespacePrefix,
      DiscoverySource: "FLOW_DEFINITION_VIEW"
    });
  });
  const records = [...recordsByIdentity.values()]
    .sort((a, b) => String(a.Label || a.ApiName || a.DurableId)
      .localeCompare(String(b.Label || b.ApiName || b.DurableId)));
  const limitedRecords = limit == null ? records : records.slice(0, limit);
  return {
    records: limitedRecords,
    source: "FlowDefinitionView",
    queryProfile: context.queryProfile || 0,
    truncated: Boolean(limit != null && records.length > limit),
    limitations: context.limitations || null,
    totalDefinitionCount: records.length,
    totalVersionCount: null
  };
}

function buildFlowDefinitionSummaries(definitions, versions, limit, context = {}) {
  const versionsById = new Map(versions.map(version => [version.Id, version]));
  const groupedVersions = new Map();
  versions.forEach(version => {
    const apiName = version.Definition?.DeveloperName || null;
    const groupKey = version.DefinitionId || version.Definition?.Id || (apiName ? `api:${apiName}` : null);
    if (!groupKey) return;
    if (!groupedVersions.has(groupKey)) groupedVersions.set(groupKey, []);
    groupedVersions.get(groupKey).push(version);
  });
  const sourceDefinitions = definitions.length
    ? [...new Map(definitions.map(definition => {
      const groupKey = definition.Id || (definition.DeveloperName ? `api:${definition.DeveloperName}` : null);
      return [groupKey, {...definition, groupKey}];
    }).filter(([groupKey]) => groupKey)).values()]
    : [...groupedVersions.keys()].map(groupKey => ({
      Id: groupKey.startsWith("api:") ? null : groupKey,
      DeveloperName: groupKey.startsWith("api:") ? groupKey.slice(4) : null,
      groupKey
    }));
  const records = sourceDefinitions.map(definition => {
    const nameGroupKey = definition.DeveloperName ? `api:${definition.DeveloperName}` : null;
    const candidates = (groupedVersions.get(definition.groupKey)
      || (nameGroupKey ? groupedVersions.get(nameGroupKey) : null) || []).slice()
      .sort((a, b) => Number(b.VersionNumber || 0) - Number(a.VersionNumber || 0));
    const active = versionsById.get(definition.ActiveVersionId)
      || candidates.find(item => String(item.Status).toLowerCase() === "active") || null;
    const latest = versionsById.get(definition.LatestVersionId) || candidates[0] || active;
    const apiName = definition.DeveloperName || latest?.Definition?.DeveloperName
      || active?.Definition?.DeveloperName || null;
    return {
      DurableId: definition.Id || latest?.DefinitionId || active?.DefinitionId || null,
      ApiName: apiName,
      Label: definition.MasterLabel || latest?.MasterLabel || active?.MasterLabel || null,
      PackageState: definition.ManageableState || latest?.ManageableState || active?.ManageableState || null,
      ActiveVersionId: definition.ActiveVersionId || active?.Id || null,
      ActiveVersionNumber: active?.VersionNumber ?? null,
      LatestVersionId: definition.LatestVersionId || latest?.Id || null,
      LatestVersionNumber: latest?.VersionNumber ?? null,
      Status: latest?.Status || (active ? "Active" : "unavailable"),
      ProcessType: latest?.ProcessType || active?.ProcessType || "unavailable",
      TriggerType: "unavailable",
      TriggerObjectOrEventLabel: "unavailable"
    };
  }).filter(item => item.DurableId || item.ApiName || item.LatestVersionId || item.ActiveVersionId)
    .sort((a, b) => String(a.Label || a.ApiName || a.DurableId)
      .localeCompare(String(b.Label || b.ApiName || b.DurableId)));
  const limitedRecords = limit == null ? records : records.slice(0, limit);
  return {
    records: limitedRecords,
    source: context.source || "Flow",
    definitionQueryProfile: context.definitionQueryProfile ?? null,
    queryProfile: context.queryProfile || 0,
    truncated: Boolean(limit != null && records.length > limit),
    limitations: context.limitations || null,
    totalVersionCount: context.totalVersionCount ?? versions.length,
    totalDefinitionCount: sourceDefinitions.length
  };
}

/** Identity query profiles for PermissionSet rows (system fields are added in chunks). */
function permissionSetIdentityQueries(where, tail = "") {
  return [
    "SELECT Id, Name, Label, Description, NamespacePrefix, IsOwnedByProfile, ProfileId, Profile.Name, "
      + `LicenseId, License.Name, HasActivationRequired, Type, PermissionSetGroupId FROM PermissionSet WHERE ${where}${tail}`,
    "SELECT Id, Name, Label, Description, NamespacePrefix, IsOwnedByProfile, ProfileId, Profile.Name, "
      + `LicenseId, License.Name, HasActivationRequired FROM PermissionSet WHERE ${where}${tail}`,
    "SELECT Id, Name, Label, Description, NamespacePrefix, IsOwnedByProfile, ProfileId, Profile.Name "
      + `FROM PermissionSet WHERE ${where}${tail}`,
    `SELECT Id, Name, Label, IsOwnedByProfile, ProfileId, Profile.Name FROM PermissionSet WHERE ${where}${tail}`,
    `SELECT Id, Name, Label, IsOwnedByProfile, ProfileId FROM PermissionSet WHERE ${where}${tail}`
  ];
}

function requireUserRelation(relation) {
  if (relation === "owned") return "OwnerId";
  if (relation === "created") return "CreatedById";
  throw new TypeError("relation must be owned or created");
}

export function shareTableFor(objectApiName) {
  if (STANDARD_SHARE_TABLES[objectApiName]) return STANDARD_SHARE_TABLES[objectApiName];
  if (/^[A-Za-z][A-Za-z0-9_]*__c$/.test(objectApiName)) {
    return {object: objectApiName.replace(/__c$/, "__Share"), parentField: "ParentId", levelField: "AccessLevel"};
  }
  return null;
}

function requireSalesforceIds(values, name) {
  if (!Array.isArray(values) || values.length === 0 || values.length > 200) {
    throw new TypeError(`${name} must contain between 1 and 200 Salesforce IDs`);
  }
  return values.map(value => requireSalesforceId(value, name));
}

function requireSystemPermissionFields(values) {
  const fields = values == null ? [...SUPPORTED_SYSTEM_PERMISSION_FIELDS] : values;
  // Orgs with Industries clouds or Agentforce have well over 500 Permissions* fields; they are read in chunks.
  if (!Array.isArray(fields) || fields.length === 0 || fields.length > MAX_SYSTEM_PERMISSION_FIELDS
    || fields.some(field => typeof field !== "string" || !/^Permissions[A-Za-z0-9_]+$/.test(field))) {
    throw new TypeError(`systemPermissionFields must contain between 1 and ${MAX_SYSTEM_PERMISSION_FIELDS} PermissionSet Permissions* fields`);
  }
  return [...new Set(fields)];
}

function toSoqlIdList(ids) {
  return ids.map(id => `'${id}'`).join(", ");
}

function toSoqlStringList(values, name) {
  if (!Array.isArray(values) || values.length === 0 || values.some(value => typeof value !== "string" || value === "")) {
    throw new TypeError(`${name} must be a non-empty array of strings`);
  }
  return values.map(value => `'${value.replaceAll("'", "\\'")}'`).join(", ");
}
