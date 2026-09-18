# Salesforce API layer

Phase 3. The capability layer future agent tools call. No planner, no LLM and no
Salesforce intelligence tool exists yet; this is the boundary they will sit on.

```
Agent tool  ->  domain service  ->  REST / Tooling / Metadata client
                                         |
                                  SalesforceTransport
                                         |
                              SalesforceConnectionService  (Phase 2)
                                         |
                                    Salesforce
```

## Why one transport

Authorization, host pinning, timeouts, retries, size bounds and error
translation are applied **once**, in `app/salesforce/transport.py`, rather than
re-implemented by three clients where one of them would eventually be forgotten.
Each client is then a thin, typed surface over it.

## Responsibilities

| Client | Owns | Does not own |
|---|---|---|
| `ReadOnlySalesforceRESTClient` | SOQL query + paging, `describe`, org limits | Tooling entities, metadata listing |
| `ReadOnlyToolingClient` | Tooling SOQL over an allowlisted object, record read | Business data reads |
| `ReadOnlyMetadataClient` | `describeMetadata`, `listMetadata` (SOAP) | Deploy, retrieve, any mutation |

All three are read-only **by construction**. There is no write method to call,
so read-only is not a convention a later change can quietly break.

## Capability surface, not a proxy

Every method is an explicit named capability. There is deliberately no
`get(url)`, no `request(method, url, body)` and no generic fetch — a test
asserts none of the clients expose one. A caller supplies a *path*; the origin
comes from the verified `ConnectionRecord`.

## SSRF protection

Four layers, each independently tested:

1. **Origin** — re-validated at the moment of use, even for connection objects
   built by internal code that bypassed the model. HTTPS, port 443, no
   credentials, no query/fragment, and a `*.my.salesforce.com`/`.mil` host.
2. **Path** — must be rooted; rejects `//`, `..`, `\`, `@`, control characters,
   and anything carrying a scheme or authority.
3. **Query locators** — a `nextRecordsUrl` is Salesforce-supplied and therefore
   untrusted. It must be a rooted path under this API version or the walk stops.
4. **Redirects** — never followed. A 302 could leave the pinned origin and take
   the bearer token with it.

## Pagination

Explicit coverage, never a silent truncation:

| Coverage | Meaning |
|---|---|
| `COMPLETE` | Salesforce reported `done` and every page was read |
| `PARTIAL` | Real records returned, a budget stopped the walk |
| `FAILED` | The walk broke part-way; what is held is not a trustworthy prefix |

Two budgets, both configurable: `salesforce_max_query_pages` (default 10) and
`salesforce_max_query_records` (default 5,000). Reaching either yields `PARTIAL`
plus a stated limitation. `total_size` keeps Salesforce's own count alongside
what was retrieved, so "we stopped at 5,000" can never be read as "there are
5,000". "First page returned" is never `COMPLETE`.

## Retry policy

Retried: `429`, `500`, `502`, `503`, `504`, and network errors.

**Never retried:** authentication, authorization, malformed SOQL, unknown
object, not-found. They fail identically on a second attempt, so retrying only
burns the org's API budget and delays the real error.

Full-jitter exponential backoff, capped at 8s, bounded by
`salesforce_max_retries` (default 2). A `Retry-After` header wins over the
computed backoff. Jitter matters: without it concurrent callers retry in
lockstep against an org already rate-limiting us.

## Timeouts

Every outbound call carries `salesforce_timeout_seconds` as both the httpx
timeout and an outer `asyncio.timeout`. The outer one bounds the whole attempt
including connection acquisition, so no agent request can hang indefinitely.

## API limits

`REQUEST_LIMIT_EXCEEDED` is classified as a **rate limit**, not a permission
error — Salesforce reports the org API ceiling as HTTP 403, and treating it as
authorization would tell the user to reconnect when they should back off.
`read_limits` exposes remaining/maximum per limit for callers that want to check
budget before a large read.

## Error model

| Category | Type | HTTP |
|---|---|---|
| authentication | `SalesforceUnauthorizedError` | 401 |
| authorization | `SalesforceForbiddenError` | 403 |
| rateLimit | `SalesforceRateLimitError` | 429 |
| notFound | `SalesforceNotFoundError` | 404 |
| queryError | `SalesforceQueryError` | 400 |
| invalidRequest | `SalesforceInvalidRequestError` | 400 |
| unsupported | `SalesforceUnsupportedError` | 422 |
| transient / unknown | `SalesforceError` | 502 |
| timeout | `SalesforceTimeoutError` | 504 |

Salesforce's own message is captured in `SalesforceApiError.message` for
operator diagnosis and **never surfaced**: it routinely echoes the submitted
SOQL and object names.

## API version

One setting, `AGENT_SALESFORCE_API_VERSION`, used by every client. No version
string is written anywhere else.

**Upgrade procedure:** raise the value, run the contract tests (they assert the
version appears in the paths), then exercise a sandbox before production. The
setting is pattern-validated (`\d{2,3}\.0`), so a typo fails at startup rather
than at the first request.

## Evidence

`app/salesforce/evidence_factory.py` converts typed results into canonical
`Evidence`. Deterministic and total — the same result always produces the same
evidence, and no model is involved. There is no path by which an LLM can
originate a Salesforce fact.

Coverage propagates rather than being reinterpreted: a `PARTIAL` query becomes
`PARTIAL` evidence carrying its limitations, and confidence drops to `medium`.
Every record carries `tenant_id`, `org_id` and `connection_id`.

## Caching

`RequestCache` is deliberately modest: in-memory, TTL'd, LRU-bounded. Keys are
derived from tenant + connection + org, and `get`/`put` re-check that the caller
owns the scope — a cache that can return one tenant's records to another is
worse than no cache. The SOQL text is hashed into the key, so filter values do
not sit in the key space. Tokens, identity responses and limits are never
cached. Persistent org caching is a later decision with its own retention
questions.

## Observability

`ApiCallOutcome` records api, operation, status, HTTP status, duration, retry
count, error category, and tenant/org/connection ids. It deliberately carries
**no** URL query string, headers, body or SOQL — a test asserts `SELECT` never
appears in it, because a query can carry filter values.

## Untrusted responses

Every Salesforce field is data. Nothing returned is executed, interpolated into
a command, or treated as an instruction. Record values stay in
`structured_data`; metadata labels and descriptions are attacker-influenced in
any org that accepts user-created metadata.

XML is parsed with `defusedxml` — the stdlib parser is documented as unsafe
against maliciously constructed data.

## Deliberately not implemented

- **`retrieve`** — an async job returning a base64 zip. Doing it safely needs
  job polling, archive bounds and zip-bomb defence: a phase of its own.
- **Any write** — deploy, create, update, delete, Apex execution.
- **A generic SOQL tool endpoint.** The clients are a library for trusted
  backend code, not an HTTP surface.

## Validation status

`REAL SALESFORCE ORG VALIDATED: NO.` Every test drives `httpx.MockTransport`.
These verify the wire contract and the safety properties — not that Salesforce
behaves as documented.
