# Security boundaries

Trust order is **SYSTEM POLICY â†’ SECURITY POLICY â†’ AGENT POLICY â†’ USER REQUEST â†’
SALESFORCE DATA**. Retrieved metadata, Apex comments, Flow labels, field values and
model output are untrusted. A citation alone never proves a model claim.

## Authentication and authorization

Default authentication is disabled in the sense that protected access is denied,
not anonymous access. Local development optionally uses one randomly generated
backend bearer token with a server-configured user/tenant and only chat/status
permissions. Constant-time comparison is used. Production configuration rejects
this mode. It is not a Salesforce access token and must never be installed as an
extension client secret. Keep development binding on loopback.

An injected Authenticator must return a verified TenantContext, including
membership-derived permissions. No client tenant header, body tenant, Salesforce
session header, connection ID, role list or permission grant is accepted by chat.
No cookies are used for backend authentication. No OAuth callback exists.

Tools require explicit permission sets; write risks fail both registration and
execution. Unknown tools fail validation. Extra arguments and unsafe schemas fail
before execution. Models cannot register tools, alter policies, grant permissions,
change scopes, choose arbitrary endpoints, or execute returned tool calls.

## Tenancy and Salesforce

Connection repositories must look up tenant + connection ownership. The REST
boundary rechecks tenant before asking for a token, checks explicit read permission,
then verifies token tenant, connection, org and expiration. Only configured HTTPS
My Domain origins ending in `.my.salesforce.com` with no credentials, paths,
queries, fragments or custom ports are accepted. Redirects are not followed.
The transport performs one GET endpoint; it has no Salesforce writes.

My Domain validation is a narrow supported-host policy, not complete OAuth issuer
verification. A production OAuth provider must verify org identity, issuer and
instance origin, enforce membership, and handle refresh/revocation. Alternate
sovereign cloud domains require an explicit reviewed configuration extension.
DNS/egress controls belong to deployment. No tokens or orgs are inferred from
user text or a model response.

OAuth registration should use current External Client App guidance; the final
flow is deferred pending deployment architecture. Do not use username/password,
browser session forwarding or extension-held client secrets. SecretVault is an
interface only: implement tenant-scoped envelope encryption or a managed vault,
key rotation and access audit before storing tokens. SecretStr masks normal repr;
it is not encryption.

## Evidence, injection and minimization

Tool results do not modify the registry or authorization. Evidence is scoped to
tenant, org and connection. Trusted code selects IDs and projected fields.
Raw content is excluded by default; sensitive-key filtering and known credential
patterns provide additional redaction. The system message is constant and
untrusted text appears only in separate user/data messages.

These mechanisms cannot prove that a model will resist every prompt injection.
They enforce the consequential boundary: Phase 1 never executes model tool calls,
never forwards credentials into prompts and never publishes model Salesforce
claims. No LLM is called by chat. Free-text redaction cannot identify every unknown
secret; future tools must perform domain-specific projection and data classification
before allowing metadata text into context. Do not rely solely on regex matching.

## Logging and errors

Request audit events contain generated request/trace UUIDs, verified tenant/user
IDs when available, route operation, duration, status and safe exception class.
Incoming IDs are not trusted or reflected. Unmatched URLs and queries are not
logged. Payloads, chat text, provider output, headers, raw exception messages and
tracebacks are excluded. The formatter only serializes typed audit events and
redacts them; HTTP client, SQLAlchemy and Uvicorn logging use the safe formatter.
Uvicorn access logs are disabled in launch commands and the image.

Diagnostics intentionally trade raw traceback detail for secret safety. Add
sanitized error-location telemetry and access-controlled audit retention before
production; do not switch on raw HTTP/SQL/debug logging. API validation errors omit
Pydantic's input values; unexpected failures return a generic 500 with IDs.
No log file or persistent audit table is created in Phase 1.

## Resource safety

Request body bytes are counted even for chunked requests or false Content-Length.
Per-process concurrency rejects excess work instead of creating an unbounded
queue. Processing deadlines cancel work; call/iteration counts are request-local.
Upstream responses and model output are bounded. There are no retries that could
silently amplify API use. Context limits cover all message contents. No streaming
route is enabled.

These are resource budgets, not a distributed per-user rate limiter. Before
public exposure add ingress header/connection limits, tenant quotas, abuse controls,
shared admission, readiness probe caching and upstream budget accounting.

## Remaining production requirements

Validated OIDC/backend identity and tenant membership; selected Salesforce OAuth
flow with PKCE/state where applicable; encrypted token vault; schema/repository/RLS
isolation; TLS and egress policy; constrained extension CORS with no broad wildcard;
centralized audit/retention; dependency and image vulnerability scanning; image
digest pinning/release provenance; backup/recovery; secret rotation; load tests;
model prompt-injection evaluations and deterministic claim validation. No model,
OAuth, live-org or production security assurance is implied by unit tests.

