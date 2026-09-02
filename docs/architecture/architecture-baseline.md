# Architecture Baseline

Status: **Phase 0 — snapshot of the repository before the Developer Intelligence Workbench work begins.**
Commit under analysis: `c7f5e3372763957cbbc6f46d8faec4eb9e5175a9` (branch `releaseCandidate`), version `2.1.0` (MV3).

## 1. Repository layout

```
├─ addon/                  Extension source (loaded directly, no bundler for runtime code)
│  ├─ manifest.json        Chrome MV3 manifest
│  ├─ manifest-firefox.json Firefox MV2 manifest
│  ├─ background.js        Service worker: cookies, session lookup, windows, keyboard commands
│  ├─ inspector.js         *** sfConn — the single Salesforce connector (protected asset) ***
│  ├─ utils.js             Shared utilities, Constants, DataCache, StorageHistory, PromptTemplate (Einstein/Agentforce), getSobjectsList
│  ├─ api-statistics.js    REST/SOAP call debug statistics (localStorage-backed)
│  ├─ data-load.js         DescribeInfo (SObject describe cache), Enumerable, initScrollTable (virtualized table)
│  ├─ csv-parse.js         CSV parser for Data Import
│  ├─ links.js             Setup quick links catalog
│  ├─ setup-links.js       Object/field setup links
│  ├─ button.js            Content script: injects Inspector button + popup iframe
│  ├─ inspect-inline.js    Content script: inline record inspection on detail pages
│  ├─ inject.js            In-page script (web accessible)
│  ├─ popup.js             Popup app (React, injected as iframe into Salesforce pages)
│  ├─ data-export.js       Data Export (SOQL / SOSL / GraphQL / queryAll / tooling)
│  ├─ data-import.js       Data Import (SOAP upsert/insert/update/delete in batches)
│  ├─ inspect.js           Inspect / Show all data for one record (field usage evidence)
│  ├─ metadata-retrieve.js         Download/Deploy metadata (Metadata API SOAP, REST deployRequest)
│  ├─ metadata-retrieve-legacy.js  Legacy retrieve page
│  ├─ explore-api.js       API explorer (scriptable console over sfConn)
│  ├─ rest-explore.js      REST explorer
│  ├─ dependencies-explorer.js    Dependencies Explorer (Tooling API MetadataComponentDependency)
│  ├─ limits.js            Org limits
│  ├─ event-monitor.js     Event Monitor (CometD streaming)
│  ├─ flow-scanner.js      Flow Scanner (Tooling API + Lightning Flow Scanner core)
│  ├─ flow-scanner-rules.js       Flow Scanner rule configuration/storage
│  ├─ debug-log.js         Logs viewer (+ Agentforce AnalyzeDebugLog)
│  ├─ field-creator.js     Field Creator (Tooling API CustomField creation + FieldPermissions)
│  ├─ api-statistics-page.js      API debug stats page
│  ├─ options.js           Options page (tabs for each feature)
│  ├─ components/          Shared React UI components
│  │  ├─ PageHeader.js     Header with org name, user info, spinner, utility buttons
│  │  ├─ AgentforceModal.js     Shared AI prompt modal (Einstein/Agentforce)
│  │  ├─ ConfirmModal.js / Toast.js / Tooltip.js / ColorPicker.js / Spinner.js / AlertBanner.js
│  ├─ lib/
│  │  ├─ flow-scanner-core.js   Vendored Lightning Flow Scanner core (fast-xml-parser bundled)
│  │  └─ cometd/                Vendored CometD streaming library
│  ├─ react.js / react-dom.js   Vendored React 16 (UMD)
│  └─ symbols.svg                SLDS icon sprite
├─ scripts/                 build-flow-scanner.js, release-build.js, set-test-constants-from-org.js
├─ tests/
│  ├─ HOW_TO_RUN_TESTS.md
│  └─ e2e/                  Playwright specs per feature, test-mock.js, test-helpers.js, fixtures.js
├─ docs/                   mkdocs-documented user guides
├─ mkdocs.yml              Docs navigation
├─ eslint.config.mjs       ESLint 9 flat config (2-space indent, double quotes, etc.)
├─ package.json            Dev tooling only (lint, build, Playwright)
└─ PRIVACY.md, THIRD_PARTY_NOTICES.md, CHANGES.md
```

