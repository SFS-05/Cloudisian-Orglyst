# Salesforce AI Agent backend

The Phase 1-4 foundation now includes a demo AgentRuntime using Ollama/Qwen, the existing
ToolRegistry/ToolExecutor, and canonical evidence. The Agent reaches Salesforce directly through
the Salesforce REST API on the org's own My Domain, with the signed-in user's OAuth token
(`AGENT_SALESFORCE_PROVIDER=direct`, the default; `app/salesforce/direct_client.py`): the same
reviewed record tools, policies and confirmations as before, as fixed REST calls through the
pinned `SalesforceTransport`. Salesforce Hosted MCP remains available as an opt-in provider
(`AGENT_SALESFORCE_PROVIDER=mcp`).

**Extension mode** (`AGENT_AUTH_MODE=extension` with `AGENT_SALESFORCE_PROVIDER=browser`) needs
no sign-in, no External Client App and no client credentials. The Orglyst extension opens a
session for the org its browser is logged in to (`POST /api/v1/auth/extension/session`, names and
Ids only). When a question needs Salesforce, the same reviewed tools build their fixed REST
requests here, but `app/salesforce/browser_relay.py` hands them to the extension instead of
sending them: `/chat` (and confirm/cancel) answers `{"status": "salesforce_calls", ...}`, the
extension checks each request against its own allowlist (`addon/shared/browser-relay.js`), makes
it with the browser's own session, and posts Salesforce's answers to
`/api/v1/agent/runs/{run_id}/results` until the answer comes back. The backend holds no
Salesforce credential and never sees the browser's session. Requests that change data are
marked, and both sides accept them only in a run the user started by confirming a change. The
backend cannot verify which org the extension names, so this mode is for one person's local
backend (it is refused when `AGENT_ENVIRONMENT=production`).
The read-only demo setup is in [docs/agent-demo.md](../docs/agent-demo.md). The development connection
store is in memory; a real org must be reauthorized after restart.

## Historical Phase 1 snapshot

The notes below describe the original foundation milestone; the current behavior is documented above.

An independent Python/FastAPI application beside Salesforce Inspector Reloaded's
`../addon/`. The extension is unchanged. This foundation is **not a complete agent
or a production-ready SaaS service**.

Implemented: startup and health, fail-closed backend authentication, tenant context,
typed read-only tool policy, evidence scoping, minimized context, safe logging/errors,
resource budgets, optional self-hosted LLM adapters, a read-only Salesforce transport
contract, and SQLAlchemy/Alembic infrastructure.

`POST /api/v1/agent/chat` returns an authenticated `foundation_only` response.
It does not contact Salesforce or an LLM. Only `backend_status` is registered.
No metadata is stored and no Salesforce mutations exist.

## Run

Python 3.12–3.14 is supported; development was checked with Python 3.13.
Install uv separately, then from this directory:

```sh
uv sync --locked
uv run --locked uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000 --no-access-log --no-proxy-headers
```

Run that command from `agent-backend/`. From the repository root on Windows, use
`.\scripts\start-agent-backend.ps1`; it changes into the backend directory so Python can
import `app` and Pydantic loads `agent-backend/.env`.

No `.env`, credentials, database, GPU, Ollama, or model download is required.
Open `http://127.0.0.1:8000/health`, `/ready`, or `/docs`.
Chat returns 401 until a backend authenticator is configured.
See [development](docs/development.md) for local identity setup, Docker, and providers.

## Validate

```sh
uv run pytest            # 163 tests; no PYTHONPATH export needed
uv run ruff check .
uv run ruff format --check .
uv run mypy              # strict; covers app, tests, scripts, migrations
uv run python scripts/smoke_startup.py
docker compose build
docker compose up -d
docker compose exec -T backend python -c "import os; assert os.getuid() == 10001; print('PASS: non-root')"
```

`pyproject.toml` sets `pythonpath = ["."]`, so the suite runs from a clean
checkout. If a command here needs an environment variable to work, that is a
regression in the bootstrap — fix it rather than working around it.

Dependencies and hashes are recorded in `uv.lock`; CI uses `--locked`.
Tests use local HTTP mock transports; no live org or model is required.
These gates run on every pull request via `.github/workflows/backend.yml`.

## Project structure

```
app/
  api/            FastAPI routes, schemas, error mapping
  agent/          orchestrator, tool router, guardrails, context builder
  tools/          tool contract, registry schema, 7 read-only tools
  salesforce/     transport contract, models — no OAuth flow yet
  intelligence/   canonical evidence model and extension adapters
  llm/            provider abstraction: Ollama, vLLM, disabled
  security/       authn, authz, tenancy, redaction, prompt-injection policy
  persistence/    SQLAlchemy engine wiring
  common/         errors, logging, HTTP, shared model base
tests/            unit, contract, integration, security
```

## Implementation status

| Phase | Area | State |
|---|---|---|
| 1 | Foundation, config, security boundaries, CI, evidence contract | Implemented |
| 2 | Salesforce OAuth flow, token vault, refresh | Implemented |
| 3 | Salesforce REST/Tooling/Metadata layer | Implemented (read-only) |
| 4 | Tool registry, executor, foundational tools | Implemented (7 tools) |
| 5 | Planner and agent loop | **Not started** |
| 6 | LLM tool-calling and structured output | Chat only |
| 7+ | Intelligence port, memory, extension UI, evaluation | Not started |

`REAL SALESFORCE ORG VALIDATED: NO` — no authenticated org has been used against
this backend. Every test uses local mock transports.

## Boundaries

Request → authenticated tenant → authorization → bounded orchestrator →
typed tool router → scoped evidence → minimized context → validated response.

Phase 1 stops after the local status tool. The connector, context builder, and LLM
adapters are exercised independently; they do not imply a complete analysis loop.
Future model output must be checked against deterministic claims before publication.

- [Architecture and extension reuse assessment](docs/architecture.md)
- [Canonical evidence model and extension mapping](docs/evidence-model.md)
- [Salesforce API layer: REST, Tooling, Metadata](docs/salesforce-api.md)
- [Tool registry and execution contract](docs/tool-registry.md)
- [Technical debt register](docs/technical-debt.md)
- [Security and remaining production work](docs/security.md)
- [Versioned API contract](docs/api-contract.md)
- [Local development and configuration](docs/development.md)

## How this differs from `../addon/`

| | `addon/` | `agent-backend/` |
|---|---|---|
| Runs in | The user's browser (Chrome MV3) | A server you operate |
| Salesforce auth | The user's own `sid` cookie, or per-user OAuth PKCE | Its own OAuth authorization, per tenant |
| Tenancy | Single user, single org at a time | Multi-tenant by construction |
| Language | JavaScript, no build step | Python 3.12+, typed strictly |
| Storage | `localStorage`, IndexedDB | PostgreSQL |
| Role | The client | The agent platform |

The two are independent applications. The extension's `sfConn` session is **not**
forwarded to the backend: a browser cookie scoped to a Salesforce domain is not a
credential the backend may hold. The backend authorizes its own access.
