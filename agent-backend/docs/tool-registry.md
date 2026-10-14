# Tool registry and execution contract

Phase 4. The surface a future planner will choose from. No planner, LLM or
autonomous loop exists yet — this is what they will be given, and what they will
not be able to reach past.

```
planner (later)  ->  ToolRegistry  ->  ToolExecutor  ->  Tool
                                            |
                                   SalesforceConnectionService   (Phase 2)
                                            |
                                   REST / Tooling / Metadata      (Phase 3)
                                            |
                                     Canonical Evidence           (Phase 1)
```

## The two invariants

Everything below follows from these.

**1. Execution context is not an argument.** Tenant, org and connection are
resolved from the authenticated request and handed to the tool in `ToolScope`.
A tool's input schema may not even *contain* `tenant_id`, `org_id`,
`connection_id`, `url`, `instance_url` or an access token —
`ToolRegistry.register` refuses such a schema at startup. So a model that
invents a `connection_id` cannot redirect a read: there is no parameter to put
it in, and the schema published to the model never invites one.

**2. Absence of evidence is a state, not an empty result.** `ToolStatus`
separates `UNSUPPORTED` and `UNAUTHORIZED` from an honest empty `SUCCESS`. "We
cannot retrieve Apex bodies yet" and "this class has no body" are different
facts; collapsing them is exactly the false certainty this system exists to
avoid.

## Tool contract

`app/tools/base.py`

| Piece | Purpose |
|---|---|
| `ToolDefinition` | name, version, description, permissions, risk, timeout, parameters, returns, limitations |
| `ToolScope` | authenticated context: tenant, org, resolved connection, Salesforce user, request id |
| `ToolOutput` | base payload; subclasses add fields. Carries `evidence`, `status`, `coverage`, `warnings` |
| `ToolResult` | what the executor returns: tool ref, status, data, evidence, coverage, warnings, metadata |
| `ToolStatus` | `success` · `partial` · `unsupported` · `failed` · `timeout` · `unauthorized` |

A definition states its own `limitations` — what it *cannot* establish — so a
planner does not ask it for something it will never prove.

## Registry

`register` is where safety is checked once, so the executor need not re-derive
it per call:

- **Risk above `ANALYSIS` is refused.** A `MUTATING` or `DESTRUCTIVE` tool
  cannot enter the registry under the current policy. The planner is never
  trusted to avoid calling one — it is not there to call.
- **No permissions declared → refused.** "Forgot to authorize" fails loudly at
  startup rather than silently allowing everything.
- **Reserved input fields → refused.** This is what makes invariant 1
  structural rather than a convention.
- **Duplicate `name.vN` → `DuplicateToolError`.** A second registration cannot
  silently shadow the first.
- **Absurd timeouts → refused** (must be 0 < t ≤ 120s).

`get`, `has`, `list`, `definitions`, `names`. Ordering is deterministic (name,
then version) so tests and future schema generation see a stable list.

### Versioning

Tools carry an integer version; the registry key is `name.vN`. `get(name)`
without a version resolves to the **highest** registered version, so a caller
that does not care tracks the newest while `get(name, 1)` stays pinned. That is
what lets a schema change ship without silently breaking an existing caller.

## Executor

`app/agent/tool_executor.py` — one path, no bypass:

```
resolve context -> look up tool -> authorize -> charge budget
  -> resolve connection by ownership -> validate input strictly
  -> execute under timeout -> re-validate output -> verify evidence tenancy
  -> ToolResult
```

### Two contracts, one path

- `execute_output()` raises on every failure and returns the tool's concrete
  typed output. `ToolRouter` uses it, preserving the Phase 1 orchestrator path.
- `execute()` wraps it and converts failures into a `ToolStatus`.

A planner needs "this tool was unauthorized" as a *result it can reason about*,
not as a request failure. But a bad tool name, a malformed argument or an
exhausted budget still raise — those are caller bugs, not findings.

Because both contracts share one implementation, they cannot drift apart.

### Error mapping

| Raised | Status | Category |
|---|---|---|
| `SalesforceUnsupportedError` | `UNSUPPORTED` | unsupported |
| `ConnectionNotFoundError` | `UNAUTHORIZED` | connectionNotFound |
| `SalesforceTimeoutError`, timeout | `TIMEOUT` | timeout |
| `AuthenticationError`, `TenantIsolationError`, `AuthorizationError` | `UNAUTHORIZED` | — |
| `SalesforceRateLimitError`, `SalesforceError` | `FAILED` | — |
| `ToolValidationError`, `ResourceLimitError` | *raises* | — |