**Key fact: there is no bundler for runtime code.** Each `*.html` page loads ES modules directly.
This means every new source file is added as-is (no import rewriting), and any new module must be
runnable in both the browser (extension context) and Node (for unit tests) or be stubbed.

## 2. The Salesforce connector (`sfConn`) — protected asset

Defined in `addon/inspector.js` as a plain exported object. Every Salesforce call in the extension
goes through it (verified by search — the only `fetch` calls are the OAuth token exchange in
`sfConn.exchangeCodeForToken` and the PKCE generator in `utils.getPKCEParameters`; all data API
calls use `sfConn.rest` / `sfConn.soap`).

Public surface:

| Member | Purpose |
|---|---|
| `getSession(sfHost)` | Establish session: PKCE OAuth callback exchange, or session cookie read via background `chrome.runtime.sendMessage({message:"getSession"})`. Persists token in `localStorage[sfHost + "_access_token"]`. Sets `instanceHostname`. Also warms org metadata (`_isSandbox`, `_orgInstance`, `_trialExpirationDate`). |
| `exchangeCodeForToken(...)` | `POST https://{sfHost}/services/oauth2/token` (PKCE `authorization_code`) |
| `rest(url, opts)` | REST transport over `XMLHttpRequest`. Adds `Authorization: Bearer <sessionId>` (or `X-SFDC-Session` when `api:"bulk"`), cache-busting `?cache=<random>`, custom headers, JSON body handling, `Sforce-Call-Options` client header, progress handler, responseType (json/document/blob), error normalization (throws with `sessionExpired` marker), tracks API statistics. |
| `soap(wsdl, method, args, opts)` | SOAP transport (XML envelope via `XML.stringify`), session header, response XML parse, error with `faultstring`. |
| `wsdl(apiVersion, apiName)` | WSDL descriptors for `Partner`, `Enterprise`, `Metadata`, `Tooling`. |
| `asArray(x)` | Normalize single-or-array API results. |
| `XML` (class export) | `stringify` / `parse` helpers for SOAP XML. |

Global exports also include `apiVersion` (read once from `localStorage("apiVersion")`, default `66.0`,
note the double read quirk) and `sessionError`.

**Rule for this work:** do **not** create a second connection/authentication implementation. The new
*Salesforce Capability Layer* (Phase 1) is a wrapper *over* `sfConn` that adds planning (cache,
batch, dedupe, limit awareness) and error normalization while still routing every request through
`sfConn`.

## 3. Authentication / session paths

1. **Cookie session (default).** Content script (`button.js`) → `background.js` (`chrome.cookies`,
   `getSfHost` → `getSession`) resolves the org host and `sid` cookie; token held in memory on
   `sfConn` and mirrored to `localStorage[sfHost + "_access_token"]`.
2. **Connected App PKCE OAuth.** `getPKCEParameters()` from `/services/oauth2/pkce/generator`,
   redirect to `/services/oauth2/authorize`, callback in `data-export.html` `code` parameter,
   `exchangeCodeForToken`, token persisted, `tokenUpdated` message to popup.
3. **Incognito.** MV3 `incognito:"split"`; Firefox path differentiates via `sender.tab.cookieStoreId`.

## 4. Existing feature inventory (reuse targets)

