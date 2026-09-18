# Architecture

## Target shape

Where this is going. Solid edges exist today; dashed edges are later phases.

```mermaid
flowchart TD
    EXT[Chrome extension<br/><i>the client</i>] -->|HTTPS| API[Agent API<br/><i>versioned contract</i>]
    API --> RT[Agent runtime<br/><i>orchestrator, budgets, guardrails</i>]
    RT --> TOOLS[Tool router + registry<br/><i>typed, authorized per call</i>]
    TOOLS -.-> SF[Salesforce services<br/><i>REST · Tooling · Metadata</i>]
    SF -.-> EV[Evidence<br/><i>tenant · org · connection scoped</i>]
    EV --> RT

    classDef done fill:#e9f5fb,stroke:#42a7d8,color:#0b2c3d
    classDef todo fill:#f4f9fc,stroke:#c2d4e0,color:#647889,stroke-dasharray:4 3
    class EXT,API,RT,TOOLS done
    class SF,EV todo
```

The loop matters: evidence returns to the runtime, and only evidence the runtime
holds may reach a model. A model never becomes the source of a Salesforce fact.

## Model provider

The runtime depends on the `LLMProvider` protocol, never on a concrete server.
Switching from local development to production is configuration
(`AGENT_LLM_PROVIDER`), not a code change.

```mermaid
flowchart LR
    AGENT[Agent runtime] --> P[LLMProvider<br/><i>protocol</i>]
    P --> D[DisabledProvider<br/><i>default</i>]
    P --> O[OllamaProvider<br/><i>local development</i>]
    P --> V[VLLMProvider<br/><i>production</i>]
    O --> OM[(open-weight model)]
    V --> VM[(open-weight model)]

    classDef done fill:#e9f5fb,stroke:#42a7d8,color:#0b2c3d
    class AGENT,P,D,O,V done
```

There is no `if provider == "ollama"` anywhere in the agent. `app/llm/factory.py`
selects the implementation once, at startup, from settings. The default is
`disabled`, which raises `LLMUnavailableError` rather than silently degrading.

## Salesforce authorization boundary (Phase 2)

Application authentication and Salesforce authorization are separate steps.
The backend establishes its own grant; the extension's browser session is never
forwarded and never accepted.

```mermaid
flowchart TD
    U[Application user] -->|bearer| API[Agent API]
    API --> AUTHN[Application authentication<br/><i>who is calling</i>]
    AUTHN --> STATE[OAuth state<br/><i>single-use · TTL · identity-bound</i>]
    STATE --> SF[Salesforce authorization<br/><i>code + PKCE S256</i>]
    SF --> SVC[SalesforceAuthService<br/><i>exchange · refresh · revoke</i>]
    SVC --> VAULT[(Sealed tokens<br/>AES-256-GCM)]
    SVC --> CONN[SalesforceConnectionService<br/><i>ownership · freshness</i>]
    CONN --> CLIENT[Authenticated client<br/><i>Phase 3 boundary</i>]

    classDef done fill:#e9f5fb,stroke:#42a7d8,color:#0b2c3d
    classDef todo fill:#f4f9fc,stroke:#c2d4e0,color:#647889,stroke-dasharray:4 3
    class U,API,AUTHN,STATE,SF,SVC,VAULT,CONN done
    class CLIENT todo
```

Tools never hold or refresh tokens. A later phase asks
`SalesforceConnectionService` for a token bound to a connection it is allowed to
use; ownership, expiry and refresh are resolved there. Phase 2 stops at that
boundary — see [security.md](security.md) for the threat model and known limits.

## Tool registry and executor (Phase 4)

What a future planner will be given — and what it will not be able to reach
past. Tool selection does not exist yet; a caller names the tool.

```mermaid
flowchart TD
    P[Planner<br/><i>Phase 5</i>] -.-> REG[ToolRegistry<br/><i>risk ceiling · versioned</i>]
    REG --> EX[ToolExecutor<br/><i>authorize · budget · timeout</i>]
    EX --> CONN[SalesforceConnectionService<br/><i>ownership</i>]
    EX --> T[Tool<br/><i>7 read-only</i>]
    T --> CL[REST · Tooling · Metadata]
    CL --> EV[Canonical Evidence]
    EV --> RES[ToolResult<br/><i>status · coverage · warnings</i>]

    classDef done fill:#e9f5fb,stroke:#42a7d8,color:#0b2c3d
    classDef todo fill:#f4f9fc,stroke:#c2d4e0,color:#647889,stroke-dasharray:4 3
    class REG,EX,CONN,T,CL,EV,RES done
    class P todo
```