---

# Salesforce authorization (Phase 2)

## Two separate identities

The single most important boundary in this phase: **application authentication
is not Salesforce authorization**, and one never substitutes for the other.

```
Application user  --authenticates-->  Backend      (who is calling?)
Backend           --authorizes---->   Salesforce   (which org may they use?)
```

Every `/api/v1/auth/salesforce/*` route resolves the application identity first
via `tenant_context`, and only then resolves which connection that identity may
use. Holding a valid OAuth `state` proves nothing about who the caller is â€”
`test_a_valid_oauth_state_is_not_application_authentication` asserts a callback
with a genuine state but no bearer token is rejected 401.

## The browser session is never forwarded

The extension's Salesforce `sid` cookie is a browser credential scoped to a
Salesforce domain. It is not a credential this backend may hold, and it is never
sent, accepted, or stored.

`app/api/dependencies.py` rejects `x-salesforce-session` and `x-tenant-id`
outright with 403 â€” a client cannot assert its own tenancy, and a forwarded
session is refused rather than ignored. A `sid` cookie on a request does not
authenticate anything.

## OAuth flow

Authorization code with PKCE, against the Salesforce External Client App model.
The web-server flow is used rather than user-agent/implicit, so the code is
redeemed server-side and **no token material ever reaches the browser**.

```
extension -> GET /auth/salesforce/start      (authenticated)
             server issues state + verifier, returns authorization URL as data
          -> Salesforce authorization page
          -> GET /auth/salesforce/callback   (authenticated)
             redeem state (single-use) -> exchange code + verifier
             -> fetch identity from Salesforce -> seal tokens -> ConnectionView
```

`start` returns the URL as data rather than issuing a 302, so the backend never
redirects a caller it has not verified.

### State

Server-side, not a signed cookie, because single-use has to be *enforced* â€” a
signed token stays valid until expiry, and replay-once is the property that
matters. State is 32 random bytes, TTL-bounded (default 600s), bound to the
issuing tenant *and* user, and removed before validation so a replay finds
nothing. Unknown, expired, replayed and cross-identity failures all raise the
same `OAuthStateError`; distinguishing them would be an oracle.

A callback is never accepted merely because it carries a `code`.

### PKCE

S256 only. The verifier stays on the server: the authorization URL carries the
challenge, and `test_authorization_url_carries_s256_challenge_not_the_verifier`
asserts the verifier never appears in it.

### Identity

Org id, Salesforce user id and username come from the identity endpoint using
the freshly issued access token â€” never from anything the client sent. The `id`
URL in the token response is validated to be a Salesforce host first, so a
spoofed `id` cannot cause the access token to be sent to an attacker.

## Token handling

| Property | How |
|---|---|
| Never reaches the frontend | `ConnectionView` is built field by field; no response model has a token field |
| Encrypted at rest | AES-256-GCM, `app/security/crypto.py` |
| Bound to its owner | Tenant + connection + reference are the AEAD additional authenticated data |
| Out of logs | `SecretStr` everywhere in memory; `redact`/`redact_text` on log paths |
| Out of exceptions | Upstream `error_description` is never read into an error or logged |
| Refreshed | 120s skew before expiry; `invalid_grant` marks the connection EXPIRED |
| Revocable | `disconnect` revokes at Salesforce, then destroys local material regardless |

The AAD binding is the load-bearing part: a ciphertext row lifted from one
tenant and replayed under another **fails authentication rather than
decrypting**, so a row-level mix-up cannot become cross-tenant disclosure.

## Tenant isolation

```
application user -> tenant -> connection -> Salesforce org
```

`InMemoryConnectionStore` has no lookup-by-id-alone on its interface. Ownership
is not a step a caller may forget; it is the only way in. Both the tenant and
the authorizing user are checked, so one member of a tenant cannot drive
another member's grant.

A foreign connection id and an unknown one both return **404**. A 403 for the
former would confirm the id exists.

## Connection lifecycle

`PENDING Â· ACTIVE Â· EXPIRED Â· REVOKED Â· ERROR Â· DISCONNECTED`

Explicit states; `NULL` never stands in for one. `REVOKED` and `DISCONNECTED`
are terminal â€” re-authorization creates a new record rather than resurrecting
one the user or an admin deliberately ended. A terminal record must carry
`revoked_at`, enforced by a model validator.

## Threat model addressed here