A failure sets `coverage = FAILED` and empty `evidence`, never an empty
`COMPLETE` — a failed call establishes nothing about the org.

## Authorization

Three independent layers:

1. **Registration** — risk ceiling, enforced at startup.
2. **Execution** — `authorize_tool` checks the caller holds every declared
   permission *and* re-checks the risk ceiling.
3. **Connection ownership** — resolved through `SalesforceConnectionService`,
   which enforces tenant and user ownership in the store. A tool receives a
   connection it is already entitled to use, or the lookup raises.

Evidence returned by a tool is re-validated against the scope that produced it,
so a tool cannot attach evidence belonging to another tenant.

## Tool inventory

| Tool | v | Risk | Permission | Returns |
|---|---|---|---|---|
| `backend_status` | 1 | READ | `backend:status` | Liveness. Establishes nothing about any org. |
| `search_metadata` | 1 | READ | `salesforce:metadata:read` | Components matching a name, within one type |
| `get_object` | 1 | READ | `salesforce:schema:read` | Object describe + bounded field list |
| `get_field` | 1 | READ | `salesforce:schema:read` | One field's describe attributes |
| `get_flow` | 1 | READ | `salesforce:metadata:read` | Flow definition records — **not** the body |
| `get_apex_class` | 1 | READ | `salesforce:metadata:read` | Apex inventory — **not** the source |
| `get_org_info` | 1 | READ | `salesforce:limits:read` | Org id, user, API limit headroom |

`get_flow` and `get_apex_class` both expose `body_available: false` as a typed
literal. Phase 3 has no Metadata `retrieve` path, so bodies genuinely cannot be
read — and the tools say so rather than returning an empty field.

Salesforce tools are registered **only** when a connection service exists. With
no OAuth configured, the registry holds `backend_status` alone: a tool that
cannot prove anything is worse than one that is not offered.

## Evidence

Tools use the Phase 1 canonical model via `evidence_factory`. Every record
carries `tenant_id`, `org_id`, `connection_id`, `source_type`, `method`,
`claim`, `grounding`, `completeness` and `provenance`.

Grounding is never fabricated: an API read is `CONFIRMED`, a derived or
aggregate reading is `INFERRED`, and Phase 3 coverage propagates into
`Completeness` unchanged.

## Bounded output

`limit` is capped at 200 and defaults to 25. `get_object` truncates its field
list at 200 and reports `PARTIAL` with a warning. `ToolOutput` caps evidence at
100 items and warnings at 20. A capped result is always `PARTIAL`, never a
silent `SUCCESS`.

## Observability

`ToolExecutionMetadata` records request id, tenant, org, connection, duration,
and error category. It deliberately carries **no tool arguments** — a search
term can be a filter value — and no headers, token or response body. A test
asserts a sensitive search term never appears in it.

## LLM adapter preparation

`app/tools/schema.py` produces one canonical, provider-neutral shape:

```json
{ "name": …, "version": …, "description": …,
  "parameters": { JSON Schema }, "returns": …, "limitations": [ … ] }
```

Nothing names OpenAI, Anthropic, Ollama or vLLM — a provider adapter converts
from this later, so adding one is an adapter rather than a change to every tool.

`risk` and `required_permissions` are deliberately **excluded**: they are
enforcement concerns, and telling a model the policy invites it to reason about
the policy instead of the task.

## Adding a new tool

1. Define `InputT(StrictModel)` — no reserved field names.
2. Define `OutputT(ToolOutput)` — extra fields only; do not shadow the envelope
   (`status`, `coverage`, `warnings`, `evidence`).
3. Write `ToolDefinition` with an honest `limitations` tuple.
4. Implement `execute(scope, arguments)`. Read through the injected Phase 3
   clients; never open a socket or touch a token.
5. Return `UNSUPPORTED` where the capability genuinely is not there.
6. Register it. The registry will refuse it if it breaks a rule.

## Known limitations

1. **No planner.** Tool *selection* does not exist; a caller names the tool.
2. **No Apex or Flow bodies** — blocked on the Metadata `retrieve` path.
3. **`search_metadata` matches on name/label only**, across six Tooling types.
4. **`get_org_info.api_version` is empty** — the value is a server setting, not
   an org fact, and reporting it as one would overstate what was observed.
5. **No per-tool rate limiting.** Budgets bound a run, not a tenant's rate.
6. `REAL SALESFORCE ORG VALIDATED: NO` — every test uses a mock transport.