Two invariants carry the design. **Execution context is not an argument** — a
tool's input schema may not contain `tenant_id`, `org_id`, `connection_id` or a
URL, and the registry refuses such a schema at startup, so a model cannot
redirect a read. **Absence of evidence is a state** — `UNSUPPORTED` and
`UNAUTHORIZED` never collapse into an empty `SUCCESS`.

A `MUTATING` or `DESTRUCTIVE` tool cannot be registered at all, so read-only is
structural rather than a prompt instruction. See
[tool-registry.md](tool-registry.md).

## Salesforce API layer (Phase 3)

Three read-only clients over one transport. The transport is the only code
that opens a socket to Salesforce, so host pinning, authorization, timeouts,
retries and error translation exist once rather than three times.

```mermaid
flowchart TD
    TOOL[Agent tool<br/><i>Phase 4</i>] -.-> SVC[Domain service<br/><i>Phase 7</i>]
    SVC -.-> REST[REST client<br/><i>query · describe · limits</i>]
    SVC -.-> TOOLING[Tooling client<br/><i>allowlisted SOQL · get</i>]
    SVC -.-> META[Metadata client<br/><i>describeMetadata · listMetadata</i>]
    REST --> TR[SalesforceTransport<br/><i>the only egress</i>]
    TOOLING --> TR
    META --> TR
    TR --> CONN[SalesforceConnectionService<br/><i>Phase 2</i>]
    TR --> SF[(Salesforce)]
    TR --> EV[evidence_factory<br/><i>deterministic</i>]
    EV --> E[Canonical Evidence]

    classDef done fill:#e9f5fb,stroke:#42a7d8,color:#0b2c3d
    classDef todo fill:#f4f9fc,stroke:#c2d4e0,color:#647889,stroke-dasharray:4 3
    class REST,TOOLING,META,TR,CONN,SF,EV,E done
    class TOOL,SVC todo
```

No client exposes a generic fetch, so a tool cannot reach an arbitrary host.
Coverage (COMPLETE / PARTIAL / FAILED) propagates into evidence rather than
being reinterpreted, so a budgeted read cannot be mistaken for a full one.
See [salesforce-api.md](salesforce-api.md).

## Extension/backend boundary

`agent-backend/` is independently runnable, testable, lockable and containerizable.
There are no imports from `addon/`, Chrome APIs, IndexedDB, or browser `sfConn`.
The extension's current architecture and user changes are preserved. No frontend,
manifest permission, CORS integration, or browser token forwarding was added.

Repository inspection identified these future conceptual reuse candidates:

| Existing code | Concept to preserve | Server-side boundary |
| --- | --- | --- |
| `addon/inspector.js` (`sfConn`) | REST, Tooling and Metadata API capabilities | Browser session acquisition, Chrome messages, XHR and SOAP session headers cannot be reused. Backend OAuth owns credentials. |
| `addon/shared/capability-layer.js` | Explicit capabilities, bounded queries and API error categories | Its `sfConn` transport and broad REST/SOQL surface are not exposed to agent tools. |
| `component-model.js` | Org/type/namespace/API-name identity | Add tenant and connection ownership when porting. |
| `evidence-model.js`, `relationship-model.js` | Native vs static references, evidence IDs, timestamps, confidence and limitations | Python evidence adds explicit tenant, org, connection and provenance. No direct JS import. |
| `flow-intelligence-service.js` | Deterministic Flow normalization, references, missing-definition states and findings | Port algorithms later against separately retrieved server metadata; no Flow engine exists here yet. |
| `permission-analysis-service.js` | Additive grants; unknown/unavailable coverage must not become denial | Rebuild reads through typed OAuth connector; scoped principal/org authorization required. |
| `unused-metadata-service.js` | No native references is not proof of non-use; preserve external/runtime limitations | Do not invent activity evidence or implement a whole-org scan now. |
| `dependencies-explorer.js` | Dependency direction, bounded batches and Tooling `MetadataComponentDependency` | React/UI, browser globals and raw SOQL construction stay in the extension. |
| `ai-context.js`, `ai-provider.js` | Projection, limits, provenance and replaceable inference | Independent typed provider and trusted context assembly; no shared browser credentials. |
| `idb.js`, `storage.js`, `cache.js`, `request-planner.js` | Bounded storage, org scoping, budgets and deduplication | No IndexedDB or customer-global cache. Persistence is server-owned and currently empty. |
| `tests/unit/`, `tests/e2e/` | Deterministic fixtures and explicit incomplete coverage | Existing Node checks provide regression coverage; backend tests use isolated Python mocks. |

## Implemented request path