| Threat | Defence |
|---|---|
| Forged/replayed callback | Single-use, TTL-bounded, identity-bound state |
| Code interception at redirect | PKCE S256 |
| Open redirect / code leak | Redirect URI is server-owned and validated; no client-supplied redirect |
| Token exfiltration via API | No response model carries token material |
| Token exfiltration via logs | `SecretStr` + redaction; upstream bodies never logged |
| Cross-tenant access | Store-level ownership; AEAD binding; 404 on foreign ids |
| Connection-id enumeration | Indistinguishable 404s |
| SSRF via `id` or login host | Both restricted to Salesforce-operated hosts |
| Credential survival after disconnect | Local material destroyed even when remote revoke fails |
| Running without encryption | Fails closed with 503 when no key is configured |

## Known limitations

1. **`InMemoryConnectionStore` and `InMemoryStateStore` are process-local.** A
   restart drops every authorization, and a multi-instance deployment would not
   share state â€” breaking single-use across the fleet. A database-backed store
   is required before multi-instance deployment.
2. **One data-encryption key for all tenants.** `SecretCipher` is deliberately
   narrow so a KMS supplying per-tenant data keys can replace it without
   touching callers. Key rotation currently invalidates all stored tokens.
3. **No rate limiting on the authorization endpoints.** `ResourceMiddleware`
   bounds body size and concurrency, not per-identity attempt rate.
4. **No audit log.** Connection creation, refresh and revocation are not yet
   recorded as durable security events.
5. **`REAL SALESFORCE ORG VALIDATED: NO.`** Every test uses a local mock
   transport. The flow is verified against Salesforce's documented contract, not
   against a live org.

---

# Salesforce API layer (Phase 3)

Full detail in [salesforce-api.md](salesforce-api.md); the security-relevant
properties are summarized here.

## One egress point

Every REST, Tooling and Metadata call goes through `SalesforceTransport`. Host
pinning, authorization, timeouts, retries, size bounds and error translation are
applied once rather than in three places where one would be forgotten.

## The clients are capabilities, not a proxy

There is no `get(url)`, no `request(method, url, body)` and no generic fetch on
any client â€” a test asserts none exists. A caller supplies a path; the origin
comes from the verified connection. An agent tool cannot be argued into
becoming an HTTP proxy because the method it would need is not there.

## SSRF

| Layer | Rejects |
|---|---|
| Origin | non-HTTPS, credentials, non-443 port, any host outside `*.my.salesforce.com`/`.mil` â€” re-checked at call time even for objects that bypassed the model |
| Path | unrooted, `//`, `..`, `\`, `@`, control characters, any scheme or authority |
| Query locator | a `nextRecordsUrl` outside this API version's path â€” Salesforce-supplied means untrusted |
| Redirects | never followed; a 302 could carry the bearer off-origin |

## Untrusted responses

Salesforce content is data. Nothing returned is executed, interpolated into a
command, or read as an instruction. Metadata labels and descriptions are
attacker-influenced in any org accepting user-created metadata, so SOAP XML is
parsed with `defusedxml` â€” the stdlib parser is documented as unsafe against
maliciously constructed data.

Responses are size-bounded while streaming (`ResourceLimitError` before
buffering completes), so a huge or hostile response cannot exhaust memory.

## Secrets

The bearer is built inside `transport.request` and is never logged, returned or
attached to an error. `ApiCallOutcome` carries identifiers and categories only â€”
no URL query string, headers, body, or SOQL, since a query can carry filter
values. Salesforce's own error message is captured for operator diagnosis and
never surfaced: it echoes submitted SOQL and object names.

## Absence is still not proof

A budget stop yields `Coverage.PARTIAL` with a stated limitation, and
`total_size` retains Salesforce's own count. "We stopped at 5,000 records"
cannot reach a conclusion as "there are 5,000 records".

## Retry restraint

Authentication, authorization, malformed SOQL, unknown object and not-found are
never retried. Beyond being pointless, retrying them burns the org's API budget
and delays the real error. Jittered backoff keeps concurrent callers from
retrying in lockstep against an org already rate-limiting us.

## Cache isolation

`RequestCache` keys include tenant, connection and org, and both `get` and `put`
re-check that the caller owns the scope. Tokens, identity responses and limits
are never cached.

## Additional known limitations

6. **`RequestCache` is process-local** and not shared across instances.
7. **No per-tenant API budget accounting.** `read_limits` exposes the org's
   remaining calls, but nothing yet stops one tenant's agent run from consuming
   the org's daily quota.
8. **Archive-based Metadata `retrieve` is not implemented**. A selected Flow can be
   read through the synchronous, read-only `readMetadata` operation and is projected
   into bounded element/reference summaries; arbitrary metadata archives and
   Apex source are not yet reachable.
