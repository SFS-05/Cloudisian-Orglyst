# API contract v1

Application/OpenAPI version: `0.1.0`. Canonical contract is `/openapi.json`;
interactive local documentation is at `/docs`. Unrecognized body fields are forbidden.
No Salesforce connection, tenant override, tool invocation or OAuth token is accepted.

| Method / path | Authentication | Result |
| --- | --- | --- |
| GET /health | None | 200: process/application liveness, independent of infrastructure |
| GET /api/v1/health | None | Same versioned health representation |
| GET /ready | None | 200 when required dependencies are usable; 503 if configured database fails |
| POST /api/v1/agent/chat | Backend bearer/verified injected authenticator | 200 explicit foundation response; default configuration returns 401 |

Health:
```json
{"status":"ok","version":"0.1.0"}
```

Default readiness:
```json
{
  "status":"ready",
  "phase":"foundation",
  "dependencies":{
    "database":{"status":"disabled","required":false},
    "llm":{"status":"disabled","required":false},
    "salesforce":{"status":"not_configured","required":false}
  }
}
```

Readiness never authenticates to Salesforce, reveals org identities or consumes org
quota. Configured Ollama/vLLM readiness probes a model listing with a two-second
budget and checks the configured model. This indicates advertised model availability,
not verified inference quality. Optional LLM failure reports unavailable but does
not make the foundation unready. A configured database is required and is checked
using SELECT 1. Endpoint URLs, model names and credentials are omitted.

Chat request:
```json
{"message":"Where is Account.Customer_Tier__c used?"}
```

The trimmed message must contain 1–8000 characters. It is not echoed, logged, stored
or sent to an LLM. The foundation response is:

```json
{
  "status":"foundation_only",
  "answer":"The backend foundation is available. Salesforce analysis and conversation handling are not implemented in Phase 1. No Salesforce data was retrieved.",
  "evidence":[],
  "salesforce_queried":false,
  "llm_used":false,
  "request_id":"<generated UUID>",
  "trace_id":"<generated UUID>"
}
```

There is no conversation/session persistence. No factual Salesforce answer is
claimed by this endpoint. Caller-supplied roles, tenant IDs, connection IDs and
Salesforce credentials cause schema rejection. X-Tenant-ID and
X-Salesforce-Session headers are explicitly rejected.

Errors use one representation:

```json
{
  "error":{"code":"authentication_required","message":"Valid backend authentication is required."},
  "request_id":"<generated UUID>",
  "trace_id":"<generated UUID>"
}
```

| Status | Cases |
| --- | --- |
| 401 | Missing/invalid backend authentication; WWW-Authenticate: Bearer |
| 403 | Authorization, tool policy or tenant isolation failure |
| 404 / 405 | Unknown route / unsupported HTTP method |
| 413 | Actual body bytes exceed configured bound |
| 422 | Request/tool schema or context budget failure |
| 429 | Concurrency/tool/iteration/response budget or Salesforce HTTP rate limit |
| 500 | Unexpected internal failure; no raw exception text |
| 502 | Salesforce read/transport failure |
| 503 | Model unavailable; readiness dependency failure uses readiness schema |
| 504 | Request, Salesforce or inference timeout |

Every HTTP response includes newly generated X-Request-ID and X-Trace-ID.
Normal handled responses also set Cache-Control: no-store and
X-Content-Type-Options: nosniff. Incoming correlation IDs are not reflected.
No CORS permissions or trusted reverse-proxy headers are enabled.
