# Phase 1 — Shared Intelligence Foundation

Status: **implemented** (documentation reflects the actual modules).

This is the reusable, client-side foundation consumed by every future feature
(Flow Intelligence, Permission Analysis, Likely Unused, Contextual AI). It adds
**no feature logic**, **no backend**, and **no second Salesforce connection**.

```
USER/UI
→ FEATURE SERVICES            (future phases — none added in Phase 1)
→ SHARED INTELLIGENCE CORE    (addon/shared — this phase)
→ SALESFORCE CAPABILITY LAYER
→ EXISTING sfConn             (addon/inspector.js — untouched, still the transport)
→ SALESFORCE
```

## Modules

All code lives in `addon/shared/` (import-pure ES modules, no browser globals at
module scope → runnable in Node for unit tests) and is surfaced through
`addon/shared/index.js`.

| Module | Responsibility |
|---|---|
| `errors.js` | Error normalization into stable categories |
| `component-model.js` | Canonical component identity + well-known types |
| `relationship-model.js` | Typed relationships between components |
| `evidence-model.js` | Evidence records + evidence sets backing conclusions |
| `request-planner.js` | Dedupe / bounded concurrency / batching / retry / cache / budget |
| `capability-layer.js` | Thin, stable wrapper **over** `sfConn` (REST, query, GraphQL, Metadata SOAP, session passthrough) |
| `cache.js` | `fresh / stale / missing / unavailable` semantics + `CacheStore` + `DataCache` reuse adapter |
| `storage.js` | Memory / localStorage-preferences / IndexedDB tiers |
| `idb.js` | IndexedDB facade plus bounded intelligence-artifact repository |
| `index.js` | Barrel export (single import for features) |

`addon/shared/package.json` declares `"type": "module"` scoped to that folder so
Node imports these `.js` modules as ESM **without** changing the repo-wide
CommonJS scripts (`scripts/*.js`) or root package type.
## Relationship types

`RELATIONSHIP_TYPES`: `nativeDependency`, `staticReference`, `derivedReference`,
`runtimeEvidence`, `usage`, `permission`, `containment`. Every relationship
carries `source`, `target`, `type`, `evidenceId`, `confidence`, `timestamp`.
Not every relationship is labeled "dependency" — that is a Phase-0 requirement
now enforced by the model.

## Evidence model

Evidence records contain a stable id, source type, source component, source
reference, retrieval timestamp, confidence, details/payload, and limitations.
The source reference is distinct from the API endpoint and avoids retaining a
raw metadata payload merely to explain a result.

`createEvidence` → `{kind, id, sourceType, sourceComponent, api, retrievedAt,
confidence, payload, reference, limitations}`. `EVIDENCE_SOURCE_TYPES` includes
nativeDependency, staticReference, apiQuery, apiRead, localAnalysis,
runtimeObservation, localHistory, userReported, aggregate. `createEvidenceSet`
bundles evidence behind an analytical conclusion (e.g. "Possibly Unused" backed
by zero-native + zero-static + no-observed-history items). Unsupported certainty
is never encoded — confidence and limitations are per-evidence.

## Cache semantics

`CACHE_STATES`: `fresh` / `stale` / `missing` / `unavailable`. Every entry keeps
`timestamp` + `durationHours` so freshness is self-describing. Entries without a
timestamp are **stale**, never fresh. The planner only serves data on `fresh`;
anything else re-executes. `forceRefresh: true` bypasses a fresh cache only
when the caller explicitly requests current Salesforce data. `DataCacheBackedStore` reuses the existing
`addon/utils.js DataCache` (storage-key contract `{sfHost}_cache_{cacheKey}`)
with injected static methods, so this phase keeps the repo's existing cache.

## Storage schema

- **Memory** → `MemoryStorage` (ephemeral state).
- **localStorage** → `LocalStorageBacked` (small preferences/configuration only).
- **IndexedDB** → `NativeIDBStore` (browser) / `InMemoryIDBStore` (tests),
  stores declare `maxEntries` / `maxAgeMs` and writes evict oldest first
  (bounded growth). `IntelligenceRepository` permits only canonical
  components, relationships, evidence, compact snapshots, and evidence-linked
  analysis results. It rejects raw Salesforce-record payloads.