| Existing tool | File | What it already gives us |
|---|---|---|
| Data Export | `data-export.js` | SOQL/SOSL/GraphQL/explain; query history; autocomplete; record table with virtualized scrolling |
| Data Import | `data-import.js` | SOAP bulk write batching/threading |
| Inspect / Show All Data | `inspect.js` | Record detail, field metadata via EntityParticle (Tooling), **field usage** (`SELECT COUNT() … WHERE field != null` composite batches) |
| Dependencies Explorer | `dependencies-explorer.js` | **Native dependency model** via Tooling `MetadataComponentDependency` (dependsOn / dependedOnBy) with pagination, external-package filtering |
| Flow Scanner | `flow-scanner.js`, `flow-scanner-rules.js` | **Flow metadata retrieval** (Tooling composite + FlowDefinitionView), **Flow parse** via vendored `flow-scanner-core.js`, rule scanning, purge versions, Agentforce `DescribeFlow` prompt |
| Metadata Retrieve/Deploy | `metadata-retrieve.js`/`-legacy.js` | Metadata API SOAP retrieve/deploy/checkStatus, `readMetadata`, deployRequest REST polling |
| Field Creator | `field-creator.js` | Tooling CustomField create + FieldPermissions writes; `SELECT Id,Name,Profile.Name FROM PermissionSet` reader |
| Org Limits | `limits.js` | REST `/limits` |
| Event Monitor | `event-monitor.js` | CometD streaming, platform events, replay |
| Debug Logs | `debug-log.js` | ApexLog query/paging/body/blob, delete, user profile resolution, Agentforce `AnalyzeDebugLog` |
| API / REST Explorer | `explore-api.js`, `rest-explore.js` | Scriptable console, request/response viewer |
| API Statistics | `api-statistics.js` + page | REST/SOAP call metrics (debug mode) |
| Options | `options.js` | Per-feature settings tabs |
| Popup | `popup.js` | Search (SObjects/Users/metadata shortcuts), recent records, org tab, contextual actions |

## 5. Existing Flow Scanner internals (Phase 2 base)

- **Retrieval**: Tooling composite `SELECT Id, Metadata FROM Flow WHERE Id='…'` + `SELECT Id, VersionNumber, Status FROM Flow WHERE DefinitionId='…'`, plus `FlowDefinitionView` query for label/apiName/processType/trigger info. Produces `xmlData` (parsed flow XML object), `status`, `type`, versions, etc.
- **Parsing**: vendored `flow-scanner-core.js` exposes `Flow`, `FlowType`, `scan`, `getRules`, `getBetaRules`. `Flow` exposes `NODE_TAGS`, `RESOURCE_TAGS`, `VARIABLE_TAGS` element enumeration, node/resource/variable sets, connector maps, loop/reachability analysis, Mermaid diagram generation.
- **Analysis**: rule-based violations with severity; **no** reference/dependency/evidence model today.
- **UI**: flow info panel, severity-grouped rule-violation accordion, CSV export, purge-old-versions with modal, Agentforce modal (`DescribeFlow`).
- **Limitations for Phase 2**: no normalized component model, no object/field/apex/subflow reference extraction surfaced as findings, no timestamped evidence, no "risks/complexity" derived metrics, no UI tabs (Overview/Logic/Dependencies/Usage/Risks/Explain), scan may block UI for large flows.

## 6. Existing Dependencies Explorer internals

- Tooling API `MetadataComponentDependency`: dependsOn / dependedOnBy queries driven by UI per selected component; `_fetchAllToolingQueryRecords` paginates (`nextRecordsUrl`).
- Supports ApexClass, ApexTrigger, ApexPage, ApexComponent, LightningComponent, LightningWebComponent, Layout, FlexiPage, CustomObject, CustomField, GlobalPicklist, ValidationRule, Flow, WorkflowAlert, StaticResource, EmailTemplate, CustomLabel, WebLink.
- **This is a *native dependency* evidence source only** — not sufficient alone for "Likely Unused".

## 7. Existing permission-related code (Phase 3 base)

- `popup.js` Users tab: field-access-aware `FROM User` searches (`WITH USER_MODE`), user detail with `Profile.Name`, `UserLogins` (IsFrozen), Enable Log (TraceFlag create), Delete All ApexLogs.
- `debug-log.js`: resolves `LogUser.Profile.Name`.
- `field-creator.js`: reads profile/permission-set lists; writes `FieldPermissions` via REST.
- **Gaps for Phase 3:** no `PermissionSetAssignment` queries, no `ObjectPermissions`/`FieldPermissions` reads, no effective-permission computation, no "who has X" inverted views, no privileged-risk analysis, no evidence model.
## 8. Existing AI / Agentforce functionality (Phase 5 base)