```mermaid
flowchart LR
    API[FastAPI request] --> Limits[Body, concurrency and time limits]
    Limits --> Auth[Backend authentication]
    Auth --> Tenant[Server-owned tenant context]
    Tenant --> Policy[Chat and tool authorization]
    Policy --> Budget[Per-request iteration and call budget]
    Budget --> Tool[backend_status]
    Tool --> Result[Explicit foundation-only response]
```

Only trusted application code registers tools. Every definition specifies name,
description, input/output schema, permissions and risk. Registration and execution
both reject MUTATING and DESTRUCTIVE. Input is strictly validated before execution;
output is revalidated afterward, with tenant/org/connection checks for evidence.
There is no HTTP tool endpoint, dynamic tool import, arbitrary request tool, or
LLM-driven planner in Phase 1.

Evidence records have UUID identity, source type/identifier, tenant, org, connection,
timezone-aware retrieval time, structured data, content, confidence, provenance and
limitations. Validation checks scope, duplicate IDs and implausibly future times.
These are structural checks, not proof that an arbitrary supplied record is true.
Only future connector-backed trusted tools may originate Salesforce evidence.

ContextBuilder accepts trusted relevance IDs and a field allowlist, excludes raw
free-form metadata content, redacts sensitive fields, and bounds the complete
message byte count. Byte budgets are conservative transport limits, not an exact
model tokenizer. Instructions and JSON-escaped untrusted data are separate messages.
No vector store, RAG ingestion or whole-org collection exists.

## Infrastructure seams

- **Salesforce:** `SalesforceClient` aggregates a REST read capability. The concrete
  REST adapter implements only GET org limits, checking tenant, permission, OAuth
  token scope/expiry, pinned My Domain origin, timeout and bounded response.
  It is not registered as an agent tool or exposed by the API. Tooling field
  dependency and Metadata Flow-read protocols define future typed reads; they have
  no fake implementation. OAuth and connection repository protocols have no
  production provider yet. A vault interface returns protected secret values;
  no credential table or plaintext store exists.
- **LLM:** `LLMProvider` supports async non-streaming chat, readiness and explicit
  capability metadata. Ollama and vLLM are isolated HTTP adapters with bounded
  responses, output budgets, cancellation propagation and safe errors. Streaming,
  structured output and tool calling report false; implement separate capability
  protocols when needed. Both adapters reject returned tool calls. Model text
  remains explicitly unverified. Startup never probes or downloads a model.
- **Persistence:** SQLAlchemy async engine/session lifecycle and empty declarative
  metadata; Alembic environment has no revisions. No application tables, user
  messages, OAuth tokens or metadata are persisted. Sessions carry tenant context,
  but SQLAlchemy itself does not enforce row-level isolation. Before introducing
  tables, add tenant-qualified repositories, ownership constraints, migrations,
  isolation tests and PostgreSQL RLS as defense in depth.
- **Resources:** per-process admission limit and per-request counters today.
  Shared Redis admission/rate limiting may replace this at deployment boundaries;
  Redis is not imported or mandatory. Multi-worker limits are additive.

A factory owns application services and lifespan cleanup; no global Salesforce
connection, org metadata, mutable singleton settings or customer cache exists.
FastAPI router declarations and the process logging configuration are framework
plumbing, not tenant state.

## Deferred modules and deployment

Planner, conversation memory, search, dependency/impact/permission/Flow/Apex engines,
usage tools, repositories, OAuth routes and response claim verification are omitted
because no Phase 1 execution path requires them. Empty implementations would
misrepresent capability.

Phase 2 should select browser/backend authentication and Salesforce OAuth deployment
flows, install an encrypted token vault, then implement one evidence-backed field
usage read. Production deployment will require ingress/TLS, validated identity,
secret management, tenant membership storage, migration operations, centralized
audit, shared quotas and model-output evaluation. No cloud vendor is required by
the core. The Docker image runs Uvicorn without reload as a non-root user.

## External contracts consulted

- [Salesforce REST authorization and External Client Apps](https://developer.salesforce.com/docs/platform/api-rest/guide/intro-oauth-and-connected-apps.html)
- [Salesforce External Client App OAuth flows](https://help.salesforce.com/s/articleView?id=sf.external_client_apps_oauth_flow_config.htm&language=en_US&type=5)
- [Salesforce limits GET resource](https://developer.salesforce.com/docs/platform/api-rest/guide/resources-limits.html)
- [Ollama chat API](https://docs.ollama.com/api/chat)
- [vLLM compatible server](https://docs.vllm.ai/en/latest/serving/online_serving/openai_compatible_server/)

The adapters follow these transport contracts. No live org or inference server was
used to establish functional Salesforce/model behavior.
