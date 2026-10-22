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
  "EmailTemplate", "CustomLabel", "StaticResource"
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
    const objectIds = [...new Set((result.records || []).map(record => record.TableEnumOrId)
      .filter(value => typeof value === "string" && /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(value)))];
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
    return {
      ...result,
      records: (result.records || []).map(record => ({
        ...record,
        // The field's API name, which DeveloperName is not: it has neither the namespace nor __c.
        QualifiedApiName: customFieldApiName(record.DeveloperName, record.NamespacePrefix),
        EntityDefinition: objectNames.has(record.TableEnumOrId)
          ? {QualifiedApiName: objectNames.get(record.TableEnumOrId)} : record.EntityDefinition
      }))
    };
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
    const rawTerm = requireSearchTerm(searchTerm, "searchTerm");
    const term = escapeSoqlLike(rawTerm);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new TypeError("limit must be between 1 and 100");
    const key = options.key || `permission-object-search:${term}:${limit}`;
    const responses = [];
    const isId = /^[a-zA-Z0-9]{15}(?:[a-zA-Z0-9]{3})?$/.test(rawTerm);
    if (isId || /^[A-Za-z][A-Za-z0-9_]{0,254}$/.test(rawTerm)) {
      // Keep API-name underscores literal. LIKE treats underscores as wildcards,
      // so exact object lookups should not depend on LIKE-pattern escaping.
      const literal = rawTerm.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
      responses.push(await this.queryTooling(
        "SELECT DurableId, QualifiedApiName, Label FROM EntityDefinition "
          + `WHERE ${isId ? "DurableId" : "QualifiedApiName"} = '${literal}' LIMIT ${limit}`,
        {...options, key: `${key}:exact`}
      ));
    }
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
        fields: "Id, Name, NamespacePrefix, ContentType, CacheControl, LastModifiedDate"}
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
   * Native metadata dependencies for a batch of components, one direction.
   * Impact Analysis walks the dependency graph level by level with this: one
   * IN-list query per level instead of one query per component. Ids are
   * chunked so the GET URL stays well under Salesforce's limit.
   */
  async listDependenciesFor(componentIds, {direction = "dependsOn", batchSize = 100, ...options} = {}) {
    const ids = requireSalesforceIds(componentIds, "componentIds");
    if (!["dependsOn", "usedBy"].includes(direction)) {
      throw new TypeError("direction must be dependsOn or usedBy");
    }
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 200) {
      throw new TypeError("batchSize must be between 1 and 200");
    }
    if (!ids.length) return {records: [], totalSize: 0, done: true};
    const idField = direction === "usedBy" ? "RefMetadataComponentId" : "MetadataComponentId";
    const records = [];
    for (let index = 0; index < ids.length; index += batchSize) {
      if (options.signal?.aborted) throw new Error("Dependency listing cancelled");
      const chunk = ids.slice(index, index + batchSize);
      const page = await this.queryTooling(
        "SELECT MetadataComponentId, MetadataComponentName, MetadataComponentType, RefMetadataComponentId, "
          + "RefMetadataComponentName, RefMetadataComponentType, RefMetadataComponentNamespace "
          + `FROM MetadataComponentDependency WHERE ${idField} IN (${toSoqlIdList(chunk)}) `
          + "ORDER BY MetadataComponentName, RefMetadataComponentType, RefMetadataComponentName",
        {key: `dependencies:${direction}:batch:${chunk[0]}:${chunk.length}`, allPages: true, ...options}
      );
      records.push(...(page.records || []));
    }
    return {records, totalSize: records.length, done: true};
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