- `utils.js PromptTemplate` → Einstein `POST /services/data/v{ver}/einstein/prompt-templates/{name}/generations`; surfaced in data-export (`GenerateSOQL`), inspect (`FormulaHelper`), flow-scanner (`DescribeFlow`), debug-log (`AnalyzeDebugLog`).
- `components/AgentforceModal.js` — shared prompt modal.
- **Gaps for Phase 5:** no provider abstraction (only Salesforce-native Einstein), no local/external provider option, no evidence packaging, no "AI must not invent facts" guards, no context extraction tied to the intelligence core.

## 9. Storage mechanisms (summary; full map in storage-map.md)

- **localStorage** — settings, histories, caches (small), host-scoped tokens/org flags.
- **sessionStorage** — orgInfo, instanceStatus, latestApiVersion, event-monitor channel lists, cometd reload state.
- **chrome.storage.local** — via `DataCache(isLarge=true)` for the SObjects list cache (with gzip); used nearly nowhere else.
- **IndexedDB — NOT used anywhere today.** The workbench's larger structured intelligence store will be the first IndexedDB consumer.

## 10. Testing

- **Only Playwright E2E** specs per page, driven by `tests/e2e/test-mock.js` route mocking + `test-helpers.js` (session injection, model exposure via `window.model`).
- **No unit tests** for shared modules today. Phase 1 gate "new shared services have unit tests" therefore requires introducing a Node-runnable test path (e.g. `node:test` or vitest) for pure logic (request planner, evidence model, component model, classification) while keeping E2E for UI.

## 11. Duplicated / improvable Salesforce request logic (to unify in Phase 1)

1. Every feature builds REST URLs by hand (`"/services/data/v" + apiVersion + …`) — repeated dozens of times.
2. Tooling query pagination is re-implemented in at least `dependencies-explorer.js` (`_fetchAllToolingQueryRecords`), `utils.js` (`getSobjectsList`, EntityDefinition batching) and `debug-log.js`.
3. Composite batch helpers exist independently in `inspect.js` (field usage), `flow-scanner.js` (flow metadata, purge), `popup.js` (user search/metadata shortcut search).
4. Error handling shapes differ (`spinFor`, `Helpers.handleApiError`, custom wrapped errors).
5. Cache read paths are duplicated across pages even though `DataCache` centralizes storage.

## 12. Reusable code inventory for the workbench

- `sfConn.rest` / `sfConn.soap` / `sfConn.wsdl` / `XML` — the only sanctioned transports.
- `apiStatistics` — request observability (extend, don't fork).
- `DataCache` (+ `isCacheValid`, `getCacheDurationHours`, gzip) — schema/metadata caching foundations.
- `StorageHistory` — history lists.
- `flow-scanner-core.js` `Flow` class — flow element enumeration, connector maps, reachability.
- `getFlowScannerRules` / `flow-scanner-rules.js` — rule storage config pattern.
- `PageHeader`, `AgentforceModal`, `ConfirmModal`, `Toast`, `Spinner`, `Tooltip` — shared UI.
- `initScrollTable` — virtualized table for large result sets.
- `getSobjectsList` + `DataCache` — object inventory with batching (large-org pattern).
- `UserInfoModel` + `getUserInfo` (SOAP `getUserInfo`) — user context.
- E2E mock harness (`routeMock`, `createModelExposureSetup`, session injection).

## 13. Architectural risks (full register in risk-constraint-register.md)

1. No bundler → new modules must be import-clean in extension pages and Node tests.
2. `apiVersion` is captured at module load and can drift from the org (existing quirk).
3. Flow metadata XML parse of large flows on the main thread → UI freeze risk (Phase 2/7).
4. Org-wide scans for "Likely Unused" are unbounded API-wise unless the request planner throttles/batches (Phase 1 + 4).
5. No IndexedDB today; first use must be carefully bounded.
6. E2E-only test coverage; new pure logic needs unit tests (Phase 1 gate).
7. AI prompts can be prompt-injected by untrusted Salesforce content; evidence packaging must constrain context (Phase 5 gate).
8. `MetadataComponentDependency` is native-only; static references (Flow XML, formulas, layouts, Apex) are not currently captured in one model (Phase 2/4 requirement).