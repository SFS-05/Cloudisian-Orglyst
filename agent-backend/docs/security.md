# Security boundaries

Trust order is **SYSTEM POLICY → SECURITY POLICY → AGENT POLICY → USER REQUEST →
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