- No arbitrary SObject persistence, no token duplication, no local org mirror.

## Request planner behavior

`RequestPlanner` (import-pure, clock/sleep injectable):
1. Cache check (serve only `fresh`).
2. In-flight dedupe by `key`.
3. Per-window request budget (`maxRequestsPerWindow`, opt-in) → `budgetExceeded`.
4. Bounded concurrency (async semaphore).
5. Retry only `retryable: true` AND transient category (rate-limit/server/network/timeout) — auth failures and destructive ops are never auto-retried (default `retryable: false`).
6. `batch(items, {batchSize, stopOnError})` runs sequential batches.
7. Logical `abort(key)` cancellation → `cancelled`.

## Error categories

`ERROR_CATEGORIES`: authentication, authorization, badRequest, notFound,
rateLimited, serverError, networkFailure, timeout, unsupportedCapability,
malformedResponse, cancelled, budgetExceeded, unknown. `normalizeRestError`
maps `sfConn.rest` shapes (Unauthorized/Forbidden/status-0/AbortError/SFDC error
body); `normalizeSoapError` maps SOAP fault codes. Original error/status/url/
body are preserved for debugging. "Field not returned" is never inferred as
"permission denied" — only Salesforce-established 401/403/fault roads map to
auth/authz.

## Test architecture

- **Unit**: `npm run test:unit` (an explicit Node-compatible list of test
  files). Files:
  `errors.test.mjs`, `models.test.mjs`, `cache.test.mjs`, `storage.test.mjs`,
  `idb.test.mjs`, `request-planner.test.mjs`, `capability-layer.test.mjs`.
  Import the shared modules through `addon/shared/index.js` (ESM via the scoped
  `addon/shared/package.json`).
- **E2E (unchanged)**: Playwright mock suite (`npm run test:e2e`).
- The Playwright suite is untouched; no existing page/module imports the shared
  core yet (features begin in Phase 2), so there is no runtime regression
  surface from this phase.

## Acceptance mapping

| Requirement | Where |
|---|---|
| No backend / remote DB | none added; capability layer only over `sfConn` |
| One connector | `SalesforceCapabilityLayer` requires + wraps the existing `sfConn` |
| Component model | `component-model.js` |
| Relationship model | `relationship-model.js` |
| Evidence model | `evidence-model.js` |
| Request planner | `request-planner.js` |
| Cache semantics | `cache.js` (fresh/stale/missing/unavailable) |
| IndexedDB foundation | `idb.js` (bounded growth) |
| Local storage | `storage.js` (memory / prefs / IDB tiers) |
| Error normalization | `errors.js` |
| Unit tests | `tests/unit/*.test.mjs` |
| Documentation | this document + `storage-map.md` + `risk-constraint-register.md` |

## Capability-layer contracts

The justified future-feature read contracts are `getFlowDefinition`,
`queryTooling`, `getPermissionAssignments`, `getObjectPermissions`,
`getFieldPermissions`, and `getDependencies`. They validate caller-supplied
Salesforce IDs, scope queries to those IDs, and use the same REST/Tooling path;
they do not fetch an entire org or create another client.

`SalesforceCapabilityLayer` requires the existing `sfConn` in its constructor
and throws if absent — it is structurally incapable of creating a second
connector. Resolved capabilities (no speculative API): `rest`, `query` (SOQL,
normal + Tooling, optional `allPages` pagination), `graphql`, `metadata`
(Metadata API SOAP), `session` (passthrough to `sfConn.getSession`, never
re-implemented). `sessionState` exposes only `{hostname, hasSession}` — never the
token. Streaming is intentionally not added (event-monitor already owns CometD).
Every call routes through the shared planner; errors are normalized.

## Canonical component model

`createComponent` produces a frozen, JSON-safe component:
`{kind, id, type, apiName, namespace, qualifiedName, label, orgId, metadata, retrievedAt, key}`.
The stable `key` is `{orgId}:{type}:{qualifiedName}` (orgId optional). Well-known
`COMPONENT_TYPES` include CustomObject, CustomField, ApexClass, ApexTrigger,
Flow, ValidationRule, Layout, PermissionSet, Profile, User, LightningPage.
Feature-specific structures stay in features; this model stays thin.
