# Salesforce API Capability Map

Every Salesforce API surface the extension currently uses, normalized for the workbench. All paths
are served over `sfConn.rest` (REST, one `POST https://{sfHost}/services/oauth2/token` exception for
PKCE) or `sfConn.soap` (SOAP). `{v}` = configured `apiVersion` (default `66.0`).

## REST `/services/data`

| Endpoint pattern | Used by | Purpose |
|---|---|---|
| `/services/data/{v}/` | `utils.js` | version discovery (`getLatestApiVersionFromOrg`) |
| `/services/data/{v}/sobjects/` | `data-load`, `utils` | global describe (data API) |
| `/services/data/{v}/sobjects/{SObject}/describe` (and variants) | `data-load` | SObject describe |
| `/services/data/{v}/sobjects/{SObject}` (+ `/{id}`) | `inspect` | record retrieve |
| `/services/data/{v}/sobjects/{SObject}` (POST/PATCH/DELETE) | `data-export`, `data-import`, `field-creator` | record/field writes |
| `/services/data/{v}/query/?q=…` / `queryAll/` / `search/?q=…` / `graphql` | `data-export` | SOQL/SOSL/GraphQL queries |
| `/services/data/{v}/query/?explain=…` | `data-export` | query explain plans |
| `/services/data/{v}/composite` | `inspect`, `flow-scanner`, `popup` | composite batch requests (reads, writes, purge) |
| `/services/data/{v}/composite/sobjects?ids=…&allOrNone=false` (DELETE) | `debug-log` | batch delete ApexLog |
| `/services/data/{v}/connect/…` or `/ui-api/records/{id}` | `data-load` | compact record layout lookup |
| `/services/data/{v}/limits` | `limits` | org limits |
| `/services/data/{v}/metadata/deployRequest/{id}?includeDetails=true` | `metadata-retrieve` | deploy status polling |
| `/services/data/{v}/einstein/prompt-templates/{name}/generations` (POST) | `utils` `PromptTemplate` | Agentforce/Einstein prompt generation |
| `/services/data/{v}/sobjects/FieldPermissions/` (POST) | `field-creator` | field-level security writes |

## Tooling API (all under `/services/data/{v}/tooling/`)

| Endpoint | Used by | Purpose |
|---|---|---|
| `/tooling/sobjects/` | `data-load`, `utils` | tooling global describe |
| `/tooling/sobjects/{SObject}/` | `field-creator` | CustomField create |
| `/tooling/sobjects/ApexLog/{Id}/Body` | `debug-log` | ApexLog body (blob) fetch |
| `/tooling/sobjects/TraceFlag` (POST) | `popup` | enable debug logs |
| `/tooling/query/?q=…` | many | SOQL against tooling objects |
| `/tooling/composite` (POST) | `flow-scanner` | Flow metadata + versions in one call |

Tooling objects/views queried today: `EntityDefinition` (batching in `getSobjectsList`),
`EntityParticle` (field metadata in `inspect`), `Flow` (metadata + versions), `FlowDefinitionView`,
`ApexLog`, `TraceFlag`, `MetadataComponentDependency`, `CustomField`, `RealTimeEvent` (event-monitor
channel discovery), ApexClass/ApexTrigger/CustomObject/CustomLabel/ValidationRule/WorkflowAlert/
StaticResource/EmailTemplate/WebLink/Layout/FlexiPage/GlobalPicklist (dependencies explorer item
lists, via type-specific tooling queries).

## SOAP (via `sfConn.soap`)

| WSDL | Methods | Used by |
|---|---|---|
| Partner | `getUserInfo` | `utils.js`, all pages via `UserInfoModel` |
| Enterprise | `create/update/upsert/delete` | `data-import` |
| Metadata | `retrieve` / `checkRetrieveStatus`, `deploy` / `checkDeployStatus`, `readMetadata`, `listMetadata` | `metadata-retrieve` / `metadata-retrieve-legacy` / `explore-api` |
| Tooling | tooling SOAP methods | `explore-api` (generic) |

## Streaming

| Surface | Used by | Purpose |
|---|---|---|
| `/cometd/{v}` with CometD (vendored `lib/cometd`, replay extension) | `event-monitor` | Platform/real-time event subscription |

## Session / auth endpoints (not data)

| Endpoint | Used by |
|---|---|
| `https://{sfHost}/services/oauth2/token` (POST, PKCE code exchange) | `sfConn.exchangeCodeForToken` |
| `https://{sfHost}/services/oauth2/pkce/generator` | `utils.getPKCEParameters` |
| `https://{sfHost}/services/oauth2/authorize` (redirect) | popup OAuth flow |
| `https://{sfHost}/services/oauth2/userinfo` | popup user context |
| cookie `sid` read via background `chrome.cookies` | session bootstrap |

## Gaps the workbench will newly consume (via the same connectors)

- `PermissionSetAssignment`, `ObjectPermissions`, `FieldPermissions` reads (REST/Tooling).
- `PermissionSet`, `Profile` system permission bits (`Permissions*` fields) for risk findings.
- `LoginHistory`, `AuthSession`, `SetupAuditTrail` (optional runtime evidence).
- Metadata API `readMetadata` for Field/ValidationRule/Layout already exists — reuse for static
  reference extraction.
- `listMetadata` already exists — reuse for inventory-style scans in Likely Unused.