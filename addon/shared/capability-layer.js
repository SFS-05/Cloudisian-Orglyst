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
  constructor({sfConn = null, apiVersion = null, planner = null, cacheStore = null, diagnostic = null} = {}) {
    if (!sfConn) {
      throw new TypeError("SalesforceCapabilityLayer requires sfConn (the existing connector)");
    }
    this.sfConn = sfConn;
    this.apiVersion = apiVersion || sfConn.apiVersion || "66.0";
    this.planner = planner || new RequestPlanner(DEFAULT_PLANNER_LIMITS);
    this.defaultCacheStore = cacheStore || null;
    this.diagnostic = typeof diagnostic === "function" ? diagnostic : null;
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
    return this.query(
      "SELECT Id, AssigneeId, PermissionSetId, PermissionSet.Name, PermissionSet.Label, PermissionSet.IsOwnedByProfile "
        + `FROM PermissionSetAssignment WHERE ${filters.join(" AND ")}`,
      {key: options.key || `permission-assignments:${filters.join("|")}`, ...options}
    );
  }

  /** Get ObjectPermissions only for explicitly supplied permission sets. */
  getObjectPermissions(permissionSetIds, options = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    return this.query(
      "SELECT Id, ParentId, SObjectType, PermissionsCreate, PermissionsRead, PermissionsEdit, PermissionsDelete, "
        + "PermissionsViewAllRecords, PermissionsModifyAllRecords FROM ObjectPermissions "
        + `WHERE ParentId IN (${toSoqlIdList(ids)})`,
      {key: options.key || `object-permissions:${ids.join(",")}`, ...options}
    );
  }

  /** Get FieldPermissions only for explicitly supplied permission sets. */
  getFieldPermissions(permissionSetIds, {fieldApiNames = null, ...options} = {}) {
    const ids = requireSalesforceIds(permissionSetIds, "permissionSetIds");
    const fieldFilter = fieldApiNames == null ? "" : ` AND Field IN (${toSoqlStringList(fieldApiNames, "fieldApiNames")})`;
    return this.query(
      "SELECT Id, ParentId, SObjectType, Field, PermissionsRead, PermissionsEdit FROM FieldPermissions "
        + `WHERE ParentId IN (${toSoqlIdList(ids)})${fieldFilter}`,
      {key: options.key || `field-permissions:${ids.join(",")}:${fieldApiNames ? fieldApiNames.join(",") : "all"}`,
        ...options}
    );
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
      return await this.sfConn.rest(url, options);
    } catch (error) {
      throw normalizeRestError(error, {url, method: options.method || "GET"});
    }
  }

  /** Existing sfConn transport with safe response status/timing capture. */
  async _executeRestWithMeta(url, options) {
    const responseMeta = {};
    try {
      const data = await this.sfConn.rest(url, {...options, responseMeta});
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

function requireSalesforceIds(values, name) {
  if (!Array.isArray(values) || values.length === 0 || values.length > 200) {
    throw new TypeError(`${name} must contain between 1 and 200 Salesforce IDs`);
  }
  return values.map(value => requireSalesforceId(value, name));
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
